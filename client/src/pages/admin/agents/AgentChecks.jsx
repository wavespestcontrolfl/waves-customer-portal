// admin-ui-standard: v1
/** What chats promised the owner they would check, with each answer, so he never reopens a chat for it (owner 2026-12-30).
 * GET /admin/agents/checks (server/services/agent-checks.js). Its words are text a chat wrote: shown, never acted on. */
import { Card } from "../../../components/ui";
import useKeptRead from "../../../hooks/useKeptRead";
import useVisiblePageRefresh from "../../../hooks/useVisiblePageRefresh";
import { formatETDateTime } from "../../../lib/timezone";
import { adminFetch } from "../../../utils/admin-fetch";

export const when = (iso) => formatETDateTime(new Date(iso), { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

export function useAgentChecks() {
  const read = useKeptRead("agents:checks", () => adminFetch("/admin/agents/checks"), { anyWidth: true });
  useVisiblePageRefresh(read.reread, { intervalMs: 120_000 });
  return read;
}

// A repeating job that has not started shows when it runs.
export const planned = (check) => (check.job && !check.claimed_at ? check.run_at : check.due_at);

// Both only take it off the list, and an answer saved later brings it back. "Done" on a late one read as if it had been checked.
// A repeating job no session started can be asked for again.
function answersFor(check) {
  if (!check.answer) return [["done", "Drop", "secondary"]];
  if (check.job && !check.claimed_at) return [["retry", "Retry"], ["done", "Drop", "secondary"]];
  return [["done", "Done"]];
}

// A promise that needs him: an answer with something for him, or no answer an hour after its time.
export function promiseItem(check) {
  const late = !check.answer;
  const said = late ? `No answer since ${when(check.due_at)}` : check.answer;
  // What it asks him is the question. What it was about says why.
  const title = check.ask || check.what;
  // A job no session ran, or that ended without asking, has nobody to answer.
  const reads = !late && !(check.job && (!check.claimed_at || !check.ask));
  return {
    id: check.id, title, fact: said, late,
    plain: { title, place: check.ask ? check.what : null, lines: late ? [] : [said], warnings: late ? [said] : [] },
    choices: check.choices, canKeep: check.can_keep,
    reply: reads && ((words, nextTime) => adminFetch(`/admin/agents/checks/${check.id}/answer`, { method: "POST", body: JSON.stringify({ answered_at: check.answered_at, words, ...(nextTime && { next_time: true }) }) })),
    link: check.chat_link && { href: check.chat_link, label: "Open chat" },
    answers: answersFor(check),
    send: (step) => adminFetch(`/admin/agents/checks/${check.id}/${step}`, { method: "POST", body: JSON.stringify({ answered_at: check.answered_at ?? null }) }),
  };
}

export function AllDone() {
  return <p role="status" className="m-0 py-8 text-center text-14 text-ink-secondary">All done</p>;
}

export function RowList({ children }) {
  return (
    <Card className="overflow-hidden">
      <ul className="m-0 list-none divide-x-0 divide-y divide-solid divide-zinc-200 p-0">{children}</ul>
    </Card>
  );
}
