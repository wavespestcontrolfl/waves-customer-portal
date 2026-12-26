/**
 * Native bridge between Waves Admin web pages and ios/WavesPay GlassesBridge.
 * Safe no-op outside the Waves Admin iOS app.
 */
const CAPABILITIES_EVENT = 'wavesadmin:capabilities';
const GLASSES_EVENT = 'wavesadmin:glasses';
const MIC_READY_TTL_MS = 5 * 60 * 1000;
const MIC_READY_REFRESH_MS = 4 * 60 * 1000;
let nextReqSeq = 1;

let passiveState = {
  handler: null,
  glassesCap: null,
  capPromise: null,
  statusPromise: null,
  micReady: false,
  micReadyAt: 0,
  unsubEvents: null,
};

function nativeHandler() {
  if (typeof window === 'undefined') return null;
  const h = window.webkit?.messageHandlers?.wavesAdmin;
  return h && typeof h.postMessage === 'function' ? h : null;
}

function syncPassiveHandler() {
  const handler = nativeHandler();
  if (passiveState.handler === handler) return handler;
  passiveState.unsubEvents?.();
  passiveState = {
    handler,
    glassesCap: null,
    capPromise: null,
    statusPromise: null,
    micReady: false,
    micReadyAt: 0,
    unsubEvents: null,
  };
  return handler;
}

function updateMicReady(status, handler) {
  if (!status || passiveState.handler !== handler) return;
  if (status.connected !== undefined) {
    passiveState.micReady = Boolean(status.connected && status.glassesMicReady !== false);
    passiveState.micReadyAt = Date.now();
  } else if (status.glassesMicReady !== undefined) {
    passiveState.micReady = Boolean(status.glassesMicReady);
    passiveState.micReadyAt = Date.now();
  }
}

export const isGlassesBridgeAvailable = () => Boolean(nativeHandler());

function requestNative(eventName, payload, timeoutMs = 20000, onSettled = null) {
  const handler = nativeHandler();
  if (!handler) {
    const res = { status: 'unavailable', message: 'Waves Admin iOS app is required for Meta glasses.' };
    onSettled?.(res);
    return Promise.resolve(res);
  }
  const requestId = `wv-g-${Date.now()}-${nextReqSeq++}`;
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (detail) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      window.removeEventListener(eventName, onEvent);
      onSettled?.(detail);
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

function bindPassiveListeners(handler) {
  const unsubGlasses = subscribeGlassesEvents((ev) => {
    if (ev?.event === 'deviceState') updateMicReady(ev, handler);
  });
  const onResume = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    if (passiveState.handler === handler) warmGlassesCapability();
  };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onResume);
  if (typeof window !== 'undefined') window.addEventListener('focus', onResume);
  return () => {
    unsubGlasses();
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onResume);
    if (typeof window !== 'undefined') window.removeEventListener('focus', onResume);
  };
}

export async function checkGlassesCapability() {
  const handler = syncPassiveHandler();
  if (!handler) return false;
  if (passiveState.glassesCap !== null) return passiveState.glassesCap;
  if (passiveState.capPromise) return passiveState.capPromise;
  const promise = requestNative(CAPABILITIES_EVENT, { type: 'capabilities' }, 2000).then((res) => {
    const supported = Array.isArray(res?.capabilities) && res.capabilities.includes('glasses');
    if (passiveState.handler === handler) {
      passiveState.glassesCap = supported;
      passiveState.stopPhotos = supported && res.capabilities.includes('glassesStopPhotos');
      passiveState.commands = supported && res.capabilities.includes('glassesCommands');
      passiveState.alerts = supported && res.capabilities.includes('glassesAlerts');
      passiveState.capPromise = null;
      if (supported && !passiveState.unsubEvents) passiveState.unsubEvents = bindPassiveListeners(handler);
    }
    return supported;
  });
  passiveState.capPromise = promise;
  return promise;
}

/** App 1.12 and newer: a press of the glasses' button saves a photo to the visit on site. Known once checkGlassesCapability() has answered. */
export const pressSavesPhotoSync = () => Boolean(syncPassiveHandler() && passiveState.stopPhotos);

/** App 1.15 and newer: a hold of the glasses' button can be a command (wavesAdminGlassesPass.js). */
export const takesGlassesCommands = async () => Boolean(await checkGlassesCapability() && passiveState.commands);
export const handGlassesPass = (pass) => requestNative(GLASSES_EVENT, { type: 'glassesSetPass', pass }, 5000);

/** App 1.16 and newer: the switches of the Waves Vision alerts, saved on this iPhone. Without `alert` it only reads them.
 *  Null = an older app, no app, or no answer. */
