import { CHART_ALERT } from "../../../components/dashboard/chartPrimitives";
import { describe, expect, it } from "vitest";
import { customerSlides, profitSlides } from "./growth-cards";

const spend = { fieldPay: 2500, officePay: 1000, jobs: 2000, office: 800, other: 2300, profit: 1400 };
const channel = (source, planCustomers, rest) => ({ source, planCustomers, planLifetimeValue: planCustomers * 200, profitAfterCost: planCustomers * 100, costPerPlanCustomer: null, allInSpend: 0, ...rest });
const capAlloc = {
  headline: { blendedCac: 63, blendedLtv: 540, blendedLtvCac: 8.6, backSoFar: 2.5, adSpend: 300, adPlanCustomers: 0 },
  channels: [
    channel("Google Ads", 9, { costPerPlanCustomer: 112, allInSpend: 1008 }), channel("Google Business", 25, { costPerPlanCustomer: 4, partialCost: true, allInSpend: 100 }),
    channel("Yard sign", 2, { costPerPlanCustomer: 10, allInSpend: 20, profitAfterCost: 9000 }), channel("Facebook ads", 0, { allInSpend: 300, profitAfterCost: -300 }),
  ],
};
const named = (list) => Object.fromEntries(list.map((slide) => [slide.name, slide]));
const customers = (feed, errors = {}) => named(customerSlides({ capAlloc: feed }, errors));
const profit = (series, errors = {}) => named(profitSlides({ buyerView: series && { series } }, errors));
const rows = (slide) => slide.rows.map((row) => [row.label, row.value]);

describe("customers won", () => {
  it("ranks channels by profit, and says how many are too small to judge", () => {
    const { Profit, LTV } = customers(capAlloc);
    expect(Profit).toMatchObject({ say: "Google Business makes the most profit, $2,500", note: "1 channel under 5 customers left out" });
    expect(rows(Profit)).toEqual([["Google Business (25)", "$2,500"], ["Google Ads (9)", "$900"]]);
    expect(LTV).toMatchObject({ say: "$1 of marketing should bring back $8.60 in a year", sub: "Forecast. $2.50 so far. Ads alone: $300 spent, no plan customer." });
  });

  it("counts what the ads won, says nothing of ads without spend, and rounds no whole dollar into cents", () => {
    const { LTV } = customers({ ...capAlloc, headline: { ...capAlloc.headline, blendedLtvCac: 5, adPlanCustomers: 1 } });
    expect(LTV).toMatchObject({ say: "$1 of marketing should bring back $5 in a year", sub: "Forecast. $2.50 so far. Ads alone: $300 spent, 1 plan customer." });
    expect(customers({ ...capAlloc, headline: { ...capAlloc.headline, adSpend: 0, backSoFar: 0 } }).LTV.sub).toBe("Forecast. $0 so far.");
  });

  it("leads the costs with money that won nobody, and marks a cost that is not all recorded", () => {
    const { Cost } = customers(capAlloc);
    expect(Cost.say).toBe("It costs $63 to win a customer");
    expect(rows(Cost)).toEqual([["Facebook ads (0)", "$300 spent, none won"], ["Google Ads (9)", "$112"], ["Google Business (25)", "At least $4"]]);
  });

  it("counts every new customer, small channels included", () => {
    expect(customers(capAlloc).New).toMatchObject({ say: "Google Business won the most plan customers, 25 of 36" });
    expect(customers(capAlloc).New.rows).toHaveLength(3);
  });

  it("never says channels too small to judge made no profit", () => {
    const say = (...channels) => customers({ ...capAlloc, channels }).Profit.say;
    expect(say(channel("Yard sign", 2))).toBe("Too few customers to compare");
    expect(say(channel("Yard sign", 2), channel("Google Ads", 9, { profitAfterCost: -50 }))).toBe("No channel with 5 customers made a profit");
  });

  it("names no winner when nothing was won, and tells loading from failed", () => {
    const none = customers({ headline: { blendedCac: null, blendedLtv: null, blendedLtvCac: null }, channels: [] });
    expect([none.Profit.say, none.LTV.say, none.Cost.say, none.New.say]).toEqual(["No plan customers won yet", "No paid customers yet", "No paid customers yet", "0 plan customers won"]);
    expect(customers(null).Profit.say).toBe("Loading");
    expect(customers(null, { capAlloc: new Error("x") }).Profit.say).toBe("Unavailable");
  });
});

describe("profit", () => {
  const month = (n, ownerProfitPct, ownerPayCounted = true) => ({ month: `2026-${n}-01`, revenue: 10000, ownerProfitPct, ownerPayCounted, spend });

  it("states the last full month, and splits each $100 with profit last", () => {
    const { Month, Costs } = profit([month(10, 15), month(11, 14)]);
    expect(Month).toMatchObject({ say: "You kept 14% after your pay", sub: "Profit by month, through November 2026" });
    expect(Costs.say).toBe("Your field pay takes the most");
    expect(rows(Costs)).toEqual([["Your field pay", "$25"], ["Everything else", "$23"], ["Materials and crew", "$20"], ["Your office pay", "$10"], ["Office costs", "$8"], ["Profit", "$14"]]);
  });

  it("never passes off a profit that leaves out the owner's pay, and marks a loss", () => {
    expect(profit([month(11, 49, false)]).Month).toMatchObject({ say: "49% before your pay", note: "Before your pay" });
    expect(profit([month(9, 40, false), month(10, 15), month(11, 14)]).Month.note).toBe("1 month is before your pay");
    expect(profit([month(10, 15), month(11, 14)]).Month.note).toBeUndefined();
    const { Costs } = profit([month(11, 49, false)]);
    expect(Costs.note).toBe("Your pay is not fully counted yet");
    expect(rows(Costs).at(-1)[0]).toBe("Profit before your pay");
    expect(profit([month(11, -4)]).Month).toMatchObject({ say: "You lost 4% after your pay", tone: "bad" });
    expect(profit([{ ...month(11, -4), spend: { ...spend, profit: -400 } }]).Costs.rows.at(-1)).toMatchObject({ value: "−$4", amount: 400, color: CHART_ALERT });
    expect(profit([{ ...month(11, 14), spend: null }]).Costs.say).toBe("Breakdown unavailable");
    expect(profit([]).Month.say).toBe("No data yet");
  });
});
