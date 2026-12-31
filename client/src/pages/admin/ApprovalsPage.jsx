// admin-ui-standard: v1
/** "Waiting" in Agents, for the owner, in one place (owner 2026-12-30): the changes Claude asked for (nothing runs until the button
 * on its card) and the fixes it suggests, what chats promised to check (agents/AgentChecks.jsx), Right or Wrong questions and audits that found a problem
 * (agents/AgentBoard.jsx). Every row looks the same and opens the same card. */
import { useState } from "react";
import PendingActionsCard from "../../components/admin/PendingActionsCard";
import { ActionFeedback, Button, CloseButton, Dialog, DialogBody, UiSurface } from "../../components/ui";
import useKeptRead from "../../hooks/useKeptRead";
import { HoldUntilFresh, PhoneListLoading } from "../../hooks/usePhoneListReturn";
import useVisiblePageRefresh from "../../hooks/useVisiblePageRefresh";
import { adminFetch } from "../../utils/admin-fetch";
import { AllDone, planned, promiseItem, RowList, useAgentChecks, when } from "./agents/AgentChecks";
import { AnswerCard, auditItem, fixItem, questionItem, useAgentBoard } from "./agents/AgentBoard";

// A row with no card to open shows all of its words.
function Row({ item, busy, onReview }) {
  return (
    <li className="flex items-center gap-3 px-4 py-3">
      <span className="min-w-0 flex-1">
        <span className="block text-16 font-medium text-ink-primary [overflow-wrap:anywhere]">{item.title}</span>
        {item.fact && <span className={`mt-1 text-14 [overflow-wrap:anywhere] ${onReview ? "line-clamp-2" : "block whitespace-pre-wrap"} ${item.late ? "text-alert-fg" : "text-ink-secondary"}`}>{item.fact}</span>}
      </span>
      {onReview && <Button className="shrink-0" loading={busy === item.id} disabled={Boolean(busy) || item.held} aria-label={`Review: ${item.title}`} onClick={() => onReview(item)}>Review</Button>}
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

// Its result is shown, and Next opens the following item. An answered promise, question or audit opens it by itself.
function ReviewDialog({ open, next, onClose, onDecided, onAnswered, onNext }) {
  const [settled, setSettled] = useState(false);
  const { item, card, problem } = open;
  return (
    <Dialog open size="sm" onClose={onClose} aria-label={item.title}>
      <DialogBody className="relative">
        <CloseButton className="absolute right-2 top-2" onClick={onClose} />
        <div className="pr-10">
          {item.answers && <AnswerCard item={item} onAnswered={onAnswered} />}
          {card && <PendingActionsCard waiting cancelLabel="Drop" actions={[card]} onResolved={() => { setSettled(true); onDecided(item); }} />}
          {problem && <RefusedRequest item={item} problem={problem} onDropped={onClose} />}
        </div>
        {settled && next && <Button onClick={() => onNext(next)}>Next</Button>}
      </DialogBody>
    </Dialog>
  );
}

async function readRequests() {
  const { waiting } = await adminFetch("/admin/intelligence-bar/waiting?from=claude");
  const receivedAt = Date.now();
  return waiting.map((item) => (item.card ? { ...item, card: { ...item.card, receivedAt } } : item));
}

const comingUp = (check) => ({ id: check.id, title: check.what, fact: when(planned(check)) });
const answeredItem = (check) => ({ id: check.id, title: check.what, fact: check.answer });
const without = (id, key = "id") => (list) => list.filter((one) => one[key] !== id);

// `items` have a Review button; `quiet` ones are only read. Requests and fixes share a section but not a read, so each row is held by its own.
function sectionsOf({ requests, checks, board }) {
  return [
    { title: "Approvals", read: requests, held: !requests.known && !board.known,
      items: [...(requests.value || []).map((item) => ({ ...item, held: !requests.known })), ...(board.value?.fixes || []).map((fix) => ({ ...fixItem(fix), held: !board.known }))],
      leave: (id) => board.change((was) => ({ ...was, fixes: without(id, "key")(was.fixes) })) },
    { title: "Promises", read: checks, items: (checks.value?.needsYou || []).map(promiseItem), quiet: (checks.value?.waiting || []).map(comingUp),
      leave: (id) => checks.change((was) => ({ ...was, needsYou: without(id)(was.needsYou) })) },
    { title: "Questions", read: board, items: (board.value?.questions || []).map(questionItem),
      leave: (id) => board.change((was) => ({ ...was, questions: without(id, "key")(was.questions) })) },
    { title: "Audits", read: board, items: (board.value?.audits || []).map(auditItem),
      leave: (id) => board.change((was) => ({ ...was, audits: without(id, "key")(was.audits) })) },
    { title: "Answered", read: checks, items: [], quiet: (checks.value?.answered || []).map(answeredItem) },
  ].map((section) => ({ held: !section.read.known, ...section }));
}

// Every list is drawn together, so a late one never moves a button of another.
function WaitingSections({ sections, busy, onReview }) {
  const reads = sections.map(({ read }) => read);
  const shown = sections.filter(({ items, quiet = [] }) => items.length + quiet.length);
  if (!reads.every(({ answered }) => answered)) return <PhoneListLoading>Loading requests…</PhoneListLoading>;
  if (!shown.length) return reads.every(({ known, error }) => known && !error) ? <AllDone /> : null;
  const firstHeld = shown.find(({ held }) => held);
  return shown.map((section) => (
    <HoldUntilFresh key={section.title} held={section.held} noted={section !== firstHeld}>
      <section aria-label={section.title}>
        <h2 className="mb-2 mt-0 text-16 font-semibold text-ink-primary">{section.title}</h2>
        <RowList>
          {section.items.map((item) => <Row key={item.id} item={item} busy={busy} onReview={onReview} />)}
          {(section.quiet || []).map((item) => <Row key={item.id} item={item} />)}
        </RowList>
      </section>
    </HoldUntilFresh>
  ));
}

// A request asked again has a new id and the same task.
const same = (a, b) => (a.taskId ? a.taskId === b.taskId : a.id === b.id);
function nextAfter(items, item) {
  const at = items.findIndex((one) => same(one, item));
  return [...items.slice(at + 1), ...items.slice(0, Math.max(at, 0))].find((one) => !same(one, item));
}

export default function ApprovalsPage() {
  const checks = useAgentChecks();
  const board = useAgentBoard();
  const requests = useKeptRead("agents:requests", readRequests, { anyWidth: true });
  useVisiblePageRefresh(requests.reread, { intervalMs: 120_000 });
  const [open, setOpen] = useState(null);
  const [busy, setBusy] = useState("");
  const sections = sectionsOf({ requests, checks, board });
  const next = open && nextAfter(sections.flatMap((section) => (section.held ? [] : section.items.filter(({ held }) => !held))), open.item);

  // A card ends after 10 minutes. One that ended is made again at the tap, from the records as they are now.
  const review = async (item) => {
    if (item.answers) { setOpen({ item }); return; }
    if (item.card && item.card.receivedAt + item.card.expiresInMs > Date.now()) { setOpen({ item, card: item.card }); return; }
    setBusy(item.id);
    try {
      const { pendingAction } = await adminFetch("/admin/intelligence-bar/show-again", { method: "POST", body: JSON.stringify({ pending_action_id: item.id }) });
      setOpen({ item, card: { ...pendingAction, receivedAt: Date.now() } });
    } catch (err) { setOpen({ item, problem: err.message || "That did not open." }); }
    setBusy("");
  };
  const decided = (item) => requests.change((was) => was.filter(({ taskId }) => taskId !== item.taskId));
  const answered = (item) => {
    sections.find(({ items }) => items.some(({ id }) => id === item.id))?.leave(item.id);
    if (next) review(next); else setOpen(null);
  };

  return (
    <UiSurface density="comfortable" className="grid grid-cols-1 gap-4 pb-6">
      {requests.error && <ActionFeedback error onRetry={requests.reread}>What Claude asked for did not load.</ActionFeedback>}
      {checks.error && <ActionFeedback error onRetry={checks.reread}>Checks did not load.</ActionFeedback>}
      {board.error && <ActionFeedback error onRetry={board.reread}>Audits and questions did not load.</ActionFeedback>}
      <WaitingSections sections={sections} busy={busy} onReview={review} />
      {open && <ReviewDialog key={open.card?.id || open.item.id} open={open} next={next} onClose={() => { setOpen(null); requests.reread(); }} onDecided={decided} onAnswered={answered} onNext={review} />}
    </UiSurface>
  );
}
