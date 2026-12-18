// client/src/components/lawn/useAutoLawnComparison.js
//
// Owner ruling 2026-12-18 ("every visit"): when a tech skips the arrival
// Pre-spray photo check and adds Front + Close-up photos inside Complete
// service, automatically run a non-blocking background Gemini 4 Neon
// comparison against last visit's light-matched photos after a brief settle
// window so a 3rd Problem spot photo or slot tweak is included cleanly.
// Reuses the in-flight promise if the tech taps Confirm while it is running.
import { useCallback, useEffect, useRef, useState } from "react";
import { photoSetSignature } from "./lawnAssessmentDraft";

export const AUTO_COMPARE_DELAY_MS = 3000;

export default function useAutoLawnComparison({ active, service, photos, postAssess, onResolved }) {
  const enabled = Boolean(active?.compact && !active?.hasResult && !active?.confirmed && active?.photosReady && !active?.confirming && !active?.disabled);
  const [status, setStatus] = useState("idle"); // idle | pending | running | failed
  const timerRef = useRef(null);
  const inFlightRef = useRef(null);
  const attemptedSigRef = useRef("");
  const currentSigRef = useRef("");
  const mountedRef = useRef(true);
  const latestRef = useRef({ service, photos, postAssess, onResolved });
  latestRef.current = { service, photos, postAssess, onResolved };

  const sig = enabled ? photoSetSignature(photos) : "";
  currentSigRef.current = sig;

  const clearTimer = useCallback(() => {
    if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
  }, []);

  const cancelPending = useCallback(() => {
    clearTimer();
    setStatus((prev) => (prev === "pending" ? "idle" : prev));
  }, [clearTimer]);

  const startComparison = useCallback((expectedSig) => {
    clearTimer();
    const snap = latestRef.current;
    if (!snap.service?.id || !snap.service?.customerId || !expectedSig || typeof snap.postAssess !== "function") return null;
    if (inFlightRef.current?.sig === expectedSig) return inFlightRef.current.promise;
    attemptedSigRef.current = expectedSig;
    const captured = [...snap.photos];
    setStatus("running");
    const promise = snap.postAssess(captured, { preSpray: true })
      .then((response) => {
        if (!response || response.success === false || !response.assessment?.id) return null;
        if (mountedRef.current && currentSigRef.current === expectedSig) {
          latestRef.current.onResolved?.(response, captured);
          setStatus("idle");
        }
        return { response, captured };
      })
      .catch(() => {
        if (mountedRef.current && currentSigRef.current === expectedSig) setStatus("failed");
        return null;
      })
      .finally(() => { if (inFlightRef.current?.sig === expectedSig) inFlightRef.current = null; });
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
    setStatus("idle");
  }, [service?.id, clearTimer]);

  useEffect(() => {
    clearTimer();
    if (!enabled || !sig) { if (!inFlightRef.current) setStatus("idle"); return undefined; }
    if (attemptedSigRef.current === sig || inFlightRef.current?.sig === sig) return undefined;
    setStatus("pending");
    timerRef.current = setTimeout(() => { timerRef.current = null; void startComparison(sig); }, AUTO_COMPARE_DELAY_MS);
    return clearTimer;
  }, [enabled, sig, clearTimer, startComparison]);

  const runNow = useCallback(() => { if (enabled && sig) void startComparison(sig); }, [enabled, sig, startComparison]);
  const awaitMatchingInFlight = useCallback(async () => {
    clearTimer();
    const active = inFlightRef.current;
    return active && active.sig === currentSigRef.current ? active.promise : null;
  }, [clearTimer]);

  return { status, runNow, cancelPending, awaitMatchingInFlight };
}
