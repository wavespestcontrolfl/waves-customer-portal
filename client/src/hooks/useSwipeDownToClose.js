import { useEffect, useRef } from 'react';

export const SWIPE_CLOSE_PX = 80;
const SLOP_PX = 6;
const FLICK_MIN_PX = 30;
const FLICK_PX_PER_MS = 0.3;

// Closes a bottom sheet when it is pulled down far enough or flicked; a shorter pull springs back.
// A touch that starts while the sheet, or a list inside it, is scrolled down, or that goes up or sideways, stays an ordinary scroll.
// Listeners are native because React's touchmove is passive and could not stop the sheet from scrolling too.
function scrolledDown(target, panel) {
  for (let el = target; el; el = el.parentElement) {
    if (el.scrollTop > 0) return true;
    if (el === panel) return false;
  }
  return false;
}

export default function useSwipeDownToClose(panelRef, active, onClose) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const panel = panelRef.current;
    if (!active || !panel) return undefined;
    let start = null;
    let pulled = 0;

    const reset = () => {
      start = null;
      pulled = 0;
      panel.style.transition = '';
      panel.style.transform = '';
    };
    const onStart = (event) => {
      reset();
      if (event.touches.length !== 1 || scrolledDown(event.target, panel)) return;
      const { clientX, clientY } = event.touches[0];
      start = { x: clientX, y: clientY, at: event.timeStamp };
    };
    const onMove = (event) => {
      if (!start) return;
      if (event.touches.length !== 1) { reset(); return; }
      const dx = Math.abs(event.touches[0].clientX - start.x);
      const dy = event.touches[0].clientY - start.y;
      if (!pulled) {
        if (Math.max(dx, Math.abs(dy)) < SLOP_PX) return;
        if (dy <= dx || !event.cancelable) { start = null; return; }
      }
      event.preventDefault();
      pulled = Math.max(1, dy);
      panel.style.transition = 'none';
      panel.style.transform = `translateY(${pulled}px)`;
    };
    const onEnd = (event) => {
      if (!start) return;
      const flicked = pulled >= FLICK_MIN_PX && pulled / Math.max(1, event.timeStamp - start.at) >= FLICK_PX_PER_MS;
      const close = pulled >= SWIPE_CLOSE_PX || flicked;
      reset();
      if (close) onCloseRef.current();
    };

    panel.addEventListener('touchstart', onStart, { passive: true });
    panel.addEventListener('touchmove', onMove, { passive: false });
    panel.addEventListener('touchend', onEnd);
    panel.addEventListener('touchcancel', reset);
    return () => {
      panel.removeEventListener('touchstart', onStart);
      panel.removeEventListener('touchmove', onMove);
      panel.removeEventListener('touchend', onEnd);
      panel.removeEventListener('touchcancel', reset);
      reset();
    };
  }, [panelRef, active]);
}
