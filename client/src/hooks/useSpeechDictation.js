import { showAdminDialog } from '../components/admin/showAdminDialog';
import { useCallback, useEffect, useRef, useState } from "react";
import {
  classifyAudioRoute, dictationTarget, openRecorderSlot, pickMode, stopOnLoginChange, transcribeClip, transcribeClipWithResend, UNSENT_MESSAGE,
} from "./serverDictation";
import { createAudioRecorder, guardRecording, pickRecorderMime, requestMicStream, stopQuietly } from "./clipRecorder";
import useServerDictationMode, { readToken } from "./useServerDictationMode";
import useMicMeter from "./useMicMeter";
import { isGlassesBridgeAvailable, isGlassesMicReadySync, startGlassesDictationSession, warmGlassesCapability } from "../native/wavesAdminGlasses";

function showDictationError(message) {
  void showAdminDialog(message, { confirmLabel: "OK", cancelLabel: null });
}

const API_BASE = import.meta.env.VITE_API_URL || "/api";

// A browser SpeechRecognition session ends itself after a few seconds of
// silence even with `continuous = true`. The SPEECH path below restarts the
// same instance on every such `onend` so dictation keeps listening through
// normal pauses, until the tech taps stop. See IDLE_STOP_MS below for the
// one time-based cutoff that still ends it on its own.
const IDLE_STOP_MS = 60000;
// Clip mode: the longest one recording runs. A visit said aloud is well under a
// minute; three minutes of speech is also about what the fill accepts at once.
export const CLIP_MAX_MS = 3 * 60 * 1000;

/**
 * Voice dictation, extracted from CommunicationsPageV2 so the completion
 * notes box (and any other field) can reuse it.
 *
 * Usage:
 *   const { listening, supported, toggle } = useSpeechDictation((text) =>
 *     setNotes((b) => (b ? `${b} ${text}` : text)));
 *
 * `onTranscript(text)` fires with each FINAL transcript chunk (trimmed); the
 * caller decides how to append. Falls back to a dialog on browsers without
 * support (Firefox); iOS Safari ships `webkitSpeechRecognition`.
 *
 * Keep-listening (SPEECH path only): the browser ends a recognition session
 * on its own after a pause, so `onend` restarts the same instance and
 * `listening` stays true, UNLESS one of these holds, in which case the
 * session finishes (`listening` false, the ref cleared) instead:
 *   - the tech tapped stop (second tap calls `stop()`)
 *   - the hook unmounted (existing abort + handler nulling)
 *   - a recognition error fired other than `no-speech` (`aborted` included)
 *   - no FINAL transcript for IDLE_STOP_MS since the session started or the
 *     last final result (a timer stops the live session; onend re-checks)
 *   - the page is hidden (`document.visibilityState === "hidden"`; a
 *     visibilitychange listener stops the live session; onend re-checks)
 *   - the user clicks any button or link, submits a form, or presses a key
 *     (Save, Send, Generate, Complete read the field on that action)
 *   - 3 consecutive sessions each ended under 1000ms after their own
 *     `start()` with no final result (a fast-end loop, e.g. mic denied by OS)
 *   - `recognitionRef.current` no longer points at this instance
 * If the restart `start()` itself throws, the session also finishes normally.
 *
 * Upload fallback (GATE_TECH_DICTATION_UPLOAD): pass
 * `{ uploadServiceId }` and, ONLY where SpeechRecognition is missing, the
 * hook asks `/tech/services/:id/dictation/availability`; when the server says
 * yes, the mic records with MediaRecorder and the clip is POSTed for server
 * transcription — one transcript per tap-to-stop, appended through the same
 * `onTranscript`. `mode` is "speech" | "upload" | null; `starting` is true
 * from the tap until the microphone opens or is refused (a permission prompt
 * can hold it open); `uploading` is true while a clip is in flight. Browsers
 * with SpeechRecognition never change behavior.
 *
 * Server dictation (GATE_SERVER_DICTATION, every mic): on a browser that can
 * record, the hook asks `/tech/dictation/availability` once per session; when
 * the server says yes, the mic records a clip on EVERY such browser (the
 * browser's speech recognition is never used) and the clip is POSTed to
 * `/tech/dictation`, where our transcriber hears it with a word list the server
 * builds itself. Words arrive after the mic stops, not live: `mode` is "upload"
 * and the same `starting` / `listening` / `uploading` states apply. Pass
 * `{ dictationContext: { customerId, serviceId } }` where the field belongs to a
 * customer or visit: the ids steer the word list (the customer's name is
 * spelled right) and nothing else; the client never sends words for it. A
 * recording stops on its own when the page is hidden or after CLIP_MAX_MS, as
 * clip mode does. Gate off, key missing, or a browser that cannot record: the
 * paths above run exactly as before.
 *
 * Live words (GATE_DICTATION_LIVE_WORDS, server dictation only): when the availability answer says
 * `liveWords`, the same microphone stream is also streamed over the staff socket (liveDictation.js) and the
 * words so far come back as `liveText`, a preview while the person talks. The final words are still the clip's;
 * `liveText` is cleared when they land (or the clip fails, or the mic is cancelled, unmounted or moved to
 * another customer or visit). A live session that fails only drops the preview.
 *
 * A send that got no answer (iOS "Load failed", or a 2xx answer cut off) shows "The words did not
 * come back." A caller that passes `{ resendWanted: () => boolean }`, true while its field can
 * still take the words (the IB bar: its prompt takes any words), is asked "Send the recording
 * again?" instead, once the page is visible and while the field still belongs to the recording
 * and its login. Never resent on its own. Each field has its own limits and only its caller can
 * check them: no check, no question.
 *
 * Clip mode: pass `{ clipHandler }` (async (blob, durationSeconds) => void) and
 * the mic ALWAYS records, on every browser that can record, and hands the
 * finished clip to the handler instead of transcribing it here: no speech
 * recognition, no availability request, no transcript callback. `uploading` is
 * true while the handler runs. (Fast Complete voice fill: owner ruling
 * 2026-10-03, "always our transcriber".)
 */
