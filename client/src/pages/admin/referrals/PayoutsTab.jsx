// admin-ui-standard: v1
import { ActionFeedback, Button } from "../../../components/ui";
import { Empty, ErrorRow, ROW, Section, StatusTag, fc, opening, words } from "./parts";

function PayoutRow({ payout: p, rows, onApprove }) {
  return <div className={ROW}>
    <div className="flex items-center justify-between gap-3">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-x-3 text-16 font-medium text-zinc-900">{p.first_name} {p.last_name} <StatusTag status={p.status} /></div>
        <div className="u-nums"><span className="font-medium text-zinc-900">{fc(p.amount_cents)}</span> · {words(p.payout_method || p.method) || "--"}</div>
        <div className={p.requires_1099 ? "text-warn-fg" : "text-ink-secondary"}>1099: {p.requires_1099 ? "Yes" : "--"}</div>
      </div>
      {p.status === "pending" && (
        <Button className="shrink-0" onClick={opening(() => onApprove(p))} loading={rows.busy === `${p.id}:approve`} disabled={rows.locked}>Approve</Button>
      )}
    </div>
    {rows.error?.id === p.id && <ActionFeedback error className="mt-2">{rows.error.message}</ActionFeedback>}
  </div>;
}

export function PayoutsTab({ payouts, failed, onRetry, rows, onApprove }) {
  if (failed) return <ErrorRow what="payouts" onRetry={onRetry} />;
  return <Section title="Payouts">
    {!payouts.length && <Empty>No payout requests</Empty>}
    {payouts.map((p) => <PayoutRow key={p.id} payout={p} rows={rows} onApprove={onApprove} />)}
  </Section>;
}
