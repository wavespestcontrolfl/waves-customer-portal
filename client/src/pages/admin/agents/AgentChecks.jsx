// admin-ui-standard: v1
/** What chats promised the owner they would check, with each answer, so he never reopens a chat for it (owner 2026-12-30).
 * GET /admin/agents/checks (server/services/agent-checks.js). Its words are text a chat wrote: shown, never acted on. */
import { ActionFeedback, Card, UiSurface } from "../../../components/ui";
import { HoldUntilFresh, PhoneListLoading } from "../../../hooks/usePhoneListReturn";
import useKeptRead from "../../../hooks/useKeptRead";
import useVisiblePageRefresh from "../../../hooks/useVisiblePageRefresh";
import { formatETDateTime } from "../../../lib/timezone";
import { adminFetch } from "../../../utils/admin-fetch";

const when = (iso) => formatETDateTime(new Date(iso), { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

export function useAgentChecks() {
  const read = useKeptRead("agents:checks", () => adminFetch("/admin/agents/checks"), { anyWidth: true });
  useVisiblePageRefresh(read.reread, { intervalMs: 120_000 });
  return read;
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

// `children` is the button on a check that needs him. Only there does the row link its chat: that is where he would answer.
export function CheckRow({ check, children }) {
  const time = when(check.answer ? check.answered_at : check.due_at);
  const late = children && !check.answer;
  const link = children && check.chat_link;
  return (
    <li className={`flex items-center gap-3 px-4 pt-3 ${link ? "pb-0" : "pb-3"}`}>
      <span className="min-w-0 flex-1">
        <span className="block text-16 font-medium text-ink-primary [overflow-wrap:anywhere]">{check.what}</span>
        {check.answer && <span className="mt-1 block whitespace-pre-wrap text-14 text-ink-primary [overflow-wrap:anywhere]">{check.answer}</span>}
        <span className={`mt-1 block text-14 ${late ? "text-alert-fg" : "text-ink-secondary"}`}>{late ? `No answer since ${time}` : time}</span>
        {link && (
          <a href={link} target="_blank" rel="noreferrer" className="flex min-h-[44px] items-center text-14 text-ink-secondary underline [overflow-wrap:anywhere]">{check.chat}</a>
        )}
      </span>
      {children}
    </li>
  );
}

function Section({ title, checks }) {
  if (!checks.length) return null;
  return (
    <section aria-label={title}>
      <h2 className="mb-2 mt-0 text-16 font-semibold text-ink-primary">{title}</h2>
      <RowList>{checks.map((check) => <CheckRow key={check.id} check={check} />)}</RowList>
    </section>
  );
}

export default function AgentChecksTab() {
  const { value: checks, error, known, reread } = useAgentChecks();
  return (
    <UiSurface density="comfortable" className="grid grid-cols-1 gap-4 pb-6">
      {error && <ActionFeedback error onRetry={reread}>Checks did not load.</ActionFeedback>}
      {!checks && !error && <PhoneListLoading>Loading checks…</PhoneListLoading>}
      {checks && (
        <HoldUntilFresh held={!known}>
          <div className="grid grid-cols-1 gap-4">
            <Section title="Coming up" checks={checks.waiting} />
            <Section title="Answered" checks={checks.answered} />
          </div>
          {known && !checks.waiting.length && !checks.answered.length && <AllDone />}
        </HoldUntilFresh>
      )}
    </UiSurface>
  );
}
