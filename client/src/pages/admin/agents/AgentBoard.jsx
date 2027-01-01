// admin-ui-standard: v1
/** Suggested fixes, calls, questions and audits in Agents, Waiting (owner "Yes" 2026-12-30): what the AI saved from a call that may be a mix-up, for the
 * owner to say Right or Wrong, and audits that found a problem. GET /admin/agents/board (server/services/agent-board.js). A tap
 * on a question changes no record; a tap on a call card accepts the estimate or closes the card. */
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { PlainQuestion } from "../../../components/admin/PlainActionCard";
import { ActionFeedback, Button } from "../../../components/ui";
import useKeptRead from "../../../hooks/useKeptRead";
import useVisiblePageRefresh from "../../../hooks/useVisiblePageRefresh";
import { adminFetch } from "../../../utils/admin-fetch";
import { when } from "./AgentChecks";
import { AnswerForm } from "./OwnerWords";

export function useAgentBoard() {
  const read = useKeptRead("agents:board", () => adminFetch("/admin/agents/board"), { anyWidth: true });
  useVisiblePageRefresh(read.reread, { intervalMs: 120_000 });
  return read;
}

const boardItem = (item, fact, plain, answers) => ({
  id: item.key, title: item.title, fact, answers, plain: { title: item.title, ...plain },
  link: item.customer_id && { to: `/admin/customers?customerId=${encodeURIComponent(item.customer_id)}`, label: "Open customer" },
  send: (answer) => adminFetch("/admin/agents/board/answer", { method: "POST", body: JSON.stringify({ key: item.key, answer }) }),
});

export const questionItem = (item) => boardItem(item, item.fact, { place: item.place, rows: item.rows }, [["right", "Right"], ["wrong", "Wrong"]]);

// A fix Claude built and tested. Approve lets a chat ship it; Drop ends it.
export const fixItem = (item) => boardItem(item, item.fact, { from: item.from, to: item.to, rows: item.rows }, [["yes", "Approve"], ["no", "Drop", "ghost"]]);

const ACCEPT = { call_prepay_choice: "accept-call-prepay", call_phone_yes: "accept-call-phone-yes" };
const KEEP = ["not_needed", "Keep estimate open", "ghost"];
// A call review card that is his to decide (server/services/call-cards-waiting.js). Accept runs on the card's own route.
// `load`: the terms Accept covers are read when he opens the card, not for the list.
export function callItem(item) {
  const settles = !ACCEPT[item.kind];
  const answers = settles ? [["done", "Done"], ["not_needed", "Not needed", "ghost"]] : [item.accept && ["accept", "Accept"], KEEP].filter(Boolean);
  const shown = boardItem(item, item.fact, { place: item.place, quote: item.quote, rows: item.rows, lines: item.lines, warnings: item.warnings }, answers);
  const accept = ({ id, ...seen }) => adminFetch(`/admin/triage/${id}/${ACCEPT[item.kind]}`, { method: "POST", body: JSON.stringify(seen) });
  return {
    ...shown,
    load: !settles && !("accept" in item) ? async () => callItem(await adminFetch(`/admin/agents/board/card/${encodeURIComponent(item.key)}`)) : null,
    link: item.call_id ? { to: `/admin/communications#tab=calls&call=${encodeURIComponent(item.call_id)}`, label: "Open call" } : shown.link,
    send: (answer) => (answer === "accept" ? accept(item.accept) : shown.send(answer)),
  };
}

export function auditItem(item) {
  const fact = [item.fact, item.at && when(item.at)].filter(Boolean).join(" ");
  return boardItem(item, fact, { lines: [fact] }, [["done", "Done"]]);
}

const LINK = "inline-flex min-h-[44px] items-center text-14 text-ink-primary underline";

function CardLink({ link }) {
  if (link.to) return <Link to={link.to} className={LINK}>{link.label}</Link>;
  return <a href={link.href} target="_blank" rel="noreferrer" className={LINK}>{link.label}</a>;
}

/** One promise, question or audit, in the words and layout of an approval card. */
export const AnswerCard = ({ item, onAnswered }) => (item.load ? <LoadedCard key={item.id} item={item} onAnswered={onAnswered} /> : <Answers item={item} onAnswered={onAnswered} />);

function LoadedCard({ item, onAnswered }) {
  const [full, setFull] = useState(null);
  const [failed, setFailed] = useState("");
  const [tries, setTries] = useState(0);
  useEffect(() => {
    let here = true;
    setFailed("");
    item.load().then((read) => { if (here) setFull(read); }, (err) => { if (here) setFailed(err.message || "Could not load this card."); });
    return () => { here = false; };
  // The card he opened stays as he read it, also when the list behind it is read again.
  }, [item.id, tries]);
  if (full) return <Answers item={full} onAnswered={() => onAnswered(item)} />;
  return (
    <>
      <PlainQuestion plain={{ title: item.title }} />
      {failed ? <ActionFeedback error onRetry={() => setTries((n) => n + 1)}>{failed}</ActionFeedback> : <p role="status" className="m-0 text-14 text-ink-secondary">Loading…</p>}
      {item.link && <CardLink link={item.link} />}
    </>
  );
}

function Answers({ item, onAnswered }) {
  const [busy, setBusy] = useState("");
  const [failed, setFailed] = useState("");
  const [saved, setSaved] = useState(null);
  const say = async (answer, send) => {
    setBusy(answer);
    setFailed("");
    try {
      const { warnings } = (await send(answer)) || {};
      if (warnings?.length) setSaved(warnings); else onAnswered(item);
    } catch (err) { setFailed(err.message || "That was not saved."); setBusy(""); }
  };
  const buttons = item.answers.map(([answer, label, variant]) => (
    <Button key={answer} type="button" variant={item.reply ? "ghost" : variant} loading={busy === answer} disabled={Boolean(busy)} onClick={() => say(answer, item.send)}>{label}</Button>
  ));
  // It went through, and something after it did not: he reads that before the next card.
  if (saved) {
    return (
      <div role="status" className="grid gap-3">
        <h2 className="m-0 text-18 font-semibold text-ink-primary">Accepted</h2>
        {saved.map((line) => <p key={line} className="m-0 text-14 text-alert-fg">{line}</p>)}
        <Button className="justify-self-start" onClick={() => onAnswered(item)}>Next</Button>
      </div>
    );
  }
  return (
    <>
      <PlainQuestion plain={item.plain} />
      {failed && <ActionFeedback error>{failed}</ActionFeedback>}
      {item.reply ? <AnswerForm choices={item.choices} canKeep={item.canKeep} busy={busy} say={(words, nextTime) => say(words, (said) => item.reply(said, nextTime))}>{buttons}</AnswerForm> : <div className="flex flex-wrap gap-2">{buttons}</div>}
      {item.link && <CardLink link={item.link} />}
    </>
  );
}
