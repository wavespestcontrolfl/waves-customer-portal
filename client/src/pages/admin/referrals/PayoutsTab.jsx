// admin-ui-standard: v1
import { ActionFeedback, Button } from "../../../components/ui";
import { Empty, ErrorRow, ROW, Section, StatusTag, fc, words } from "./parts";

function PayoutRow({ payout: p, approving, error, onApprove }) {
  return <div className={ROW}>
    <div className="flex items-center justify-between gap-3">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-x-3 text-16 font-medium text-zinc-900">{p.first_name} {p.last_name} <StatusTag status={p.status} /></div>
        <div className="u-nums"><span className="font-medium text-zinc-900">{fc(p.amount_cents)}</span> · {words(p.payout_method || p.method) || "--"}</div>
        <div className={p.requires_1099 ? "text-warn-fg" : "text-ink-secondary"}>1099: {p.requires_1099 ? "Yes" : "--"}</div>
      </div>
      {p.status === "pending" && (
        <Button className="shrink-0" onClick={() => onApprove(p.id)} disabled={approving}>{approving ? "Approving..." : "Approve"}</Button>
      )}
    </div>
    {error && <ActionFeedback error className="mt-2">{error}</ActionFeedback>}
  </div>;
}

export function PayoutsTab({ payouts, failed, onRetry, approvingId, error, onApprove }) {
  if (failed) return <ErrorRow what="payouts" onRetry={onRetry} />;
  return <Section title="Payouts">
    {!payouts.length && <Empty>No payout requests</Empty>}
    {payouts.map((p) => (
      <PayoutRow key={p.id} payout={p} approving={approvingId === p.id} error={error?.id === p.id ? error.message : null} onApprove={onApprove} />
    ))}
  </Section>;
}
