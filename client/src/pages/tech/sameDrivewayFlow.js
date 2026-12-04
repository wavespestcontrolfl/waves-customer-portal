// client/src/pages/tech/sameDrivewayFlow.js
// Same-Driveway Tech Flow (PR 1B): sequential closeout progression, next-stop
// drive-off guard, Customer-home-only carry-over, and background Undo Send polling.
import { useCallback, useEffect, useRef, useState } from 'react';
import { TERMINAL_STATUSES } from './routeStops';
import { CUSTOMER_HOME_CHOICES } from '../../components/tech/FastCompleteReport';
import { deleteFastCompletionAttempt, getFastCompletionAttempt } from '../../lib/completion-resume-store';

export const VALID_CUSTOMER_HOME = new Set(CUSTOMER_HOME_CHOICES.map((c) => c.value));

export const serviceLabelOf = (row) => String(row?.serviceTypeDisplay || row?.serviceType || row?.service_type || 'Service').trim() || 'Service';
export const isActiveBackgroundHold = (hold) => hold?.status === 'pending' || hold?.status === 'committing';

export function findDrivewayProgress(stops, serviceId, heldById = {}) {
  if (!serviceId || !Array.isArray(stops)) return null;
  const idStr = String(serviceId);
  const stop = stops.find((s) => Array.isArray(s?.services) && s.services.some((m) => String(m.id) === idStr));
  if (!stop || stop.services.length <= 1) return null;
  const idx = stop.services.findIndex((m) => String(m.id) === idStr);
  const nextService = stop.services.find((m) => String(m.id) !== idStr && !TERMINAL_STATUSES.has(m.status) && !isActiveBackgroundHold(heldById[String(m.id)])) || null;
  return { stop, stopKey: stop.key, position: idx + 1, total: stop.services.length, nextService, nextLabel: nextService ? serviceLabelOf(nextService) : '' };
}

export function findEarlierIncompleteStop(stops, targetServiceId, heldById = {}, acknowledgedKeys = null) {
  if (!targetServiceId || !Array.isArray(stops)) return null;
  const idStr = String(targetServiceId);
  const targetIdx = stops.findIndex((s) => Array.isArray(s?.services) && s.services.some((m) => String(m.id) === idStr));
  if (targetIdx <= 0) return null;
  for (let i = targetIdx - 1; i >= 0; i -= 1) {
    const stop = stops[i];
    if (!stop || !Array.isArray(stop.services) || stop.services.length <= 1) continue;
    if (acknowledgedKeys && acknowledgedKeys.has(stop.key)) continue;
    const hasFinishedOrHeld = stop.services.some((m) => m.status === 'completed' || isActiveBackgroundHold(heldById[String(m.id)]));
    if (!hasFinishedOrHeld) continue;
    const openServices = stop.services.filter((m) => !TERMINAL_STATUSES.has(m.status) && !isActiveBackgroundHold(heldById[String(m.id)]));
    if (openServices.length > 0) return { stop, openServices };
  }
  return null;
}

