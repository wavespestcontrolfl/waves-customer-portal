/**
 * Native bridge between Waves Admin web pages and ios/WavesPay GlassesBridge.
 * Safe no-op outside the Waves Admin iOS app.
 */
const CAPABILITIES_EVENT = 'wavesadmin:capabilities';
const GLASSES_EVENT = 'wavesadmin:glasses';
let nextReqSeq = 1;

function nativeHandler() {
  if (typeof window === 'undefined') return null;
  const h = window.webkit?.messageHandlers?.wavesAdmin;
  return h && typeof h.postMessage === 'function' ? h : null;
}

export const isGlassesBridgeAvailable = () => Boolean(nativeHandler());

function requestNative(eventName, payload, timeoutMs = 20000) {
  const handler = nativeHandler();
  if (!handler) return Promise.resolve({ status: 'unavailable', message: 'Waves Admin iOS app is required for Meta glasses.' });
  const requestId = `wv-g-${Date.now()}-${nextReqSeq++}`;
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (detail) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      window.removeEventListener(eventName, onEvent);
      resolve(detail);
    };
    const onEvent = (ev) => {
      if (ev?.detail?.requestId === requestId) finish(ev.detail);
    };
    window.addEventListener(eventName, onEvent);
    timer = setTimeout(() => finish({ status: 'failed', message: 'Timed out waiting for Waves Admin glasses bridge.' }), timeoutMs);
    try {
      handler.postMessage({ ...payload, requestId });
    } catch (err) {
      finish({ status: 'failed', message: err?.message || 'Could not reach Waves Admin glasses bridge.' });
    }
  });
}

export async function checkGlassesCapability() {
  if (!nativeHandler()) return false;
  const res = await requestNative(CAPABILITIES_EVENT, { type: 'capabilities' }, 5000);
  return Array.isArray(res?.capabilities) && res.capabilities.includes('glasses');
}

export const getGlassesStatus = () => requestNative(GLASSES_EVENT, { type: 'glassesStatus' }, 6000);
export const pairGlasses = () => requestNative(GLASSES_EVENT, { type: 'glassesPair' }, 30000);
export const speakOnGlasses = (text, { privateOnly = true } = {}) => requestNative(GLASSES_EVENT, {
  type: 'glassesSpeak',
  text: String(text || ''),
  privateOnly: Boolean(privateOnly),
}, 6000);
export const stopGlassesSpeech = () => requestNative(GLASSES_EVENT, { type: 'glassesStopSpeaking' }, 4000);
export const startGlassesVoice = () => requestNative(GLASSES_EVENT, { type: 'glassesStartVoice' }, 10000);
export const stopGlassesVoice = () => requestNative(GLASSES_EVENT, { type: 'glassesStopVoice' }, 15000);
export const consumePendingGlassesVoiceCommand = () => requestNative(GLASSES_EVENT, { type: 'glassesConsumeVoiceCommand' }, 4000);
export const stopGlassesClip = () => requestNative(GLASSES_EVENT, { type: 'glassesStopClip' }, 25000);
export const setGlassesInCase = (inCase) => requestNative(GLASSES_EVENT, { type: 'glassesSetInCase', inCase: Boolean(inCase) }, 5000);
export const setGlassesActiveStop = ({ stopId = null, stopLabel = null } = {}) => requestNative(GLASSES_EVENT, { type: 'glassesSetActiveStop', stopId, stopLabel }, 5000);
export const clearGlassesLastSeen = () => requestNative(GLASSES_EVENT, { type: 'glassesClearLastSeen' }, 5000);

export function base64ToBlob(base64, contentType = 'audio/mp4') {
  if (!base64 || typeof base64 !== 'string') return null;
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: contentType });
}

export async function isGlassesMicAvailable() {
  if (!isGlassesBridgeAvailable()) return false;
  const st = await getGlassesStatus();
  if (st?.status !== 'ok' || !st.connected) return false;
  return st.glassesMicReady !== false;
}

/**
 * Starts native Bluetooth HFP voice recording through the paired Meta glasses mic
 * when connected. Returns a MediaRecorder-compatible handle ({ state, stop, abandon })
 * or null when glasses mic is unavailable so callers fall back to browser getUserMedia.
 */
