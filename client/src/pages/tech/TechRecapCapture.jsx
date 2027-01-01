import { useState, useEffect, useRef } from 'react';
import { deleteRecapClipDraft, getRecapClipDraft, putRecapClipDraft } from '../../lib/completion-resume-store';
import { clipRemoveError, holdForRecapUpload, useRecapRecoveryHold } from '../../lib/recapUploads';

// During-visit recap clip capture for the tech portal ("Your Visit, in Motion", P4b).
// Native camera -> tag the action -> presigned PUT to S3 -> lands in the customer's
// recap. All optional; rendered only on the active (on_site) PEST job behind the
// pest-recap-v1 flag. Mirrors the admin closeout RecapCapture but uses the tech
// bearer-token `request` helper + the Waves Admin look (DECISIONS 2026-10-03):
// ink and stone surfaces; `teal` and `green` are the ink accent, red an error.
// Inside the field workspace (.tech-field) these are the Waves Admin colors,
// light and dark; the fallbacks are for a render outside it.
const C = {
  bg: 'var(--tfx-bg, #fafaf9)', card: 'var(--tfx-card, #ffffff)', border: 'var(--tfx-border, #d6d3d1)', teal: 'var(--tfx-accent, #1c1917)',
  text: 'var(--tfx-text, #1c1917)', muted: 'var(--tfx-muted, #57534e)', red: 'var(--tfx-red, #a32d2d)', green: 'var(--tfx-ok, #1c1917)',
  action: 'var(--waves-gold, #ffd700)', onAction: 'var(--waves-gold-ink, #04395e)',
};

// role keys must match server ROLE_MAP (recap-media.js).
const CHIPS_TOP = [
  { role: 'perimeter', label: 'Spray: perimeter' },
  { role: 'eaves', label: 'Spray: eaves/soffits' },
  { role: 'entry', label: 'Spray: entry points' },
  { role: 'deweb', label: 'De-web: eaves/corners' },
  { role: 'sweep', label: 'Sweep: lanai/pool cage' },
  { role: 'bait', label: 'Bait placement' },
  { role: 'granule', label: 'Granule spread' },
  { role: 'pest', label: 'Live pest (found)' },
];
const CHIPS_MORE = [
  { role: 'inside', label: 'Spray: inside' },
  { role: 'foundation', label: 'Spray: foundation/weep holes' },
  { role: 'garage', label: 'Spray: garage' },
  { role: 'shrubs', label: 'Spray: shrubs/beds' },
  { role: 'dust', label: 'Dust: crack & crevice' },
  { role: 'wasp', label: 'Wasp nest removal' },
  { role: 'acpad', label: 'Treat AC pad' },
  { role: 'before', label: 'Before' },
  { role: 'after', label: 'After' },
];
const ROLE_LABELS = new Map([...CHIPS_TOP, ...CHIPS_MORE].map(({ role, label }) => [role, label]));
const TERMINAL_CONFIRM_STATUSES = new Set([413, 422]);

function readVideoDurationMs(file) {
  return new Promise((resolve) => {
    try {
      const url = URL.createObjectURL(file);
      const v = document.createElement('video');
      v.preload = 'metadata';
      v.onloadedmetadata = () => { URL.revokeObjectURL(url); resolve(Number.isFinite(v.duration) ? Math.round(v.duration * 1000) : null); };
      v.onerror = () => { URL.revokeObjectURL(url); resolve(null); };
      v.src = url;
    } catch { resolve(null); }
  });
}

async function reconcileConfirmDraft(draft, request) {
  const media = await request(`/tech/services/${draft.serviceId}/recap-media`);
  if (!Array.isArray(media?.items)) throw new Error('Couldn’t verify the pending upload. Try again.');
  const existing = media.items.find((item) => item.id === draft.mediaId);
  if (existing?.status === 'ready') return { draft, readyItems: media.items };
  if (!existing) {
    return { draft: { ...draft, mediaId: null, uploadUrl: null, uploaded: false, needsReconcile: false }, readyItems: null };
  }
  return { draft: { ...draft, needsReconcile: false }, readyItems: null };
}

async function deleteKnownDraft(draft, request) {
  try {
    await request(`/tech/services/${draft.serviceId}/recap-media/${draft.mediaId}`, { method: 'DELETE' });
  } catch (error) {
    if (error?.status !== 404) throw error;
  }
}

