// admin-ui-standard: v1
import { Button } from '../ui/Button';
import PendingActionsCard from './PendingActionsCard';
import StatusFailure, { isStatusFailure } from './StatusFailure';

/** The request the bar is working on: who it is for, its cards, and the one step only the operator can take. */
export default function IntelligenceTaskCard({ task, response, onSelectTarget, onRefresh, onContinue, onResolved }) {
  if (!task) return null;
  const target = task.taskTarget;
  const running = task.taskState === 'running';
  // The last read of this request failed. The button is never Retry: under a sent text that reads as sending again.
  const refresh = running || isStatusFailure(response);
  const candidates = task.taskState === 'needs_information' ? task.candidates || [] : [];
  return (
    <section aria-label="Active intelligence task" className="mb-3 text-14 text-zinc-900">
      {running && <div role="status" className="font-medium">Still working</div>}
      {target && <div><a href={target.href} className="inline-flex items-center min-h-11 font-medium underline text-zinc-900">{target.label}</a>
        {target.address && <div className="text-zinc-600">{target.address}</div>}</div>}
      {candidates.length > 0 && <div className="font-medium">Which customer?</div>}
      {candidates.map(candidate => (
        <button key={candidate.customer_id} type="button" onClick={() => onSelectTarget(candidate)}
          className="block w-full min-h-11 px-0 py-2 text-left border-0 border-b border-solid border-zinc-300 bg-transparent text-zinc-900 u-focus-ring">
          {candidate.label}, {candidate.address || candidate.city || 'No address saved'}
        </button>
      ))}
      <PendingActionsCard actions={[
        ...(task.receipts || []).filter(r => r.outcome !== 'awaiting_approval').map(r => ({
          id: r.id, tool: r.tool, summary: r.summary, contract: r.contract, receipt: r,
        })), ...(task.pendingActions || []),
      ]} inTask={{ onRefresh: refresh || task.canContinue ? undefined : onRefresh }} onResolved={onResolved} />
      <StatusFailure response={response} />
      {refresh && <Button variant="primary" density="comfortable" type="button" className="mt-2" onClick={onRefresh}>Refresh</Button>}
      {task.canContinue && <Button variant="primary" density="comfortable" type="button" className="mt-2" onClick={onContinue}>Continue</Button>}
    </section>
  );
}
