// Recording one clip in the browser. Shared by every staff mic (useSpeechDictation.js) and the customer's mic on the
// estimate (components/estimate/useAskMic.js), so nothing here may import staff code.

// One clip as the multipart body both transcription routes take.
export function clipForm(blob, durationSeconds) {
  const form = new FormData();
  const type = (blob.type || "audio/webm").split(";")[0];
  const ext = type.includes("mp4") ? "mp4" : type.includes("ogg") ? "ogg" : type.includes("wav") ? "wav" : type.includes("mpeg") ? "mp3" : "webm";
  form.append("audio", blob, `dictation.${ext}`);
  // Recorded seconds feed the server's transcript plausibility guard.
  if (Number.isFinite(durationSeconds) && durationSeconds > 0) {
    form.append("duration_seconds", String(Math.round(durationSeconds)));
  }
  return form;
}

/** The first container this browser's recorder supports, in the order the server's transcriber likes them. */
export function pickRecorderMime() {
  const supports = window.MediaRecorder.isTypeSupported;
  if (typeof supports !== "function") return undefined;
  return ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find((t) => window.MediaRecorder.isTypeSupported(t));
}

/**
 * Opens the microphone with the browser's own capture defaults. An explicit
 * constraints object (the mic test's filters on/off passes) falls back to those
 * defaults when the browser rejects it; a permission denial always propagates.
 */
export async function requestMicStream(audioConstraints) {
  if (!audioConstraints) return navigator.mediaDevices.getUserMedia({ audio: true });
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
  } catch (err) {
    if (err?.name !== "OverconstrainedError" && err?.name !== "TypeError") throw err;
    return navigator.mediaDevices.getUserMedia({ audio: true });
  }
}

/**
 * Creates a MediaRecorder at the browser's default bitrate (forcing 24 kbps came
 * with a jump in empty clips), or with no options when the container is rejected.
 */
export function createAudioRecorder(stream, mimeType) {
  try {
    return new window.MediaRecorder(stream, mimeType ? { mimeType } : undefined);
  } catch {
    return new window.MediaRecorder(stream);
  }
}

/**
 * The hidden-page and cutoff guard for a clip recording: the recording stops
 * (`stopRecording`) when the page is hidden or closing, or after `maxMs`.
 * Returns the function that takes the guard off, or null when the page is
 * already hidden (the clip must not start).
 */
export function guardRecording(stopRecording, maxMs) {
  if (document.visibilityState === "hidden") return null;
  const onHidden = () => {
    if (document.visibilityState === "hidden") stopRecording();
  };
  document.addEventListener("visibilitychange", onHidden);
  window.addEventListener("pagehide", stopRecording);
  const cutoffTimer = setTimeout(stopRecording, maxMs);
  return () => {
    clearTimeout(cutoffTimer);
    document.removeEventListener("visibilitychange", onHidden);
    window.removeEventListener("pagehide", stopRecording);
  };
}

/** Stops a recorder; one that already stopped (or is gone) is not an error. */
export function stopQuietly(recorder) {
  try {
    recorder?.stop();
  } catch {
    /* already stopped */
  }
}