export async function glassesAlerts(alert, on) {
  if (!await checkGlassesCapability() || !passiveState.alerts) return null;
  const answer = await requestNative(GLASSES_EVENT, { type: 'glassesAlerts', ...(alert ? { alert, on } : {}) }, 5000);
  return answer?.status === 'ok' ? answer.alerts : null;
}

export const getGlassesStatus = () => {
  const handler = syncPassiveHandler();
  return requestNative(GLASSES_EVENT, { type: 'glassesStatus' }, 6000, (res) => {
    if (passiveState.handler !== handler) return;
    if (res?.status === 'ok') updateMicReady(res, handler);
    else if (res?.status === 'failed' || res?.status === 'unavailable') {
      passiveState.micReady = false;
      passiveState.micReadyAt = Date.now();
    }
  });
};

/**
 * Background warm-up called outside mic taps so old Waves Admin apps (without the
 * 'glasses' capability) never block a phone dictation tap waiting on a bridge timeout.
 */
export function warmGlassesCapability() {
  const handler = syncPassiveHandler();
  if (!handler) return;
  const refreshStatus = () => {
    if (passiveState.handler !== handler || passiveState.statusPromise) return;
    if (passiveState.micReadyAt && Date.now() - passiveState.micReadyAt < MIC_READY_REFRESH_MS) return;
    passiveState.statusPromise = getGlassesStatus()
      .catch(() => {})
      .finally(() => { if (passiveState.handler === handler) passiveState.statusPromise = null; });
  };
  if (passiveState.glassesCap === true) { refreshStatus(); return; }
  if (passiveState.glassesCap === false) return;
  checkGlassesCapability().then((ok) => { if (ok) refreshStatus(); }).catch(() => {});
}

/**
 * Synchronous 0ms check for the mic tap hot path: true ONLY when native 'glasses'
 * capability was confirmed AND glasses were passively reported connected and ready.
 * Proactively refreshes in the background once past MIC_READY_REFRESH_MS or expired.
 */
export function isGlassesMicReadySync() {
  if (!syncPassiveHandler()) return false;
  if (passiveState.glassesCap !== true) return false;
  const age = passiveState.micReadyAt ? Date.now() - passiveState.micReadyAt : Infinity;
  if (age >= MIC_READY_REFRESH_MS) warmGlassesCapability();
  return passiveState.micReady && age < MIC_READY_TTL_MS;
}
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
export const setGlassesActiveStop = ({ stopId = null, stopLabel = null, staffId = null, customerId = null, isLastOfDay = false } = {}) => requestNative(GLASSES_EVENT, { type: 'glassesSetActiveStop', stopId, stopLabel, staffId, customerId, isLastOfDay }, 5000);
// App 1.12: while the photo window is on screen the page takes a press itself; else the app does.
export const setGlassesPhotoWindow = (open) => requestNative(GLASSES_EVENT, { type: 'glassesSetPhotoWindow', open: Boolean(open) }, 5000);
// App 1.14: the question opens the Meta AI app. The answer comes later, as `noteMicrophone` in the status.
export const allowGlassesNotes = () => requestNative(GLASSES_EVENT, { type: 'glassesAllowNotes' }, 5000);
export const listGlassesQueue = () => requestNative(GLASSES_EVENT, { type: 'glassesQueueList' }, 8000);
export const readGlassesQueueItem = (id) => requestNative(GLASSES_EVENT, { type: 'glassesQueueRead', id }, 20000);
export const markGlassesQueueItem = (id, status, error = '') => requestNative(GLASSES_EVENT, { type: 'glassesQueueMarkStatus', id, status, error }, 8000);
export const deleteGlassesQueueItem = (id) => requestNative(GLASSES_EVENT, { type: 'glassesQueueDelete', id }, 8000);
export const clearGlassesLastSeen = () => requestNative(GLASSES_EVENT, { type: 'glassesClearLastSeen' }, 5000);

export function base64ToBlob(base64, contentType = 'audio/mp4') {
  if (!base64 || typeof base64 !== 'string') return null;
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: contentType });
}

export async function isGlassesMicAvailable() {
  if (!(await checkGlassesCapability())) return false;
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
    const handler = syncPassiveHandler();
    if (passiveState.handler === handler) {
      passiveState.micReady = false;
      passiveState.micReadyAt = Date.now();
    }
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
  setNativeRecording, setListening, uploadClip, doneStarting, readToken, guardRecording, stopOnLoginChange, stopQuietly, onMicError,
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
      onError: (msg) => { finishNative(); onMicError(`Dictation error: ${msg}`); },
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
