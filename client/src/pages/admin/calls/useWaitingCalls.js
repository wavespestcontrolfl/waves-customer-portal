// Messages > Calls, the calls to return (owner 2026-12-23): voicemails and missed calls nobody has returned
// (?waiting=1, voicemail-inbox.js waitingCalls), and calls where staff promised a callback that is still open.
import { useEffect, useState } from "react";
import { useKeepLastList } from "../../../hooks/usePhoneListReturn";
import { readLastList } from "../../../lib/adminReadCache";
import { adminFetch } from "../../../utils/admin-fetch";
import { isLooseSpam, isReallyMissed } from "../callClassification";
import { isRecent, newestFirst } from "./callDays";

const WAITING_PATH = "/ai/admin/calls?waiting=1&days=30&limit=500";
// Reading this also re-checks which promises were kept, so it is read when the tab is shown and not on every reload.
const PROMISES_PATH = "/admin/call-recordings/commitments/open?party=waves&kind=callback&limit=200";
// Their calls, however old: an open promise outlives the page of recent calls.
const PROMISED_CALLS_PATH = "/ai/admin/calls?promised=1&days=3650&limit=2000";

// call id -> { text, open: [{ id, updated_at }] }. `open` is what Done closes: empty while the server takes no changes.
async function readPromises() {
  const byCall = new Map();
  for (let offset = 0; offset != null;) {
    const page = await adminFetch(`${PROMISES_PATH}&offset=${offset}`);
    for (const p of page?.commitments || []) {
      const promise = byCall.get(p.call_log_id) || { text: p.description || "", open: [] };
      if (page.enabled) promise.open.push({ id: p.id, updated_at: p.updated_at });
      byCall.set(p.call_log_id, promise);
    }
    offset = page?.next_offset;
  }
  return byCall;
}

// An older missed call is not waiting any more.
const stillWaiting = (call) => !isReallyMissed(call) || isRecent(call);

export function useWaitingCalls(enabled) {
  const [waiting, setWaiting] = useState({ rows: [], loaded: false, error: false });
  const [promises, setPromises] = useState({ byCall: new Map(), rows: [], error: false, settled: false });
  const [tick, setTick] = useState(0);
  const [promiseTick, setPromiseTick] = useState(0);
  useEffect(() => {
    if (!enabled) return undefined;
    let live = true;
    adminFetch(WAITING_PATH)
      .then((d) => {
        if (!live) return;
        setWaiting({ rows: (d?.calls || []).filter(stillWaiting), loaded: true, error: false });
      })
      .catch(() => { if (live) setWaiting((prev) => ({ ...prev, loaded: true, error: true })); });
    return () => { live = false; };
  }, [enabled, tick]);
  useEffect(() => {
    if (!enabled) return undefined;
    let live = true;
    Promise.all([readPromises(), adminFetch(PROMISED_CALLS_PATH)])
      .then(([byCall, calls]) => {
        if (live) setPromises({ byCall, rows: calls?.calls || [], error: false, settled: true });
      })
      // 403: a technician without the promises screen has none to show here.
      .catch((err) => { if (live) setPromises((prev) => ({ ...prev, error: err?.status !== 403, settled: true })); });
    return () => { live = false; };
  }, [enabled, promiseTick]);
  const retry = () => { setTick((n) => n + 1); setPromiseTick((n) => n + 1); };
  // Done was saved on this call: its promise leaves at once, before the next read says so.
  const settled = (callId) => {
    if (callId) setPromises((prev) => ({ ...prev, byCall: new Map([...prev.byCall].filter(([id]) => id !== callId)) }));
    retry();
  };
  return {
    rows: waiting.rows, promised: promises.byCall, promisedRows: promises.rows, loaded: waiting.loaded || !enabled, promisesSettled: promises.settled, error: waiting.error || promises.error,
    reload: () => setTick((n) => n + 1),
    retry, settled,
  };
}

// The calls to return (`callBack`, however old) and every call by time (`all`). A search shows only what it found.
// Without one, a waiting call from the last week is in `all` even when the list has not reached it. `sorted`: a computer's
// own order. Either is left as the server sent it, without days (`plain`).
export function splitCalls({ list, recent, waiting, searching, sorted, isDone }) {
  const fresh = new Map(recent.map((c) => [c.id, c]));
  const ids = new Set(waiting.rows.map((c) => c.id));
  // Done settles a voicemail or a missed call; a promise stays until it is closed itself.
  const toReturn = (c) => waiting.promised.has(c.id) || (ids.has(c.id) && !isDone(c) && !isLooseSpam(c));
  const pool = searching ? list : [...[...waiting.rows, ...waiting.promisedRows].map((c) => fresh.get(c.id) || c), ...recent];
  const callBack = [...new Map(pool.filter(toReturn).map((c) => [c.id, c])).values()].sort(newestFirst);
  if (searching || sorted) return { callBack, all: list, plain: true };
  const listed = new Set(list.map((c) => c.id));
  return { callBack, all: [...list, ...callBack.filter((c) => !listed.has(c.id) && isRecent(c))].sort(newestFirst) };
}

const LAST_CALLS = "calls:list";
const ANY_WIDTH = { anyWidth: true };

// What the screen draws (contract rule 28): until the server has answered, the last list, locked (`held`), or `blank` when
// there is none. The last list is only drawn: no call, reload or question reads it. With one on screen the promised calls
// are waited for too, so no row changes section after the list opens. `not`: a search, a sort, a
// failed read or a linked call, any of which makes this not the plain list to keep.
export function useShownCalls({ split, waiting, loading, not }) {
  const [last] = useState(() => readLastList(LAST_CALLS, ANY_WIDTH));
  const now = { ...split, promised: waiting.promised, toReturn: waiting.rows };
  const ready = !loading && waiting.loaded && (!last || waiting.promisesSettled);
  useKeepLastList(LAST_CALLS, now, ready && waiting.promisesSettled && ![...not, waiting.error].some(Boolean), ANY_WIDTH);
  if (ready) return { ...now, held: false, blank: false };
  return { ...now, ...last, held: true, blank: !last };
}