function buildTranscriptMeta({ money, rawText, cleaned, commands, suggestions, pilotClipId }) {
  const meta = {};
  if (money) meta.money = money;
  if (rawText !== undefined) meta.rawText = rawText;
  if (cleaned) meta.cleaned = true;
  if (commands) meta.commands = commands;
  if (Array.isArray(suggestions) && suggestions.length) meta.suggestions = suggestions;
  if (pilotClipId) meta.pilotClipId = pilotClipId;
  return Object.keys(meta).length ? meta : null;
}

function readTrackCaptureMeta(stream, tapStartedAt) {
  const track = stream?.getAudioTracks?.()[0];
  const settings = track?.getSettings?.() || {};
  return {
    tapToStartMs: Math.max(0, Date.now() - tapStartedAt),
    sampleRate: Number.isFinite(settings.sampleRate) ? Math.round(settings.sampleRate) : null,
    echoCancellation: typeof settings.echoCancellation === "boolean" ? settings.echoCancellation : null,
    noiseSuppression: typeof settings.noiseSuppression === "boolean" ? settings.noiseSuppression : null,
    autoGainControl: typeof settings.autoGainControl === "boolean" ? settings.autoGainControl : null,
    audioRoute: classifyAudioRoute(track?.label),
  };
}

function useWarmGlassesBridge() {
  useEffect(() => {
    if (isGlassesBridgeAvailable()) warmGlassesCapability();
  }, []);
}

async function acquireValidatedMicStream({ mountedRef, slot, clip, release, doneStarting, onMicError, audioConstraints }) {
  const isStale = () => !mountedRef.current || slot.cancelled() || readToken() !== clip.token;
  if (isStale()) { release(); doneStarting(); return null; }
  let stream;
  try {
    stream = await requestMicStream(audioConstraints);
  } catch (e) {
    const stale = isStale();
    release();
    doneStarting();
    if (!stale) onMicError(`Microphone unavailable: ${e?.message || e}`);
    return null;
  }
  if (isStale()) {
    stream.getTracks().forEach((t) => t.stop());
    release();
    doneStarting();
    return null;
  }
  return stream;
}

function isRetryableUploadError(err) {
  return Boolean(err?.unsent || !err?.status || err.status >= 500 || err.status === 408 || err.status === 429);
}

function useFailedClipState(targetKey, mountedRef, capturing) {
  const ref = useRef(null);
  const [failedClip, setFailedClip] = useState(null);
  const clear = useCallback(() => {
    ref.current = null;
    if (mountedRef.current) setFailedClip(null);
  }, [mountedRef]);
  const save = useCallback((blob, durationSeconds, clip, err, canRetry) => {
    const kind = err?.kind || "error";
    const retryable = Boolean(kind === "error" && canRetry && isRetryableUploadError(err));
    const message = err?.unsent ? UNSENT_MESSAGE : (err?.message || UNSENT_MESSAGE);
    ref.current = { blob: retryable ? blob : null, durationSeconds, clip, retryable, message, kind };
    if (mountedRef.current) setFailedClip({ message, retryable, kind });
  }, [mountedRef]);
  useEffect(() => {
    if (capturing && ref.current) clear();
  }, [capturing, clear]);
  useEffect(() => {
    if (ref.current && ref.current.clip.key !== targetKey) clear();
  }, [targetKey, clear]);
  useEffect(() => {
    const onStorage = () => {
      if (ref.current && ref.current.clip.token !== readToken()) clear();
    };
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("storage", onStorage);
      ref.current = null;
    };
  }, [clear]);
  return { failedClipRef: ref, failedClip, saveFailedClip: save, discardFailedClip: clear };
}

