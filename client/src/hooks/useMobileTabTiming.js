import { useEffect, useLayoutEffect } from "react";
import { getStaffDeviceDataEpoch } from "../lib/adminAuth";

// Only successful bottom-tab opens in this browser tab. No storage or extra
// requests: opens not reported yet ride along with the next page-view beacon
// (lib/adminUsage.js), as a screen id and milliseconds. The current account
// only scopes the session, never a sample.
const screens = { schedule: "Schedule", communications: "Messages", pipeline: "Quotes", customers: "Customers" };
const samples = new Map();
const MAX_UNSENT = 10;
let unsent = [];
let pending;
let account;
let epoch;

function cancelTiming() {
  pending = null;
}

export function beginTabTiming(id) {
  pending = Object.hasOwn(screens, id) && !document.hidden ? { id, start: performance.now() } : null;
}

export function useTabTimingSession(userId) {
  // Ignore the temporary null profile while a session is being verified.
  useLayoutEffect(() => {
    if (!userId) return;
    const nextEpoch = getStaffDeviceDataEpoch();
    if (account !== userId || epoch !== nextEpoch) {
      account = userId;
      epoch = nextEpoch;
      cancelTiming();
      samples.clear();
      unsent = [];
    }
  }, [userId]);

  useEffect(() => {
    document.addEventListener("visibilitychange", cancelTiming);
    window.addEventListener("popstate", cancelTiming);
    return () => {
      document.removeEventListener("visibilitychange", cancelTiming);
      window.removeEventListener("popstate", cancelTiming);
    };
  }, []);
}

export function useTabReady(id, ...conditions) {
  const ready = conditions.every(Boolean);
  useEffect(() => {
    const tap = pending;
    if (!ready || tap?.id !== id) return;
    const frame = requestAnimationFrame(() => {
      if (pending !== tap) return;
      cancelTiming();
      const elapsed = performance.now() - tap.start;
      if (document.hidden || elapsed > 30000) return;
      const list = samples.get(id) || [];
      list.push(Math.round(elapsed));
      if (list.length > 50) list.shift();
      samples.set(id, list);
      unsent = [...unsent, { screen: id, ms: Math.round(elapsed) }].slice(-MAX_UNSENT);
    });
    return () => cancelAnimationFrame(frame);
  }, [id, ready]);
}

/** The opens measured since the last call, each handed over once. */
export function takeTabTimings() {
  const taken = unsent;
  unsent = [];
  return taken.length ? taken : undefined;
}

export function tabTimingSummary() {
  return Array.from(samples, ([id, times]) => {
    const sorted = [...times].sort((a, b) => a - b);
    const count = sorted.length;
    const median = (sorted[Math.floor((count - 1) / 2)] + sorted[Math.floor(count / 2)]) / 2;
    return {
      name: screens[id],
      count,
      median: Math.round(median),
      p95: count < 20 ? null : sorted[Math.ceil(count * 0.95) - 1],
    };
  });
}