async function recoverUploadFailure(error, draft, request) {
  let retainedDraft = draft;
  let message = error?.message || 'Couldn’t add that clip. Try again or discard it.';
  if (error?.status === 403 && !error.cleanupFailed && !draft.uploaded && draft.mediaId) {
    try {
      // S3 answers 403 when a presign is no longer usable. Remove its known
      // uploading row before allowing Retry to mint a replacement row/key.
      await deleteKnownDraft(draft, request);
      retainedDraft = { ...draft, mediaId: null, uploadUrl: null, cleanupBeforeRetry: false };
      message = 'Upload link expired. Retry to request a new link.';
    } catch {
      // Keep the rejected presign until cleanup succeeds. This prevents a
      // fresh presign from leaving the known pending row orphaned.
      retainedDraft = { ...draft, cleanupBeforeRetry: true };
      message = 'Upload link expired, but cleanup failed. Retry to clean it up and request a new link.';
    }
  }
  if (draft.needsReconcile && TERMINAL_CONFIRM_STATUSES.has(error?.status)) {
    retainedDraft = { ...draft, retryable: false };
  }
  if (draft.presignAttempted && !draft.mediaId && error?.status === 400) {
    retainedDraft = { ...draft, retryable: false };
  }
  return { retainedDraft, message };
}

function discardButtonLabel(draft) {
  if (draft.discardPending) return 'Discarding…';
  return draft.discardRequested ? 'Retry discard' : 'Discard';
}

function rememberFailedDraft(map, serviceId, draft, message) {
  map.delete(serviceId);
  map.set(serviceId, { draft, message });
}

function forgetFailedDraft(map, serviceId, attemptId, onChange = () => {}) {
  const retained = map.get(serviceId);
  if (!retained || attemptId === undefined || retained.draft.attemptId === attemptId) {
    const changed = map.delete(serviceId);
    if (changed) onChange();
    return changed;
  }
  return false;
}

// A clip saved on the device while its upload was still running: the app
// closed (or the phone restarted) before it finished.
const INTERRUPTED_MESSAGE = 'This clip didn’t finish uploading. Retry or discard it.';

// Unfinished clips are also kept on the device (completion-resume-store), so
// closing the app in a dead zone does not lose them, scoped to the verified
// technician the page passes in (`staffId`). With no verified id nothing is
// kept on the device — never a shared anonymous bucket on a shared phone.
// Best effort: a device without IndexedDB keeps in-memory recovery only.
function saveClipOnDevice(serviceId, draft, message, scope) {
  if (!scope) return;
  // A discard in progress is not saved as in progress: on reopen it is a
  // plain retry of the discard.
  // The name and type ride beside the File: not every IndexedDB keeps a
  // File's name through storage, and the clip is shown by its name.
  void putRecapClipDraft(serviceId, {
    draft: { ...draft, discardPending: false }, message, fileName: draft.file?.name || '', fileType: draft.file?.type || '',
  }, scope);
}
function restoredClipDraft(record) {
  try {
    const name = record.fileName || 'recap clip';
    const file = new File([record.draft.file], name, { type: record.fileType || record.draft.contentType || '' });
    return { ...record.draft, file };
  } catch {
    return null;
  }
}
function forgetClipOnDevice(serviceId, scope) {
  if (!scope) return;
  void deleteRecapClipDraft(serviceId, scope);
}

const openPicker = (ref) => () => ref.current && ref.current.click();
const mediaKey = (serviceId, mediaId) => `${serviceId}:${mediaId}`;
const createRecoveryStore = () => ({ failedDrafts: new Map(), latestAttempts: new Map(), inFlightAttempts: new Map(), discardedMedia: new Set(), refreshServices: new Set(), nextAttempt: 0 });
const captureButtonLabel = (uploading, failedUpload) => (
  uploading ? `Uploading… (${uploading})` : failedUpload ? 'Resolve pending clip' : '+ Capture recap clip'
);
function requestRecoveryRefresh(ownedStore, recoveryStore, serviceId, notify) {
  if (!ownedStore) return;
  recoveryStore.refreshServices.add(serviceId);
  notify();
}
function isVisibleAttempt(mounted, recoveryStore, serviceId, targetServiceId, attemptId) {
  return mounted && recoveryStore.latestAttempts.get(targetServiceId) === attemptId && serviceId === targetServiceId;
}
function finishInFlightAttempt(recoveryStore, serviceId, attemptId, notify) {
  if (recoveryStore.inFlightAttempts.get(serviceId) !== attemptId) return;
  recoveryStore.inFlightAttempts.delete(serviceId);
  notify();
}
function showFinishedUpload(mounted, recoveryStore, serviceId, targetServiceId, setUploading) {
  if (mounted && serviceId === targetServiceId) {
    setUploading(Number(recoveryStore.inFlightAttempts.has(targetServiceId)));
  }
}

