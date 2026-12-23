// Messages > Calls, the "Call back" section (owner 2026-12-23): voicemails and missed calls nobody has returned
// (?waiting=1, voicemail-inbox.js waitingCalls), and calls where staff promised a callback that is still open.
import { useEffect, useRef, useState } from "react";
import { adminFetch } from "../../../utils/admin-fetch";
import { isReallyMissed } from "../callClassification";

// An older missed call stays in the list below: Needs you stops at the same age.
const MISSED_MS = 7 * 24 * 60 * 60 * 1000;
const WAITING_PATH = "/ai/admin/calls?waiting=1&days=30&limit=500";
// Reading this also re-checks which promises were kept, so it is read when the tab is shown and not on every reload.
const PROMISES_PATH = "/admin/call-recordings/commitments/open?party=waves&kind=callback&limit=200";

const stillWaiting = (call) => !isReallyMissed(call) || Date.now() - Date.parse(call.created_at) < MISSED_MS;

export function useWaitingCalls(enabled, onLoaded) {
  const [waiting, setWaiting] = useState({ rows: [], loaded: false, error: false });
  const [promises, setPromises] = useState({ byCall: new Map(), error: false });
  const [tick, setTick] = useState(0);
  const [promiseTick, setPromiseTick] = useState(0);
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;
  useEffect(() => {
    if (!enabled) return undefined;
    let live = true;
    adminFetch(WAITING_PATH)
      .then((d) => {
        if (!live) return;
        setWaiting({ rows: (d?.calls || []).filter(stillWaiting), loaded: true, error: false });
        onLoadedRef.current?.();
      })
      .catch(() => { if (live) setWaiting((prev) => ({ ...prev, loaded: true, error: true })); });
    return () => { live = false; };
  }, [enabled, tick]);
  useEffect(() => {
    if (!enabled) return undefined;
    let live = true;
    adminFetch(PROMISES_PATH)
      .then((d) => {
        if (live) setPromises({ byCall: new Map((d?.commitments || []).map((p) => [p.call_log_id, p.description || ""])), error: false });
      })
      // 403: a technician without the promises screen has none to show here.
      .catch((err) => { if (live) setPromises((prev) => ({ ...prev, error: err?.status !== 403 })); });
    return () => { live = false; };
  }, [enabled, promiseTick]);
  return {
    rows: waiting.rows, promised: promises.byCall, loaded: waiting.loaded || !enabled, error: waiting.error || promises.error,
    reload: () => setTick((n) => n + 1),
    retry: () => { setTick((n) => n + 1); setPromiseTick((n) => n + 1); },
  };
}

const newestFirst = (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at);

// Splits the loaded list. A search shows only what it found; without one, a waiting call older than the list still shows.
export function splitCalls({ list, recent, waiting, searching, isDone }) {
  const fresh = new Map(recent.map((c) => [c.id, c]));
  const ids = new Set([...waiting.rows.map((c) => c.id), ...waiting.promised.keys()]);
  const pool = searching ? list : [...waiting.rows.map((c) => fresh.get(c.id) || c), ...recent];
  const callBack = [...new Map(pool.filter((c) => ids.has(c.id) && !isDone(c)).map((c) => [c.id, c])).values()].sort(newestFirst);
  const shown = new Set(callBack.map((c) => c.id));
  return { callBack, others: list.filter((c) => !shown.has(c.id)) };
}
