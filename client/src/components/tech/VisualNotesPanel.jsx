// admin-ui-standard: v1
import { useCallback, useEffect, useRef, useState } from 'react';
import { getAdminAuthToken } from '../../lib/adminAuth';
import { holdReloadWhileSending } from '../../lib/reloadHolds';
import useLockedConfirm from '../../hooks/useLockedConfirm';
import { ActionFeedback, Button, Checkbox, Field, Select, Textarea } from '../ui';
import { requestReason } from '../../lib/requestReason';

const API = import.meta.env.VITE_API_URL || '';

const QUICK_TAGS = [
  { tagCode: 'bugs_seen', label: 'Bugs Seen' },
  { tagCode: 'weeds', label: 'Weeds' },
  { tagCode: 'moisture_issue', label: 'Moisture Issue' },
  { tagCode: 'treatment_applied', label: 'Treatment Applied' },
  { tagCode: 'access_issue', label: 'Access Issue' },
  { tagCode: 'recommendation', label: 'Recommendation' },
  { tagCode: 'before', label: 'Before' },
  { tagCode: 'after', label: 'After' },
  { tagCode: 'no_major_activity', label: 'No Major Activity' },
];

const LOCATION_AREAS = [
  'Front Yard',
  'Backyard',
  'Left Side',
  'Right Side',
  'Garage Side',
  'Driveway Edge',
  'Lanai',
  'Perimeter',
  'Interior',
  'Other',
];

function getCurrentGps() {
  if (typeof navigator === 'undefined' || !navigator.geolocation) return Promise.resolve({});
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value || {});
    };
    const timer = window.setTimeout(() => done({}), 1400);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        window.clearTimeout(timer);
        done({
          gpsLatitude: pos.coords.latitude,
          gpsLongitude: pos.coords.longitude,
        });
      },
      () => {
        window.clearTimeout(timer);
        done({});
      },
      { enableHighAccuracy: false, maximumAge: 60000, timeout: 1200 },
    );
  });
}

function formatMomentTime(value) {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'America/New_York',
  });
}

function statusLabel(value) {
  const labels = {
    internal_only: 'Internal',
    draft_customer: 'Draft',
    approved_customer: 'Approved',
    rejected: 'Rejected',
  };
  return labels[value] || 'Saved';
}

function mediaLabel(value) {
  if (value === 'photo') return 'Photo';
  if (value === 'video') return 'Clip';
  return '';
}

function isVideoFile(file) {
  return String(file?.type || '').startsWith('video/');
}

function canRemoveMoment(moment) {
  return ['internal_only', 'draft_customer'].includes(moment?.visibilityStatus);
}

function ClipWeekLine({ clipWeek }) {
  if (!clipWeek) return null;
  return (
    <div className="mb-3 text-14 text-ink-secondary">
      Clips OK to post this week:{' '}
      <span className="font-medium text-ink-primary">{clipWeek.okClips} of {clipWeek.goalMin}-{clipWeek.goalMax}</span>
    </div>
  );
}

function TagGrid({ onPick }) {
  return (
    <div className="grid grid-cols-2 gap-2">
      {QUICK_TAGS.map((tag) => (
        <Button key={tag.tagCode} variant="row" className="!min-h-12" onClick={() => onPick(tag)}>{tag.label}</Button>
      ))}
    </div>
  );
}

// The condition under the box is a privacy rule for a public post: it stays in full.
function YoutubeOkBox({ media, checked, disabled, onChange }) {
  if (!isVideoFile(media)) return null;
  return (
    <label className="flex cursor-pointer items-start gap-3 py-1">
      <Checkbox className="mt-0.5" checked={checked} onChange={(e) => onChange(e.target.checked)} disabled={disabled} />
      <span className="text-14">
        <span className="block font-medium text-ink-primary">OK to post on the Waves YouTube channel</span>
        <span className="block text-ink-secondary">Only if no faces, house numbers, car plates, gate codes or inside of the home show.</span>
      </span>
    </label>
  );
}