const BG_HOLDS_STORAGE_KEY = 'waves_tech_bg_holds_v1';
const storageKeyFor = (operatorId) => (operatorId ? `${BG_HOLDS_STORAGE_KEY}:${String(operatorId)}` : null);
function readStoredHolds(operatorId) {
  try {
    const key = storageKeyFor(operatorId);
    const raw = key && typeof window !== 'undefined' ? window.sessionStorage?.getItem(key) : null;
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { return {}; }
}
function writeStoredHolds(operatorId, map) {
  try {
    const key = storageKeyFor(operatorId);
    if (!key || typeof window === 'undefined' || !window.sessionStorage) return;
    const clean = Object.fromEntries(Object.entries(map || {}).filter(([, h]) => h?.serviceId && h?.stageId).map(([k, h]) => [k, { serviceId: h.serviceId, serviceName: h.serviceName, stageId: h.stageId, idempotencyKey: h.idempotencyKey || null, sendAfter: h.sendAfter || null, status: h.status || 'pending', error: h.error || '' }]));
    if (Object.keys(clean).length) window.sessionStorage.setItem(key, JSON.stringify(clean));
    else window.sessionStorage.removeItem(key);
  } catch { /* ignore storage quota/privacy errors */ }
}

async function clearSettledBackgroundAttempt(serviceId, operatorId, idempotencyKey) {
  if (!serviceId || !operatorId || !idempotencyKey) return;
  try {
    const { available, attempt } = await getFastCompletionAttempt(serviceId, operatorId);
    if (!available || !attempt?.body || attempt.body.idempotencyKey !== idempotencyKey) return;
    await deleteFastCompletionAttempt(serviceId, operatorId, attempt.body);
  } catch { /* best-effort IndexedDB cleanup */ }
}

export const extractCustomerHomeFromStage = (staged) => (VALID_CUSTOMER_HOME.has(staged?.submittedBody?.customerInteraction) ? staged.submittedBody.customerInteraction : null);

function holdRowFromPoll(prev, next) {
  if (!next || next.status === 'cancelled' || next.status === 'committed') return null;
  if (next.status === 'failed') return { ...prev, status: 'failed', error: next.lastError || next.result?.error || next.result?.message || 'Held closeout did not send.' };
  return { ...prev, status: next.status || prev.status, sendAfter: next.sendAfter || prev.sendAfter };
}

export function useBackgroundStagedHolds({ request, onCommitted, stops = [], operatorId = null }) {
  const [holdsById, setHoldsById] = useState(() => readStoredHolds(operatorId));
  const holdsRef = useRef(holdsById);
  holdsRef.current = holdsById;
  const loadedOpRef = useRef(operatorId);
  const onCommittedRef = useRef(onCommitted);
  onCommittedRef.current = onCommitted;
  useEffect(() => {
    if (loadedOpRef.current !== operatorId) { loadedOpRef.current = operatorId; setHoldsById(readStoredHolds(operatorId)); return; }
    writeStoredHolds(operatorId, holdsById);
  }, [operatorId, holdsById]);

  const trackHold = useCallback((serviceRow, staged) => {
    if (!serviceRow?.id || !staged?.id) return;
    const id = String(serviceRow.id);
    const status = staged.status || 'pending';
    const sendAfter = staged.sendAfter || null;
    const idempotencyKey = staged.idempotencyKey || staged.submittedBody?.idempotencyKey || null;
    setHoldsById((prev) => {
      const cur = prev[id];
      if (cur && cur.stageId === staged.id && cur.status === status && cur.sendAfter === sendAfter) return prev;
      return { ...prev, [id]: { serviceId: id, serviceName: serviceLabelOf(serviceRow), stageId: staged.id, idempotencyKey, sendAfter, status, error: '', serviceRow } };
    });
  }, []);

  const clearHold = useCallback((serviceId) => {
    if (!serviceId) return;
    const id = String(serviceId);
    setHoldsById((prev) => { if (!prev[id]) return prev; const next = { ...prev }; delete next[id]; return next; });
  }, []);

  const activeKey = Object.values(holdsById).filter(isActiveBackgroundHold).map((h) => `${h.serviceId}:${h.stageId}:${h.status}`).join('|');
  useEffect(() => {
    if (!activeKey || !operatorId || typeof request !== 'function') return undefined;
    let cancelled = false;
    const pollDue = async () => {
      for (const hold of Object.values(holdsRef.current).filter(isActiveBackgroundHold)) {
        const sendAt = hold.sendAfter ? Date.parse(hold.sendAfter) : 0;
        if (Number.isFinite(sendAt) && Date.now() + 200 < sendAt) continue;
        try {
          const res = await request(`/admin/dispatch/${hold.serviceId}/stage-complete/status?stageId=${encodeURIComponent(hold.stageId)}`);
          if (cancelled) return;
          const next = res?.staged || null;
          const updated = holdRowFromPoll(hold, next);
          if (!updated) {
            clearHold(hold.serviceId);
            if (next?.status === 'committed') {
              await clearSettledBackgroundAttempt(hold.serviceId, operatorId, next?.idempotencyKey || hold.idempotencyKey);
              onCommittedRef.current?.(hold.serviceId);
            }
          } else setHoldsById((prev) => (prev[hold.serviceId] ? { ...prev, [hold.serviceId]: updated } : prev));
        } catch (err) {
          if (!cancelled && (err?.status === 403 || err?.status === 404)) clearHold(hold.serviceId);
        }
      }
    };
    void pollDue();
    const iv = setInterval(() => { void pollDue(); }, 2000);
    return () => { cancelled = true; clearInterval(iv); };
  }, [activeKey, operatorId, request, clearHold]);

  const liveById = new Map((Array.isArray(stops) ? stops : []).flatMap((s) => (s?.services || []).map((m) => [String(m.id), m])));
  const holds = Object.values(holdsById).map((h) => ({ ...h, serviceRow: liveById.get(h.serviceId) || h.serviceRow || { id: h.serviceId, serviceType: h.serviceName } }));
  return { holdsById, holds, trackHold, clearHold };
}

export function useDrivewaySheetBridge({ stops, operatorId = null, request, rawHandleEnRoute, openServiceReport, clearActiveSheets, fetchSchedule }) {
  const { holdsById, holds, trackHold, clearHold } = useBackgroundStagedHolds({
    request, stops, operatorId, onCommitted: () => fetchSchedule({ background: true }),
  });
  const customerHomeByStopRef = useRef(new Map());
  const acknowledgedStopsRef = useRef(new Set());
  const [guard, setGuard] = useState(null);
  const [guardBusy, setGuardBusy] = useState(false);
  const [guardError, setGuardError] = useState('');

  const handleEnRoute = useCallback((serviceId) => {
    const incomplete = findEarlierIncompleteStop(stops, serviceId, holdsById, acknowledgedStopsRef.current);
    if (incomplete) { setGuardError(''); setGuard({ ...incomplete, targetServiceId: serviceId }); return; }
    rawHandleEnRoute(serviceId);
  }, [stops, holdsById, rawHandleEnRoute]);

  const sendNotDoneAlert = useCallback(async (openSvc, reason) => {
    if (!openSvc?.id || guardBusy) return;
    setGuardBusy(true); setGuardError('');
    try {
      await request(`/tech/services/${openSvc.id}/not-done-alert`, { method: 'POST', body: JSON.stringify(reason ? { reason } : {}) });
      const target = guard?.targetServiceId;
      const remaining = (guard?.openServices || []).filter((s) => String(s.id) !== String(openSvc.id));
      if (remaining.length > 0) setGuard((prev) => (prev ? { ...prev, openServices: remaining } : null));
      else {
        if (guard?.stop?.key) acknowledgedStopsRef.current.add(guard.stop.key);
        setGuard(null);
        if (target) rawHandleEnRoute(target);
      }
    } catch (err) { setGuardError(err?.message || 'Could not notify office — try again.'); } finally { setGuardBusy(false); }
  }, [guardBusy, guard?.openServices, guard?.stop?.key, guard?.targetServiceId, request, rawHandleEnRoute]);

  const fieldsFor = useCallback((serviceRow) => {
    const progress = findDrivewayProgress(stops, serviceRow?.id, holdsById);
    if (!progress) return {};
    return {
      initialCustomerHome: customerHomeByStopRef.current.get(progress.stopKey) || undefined,
      driveway: {
        position: progress.position, total: progress.total, nextLabel: progress.nextLabel,
        onCustomerHomeChange: (val) => { if (VALID_CUSTOMER_HOME.has(val)) customerHomeByStopRef.current.set(progress.stopKey, val); },
        onOpenNext: (staged) => {
          const ch = extractCustomerHomeFromStage(staged);
          if (ch) customerHomeByStopRef.current.set(progress.stopKey, ch);
          trackHold(serviceRow, staged); clearActiveSheets();
          if (progress.nextService) openServiceReport(progress.nextService);
        },
        onOpenNextAfterSave: () => {
          clearHold(serviceRow.id); clearActiveSheets(); fetchSchedule({ background: true });
          if (progress.nextService) openServiceReport(progress.nextService);
        },
        onStaged: (staged) => trackHold(serviceRow, staged),
        onUndoCancelled: () => clearHold(serviceRow.id),
      },
    };
  }, [stops, holdsById, trackHold, clearHold, clearActiveSheets, openServiceReport, fetchSchedule]);

  return {
    holds, clearHold, fieldsFor, handleEnRoute,
    reopenHeldService: useCallback((row) => { if (!row?.id) return; openServiceReport(row); }, [openServiceReport]),
    guardProps: {
      guard, busy: guardBusy, error: guardError,
      onCloseService: (openSvc) => { setGuard(null); setGuardError(''); if (openSvc) openServiceReport(openSvc); },
      onNotDoneAlert: sendNotDoneAlert,
      onProceedAnyway: () => {
        if (guard?.stop?.key) acknowledgedStopsRef.current.add(guard.stop.key);
        const target = guard?.targetServiceId; setGuard(null); setGuardError('');
        if (target) rawHandleEnRoute(target);
      },
      onDismiss: () => { setGuard(null); setGuardError(''); },
    },
  };
}
