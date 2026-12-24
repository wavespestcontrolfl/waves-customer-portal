import { showAdminDialog } from '../components/admin/showAdminDialog';
// Server dictation (GATE_SERVER_DICTATION): every staff mic records a clip and
// our server transcribes it (POST /api/tech/dictation) instead of the browser's
// speech recognition. This module is the client half of that endpoint: the
// per-session availability answer and the clip upload. See useSpeechDictation.js.
const API_BASE = import.meta.env.VITE_API_URL || "/api";

// One answer per session (per login token): { token, value, liveWords } once the server has
// said yes or no (liveWords: it will also stream the words while the person talks), and the request still in flight so mics mounting together share
// one call. A failed request is not remembered, so the next mic asks again.
let answered = null;
let inFlight = null;

/** The remembered answer for this login, or undefined when the server has not been asked yet. */
export function knownServerDictation(token) {
  return answered && answered.token === token ? answered.value : undefined;
}

/** True when the server will show live words (GATE_DICTATION_LIVE_WORDS) for this login. */
export function knownLiveWords(token) {
  return answered && answered.token === token ? answered.liveWords === true : false;
}

/** True when the server offers optional 1-tap Tidy (GATE_DICTATION_CLEANUP) for this login. */
export function knownTidyAvailable(token) {
  return answered && answered.token === token ? answered.tidyAvailable === true : false;
}

/** True when the server will transcribe clips (gate on and a transcriber key set). Never rejects. */
export function checkServerDictation(token) {
  if (!token) return Promise.resolve(false);
  const known = knownServerDictation(token);
  if (known !== undefined) return Promise.resolve(known);
  if (inFlight && inFlight.token === token) return inFlight.promise;
  const promise = fetch(`${API_BASE}/tech/dictation/availability`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: "no-store",
  })
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => {
      if (!d) return false;
      const value = d.available === true;
      answered = { token, value, liveWords: value && d.liveWords === true, tidyAvailable: value && d.tidyAvailable === true };
      return value;
    })
    .catch(() => false)
    .finally(() => {
      if (inFlight && inFlight.promise === promise) inFlight = null;
    });
  inFlight = { token, promise };
  return promise;
}

/** Asks the server again (GATE_SERVER_DICTATION may have changed). True/false, or null when unreachable. */
export async function refreshServerDictation(token) {
  forgetServerDictation();
  await checkServerDictation(token);
  return answered && answered.token === token ? answered.value === true : null;
}

/** Drop the remembered answer (the server said 404: the gate went off mid-session). */
export function forgetServerDictation() {
  answered = null;
  inFlight = null;
}

// One clip as the multipart body both transcription routes take.
function clipForm(blob, durationSeconds) {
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

// A send that got no answer: fetch() rejected (iOS shows a bare "Load failed"; owner 2026-11-06
// 10:49, the IB mic: the server got the request headers and no audio), or a 2xx answer was cut
// off before its words (reading `{}` there used to drop the recording without a word).
// `unsent` lets the hook offer to send the same recording again.
export const UNSENT_MESSAGE = "The words did not come back.";
export const CLIP_UPLOAD_TIMEOUT_MS = 60000;
function unsentError() {
  const err = new Error(UNSENT_MESSAGE);
  err.unsent = true;
  return err;
}

function createClipAbort(signal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  const timer = timeoutMs > 0
    ? setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs)
    : null;
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    cleanup: () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

async function postClip(url, blob, durationSeconds, token, { signal, timeoutMs = CLIP_UPLOAD_TIMEOUT_MS, headers: extraHeaders } = {}) {
  const abort = createClipAbort(signal, timeoutMs);
  let r;
  let data;
  try {
    try {
      r = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, ...(extraHeaders || {}) },
        body: clipForm(blob, durationSeconds),
        signal: abort.signal,
      });
    } catch (e) {
      if (abort.timedOut()) throw unsentError();
      if (e?.name === "AbortError") throw e;
      throw unsentError();
    }
    // A refusal's body is optional; a 2xx body that cannot be read is a send with no answer.
    data = r.ok
      ? await r.json().catch((e) => {
        if (!abort.timedOut() && e?.name === "AbortError") throw e;
        throw unsentError();
      })
      : await r.json().catch(() => ({}));
  } finally {
    abort.cleanup();
  }
  if (!r.ok) {
    const err = new Error(data?.error || `Transcription failed (HTTP ${r.status})`);
    err.status = r.status;
    throw err;
  }
  return parseClipAnswer(data);
}