// The visit's clips. What a removal says stays apart from a failed upload, whose line carries Retry and Discard.
function RecapClips({ items, onRemove }) {
  const [removeErr, setRemoveErr] = useState(null);
  return (
    <>
      {items.length > 0 && (
        <div style={{ display: 'grid', gap: 8, marginBottom: 10 }}>
          {items.map((m) => (
            <div key={m.id} style={{ display: 'flex', alignItems: 'center', gap: 10, background: C.bg, border: `1px solid ${C.border}`, borderRadius: 'var(--corner-control, 4px)', padding: 8 }}>
              <div style={{ width: 38, height: 38, borderRadius: 'var(--corner-control, 4px)', background: C.bg, border: `1px solid ${C.border}`, flexShrink: 0 }} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 14, fontWeight: 500, color: C.text, textTransform: 'capitalize' }}>{m.role}</div>
                <div style={{ fontSize: 14, color: C.teal }}>“{m.caption}”</div>
              </div>
              <span style={{ fontSize: 14, color: m.status === 'ready' ? C.green : C.muted, fontWeight: 500 }}>{m.status === 'ready' ? 'Uploaded' : m.status}</span>
              <button onClick={async () => setRemoveErr(await onRemove(m.id))} style={{ background: 'none', border: 'none', color: C.muted, minWidth: 44, minHeight: 44, fontSize: 18, cursor: 'pointer' }}>×</button>
            </div>
          ))}
        </div>
      )}
      {removeErr && <div role="alert" style={{ fontSize: 14, color: C.red, margin: '0 0 10px', lineHeight: 1.4 }}>{removeErr}</div>}
    </>
  );
}

