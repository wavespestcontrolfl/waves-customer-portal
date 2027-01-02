// client/src/components/lawn/useAutoLawnComparison.js
//
// Owner ruling 2026-12-18 ("every visit"): when a tech skips the arrival
// Pre-spray photo check and adds the photos inside Complete
// service, automatically run a non-blocking background Gemini 4 Neon
// comparison against last visit's light-matched photos after a brief settle
// window so a 3rd Problem spot photo or slot tweak is included cleanly.
// Serializes /assess requests so an obsolete comparison never races a newer
// photo set or Confirm.
import { useCallback, useEffect, useRef } from "react";

// Counted from the last photo (owner 2027-01-02: 2 seconds instead of 8, so the
// reading is further along at Confirm; a late photo can cost a second reading).
export const AUTO_COMPARE_DELAY_MS = 2000;

function photoSetSignature(photos = []) {
  if (!Array.isArray(photos) || !photos.length) return "";
  return photos
    .map((p) => `${p?.name || ""}:${p?.zone || ""}:${p?.labelKey || ""}:${String(p?.data || "").length}`)
    .join("|");
}

function isValidAssessResponse(response) {
  return Boolean(response && response.success !== false && response.assessment && response.assessment.id);
}

function executeSerializedAssess(priorPromise, expectedSig, latestRef, mountedRef, currentSigRef) {
  const run = () => {
    const fresh = latestRef.current;
    if (!mountedRef.current || !fresh.enabled || currentSigRef.current !== expectedSig) return Promise.resolve(null);
    const captured = [...fresh.photos];
    return fresh.postAssess(captured, { preSpray: true }).then((response) => {
      const valid = isValidAssessResponse(response);
      if (valid && mountedRef.current && currentSigRef.current === expectedSig) fresh.onResolved?.(response, captured);
      return valid ? { response, captured } : null;
    });
  };
  return priorPromise ? priorPromise.catch(() => null).then(run) : run();
}

export default function useAutoLawnComparison({ active, service, photos, postAssess, onResolved }) {
  const enabled = Boolean(active?.compact && !active?.hasResult && !active?.confirmed && active?.photosReady && !active?.confirming && !active?.disabled);
  const timerRef = useRef(null);
  const inFlightRef = useRef(null);
  const attemptedSigRef = useRef("");
  const currentSigRef = useRef("");
  const mountedRef = useRef(true);
  const latestRef = useRef({ enabled, service, photos, postAssess, onResolved });
  latestRef.current = { enabled, service, photos, postAssess, onResolved };

  const rawSig = photoSetSignature(photos);
  const sig = enabled ? rawSig : "";
  currentSigRef.current = rawSig;

  const clearTimer = useCallback(() => {
    if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
  }, []);

  const startComparison = useCallback((expectedSig) => {
    clearTimer();
    const snap = latestRef.current;
    if (!snap.service?.id || !snap.service?.customerId || !expectedSig || typeof snap.postAssess !== "function") return null;
    if (inFlightRef.current?.sig === expectedSig) return inFlightRef.current.promise;
    const priorPromise = inFlightRef.current?.promise || null;
    attemptedSigRef.current = expectedSig;
    const promise = executeSerializedAssess(priorPromise, expectedSig, latestRef, mountedRef, currentSigRef)
      .catch(() => null)
      .finally(() => { if (inFlightRef.current?.promise === promise) inFlightRef.current = null; });
    inFlightRef.current = { sig: expectedSig, promise };
    return promise;
  }, [clearTimer]);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; clearTimer(); };
  }, [clearTimer]);

  useEffect(() => {
    attemptedSigRef.current = "";
    inFlightRef.current = null;
    clearTimer();
  }, [service?.id, clearTimer]);

  useEffect(() => {
    clearTimer();
    if (!enabled || !sig) return undefined;
    if (attemptedSigRef.current === sig || inFlightRef.current?.sig === sig) return undefined;
    timerRef.current = setTimeout(() => { timerRef.current = null; void startComparison(sig); }, AUTO_COMPARE_DELAY_MS);
    return clearTimer;
  }, [enabled, sig, clearTimer, startComparison]);

  const awaitMatchingInFlight = useCallback(async () => {
    clearTimer();
    const activeCall = inFlightRef.current;
    if (!activeCall) return null;
    const outcome = await activeCall.promise;
    return activeCall.sig === currentSigRef.current ? outcome : null;
  }, [clearTimer]);

  return { cancelPending: clearTimer, awaitMatchingInFlight };
}
