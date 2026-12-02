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

function isSamePollScope(scopeRef, target) {
  const cur = scopeRef.current;
  return cur.serviceId === target.serviceId
    && cur.operatorId === target.operatorId
    && cur.stagedId === target.stagedId;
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

async function applyPolledStage({
  next,
  confirmable,
  handOffConfirmPrompt,
  finishCommitted,
  setStaged,
  setStageError,
}) {
  if (shouldPollContinue(next)) {
    setStaged(null);
    setStageError('');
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
    });
    if (handedOff) return;
  }
  setStaged(next);
  if (next.status === 'failed') {
    setStageError(next.lastError || 'Held closeout failed to commit.');
  }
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
  onConfirmPrompt,
}) {
  const { undoEnabled, acceptNew, pendingStage, contextLine } = readUndoFlags(undoSend);
  const [staged, setStaged] = useState(null);
  const [stageBusy, setStageBusy] = useState(false);
  const [stageError, setStageError] = useState('');
  const summaryRef = useRef('');
  const stagedBodyRef = useRef(null);
  const stagedInSessionRef = useRef(false);
  const dismissedIdsRef = useRef(new Set());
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
  const onConfirmPromptRef = useRef(onConfirmPrompt);
  onConfirmPromptRef.current = onConfirmPrompt;

  // Reset staging state when switching services or operators.
  useEffect(() => {
    setStaged(null);
    setStageBusy(false);
    setStageError('');
    summaryRef.current = '';
    stagedBodyRef.current = null;
    stagedInSessionRef.current = false;
    dismissedIdsRef.current = new Set();
    pollInFlightRef.current = false;
  }, [serviceId, operatorId]);

  const handOffConfirmPrompt = useCallback(async ({ stageId, code, message, body }) => {
    if (!confirmable || !CONFIRMABLE_CODES.has(code)) return false;
    const recoveredBody = body || stagedBodyRef.current;
    if (!recoveredBody) return false;
    if (stageId) {
      dismissedIdsRef.current.add(stageId);
      await request(`${base}/stage-complete/cancel`, {
        method: 'POST',
        body: JSON.stringify({ stageId }),
      }).catch(() => null);
    }
    setStaged(null);
    setStageBusy(false);
    setStageError('');
    onConfirmPromptRef.current?.({
      code,
      message: message || '',
      body: recoveredBody,
      summary: summaryRef.current,
    });
    return true;
  }, [base, request, confirmable]);

  // Hydrate an active server-held staged closeout on sheet open/reload.
  useEffect(() => {
    if (!undoEnabled) {
      setStaged(null);
      return;
    }
    if (!pendingStage?.id || dismissedIdsRef.current.has(pendingStage.id)) return;
    if (!['pending', 'committing', 'failed'].includes(pendingStage.status)) return;
    if (pendingStage.status === 'failed' && CONFIRMABLE_CODES.has(pendingStage.result?.code)) {
      void handOffConfirmPrompt({
        stageId: pendingStage.id,
        code: pendingStage.result.code,
        message: readPollErrorMessage(pendingStage),
        body: pendingStage.submittedBody,
      });
      return;
    }
    setStaged((prev) => (prev && prev.id === pendingStage.id ? prev : pendingStage));
    if (pendingStage.status === 'failed' && pendingStage.lastError) setStageError(pendingStage.lastError);
  }, [undoEnabled, pendingStage, handOffConfirmPrompt]);

  const finishCommitted = useCallback((row, response = null) => {
    if (row?.id) dismissedIdsRef.current.add(row.id);
    const fullResponse = response || row?.result || { success: true, serviceRecordId: row?.serviceRecordId || null };
    setStaged(null);
    setStageBusy(false);
    setStageError('');
    onCommittedRef.current?.({
      summary: summaryRef.current || 'Closeout saved',
      customerText: fullResponse?.customerText || null,
      response: fullResponse,
    });
  }, []);

  const pollStatus = useCallback(async () => {
    const target = { ...scopeRef.current };
    if (!base || typeof request !== 'function' || !target.stagedId || pollInFlightRef.current) return;
    pollInFlightRef.current = true;
    try {
      const res = await request(`${base}/stage-complete/status?stageId=${encodeURIComponent(target.stagedId)}`);
      if (!isSamePollScope(scopeRef, target)) return;
      const next = res?.staged || null;
      if (!pollStageMatchesTarget(next, target)) return;
      await applyPolledStage({
        next,
        confirmable,
        handOffConfirmPrompt,
        finishCommitted,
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
    if (!undoEnabled || !stagedId || !isActiveHold) return undefined;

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
  }, [undoEnabled, stagedId, isActiveHold, stagedSendAfter, pollStatus]);

  const stageSubmit = useCallback(async ({ body, summary }) => {
    const effectiveLine = serviceLine || contextLine;
    const payload = effectiveLine ? { ...body, serviceLine: effectiveLine } : body;
    const result = await request(`${base}/stage-complete`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    summaryRef.current = String(summary || '');
    stagedBodyRef.current = body;
    stagedInSessionRef.current = true;
    setStageError('');
    if (result?.staged) {
      dismissedIdsRef.current.delete(result.staged.id);
      setStaged(result.staged);
    }
    return result;
  }, [base, request, serviceLine, contextLine]);

  const cancelStaged = useCallback(async () => {
    if (stageBusy || !staged?.id) return;
    const reopened = !stagedInSessionRef.current;
    const cancelTarget = staged;
    setStageBusy(true);
    setStageError('');
    try {
      if (typeof beforeCancelRef.current === 'function') {
        const prep = await beforeCancelRef.current({ staged: cancelTarget, reopened });
        if (prep && prep.ok === false) {
          setStageError(prep.error || 'Could not restore your staged report before undoing.');
          return;
        }
      }
      const res = await request(`${base}/stage-complete/cancel`, {
        method: 'POST',
        body: JSON.stringify({ stageId: cancelTarget.id }),
      });
      dismissedIdsRef.current.add(cancelTarget.id);
      if (res?.staged?.id) dismissedIdsRef.current.add(res.staged.id);
      setStaged(null);
      stagedInSessionRef.current = false;
      onCancelledRef.current?.({ staged: res?.staged || cancelTarget, reopened });
    } catch (err) {
      if (err?.code === 'already_committed') {
        await pollStatus();
      } else {
        setStageError(err?.message || 'Could not cancel staged closeout.');
      }
    } finally {
      setStageBusy(false);
    }
  }, [base, request, staged, stageBusy, pollStatus]);

  const flushStaged = useCallback(async () => {
    if (stageBusy || !staged?.id) return;
    setStageBusy(true);
    setStageError('');
    try {
      const res = await request(`${base}/stage-complete/flush`, {
        method: 'POST',
        body: JSON.stringify({ stageId: staged.id }),
      });
      finishCommitted(res?.staged || staged, res);
    } catch (err) {
      const handedOff = await handOffConfirmPrompt({
        stageId: staged.id,
        code: err?.code,
        message: err?.message,
        body: err?.staged?.submittedBody,
      });
      if (handedOff) return;
      setStageError(err?.message || 'Could not send held closeout right now.');
      await pollStatus();
      setStageBusy(false);
    }
  }, [base, request, staged, stageBusy, finishCommitted, pollStatus, handOffConfirmPrompt]);

  return {
    undoEnabled,
    acceptNew,
    staged,
    stageBusy,
    stageError,
    stageSubmit,
    cancelStaged,
    flushStaged,
  };
}