export async function startNativeGlassesRecorder({ onComplete, onError }) {
  if (!(await isGlassesMicAvailable())) return null;
  let timedOutOrFailed = false;
  // Clean up any late-arriving native recording that started after our timeout.
  const lateCancelUnsub = subscribeGlassesEvents((ev) => {
    if (!timedOutOrFailed) return;
    if (ev?.event === 'deviceState' && ev.recordingVoice) {
      stopGlassesVoice().catch(() => {});
    } else if (ev?.event === 'voiceFinished') {
      lateCancelUnsub();
    }
  });
  const started = await startGlassesVoice();
  if (started?.status !== 'ok') {
    timedOutOrFailed = true;
    stopGlassesVoice().catch(() => {});
    setTimeout(() => lateCancelUnsub(), 15000);
    return null;
  }
  lateCancelUnsub();

  let settled = false;
  let state = 'recording';
  const unsub = subscribeGlassesEvents((ev) => {
    if (ev?.event !== 'voiceFinished' || settled) return;
    settled = true;
    state = 'inactive';
    unsub();
    if (ev.status === 'ok' && ev.dataBase64) {
      const blob = base64ToBlob(ev.dataBase64, ev.contentType || 'audio/mp4');
      onComplete?.(blob, Number(ev.durationSeconds) || 1);
    } else {
      onError?.(ev.message || 'Glasses voice recording stopped early.');
    }
  });

  const handle = {
    isNativeGlasses: true,
    get state() { return state; },
    stop() {
      if (settled) return;
      settled = true;
      state = 'inactive';
      unsub();
      stopGlassesVoice()
        .then((res) => {
          if (res?.status === 'ok' && res.dataBase64) {
            const blob = base64ToBlob(res.dataBase64, res.contentType || 'audio/mp4');
            handle.onstop?.(blob, Number(res.durationSeconds) || 1);
          } else {
            handle.onerror?.(res?.message || 'Could not save glasses voice clip.');
          }
        })
        .catch((err) => handle.onerror?.(err?.message || 'Could not save glasses voice clip.'));
    },
    abandon() {
      if (settled) return;
      settled = true;
      state = 'inactive';
      unsub();
      handle.onstop = null;
      handle.onerror = null;
      stopGlassesVoice().catch(() => {});
    },
    onstop: onComplete,
    onerror: onError,
  };
  return handle;
}

export async function startGlassesDictationSession({
  clip, slot, clipMaxMs, mountedRef, recorderRef, unguardRef,
  setNativeRecording, setListening, uploadClip, doneStarting, readToken, guardRecording, stopOnLoginChange, stopQuietly,
}) {
  if (!isGlassesBridgeAvailable()) return false;
  const finishNative = () => {
    unguardRef.current?.();
    recorderRef.current = null;
    if (mountedRef.current) { setNativeRecording(false); setListening(false); }
  };
  let nativeRec = null;
  try {
    nativeRec = await startNativeGlassesRecorder({
      onComplete: (blob, secs) => { finishNative(); uploadClip(blob, secs, clip); },
      onError: (msg) => { finishNative(); if (mountedRef.current) alert(`Dictation error: ${msg}`); },
    });
  } catch { return false; }
  if (!nativeRec) return false;
  const stopNative = () => stopQuietly(nativeRec);
  const unguard = (!mountedRef.current || slot.cancelled() || readToken() !== clip.token)
    ? null
    : guardRecording(stopNative, Math.min(clipMaxMs, 45000));
  if (!unguard) { nativeRec.abandon(); slot.release(); doneStarting(); return true; }
  const unwatchLogin = stopOnLoginChange(stopNative, () => readToken() === clip.token);
  unguardRef.current = () => { unguard(); unwatchLogin(); slot.release(); unguardRef.current = null; };
  recorderRef.current = nativeRec;
  doneStarting();
  setNativeRecording(true);
  setListening(true);
  return true;
}

export function captureGlassesPhoto() {
  return requestNative(GLASSES_EVENT, { type: 'glassesCapturePhoto' }, 65000);
}

export function startGlassesClip({ maxSeconds = 15, resolution = 'standard', backgroundSafeHEVC = false } = {}) {
  return requestNative(GLASSES_EVENT, {
    type: 'glassesStartClip',
    maxSeconds,
    resolution,
    backgroundSafeHEVC: Boolean(backgroundSafeHEVC),
  }, 65000);
}

export function subscribeGlassesEvents(listener) {
  if (typeof window === 'undefined' || typeof listener !== 'function') return () => {};
  const onEvent = (ev) => {
    if (ev?.detail && !ev.detail.requestId) listener(ev.detail);
  };
  window.addEventListener(GLASSES_EVENT, onEvent);
  return () => window.removeEventListener(GLASSES_EVENT, onEvent);
}
