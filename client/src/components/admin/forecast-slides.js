// admin-ui-standard: v1
// The two cards of Forecast in Banking, from GET /admin/banking/cash-forecast. Pure: no React, no fetches.
import { formatETDateOnly } from "../../lib/timezone";
import { money } from "../../pages/admin/dashboard/key-numbers";
import { compact } from "../../pages/admin/dashboard/money-cards";
import { CHART_BAR, CHART_BAR_SOFT } from "../dashboard/chartPrimitives";
import { pct, row } from "../dashboard/slide-parts";

export const LINE_WORDS = {
  stripe: "Stripe money on its way",
  visits: "Booked visits",
  invoices: "Open invoices",
  dues: "Monthly dues",
  new_work: "Expected new work",
  prepay_sales: "Expected prepay sales",
  products_fuel: "Products and fuel",
  products_fuel_extra: "Products and fuel for expected work",
  ai_software: "AI and software",
  card_payments_off_feed: "Payments to cards outside the feed",
  other_spending: "Other spending",
  repeating_bills: "Repeating bills",
  card_owed: "Spark card owed today",
  payroll: "Payroll",
  taxes: "Taxes",
  planned: "Planned items",
  hire: "Planned hire",
};
const day = (d) => formatETDateOnly(d, { month: "short", day: "numeric" });

// The lowest week against the floor, then against zero, then against what is in the bank today.
function lowWords(low, bank, floor, hire) {
  const when = `the week of ${day(low.week_start)}${hire ? " with the hire" : ""}`;
  if (floor != null && Math.round(low.usd) < floor) return { tone: "bad", say: `Cash drops ${money(floor - low.usd)} under your floor ${when}` };
  if (Math.round(low.usd) < 0) return { tone: "bad", say: `Cash is ${money(-low.usd)} short ${when}` };
  if (low.usd < bank) return { say: `Cash dips to ${money(low.usd)} ${when}` };
  return { say: `Cash stays above the ${money(bank)} you have today` };
}

// The line is cash with expected new work once last year's months are set, else booked work only. The pale line is the
// planned hire when there is one, else booked work only; the table under it has every balance.
function cash(forecast, { floorCents, hasHire }) {
  const { opening, weeks, lowest, expected_available: expected } = forecast;
  const base = expected ? "expected" : "booked";
  const low = lowest[hasHire ? `${base}_with_hire` : base];
  if (opening.bank_usd == null || !low) return { say: "Bank balance unavailable" };
  const baseWords = expected ? "With new work" : "Booked only";
  const second = (hasHire && [`end_${base}_with_hire`, "With the hire"]) || (expected && ["end_booked", "Booked only"]);
  return {
    ...lowWords(low, opening.bank_usd, floorCents == null ? null : floorCents / 100, hasHire),
    legend: [[baseWords, CHART_BAR], ...(second ? [[second[1], CHART_BAR_SOFT]] : [])],
    note: opening.partial && "Some accounts are missing",
    line: weeks.map((week) => {
      const [end, other] = [week[`end_${base}`], second && week[second[0]]];
      return {
        key: week.week_start, name: `Week of ${day(week.week_start)}`, label: day(week.week_start), amount: end, text: compact(end),
        value: second ? `${money(end)}, ${money(other)} ${second[1].toLowerCase()}` : money(end), ...(second && { soft: other }),
      };
    }),
  };
}

const ONE_THING = new Set(["payroll", "other_spending", "card_owed"]);
// Everything the table counts as money out over the 13 weeks. The hire has its own balance, so it is not here.
function goingOut({ weeks }) {
  const totals = {};
  for (const week of weeks) for (const [key, amount] of Object.entries(week.money_out)) if (key !== "hire") totals[key] = (totals[key] || 0) + amount;
  const kinds = Object.entries(totals).filter(([, amount]) => amount >= 0.5).sort((a, b) => b[1] - a[1]);
  if (!kinds.length) return { say: "Nothing going out yet" };
  const all = kinds.reduce((sum, [, amount]) => sum + amount, 0);
  const [[top, most]] = kinds;
  return {
    say: `${LINE_WORDS[top] || top} ${ONE_THING.has(top) ? "takes" : "take"} ${pct(most, all)}% of the money going out`,
    rows: kinds.map(([key, amount]) => row(key, LINE_WORDS[key] || key, amount, key === top ? CHART_BAR : CHART_BAR_SOFT, money(amount))),
  };
}

export const forecastSlides = (forecast, options) => [{ name: "Cash", ...cash(forecast, options) }, { name: "Going out", ...goingOut(forecast) }];
