import { useCallback, useEffect, useRef, useState } from 'react';
import { getAdminAuthToken } from '../../lib/adminAuth';
import { holdReloadWhileSending } from '../../lib/reloadHolds';
import useLockedConfirm from '../../hooks/useLockedConfirm';

const API = import.meta.env.VITE_API_URL || '';

// Inside the field workspace (.tech-field, tech-field.css) these resolve to the
// Waves Admin look; the fallbacks are the same light values, for a render
// outside it.
const DARK = {
  bg: 'var(--tfx-bg, #fafaf9)',
  card: 'var(--tfx-card, #ffffff)',
  border: 'var(--tfx-border, #d6d3d1)',
  teal: 'var(--tfx-accent, #1c1917)',
  green: 'var(--tfx-ok, #1c1917)',
  red: 'var(--tfx-red, #a32d2d)',
  text: 'var(--tfx-text, #1c1917)',
  muted: 'var(--tfx-muted, #57534e)',
  onAccent: 'var(--tfx-on-accent, #ffffff)',
  redTint: 'var(--tfx-red-tint, rgba(163, 45, 45, .1))',
  greenTint: 'var(--tfx-ok-tint, rgba(28, 25, 23, .06))',
};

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
    <div style={{ fontSize: 12, color: DARK.muted, marginBottom: 8 }}>
      Clips OK to post this week:{' '}
      <span style={{ color: DARK.text, fontWeight: 500 }}>
        {clipWeek.okClips} of {clipWeek.goalMin}-{clipWeek.goalMax}
      </span>
    </div>
  );
}

function YoutubeOkBox({ media, checked, disabled, onChange }) {
  if (!isVideoFile(media)) return null;
  return (
    <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, marginBottom: 10, cursor: 'pointer' }}>
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        disabled={disabled}
        style={{ marginTop: 2 }}
      />
      <span>
        <span style={{ display: 'block', fontSize: 12, color: DARK.text, fontWeight: 500 }}>
          OK to post on the Waves YouTube channel
        </span>
        <span style={{ display: 'block', fontSize: 11, color: DARK.muted, marginTop: 2 }}>
          Only if no faces, house numbers, car plates, gate codes or inside of the home show.
        </span>
      </span>
    </label>
  );
}

function OkToPostChip({ moment }) {
  if (!moment.youtubeOk) return null;
  return (
    <span style={{
      border: `1px solid ${DARK.green}`,
      borderRadius: 'var(--corner-control, 4px)',
      color: DARK.green,
      padding: '1px 6px',
      whiteSpace: 'nowrap',
    }}>
      OK to post
    </span>
  );
}

