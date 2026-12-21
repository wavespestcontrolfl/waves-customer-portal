// Communications -> Voicemail tab (owner 2026-12-21): every voicemail, Open or Done. Mark done and
// Reopen (/admin/voicemail/:id/done) send nothing to a customer; a call back, text back or answered call
// counts as done too (/admin/voicemail/returned). onChanged re-reads the tab count (/admin/voicemail/summary)
// and the list (loadState, CallLogTabV2 useVoicemailList).
import React, { useEffect, useState } from "react";
import { ActionFeedback, Button, Card, CardBody } from "../../../components/ui";
import { adminFetch } from "../../../utils/admin-fetch";

const PAGE = 25;
const RETURNED_MAX = 200;
const RETURN_LABEL = { call: "Called back", text: "Texted back", answered: "Answered their call", ai_answered: "AI answered their call" };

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

// A row's newest Mark done or Reopen, as ms.
const writtenAt = (r) => Math.max(Date.parse(r?.voicemail_done_at) || 0, Date.parse(r?.voicemail_reopened_at) || 0);

function useVoicemailDone(onChanged, returned, reload) {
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
  const setDone = async (c, done, name) => {
    setSavingId(c.id);
    setNotice(null);
    try {
      const row = await adminFetch(`/admin/voicemail/${encodeURIComponent(c.id)}/done`, { method: done ? "POST" : "DELETE" });
      setOverrides((prev) => ({ ...prev, [c.id]: { doneAt: row?.voicemail_done_at || null, at: writtenAt(row) } }));
      setNotice(done ? { call: c, text: `Voicemail from ${name} marked done.` } : null);
      onChanged?.();
      reload();
    } catch (err) {
      setNotice({ error: true, text: err?.message || "Could not save. Try again." });
    } finally {
      setSavingId(null);
    }
  };
  return { doneAt, setDone, savingId, notice };
}

export default function VoicemailQueue({
  voicemails, awaitingTranscript, deadAirCount, showDeadAir, onToggleDeadAir, displayName, renderRow, onChanged, refreshKey, loadState,
}) {
  const [showDone, setShowDone] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const { returned, failed: returnsFailed } = useReturned(voicemails, refreshKey);
  const { doneAt, setDone, savingId, notice } = useVoicemailDone(onChanged, returned, loadState.reload);
  // A return shows only while it is what makes the row done (not after Reopen or a manual stamp).
  const returnLabel = (c) => (doneAt(c) === returned[c.id]?.at ? RETURN_LABEL[returned[c.id]?.via] : null);
  const open = voicemails.filter((c) => !doneAt(c));
  const done = voicemails.filter((c) => doneAt(c));
  const shown = showDone ? done : open;
  const doneAction = (c) => ({ key: "done", disabled: savingId === c.id, onClick: () => setDone(c, !doneAt(c), displayName(c)),
    label: savingId === c.id ? "Saving…" : doneAt(c) ? "Reopen" : "Mark done" });
  if (!loadState.loaded) return loadState.error ? <ActionFeedback error onRetry={loadState.reload}>Could not load voicemail.</ActionFeedback>
    : <div className="p-10 text-center text-ink-tertiary text-14">Loading voicemail…</div>;
  return (
    <Card>
      <CardBody>
        <div className="flex items-center justify-between gap-3 flex-wrap mb-3">
          <div className="min-w-0">
            <div className="text-16 font-medium text-ink-primary">Voicemail</div>
            <div className="text-14 text-ink-tertiary">
              {open.length} open · {done.length} done
              {awaitingTranscript > 0 ? ` · ${awaitingTranscript} awaiting transcript` : ""}
            </div>
          </div>
          <div className="flex gap-2 flex-wrap" role="group" aria-label="Filter voicemail">
            <Button size="sm" aria-pressed={!showDone} onClick={() => setShowDone(false)}>
              Open<span className="ml-1.5 font-mono u-nums">{open.length}</span>
            </Button>
            <Button size="sm" aria-pressed={showDone} onClick={() => setShowDone(true)}>
              Done<span className="ml-1.5 font-mono u-nums">{done.length}</span>
            </Button>
            {deadAirCount > 0 && (
              <Button aria-pressed={showDeadAir} size="sm" onClick={onToggleDeadAir}
                title="Dead-air voicemails: unknown callers who hung up at the greeting or left a silent recording">
                Dead air<span className="ml-1.5 font-mono u-nums">{deadAirCount}</span>
              </Button>
            )}
          </div>
        </div>
        {notice && (
          <ActionFeedback error={notice.error} className="mb-3">
            {notice.text}
            {notice.call && (
              <Button size="sm" className="ml-2" disabled={!!savingId}
                onClick={() => setDone(notice.call, false, displayName(notice.call))}>
                Undo
              </Button>
            )}
          </ActionFeedback>
        )}
        {(loadState.error || returnsFailed) && (
          <ActionFeedback error onRetry={loadState.reload} className="mb-3">Could not load all voicemail. Some shown as open may already be done.</ActionFeedback>
        )}
        {shown.length === 0 ? (
          <div className="p-5 text-center text-14 text-ink-tertiary">
            {showDone ? "No voicemails marked done." : "No open voicemails."}
          </div>
        ) : (
          <div className="divide-y divide-zinc-200">
            {shown.slice(0, limit).map((c) => (
              <div key={c.id} className="py-3 first:pt-0 last:pb-0">
                {renderRow(c, doneAction(c))}
                {returnLabel(c) && <div className="text-14 text-ink-tertiary">{returnLabel(c)}: counted as done</div>}
              </div>
            ))}
          </div>
        )}
        {shown.length > limit && (
          <Button variant="primary" density="comfortable" className="mt-3 w-full" onClick={() => setLimit((n) => n + PAGE)}>
            Show more voicemail
          </Button>
        )}
      </CardBody>
    </Card>
  );
}
