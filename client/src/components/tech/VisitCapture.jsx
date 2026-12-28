// client/src/components/tech/VisitCapture.jsx
// admin-ui-standard: v1
//
// Video and Photos on a Complete service sheet (GATE_VISIT_CAPTURE): the technician films one lap while talking, or takes
// photos, and AI fills in the note, the named photos and the map (hooks/useVisitCapture.js). Off, nothing shows.
import React, { useRef } from 'react';
import { ActionFeedback, Button } from '../ui';
import useVisitCapture from '../../hooks/useVisitCapture';

function Pick({ label, kind, accept, multiple, capture, locked, onFiles }) {
  const inputRef = useRef(null);
  const busy = capture.busy === kind;
  return (
    <>
      <Button type="button" variant="primary" className="tech-visit-action" loading={busy} disabled={locked || !!capture.busy} onClick={() => inputRef.current?.click()}>
        {busy ? 'Reading' : label}
      </Button>
      {/* No `capture`: the phone then offers its library too, where a video from the glasses is. */}
      <input
        ref={inputRef} type="file" accept={accept} multiple={multiple} className="sr-only" tabIndex={-1} aria-label={`${label} file`} disabled={locked || !!capture.busy}
        onChange={(event) => {
          const files = [...(event.target.files || [])];
          event.target.value = '';
          if (files.length) onFiles(files);
        }}
      />
    </>
  );
}

/** The buttons for a capture the sheet already holds (useVisitCapture). */
export function CaptureButtons({ capture, locked }) {
  if (!capture.enabled) return null;
  return (
    <div className="tech-visit-capture">
      <div className={capture.video ? 'tech-visit-tile-grid' : 'tech-visit-tile-grid tech-visit-tile-grid--one'}>
        {capture.video && <Pick label="Video" kind="video" accept="video/mp4,video/quicktime" capture={capture} locked={locked} onFiles={([file]) => capture.addVideo(file)} />}
        <Pick label="Photos" kind="photos" accept="image/*" multiple capture={capture} locked={locked} onFiles={capture.addPhotos} />
      </div>
      {capture.error && <ActionFeedback error className="tech-visit-feedback" onRetry={capture.retry || undefined}>{capture.error}</ActionFeedback>}
    </div>
  );
}

export default function VisitCapture({ service, locked, ...props }) {
  return <CaptureButtons capture={useVisitCapture({ serviceId: service?.id, ...props })} locked={locked} />;
}
