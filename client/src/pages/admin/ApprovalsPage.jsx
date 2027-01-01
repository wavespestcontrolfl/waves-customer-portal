// admin-ui-standard: v1
/** "Waiting" in Agents, for the owner (owner "Okay, go." 2026-12-30): what needs him comes first, one card after another from Start.
 * Under it: what he only reads, what Claude is working on, and what finished. Requests come from server/services/intelligence-bar/voice-waiting.js
 * (nothing runs until the button on its card), promises from agents/AgentChecks.jsx, the rest from agents/AgentBoard.jsx. */
import { useEffect, useRef, useState } from "react";
import PendingActionsCard from "../../components/admin/PendingActionsCard";
import { ActionFeedback, Button, CloseButton, Dialog, DialogBody, UiSurface } from "../../components/ui";
import useKeptRead from "../../hooks/useKeptRead";
import { HoldUntilFresh, PhoneListLoading } from "../../hooks/usePhoneListReturn";
import useVisiblePageRefresh from "../../hooks/useVisiblePageRefresh";
import { adminFetch } from "../../utils/admin-fetch";
import { AllDone, planned, promiseItem, RowList, useAgentChecks, when } from "./agents/AgentChecks";
import CardEdit from "./agents/CardEdit";
import { SomethingDifferent } from "./agents/OwnerWords";
import { AnswerCard, auditItem, callItem, fixItem, questionItem, useAgentBoard } from "./agents/AgentBoard";

const FACT = { due: "font-medium text-alert-fg", late: "text-alert-fg" };
function Row({ item, children }) {
  const cut = children && !item.whole;
  return (
    <li className="flex items-center gap-3 px-4 py-3">
      <span className="min-w-0 flex-1">
        <span className="block text-16 font-medium text-ink-primary [overflow-wrap:anywhere]">{item.title}</span>
        {item.fact && <span className={`mt-1 text-14 [overflow-wrap:anywhere] ${cut ? "line-clamp-2" : "block whitespace-pre-wrap"} ${FACT[item.due ? "due" : item.late ? "late" : ""] || "text-ink-secondary"}`}>{item.fact}</span>}
      </span>
      {children}
    </li>
  );
}

function RowButton({ item, word, busy, onOpen }) {
  return <Button variant={word === "Decide" ? "primary" : "row"} className="shrink-0" loading={busy === item.id} disabled={Boolean(busy) || item.held} aria-label={`${word}: ${item.title}`} onClick={() => onOpen(item)}>{word}</Button>;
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
    } catch (err) { setFailed(err.message || "That was not saved."); setBusy(false); }
  };
  return (
    <div className="grid gap-3">
      <h2 className="m-0 text-18 font-semibold text-ink-primary [overflow-wrap:anywhere]">{item.title}</h2>
      <ActionFeedback error>{failed}</ActionFeedback>
      <Button variant="ghost" className="justify-self-start" loading={busy} onClick={drop}>{item.no}</Button>
    </div>
  );
}

// Its result is shown, and Next opens the following item. An answered promise, question or audit opens it by itself.
function ReviewDialog({ open, left, next, onClose, onDecided, onAnswered, onNext, onReplaced }) {
  const { item, card, problem } = open;
  const [settled, setSettled] = useState(false);
  const [editing, setEditing] = useState(false);
  // He may have closed this card, or opened another, before the answer was saved.
  const here = useRef(false);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);
  const said = () => onAnswered(item, here.current);
  return (
    <Dialog open size="sm" onClose={onClose} aria-label={item.title}>
      <DialogBody className="relative">
        <CloseButton className="absolute right-2 top-2" onClick={onClose} />
        <div className="pr-10">
          {left > 1 && <p className="m-0 mb-1 text-14 text-ink-secondary">{left} left</p>}
          {item.due && <p className="m-0 mb-1 text-14 font-medium text-alert-fg">{item.fact}</p>}
          {item.answers && <AnswerCard item={item} onAnswered={said} />}
          {editing && <CardEdit item={item} cardId={card.id} onSaved={(made) => onReplaced({ ...made, note: null })} onBack={() => setEditing(false)} />}
          {card && !editing && <PendingActionsCard waiting why={item.why} cancelLabel={item.no} actions={[card]} onEdit={item.edit?.length ? () => setEditing(true) : undefined} onReplaced={onReplaced} onResolved={() => { setSettled(true); onDecided(item); }} />}
          {card && !editing && !settled && <SomethingDifferent cardId={card.id} note={item.note} onSent={said} />}
          {problem && <RefusedRequest item={item} problem={problem} onDropped={onClose} />}
        </div>
        {settled && next && <Button onClick={() => onNext(next)}>Next</Button>}
      </DialogBody>
    </Dialog>
  );
}

