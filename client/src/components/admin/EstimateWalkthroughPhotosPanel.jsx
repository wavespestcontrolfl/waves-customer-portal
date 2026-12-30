import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Field, Input, Select, Textarea, buttonStyles, useConfirmDialog } from '../ui';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

const SERVICE_OPTIONS = [
  { value: 'pest_control', label: 'Pest Control' },
  { value: 'lawn_care', label: 'Lawn Care' },
  { value: 'tree_shrub', label: 'Tree & Shrub' },
  { value: 'rodent_bait', label: 'Rodent Bait Stations' },
  { value: 'rodent_exclusion', label: 'Rodent Exclusion' },
  { value: 'mosquito', label: 'Mosquito Control' },
  { value: 'termite', label: 'Termite Protection' },
  { value: 'general', label: 'General Property' },
];

function adminHeaders(json = true) {
  const token = typeof localStorage !== 'undefined' ? localStorage.getItem('waves_admin_token') : null;
  return {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(json ? { 'Content-Type': 'application/json' } : {}),
  };
}

async function apiJson(url, options, fallbackErr) {
  const res = await fetch(url, options);
  let body = {};
  try { body = await res.json(); } catch { body = {}; }
  if (!res.ok) {
    const err = new Error(body.error || fallbackErr);
    err.status = res.status;
    throw err;
  }
  return body;
}

function PhotoThumbControls({ photo, title, index, total, busy, onMove, onToggleVisible }) {
  return (
    <div className="w-full sm:w-32 shrink-0">
      {photo.url ? (
        <img src={photo.url} alt={title || 'Walkthrough photo'} className="w-full h-24 object-cover rounded-xs border-hairline border-zinc-200 bg-zinc-100" />
      ) : (
        <div className="w-full h-24 rounded-xs border-hairline border-zinc-200 bg-zinc-100 flex items-center justify-center text-14 text-zinc-500">Photo</div>
      )}
      <div className="flex items-center gap-1 mt-2">
        <Button type="button" size="sm" variant="row" disabled={busy || index === 0} onClick={() => onMove(index, -1)} aria-label="Move photo up">↑</Button>
        <Button type="button" size="sm" variant="row" disabled={busy || index === total - 1} onClick={() => onMove(index, 1)} aria-label="Move photo down">↓</Button>
        <Button type="button" size="sm" variant="row" disabled={busy} onClick={() => onToggleVisible(photo)}>
          {photo.visibleToCustomer ? 'Hide' : 'Show'}
        </Button>
      </div>
    </div>
  );
}

function PhotoStatusBar({ unreviewedAi, visibleToCustomer, busy, onDelete }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-center gap-2">
        {unreviewedAi ? (
          <span className="inline-flex items-center rounded-xs border-hairline border-zinc-400 bg-zinc-100 px-2 py-0.5 text-14 font-medium text-zinc-900">
            AI draft — check before sending
          </span>
        ) : null}
        {!visibleToCustomer ? (
          <span className="inline-flex items-center rounded-xs border-hairline border-zinc-300 bg-zinc-50 px-2 py-0.5 text-14 text-zinc-600">
            Hidden from customer
          </span>
        ) : null}
      </div>
      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onDelete}>Delete</Button>
    </div>
  );
}

