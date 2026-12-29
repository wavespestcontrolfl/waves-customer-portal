// Communications -> Voicemail tab (owner 2026-12-21): every voicemail, Open or Done. Done and
// Reopen (/admin/voicemail/:id/done) send nothing to a customer; a call back, a text, an email or a portal message
// from a person, or an answered call, counts as done too (/admin/voicemail/returned). Each write re-reads the list (loadState, CallLogTabV2
// useVoicemailList), which re-reads the tab count (/admin/voicemail/summary).
import React, { useEffect, useState } from "react";
import { PhoneListLoading } from "../../../hooks/usePhoneListReturn";
import { ActionFeedback, Button } from "../../../components/ui";
import { adminFetch } from "../../../utils/admin-fetch";
import { CallSection } from "./CallRow";

const PAGE = 25;
const RETURNED_MAX = 200;
const RETURN_LABEL = { call: "Called back", text: "Texted back", email: "Emailed back", portal: "Answered in the portal", answered: "Answered", ai_answered: "AI answered" };

// Open inbound voicemails a return answered: id -> { via, at }, read in batches of the route's cap for every
// loaded voicemail. Re-read whenever the list reloads (refreshKey), which it does each minute. A failed read keeps
// the last answer and says so (failed), so an unchecked voicemail is never shown as surely open.
function useReturned(voicemails, refreshKey) {
  const [returned, setReturned] = useState({});
  const [failed, setFailed] = useState(false);
  const ids = voicemails.filter((c) => c.direction === "inbound" && !c.voicemail_done_at).map((c) => c.id).join(",");
  useEffect(() => {
    if (!ids) return undefined;
    let live = true;
    const all = ids.split(",");
    const batches = Array.from({ length: Math.ceil(all.length / RETURNED_MAX) }, (_, i) => all.slice(i * RETURNED_MAX, (i + 1) * RETURNED_MAX));
    Promise.all(batches.map((batch) => adminFetch(`/admin/voicemail/returned?ids=${batch.join(",")}`)))
      .then((reads) => {
        if (!live) return;
        setReturned(Object.fromEntries(reads.flatMap((d) => d?.returned || []).map((r) => [r.id, r])));
        setFailed(false);
      })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [ids, refreshKey]);
  return { returned, failed };
}

// A row's newest Done or Reopen, as ms.
const writtenAt = (r) => Math.max(Date.parse(r?.voicemail_done_at) || 0, Date.parse(r?.voicemail_reopened_at) || 0);

// A promised callback closes through the promise itself. The answer carries the version Undo has to name.
async function savePromise(promise, done) {
  const body = { action: done ? "fulfill" : "reopen", expected_at: promise.updated_at };
  const { commitment } = await adminFetch(`/admin/call-recordings/commitments/${encodeURIComponent(promise.id)}`, { method: "PATCH", body: JSON.stringify(body) });
  return { id: promise.id, updated_at: commitment.updated_at };
}

// Writes Done, or takes it back, on the call itself and on each promise, and reports each one as it saves.
async function saveDone(id, done, { itself = true, promises = [] } = {}, { onCall, onPromise }) {
  if (itself) onCall(await adminFetch(`/admin/voicemail/${encodeURIComponent(id)}/done`, { method: done ? "POST" : "DELETE" }));
  for (const promise of promises) onPromise(await savePromise(promise, done));
}

// Done, Reopen and Undo for a waiting call: a voicemail on either tab, or a missed call or a promised callback on Calls.
// `owed`: the promises Done closes, and whether the call itself waits too.
export function useCallDone(returned, reload) {
  // id -> { doneAt, at }: this screen's last write, kept only until the list catches up with it, so a later
  // return or another screen's change shows.
  const [overrides, setOverrides] = useState({});
  const [savingId, setSavingId] = useState(null);
  const [notice, setNotice] = useState(null);
  const doneAt = (c) => {
    const mine = overrides[c.id];
    if (mine && writtenAt(c) < mine.at) return mine.doneAt;
    const back = returned[c.id]?.at;
    return c.voicemail_done_at || (Date.parse(back) > writtenAt(c) ? back : null);
  };
  const setDone = async (c, done, name, waits) => {
    // What Undo can still take back on this call. It follows each write, so a half-saved Done or Undo keeps it.
    let owed = notice?.call?.id === c.id ? notice.owed : { itself: false, promises: [] };
    setSavingId(c.id);
    setNotice(null);
    try {
      await saveDone(c.id, done, waits, {
        onCall: (row) => {
          setOverrides((prev) => ({ ...prev, [c.id]: { doneAt: row?.voicemail_done_at || null, at: writtenAt(row) } }));
          owed = { ...owed, itself: done };
        },
        onPromise: (saved) => {
          const others = owed.promises.filter((p) => p.id !== saved.id);
          owed = { ...owed, promises: done ? [...others, saved] : others };
        },
      });
      setNotice(done ? { call: c, name, owed, text: `${name} is done.` } : null);
      reload(done ? c.id : null);
    } catch (err) {
      reload(); // part of it may have saved, or someone else closed it first
      setNotice({ error: true, call: (owed.itself || owed.promises.length > 0) && c, name, owed, text: err?.message || "Could not save. Try again." });
    } finally {
      setSavingId(null);
    }
  };
  const doneAction = (c, name, owed) => {
    const done = !owed && doneAt(c);
    return { key: "done", disabled: savingId === c.id, onClick: () => setDone(c, !done, name, owed),
      label: savingId === c.id ? "Saving…" : done ? "Reopen" : "Done" };
  };
  const feedback = notice && (
    <ActionFeedback error={notice.error}>
      {notice.text}
      {notice.call && <Button size="sm" className="ml-2" disabled={!!savingId} onClick={() => setDone(notice.call, false, notice.name, notice.owed)}>Undo</Button>}
    </ActionFeedback>
  );
  return { doneAt, doneAction, feedback };
}

export default function VoicemailQueue({ voicemails, deadAirCount, showDeadAir, onToggleDeadAir, displayName, renderRow, refreshKey, loadState }) {
  const { returned, failed: returnsFailed } = useReturned(voicemails, refreshKey);
  const { doneAt, doneAction, feedback } = useCallDone(returned, loadState.reload);
  // A return shows only while it is what makes the row done (not after Reopen or a manual stamp).
  const returnLabel = (c) => (doneAt(c) === returned[c.id]?.at ? RETURN_LABEL[returned[c.id]?.via] : null);
  if (!loadState.loaded) return loadState.error ? <ActionFeedback error onRetry={loadState.reload}>Could not load voicemail.</ActionFeedback>
    : <PhoneListLoading>Loading voicemail…</PhoneListLoading>;
  const open = voicemails.filter((c) => !doneAt(c));
  const done = voicemails.filter((c) => doneAt(c));
  const row = (quiet) => (c) => renderRow(c, { quiet, doneAction: doneAction(c, displayName(c)), returned: returnLabel(c) });
  return (
    <div className="space-y-4">
      {feedback}
      {(loadState.error || returnsFailed) && (
        <ActionFeedback error onRetry={loadState.reload}>Could not load all voicemail. Some shown as open may already be done.</ActionFeedback>
      )}
      <CallSection title="Open" rows={open} renderRow={row(false)} page={PAGE}>
        {open.length === 0 && <p className="m-0 text-14 text-ink-secondary">No open voicemails.</p>}
      </CallSection>
      {done.length > 0 && <CallSection title="Done" rows={done} renderRow={row(true)} page={PAGE} />}
      {deadAirCount > 0 && (
        <Button aria-pressed={showDeadAir} onClick={onToggleDeadAir}>Dead air</Button>
      )}
    </div>
  );
}
