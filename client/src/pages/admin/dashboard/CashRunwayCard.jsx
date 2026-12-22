// admin-ui-standard: v1
import { UiSurface, buttonStyles, cn } from "../../../components/ui";
import { fmtMoney } from "../../../components/dashboard/chartPrimitives";
import { formatETDateOnly } from "../../../lib/timezone";
import { RowLink } from "./RowLink";

// 13-week cash forecast in four numbers (owner only, /admin/banking/cash-forecast): bank balance, card owed and the
// lowest projected balance. Without a bank balance the two lows are a net change, not a balance, and say so.
const money = (v) => (v == null ? "—" : `${v < 0 ? "-" : ""}${fmtMoney(Math.abs(v))}`);

function CashStat({ label, value, format = money, sub, alert = false }) {
  return (
    <div className="waves-surface-tile p-3 text-14 text-ink-secondary">
      <div className="font-medium">{label}</div>
      <div className={cn("mt-1 text-20 font-semibold u-nums", alert ? "text-alert-fg" : "text-zinc-900")}>{format(value)}</div>
      {sub && <div className="mt-1">{sub}</div>}
    </div>
  );
}

function LowStat({ kind, low, missing, opening }) {
  if (opening.bank_usd == null) {
    return <CashStat label={`13-Wk Net Low (${kind})`} value={low?.usd} sub="net cash change · opening balance unknown" />;
  }
  const week = low?.week_start && `week of ${formatETDateOnly(low.week_start, { month: "short", day: "numeric" })}`;
  const cards = opening.card_owed_usd == null ? "card balance not counted" : opening.card_partial && "partial card feed";
  return (
    <CashStat
      label={`13-Wk Low (${kind})`}
      value={low?.usd}
      sub={[week || missing, cards].filter(Boolean).join(" · ")}
      alert={low?.usd < 0}
    />
  );
}

const months = (v) => (v == null ? "—" : v.toFixed(1));

function bankNote(opening) {
  if (opening.bank_usd == null) return "bank feed unavailable";
  return opening.partial ? "partial bank feed" : null;
}

export default function CashRunwayCard({ data }) {
  const { opening, lowest = {}, months_of_cash: cash } = data;
  return (
    <UiSurface>
      <div className="grid grid-cols-2 gap-2 md:gap-3 lg:grid-cols-5">
        <CashStat label="Checking Balance" value={opening.bank_usd} sub={bankNote(opening)} alert={opening.bank_usd < 0} />
        <CashStat label="Card Balance Owed" value={opening.card_owed_usd} sub={opening.card_owed_usd == null ? "card feed unavailable" : opening.card_partial && "partial card feed"} />
        <CashStat
          label="Months of Cash"
          value={cash?.months}
          format={months}
          sub={cash ? cash.with_hire != null && `${months(cash.with_hire)} with the planned hire` : "balances not fully known"}
        />
        <LowStat kind="Booked" low={lowest.booked} opening={opening} />
        <LowStat kind="Expected" low={lowest.expected} opening={opening} missing={data.expected_available === false && "needs prior-year receipts"} />
      </div>
      <RowLink href="/admin/banking?tab=forecast" className={buttonStyles({ density: "comfortable", className: "mt-3 w-full no-underline md:w-auto" })}>
        Open cash forecast
      </RowLink>
    </UiSurface>
  );
}
