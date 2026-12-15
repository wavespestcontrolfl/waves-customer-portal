// client/src/hooks/useUndoSendStage.js
//
// Phase 1B Part 2: 60-second server-held Undo Send hook shared by all Fast Complete
// sheets through useFastCompleteSubmit when GATE_FAST_COMPLETE_UNDO_SEND is live.
import { useCallback, useEffect, useRef, useState } from 'react';

const CONFIRMABLE_CODES = new Set(['report_rules_review', 'promise_marks_changed']);

export function computeSecondsLeft(sendAfter, nowMs = Date.now()) {
  if (!sendAfter) return 0;
  const targetMs = Date.parse(sendAfter);
  if (!Number.isFinite(targetMs)) return 0;
  return Math.max(0, Math.min(120, Math.ceil((targetMs - nowMs) / 1000)));
}

function isSameVisitScope(scopeRef, target) {
  const cur = scopeRef.current;
  return cur.serviceId === target.serviceId && cur.operatorId === target.operatorId;
}

function isSamePollScope(scopeRef, target) {
  return isSameVisitScope(scopeRef, target) && scopeRef.current.stagedId === target.stagedId;
}

function pollStageMatchesTarget(next, target) {
  if (!next) return true;
  if (next.id !== target.stagedId) return false;
  return !next.scheduledServiceId || String(next.scheduledServiceId) === target.serviceId;
}

function readPollErrorMessage(next) {
  return next.result?.error || next.result?.message || next.lastError || '';
}

function shouldPollContinue(next) {
  return !next || next.status === 'cancelled';
}

function pickStagedRestoreRow(next, stagedSnapshot, targetId) {
  if (!next) return stagedSnapshot || { id: targetId };
  return stagedSnapshot ? { ...stagedSnapshot, ...next } : next;
}

function notifyPolledFailure(next, { setStaged, setStageError, onFailed }) {
  setStaged(next);
  if (next.status !== 'failed') return;
  const msg = next.lastError || readPollErrorMessage(next) || 'Held closeout failed to commit.';
  setStageError(msg);
  onFailed?.({ staged: next, code: next.result?.code || '', message: msg });
}

async function applyPolledStage({
  targetId,
  next,
  confirmable,
  reopened = false,
  stagedSnapshot = null,
  dismissedIdsRef,
  handOffConfirmPrompt,
  finishCommitted,
  onCancelled,
  onFailed,
  setStaged,
  setStageError,
}) {
  if (shouldPollContinue(next)) {
    if (targetId) dismissedIdsRef.current.add(targetId);
    setStaged(null);
    setStageError('');
    onCancelled?.({ staged: pickStagedRestoreRow(next, stagedSnapshot, targetId), reopened, remoteCancelled: true });
    return;
  }
  if (next.status === 'committed') {
    finishCommitted(next, next.result || { success: true, serviceRecordId: next.serviceRecordId || null });
    return;
  }
  if (next.status === 'failed' && CONFIRMABLE_CODES.has(next.result?.code) && confirmable) {
    const handedOff = await handOffConfirmPrompt({
      stageId: next.id,
      code: next.result.code,
      message: readPollErrorMessage(next),
      body: next.submittedBody,
      stagedRow: next,
    });
    if (handedOff) return;
  }
  notifyPolledFailure(next, { setStaged, setStageError, onFailed });
}

function readUndoFlags(undoSend) {
  const undoEnabled = undoSend?.enabled === true;
  return {
    undoEnabled,
    acceptNew: undoEnabled && undoSend?.acceptNew !== false,
    pendingStage: undoSend?.pending || null,
    contextLine: undoSend?.serviceLine || null,
  };
}

function isActiveHoldStatus(row) {
  return row?.status === 'pending' || row?.status === 'committing';
}

