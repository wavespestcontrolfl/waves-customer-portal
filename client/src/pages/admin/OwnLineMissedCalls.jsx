// admin-ui-standard: v1
import { useCallback, useEffect, useState } from "react";
import AuthenticatedCallAudio from "../../components/admin/AuthenticatedCallAudio";
import { Button, Card } from "../../components/ui";
import { adminFetch } from "../../utils/admin-fetch";

const when = (at) => new Date(at).toLocaleString("en-US", { timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

// Missed calls and voicemails on the technician's own Waves number, and no other (owner 2026-12-21).
// Nothing shows while there are none. No transcript or call words: only the voicemail itself.
export default function OwnLineMissedCalls() {
  const [state, setState] = useState({ calls: [], failed: false });
  const load = useCallback(() => adminFetch("/tech/line/missed-calls")
    .then((d) => setState({ calls: Array.isArray(d?.calls) ? d.calls : [], failed: false }))
    .catch(() => setState((s) => ({ ...s, failed: true }))), []);
  useEffect(() => {
    void load();
    const refresh = () => { if (document.visibilityState === "visible") void load(); };
    document.addEventListener("visibilitychange", refresh);
    return () => document.removeEventListener("visibilitychange", refresh);
  }, [load]);
  const { calls, failed } = state;
  if (!calls.length && !failed) return null;
  return (
    <Card className="mb-4 p-4" role="region" aria-label="Missed calls on your number">
      <h3 className="text-18 font-medium text-zinc-900">Missed calls on your number</h3>
      {failed && (
        <div role="alert" className="mt-2 flex items-center justify-between gap-3 text-14">
          <span>Your missed calls did not load.</span><Button onClick={load}>Try again</Button>
        </div>
      )}
      <ul className="m-0 list-none p-0">
        {calls.map((c) => (
          <li key={c.id} className="border-b border-hairline border-zinc-200 py-3 last:border-b-0 last:pb-0">
            <div className="text-16 font-medium text-zinc-900">{c.caller}</div>
            <div className="text-14 text-ink-secondary">{c.voicemail ? "Voicemail" : "Missed call"} · {when(c.at)}</div>
            {c.voicemail && <AuthenticatedCallAudio className="mt-2" recordingId={c.id} playOnLoad loadLabel="Play voicemail"
              aria-label={`Voicemail from ${c.caller}`} audioPath={`/tech/line/missed-calls/${c.id}/voicemail`} />}
          </li>
        ))}
      </ul>
    </Card>
  );
}
