import { Link } from "react-router-dom";
import { UiSurface } from "../../../components/ui";
import { EmptyState, fmtMoney } from "../../../components/dashboard/charts";

// 13-week Cash Forecast summary card for the Cash section (owner-only read via
// /api/admin/banking/cash-forecast). Shows live bank balance, credit card owed,
// and the lowest projected balance across the next 13 weeks.
function fmtSignedMoney(v) {
  if (v == null || !Number.isFinite(Number(v))) return "—";
  const n = Number(v);
  return n < 0 ? `-${fmtMoney(Math.abs(n))}` : fmtMoney(n);
}

function CashStat({ label, value, sub, alert = false }) {
  return (
    <div className="rounded-md border border-hairline border-zinc-200 bg-surface-primary px-3 py-2.5">
      <div className="text-ui-caption font-medium text-ink-secondary">{label}</div>
      <div className={`mt-1 text-20 font-semibold u-nums ${alert ? "text-alert-fg" : "text-ink-primary"}`}>
        {value}
      </div>
      <div className="mt-0.5 text-ui-caption text-ink-secondary">{sub}</div>
    </div>
  );
}

function lowStatProps(baseLabel, netLabel, entry, fallbackSub, { openingKnown, cardKnown }) {
  if (!openingKnown) {
    return {
      label: netLabel,
      value: fmtSignedMoney(entry?.usd),
      sub: "net cash change · opening balance unknown",
      alert: false,
    };
  }
  return {
    label: baseLabel,
    value: fmtSignedMoney(entry?.usd),
    sub: !cardKnown ? "card balance not counted" : entry?.week_start ? `week of ${entry.week_start}` : fallbackSub,
    alert: entry?.usd != null && entry.usd < 0,
  };
}

export default function CashRunwayCard({ data }) {
  if (!data || !data.opening) return <EmptyState>Cash forecast unavailable</EmptyState>;
  const bankUsd = data.opening.bank_usd;
  const openingKnown = bankUsd != null;
  const cardKnown = data.opening.card_owed_usd != null;
  const bankSub = !openingKnown
    ? "bank feed unavailable"
    : data.opening.partial ? "partial bank feed" : "live bank pool";
  const booked = lowStatProps("13-Wk Low (Booked)", "13-Wk Net Low (Booked)", data.lowest?.booked, "booked work only", { openingKnown, cardKnown });
  const expectedFallback = data.expected_available === false ? "needs prior-year receipts" : "booked + seasonal new work";
  const expected = lowStatProps("13-Wk Low (Expected)", "13-Wk Net Low (Expected)", data.lowest?.expected, expectedFallback, { openingKnown, cardKnown });

  return (
    <UiSurface>
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <CashStat
          label="Checking Balance"
          value={fmtSignedMoney(bankUsd)}
          sub={bankSub}
          alert={openingKnown && bankUsd < 0}
        />
        <CashStat
          label="Card Balance Owed"
          value={fmtSignedMoney(data.opening.card_owed_usd)}
          sub={!cardKnown ? "card feed unavailable" : data.opening.card_partial ? "partial card feed" : "open credit card balance"}
        />
        <CashStat {...booked} />
        <CashStat {...expected} />
      </div>
      <div className="mt-2.5 flex items-center justify-between gap-2 text-ui-caption text-ink-secondary">
        <span className="u-nums">
          {data.window_end ? `13-week window through ${data.window_end}` : "13-week rolling cash forecast"}
        </span>
        <Link to="/admin/banking?tab=forecast" className="font-medium hover:text-ink-primary underline-offset-2 hover:underline">
          Open cash forecast →
        </Link>
      </div>
    </UiSurface>
  );
}
