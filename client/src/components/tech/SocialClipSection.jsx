// client/src/components/tech/SocialClipSection.jsx
// admin-ui-standard: v1
//
// The clip a technician talks through on the job, picked from the phone for a social video (GATE_SOCIAL_VIDEOS; off,
// the visit's clip answers 404 and nothing shows). Optional: it never holds up finishing the visit, and an upload
// keeps going after the sheet closes.
import React, { useEffect, useRef, useState } from 'react';
import { ActionFeedback, Button } from '../ui';
import { holdForRecapUpload } from '../../lib/recapUploads';

const MAX_BYTES = 100 * 1024 * 1024;
const UPLOAD_FAILED = 'The clip did not upload.';

// Uploads still running, by visit: the section leaves the page when the technician moves to another step.
const uploading = new Map();

function useVisitClip({ serviceId, request }) {
  const path = `/admin/social-videos/visits/${serviceId}/clip`;
  // `clip` is undefined until the visit's clip is read: until then nothing shows.
  const [state, setState] = useState({ clip: undefined, busy: uploading.has(path), error: '', retry: null });
  const set = (change) => setState((prev) => ({ ...prev, busy: false, error: '', retry: null, ...change }));

  const follow = async (work, failed, retry) => {
    set({ busy: true });
    try {
      set({ clip: await work });
    } catch (err) {
      set({ clip: retry.clip, error: err?.status && err.status < 500 ? err.message : failed, retry: retry.run });
    }
  };
  const add = (file) => {
    if (file.size > MAX_BYTES) return set({ error: 'That video is too large. Pick one under a minute.' });
    const ended = holdForRecapUpload();
    const upload = request(path, { method: 'POST', headers: { 'Content-Type': file.type || 'video/quicktime' }, body: file })
      .then((data) => data.clip)
      .finally(() => { uploading.delete(path); ended(); });
    const run = { upload, retry: { clip: null, run: () => add(file) } };
    uploading.set(path, run);
    return follow(run.upload, UPLOAD_FAILED, run.retry);
  };
  const remove = (clip) => follow(
    request(`${path}/${clip.id}`, { method: 'DELETE' }).then(() => null), 'The clip was not removed.', { clip, run: () => remove(clip) },
  );

  useEffect(() => {
    const running = uploading.get(path);
    if (running) {
      setState((prev) => ({ ...prev, clip: null }));
      follow(running.upload, UPLOAD_FAILED, running.retry);
      return undefined;
    }
    let live = true;
    request(path).then((data) => { if (live && data && 'clip' in data) set({ clip: data.clip }); }).catch(() => {});
    return () => { live = false; };
    // Only another visit reads again.
  }, [path]);
  return { ...state, add, remove };
}

export default function SocialClipSection({ serviceId, request, locked }) {
  const { clip, busy, error, retry, add, remove } = useVisitClip({ serviceId, request });
  const inputRef = useRef(null);
  if (clip === undefined) return null;
  return (
    <section className="tech-visit-choice-section">
      <h3 className="tech-visit-section-title">Social</h3>
      {clip ? (
        <figure className="tech-ts-slot-figure tech-social-clip">
          {/* Safari draws no first frame unless a moment is named. */}
          <video src={`${clip.url}#t=0.1`} aria-label="Clip" muted playsInline preload="metadata" />
          {clip.removable && (
            <button type="button" className="tech-ts-slot-remove" aria-label="Remove clip" disabled={locked || busy} onClick={() => remove(clip)}><span aria-hidden="true">×</span></button>
          )}
        </figure>
      ) : (
        <Button variant="primary" className="tech-visit-action tech-visit-wide" loading={busy} disabled={locked || busy} onClick={() => inputRef.current?.click()}>
          {busy ? 'Uploading' : '+ Clip'}
        </Button>
      )}
      <input
        ref={inputRef} type="file" accept="video/mp4,video/quicktime" className="sr-only" tabIndex={-1} aria-label="Clip file" disabled={locked || busy}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) add(file);
        }}
      />
      {error && <ActionFeedback error className="tech-visit-feedback" onRetry={retry || undefined}>{error}</ActionFeedback>}
    </section>
  );
}
