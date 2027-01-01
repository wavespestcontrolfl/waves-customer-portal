// client/src/components/tech/VisitCapture.jsx
// admin-ui-standard: v1
//
// Video and Photos on a Complete service sheet (GATE_VISIT_CAPTURE): the technician films one lap while talking, or takes
// photos, and AI fills in the note, the named photos and the map (hooks/useVisitCapture.js). Clip is the social video's
// (GATE_SOCIAL_VIDEOS). A gate that is off takes its buttons away.
import React, { useMemo, useRef } from 'react';
import { ActionFeedback, Button } from '../ui';
import { VisitClip, useVisitClip } from './SocialClipSection';
import useVisitCapture from '../../hooks/useVisitCapture';

function Pick({ label, busyLabel = 'Reading', accept, multiple, busy, disabled, onFiles }) {
  const inputRef = useRef(null);
  return (
    <>
      <Button type="button" variant="primary" className="tech-visit-action" loading={busy} disabled={disabled} onClick={() => inputRef.current?.click()}>
        {busy ? busyLabel : label}
      </Button>
      {/* No `capture`: the phone then offers its library too, where a video from the glasses is. */}
      <input
        ref={inputRef} type="file" accept={accept} multiple={multiple} className="sr-only" tabIndex={-1} aria-label={`${label} file`} disabled={disabled}
        onChange={(event) => {
          const files = [...(event.target.files || [])];
          event.target.value = '';
          if (files.length) onFiles(files);
        }}
      />
    </>
  );
}

// A clip that is not read yet shows nothing.
const NO_CLIP = { clip: undefined, busy: false, error: '', retry: null };

/** Video, Photos and Clip, for a capture the sheet already holds (useVisitCapture). `offered`: whether this visit films its work. */
export function CaptureButtons({ capture, locked, offered = capture.enabled, withClip = true }) {
  const read = useVisitClip(capture.visit);
  const clip = withClip ? read : NO_CLIP;
  const picksClip = clip.clip === null;
  if (!offered && clip.clip === undefined) return null;
  return (
    <div className="tech-visit-capture">
      {(offered || picksClip) && (
        <div className="tech-capture-row">
          {offered && <Pick label="Video" accept="video/mp4,video/quicktime" busy={capture.busy === 'video'} disabled={locked || !!capture.busy} onFiles={([file]) => capture.addVideo(file)} />}
          {offered && <Pick label="Photos" accept="image/*" multiple busy={capture.busy === 'photos'} disabled={locked || !!capture.busy} onFiles={capture.addPhotos} />}
          {picksClip && <Pick label="Clip" busyLabel="Uploading" accept="video/mp4,video/quicktime" busy={clip.busy} disabled={locked || clip.busy} onFiles={([file]) => clip.add(file)} />}
        </div>
      )}
      <VisitClip clip={clip} locked={locked} />
      {[capture, clip].filter((part) => part.error).map(({ error, retry }) => (
        <ActionFeedback key={error} error className="tech-visit-feedback" onRetry={retry || undefined}>{error}</ActionFeedback>
      ))}
    </div>
  );
}

// A capture of nothing but the visit itself, so only its clip shows.
const NO_CAPTURE = { enabled: false, busy: '', error: '', retry: null };

/** The clip alone, where the sheet asks for it apart from the visit's video and photos. */
export function VisitClipButton({ service, request, locked }) {
  const visit = useMemo(() => ({ serviceId: service.id, request }), [service.id, request]);
  return <CaptureButtons capture={{ ...NO_CAPTURE, visit }} locked={locked} />;
}

/** `withClip` off: the clip is asked for somewhere else on the sheet. */
export default function VisitCapture({ service, locked, withClip, ...props }) {
  return <CaptureButtons capture={useVisitCapture({ serviceId: service?.id, ...props })} locked={locked} withClip={withClip} />;
}