export default function VisualNotesPanel({ service, onBusyChange }) {
  const [selectedTag, setSelectedTag] = useState(null);
  const [locationArea, setLocationArea] = useState('');
  const [note, setNote] = useState('');
  const [media, setMedia] = useState(null);
  const [saving, setSaving] = useState(false);
  const cursor = saving ? 'wait' : 'pointer';
  useEffect(() => { onBusyChange?.(saving); }, [saving, onBusyChange]);
  const [deletingId, setDeletingId] = useState(null);
  const [moments, setMoments] = useState([]);
  const [loadingMoments, setLoadingMoments] = useState(false);
  const [momentsError, setMomentsError] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [youtubeOk, setYoutubeOk] = useState(false);
  const [clipWeek, setClipWeek] = useState(null);
  const photoInputRef = useRef(null);
  const videoInputRef = useRef(null);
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
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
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
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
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
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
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
    <div style={{
      marginTop: 14,
      paddingTop: 14,
      borderTop: `1px solid ${DARK.border}`,
    }}>
      <div style={{
        display: 'flex',
        alignItems: 'baseline',
        justifyContent: 'space-between',
        gap: 10,
        marginBottom: 8,
      }}>
        <div>
          <div style={{
            fontSize: 13,
            fontWeight: 500,
            color: DARK.text,
            fontFamily: "var(--tfx-font, 'Roboto', system-ui, sans-serif)",
          }}>
            Visual Notes
          </div>
        </div>
        {moments.length > 0 && (
          <div style={{
            flex: '0 0 auto',
            border: `1px solid ${DARK.border}`,
            borderRadius: 'var(--corner-control, 4px)',
            color: DARK.muted,
            fontSize: 11,
            fontWeight: 500,
            padding: '4px 8px',
          }}>
            {moments.length} saved
          </div>
        )}
      </div>

      <ClipWeekLine clipWeek={clipWeek} />

      {!selectedTag ? (
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 7 }}>
          {QUICK_TAGS.map((tag) => (
            <button
              key={tag.tagCode}
              type="button"
              onClick={() => {
                setSelectedTag(tag);
                setMessage('');
                setError('');
              }}
              style={{
                minHeight: 38,
                borderRadius: 'var(--corner-control, 4px)',
                border: `1px solid ${DARK.border}`,
                background: DARK.bg,
                color: DARK.text,
                fontSize: 12,
                fontWeight: 500,
                cursor: 'pointer',
                padding: '8px 10px',
              }}
            >
              {tag.label}
            </button>
          ))}
        </div>
      ) : (
        <div style={{
          background: DARK.bg,
          border: `1px solid ${DARK.border}`,
          borderRadius: 6,
          padding: 12,
        }}>
          <div style={{ fontSize: 12, color: DARK.muted, marginBottom: 8 }}>
            Selected: <span style={{ color: DARK.text, fontWeight: 500 }}>{selectedTag.label}</span>
          </div>
          <label style={{ display: 'block', fontSize: 11, color: DARK.muted, marginBottom: 4, textTransform: 'uppercase', letterSpacing: 1 }}>
            Location area
          </label>
          <select
            value={locationArea}
            onChange={(e) => setLocationArea(e.target.value)}
            disabled={saving}
            style={{
              width: '100%',
              boxSizing: 'border-box',
              padding: '9px 10px',
              borderRadius: 'var(--corner-control, 4px)',
              border: `1px solid ${DARK.border}`,
              background: DARK.card,
              color: DARK.text,
              fontSize: 13,
              marginBottom: 10,
            }}
          >
            <option value="">Select area...</option>
            {LOCATION_AREAS.map((area) => <option key={area} value={area}>{area}</option>)}
          </select>
          <label style={{ display: 'block', fontSize: 11, color: DARK.muted, marginBottom: 4, textTransform: 'uppercase', letterSpacing: 1 }}>
            Note
          </label>
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            disabled={saving}
            rows={3}
            placeholder="Optional note"
            style={{
              width: '100%',
              boxSizing: 'border-box',
              padding: '9px 10px',
              borderRadius: 'var(--corner-control, 4px)',
              border: `1px solid ${DARK.border}`,
              background: DARK.card,
              color: DARK.text,
              fontSize: 13,
              resize: 'vertical',
              marginBottom: 10,
            }}
          />
          <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
            <button
              type="button" aria-label="Add photo" disabled={saving}
              onClick={() => photoInputRef.current?.click()}
              style={{
                flex: 1,
                minHeight: 38,
                borderRadius: 'var(--corner-control, 4px)',
                border: `1px solid ${DARK.border}`,
                background: DARK.card,
                color: DARK.text,
                fontSize: 12,
                fontWeight: 500,
                cursor,
              }}
            >
              Photo
            </button>
            <button
              type="button" aria-label="Add short clip" disabled={saving}
              onClick={() => videoInputRef.current?.click()}
              style={{
                flex: 1,
                minHeight: 38,
                borderRadius: 'var(--corner-control, 4px)',
                border: `1px solid ${DARK.border}`,
                background: DARK.card,
                color: DARK.text,
                fontSize: 12,
                fontWeight: 500,
                cursor,
              }}
            >
              Clip
            </button>
          </div>
          <input
            ref={photoInputRef}
            type="file"
            accept="image/*"
            capture="environment"
            style={{ display: 'none' }}
            onChange={(e) => pickMedia(e.target.files?.[0])}
          />
          <input
            ref={videoInputRef}
            type="file"
            accept="video/*"
            capture="environment"
            style={{ display: 'none' }}
            onChange={(e) => pickMedia(e.target.files?.[0])}
          />
          {media && (
            <div style={{ fontSize: 11, color: DARK.muted, marginBottom: 10, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {media.name}
            </div>
          )}
          <YoutubeOkBox media={media} checked={youtubeOk} disabled={saving} onChange={setYoutubeOk} />
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              onClick={saveMoment}
              disabled={saving}
              style={{
                flex: 1,
                minHeight: 40,
                border: 'none',
                borderRadius: 'var(--corner-control, 4px)',
                background: saving ? DARK.muted : DARK.teal,
                color: DARK.onAccent,
                fontSize: 13,
                fontWeight: 500,
                cursor,
              }}
            >
              {saving ? 'Saving...' : 'Save'}
            </button>
            <button
              type="button"
              onClick={resetForm}
              disabled={saving}
              style={{
                minHeight: 40,
                border: `1px solid ${DARK.border}`,
                borderRadius: 'var(--corner-control, 4px)',
                background: 'transparent',
                color: DARK.muted,
                fontSize: 13,
                fontWeight: 500,
                padding: '0 14px',
                cursor,
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {(message || error) && (
        <div style={{
          marginTop: 10,
          fontSize: 12,
          padding: '7px 10px',
          borderRadius: 'var(--corner-control, 4px)',
          background: error ? DARK.redTint : DARK.greenTint,
          border: `1px solid ${error ? DARK.red : DARK.green}`,
          color: error ? DARK.red : DARK.green,
        }}>
          {error || message}
        </div>
      )}

      {(loadingMoments || momentsError || moments.length > 0) && (
        <div style={{
          marginTop: 12,
          border: `1px solid ${DARK.border}`,
          borderRadius: 6,
          overflow: 'hidden',
          background: DARK.bg,
        }}>
          <div style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            padding: '9px 10px',
            borderBottom: `1px solid ${DARK.border}`,
          }}>
            <div style={{
              color: DARK.text,
              fontSize: 12,
              fontWeight: 500,
              fontFamily: "var(--tfx-font, 'Roboto', system-ui, sans-serif)",
            }}>
              Saved moments
            </div>
            {loadingMoments && (
              <div style={{ color: DARK.muted, fontSize: 11 }}>Loading...</div>
            )}
          </div>
          {momentsError ? (
            <div style={{ padding: 10, color: DARK.red, fontSize: 12 }}>
              {momentsError}
            </div>
          ) : (
            <div style={{ display: 'grid' }}>
              {moments.map((moment) => {
                const details = [
                  moment.locationArea,
                  formatMomentTime(moment.capturedAt),
                  mediaLabel(moment.mediaType),
                ].filter(Boolean).join(' · ');
                return (
                  <div
                    key={moment.id}
                    style={{
                      display: 'grid',
                      gridTemplateColumns: canRemoveMoment(moment) ? '1fr auto auto' : '1fr auto',
                      alignItems: 'center',
                      gap: 8,
                      padding: '9px 10px',
                      borderTop: `1px solid ${DARK.border}`,
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div style={{
                        color: DARK.text,
                        fontSize: 12,
                        fontWeight: 500,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}>
                        {moment.tagLabel || 'Visual note'}
                      </div>
                      {details && (
                        <div style={{
                          color: DARK.muted,
                          fontSize: 11,
                          marginTop: 2,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}>
                          {details}
                        </div>
                      )}
                    </div>
                    <div style={{
                      color: DARK.muted,
                      fontSize: 11,
                      fontWeight: 500,
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                    }}>
                      <OkToPostChip moment={moment} />
                      {statusLabel(moment.visibilityStatus)}
                    </div>
                    {canRemoveMoment(moment) && (
                      <button
                        type="button"
                        onClick={() => deleteMoment(moment)}
                        disabled={deletingId === moment.id}
                        style={{
                          border: `1px solid ${DARK.border}`,
                          borderRadius: 'var(--corner-control, 4px)',
                          background: 'transparent',
                          color: DARK.muted,
                          fontSize: 11,
                          fontWeight: 500,
                          minHeight: 28,
                          padding: '0 9px',
                          cursor: deletingId === moment.id ? 'wait' : 'pointer',
                        }}
                      >
                        {deletingId === moment.id ? 'Removing' : 'Remove'}
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
      {confirmDialog}
    </div>
  );
}