function PhotoFields({ photoId, draft, setField }) {
  return (
    <>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <Field label="Service section" id={`wt-svc-${photoId}`}>
          <Select id={`wt-svc-${photoId}`} value={draft.serviceKey} onChange={(e) => setField('serviceKey', e.target.value)}>
            {SERVICE_OPTIONS.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
          </Select>
        </Field>
        <Field label="Short title" id={`wt-title-${photoId}`}>
          <Input id={`wt-title-${photoId}`} value={draft.title} maxLength={120} placeholder="e.g. Thin turf along side fence" onChange={(e) => setField('title', e.target.value)} />
        </Field>
      </div>
      <Field label="What we saw (max 400 chars)" id={`wt-finding-${photoId}`}>
        <Textarea id={`wt-finding-${photoId}`} rows={2} maxLength={400} value={draft.finding} onChange={(e) => setField('finding', e.target.value)} placeholder="Plain-English observation from the walk" />
      </Field>
      <Field label="How our protocol handles it (max 400 chars)" id={`wt-protocol-${photoId}`}>
        <Textarea id={`wt-protocol-${photoId}`} rows={2} maxLength={400} value={draft.protocolNote} onChange={(e) => setField('protocolNote', e.target.value)} placeholder="How the selected Waves protocol addresses this" />
      </Field>
    </>
  );
}

const initialDraft = (p) => ({
  serviceKey: p.serviceKey || 'general',
  title: p.title || '',
  finding: p.finding || '',
  protocolNote: p.protocolNote || '',
});

const draftDirty = (draft, p) => (
  draft.serviceKey !== (p.serviceKey || 'general')
  || draft.title !== (p.title || '')
  || draft.finding !== (p.finding || '')
  || draft.protocolNote !== (p.protocolNote || '')
);

function PhotoEditorRow({ photo, index, total, busy, onSave, onToggleVisible, onMarkReviewed, onMove, onDelete }) {
  const [draft, setDraft] = useState(() => initialDraft(photo));
  const [rowError, setRowError] = useState('');
  const [saving, setSaving] = useState(false);

  const { serviceKey, title, finding, protocolNote } = photo;
  useEffect(() => {
    setDraft({ serviceKey: serviceKey || 'general', title: title || '', finding: finding || '', protocolNote: protocolNote || '' });
  }, [serviceKey, title, finding, protocolNote]);
  const setField = (key, val) => setDraft((prev) => ({ ...prev, [key]: val }));
  const unreviewedAi = photo.aiGenerated && !photo.reviewedAt;

  const handleSave = async () => {
    setRowError('');
    setSaving(true);
    try {
      const saved = await onSave(photo.id, draft);
      if (saved) setDraft(initialDraft(saved));
    } catch (err) { setRowError(err.message || 'Could not save caption.'); }
    finally { setSaving(false); }
  };

  return (
    <div data-testid={`walkthrough-photo-row-${photo.id}`} className="rounded-xs border-hairline border-zinc-200 bg-white p-3 space-y-3">
      <div className="flex flex-col sm:flex-row gap-3">
        <PhotoThumbControls photo={photo} title={draft.title} index={index} total={total} busy={busy} onMove={onMove} onToggleVisible={onToggleVisible} />
        <div className="flex-1 min-w-0 space-y-2">
          <PhotoStatusBar unreviewedAi={unreviewedAi} visibleToCustomer={photo.visibleToCustomer} busy={busy} onDelete={() => onDelete(photo.id)} />
          <PhotoFields photoId={photo.id} draft={draft} setField={setField} />
          {rowError ? <div role="alert" className="text-14 text-alert-fg">{rowError}</div> : null}
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" disabled={busy || saving || !draftDirty(draft, photo)} onClick={handleSave}>
              {saving ? 'Saving…' : 'Save'}
            </Button>
            {unreviewedAi ? (
              <Button type="button" size="sm" variant="row" disabled={busy || saving} onClick={() => onMarkReviewed(photo.id)}>
                Done
              </Button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

function WalkthroughPanelHeader({ count, maxPhotos, publishedCount, canPublish, aiEnabled, previewHref, busy, onDraftCaptions, onPublish }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div>
        <div className="text-14 font-medium text-zinc-900">Site Walkthrough Photos</div>
        <div className="text-14 text-zinc-600">{count} / {maxPhotos} uploaded · {publishedCount} live on customer link</div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {aiEnabled && count > 0 ? (
          <Button type="button" size="sm" disabled={busy} onClick={onDraftCaptions}>
            Draft captions
          </Button>
        ) : null}
        {canPublish ? (
          <Button type="button" size="sm" disabled={busy} onClick={onPublish}>
            Publish photos, no text sent
          </Button>
        ) : null}
        {previewHref ? (
          <a href={previewHref} target="_blank" rel="noopener noreferrer" className={buttonStyles({ density: 'comfortable', className: 'no-underline' })}>
            Preview Estimate Glass
          </a>
        ) : null}
      </div>
    </div>
  );
}

function useWalkthroughActions(estimateId, photos, { isCurrent, setState, setBusy, setError, setNotice, load }) {
  const baseUrl = estimateId ? `${API_BASE}/admin/estimates/${encodeURIComponent(estimateId)}/walkthrough-photos` : '';
  const runBusy = async (fn, successMsg = '') => {
    setBusy(true); setError(''); setNotice('');
    try {
      const res = await fn();
      if (isCurrent() && successMsg) setNotice(typeof successMsg === 'function' ? successMsg(res) : successMsg);
    } catch (err) { if (isCurrent()) setError(err.message || 'Action failed.'); }
    finally { if (isCurrent()) setBusy(false); }
  };

  const patchPhoto = async (photoId, payload) => {
    const body = await apiJson(`${baseUrl}/${encodeURIComponent(photoId)}`, { method: 'PATCH', headers: adminHeaders(true), body: JSON.stringify(payload) }, 'Could not update photo.');
    if (isCurrent()) await load();
    return body?.photo || null;
  };

  const uploadFile = (file, serviceKey) => runBusy(async () => {
    const form = new FormData();
    form.append('photo', file); form.append('serviceKey', serviceKey);
    await apiJson(baseUrl, { method: 'POST', headers: adminHeaders(false), body: form }, 'Photo upload failed.');
    if (isCurrent()) await load();
  }, 'Photo uploaded. Add captions and save.');

  const movePhoto = (index, delta) => {
    const next = index + delta;
    if (next < 0 || next >= photos.length) return;
    const ids = photos.map((p) => p.id);
    [ids[index], ids[next]] = [ids[next], ids[index]];
    runBusy(async () => {
      const body = await apiJson(`${baseUrl}/order`, { method: 'PUT', headers: adminHeaders(true), body: JSON.stringify({ photoIds: ids }) }, 'Could not reorder photos.');
      if (isCurrent()) setState({ status: 'ready', estimateId, data: body });
    });
  };

  const deletePhoto = (photoId) => runBusy(async () => {
    await apiJson(`${baseUrl}/${encodeURIComponent(photoId)}`, { method: 'DELETE', headers: adminHeaders(false) }, 'Could not delete photo.');
    if (isCurrent()) await load();
  });

  const publishPhotos = () => runBusy(async () => {
    const body = await apiJson(`${baseUrl}/publish`, { method: 'POST', headers: adminHeaders(true), body: JSON.stringify({}) }, 'Could not publish photos.');
    if (isCurrent()) await load();
    return body;
  }, (b) => `Published ${b.publishedCount || 0} photo${b.publishedCount === 1 ? '' : 's'} to the estimate link (no text or email sent).`);

  const draftCaptions = () => runBusy(async () => {
    const body = await apiJson(`${baseUrl}/analyze`, { method: 'POST', headers: adminHeaders(true), body: JSON.stringify({}) }, 'Could not draft captions.');
    if (isCurrent()) await load();
    return body;
  }, (b) => `Drafted captions for ${b.updatedCount || 0} photo${b.updatedCount === 1 ? '' : 's'}. Review each caption before sending.`);

  return {
    patchPhoto, uploadFile, movePhoto, deletePhoto, publishPhotos, draftCaptions,
    toggleVisible: (p) => runBusy(() => patchPhoto(p.id, { visibleToCustomer: !p.visibleToCustomer })),
    markReviewed: (id) => runBusy(() => patchPhoto(id, { markReviewed: true })),
  };
}

function UploadControls({ uploadServiceKey, setUploadServiceKey, busy, remaining, onFile }) {
  const fileRef = useRef(null);
  const label = busy ? 'Working…' : (remaining === 0 ? 'Limit reached (6/6)' : 'Upload photo');
  return (
    <div className="flex flex-wrap items-end gap-2">
      <div className="w-48">
        <Field label="Default service for upload" id="wt-upload-service">
          <Select id="wt-upload-service" value={uploadServiceKey} onChange={(e) => setUploadServiceKey(e.target.value)}>
            {SERVICE_OPTIONS.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
          </Select>
        </Field>
      </div>
      <div>
        <input
          ref={fileRef}
          type="file"
          accept="image/jpeg,image/png,image/webp,image/heic,image/heif"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (fileRef.current) fileRef.current.value = '';
            if (file) onFile(file);
          }}
        />
        <Button type="button" size="sm" disabled={busy || remaining === 0} onClick={() => fileRef.current?.click()}>
          {label}
        </Button>
      </div>
    </div>
  );
}

const resolvePanelEstimateId = ({ estimateId, savedId, editMode }) => estimateId || savedId || (editMode ? editMode.id : null) || null;
const buildPreviewHref = (url) => (url ? `${url}${url.includes('?') ? '&' : '?'}adminPreview=1` : null);

export default function EstimateWalkthroughPhotosPanel(props) {
  const estimateId = resolvePanelEstimateId(props);
  const { savedViewUrl = null } = props;
  const [state, setState] = useState({ status: 'idle', estimateId: null, data: null });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [uploadServiceKey, setUploadServiceKey] = useState('general');
  const activeEstimateRef = useRef(estimateId);
  const loadSeqRef = useRef(0);
  const abortRef = useRef(null);

  const load = useCallback(async () => {
    if (!estimateId) { setState({ status: 'unsaved', estimateId: null, data: null }); return; }
    const seq = ++loadSeqRef.current;
    abortRef.current?.abort();
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    abortRef.current = ctrl;
    try {
      const body = await apiJson(`${API_BASE}/admin/estimates/${encodeURIComponent(estimateId)}/walkthrough-photos`, { headers: adminHeaders(false), ...(ctrl ? { signal: ctrl.signal } : {}) }, 'Could not load walkthrough photos.');
      if (activeEstimateRef.current !== estimateId || seq !== loadSeqRef.current) return;
      setState({ status: 'ready', estimateId, data: body });
    } catch (err) {
      if (err?.name === 'AbortError' || activeEstimateRef.current !== estimateId || seq !== loadSeqRef.current) return;
      if (err.status === 404) { setState({ status: 'disabled', estimateId, data: null }); return; }
      setError(err.message || 'Could not load walkthrough photos.');
      setState((prev) => (prev.estimateId === estimateId && prev.data ? prev : { status: 'error', estimateId, data: null }));
    }
  }, [estimateId]);

  useEffect(() => {
    activeEstimateRef.current = estimateId;
    setState({ status: estimateId ? 'loading' : 'unsaved', estimateId, data: null });
    setBusy(false); setError(''); setNotice('');
    load();
    return () => { abortRef.current?.abort(); };
  }, [estimateId, load]);

  const isCurrent = () => activeEstimateRef.current === estimateId;
  const scopedData = state.estimateId === estimateId ? state.data : null;
  const data = scopedData || { photos: [], maxPhotos: 6, publishedCount: 0, canPublish: false };
  const photos = Array.isArray(data.photos) ? data.photos : [];
  const actions = useWalkthroughActions(estimateId, photos, { isCurrent, setState, setBusy, setError, setNotice, load });
  const [confirm, confirmDialog] = useConfirmDialog();
  const askDelete = async (photoId) => {
    // Deleting a published photo also takes it off the customer's estimate link. The server counts what is live but
    // not which photos, so the question says "if" for any photo the customer could be seeing.
    const mayBeLive = Number(data.publishedCount || 0) > 0 && photos.some((p) => p.id === photoId && p.visibleToCustomer);
    const question = mayBeLive ? 'It cannot be brought back. If it is on the customer\'s estimate, it comes off there too.' : 'It cannot be brought back.';
    if (await confirm(question, { title: 'Delete this photo?', confirmLabel: 'Delete' })) actions.deletePhoto(photoId);
  };

  if (!estimateId) {
    return <div data-testid="walkthrough-photos-unsaved" className="mt-4 rounded-xs border-hairline border-zinc-200 bg-zinc-50 px-3 py-2.5 text-14 text-zinc-600">Save the estimate to attach site walkthrough photos.</div>;
  }
  if (state.status === 'error' && state.estimateId === estimateId) {
    return <div data-testid="walkthrough-photos-error" role="alert" className="mt-4 flex items-center justify-between gap-2 rounded-xs border-hairline border-zinc-200 bg-zinc-50 px-3 py-2.5 text-14 text-alert-fg"><span>{error || 'Could not load walkthrough photos.'}</span><Button type="button" size="sm" onClick={load}>Retry</Button></div>;
  }
  if (state.status !== 'ready' || state.estimateId !== estimateId) return null;

  const maxPhotos = Number(data.maxPhotos || 6);
  const remaining = Math.max(0, maxPhotos - photos.length);
  const previewHref = buildPreviewHref(savedViewUrl);

  return (
    <div data-testid="walkthrough-photos-panel" className="mt-4 rounded-xs border-hairline border-zinc-200 bg-zinc-50/70 p-3 space-y-3">
      {confirmDialog}
      <WalkthroughPanelHeader count={photos.length} maxPhotos={maxPhotos} publishedCount={Number(data.publishedCount || 0)} canPublish={Boolean(data.canPublish)} aiEnabled={Boolean(data.aiEnabled)} previewHref={previewHref} busy={busy} onDraftCaptions={actions.draftCaptions} onPublish={actions.publishPhotos} />
      <UploadControls uploadServiceKey={uploadServiceKey} setUploadServiceKey={setUploadServiceKey} busy={busy} remaining={remaining} onFile={(f) => actions.uploadFile(f, uploadServiceKey)} />
      {error ? <div role="alert" className="text-14 text-alert-fg">{error}</div> : null}
      {notice ? <div className="text-14 text-zinc-700">{notice}</div> : null}
      <div className="space-y-2.5">
        {photos.map((photo, index) => (
          <PhotoEditorRow key={photo.id} photo={photo} index={index} total={photos.length} busy={busy} onSave={actions.patchPhoto} onToggleVisible={actions.toggleVisible} onMarkReviewed={actions.markReviewed} onMove={actions.movePhoto} onDelete={askDelete} />
        ))}
      </div>
    </div>
  );
}
