import { useEffect, useRef } from 'react';

const SLOP_PX = 10;
const FLICK_MIN_PX = 40;
const FLICK_PX_PER_MS = 0.4;
// An iPhone's own back swipe starts at the edge of the screen.
const EDGE_PX = 20;

// A row that slides sideways, and a field, keep their own touch. A part of such a row marked `data-page-swipe` gives it to the page.
function keepsItsTouch(target, box) {
  if (target.closest('input, textarea, select, [contenteditable="true"]')) return true;
  for (let el = target; el && el !== box; el = el.parentElement) {
    if (el.hasAttribute('data-page-swipe')) return false;
    if (el.scrollWidth > el.clientWidth && /auto|scroll/.test(getComputedStyle(el).overflowX)) return true;
  }
  return false;
}

// `onDrag(dx)` follows a sideways finger; `onEnd(step)` says where it was let go: 1 (left, next), -1 (right, previous) or 0 (stay).
// A touch that goes up or down first stays an ordinary scroll. `onTouch()` hears every touch on
// the page; `ready(target)` is asked at each one that starts in the box.
// Listeners are native: React's touchmove is passive and could not stop the page from scrolling too. The start is
// heard on the document, before React, because a list held until it is fresh swallows presses there.
export default function useSwipeSideways(boxRef, handlers) {
  const live = useRef(handlers);
  live.current = handlers;

  useEffect(() => {
    const box = boxRef.current;
    if (!box) return undefined;
    let start = null;
    let dragging = false;
    let dx = 0;

    const finish = (step) => {
      const moved = dragging;
      start = null;
      dragging = false;
      if (moved) live.current.onEnd(step);
    };
    const onStart = (event) => {
      finish(0);
      live.current.onTouch();
      if (!box.contains(event.target) || event.touches.length !== 1 || !live.current.ready(event.target)) return;
      const { clientX, clientY } = event.touches[0];
      if (clientX < EDGE_PX || clientX > window.innerWidth - EDGE_PX || keepsItsTouch(event.target, box)) return;
      start = { x: clientX, y: clientY, at: event.timeStamp };
    };
    const onMove = (event) => {
      if (!start) return;
      if (event.touches.length !== 1) { finish(0); return; }
      dx = event.touches[0].clientX - start.x;
      const dy = Math.abs(event.touches[0].clientY - start.y);
      if (!dragging) {
        if (Math.max(Math.abs(dx), dy) < SLOP_PX) return;
        if (Math.abs(dx) <= dy || !event.cancelable) { start = null; return; }
        dragging = true;
      }
      event.preventDefault();
      live.current.onDrag(dx);
    };
    const onEnd = (event) => {
      if (!start) return;
      const far = Math.abs(dx);
      const flicked = far >= FLICK_MIN_PX && far / Math.max(1, event.timeStamp - start.at) >= FLICK_PX_PER_MS;
      finish(flicked || far >= box.clientWidth / 3 ? -Math.sign(dx) : 0);
    };
    const onCancel = () => finish(0);

    document.addEventListener('touchstart', onStart, { capture: true, passive: true });
    box.addEventListener('touchmove', onMove, { passive: false });
    box.addEventListener('touchend', onEnd);
    box.addEventListener('touchcancel', onCancel);
    return () => {
      document.removeEventListener('touchstart', onStart, { capture: true });
      box.removeEventListener('touchmove', onMove);
      box.removeEventListener('touchend', onEnd);
      box.removeEventListener('touchcancel', onCancel);
    };
  }, [boxRef]);
}