async function readRequests() {
  const { waiting, finished } = await adminFetch("/admin/intelligence-bar/waiting?from=claude");
  const receivedAt = Date.now();
  return { finished, waiting: waiting.map((item) => (item.card ? { ...item, card: { ...item.card, receivedAt } } : item)) };
}

const comingUp = (check) => ({ id: check.id, title: check.what, fact: when(planned(check)) });
// What became of the chat his answer started (server/services/claude-answers.js). No start is no news: a chat still reads it.
const STARTED = { starting: "Claude is starting", working: "Claude is on it", missed: "Not picked up", stopped: "Not finished" };
const toldClaude = (at, start) => `${STARTED[start] || "Answered, waiting for Claude"}, ${when(at)}`;
const saidItem = (starts) => (check) => ({ id: check.id, title: check.ask || check.what, fact: toldClaude(check.owner_answered_at, starts[`${check.id} ${check.owner_answered_at}`]) });
// He can still open the card, with its deadline, and decide it.
const notedItem = (starts) => (request) => ({ id: request.id, title: request.title, fact: toldClaude(request.note.at, starts[request.note.id]), opens: request });
const answeredItem = (check) => ({ id: check.id, title: check.what, fact: check.answer, at: check.answered_at });
const endedItem = (request) => ({ ...request, fact: `${request.fact} ${when(request.at)}`, whole: true });
const usedWords = ({ used, used_at: at }) => (used ? `Used ${used} ${used === 1 ? "time" : "times"}, last ${when(at)}` : "Not used yet");
const keptItem = (kept) => ({ id: kept.id, title: kept.ask, fact: `${kept.answer}\n${usedWords(kept)}`, whole: true });
const without = (id, key = "id") => (list) => list.filter((one) => one[key] !== id);

/** Each list of the page. An item carries its read's hold, so a stale one cannot be tapped, and how it leaves once answered. */
function listsOf({ requests, checks, board }) {
  const from = (read, list, leave) => list.map((item) => ({ ...item, held: !read.known, leave }));
  const ofBoard = (key, toItem) => from(board, (board.value?.[key] || []).map(toItem), (id) => board.change((was) => ({ ...was, [key]: without(id, "key")(was[key]) })));
  const { starts = {}, ...told } = checks.value || {};
  const promises = from(checks, (told.needsYou || []).map(promiseItem), (id) => checks.change((was) => ({ ...was, needsYou: without(id)(was.needsYou) })));
  const asked = from(requests, requests.value?.waiting || []);
  const ended = from(requests, (requests.value?.finished || []).map(endedItem));
  return {
    // A deadline first, then calls, his answers to chats, fixes and questions.
    decide: [...asked.filter(({ note }) => !note), ...ofBoard("calls", callItem), ...promises.filter(({ late }) => !late), ...ofBoard("fixes", fixItem), ...ofBoard("questions", questionItem)],
    read: [...promises.filter(({ late }) => late), ...ofBoard("audits", auditItem)],
    working: [...asked.filter(({ note }) => note).map(notedItem(starts)), ...(told.ownerAnswered || []).map(saidItem(starts)), ...(told.waiting || []).map(comingUp)],
    kept: from(checks, (told.savedAnswers || []).map(keptItem)),
    done: ended.filter(({ done }) => done),
    finished: [...ended.filter(({ done }) => !done), ...(told.answered || []).map(answeredItem)].sort((a, b) => new Date(b.at) - new Date(a.at)),
  };
}

