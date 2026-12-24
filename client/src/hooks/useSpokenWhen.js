import { useCallback, useRef } from "react";
import { SPOKEN_WHEN_EVENT } from "../lib/voicePick";

/**
 * For a dropdown marked data-voice-pick="when", whose "Custom time" opens a time box: `apply(value)` puts a spoken
 * time (YYYY-MM-DDTHH:MM) in that box and returns the function that undoes it. Give the result to the dropdown's `ref`.
 */
export default function useSpokenWhen(apply) {
  const applyRef = useRef(apply);
  applyRef.current = apply;
  const stopRef = useRef(null);
  return useCallback((el) => {
    stopRef.current?.();
    stopRef.current = null;
    if (!el) return;
    const onSpoken = (event) => { event.detail.undo = applyRef.current(event.detail.value); };
    el.addEventListener(SPOKEN_WHEN_EVENT, onSpoken);
    stopRef.current = () => el.removeEventListener(SPOKEN_WHEN_EVENT, onSpoken);
  }, []);
}