function attachMeterSummary(clip, readMeterSummary) {
  const meter = readMeterSummary?.();
  if (meter && clip.captureMeta) {
    clip.captureMeta = { ...clip.captureMeta, peakLevel: meter.peakLevel, firstAudioMs: meter.firstAudioMs, meterActive: meter.meterActive };
  }
}

function reportCaptureError({ inlineRetry, mountedRef, targetRef, saveFailedClip, clip, message }) {
  if (!mountedRef.current || targetRef.current.key !== clip.key || readToken() !== clip.token) return;
  if (inlineRetry) saveFailedClip(null, 0, clip, { message, kind: "mic" }, false);
  else showDictationError(message);
}

function handleClipUploadError(e, {
  blob, durationSeconds, clip, inlineRetry, mountedRef, stillWanted, resendWantedRef, dropServerMode, saveFailedClip,
}) {
  if (e?.name === "AbortError") return;
  if (clip.server && e?.status === 404 && mountedRef.current) dropServerMode();
  if (inlineRetry && stillWanted()) {
    saveFailedClip(blob, durationSeconds, clip, e, resendWantedRef.current ? resendWantedRef.current() === true : true);
    return;
  }
  if (mountedRef.current) showDictationError(`Dictation error: ${e.message}`);
}

async function performClipTranscription({
  blob, durationSeconds, clip, inlineRetry, mountedRef, targetRef, resendWantedRef, unmountSignalRef,
  onTranscriptRef, dropServerMode, saveFailedClip, discardFailedClip,
}) {
  const { token } = clip;
  const stillWanted = () => mountedRef.current && targetRef.current.key === clip.key && readToken() === token;
  const canResend = () => stillWanted() && resendWantedRef.current?.() === true;
  try {
    const answer = inlineRetry
      ? await transcribeClip(blob, durationSeconds, clip, token, { signal: unmountSignalRef.current })
      : await transcribeClipWithResend(blob, durationSeconds, clip, token, canResend, unmountSignalRef.current);
    if (!answer || !stillWanted()) return;
    discardFailedClip();
    const meta = buildTranscriptMeta(answer);
    if (answer.text && onTranscriptRef.current) {
      onTranscriptRef.current(answer.text, ...(meta ? [meta] : []));
    } else if (!answer.text && inlineRetry) {
      const message = clip.captureMeta?.meterActive
        ? "No speech heard. Wait for the bars, then tap the mic to try again."
        : "No speech heard. Tap the mic and try again.";
      saveFailedClip(null, durationSeconds, clip, { message, kind: "empty" }, false);
    }
  } catch (e) {
    handleClipUploadError(e, {
      blob, durationSeconds, clip, inlineRetry, mountedRef, stillWanted, resendWantedRef, dropServerMode, saveFailedClip,
    });
  }
}