export default function useUndoSendStage({
  base,
  request,
  serviceId,
  operatorId = '',
  confirmable = false,
  undoSend = null,
  serviceLine = null,
  beforeCancel = null,
  onCommitted,
  onCancelled,
  onFailed,
  onConfirmPrompt,
}) {
  const { undoEnabled, acceptNew, pendingStage, contextLine } = readUndoFlags(undoSend);
  const [staged, setStaged] = useState(null);
  const [stagedInSession, setStagedInSession] = useState(false);
  const [stageBusy, setStageBusy] = useState(false);
  const [stageError, setStageError] = useState('');
  const summaryRef = useRef('');
  const stagedRowRef = useRef(null);
  stagedRowRef.current = staged;
  const stagedBodyRef = useRef(null);
  const stagedInSessionRef = useRef(false);
  const dismissedIdsRef = useRef(new Set());
  const handOffInFlightRef = useRef(new Set());
  const pollInFlightRef = useRef(false);
  const scopeRef = useRef({ serviceId: '', operatorId: '', stagedId: null });
  scopeRef.current.serviceId = String(serviceId || '');
  scopeRef.current.operatorId = String(operatorId || '');
  scopeRef.current.stagedId = staged?.id || null;
  const beforeCancelRef = useRef(beforeCancel);
  beforeCancelRef.current = beforeCancel;
  const onCommittedRef = useRef(onCommitted);
  onCommittedRef.current = onCommitted;
  const onCancelledRef = useRef(onCancelled);
  onCancelledRef.current = onCancelled;
  const onFailedRef = useRef(onFailed);
  onFailedRef.current = onFailed;
  const onConfirmPromptRef = useRef(onConfirmPrompt);
  onConfirmPromptRef.current = onConfirmPrompt;

  // Reset staging state when switching services or operators.
  useEffect(() => {
    setStaged(null); setStagedInSession(false); setStageBusy(false); setStageError('');
    summaryRef.current = ''; stagedBodyRef.current = null; stagedInSessionRef.current = false;
    dismissedIdsRef.current = new Set(); handOffInFlightRef.current = new Set(); pollInFlightRef.current = false;
  }, [serviceId, operatorId]);

  const showHydratedHold = useCallback((row) => {
    setStaged((prev) => (prev && prev.id === row.id ? prev : row));
    if (row.status === 'failed') {
      const msg = row.lastError || readPollErrorMessage(row) || 'Held closeout failed to commit.';
      setStageError((prev) => prev || msg);
      onFailedRef.current?.({ staged: row, code: row.result?.code || '', message: msg });
    }
  }, []);

  const persistBeforePromptCancel = useCallback(async ({ stageId, recoveredBody, stagedRow, target }) => {
    if (!stageId || stagedInSessionRef.current || typeof beforeCancelRef.current !== 'function') return true;
    const cancelTarget = stagedRow || stagedRowRef.current || { id: stageId, submittedBody: recoveredBody };
    const prep = await beforeCancelRef.current({ staged: cancelTarget, reopened: true, forConfirmPrompt: true });
    if (!isSameVisitScope(scopeRef, target)) return false;
    if (prep && prep.ok === false) {
      setStageError(prep.error || 'Could not restore your staged report before confirming.');
      return false;
    }
    return true;
  }, []);

  const handOffConfirmPrompt = useCallback(async ({ stageId, code, message, body, stagedRow = null }) => {
    if (!confirmable || !CONFIRMABLE_CODES.has(code)) return false;
    const recoveredBody = body || stagedBodyRef.current;
    if (!recoveredBody) return false;
    const inFlight = handOffInFlightRef.current;
    if (stageId && inFlight.has(stageId)) return true;
    if (stageId) inFlight.add(stageId);
    try {
      const reopened = !stagedInSessionRef.current;
      const target = { serviceId: scopeRef.current.serviceId, operatorId: scopeRef.current.operatorId };
      if (!(await persistBeforePromptCancel({ stageId, recoveredBody, stagedRow, target }))) return false;
      if (stageId) {
        dismissedIdsRef.current.add(stageId);
        await request(`${base}/stage-complete/cancel`, {
          method: 'POST',
          body: JSON.stringify({ stageId }),
        }).catch(() => null);
        if (!isSameVisitScope(scopeRef, target)) return false;
      }
      setStaged(null); setStagedInSession(false); setStageBusy(false); setStageError(''); stagedInSessionRef.current = false;
      await onConfirmPromptRef.current?.({
        code,
        message: message || '',
        body: recoveredBody,
        summary: summaryRef.current,
        reopened,
      });
      return true;
    } finally {
      if (stageId) inFlight.delete(stageId);
    }
  }, [base, request, confirmable, persistBeforePromptCancel]);

  // Hydrate an active server-held staged closeout on sheet open/reload.
  useEffect(() => {
    if (!undoEnabled || !pendingStage?.id || dismissedIdsRef.current.has(pendingStage.id) || handOffInFlightRef.current.has(pendingStage.id)) return;
    if (!['pending', 'committing', 'failed'].includes(pendingStage.status)) return;
    if (stagedRowRef.current?.id === pendingStage.id && stagedRowRef.current?.status === pendingStage.status) return;
    if (pendingStage.status === 'failed' && CONFIRMABLE_CODES.has(pendingStage.result?.code) && confirmable) {
      const target = { serviceId: scopeRef.current.serviceId, operatorId: scopeRef.current.operatorId };
      void handOffConfirmPrompt({
        stageId: pendingStage.id,
        code: pendingStage.result.code,
        message: readPollErrorMessage(pendingStage),
        body: pendingStage.submittedBody,
        stagedRow: pendingStage,
      }).then((handedOff) => {
        if (!handedOff && isSameVisitScope(scopeRef, target)) showHydratedHold(pendingStage);
      });
      return;
    }
    showHydratedHold(pendingStage);
  }, [undoEnabled, pendingStage, confirmable, handOffConfirmPrompt, showHydratedHold]);

  const finishCommitted = useCallback((row, response = null) => {
    const mergedRow = row || stagedRowRef.current || null;
    if (mergedRow?.id) dismissedIdsRef.current.add(mergedRow.id);
    const fullResponse = response || mergedRow?.result || { success: true, serviceRecordId: mergedRow?.serviceRecordId || null };
    setStaged(null); setStagedInSession(false); setStageBusy(false); setStageError('');
    onCommittedRef.current?.({
      summary: summaryRef.current || 'Closeout saved',
      customerText: fullResponse?.customerText || null,
      response: fullResponse,
      staged: mergedRow,
    });
  }, []);

  const pollStatus = useCallback(async () => {
    const target = { ...scopeRef.current };
    if (!base || typeof request !== 'function' || !target.stagedId || pollInFlightRef.current) return;
    pollInFlightRef.current = true;
    const reopened = !stagedInSessionRef.current;
    const stagedSnapshot = stagedRowRef.current;
    try {
      const res = await request(`${base}/stage-complete/status?stageId=${encodeURIComponent(target.stagedId)}`);
      if (!isSamePollScope(scopeRef, target)) return;
      const next = res?.staged || null;
      if (!pollStageMatchesTarget(next, target)) return;
      await applyPolledStage({
        targetId: target.stagedId,
        next,
        confirmable,
        reopened,
        stagedSnapshot,
        dismissedIdsRef,
        handOffConfirmPrompt,
        finishCommitted,
        onCancelled: (detail) => {
          stagedInSessionRef.current = false;
          onCancelledRef.current?.(detail);
        },
        onFailed: (detail) => onFailedRef.current?.(detail),
        setStaged,
        setStageError,
      });
    } catch {
      /* transient poll errors wait for the next interval tick */
    } finally {
      pollInFlightRef.current = false;
    }
  }, [base, request, confirmable, finishCommitted, handOffConfirmPrompt]);

  // Poll at a steady 2s interval once countdown ends or row enters committing.
  const stagedId = staged?.id || null;
  const isActiveHold = isActiveHoldStatus(staged);
  const stagedSendAfter = staged?.sendAfter || null;
  useEffect(() => {
    if (!stagedId || !isActiveHold) return undefined;

    const remainingMs = stagedSendAfter
      ? Math.max(0, Date.parse(stagedSendAfter) - Date.now())
      : 0;

    let pollTimer = null;
    const startPolling = () => {
      void pollStatus();
      pollTimer = setInterval(() => { void pollStatus(); }, 2000);
    };
    const startDelay = setTimeout(startPolling, remainingMs + 250);
    return () => {
      clearTimeout(startDelay);
      if (pollTimer) clearInterval(pollTimer);
    };
  }, [stagedId, isActiveHold, stagedSendAfter, pollStatus]);

  const stageSubmit = useCallback(async ({ body, summary, fromRecovered = false }) => {
    const target = { serviceId: scopeRef.current.serviceId, operatorId: scopeRef.current.operatorId };
    const effectiveLine = serviceLine || contextLine;
    const payload = effectiveLine ? { ...body, serviceLine: effectiveLine } : body;
    const result = await request(`${base}/stage-complete`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    if (!isSameVisitScope(scopeRef, target)) return result;
    summaryRef.current = String(summary || '');
    stagedBodyRef.current = body;
    stagedInSessionRef.current = !fromRecovered; setStagedInSession(!fromRecovered); setStageError('');
    if (result?.staged?.status === 'committed') {
      finishCommitted(result.staged, result.staged.result || null);
      return result;
    }
    if (result?.staged) {
      dismissedIdsRef.current.delete(result.staged.id);
      setStaged(result.staged);
    }
    return result;
  }, [base, request, serviceLine, contextLine, finishCommitted]);

  const runBeforeCancel = useCallback(async ({ cancelTarget, reopened, target }) => {
    if (typeof beforeCancelRef.current !== 'function') return true;
    const prep = await beforeCancelRef.current({ staged: cancelTarget, reopened });
    if (!isSamePollScope(scopeRef, target)) return false;
    if (prep && prep.ok === false) {
      setStageError(prep.error || 'Could not restore your staged report before undoing.');
      return false;
    }
    return true;
  }, []);

  const cancelStaged = useCallback(async () => {
    if (stageBusy || !staged?.id) return;
    const target = { ...scopeRef.current };
    const reopened = !stagedInSessionRef.current;
    const cancelTarget = staged;
    setStageBusy(true);
    setStageError('');
    try {
      if (!(await runBeforeCancel({ cancelTarget, reopened, target }))) return;
      const res = await request(`${base}/stage-complete/cancel`, {
        method: 'POST',
        body: JSON.stringify({ stageId: cancelTarget.id }),
      });
      if (!isSamePollScope(scopeRef, target)) return;
      dismissedIdsRef.current.add(cancelTarget.id);
      if (res?.staged?.id) dismissedIdsRef.current.add(res.staged.id);
      setStaged(null); stagedInSessionRef.current = false; setStagedInSession(false);
      onCancelledRef.current?.({ staged: { ...cancelTarget, ...(res?.staged || {}) }, reopened });
      return true;
    } catch (err) {
      if (!isSamePollScope(scopeRef, target)) return;
      if (err?.code === 'already_committed') await pollStatus();
      else setStageError(err?.message || 'Could not cancel staged closeout.');
    } finally {
      if (isSameVisitScope(scopeRef, target)) setStageBusy(false);
    }
  }, [base, request, staged, stageBusy, pollStatus, runBeforeCancel]);

function readStagedErrorBody(err) {
  return err?.staged?.submittedBody || err?.details?.staged?.submittedBody;
}

  const flushStaged = useCallback(async () => {
    if (stageBusy || !staged?.id) return;
    const target = { ...scopeRef.current };
    const flushTarget = staged;
    setStageBusy(true);
    setStageError('');
    try {
      const res = await request(`${base}/stage-complete/flush`, {
        method: 'POST',
        body: JSON.stringify({ stageId: flushTarget.id }),
      });
      if (!isSamePollScope(scopeRef, target)) return;
      finishCommitted(res?.staged || flushTarget, res);
    } catch (err) {
      if (!isSamePollScope(scopeRef, target)) return;
      const handedOff = await handOffConfirmPrompt({
        stageId: flushTarget.id,
        code: err?.code,
        message: err?.message,
        body: readStagedErrorBody(err),
        stagedRow: flushTarget,
      });
      if (handedOff || !isSamePollScope(scopeRef, target)) return;
      setStageError(err?.message || 'Could not send held closeout right now.');
      await pollStatus();
      if (isSameVisitScope(scopeRef, target)) setStageBusy(false);
    }
  }, [base, request, staged, stageBusy, finishCommitted, pollStatus, handOffConfirmPrompt]);

  const hydrateStaged = useCallback((nextRow) => {
    if (!nextRow?.id) return;
    dismissedIdsRef.current.delete(nextRow.id);
    stagedInSessionRef.current = false; setStagedInSession(false); setStageError(''); setStaged(nextRow);
  }, []);

  return { undoEnabled, acceptNew, staged, stagedInSession, stageBusy, stageError, stageSubmit, cancelStaged, flushStaged, hydrateStaged };
}