export default function TechRecapCapture({ service, request, staffId, recoveryStore: ownedRecoveryStore = null, recoveryRevision = 0, onRecoveryChange = () => {} }) {
  // The page passes the verified id as a string ('' / absent = none).
  const deviceScope = staffId;
  const serviceId = service?.id;
  const [itemState, setItemState] = useState({ serviceId: null, items: [] });
  const [pendingFile, setPendingFile] = useState(null);
  // A picked clip waiting for its tag is only in this page: it holds the
  // reload until it is tagged (the upload then holds) or cancelled.
  useEffect(() => (pendingFile ? holdForRecapUpload() : undefined), [pendingFile]);
  const [failedUpload, setFailedUpload] = useState(null);
  const [showMore, setShowMore] = useState(false);
  const [uploading, setUploading] = useState(0);
  const [err, setErr] = useState(null);
  // The saved-clip lookup for this visit is still running: capture waits, so
  // a new clip can neither hide the restored one nor overwrite its record.
  const [restoringFor, setRestoringFor] = useState(null);
  const fileRef = useRef(null);
  const serviceIdRef = useRef(serviceId);
  const serviceGenerationRef = useRef(0);
  const mountedRef = useRef(false);
  const [localRecoveryStore] = useState(createRecoveryStore);
  const recoveryStore = ownedRecoveryStore || localRecoveryStore;
  useRecapRecoveryHold(recoveryStore);
  serviceIdRef.current = serviceId;

  const isCurrentService = (targetServiceId, generation) => (
    serviceIdRef.current === targetServiceId && serviceGenerationRef.current === generation
  );

  const refresh = async (targetServiceId = serviceId, generation = serviceGenerationRef.current) => {
    try {
      const data = await request(`/tech/services/${targetServiceId}/recap-media`);
      if (isCurrentService(targetServiceId, generation)) {
        const items = (data?.items || []).filter((item) => !recoveryStore.discardedMedia.has(mediaKey(targetServiceId, item.id)));
        setItemState({ serviceId: targetServiceId, items });
      }
    } catch { /* keep the last confirmed list for this visit */ }
  };

  useEffect(() => {
    serviceIdRef.current = serviceId;
    const generation = serviceGenerationRef.current + 1;
    serviceGenerationRef.current = generation;
    const retained = recoveryStore.failedDrafts.get(serviceId);
    setPendingFile(null);
    setFailedUpload(retained?.draft || null);
    setShowMore(false);
    setUploading(recoveryStore.inFlightAttempts.has(serviceId) ? 1 : 0);
    setErr(retained?.message || null);
    if (serviceId) refresh(serviceId, generation);
    setRestoringFor(null);
    if (serviceId && !retained && deviceScope) {
      // Reopened app: bring back a clip saved on the device for this visit,
      // unless this session already has its own recovery state for it.
      setRestoringFor(serviceId);
      getRecapClipDraft(serviceId, deviceScope).then((record) => {
        const restored = record?.draft?.file ? restoredClipDraft(record) : null;
        if (!restored || !isCurrentService(serviceId, generation)) return;
        if (recoveryStore.failedDrafts.has(serviceId) || recoveryStore.inFlightAttempts.has(serviceId)) return;
        // A fresh attempt number in this session's counter, so Retry and
        // Discard treat the restored clip as the visit's latest attempt.
        const attemptId = recoveryStore.nextAttempt + 1;
        recoveryStore.nextAttempt = attemptId;
        recoveryStore.latestAttempts.set(serviceId, attemptId);
        const draft = { ...restored, attemptId };
        rememberFailedDraft(recoveryStore.failedDrafts, serviceId, draft, record.message || INTERRUPTED_MESSAGE);
        onRecoveryChange();
        setFailedUpload(draft);
        setErr(record.message || INTERRUPTED_MESSAGE);
      }).catch(() => {}).finally(() => {
        if (isCurrentService(serviceId, generation)) setRestoringFor(null);
      });
    }
    return () => {
      serviceIdRef.current = null;
      if (serviceGenerationRef.current === generation) serviceGenerationRef.current += 1;
    };
  }, [serviceId]); // eslint: react-hooks plugin is not configured in this repo;

  useEffect(() => {
    if (!ownedRecoveryStore) return;
    const retained = recoveryStore.failedDrafts.get(serviceId);
    setFailedUpload(retained?.draft || null);
    setErr(retained?.message || null);
    setUploading(recoveryStore.inFlightAttempts.has(serviceId) ? 1 : 0);
    setItemState((current) => current.serviceId === serviceId
      ? { ...current, items: current.items.filter((item) => !recoveryStore.discardedMedia.has(mediaKey(serviceId, item.id))) }
      : current);
    if (recoveryStore.refreshServices.delete(serviceId)) {
      refresh(serviceId, serviceGenerationRef.current);
    }
  }, [ownedRecoveryStore, recoveryRevision, serviceId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const onPick = (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (file && serviceId) { setPendingFile({ file, serviceId }); setShowMore(false); }
  };

  const upload = async (uploadDraft) => {
    let draft = uploadDraft;
    const targetServiceId = draft.serviceId;
    const generation = serviceGenerationRef.current;
    if (!isCurrentService(targetServiceId, generation) || recoveryStore.inFlightAttempts.has(targetServiceId)) return;
    const attemptId = recoveryStore.nextAttempt + 1;
    recoveryStore.nextAttempt = attemptId;
    recoveryStore.latestAttempts.set(targetServiceId, attemptId);
    recoveryStore.inFlightAttempts.set(targetServiceId, attemptId);
    forgetFailedDraft(recoveryStore.failedDrafts, targetServiceId);
    onRecoveryChange();
    draft = { ...draft, attemptId };
    const scope = deviceScope;
    saveClipOnDevice(targetServiceId, draft, INTERRUPTED_MESSAGE, scope);
    const canRetainAttempt = () => recoveryStore.latestAttempts.get(targetServiceId) === attemptId;
    const canApplyAttempt = () => isVisibleAttempt(mountedRef.current, recoveryStore, serviceIdRef.current, targetServiceId, attemptId);
    setPendingFile(null);
    setFailedUpload(null);
    setShowMore(false);
    setUploading((n) => n + 1);
    setErr(null);
    const uploadEnded = holdForRecapUpload();
    try {
      if (draft.durationMs === undefined) {
        const durationMs = draft.mediaType === 'video' ? await readVideoDurationMs(draft.file) : null;
        draft = { ...draft, durationMs };
      }

      if (draft.cleanupBeforeRetry && draft.mediaId) {
        try {
          await deleteKnownDraft(draft, request);
        } catch (cleanupError) {
          cleanupError.cleanupFailed = true;
          cleanupError.message = 'Upload link expired, but cleanup failed. Retry to clean it up and request a new link.';
          throw cleanupError;
        }
        draft = { ...draft, mediaId: null, uploadUrl: null, uploaded: false, cleanupBeforeRetry: false };
      }

      if (draft.needsReconcile && draft.mediaId) {
        const reconciled = await reconcileConfirmDraft(draft, request);
        draft = reconciled.draft;
        if (reconciled.readyItems) {
          forgetClipOnDevice(targetServiceId, scope);
          if (isCurrentService(targetServiceId, generation)) {
            setItemState({ serviceId: targetServiceId, items: reconciled.readyItems });
          } else {
            requestRecoveryRefresh(ownedRecoveryStore, recoveryStore, targetServiceId, onRecoveryChange);
          }
          return;
        }
      }

      if (!draft.mediaId || !draft.uploadUrl) {
        draft = { ...draft, presignAttempted: true };
        const presigned = await request(`/tech/services/${targetServiceId}/recap-media/presign`, {
          method: 'POST',
          body: JSON.stringify({ role: draft.role, mediaType: draft.mediaType, contentType: draft.contentType }),
        });
        draft = { ...draft, mediaId: presigned.mediaId, uploadUrl: presigned.uploadUrl };
        saveClipOnDevice(targetServiceId, draft, INTERRUPTED_MESSAGE, scope);
      }

      if (!draft.uploaded) {
        const put = await fetch(draft.uploadUrl, { method: 'PUT', headers: { 'Content-Type': draft.contentType }, body: draft.file });
        if (!put.ok) {
          const putError = new Error(`upload failed (${put.status})`);
          putError.status = put.status;
          throw putError;
        }
        draft = { ...draft, uploaded: true };
      }

      // Once PUT starts, finish confirmation against the captured original
      // service even if the tech navigates away. The generation guard below
      // still suppresses every stale UI update in the newly selected visit.
      draft = { ...draft, needsReconcile: true };
      saveClipOnDevice(targetServiceId, draft, INTERRUPTED_MESSAGE, scope);
      await request(`/tech/services/${targetServiceId}/recap-media/${draft.mediaId}/confirm`, {
        method: 'POST', body: JSON.stringify({ durationMs: draft.durationMs }),
      });
      forgetClipOnDevice(targetServiceId, scope);
      if (serviceIdRef.current === targetServiceId) {
        await refresh(targetServiceId, serviceGenerationRef.current);
      } else {
        requestRecoveryRefresh(ownedRecoveryStore, recoveryStore, targetServiceId, onRecoveryChange);
      }
    } catch (e) {
      const { retainedDraft, message } = await recoverUploadFailure(e, draft, request);
      if (canRetainAttempt()) {
        rememberFailedDraft(recoveryStore.failedDrafts, targetServiceId, retainedDraft, message);
        saveClipOnDevice(targetServiceId, retainedDraft, message, scope);
      }
      if (canApplyAttempt()) {
        // Keep the in-memory File, role, and any completed upload stages so Retry
        // can resume without asking the tech to capture or tag the clip again.
        setFailedUpload(retainedDraft);
        setErr(message);
      }
    } finally {
      uploadEnded();
      finishInFlightAttempt(recoveryStore, targetServiceId, attemptId, onRecoveryChange);
      showFinishedUpload(mountedRef.current, recoveryStore, serviceIdRef.current, targetServiceId, setUploading);
    }
  };

  const tag = (role) => {
    const file = pendingFile?.file;
    const targetServiceId = pendingFile?.serviceId;
    if (!file || !targetServiceId || targetServiceId !== serviceId) return;
    const mediaType = file.type.startsWith('image/') ? 'image' : 'video';
    const contentType = file.type || (mediaType === 'image' ? 'image/jpeg' : 'video/mp4');
    upload({ file, role, serviceId: targetServiceId, mediaType, contentType, durationMs: undefined, mediaId: null, uploadUrl: null, uploaded: false, needsReconcile: false, retryable: true, cleanupBeforeRetry: false, presignAttempted: false });
  };

  const discardFailedUpload = async () => {
    const discarded = failedUpload;
    if (!discarded) return;
    const scope = deviceScope;
    if (!discarded.mediaId) {
      forgetFailedDraft(recoveryStore.failedDrafts, discarded.serviceId, discarded.attemptId, onRecoveryChange);
      forgetClipOnDevice(discarded.serviceId, scope);
      setFailedUpload(null);
      setErr(null);
      return;
    }
    const cleanupDraft = { ...discarded, retryable: false, discardRequested: true, discardPending: true };
    rememberFailedDraft(recoveryStore.failedDrafts, discarded.serviceId, cleanupDraft, err);
    saveClipOnDevice(discarded.serviceId, cleanupDraft, err, scope);
    onRecoveryChange();
    setFailedUpload(cleanupDraft);
    try {
      await deleteKnownDraft(discarded, request);
      const latest = recoveryStore.latestAttempts.get(discarded.serviceId) === discarded.attemptId;
      recoveryStore.discardedMedia.add(mediaKey(discarded.serviceId, discarded.mediaId));
      if (latest) {
        forgetFailedDraft(recoveryStore.failedDrafts, discarded.serviceId, discarded.attemptId);
        forgetClipOnDevice(discarded.serviceId, scope);
      }
      onRecoveryChange();
      if (latest && mountedRef.current && serviceIdRef.current === discarded.serviceId) {
        setItemState((current) => current.serviceId === discarded.serviceId
          ? { ...current, items: current.items.filter((item) => item.id !== discarded.mediaId) }
          : current);
        setFailedUpload(null);
        setErr(null);
      }
    } catch {
      const latest = recoveryStore.latestAttempts.get(discarded.serviceId) === discarded.attemptId;
      const failedCleanup = { ...cleanupDraft, discardPending: false };
      const message = 'Couldn’t discard this clip from the visit. Retry discard.';
      if (latest) {
        rememberFailedDraft(recoveryStore.failedDrafts, discarded.serviceId, failedCleanup, message);
        saveClipOnDevice(discarded.serviceId, failedCleanup, message, scope);
        onRecoveryChange();
      }
      if (latest && mountedRef.current && serviceIdRef.current === discarded.serviceId) {
        setFailedUpload(failedCleanup);
        setErr(message);
      }
    }
  };

  const remove = async (id) => {
    const generation = serviceGenerationRef.current;
    const failed = await request(`/tech/services/${serviceId}/recap-media/${id}`, { method: 'DELETE' }).then(() => null, clipRemoveError);
    await refresh(serviceId, generation);
    return failed;
  };

  if (!serviceId) return null;

  const items = itemState.serviceId === serviceId ? itemState.items : [];
  const visiblePendingFile = pendingFile?.serviceId === serviceId ? pendingFile.file : null;
  const captureDisabled = Boolean(uploading) + Boolean(failedUpload) + Boolean(restoringFor === serviceId) > 0;
  const captureState = captureDisabled ? { cursor: 'default', opacity: 0.65 } : { cursor: 'pointer', opacity: 1 };
  const chip = { display: 'flex', alignItems: 'center', gap: 7, padding: '12px 10px', borderRadius: 'var(--corner-control, 4px)', background: C.bg, border: `1px solid ${C.border}`, color: C.text, fontSize: 14, fontWeight: 500, cursor: 'pointer', textAlign: 'left' };

  return (
    <div style={{ background: C.card, border: `0.5px solid ${C.border}`, borderRadius: 6, padding: 14, marginTop: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <span style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 500, fontSize: 14, color: C.text }}>
          <span style={{ width: 8, height: 8, borderRadius: '50%', background: C.teal }} /> Recap clips
        </span>
        <span style={{ fontSize: 14, color: C.muted }}>{items.length ? `${items.length} captured` : 'optional'}</span>
      </div>
      <div style={{ fontSize: 14, color: C.muted, margin: '6px 0 10px', lineHeight: 1.45 }}>
        Grab a few 5-sec clips while you work — live pests, spraying, the lanai sweep. They play in the customer’s recap. Skip it and the recap still generates.
      </div>

      <input ref={fileRef} type="file" accept="video/*,image/*" capture="environment" disabled={captureDisabled} onChange={onPick} style={{ display: 'none' }} />

      <RecapClips key={serviceId} items={items} onRemove={remove} />

      {err && (
        <div role="alert" style={{ color: C.red, margin: '0 0 10px', lineHeight: 1.4 }}>
          <div style={{ fontSize: 14 }}>{err}</div>
          {failedUpload && (
            <>
              <div style={{ fontSize: 14, color: C.muted, marginTop: 4, overflowWrap: 'anywhere' }}>
                {failedUpload.file.name} · {ROLE_LABELS.get(failedUpload.role)}
              </div>
              <div style={{ display: 'flex', gap: 8, marginTop: 9 }}>
                {failedUpload.retryable && <button type="button" onClick={() => upload(failedUpload)} style={{ flex: 1, minHeight: 44, padding: 10, borderRadius: 'var(--corner-control, 4px)', border: 'none', background: C.action, color: C.onAction, fontWeight: 500, fontSize: 14, cursor: 'pointer' }}>Retry</button>}
                <button type="button" disabled={failedUpload.discardPending} onClick={discardFailedUpload} style={{ flex: 1, minHeight: 44, padding: 10, borderRadius: 'var(--corner-control, 4px)', border: `1px solid ${C.border}`, background: 'none', color: C.text, fontWeight: 500, fontSize: 14, cursor: 'pointer' }}>{discardButtonLabel(failedUpload)}</button>
              </div>
            </>
          )}
        </div>
      )}
      <div style={{ display: 'flex', gap: 8 }}>
        <button type="button" disabled={captureDisabled} onClick={openPicker(fileRef)} style={{ flex: 1, minHeight: 44, padding: 12, borderRadius: 'var(--corner-control, 4px)', border: 'none', background: C.action, color: C.onAction, fontWeight: 500, fontSize: 14, ...captureState }}>
          {captureButtonLabel(uploading, failedUpload)}
        </button>
      </div>

      {/* zIndex 1000 like the other tech sheets: the bottom nav is fixed at 50 and later in the DOM, so at 50 it painted over the sheet's last rows. */}
      {visiblePendingFile && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(28,25,23,.45)', zIndex: 1000, display: 'flex', alignItems: 'flex-end' }} onClick={() => setPendingFile(null)}>
          <div onClick={(e) => e.stopPropagation()} style={{ width: '100%', background: C.card, borderRadius: '6px 6px 0 0', border: `1px solid ${C.border}`, boxSizing: 'border-box', padding: '16px 14px calc(22px + env(safe-area-inset-bottom, 0px))', maxHeight: '82%', overflowY: 'auto' }}>
            <div style={{ width: 40, height: 4, background: C.border, borderRadius: 3, margin: '0 auto 12px' }} />
            <div style={{ fontWeight: 500, fontSize: 16, color: C.text, textAlign: 'center' }}>What were you doing?</div>
            <div style={{ fontSize: 14, color: C.muted, textAlign: 'center', margin: '4px 0 12px' }}>One tap. We caption it for the customer.</div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
              {(showMore ? [...CHIPS_TOP, ...CHIPS_MORE] : CHIPS_TOP).map((c) => (
                <button type="button" key={c.role} onClick={() => tag(c.role)} style={chip}><span style={{ width: 9, height: 9, borderRadius: '50%', background: C.teal, flexShrink: 0 }} />{c.label}</button>
              ))}
            </div>
            {!showMore && <button type="button" onClick={() => setShowMore(true)} style={{ marginTop: 9, width: '100%', padding: 10, borderRadius: 'var(--corner-control, 4px)', background: 'none', border: `1px solid ${C.border}`, color: C.muted, fontSize: 14, cursor: 'pointer' }}>More</button>}
          </div>
        </div>
      )}
    </div>
  );
}
