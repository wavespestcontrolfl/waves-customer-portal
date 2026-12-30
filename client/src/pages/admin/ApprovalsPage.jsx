// admin-ui-standard: v1
/** "Needs you" in Agents, for the owner: every change Claude asked for, one row each (nothing runs until the button on its card), then
 * the checks a chat never answered or answered with something for him (agents/AgentChecks.jsx). */
import { useCallback, useEffect, useState } from "react";
import PendingActionsCard from "../../components/admin/PendingActionsCard";
import { ActionFeedback, Button, CloseButton, Dialog, DialogBody, UiSurface } from "../../components/ui";
import useVisiblePageRefresh from "../../hooks/useVisiblePageRefresh";
import { adminFetch } from "../../utils/admin-fetch";
import { CheckRow, NOTE, RowList, useAgentChecks } from "./agents/AgentChecks";

function ApprovalRow({ item, busy, onReview }) {
  return (
    <li className="flex items-center gap-3 px-4 py-3">
      <span className="min-w-0 flex-1">
        <span className="block text-16 font-medium text-ink-primary [overflow-wrap:anywhere]">{item.title}</span>
        {item.fact && <span className="mt-1 block text-14 text-ink-secondary">{item.fact}</span>}
      </span>
      <Button className="shrink-0" loading={busy === item.id} disabled={Boolean(busy)} aria-label={`Review: ${item.title}`} onClick={() => onReview(item)}>Review</Button>
    </li>
  );
}

// Its card could not be made, for example because the record is gone: say why, and let it be dropped.
function RefusedRequest({ item, problem, onDropped }) {
  const [failed, setFailed] = useState(problem);
  const [busy, setBusy] = useState(false);
  const drop = async () => {
    setBusy(true);
    try {
      await adminFetch("/admin/intelligence-bar/cancel-action", { method: "POST", body: JSON.stringify({ pending_action_id: item.id }) });
      onDropped();
    } catch (err) { setFailed(err.message || "That was not dropped."); setBusy(false); }
  };
  return (
    <div className="grid gap-3">
      <h2 className="m-0 text-18 font-semibold text-ink-primary [overflow-wrap:anywhere]">{item.title}</h2>
      <ActionFeedback error>{failed}</ActionFeedback>
      <Button variant="ghost" className="justify-self-start" loading={busy} onClick={drop}>Drop</Button>
    </div>
  );
}

function ApprovalDialog({ open, next, onClose, onDecided, onNext }) {
  const [settled, setSettled] = useState(false);
  return (
    <Dialog open size="sm" onClose={onClose} aria-label={open.item.title}>
      <DialogBody className="relative">
        <CloseButton className="absolute right-2 top-2" onClick={onClose} />
        <div className="pr-10">
          {open.card
            ? <PendingActionsCard waiting cancelLabel="Drop" actions={[open.card]} onResolved={() => { setSettled(true); onDecided(open.item); }} />
            : <RefusedRequest item={open.item} problem={open.problem} onDropped={onClose} />}
        </div>
        {settled && next && <Button onClick={() => onNext(next)}>Next</Button>}
      </DialogBody>
    </Dialog>
  );
}

function CheckForYou({ check, onDone }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState("");
  const done = async () => {
    setBusy(true);
    try {
      await adminFetch(`/admin/agents/checks/${check.id}/done`, { method: "POST" });
      onDone();
    } catch (err) { setFailed(err.message || "That was not saved."); setBusy(false); }
  };
  return (
    <>
      <CheckRow check={check} late={!check.answer}>
        <Button className="shrink-0" loading={busy} aria-label={`Done: ${check.what}`} onClick={done}>Done</Button>
      </CheckRow>
      {failed && <li className="px-4 pb-3"><ActionFeedback error>{failed}</ActionFeedback></li>}
    </>
  );
}

function ChecksForYou({ checks, onDone }) {
  if (!checks?.length) return null;
  return <RowList>{checks.map((check) => <CheckForYou key={check.id} check={check} onDone={onDone} />)}</RowList>;
}

// What the page says when there is nothing to show yet, or nothing left.
function EmptyNote({ loading, done }) {
  if (!loading && !done) return null;
  return <p role="status" className={NOTE}>{loading ? "Loading..." : "All done"}</p>;
}

export default function ApprovalsPage() {
  const { checks, failed: checksFailed, load: loadChecks } = useAgentChecks();
  const [items, setItems] = useState(null);
  const [failed, setFailed] = useState("");
  const [open, setOpen] = useState(null);
  const [busy, setBusy] = useState("");
  const load = useCallback(async () => {
    try {
      const { waiting } = await adminFetch("/admin/intelligence-bar/waiting?from=claude");
      const receivedAt = Date.now();
      setItems(waiting.map((item) => (item.card ? { ...item, card: { ...item.card, receivedAt } } : item)));
      setFailed("");
    } catch { setFailed("What Claude asked for did not load."); }
  }, []);
  useEffect(() => { load(); }, [load]);
  useVisiblePageRefresh(load, { intervalMs: 120_000 });

  // A card ends after 10 minutes. One that ended is made again at the tap, from the records as they are now.
  const review = async (item) => {
    if (item.card && item.card.receivedAt + item.card.expiresInMs > Date.now()) { setOpen({ item, card: item.card }); return; }
    setBusy(item.id);
    try {
      const { pendingAction } = await adminFetch("/admin/intelligence-bar/show-again", { method: "POST", body: JSON.stringify({ pending_action_id: item.id }) });
      setOpen({ item, card: { ...pendingAction, receivedAt: Date.now() } });
    } catch (err) { setOpen({ item, problem: err.message || "That did not open." }); }
    setBusy("");
  };
  const decided = (item) => setItems((was) => was.filter(({ taskId }) => taskId !== item.taskId));

  return (
    <UiSurface density="comfortable" className="pb-6">
      <div className="grid grid-cols-1 gap-4">
        {failed && <ActionFeedback error onRetry={load}>{failed}</ActionFeedback>}
        {checksFailed && <ActionFeedback error onRetry={loadChecks}>{checksFailed}</ActionFeedback>}
        <EmptyNote loading={(!items && !failed) || (!checks && !checksFailed)} done={items?.length === 0 && checks?.needsYou.length === 0} />
        {items?.length > 0 && (
          <RowList>{items.map((item) => <ApprovalRow key={item.id} item={item} busy={busy} onReview={review} />)}</RowList>
        )}
        <ChecksForYou checks={checks?.needsYou} onDone={loadChecks} />
      </div>
      {open && <ApprovalDialog key={open.card?.id || open.item.id} open={open} next={items.find(({ taskId }) => taskId !== open.item.taskId)} onClose={() => { setOpen(null); load(); }} onDecided={decided} onNext={review} />}
    </UiSurface>
  );
}
