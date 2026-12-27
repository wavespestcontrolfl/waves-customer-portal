// admin-ui-standard: v1
// What a section's Dashboard tab needs around its charts: the time picked, and reads that keep the last answer on screen.
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { getAdminReadCacheContext, readAdminCache, writeAdminCache } from "../../lib/adminReadCache";
import { subscribeApiWrites, writesInFlight } from "../../lib/portalVersion";
import { adminFetch } from "../../utils/admin-fetch";

export const PERIODS = [["month", "This month"], ["30d", "30 days"], ["90d", "90 days"], ["6m", "6 months"], ["year", "This year"], ["last_year", "Last year"]];

// Counts the saves made anywhere in the portal, the Intelligence Bar's too. Saves in a row count once, when the last is in.
export function useSaves() {
  const [saves, setSaves] = useState(0);
  useEffect(() => {
    let timer;
    const stop = subscribeApiWrites(() => {
      clearTimeout(timer);
      if (!writesInFlight()) timer = setTimeout(() => setSaves((n) => n + 1), 500);
    });
    return () => { clearTimeout(timer); stop(); };
  }, []);
  return saves;
}

const KEPT_MS = 10 * 60_000;

// Reads again when `read` changes or something is saved, and keeps what it last showed until the new answer is in. Someone
// coming back sees the answer kept under `key` at once, as old, while it reads again. A save anywhere throws it away.
export function useRead(key, read, saves) {
  const [answer, setAnswer] = useState({});
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    const { version, scope } = getAdminReadCacheContext();
    const kept = readAdminCache(key, { maxAgeMs: KEPT_MS });
    if (kept) setAnswer((last) => (last.read === read ? last : { value: kept.value, read: "kept" }));
    read().then((value) => {
      writeAdminCache(key, value, { expectedVersion: version, expectedScope: scope });
      if (alive) setAnswer({ value, read });
    }, (error) => alive && setAnswer((last) => (last.value && last.read === read ? last : { error, read })));
    return () => { alive = false; };
  }, [key, read, attempt, saves]);
  const retry = () => { setAnswer({}); setAttempt((n) => n + 1); };
  return { ...answer, old: Boolean(answer.read) && answer.read !== read, retry };
}

/** The time picked, kept in the address as ?period=. `usual` is the time when none is picked. */
export function usePeriod(usual) {
  const [params, setParams] = useSearchParams();
  const asked = params.get("period");
  const period = PERIODS.some(([key]) => key === asked) ? asked : usual;
  const setPeriod = (next) => setParams((now) => {
    const kept = new URLSearchParams(now);
    if (next === usual) kept.delete("period");
    else kept.set("period", next);
    return kept;
  }, { replace: true });
  return [period, setPeriod];
}

/** The charts of one time, from `path`. Every feed answers { unit, unfinished, buckets, ... }. */
export async function readCharts(path, period) {
  const feed = await adminFetch(`${path}?period=${period}`);
  if (!Array.isArray(feed?.buckets)) throw new Error("unexpected answer");
  return feed;
}
