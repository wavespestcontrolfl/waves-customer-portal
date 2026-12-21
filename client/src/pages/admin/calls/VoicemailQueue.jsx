// Communications -> Voicemail tab (owner 2026-12-21): every voicemail, Open or
// Done. Mark done stamps call_log.voicemail_done_at (POST/DELETE
// /admin/voicemail/:id/done) and sends nothing to a customer. A call back that
// reached the caller, a delivered text back, or their later call a person
// answered also counts as done
// (/admin/voicemail/returned, from any screen). The tab's count is the server's
// open count (/admin/voicemail/summary); onChanged re-reads it.
import React, { useEffect, useState } from "react";
import { ActionFeedback, Button, Card, CardBody } from "../../../components/ui";
import { adminFetch } from "../../../utils/admin-fetch";

const PAGE = 25;
const RETURNED_MAX = 200;
const RETURN_LABEL = { call: "Called back", text: "Texted back", answered: "Answered their call" };

// Open inbound voicemails a call back or text back answered: id -> { via, at }.
// Re-read whenever the call list reloads (refreshKey), which it does on a poll.
function useReturned(voicemails, refreshKey) {
  const [returned, setReturned] = useState({});
  const ids = voicemails.filter((c) => c.direction === "inbound" && !c.voicemail_done_at)
    .slice(0, RETURNED_MAX).map((c) => c.id).join(",");
  useEffect(() => {
    if (!ids) return undefined;
    let live = true;
    adminFetch(`/admin/voicemail/returned?ids=${ids}`)
      .then((d) => { if (live) setReturned(Object.fromEntries((d?.returned || []).map((r) => [r.id, r]))); })
      .catch(() => { /* returns show on the next reload */ });
    return () => { live = false; };
  }, [ids, refreshKey]);
  return returned;
}

function useVoicemailDone(onChanged, returned) {
  // id -> done stamp (string) or null, over what the call list last loaded.
  const [overrides, setOverrides] = useState({});
  const [savingId, setSavingId] = useState(null);
  const [notice, setNotice] = useState(null);
  const doneAt = (c) => (c.id in overrides ? overrides[c.id] : c.voicemail_done_at || returned[c.id]?.at || null);
  const setDone = async (c, done, name) => {
    setSavingId(c.id);
    setNotice(null);
    try {
      const row = await adminFetch(`/admin/voicemail/${encodeURIComponent(c.id)}/done`, { method: done ? "POST" : "DELETE" });
      setOverrides((prev) => ({ ...prev, [c.id]: row?.voicemail_done_at || null }));
      setNotice(done ? { call: c, text: `Voicemail from ${name} marked done.` } : null);
      onChanged?.();
    } catch (err) {
      setNotice({ error: true, text: err?.message || "Could not save. Try again." });
    } finally {
      setSavingId(null);
    }
  };
  return { doneAt, setDone, savingId, notice };
}

export default function VoicemailQueue({
  voicemails, awaitingTranscript, deadAirCount, showDeadAir, onToggleDeadAir, displayName, renderRow, onChanged, refreshKey,
}) {
  const [showDone, setShowDone] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const returned = useReturned(voicemails, refreshKey);
  const { doneAt, setDone, savingId, notice } = useVoicemailDone(onChanged, returned);
  // A return shows only while it is what makes the row done (not after Reopen or a manual stamp).
  const returnLabel = (c) => (doneAt(c) === returned[c.id]?.at ? RETURN_LABEL[returned[c.id]?.via] : null);
  const open = voicemails.filter((c) => !doneAt(c));
  const done = voicemails.filter((c) => doneAt(c));
  const shown = showDone ? done : open;
  const doneControl = (c) => (
    <Button size="sm" className="min-h-[44px] md:min-h-0" disabled={savingId === c.id}
      onClick={() => setDone(c, !doneAt(c), displayName(c))}>
      {savingId === c.id ? "Saving…" : doneAt(c) ? "Reopen" : "Mark done"}
    </Button>
  );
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
        {shown.length === 0 ? (
          <div className="p-5 text-center text-14 text-ink-tertiary">
            {showDone ? "No voicemails marked done." : "No open voicemails."}
          </div>
        ) : (
          <div className="divide-y divide-zinc-200">
            {shown.slice(0, limit).map((c) => (
              <div key={c.id} className="py-3 first:pt-0 last:pb-0">
                {renderRow(c, doneControl(c))}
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
