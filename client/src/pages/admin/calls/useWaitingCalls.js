// Messages > Calls, the "Call back" section (owner 2026-12-23): voicemails and missed calls nobody has returned
// (?waiting=1, voicemail-inbox.js waitingCalls), and calls where staff promised a callback that is still open.
import { useEffect, useState } from "react";
import { useKeepLastList } from "../../../hooks/usePhoneListReturn";
import { readLastList } from "../../../lib/adminReadCache";
import { adminFetch } from "../../../utils/admin-fetch";
import { isReallyMissed } from "../callClassification";

// An older missed call stays in the list below: Needs you stops at the same age.
const MISSED_MS = 7 * 24 * 60 * 60 * 1000;
const WAITING_PATH = "/ai/admin/calls?waiting=1&days=30&limit=500";
// Reading this also re-checks which promises were kept, so it is read when the tab is shown and not on every reload.
const PROMISES_PATH = "/admin/call-recordings/commitments/open?party=waves&kind=callback&limit=200";
// Their calls, however old: an open promise outlives the page of recent calls.
const PROMISED_CALLS_PATH = "/ai/admin/calls?promised=1&days=3650&limit=2000";

async function readPromises() {
  const all = [];
  for (let offset = 0; offset != null;) {
    const page = await adminFetch(`${PROMISES_PATH}&offset=${offset}`);
    all.push(...(page?.commitments || []));
    offset = page?.next_offset;
  }
  return all;
}

const stillWaiting = (call) => !isReallyMissed(call) || Date.now() - Date.parse(call.created_at) < MISSED_MS;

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
      .then(([open, calls]) => {
        if (live) setPromises({ byCall: new Map(open.map((p) => [p.call_log_id, p.description || ""])), rows: calls?.calls || [], error: false, settled: true });
      })
      // 403: a technician without the promises screen has none to show here.
      .catch((err) => { if (live) setPromises((prev) => ({ ...prev, error: err?.status !== 403, settled: true })); });
    return () => { live = false; };
  }, [enabled, promiseTick]);
  return {
    rows: waiting.rows, promised: promises.byCall, promisedRows: promises.rows, loaded: waiting.loaded || !enabled, settled: promises.settled, error: waiting.error || promises.error,
    reload: () => setTick((n) => n + 1),
    retry: () => { setTick((n) => n + 1); setPromiseTick((n) => n + 1); },
  };
}

const newestFirst = (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at);

// Splits the loaded list. A search shows only what it found; without one, a waiting call older than the list still shows.
export function splitCalls({ list, recent, waiting, searching, isDone }) {
  const fresh = new Map(recent.map((c) => [c.id, c]));
  const ids = new Set(waiting.rows.map((c) => c.id));
  // Done settles a voicemail or a missed call; a promise stays until it is closed itself.
  const toReturn = (c) => waiting.promised.has(c.id) || (ids.has(c.id) && !isDone(c));
  const pool = searching ? list : [...[...waiting.rows, ...waiting.promisedRows].map((c) => fresh.get(c.id) || c), ...recent];
  const callBack = [...new Map(pool.filter(toReturn).map((c) => [c.id, c])).values()].sort(newestFirst);
  const shown = new Set(callBack.map((c) => c.id));
  return { callBack, others: list.filter((c) => !shown.has(c.id)) };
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
  const ready = !loading && waiting.loaded && (!last || waiting.settled);
  useKeepLastList(LAST_CALLS, now, ready && waiting.settled && ![...not, waiting.error].some(Boolean), ANY_WIDTH);
  if (ready) return { ...now, held: false, blank: false };
  return { ...now, ...last, held: true, blank: !last };
}
