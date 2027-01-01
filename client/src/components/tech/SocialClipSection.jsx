// client/src/components/tech/SocialClipSection.jsx
// admin-ui-standard: v1
//
// The clip a technician talks through on the job, picked from the phone for a social video (GATE_SOCIAL_VIDEOS; off,
// the visit's clip answers 404 and nothing shows). Optional: it never holds up finishing the visit, and an upload
// keeps going after the sheet closes. Its button stands beside Video and Photos (VisitCapture.jsx).
import React, { useEffect, useState } from 'react';
import { holdForRecapUpload } from '../../lib/recapUploads';

const MAX_BYTES = 100 * 1024 * 1024;
const UPLOAD_FAILED = 'The clip did not upload.';

// Uploads still running, by visit: the section leaves the page when the technician moves to another step.
const uploading = new Map();

/** `wanted` off: the clip is asked for elsewhere on the sheet, so nothing is read or shown here. */
export function useVisitClip({ serviceId, request }, wanted = true) {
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
    if (!wanted) return undefined;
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
  }, [path, wanted]);
  return { ...state, add, remove };
}

/** The clip on the visit, under the row it was picked from. */
export function VisitClip({ clip: { clip, busy, remove }, locked }) {
  if (!clip) return null;
  return (
    <figure className="tech-ts-slot-figure tech-social-clip">
      {/* Safari draws no first frame unless a moment is named. */}
      <video src={`${clip.url}#t=0.1`} aria-label="Clip" muted playsInline preload="metadata" />
      {clip.removable && (
        <button type="button" className="tech-ts-slot-remove" aria-label="Remove clip" disabled={locked || busy} onClick={() => remove(clip)}><span aria-hidden="true">×</span></button>
      )}
    </figure>
  );
}