function parseClipAnswer(data) {
  const d = data && typeof data === "object" ? data : {};
  const out = {
    text: String(d.text || "").trim(),
    money: d.money && typeof d.money === "object" ? d.money : null,
  };
  if (typeof d.rawText === "string") out.rawText = d.rawText;
  if (d.cleaned === true) out.cleaned = true;
  if (d.commands && typeof d.commands === "object") out.commands = d.commands;
  if (Array.isArray(d.suggestions) && d.suggestions.length) out.suggestions = d.suggestions;
  // Only an admin login during the 7-day dictation pilot gets one (lib/dictationOutcome.js).
  if (typeof d.pilotClipId === "string" && d.pilotClipId.trim()) out.pilotClipId = d.pilotClipId.trim();
  return out;
}

export const TIDY_TIMEOUT_MS = 15000;

/** Optional 1-tap Tidy cleanup via POST /api/tech/dictation/tidy (behind GATE_DICTATION_CLEANUP). */
export async function tidyDictationText(text, { customerId, serviceId, phone, channel } = {}, token, signal) {
  if (!token || !String(text || "").trim()) return null;
  const ids = new URLSearchParams();
  if (customerId) ids.set("customer_id", String(customerId));
  if (serviceId) ids.set("service_id", String(serviceId));
  if (channel) ids.set("channel", String(channel));
  const query = ids.toString();
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(phone ? { "X-Dictation-Phone": String(phone) } : {}) };
  const abort = createClipAbort(signal, TIDY_TIMEOUT_MS);
  try {
    const r = await fetch(`${API_BASE}/tech/dictation/tidy${query ? `?${query}` : ""}`, { method: "POST", headers, body: JSON.stringify({ text: String(text) }), signal: abort.signal });
    if (!r.ok) return null;
    const data = await r.json().catch(() => null);
    return data && typeof data.text === "string" ? data : null;
  } catch { return null; } finally { abort.cleanup(); }
}

/** The day and time in words already heard, for one box: { values, missing }, or null when it could not be read. */
export async function readSpokenWhen(text, box, token) {
  if (!token) return null;
  const abort = createClipAbort(undefined, TIDY_TIMEOUT_MS);
  try {
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const r = await fetch(`${API_BASE}/tech/dictation/when`, { method: "POST", headers, body: JSON.stringify({ ...box, text }), signal: abort.signal });
    const data = r.ok ? await r.json().catch(() => null) : null;
    return Array.isArray(data?.values) ? data : null;
  } catch { return null; } finally { abort.cleanup(); }
}

const BLUETOOTH_ROUTE_RE = /\b(?:airpods?|bluetooth|hands[- ]?free|hfp|headset|earbuds?|meta|glasses|carplay|speakerphone)\b/i;
const BUILTIN_ROUTE_RE = /\b(?:built[- ]?in|iphone|ipad|macbook|internal|default|microphone\s+array)\b/i;
const ALLOWED_ROUTES = new Set(["builtin", "bluetooth", "other"]);

/** Maps a MediaStreamTrack label to a privacy-safe route enum; never returns or transmits raw device names. */
export function classifyAudioRoute(label) {
  const text = String(label || "").trim();
  if (!text) return null;
  if (BLUETOOTH_ROUTE_RE.test(text)) return "bluetooth";
  if (BUILTIN_ROUTE_RE.test(text)) return "builtin";
  return "other";
}

function setBoundedIntHeader(headers, name, value, min, max) {
  if (Number.isFinite(value) && value >= min) {
    headers[name] = String(Math.min(max, Math.round(value)));
  }
}