function Section({ title, items, children }) {
  if (!items.length) return null;
  return (
    <section aria-label={title}>
      <h2 className="mb-2 mt-0 text-16 font-semibold text-ink-primary">{title}</h2>
      <RowList>{items.map(children)}</RowList>
    </section>
  );
}

function Fold({ title, items, children }) {
  if (!items.length) return null;
  return (
    <details>
      <summary className="min-h-11 cursor-pointer py-3 text-16 font-semibold text-ink-primary">{title} ({items.length})</summary>
      <RowList>{items.map(children)}</RowList>
    </details>
  );
}

// Fifteen seconds a card.
const minutes = (cards) => Math.max(1, Math.round(cards / 4));

function NeedYou({ items, busy, onOpen }) {
  if (!items.length) return null;
  const first = items.find(({ held }) => !held);
  return (
    <section aria-label="Needs you" className="grid gap-3">
      <div>
        <h2 className="m-0 text-22 font-semibold text-ink-primary">{items.length} {items.length === 1 ? "needs" : "need"} you</h2>
        <p className="m-0 text-14 text-ink-secondary">About {minutes(items.length)} {minutes(items.length) === 1 ? "minute" : "minutes"}</p>
      </div>
      <Button className="w-full md:w-48" disabled={!first || Boolean(busy)} onClick={() => onOpen(first)}>Start</Button>
      <RowList>{items.map((item) => <Row key={item.id} item={item}><RowButton item={item} word="Decide" busy={busy} onOpen={onOpen} /></Row>)}</RowList>
    </section>
  );
}

// A request that finished by itself can be put back, what Claude did without asking can be undone, and a kept answer can be dropped.
const reopen = (item) => adminFetch("/admin/intelligence-bar/waiting/reopen", { method: "POST", body: JSON.stringify({ pending_action_id: item.id }) });
const forget = (item) => adminFetch(`/admin/agents/saved-answers/${item.id}`, { method: "DELETE" });
const undo = (item) => adminFetch(`/admin/agents/done/${item.done.id}/undo`, { method: "POST" });
function PutBack({ item, word, save, onBack }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState("");
  const back = async () => {
    setBusy(true);
    try {
      await save(item);
      onBack();
    } catch (err) { setFailed(err.message || "That was not saved."); setBusy(false); }
  };
  if (failed) return <ActionFeedback error>{failed}</ActionFeedback>;
  return <Button variant="row" className="shrink-0" loading={busy} disabled={item.held} aria-label={`${word}: ${item.title}`} onClick={back}>{word}</Button>;
}

// Every list is drawn together, so a late one never moves a button of another.
function WaitingLists({ lists, reads, busy, onOpen, onBack, onForgot }) {
  if (!reads.every(({ answered }) => answered)) return <PhoneListLoading>Loading requests…</PhoneListLoading>;
  const clear = !lists.decide.length && !lists.read.length && reads.every(({ known, error }) => known && !error);
  return (
    <HoldUntilFresh held={!reads.some(({ known }) => known)}>
      <div className="grid grid-cols-1 gap-5">
        {clear && <AllDone />}
        <NeedYou items={lists.decide} busy={busy} onOpen={onOpen} />
        <Section title="To read" items={lists.read}>{(item) => <Row key={item.id} item={item}><RowButton item={item} word="Read" busy={busy} onOpen={onOpen} /></Row>}</Section>
        <Fold title="Done for you" items={lists.done}>{(item) => <Row key={item.id} item={item}>{!item.done.undone && <PutBack item={item} word="Undo" save={undo} onBack={onBack} />}</Row>}</Fold>
        <Fold title="Claude is working on" items={lists.working}>{(item) => <Row key={item.id} item={item}>{item.opens && <RowButton item={item.opens} word="Open" busy={busy} onOpen={onOpen} />}</Row>}</Fold>
        <Fold title="Answers Claude uses" items={lists.kept}>{(item) => <Row key={item.id} item={item}><PutBack item={item} word="Remove" save={forget} onBack={onForgot} /></Row>}</Fold>
        <Fold title="Finished" items={lists.finished}>{(item) => <Row key={item.id} item={item}>{item.reopens && <PutBack item={item} word="Reopen" save={reopen} onBack={onBack} />}</Row>}</Fold>
      </div>
    </HoldUntilFresh>
  );
}

