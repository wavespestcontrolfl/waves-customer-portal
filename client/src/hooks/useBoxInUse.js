import { useEffect, useRef, useState } from 'react';

// An iPhone sends the click a moment after the finger lifts.
const PRESS_SETTLE_MS = 250;

/**
 * Whether a box that shows its buttons only while in use (Waves AI, Messages) is in use.
 *
 * The box goes quiet when the operator presses outside it, once that press is
 * over: its lower rows fold then, and folding on the way down slid the page up
 * under the pointer, so the press missed its button. A scroll leaves it open.
 * Not on blur: an iPhone blurs the box on the way to its own buttons. The
 * dictation strip can sit outside the box (DictationButton portals it) and
 * still belongs to it; `alsoInside(target)` names anything else that does.
 */
export default function useBoxInUse(boxRef, alsoInside) {
  const [open, setOpen] = useState(false);
  const pressedOutsideRef = useRef(false);
  const foldTimerRef = useRef(null);
  const alsoInsideRef = useRef(alsoInside);
  alsoInsideRef.current = alsoInside;
  const stayOpen = () => { clearTimeout(foldTimerRef.current); pressedOutsideRef.current = false; setOpen(true); };
  // Keyboard users leave with Tab; a press outside is handled below. Safari never focuses a tapped button: focus
  // goes to the page frame around the box (`next` holds the box), and folding then took the button away before its click.
  const onBlur = (e) => {
    const next = e.relatedTarget;
    if (next && !e.currentTarget.contains(next) && !next.contains(e.currentTarget) && !pressedOutsideRef.current && !alsoInsideRef.current?.(next)) setOpen(false);
  };
  useEffect(() => {
    if (!open) return undefined;
    const onPress = (e) => {
      clearTimeout(foldTimerRef.current);
      pressedOutsideRef.current = !boxRef.current?.contains(e.target)
        && !e.target.closest?.('[data-focused-box-mic="true"]')
        && !alsoInsideRef.current?.(e.target);
    };
    const onRelease = () => {
      if (pressedOutsideRef.current) foldTimerRef.current = setTimeout(() => setOpen(false), PRESS_SETTLE_MS);
    };
    const onScroll = () => { pressedOutsideRef.current = false; };
    const listeners = [['pointerdown', onPress], ['pointerup', onRelease], ['pointercancel', onScroll]];
    listeners.forEach(([name, run]) => document.addEventListener(name, run, true));
    return () => {
      clearTimeout(foldTimerRef.current);
      pressedOutsideRef.current = false;
      listeners.forEach(([name, run]) => document.removeEventListener(name, run, true));
    };
  }, [open, boxRef]);
  return { open, setOpen, stayOpen, onBlur };
}