function setBoolHeader(headers, name, value) {
  if (typeof value === "boolean") headers[name] = value ? "1" : "0";
}

/** Privacy-safe numeric/boolean/enum capture diagnostics sent as optional HTTP headers (never FormData fields or device labels). */
export function captureTelemetryHeaders(meta) {
  if (!meta || typeof meta !== "object") return {};
  const headers = {};
  setBoundedIntHeader(headers, "X-Dictation-Tap-Start-Ms", meta.tapToStartMs, 0, 600000);
  setBoundedIntHeader(headers, "X-Dictation-Sample-Rate", meta.sampleRate, 1, 192000);
  setBoolHeader(headers, "X-Dictation-Audio-Ec", meta.echoCancellation);
  setBoolHeader(headers, "X-Dictation-Audio-Ns", meta.noiseSuppression);
  setBoolHeader(headers, "X-Dictation-Audio-Agc", meta.autoGainControl);
  if (typeof meta.audioRoute === "string" && ALLOWED_ROUTES.has(meta.audioRoute)) {
    headers["X-Dictation-Audio-Route"] = meta.audioRoute;
  }
  setBoundedIntHeader(headers, "X-Dictation-Peak-Level", meta.peakLevel, 0, 100);
  setBoundedIntHeader(headers, "X-Dictation-First-Audio-Ms", meta.firstAudioMs, 0, 600000);
  return headers;
}

/** Returns `{ headers }` for clip POST requests only when capture telemetry headers are present. */
export function captureTelemetryOption(captureMeta) {
  const headers = captureTelemetryHeaders(captureMeta);
  return Object.keys(headers).length ? { headers } : {};
}

/**
 * Sends one clip and returns { text, money, rawText?, cleaned?, commands? }. Only ids/phone/channel go with it, in the query string
 * (the server checks them before it reads the clip, and builds the transcriber's
 * word list from its own records). Throws an Error carrying `status` when the
 * server refuses.
 */
export function transcribeOnServer(blob, durationSeconds, { customerId, serviceId, phone, channel, captureMeta } = {}, token, options) {
  const ids = new URLSearchParams();
  if (customerId) ids.set("customer_id", String(customerId));
  if (serviceId) ids.set("service_id", String(serviceId));
  if (channel) ids.set("channel", String(channel));
  const query = ids.toString();
  // Phone and numeric capture telemetry travel in headers (never the URL query or FormData).
  const mergedHeaders = {
    ...(phone ? { "X-Dictation-Phone": String(phone) } : {}),
    ...captureTelemetryHeaders(captureMeta),
    ...(options?.headers || {}),
  };
  const headers = Object.keys(mergedHeaders).length ? mergedHeaders : undefined;
  return postClip(`${API_BASE}/tech/dictation${query ? `?${query}` : ""}`, blob, durationSeconds, token, { ...options, headers });
}

/** One clip to words by the path the recording was made for (`clip.server`, else the per-visit route). */
export function transcribeClip(blob, durationSeconds, clip, token, options) {
  return clip.server
    ? transcribeOnServer(blob, durationSeconds, clip, token, options)
    : transcribeServiceClip(blob, durationSeconds, clip.serviceId, token, options);
}

// Worded for both cases: no answer at all, or a 2xx answer cut off (the server may have heard it).
export const RESEND_QUESTION = `${UNSENT_MESSAGE} Send the recording again?`;

// A hidden page (the app went to the background as the recording stopped) may not show a
// question at all, so ask only once the page is back.
// `signal` (the mic unmounted) ends the wait at once, so the recording is let go.
function pageVisible(signal) {
  if (document.visibilityState !== "hidden" || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      document.removeEventListener("visibilitychange", onChange);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const onChange = () => {
      if (document.visibilityState !== "hidden") done();
    };
    document.addEventListener("visibilitychange", onChange);
    signal?.addEventListener("abort", done);
  });
}

