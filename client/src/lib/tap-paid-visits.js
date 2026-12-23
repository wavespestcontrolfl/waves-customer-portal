// The visits this device just took a Tap to Pay payment for. That is the one time the technician is in front of the
// customer with the phone out, so it is the only time a finished visit shows its review code (owner 2026-12-23).
import { useSyncExternalStore } from 'react';

const paid = new Set();
const listeners = new Set();
const subscribe = (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

export function markPaidByTap(visitId) {
  if (!visitId) return;
  paid.add(String(visitId));
  listeners.forEach((listener) => listener());
}

export const isPaidByTap = (visitId) => paid.has(String(visitId));

export function usePaidByTap(visitId) {
  return useSyncExternalStore(subscribe, () => isPaidByTap(visitId));
}
