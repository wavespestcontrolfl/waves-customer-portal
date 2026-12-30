// admin-ui-standard: v1
/** What chats promised the owner they would check, with each answer, so he never reopens a chat for it (owner 2026-12-30).
 * GET /admin/agents/checks (server/services/agent-checks.js). Its words are text a chat wrote: shown, never acted on. */
import { useCallback, useEffect, useState } from "react";
import { ActionFeedback, Card, UiSurface } from "../../../components/ui";
import useVisiblePageRefresh from "../../../hooks/useVisiblePageRefresh";
import { formatETDateTime } from "../../../lib/timezone";
import { adminFetch } from "../../../utils/admin-fetch";

const when = (iso) => formatETDateTime(new Date(iso), { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

export const NOTE = "m-0 py-8 text-center text-14 text-ink-secondary";

export function useAgentChecks() {
  const [checks, setChecks] = useState(null);
  const [failed, setFailed] = useState("");
  const load = useCallback(async () => {
    try {
      setChecks(await adminFetch("/admin/agents/checks"));
      setFailed("");
    } catch { setFailed("Checks did not load."); }
  }, []);
  useEffect(() => { load(); }, [load]);
  useVisiblePageRefresh(load, { intervalMs: 120_000 });
  return { checks, failed, load };
}

export function RowList({ children }) {
  return (
    <Card className="overflow-hidden">
      <ul className="m-0 list-none divide-x-0 divide-y divide-solid divide-zinc-200 p-0">{children}</ul>
    </Card>
  );
}

export function CheckRow({ check, late = false, children }) {
  const time = check.answer ? when(check.answered_at) : when(check.due_at);
  return (
    <li className="flex items-center gap-3 px-4 py-3">
      <span className="min-w-0 flex-1">
        <span className="block text-16 font-medium text-ink-primary [overflow-wrap:anywhere]">{check.what}</span>
        {check.answer && <span className="mt-1 block whitespace-pre-wrap text-14 text-ink-primary [overflow-wrap:anywhere]">{check.answer}</span>}
        <span className="mt-1 block text-14 text-ink-secondary [overflow-wrap:anywhere]">
          {late ? <span className="text-alert-fg">No answer since {time}</span> : time}
          {" · "}
          {check.chat_link ? <a href={check.chat_link} target="_blank" rel="noreferrer" className="text-ink-secondary underline">{check.chat}</a> : check.chat}
        </span>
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
  const { checks, failed, load } = useAgentChecks();
  return (
    <UiSurface density="comfortable" className="grid grid-cols-1 gap-4 pb-6">
      {failed && <ActionFeedback error onRetry={load}>{failed}</ActionFeedback>}
      {!checks && !failed && <p role="status" className={NOTE}>Loading checks...</p>}
      {checks && !checks.waiting.length && !checks.answered.length && <p role="status" className={NOTE}>Nothing to check</p>}
      {checks && <Section title="Coming up" checks={checks.waiting} />}
      {checks && <Section title="Answered" checks={checks.answered} />}
    </UiSurface>
  );
}