function MediaPicker({ media, saving, onPick }) {
  const photoInputRef = useRef(null);
  const videoInputRef = useRef(null);
  const pick = (e) => onPick(e.target.files?.[0]);
  return (
    <>
      <div className="grid grid-cols-2 gap-2">
        <Button variant="row" className="!min-h-12" aria-label="Add photo" disabled={saving} onClick={() => photoInputRef.current?.click()}>Photo</Button>
        <Button variant="row" className="!min-h-12" aria-label="Add short clip" disabled={saving} onClick={() => videoInputRef.current?.click()}>Clip</Button>
      </div>
      <input ref={photoInputRef} type="file" accept="image/*" capture="environment" className="hidden" onChange={pick} />
      <input ref={videoInputRef} type="file" accept="video/*" capture="environment" className="hidden" onChange={pick} />
      {media && <div className="truncate text-14 text-ink-secondary">{media.name}</div>}
    </>
  );
}

function momentDetails(moment) {
  return [moment.locationArea, formatMomentTime(moment.capturedAt), mediaLabel(moment.mediaType), statusLabel(moment.visibilityStatus)].filter(Boolean).join(' · ');
}

function MomentRow({ moment, deleting, onDelete }) {
  return (
    <div className="flex items-center justify-between gap-3 border-0 border-t-hairline border-solid border-zinc-200 py-2">
      <div className="min-w-0 text-14">
        <div className="font-medium text-ink-primary [overflow-wrap:anywhere]">{moment.tagLabel || 'Visual note'}</div>
        <div className="text-ink-secondary">{momentDetails(moment)}</div>
        {moment.youtubeOk && <div className="text-ink-secondary">OK to post</div>}
      </div>
      {canRemoveMoment(moment) && (
        <Button variant="ghost" className="!min-h-12 shrink-0" disabled={deleting} onClick={() => onDelete(moment)}>{deleting ? 'Removing' : 'Remove'}</Button>
      )}
    </div>
  );
}

function SavedMoments({ moments, loading, error, deletingId, onDelete, onRetry }) {
  if (error) return <ActionFeedback error onRetry={onRetry} className="mt-4">{error}</ActionFeedback>;
  if (!moments.length) return loading ? <div role="status" className="mt-4 text-14 text-ink-secondary">Loading...</div> : null;
  return (
    <section aria-label="Saved" className="mt-5">
      <h4 className="m-0 mb-2 text-16 font-semibold text-ink-primary">Saved</h4>
      {moments.map((moment) => <MomentRow key={moment.id} moment={moment} deleting={deletingId === moment.id} onDelete={onDelete} />)}
    </section>
  );
}