// A request asked again has a new id and the same task.
const same = (a, b) => (a.taskId ? a.taskId === b.taskId : a.id === b.id);
function nextAfter(items, item) {
  const at = items.findIndex((one) => same(one, item));
  return [...items.slice(at + 1), ...items.slice(0, Math.max(at, 0))].find((one) => !same(one, item));
}

// The card the server made in place of the item's own: shown again, or with his change in it.
const madeAgain = (item, { pendingAction, by, edit = item.edit, note = item.note }) => ({
  item: { ...item, id: pendingAction.id, title: pendingAction.contract?.plain?.title || item.title, due: null, ...by, edit, note },
  card: { ...pendingAction, receivedAt: Date.now() },
});

export default function ApprovalsPage() {
  const checks = useAgentChecks();
  const board = useAgentBoard();
  const requests = useKeptRead("agents:waiting", readRequests, { anyWidth: true });
  useVisiblePageRefresh(requests.reread, { intervalMs: 120_000 });
  const [open, setOpen] = useState(null);
  const [busy, setBusy] = useState("");
  const lists = listsOf({ requests, checks, board });
  const next = open && nextAfter([...lists.decide, ...lists.read].filter(({ held }) => !held), open.item);
  const left = open && lists.decide.some((one) => same(one, open.item)) ? lists.decide.length : 0;

  // A card ends after 10 minutes. One that ended is made again at the tap, from the records as they are now.
  const review = async (item) => {
    if (item.answers) { setOpen({ item }); return; }
    if (item.card && item.card.receivedAt + item.card.expiresInMs > Date.now()) { setOpen({ item, card: item.card }); return; }
    setBusy(item.id);
    try {
      setOpen(madeAgain(item, await adminFetch("/admin/intelligence-bar/show-again", { method: "POST", body: JSON.stringify({ pending_action_id: item.id }) })));
    } catch (err) { setOpen({ item, problem: err.message || "That did not open." }); }
    setBusy("");
  };
  const decided = (item) => requests.change((was) => ({ ...was, waiting: was.waiting.filter(({ taskId }) => taskId !== item.taskId) }));
  // He may have closed the card, or opened another, before the answer came.
  const replaced = (from, made) => {
    setOpen((now) => (now?.card?.id === from ? madeAgain(now.item, made) : now));
    requests.reread();
  };
  const answered = (item, here) => {
    if (item.taskId) decided(item); else item.leave(item.id);
    // What he said moves to what Claude is working on.
    requests.reread();
    checks.reread();
    if (!here) return;
    if (next) review(next); else setOpen(null);
  };

  return (
    <UiSurface density="comfortable" className="grid grid-cols-1 gap-4 pb-6">
      {requests.error && <ActionFeedback error onRetry={requests.reread}>What Claude asked for did not load.</ActionFeedback>}
      {checks.error && <ActionFeedback error onRetry={checks.reread}>Checks did not load.</ActionFeedback>}
      {board.error && <ActionFeedback error onRetry={board.reread}>Audits and questions did not load.</ActionFeedback>}
      <WaitingLists lists={lists} reads={[requests, checks, board]} busy={busy} onOpen={review} onBack={requests.reread} onForgot={checks.reread} />
      {open && <ReviewDialog key={open.card?.id || open.item.id} open={open} left={left} next={next} onClose={() => { setOpen(null); requests.reread(); checks.reread(); }} onDecided={decided} onAnswered={answered} onNext={review} onReplaced={(made) => replaced(open.card.id, made)} />}
    </UiSurface>
  );
}