/**
 * transcribeClip, and when a send got no answer while `canResend()` holds (the field is still
 * there and still this recording's), asks to send the SAME recording again, once the page is
 * visible. Never automatic: when only the answer was lost, the server already paid for those
 * words. Resolves null when the person says no; throws the unsent error when the field moved on.
 * `signal` aborts when the mic unmounts: a wait for the page then ends at once.
 */
export async function transcribeClipWithResend(blob, durationSeconds, clip, token, canResend, signal, options) {
  for (;;) {
    try {
      return await transcribeClip(blob, durationSeconds, clip, token, { ...options, signal });
    } catch (e) {
      if (!e?.unsent || signal?.aborted || !canResend()) throw e;
      await pageVisible(signal);
      if (signal?.aborted || !canResend()) throw e;
      if (!(await showAdminDialog(RESEND_QUESTION, { confirmLabel: "Send again" }, signal))) return null;
      // Another tab can sign out or switch login while the question is open: check again.
      if (signal?.aborted || !canResend()) throw e;
    }
  }
}

/** The older per-visit upload (GATE_TECH_DICTATION_UPLOAD): the same clip, the visit's own route. */
export function transcribeServiceClip(blob, durationSeconds, serviceId, token, options) {
  return postClip(`${API_BASE}/tech/services/${encodeURIComponent(serviceId)}/dictation`, blob, durationSeconds, token, options);
}

/**
 * What a mic's words are FOR: the customer and visit ids of its field, and the
 * key a finished transcript is checked against. A visit id given for the older
 * upload path doubles as the visit context.
 */
export function dictationTarget(options, server = false) {
  const customerId = options.dictationContext?.customerId || null;
  const serviceId = options.dictationContext?.serviceId || options.uploadServiceId || null;
  const phone = options.dictationContext?.phone ? String(options.dictationContext.phone).trim() : null;
  const channel = options.dictationContext?.channel ? String(options.dictationContext.channel).trim() : null;
  return { customerId, serviceId, phone, channel, server, key: `${customerId || ""}|${serviceId || ""}|${phone || ""}` };
}

/** The mic's path: "speech" (browser), "upload" (record, then transcribe) or null (no mic). */
export function pickMode({ clipMode, recorderSupported, serverMode, speechSupported, uploadAvailable }) {
  if (clipMode) return recorderSupported ? "upload" : null;
  if (serverMode) return "upload";
  if (speechSupported) return "speech";
  return uploadAvailable ? "upload" : null;
}

// One microphone records at a time, app-wide: two mics on one page (invoice
// notes and thank-you) would otherwise each hear both. Claiming the slot stops
// the mic that holds it, which hands over what it recorded as usual.
let activeRecorder = null;

function claimRecorder(owner) {
  const previous = activeRecorder;
  activeRecorder = owner;
  if (previous && previous !== owner) previous.stop();
}

function releaseRecorder(owner) {
  if (activeRecorder === owner) activeRecorder = null;
}

/**
 * Takes the microphone slot for one recording attempt. `stopRecorder` ends this
 * mic's recording (if it has started one) when another mic claims the slot;
 * `cancelled()` tells a mic still opening that it lost the slot (or was cancelled
 * with `cancel()`) and must not start.
 */
export function openRecorderSlot(stopRecorder) {
  let cancelled = false;
  const owner = {
    stop: () => {
      cancelled = true;
      stopRecorder();
    },
  };
  claimRecorder(owner);
  return { cancelled: () => cancelled, cancel: owner.stop, release: () => releaseRecorder(owner) };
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

/**
 * Stops every recording, guarded or not, when another tab signs out or switches staff
 * (`sameLogin()` false on a `storage` event), so nothing records or streams on under another
 * login; the stop then sends nothing (useSpeechDictation's uploadClip). Returns the function that
 * takes it off.
 */
export function stopOnLoginChange(stopRecording, sameLogin) {
  const onStorage = () => {
    if (!sameLogin()) stopRecording();
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}

/** Stops a recorder; one that already stopped (or is gone) is not an error. */
export function stopQuietly(recorder) {
  try {
    recorder?.stop();
  } catch {
    /* already stopped */
  }
}