export default function VisualNotesPanel({ service, onBusyChange }) {
  const [selectedTag, setSelectedTag] = useState(null);
  const [locationArea, setLocationArea] = useState('');
  const [note, setNote] = useState('');
  const [media, setMedia] = useState(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => { onBusyChange?.(saving); }, [saving, onBusyChange]);
  const [deletingId, setDeletingId] = useState(null);
  const [moments, setMoments] = useState([]);
  const [loadingMoments, setLoadingMoments] = useState(false);
  const [momentsError, setMomentsError] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [youtubeOk, setYoutubeOk] = useState(false);
  const [clipWeek, setClipWeek] = useState(null);
  const [confirmAndRun, confirmDialog] = useLockedConfirm();

  const loadMoments = useCallback(async () => {
    if (!service?.id) {
      setMoments([]);
      return;
    }
    setLoadingMoments(true);
    setMomentsError('');
    try {
      const res = await fetch(`${API}/api/jobs/${service.id}/visual-moments`, {
        headers: { Authorization: `Bearer ${getAdminAuthToken()}` },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(requestReason(data.error, res.status));
      setMoments(Array.isArray(data.moments) ? data.moments : []);
    } catch (err) {
      setMomentsError(err.message || 'Could not load saved visual notes');
    } finally {
      setLoadingMoments(false);
    }
  }, [service?.id]);

  useEffect(() => {
    loadMoments();
  }, [loadMoments]);

  // Weekly clip goal line. Fails quietly: any error hides the line. Only the
  // newest request may set the line, so a slow older answer never wins.
  const clipWeekRequestRef = useRef(0);
  const loadClipWeek = useCallback(async () => {
    clipWeekRequestRef.current += 1;
    const requestId = clipWeekRequestRef.current;
    let next = null;
    try {
      const res = await fetch(`${API}/api/tech/visual-moments/clip-week`, {
        headers: { Authorization: `Bearer ${getAdminAuthToken()}` },
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.enabled !== false && Number.isFinite(data.okClips)) next = data;
    } catch {
      next = null;
    }
    if (requestId === clipWeekRequestRef.current) setClipWeek(next);
  }, []);

  useEffect(() => {
    loadClipWeek();
  }, [loadClipWeek]);

  const resetForm = () => {
    setSelectedTag(null);
    setLocationArea('');
    setNote('');
    setMedia(null);
    setYoutubeOk(false);
  };

  const pickMedia = (file) => {
    setMedia(file || null);
    setYoutubeOk(false);
  };

  const deleteMoment = (moment) => {
    if (!moment?.id || deletingId) return;
    void confirmAndRun('Remove this visual note?', { title: 'Remove visual note?', confirmLabel: 'Remove' }, async () => {
      setDeletingId(moment.id); setMessage(''); setError('');
      try {
        const res = await fetch(`${API}/api/visual-moments/${moment.id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${getAdminAuthToken()}` } });
        if (!res.ok) throw new Error(requestReason((await res.json().catch(() => ({}))).error, res.status, 'DELETE'));
        setMoments((prev) => prev.filter((item) => item.id !== moment.id));
        setMessage('Visual note removed.'); loadClipWeek();
      } catch (err) { setError(err.message || 'Could not remove visual note'); } finally { setDeletingId(null); }
    });
  };

  const sendMoment = async () => {
    if (!selectedTag || !service?.id || saving) return;
    setSaving(true);
    setMessage('');
    setError('');
    try {
      const gps = await getCurrentGps();
      const fd = new FormData();
      fd.append('tagCode', selectedTag.tagCode);
      if (locationArea) fd.append('locationArea', locationArea);
      if (note.trim()) fd.append('note', note.trim());
      if (gps.gpsLatitude != null) fd.append('gpsLatitude', String(gps.gpsLatitude));
      if (gps.gpsLongitude != null) fd.append('gpsLongitude', String(gps.gpsLongitude));
      if (media) fd.append('media', media);
      if (isVideoFile(media)) fd.append('youtubeOk', youtubeOk ? 'true' : 'false');
      const res = await fetch(`${API}/api/jobs/${service.id}/visual-moments`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${getAdminAuthToken()}` },
        body: fd,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(requestReason(data.error, res.status, 'POST'));
      setMessage(data.message || 'Visual note saved.');
      resetForm();
      // The weekly count refreshes on its own; a slow count never holds the save.
      loadClipWeek();
      await loadMoments();
      window.setTimeout(() => setMessage((current) => current === 'Visual note saved.' ? '' : current), 3500);
    } catch (err) {
      setError(err.message || 'Could not save visual note');
    } finally {
      setSaving(false);
    }
  };

  // A visual note waits up to 1.4 s for the location before its upload
  // starts, so no save is open yet: it holds an out-of-date tab's reload
  // until it settles (lib/reloadHolds.js).
  const saveMoment = () => holdReloadWhileSending('visual-note', sendMoment);

  return (
    <div>
      <h3 className="m-0 mb-2 text-16 font-semibold text-ink-primary">{selectedTag ? selectedTag.label : 'Visual notes'}</h3>
      {!selectedTag ? (
        <>
          <ClipWeekLine clipWeek={clipWeek} />
          <TagGrid onPick={(tag) => { setSelectedTag(tag); setMessage(''); setError(''); }} />
        </>
      ) : (
        <div className="grid gap-3">
          <Field label="Location">
            <Select value={locationArea} onChange={(e) => setLocationArea(e.target.value)} disabled={saving}>
              <option value="">Select</option>
              {LOCATION_AREAS.map((area) => <option key={area} value={area}>{area}</option>)}
            </Select>
          </Field>
          <Field label="Note">
            <Textarea value={note} onChange={(e) => setNote(e.target.value)} disabled={saving} rows={3} />
          </Field>
          <MediaPicker media={media} saving={saving} onPick={pickMedia} />
          <YoutubeOkBox media={media} checked={youtubeOk} disabled={saving} onChange={setYoutubeOk} />
          <div className="grid gap-1">
            <Button className="!min-h-12 w-full" onClick={saveMoment} disabled={saving}>{saving ? 'Saving...' : 'Save'}</Button>
            <Button variant="ghost" className="!min-h-12 w-full" onClick={resetForm} disabled={saving}>Cancel</Button>
          </div>
        </div>
      )}
      {(message || error) && <ActionFeedback error={Boolean(error)} className="mt-3">{error || message}</ActionFeedback>}
      <SavedMoments moments={moments} loading={loadingMoments} error={momentsError} deletingId={deletingId} onDelete={deleteMoment} onRetry={loadMoments} />
      {confirmDialog}
    </div>
  );
}
