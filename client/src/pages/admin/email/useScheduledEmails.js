import { useCallback, useEffect, useRef, useState } from "react";
import { keepLastList, readLastList } from "../../../lib/adminReadCache";
import { adminFetch } from "./emailApi";

export const LIST_RETRY_MS = 30 * 1000;
const TAB_KEY = "email:scheduled-tab";
const ANY_WIDTH = { anyWidth: true };

// The Email > Scheduled list. `enabled` stays false until the list loads, so
// the Send arrow and the tab stay hidden while the list is unreadable.
export default function useScheduledEmails(active) {
  const [state, setState] = useState({ enabled: false, emails: [], loading: false, error: false });
  // The tab was there last time, so it keeps its place while the list is read. The arrow still waits for the list.
  const [hadTab] = useState(() => readLastList(TAB_KEY, ANY_WIDTH) === true);
  const [pendingId, setPendingId] = useState(null);
  // Reloads can finish out of order: only the newest one publishes.
  const latest = useRef(0);

  const reload = useCallback(async () => {
    const seq = ++latest.current;
    setState((current) => ({ ...current, loading: true, error: false }));
    try {
      const response = await adminFetch("/api/admin/email/scheduled");
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      if (seq !== latest.current) return;
      keepLastList(TAB_KEY, true, ANY_WIDTH);
      setState({ enabled: true, emails: Array.isArray(data.emails) ? data.emails : [], loading: false, error: false });
    } catch {
      if (seq !== latest.current) return;
      // Fail closed: an unreadable list hides the arrow and the tab.
      setState((current) => ({ ...current, enabled: false, loading: false, error: true }));
    }
  }, []);

  useEffect(() => {
    if (active) reload();
  }, [active, reload]);

  // A failed list hides the tab and the arrow (fail closed), which also hides
  // its Try again: retry by itself while the page stays open.
  useEffect(() => {
    if (!active || !state.error) return undefined;
    const timer = setTimeout(reload, LIST_RETRY_MS);
    return () => clearTimeout(timer);
  }, [active, state.error, reload]);

  // Cancels on the server, which hands the text back once. Returns the draft,
  // or null with the server's reason. A lost answer is not retried: the
  // server may already have used up the copy, and the list then shows the
  // text read-only (Show text).
  const cancel = async (id) => {
    if (pendingId) return { draft: null };
    setPendingId(id);
    try {
      const response = await adminFetch(`/api/admin/email/scheduled/${encodeURIComponent(id)}/cancel`, { method: "POST" });
      const data = await response.json().catch(() => null);
      if (!data || response.status >= 500 || (response.ok && !data.draft)) throw new Error("Cancel outcome unknown");
      if (!response.ok) return { draft: null, error: data.error || "The scheduled email was not cancelled. Try again." };
      return { draft: data.draft };
    } catch {
      return { draft: null, error: "The cancel was not confirmed. If the email now shows as Cancelled, tap Show text to see it (and check the Gmail Sent folder if the row says it may have gone out)." };
    } finally {
      setPendingId(null);
      reload();
    }
  };

  const queued = state.emails.filter((row) => row.status === "scheduled").length;
  return { ...state, tabVisible: state.enabled || state.emails.length > 0 || (hadTab && !state.error), reload, cancel, pendingId, tabLabel: queued ? `Scheduled (${queued})` : "Scheduled" };
}

// The Email page's view of schedule send: its tab (between Inbox and Blocked,
// only with the gate on), which pane shows, a fresh list on entering
// Scheduled, and the editor extended with the arrow menu's two inputs.
export function useScheduledSection({ active, tab, editor, baseSections }) {
  const scheduled = useScheduledEmails(active);
  // The tab and the arrow show once the list has loaded, and the tab also
  // shows while emails remain to manage after a failed reload.
  const { tabVisible } = scheduled;
  const showScheduled = tab === "scheduled" && tabVisible;
  // Scheduled with nothing to show falls back to Inbox.
  const pane = tab === "blocked" ? "blocked" : showScheduled ? "scheduled" : "inbox";
  const { reload } = scheduled;
  useEffect(() => { if (showScheduled) reload(); }, [showScheduled, reload]);
  const sections = tabVisible
    ? [baseSections[0], { key: "scheduled", label: scheduled.tabLabel }, ...baseSections.slice(1)]
    : baseSections;
  const mailEditor = { ...editor, scheduleEnabled: scheduled.enabled, onScheduled: reload };
  return { scheduled, sections, pane, mailEditor };
}
