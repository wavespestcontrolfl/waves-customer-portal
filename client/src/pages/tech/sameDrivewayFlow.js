// client/src/pages/tech/sameDrivewayFlow.js
// Same-Driveway Tech Flow (PR 1B): sequential closeout progression, next-stop
// drive-off guard, Customer-home-only carry-over, and background Undo Send polling.
import { useCallback, useEffect, useRef, useState } from 'react';
import { TERMINAL_STATUSES } from './routeStops';
import { CUSTOMER_HOME_CHOICES } from '../../components/tech/FastCompleteReport';
import { deleteFastCompletionAttempt, getFastCompletionAttempt, putFastCompletionAttempt } from '../../lib/completion-resume-store';
import { genIdempotencyKey } from '../../hooks/useFastCompleteSubmit';
import { finishedVisitNeeds } from '../../lib/finished-visit-needs';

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

// Catches an earlier single-service (or unstarted-closeout) stop left `on_site` before rolling to the next stop.
export function findUnclosedOnSiteStop(stops, targetServiceId, heldById = {}, acknowledgedKeys = null) {
  if (!targetServiceId || !Array.isArray(stops)) return null;
  const idStr = String(targetServiceId);
  const targetIdx = stops.findIndex((s) => Array.isArray(s?.services) && s.services.some((m) => String(m.id) === idStr));
  if (targetIdx <= 0) return null;
  for (let i = targetIdx - 1; i >= 0; i -= 1) {
    const stop = stops[i];
    if (!stop || !Array.isArray(stop.services) || !stop.services.length) continue;
    if (acknowledgedKeys && acknowledgedKeys.has(stop.key)) continue;
    const openOnSite = stop.services.filter((m) => (
      (m.status === 'on_site' || m.trackState === 'on_property')
      && !TERMINAL_STATUSES.has(m.status)
      && !isActiveBackgroundHold(heldById[String(m.id)])
    ));
    if (openOnSite.length > 0) return { stop, openServices: openOnSite };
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
// What a reload must not lose: whose closeout it is and, once it went out, what it still needs.
function keptOf(h) {
  const own = { mine: h.mine === true, followupBooking: h.followupBooking === true };
  if (h.status !== 'sent') return own;
  const { id, customerName, customer_name, customerId, customer_id, technicianId } = h.serviceRow || {};
  return { ...own, needs: h.needs, result: h.result, serviceRow: { id, customerName: customerName || customer_name, customerId: customerId || customer_id, technicianId } };
}
function writeStoredHolds(operatorId, map) {
  try {
    const key = storageKeyFor(operatorId);
    if (!key || typeof window === 'undefined' || !window.sessionStorage) return;
    const clean = Object.fromEntries(Object.entries(map || {}).filter(([, h]) => h?.serviceId && h?.stageId).map(([k, h]) => [k, { serviceId: h.serviceId, serviceName: h.serviceName, stageId: h.stageId, idempotencyKey: h.idempotencyKey || null, sendAfter: h.sendAfter || null, status: h.status || 'pending', error: h.error || '', ...keptOf(h) }]));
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

const ACTIVE_HOLD_STATUSES = new Set(['pending', 'committing', 'failed']);

function buildHydratedHoldEntry(svc, hold, existing) {
  return {
    mine: existing?.mine === true,
    followupBooking: existing?.followupBooking === true,
    serviceId: String(svc.id),
    serviceName: serviceLabelOf(svc),
    stageId: hold.id,
    idempotencyKey: hold.idempotencyKey || (existing && existing.idempotencyKey) || null,
    sendAfter: hold.sendAfter || null,
    status: hold.status,
    error: hold.lastError || '',
    serviceRow: svc,
  };
}

function holdMatchesEntry(existing, entry) {
  return Boolean(
    existing
    && existing.stageId === entry.stageId
    && existing.status === entry.status
    && existing.sendAfter === entry.sendAfter
    && (existing.error || '') === entry.error,
  );
}

const STAGE_RANK = { pending: 0, committing: 1, failed: 2, sent: 3 };

// The row a closeout leaves behind once it went out: only for the person who finished it, and only while something is left to do.
function sentRowOf(hold, result, operatorId) {
  const row = hold.serviceRow || {};
  const own = hold.mine === true || String(row.technicianId || row.technician_id || '') === String(operatorId);
  if (!own || !result) return null;
  const needs = finishedVisitNeeds(result, { visitId: hold.serviceId, collects: row.completionInvoiceAlreadySent !== true, followupBooking: hold.followupBooking === true });
  return needs ? { ...hold, status: 'sent', error: '', needs, result } : null;
}
const isStaleStageSnapshot = (cur, hold) => Boolean(
  cur && cur.stageId === hold.id && (STAGE_RANK[cur.status] ?? 0) > (STAGE_RANK[hold.status] ?? 0),
);

function mergeServerActiveHolds(prev, stops) {
  const services = (Array.isArray(stops) ? stops : []).flatMap((stop) => (Array.isArray(stop?.services) ? stop.services : []));
  let changed = false;
  const next = { ...prev };
  const droppedCompleted = [];
  for (const svc of services) {
    if (!svc || !svc.id) continue;
    const id = String(svc.id);
    if (TERMINAL_STATUSES.has(svc.status)) {
      const prevHold = next[id];
      if (!prevHold || prevHold.status === 'sent') continue;
      if (svc.status === 'completed') droppedCompleted.push({ ...prevHold, serviceRow: svc });
      delete next[id];
      changed = true;
      continue;
    }
    const hold = svc.activeStagedHold;
    if (!hold || !hold.id || !ACTIVE_HOLD_STATUSES.has(hold.status) || isStaleStageSnapshot(next[id], hold)) continue;
    const entry = buildHydratedHoldEntry(svc, hold, next[id]);
    if (holdMatchesEntry(next[id], entry)) continue;
    next[id] = entry;
    changed = true;
  }
  return { next: changed ? next : prev, droppedCompleted };
}

// The day already reads completed. Went out: what it still needs. Still finishing: kept, so the poll below learns that.
function leftoverOf(hold, staged, operatorId) {
  if (staged?.status === 'committing') return { ...hold, status: 'committing' };
  return staged?.status === 'committed' ? sentRowOf(hold, staged.result, operatorId) : null;
}

function withoutHold(holds, serviceId) {
  if (!holds[serviceId]) return holds;
  const next = { ...holds };
  delete next[serviceId];
  return next;
}
// `row` null: the closeout is settled. A send that is still running never brings back a row that was taken off meanwhile.
function withPolledRow(holds, serviceId, row) {
  if (!row) return withoutHold(holds, serviceId);
  return row.status === 'sent' || holds[serviceId] ? { ...holds, [serviceId]: row } : holds;
}
const isDue = (hold) => {
  const sendAt = hold.sendAfter ? Date.parse(hold.sendAfter) : 0;
  return !Number.isFinite(sendAt) || Date.now() + 200 >= sendAt;
};

export function useBackgroundStagedHolds({ request, onCommitted, stops = [], operatorId = null }) {
  const [holdsById, setHoldsById] = useState(() => readStoredHolds(operatorId));
  const holdsRef = useRef(holdsById);
  holdsRef.current = holdsById;
  const loadedOpRef = useRef(operatorId);
  const onCommittedRef = useRef(onCommitted);
  const liveById = new Map((Array.isArray(stops) ? stops : []).flatMap((s) => (s?.services || []).map((m) => [String(m.id), m])));
  const rowsRef = useRef(liveById);
  rowsRef.current = liveById;
  onCommittedRef.current = onCommitted;
  useEffect(() => {
    if (loadedOpRef.current !== operatorId) { loadedOpRef.current = operatorId; setHoldsById(readStoredHolds(operatorId)); return; }
    writeStoredHolds(operatorId, holdsById);
  }, [operatorId, holdsById]);

  // Hydrate server-held closeouts carried on the schedule feed (survives reload / iOS app switch).
  // Verify the specific stage actually committed before clearing its local IndexedDB draft so a
  // failed or still-committing hold is never discarded just because another submission completed the row.
  useEffect(() => {
    const { droppedCompleted } = mergeServerActiveHolds(holdsRef.current, stops);
    setHoldsById((prev) => mergeServerActiveHolds(prev, stops).next);
    if (!operatorId || !droppedCompleted.length || typeof request !== 'function') return;
    droppedCompleted.forEach((hold) => {
      if (!hold.stageId) return;
      void request(`/admin/dispatch/${hold.serviceId}/stage-complete/status?stageId=${encodeURIComponent(hold.stageId)}`)
        .then((res) => {
          // The visit already reads completed: a stage still finishing its last steps went out too.
          if (['committing', 'committed'].includes(res?.staged?.status)) onCommittedRef.current?.(hold.serviceId);
          const left = leftoverOf(hold, res?.staged, operatorId);
          if (left) setHoldsById((prev) => ({ ...prev, [hold.serviceId]: left }));
          if (res?.staged?.status === 'committed') {
            return clearSettledBackgroundAttempt(hold.serviceId, operatorId, res.staged.idempotencyKey || hold.idempotencyKey);
          }
          return null;
        })
        .catch(() => {});
    });
  }, [stops, operatorId, request]);

  const trackHold = useCallback((serviceRow, staged, { followupBooking = false } = {}) => {
    if (!serviceRow?.id || !staged?.id) return;
    const id = String(serviceRow.id);
    const status = staged.status || 'pending';
    const sendAfter = staged.sendAfter || null;
    const idempotencyKey = staged.idempotencyKey || staged.submittedBody?.idempotencyKey || null;
    setHoldsById((prev) => {
      if (prev[id]?.stageId === staged.id) return prev;
      return { ...prev, [id]: { mine: true, followupBooking, serviceId: id, serviceName: serviceLabelOf(serviceRow), stageId: staged.id, idempotencyKey, sendAfter, status, error: '', serviceRow } };
    });
  }, []);

  const clearHold = useCallback((serviceId) => {
    if (!serviceId) return;
    setHoldsById((prev) => withoutHold(prev, String(serviceId)));
  }, []);

  const activeKey = Object.values(holdsById).filter(isActiveBackgroundHold).map((h) => `${h.serviceId}:${h.stageId}:${h.status}`).join('|');
  useEffect(() => {
    if (!activeKey || !operatorId || typeof request !== 'function') return undefined;
    let cancelled = false;
    const pollDue = async () => {
      for (const hold of Object.values(holdsRef.current).filter((h) => isActiveBackgroundHold(h) && isDue(h))) {
        try {
          const res = await request(`/admin/dispatch/${hold.serviceId}/stage-complete/status?stageId=${encodeURIComponent(hold.stageId)}`);
          if (cancelled) return;
          const staged = res?.staged || null;
          const row = holdRowFromPoll(hold, staged) || leftoverOf({ ...hold, serviceRow: hold.serviceRow || rowsRef.current.get(hold.serviceId) }, staged, operatorId);
          setHoldsById((prev) => withPolledRow(prev, hold.serviceId, row));
          if (staged?.status !== 'committed') continue;
          onCommittedRef.current?.(hold.serviceId); // with the change above, so the stop never reads as open in between
          await clearSettledBackgroundAttempt(hold.serviceId, operatorId, staged.idempotencyKey || hold.idempotencyKey);
        } catch (err) {
          if (!cancelled && (err?.status === 403 || err?.status === 404)) clearHold(hold.serviceId);
        }
      }
    };
    void pollDue();
    const iv = setInterval(() => { void pollDue(); }, 2000);
    return () => { cancelled = true; clearInterval(iv); };
  }, [activeKey, operatorId, request, clearHold]);

  const holds = Object.values(holdsById).map((h) => ({ ...h, serviceRow: liveById.get(h.serviceId) || h.serviceRow || { id: h.serviceId, serviceType: h.serviceName } }));
  return { holdsById, holds, trackHold, clearHold };
}

async function persistCancelledDraft({ hold, operatorId, rawBody, expectedBody = null, idempotencyKey = null, allowKeyRotation = false }) {
  if (!operatorId || !rawBody || typeof rawBody !== 'object') return null;
  const restored = { ...rawBody, idempotencyKey: idempotencyKey || genIdempotencyKey() };
  const ok = await putFastCompletionAttempt(hold.serviceId, operatorId, {
    body: restored,
    summary: hold.serviceName || '',
    expectedBody,
    allowKeyRotation,
    sheet: hold.serviceLine || hold.serviceRow?.serviceLine || null,
  });
  return ok ? restored : null;
}

async function ensureDurableDraftBeforeCancel({ hold, operatorId, request }) {
  // P0 #2: Never cancel a server-held closeout before operatorId is loaded;
  // without an operator scope we cannot verify or persist a durable local copy.
  if (!operatorId) return { ok: false, preserved: false, wrotePreCancel: false, expectedBody: null };
  const current = await getFastCompletionAttempt(hold.serviceId, operatorId);
  if (!current?.available) return { ok: false, preserved: false, wrotePreCancel: false, expectedBody: null };
  const localBody = current.attempt?.body || null;
  if (localBody) {
    // Never treat a local draft with a DIFFERENT idempotency key as covering
    // another device's held submission — abort cancel and reopen the sheet.
    const matches = Boolean(hold.idempotencyKey && localBody.idempotencyKey === hold.idempotencyKey);
    return { ok: matches, preserved: matches, wrotePreCancel: false, expectedBody: localBody };
  }
  const statusRes = await request(`/admin/dispatch/${hold.serviceId}/stage-complete/status?stageId=${encodeURIComponent(hold.stageId)}`);
  const serverBody = statusRes?.staged?.submittedBody || null;
  if (!serverBody) return { ok: true, preserved: false, wrotePreCancel: false, expectedBody: null };
  // Keep cross-device pre-cancel copy tied to the stage's idempotencyKey until
  // /cancel succeeds so a commit race cleanly reconciles and deletes it.
  const preKey = hold.idempotencyKey || serverBody.idempotencyKey || null;
  const stored = await persistCancelledDraft({ hold, operatorId, rawBody: serverBody, expectedBody: null, idempotencyKey: preKey });
  return { ok: Boolean(stored), preserved: Boolean(stored), wrotePreCancel: Boolean(stored), expectedBody: stored };
}

async function cancelStagedHoldRequest({ hold, operatorId, request, clearHold, fetchSchedule, openServiceReport }) {
  const reopen = (restoredFromUndo = null) => {
    if (!hold.serviceRow?.id) return;
    openServiceReport(restoredFromUndo ? { ...hold.serviceRow, restoredFromUndo } : hold.serviceRow);
  };
  let pre = null;
  try {
    pre = await ensureDurableDraftBeforeCancel({ hold, operatorId, request });
    if (!pre.ok) { reopen(); return false; }
    const res = await request(`/admin/dispatch/${hold.serviceId}/stage-complete/cancel`, {
      method: 'POST',
      body: JSON.stringify({ stageId: hold.stageId }),
    });
    const cancelledBody = res?.staged?.submittedBody || pre.expectedBody || null;
    let reopenedDraft = null;
    if (cancelledBody) {
      reopenedDraft = await persistCancelledDraft({ hold, operatorId, rawBody: cancelledBody, expectedBody: pre.expectedBody, allowKeyRotation: Boolean(pre.expectedBody) });
    }
    clearHold(hold.serviceId);
    fetchSchedule({ background: true });
    reopen(reopenedDraft);
    return true;
  } catch (err) {
    if (err?.code === 'already_committed') {
      if (pre?.expectedBody && operatorId) {
        await deleteFastCompletionAttempt(hold.serviceId, operatorId, { expectedBody: pre.expectedBody }).catch(() => {});
      }
      clearHold(hold.serviceId);
      fetchSchedule({ background: true });
    } else reopen();
    return false;
  }
}

// `closeOnHold`: the page shows the held send itself (the green strip), so no sheet waits on it.
function buildDrivewayFields({ serviceRow, progress, customerHomeByStopRef, trackHold, clearHold, clearActiveSheets, openServiceReport, fetchSchedule, onFinished }) {
  const onOneTapStaged = (staged, facts) => {
    const ch = extractCustomerHomeFromStage(staged);
    if (ch && progress) customerHomeByStopRef.current.set(progress.stopKey, ch);
    trackHold(serviceRow, staged, facts);
    clearActiveSheets();
    fetchSchedule({ background: true });
    if (progress?.nextService) openServiceReport(progress.nextService);
    else onFinished?.();
  };
  const baseCallbacks = {
    closeOnHold: true,
    onStaged: (staged, facts) => trackHold(serviceRow, staged, facts),
    onOneTapStaged,
    onUndoCancelled: () => clearHold(serviceRow.id),
  };
  if (!progress) return { driveway: baseCallbacks };
  return {
    initialCustomerHome: customerHomeByStopRef.current.get(progress.stopKey) || undefined,
    driveway: {
      ...baseCallbacks,
      position: progress.position, total: progress.total, nextLabel: progress.nextLabel,
      onCustomerHomeChange: (val) => { if (VALID_CUSTOMER_HOME.has(val)) customerHomeByStopRef.current.set(progress.stopKey, val); },
      onOpenNext: onOneTapStaged,
      onOpenNextAfterSave: () => {
        clearHold(serviceRow.id); clearActiveSheets(); fetchSchedule({ background: true });
        if (progress.nextService) openServiceReport(progress.nextService);
      },
    },
  };
}

const visitRowOf = (stops, id) => (Array.isArray(stops) ? stops : []).flatMap((stop) => stop?.services || [])
  .find((row) => String(row?.id) === String(id)) || { id };

// A finished visit's own page closes with it, back to the day, where the next visit is first.
export function useLeaveVisitPage(visitKey, setSearchParams) {
  return useCallback(() => {
    if (visitKey) setSearchParams((params) => { params.delete('visit'); return params; });
  }, [visitKey, setSearchParams]);
}

export function useDrivewaySheetBridge({ stops, operatorId = null, request, rawHandleEnRoute, openServiceReport, clearActiveSheets, fetchSchedule, onFinished = null }) {
  const [sentVisit, setSentVisit] = useState(null); // the last held visit that really went out
  const { holdsById, holds, trackHold, clearHold } = useBackgroundStagedHolds({
    request, stops, operatorId, onCommitted: (id) => { fetchSchedule({ background: true }); setSentVisit(visitRowOf(stops, id)); },
  });
  const customerHomeByStopRef = useRef(new Map());
  const acknowledgedStopsRef = useRef(new Set());
  const [guard, setGuard] = useState(null);
  const [guardBusy, setGuardBusy] = useState(false);
  const [guardError, setGuardError] = useState('');
  const [cancellingId, setCancellingId] = useState(null);

  const handleEnRoute = useCallback((serviceId) => {
    const incomplete = findEarlierIncompleteStop(stops, serviceId, holdsById, acknowledgedStopsRef.current)
      || findUnclosedOnSiteStop(stops, serviceId, holdsById, acknowledgedStopsRef.current);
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

  const cancelHold = useCallback(async (hold) => {
    if (!hold?.serviceId || !hold?.stageId || typeof request !== 'function') return false;
    setCancellingId(hold.serviceId);
    try {
      return await cancelStagedHoldRequest({ hold, operatorId, request, clearHold, fetchSchedule, openServiceReport });
    } finally {
      setCancellingId((cur) => (cur === hold.serviceId ? null : cur));
    }
  }, [operatorId, request, clearHold, fetchSchedule, openServiceReport]);

  const fieldsFor = useCallback((serviceRow) => {
    if (!serviceRow?.id) return {};
    const progress = findDrivewayProgress(stops, serviceRow.id, holdsById);
    return {
      ...buildDrivewayFields({ serviceRow, progress, customerHomeByStopRef, trackHold, clearHold, clearActiveSheets, openServiceReport, fetchSchedule, onFinished }),
      ...(serviceRow.restoredFromUndo ? { restoredFromUndo: serviceRow.restoredFromUndo } : {}),
    };
  }, [stops, holdsById, trackHold, clearHold, clearActiveSheets, openServiceReport, fetchSchedule, onFinished]);

  return {
    sentVisit,
    finishVisit: (serviceId) => { clearHold(serviceId); fetchSchedule(); onFinished?.(); },
    holds, holdsById, clearHold, cancelHold: operatorId ? cancelHold : null, cancellingId, fieldsFor, handleEnRoute,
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
