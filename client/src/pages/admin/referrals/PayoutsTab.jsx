// admin-ui-standard: v1
import { ActionFeedback, Button } from "../../../components/ui";
import { ErrorRow, ROW, Section, StatusTag, fc, opening, words } from "./parts";

function PayoutRow({ payout: p, rows, onApprove }) {
  const method = words(p.payout_method || p.method);
  return <div className={ROW}>
    <div className="flex items-center justify-between gap-3">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-x-3 text-16 font-medium text-zinc-900">{p.first_name} {p.last_name} <StatusTag status={p.status} /></div>
        <div className="u-nums"><span className="font-medium text-zinc-900">{fc(p.amount_cents)}</span>{method && ` · ${method}`}</div>
        {p.requires_1099 && <div className="text-warn-fg">1099: Yes</div>}
      </div>
      {p.status === "pending" && (
        <Button className="shrink-0" onClick={opening(() => onApprove(p))} loading={rows.busy === `${p.id}:approve`} disabled={rows.locked}>Approve</Button>
      )}
    </div>
    {rows.error?.id === p.id && <ActionFeedback error className="mt-2">{rows.error.message}</ActionFeedback>}
  </div>;
}

// The payout requests, shown on the Promoters tab. With none, the block is left out.
export function PayoutsTab({ payouts, failed, onRetry, rows, onApprove }) {
  if (failed) return <ErrorRow what="payouts" onRetry={onRetry} />;
  if (!payouts.length) return null;
  return <Section title="Payouts">
    {payouts.map((p) => <PayoutRow key={p.id} payout={p} rows={rows} onApprove={onApprove} />)}
  </Section>;
}