export default function useSpeechDictation(onTranscript, options = {}) {
  const uploadServiceId = options.uploadServiceId ?? null;
  const inlineRetry = Boolean(options.inlineRetry);
  const clipMode = typeof options.clipHandler === "function";
  const clipMaxMs = Number(options.clipMaxMs) > 0 ? Number(options.clipMaxMs) : CLIP_MAX_MS;
  const clipHandlerRef = useRef(options.clipHandler); clipHandlerRef.current = options.clipHandler;
  const audioConstraintsRef = useRef(options.audioConstraints); audioConstraintsRef.current = options.audioConstraints;
  const resendWantedRef = useRef(options.resendWanted); resendWantedRef.current = options.resendWanted;
  // Optional ref to a mic control that mounts after a one-tap start replaces the trigger button.
  const externalMicRefRef = useRef(options.micRef || null);
  externalMicRefRef.current = options.micRef || null;
  const [listening, setListening] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadAvailable, setUploadAvailable] = useState(false);
  const [activeStream, setActiveStream] = useState(null); const [nativeRecording, setNativeRecording] = useState(false);
  const { elapsedSeconds, audioLevel, readMeterSummary } = useMicMeter(activeStream, listening);
  const readMeterSummaryRef = useRef(readMeterSummary); readMeterSummaryRef.current = readMeterSummary;
  // The words so far while a server-mode recording runs (live words); "" otherwise.
  const [liveText, setLiveText] = useState("");
  const liveRef = useRef(null);
  const liveKeyRef = useRef(null);
  // The login the preview streams under (the tap's): its words show under no other login.
  const liveTokenRef = useRef(null);
  const recognitionRef = useRef(null);
  const recorderRef = useRef(null);
  // Ends the live recording's own bookkeeping (hidden-page guard, the app-wide
  // one-recorder slot); set while a clip records.
  const unguardRef = useRef(null);
  // True from the first tap until getUserMedia settles: a second tap in that
  // window must not open a second stream nobody can stop. The ref answers
  // that tap synchronously; `starting` shows the same window to the caller.
  const startingRef = useRef(false);
  const [starting, setStarting] = useState(false);
  // The recorder slot of the latest tap; `cancel()` cancels it while the mic is
  // still opening, so the recording never starts.
  const openingSlotRef = useRef(null);

  const speechSupported =
    typeof window !== "undefined" &&
    !!(window.SpeechRecognition || window.webkitSpeechRecognition);
  const recorderSupported =
    typeof window !== "undefined" &&
    typeof window.MediaRecorder === "function" &&
    !!navigator.mediaDevices?.getUserMedia;
  const { serverMode, liveWords, tidyAvailable, dropServerMode } = useServerDictationMode({ clipMode, recorderSupported });

  // What this mic's words are for: the customer and visit ids of its field. A
  // recording snapshots it at the tap (`toggleUpload`), and a transcript that
  // comes back for a target the field has since left is dropped (the panel can
  // move to another customer or visit mid-recording or mid-upload).
  const target = dictationTarget(options, serverMode);
  const targetRef = useRef(target);
  targetRef.current = target;
  const mountedRef = useRef(true);
  const { failedClipRef, failedClip, saveFailedClip, discardFailedClip } = useFailedClipState(target.key, mountedRef, starting || listening);
  // Keep the latest callback without re-creating `toggle` each render.
  const onTranscriptRef = useRef(onTranscript);
  onTranscriptRef.current = onTranscript;

  // SPEECH path keep-listening state (see the hook's doc comment for the
  // stop conditions these back). All reset at the start of a fresh toggle().
  const stopRequestedRef = useRef(false); // set by the second (stop) tap
  const fatalErrorRef = useRef(false); // set by onerror, except for no-speech
  const lastFinalAtRef = useRef(0); // session start, bumped by each final result
  const sessionStartedAtRef = useRef(0); // this internal session's start() time
  const fastEndStreakRef = useRef(0); // consecutive fast, empty sessions
  const gotResultThisSessionRef = useRef(false); // final result in this session
  // Ends a session that stays open with no final result for IDLE_STOP_MS —
  // a browser that honors `continuous` may never fire onend on its own.
  const idleTimerRef = useRef(null);
  // The element whose click started the live session: its own press is the
  // normal tap-to-stop, never an "other button" stop that could let one
  // gesture both stop and restart it.
  const micElRef = useRef(null);
  // Set by a stop the user did NOT make on the mic (another button, a form
  // submit, a disabled mic): that action already read the field, so a final
  // result still in flight is dropped instead of landing after it.
  const discardResultsRef = useRef(false);

  // Upload availability is only worth asking about where speech recognition
  // is missing and server dictation is not on: the gate never changes a
  // SpeechRecognition browser.
  useEffect(() => {
    if (clipMode || serverMode || speechSupported || !recorderSupported || !uploadServiceId) {
      setUploadAvailable(false);
      return undefined;
    }
    let disposed = false;
    const token = readToken();
    if (!token) return undefined;
    fetch(
      `${API_BASE}/tech/services/${encodeURIComponent(uploadServiceId)}/dictation/availability`,
      { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" },
    )
      .then((r) => (r.ok ? r.json() : { available: false }))
      .then((d) => {
        if (!disposed) setUploadAvailable(d?.available === true);
      })
      .catch(() => {
        if (!disposed) setUploadAvailable(false);
      });
    return () => {
      disposed = true;
    };
  }, [clipMode, serverMode, speechSupported, recorderSupported, uploadServiceId]);

  const mode = pickMode({ clipMode, recorderSupported, serverMode, speechSupported, uploadAvailable });
  const supported = mode !== null;

  // Ends the live preview and drops its words (the final words landed, or the recording is over).
  const clearLive = useCallback(() => {
    const session = liveRef.current;
    liveRef.current = null;
    liveKeyRef.current = null;
    liveTokenRef.current = null;
    session?.abort();
    if (mountedRef.current) setLiveText("");
  }, []);

  // `clip` is the recording's target; the session shows words only while the field still belongs to it.
  const beginLive = useCallback((stream, clip) => {
    // The preview streams under the login of the tap (`clip.token`), like the clip itself.
    const { token } = clip;
    if (!token) return;
    liveRef.current?.abort();
    let realSession = null;
    let pendingAction = null;
    const handle = {
      stop() {
        if (realSession) realSession.stop();
        else if (pendingAction !== "abort") pendingAction = "stop";
      },
      abort() {
        if (realSession) realSession.abort();
        else pendingAction = "abort";
      },
    };
    liveRef.current = handle;
    liveKeyRef.current = clip.key;
    liveTokenRef.current = token;
    import("./liveDictation")
      .then(({ startLiveWords }) => {
        if (pendingAction === "abort" || liveRef.current !== handle || !mountedRef.current) return;
        realSession = startLiveWords({
          stream,
          context: clip,
          token,
          onText: (text) => {
            if (liveRef.current === handle && mountedRef.current && targetRef.current.key === clip.key && readToken() === token) {
              setLiveText(text);
            }
          },
          onEnd: (failed) => {
            if (liveRef.current !== handle || !failed) return;
            liveRef.current = null;
            liveKeyRef.current = null;
            liveTokenRef.current = null;
            if (mountedRef.current) setLiveText("");
          },
        });
        if (pendingAction === "stop") realSession.stop();
      })
      .catch(() => {
        if (liveRef.current === handle) {
          liveRef.current = null;
          liveKeyRef.current = null;
          liveTokenRef.current = null;
        }
      });
  }, []);

  // Live words never gate the recording: only a server-mode mic whose server said yes starts a preview.
  const maybeBeginLive = useCallback((stream, clip) => {
    if (serverMode && liveWords) beginLive(stream, clip);
  }, [serverMode, liveWords, beginLive]);

  // The recording stopped: the preview takes no more audio but keeps the last words coming until the final words land.
  const stopLive = useCallback(() => liveRef.current?.stop(), []);

  // The mic moved to another customer or visit mid-recording: the preview is for the old field.
  useEffect(() => {
    if (liveRef.current && liveKeyRef.current !== target.key) clearLive();
  }, [target.key, clearLive]);

  // Another tab signed out or switched staff: the preview is for the old login, also after Stop
  // while the final words are on the way (the recording itself stops on its own watch).
  useEffect(() => {
    const onStorage = () => {
      if (liveRef.current && liveTokenRef.current !== readToken()) clearLive();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [clearLive]);

  const settleUpload = useCallback(() => {
    if (mountedRef.current) setUploading(false);
  }, []);

  useWarmGlassesBridge();

  // Clip mode: the caller transcribes (Fast Complete voice fill).
  const runClipHandler = useCallback(
    async (blob, durationSeconds, captureMeta) => {
      setUploading(true);
      try {
        await (captureMeta ? clipHandlerRef.current(blob, durationSeconds, captureMeta) : clipHandlerRef.current(blob, durationSeconds));
      } finally {
        settleUpload();
      }
    },
    [settleUpload],
  );

  const runTranscription = useCallback(async (blob, durationSeconds, clip) => {
    if (!clip.token) return;
    setUploading(true);
    try {
      await performClipTranscription({
        blob, durationSeconds, clip, inlineRetry, mountedRef, targetRef, resendWantedRef, unmountSignalRef,
        onTranscriptRef, dropServerMode, saveFailedClip, discardFailedClip,
      });
    } finally {
      clearLive();
      settleUpload();
    }
  }, [clearLive, discardFailedClip, dropServerMode, inlineRetry, saveFailedClip, settleUpload]);

  const retryFailedClip = useCallback(() => {
    const saved = failedClipRef.current;
    if (!saved?.retryable || uploading || startingRef.current || recorderRef.current) return;
    const targetOk = targetRef.current.key === saved.clip.key && readToken() === saved.clip.token;
    const fieldOk = resendWantedRef.current ? resendWantedRef.current() === true : true;
    discardFailedClip();
    if (targetOk && fieldOk) void runTranscription(saved.blob, saved.durationSeconds, saved.clip);
  }, [discardFailedClip, failedClipRef, runTranscription, uploading]);

  const uploadClip = useCallback(
    (blob, durationSeconds, clip) => {
      // Empty, or another tab signed out or switched the login since the tap: the recording is
      // dropped before either path sees it (a clip handler would send it under the new login).
      if (!blob || !blob.size || readToken() !== clip.token) {
        clearLive();
        return undefined;
      }
      return clipHandlerRef.current
        ? runClipHandler(blob, durationSeconds, clip.captureMeta)
        : runTranscription(blob, durationSeconds, clip);
    },
    [clearLive, runClipHandler, runTranscription],
  );

  const cancelOpening = useCallback(() => {
    if (!startingRef.current) return;
    const slot = openingSlotRef.current;
    openingSlotRef.current = null;
    startingRef.current = false;
    slot?.cancel();
    if (mountedRef.current) setStarting(false);
  }, []);

  const toggleUpload = useCallback(async () => {
    // Second tap stops the recording; the clip uploads on stop.
    if (recorderRef.current) return stopQuietly(recorderRef.current);
    if (uploading || startingRef.current) return;
    const tapStartedAt = Date.now();
    startingRef.current = true;
    setStarting(true);
    // The words are for the field this tap was made on, even if the panel moves on, and for the
    // login that made it.
    const clip = { ...targetRef.current, token: readToken() };
    // One microphone records at a time: claiming the slot stops the mic that
    // holds it (and hands over its clip). A mic still opening when it loses the
    // slot never starts.
    const slot = openRecorderSlot(() => stopQuietly(recorderRef.current));
    openingSlotRef.current = slot;
    const { release } = slot;
    const doneStarting = () => {
      if (openingSlotRef.current !== slot) return;
      openingSlotRef.current = null;
      startingRef.current = false;
      if (mountedRef.current) setStarting(false);
    };
    const reportMicError = (message) => reportCaptureError({ inlineRetry, mountedRef, targetRef, saveFailedClip, clip, message });
    if (isGlassesMicReadySync() && await startGlassesDictationSession({
      clip, slot, clipMaxMs, mountedRef, recorderRef, unguardRef, setNativeRecording, setListening,
      uploadClip, doneStarting, readToken, guardRecording, stopOnLoginChange, stopQuietly, onMicError: reportMicError,
    })) return;
    const stream = await acquireValidatedMicStream({ mountedRef, slot, clip, release, doneStarting, onMicError: reportMicError, audioConstraints: audioConstraintsRef.current });
    if (!stream) return;
    clip.captureMeta = readTrackCaptureMeta(stream, tapStartedAt);
    const mimeType = pickRecorderMime();
    let rec;
    try {
      rec = createAudioRecorder(stream, mimeType);
    } catch (e) {
      // Recorder construction can throw (unsupported options, device gone):
      // release the live mic and let the tech type.
      stream.getTracks().forEach((t) => t.stop());
      release();
      doneStarting();
      reportMicError(`Dictation error: ${e?.message || "recorder unavailable"}`);
      return;
    }
    // Clip mode: a recording never runs behind a hidden or closing page (a
    // locked phone, another tab), where it would capture whatever is said next.
    // The guard is attached here, in the same synchronous step as the hidden
    // check and rec.start(), so no visibility change can fall between them;
    // it comes off when the recorder stops. Stopping hands over what was recorded.
    const stopRecording = () => {
      try {
        if (rec.state !== "inactive") rec.stop();
      } catch {
        /* already stopped */
      }
    };
    // A recording never runs behind a hidden or closing page, and a forgotten
    // mic on a visible page (a phone on a mount) ends by itself at the cutoff:
    // the clip stops and what was recorded is handed over.
    const unguard = guardRecording(stopRecording, clipMaxMs);
    if (!unguard) {
      // Hidden while the permission prompt was open: the clip never starts.
      stream.getTracks().forEach((t) => t.stop());
      release();
      doneStarting();
      return;
    }
    // Every recording, guarded or not, stops when another tab signs out or switches staff.
    const unwatchLogin = stopOnLoginChange(stopRecording, () => readToken() === clip.token);
    // Everything a finished recording lets go of: the page guard, the login watch and the slot.
    const finish = () => {
      unguard();
      unwatchLogin();
      release();
      unguardRef.current = null;
    };
    unguardRef.current = finish;
    const chunks = [];
    const startedAt = Date.now();
    // onerror is followed by onstop in the MediaRecorder state machine — a
    // failed recording must not upload its partial chunks as if it were whole.
    let recordingFailed = false;
    rec.ondataavailable = (ev) => {
      if (ev.data && ev.data.size) chunks.push(ev.data);
    };
    rec.onstop = () => {
      attachMeterSummary(clip, readMeterSummaryRef.current);
      finish();
      stream.getTracks().forEach((t) => t.stop());
      recorderRef.current = null;
      setActiveStream(null);
      setListening(false);
      stopLive();
      if (recordingFailed) { clearLive(); return; }
      uploadClip(new Blob(chunks, { type: rec.mimeType || mimeType || "audio/webm" }), (Date.now() - startedAt) / 1000, clip);
    };
    rec.onerror = () => {
      recordingFailed = true;
      finish();
      stream.getTracks().forEach((t) => t.stop());
      recorderRef.current = null;
      setActiveStream(null);
      setListening(false);
      clearLive();
      reportMicError("Dictation error: recording failed");
    };
    try {
      rec.start();
    } catch (e) {
      // start() can throw synchronously (state / device errors): release the
      // mic and reset so the next tap starts clean.
      finish();
      stream.getTracks().forEach((t) => t.stop());
      doneStarting();
      reportMicError(`Dictation error: ${e?.message || "could not start recording"}`);
      return;
    }
    recorderRef.current = rec;
    maybeBeginLive(stream, clip);
    // Both updates land in one render, so a caller watching
    // `starting || listening` never sees a gap between them.
    doneStarting();
    setActiveStream(stream);
    setListening(true);
  }, [cancelOpening, uploadClip, uploading, maybeBeginLive, stopLive, clearLive, clipMaxMs, inlineRetry, saveFailedClip]);

  const configureRecognition = useCallback((rec, armIdleTimer) => {
    rec.continuous = true;
    rec.interimResults = false;
    rec.lang = "en-US";
    rec.onresult = (ev) => {
      if (discardResultsRef.current) return;
      let append = "";
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        if (ev.results[i].isFinal) append += ev.results[i][0].transcript;
      }
      const text = append.trim();
      if (text) {
        gotResultThisSessionRef.current = true;
        lastFinalAtRef.current = Date.now();
        armIdleTimer();
        if (onTranscriptRef.current) onTranscriptRef.current(text);
      }
    };
    rec.onerror = (e) => {
      if (e.error === "not-allowed" || e.error === "service-not-allowed") {
        fatalErrorRef.current = true;
        showDictationError(
          "Microphone access is blocked. Allow mic permission for this site, or use the keyboard mic on your phone.",
        );
      } else if (e.error === "no-speech") {
        // Not fatal — onend below still restarts unless another condition applies.
      } else {
        // Includes "aborted": ends the session, but (like the prior behavior)
        // never alerts for it.
        fatalErrorRef.current = true;
        if (e.error !== "aborted") showDictationError(`Dictation error: ${e.error}`);
      }
    };
  }, []);

  const toggle = useCallback((event) => {
    // Stop the active recognizer even if the server has since switched modes.
    if (recognitionRef.current) {
      stopRequestedRef.current = true;
      recognitionRef.current.stop();
      return;
    }
    if (mode === "upload") {
      toggleUpload();
      return;
    }
    const SR = globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition;
    if (!SR) {
      showDictationError(
        "Voice dictation isn't supported in this browser. Use the keyboard mic on your phone, or try Chrome/Safari.",
      );
      return;
    }
    const rec = new SR();
    // Idle cutoff as a real timer, not only an onend check: stop() ends the
    // session through onend, which sees stopRequestedRef and finishes.
    const armIdleTimer = () => {
      clearTimeout(idleTimerRef.current);
      idleTimerRef.current = setTimeout(() => {
        if (recognitionRef.current !== rec) return;
        stopRequestedRef.current = true;
        try {
          rec.stop();
        } catch {
          /* already ending */
        }
      }, IDLE_STOP_MS);
    };
    configureRecognition(rec, armIdleTimer);
    rec.onend = () => {
      const now = Date.now();
      const sessionDurationMs = now - sessionStartedAtRef.current;
      const isFastEmptySession = sessionDurationMs < 1000 && !gotResultThisSessionRef.current;
      fastEndStreakRef.current = isFastEmptySession ? fastEndStreakRef.current + 1 : 0;

      const pageHidden =
        typeof document !== "undefined" && document.visibilityState === "hidden";
      const idleTooLong = now - lastFinalAtRef.current >= IDLE_STOP_MS;
      const shouldStop =
        stopRequestedRef.current ||
        fatalErrorRef.current ||
        recognitionRef.current !== rec ||
        pageHidden ||
        idleTooLong ||
        fastEndStreakRef.current >= 3;

      if (shouldStop) {
        clearTimeout(idleTimerRef.current);
        setListening(false);
        recognitionRef.current = null;
        return;
      }

      try {
        sessionStartedAtRef.current = Date.now();
        gotResultThisSessionRef.current = false;
        rec.start();
      } catch {
        clearTimeout(idleTimerRef.current);
        setListening(false);
        recognitionRef.current = null;
      }
    };
    stopRequestedRef.current = false;
    discardResultsRef.current = false;
    micElRef.current = event?.currentTarget instanceof Element ? event.currentTarget : null;
    fatalErrorRef.current = false;
    fastEndStreakRef.current = 0;
    gotResultThisSessionRef.current = false;
    lastFinalAtRef.current = Date.now();
    sessionStartedAtRef.current = Date.now();
    recognitionRef.current = rec;
    try {
      rec.start();
    } catch (e) {
      // start() can throw synchronously (state / device errors). Never keep
      // a session that never started: the next tap would only stop() it.
      recognitionRef.current = null;
      showDictationError(`Dictation error: ${e?.message || "could not start dictation"}`);
      return;
    }
    armIdleTimer();
    setListening(true);
  }, [mode, toggleUpload, configureRecognition]);

  // A live speech session ends the moment the user moves on, the way a pause
  // used to end it before keep-listening:
  //   - leaving the page (a browser that keeps a continuous session open
  //     would otherwise record in the background);
  //   - clicking any button or link, submitting a form, or pressing a key
  //     (below). Save, Send,
  //     Generate and Complete read the dictated field on that press, so
  //     speech after it — and a final result still in flight — must not land
  //     in state the action already took. The mic that started the session
  //     is excluded: its press is the normal tap-to-stop, which still
  //     delivers the last words. Another mic's press starts that field.
  // The MediaRecorder upload path records until tap-to-stop and is unaffected.
  useEffect(() => {
    if (!listening || typeof document === "undefined") return undefined;
    const stopLive = ({ discard = false } = {}) => {
      const rec = recognitionRef.current;
      if (!rec) return;
      stopRequestedRef.current = true;
      if (discard) discardResultsRef.current = true;
      try {
        rec.stop();
      } catch {
        /* already ending */
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") stopLive();
    };
    const isActiveMicTarget = (el) => Boolean(
      el && (micElRef.current?.contains(el) || externalMicRefRef.current?.current?.contains(el)),
    );
    // Capture-phase click: fires for pointer AND keyboard (Enter / Space)
    // activation, and on the document before the button's own handler runs.
    const onClick = (event) => {
      const el = event.target instanceof Element ? event.target : null;
      if (!el || isActiveMicTarget(el)) return;
      if (el.closest('button, [role="button"], input[type="submit"], input[type="button"], a[href]')) {
        stopLive({ discard: true });
      }
    };
    const onSubmit = () => stopLive({ discard: true });
    // Touching the keyboard ends it too: Enter in a prompt box can run the
    // action straight from onKeyDown (charts Generate, the command bar) with
    // no click or submit. A bare modifier key is not a keystroke.
    const onKeyDown = (event) => {
      if (["Shift", "Control", "Alt", "Meta", "CapsLock"].includes(event.key)) return;
      const el = event.target instanceof Element ? event.target : null;
      if (isActiveMicTarget(el)) return;
      stopLive({ discard: true });
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    document.addEventListener("click", onClick, true);
    document.addEventListener("submit", onSubmit, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("submit", onSubmit, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [listening]);

  // Aborts when the mic unmounts: ends a resend question's wait for the page (serverDictation.js).
  const unmountSignalRef = useRef(null);
  // Abandon, don't upload: the field is gone. Lets go of a running recorder, its
  // page guard and the app-wide slot; its clip is never sent. No-op when nothing records.
  const dropRecorder = useCallback(() => {
    const recorder = recorderRef.current;
    if (!recorder) return;
    unguardRef.current?.();
    recorder.ondataavailable = null;
    recorder.onstop = null;
    recorder.onerror = null;
    try {
      if (typeof recorder.abandon === "function") recorder.abandon();
      else { recorder.stream?.getTracks?.().forEach((t) => t.stop()); recorder.stop(); }
    } catch { /* no-op */ }
    recorderRef.current = null; if (mountedRef.current) setNativeRecording(false);
  }, []);
  useEffect(() => {
    mountedRef.current = true;
    const unmounted = new AbortController();
    unmountSignalRef.current = unmounted.signal;
    return () => {
      mountedRef.current = false;
      unmounted.abort();
      clearTimeout(idleTimerRef.current);
      const rec = recognitionRef.current;
      if (rec) {
        rec.onresult = null;
        rec.onerror = null;
        rec.onend = null;
        try {
          rec.abort();
        } catch {
          /* no-op */
        }
        recognitionRef.current = null;
      }
      liveRef.current?.abort();
      liveRef.current = null;
      dropRecorder();
    };
  }, [dropRecorder]);

  // Ends a live SPEECH session for a consumer that has gone busy (e.g. a
  // disabled mic while its field is being rewritten) and drops any result
  // still in flight. On the recording path it stops a mic still waiting for
  // the permission prompt from ever starting (a hidden tab must not record);
  // a recording already running stops on its own tap as before.
  const cancel = useCallback(() => {
    cancelOpening();
    clearLive();
    const rec = recognitionRef.current;
    if (!rec) return;
    stopRequestedRef.current = true;
    discardResultsRef.current = true;
    try {
      rec.stop();
    } catch {
      /* already ending */
    }
  }, [cancelOpening, clearLive]);

  // The field this mic serves is gone while it records (or still opening): stop, send nothing, no
  // transcription. Unlike cancel(), this also ends a running clip recording (the unmount path, kept mounted).
  const abandon = useCallback(() => {
    cancelOpening();
    clearLive();
    discardFailedClip();
    if (!recorderRef.current) return;
    dropRecorder();
    if (mountedRef.current) {
      setActiveStream(null);
      setListening(false);
    }
  }, [cancelOpening, clearLive, discardFailedClip, dropRecorder]);

  return { listening, recording: Boolean((activeStream || nativeRecording) && listening), supported, toggle, cancel, abandon, mode, starting, uploading, liveText, audioLevel, elapsedSeconds, tidyAvailable, failedClip, retryFailedClip, discardFailedClip };
}
