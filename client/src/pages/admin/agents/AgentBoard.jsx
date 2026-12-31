// admin-ui-standard: v1
/** Suggested fixes, questions and audits in Agents, Waiting (owner "Yes" 2026-12-30): what the AI saved from a call that may be a mix-up, for the
 * owner to say Right or Wrong, and audits that found a problem. GET /admin/agents/board (server/services/agent-board.js). A tap
 * changes no record. */
import { useState } from "react";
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
export function AnswerCard({ item, onAnswered }) {
  const [busy, setBusy] = useState("");
  const [failed, setFailed] = useState("");
  const say = async (answer, send) => {
    setBusy(answer);
    setFailed("");
    try {
      await send(answer);
      onAnswered(item);
    } catch (err) { setFailed(err.message || "That was not saved."); setBusy(""); }
  };
  const buttons = item.answers.map(([answer, label, variant]) => (
    <Button key={answer} type="button" variant={item.reply ? "ghost" : variant} loading={busy === answer} disabled={Boolean(busy)} onClick={() => say(answer, item.send)}>{label}</Button>
  ));
  return (
    <>
      <PlainQuestion plain={item.plain} />
      {failed && <ActionFeedback error>{failed}</ActionFeedback>}
      {item.reply ? <AnswerForm choices={item.choices} canKeep={item.canKeep} busy={busy} say={(words, nextTime) => say(words, (said) => item.reply(said, nextTime))}>{buttons}</AnswerForm> : <div className="flex flex-wrap gap-2">{buttons}</div>}
      {item.link && <CardLink link={item.link} />}
    </>
  );
}
