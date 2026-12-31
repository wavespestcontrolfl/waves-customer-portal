import { useEffect, useRef } from 'react';

const spread = ([a, b]) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
const middle = ([a, b]) => ({ x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 });

// Puts `spot`, a share of the sheet's size, back under the fingers. What scrolls up and down may be a box around the frame.
function follow(box, dialog, sheet, spot, at) {
  const rect = sheet.getBoundingClientRect();
  box.scrollLeft += rect.left + spot.x * rect.width - at.x;
  for (let scroller = box; scroller !== dialog; scroller = scroller.parentElement) {
    const now = sheet.getBoundingClientRect();
    scroller.scrollTop += now.top + spot.y * now.height - at.y;
  }
}

/**
 * Two fingers enlarge a document inside its dialog, not the whole app, which iOS closes for the memory that takes.
 * `frame` scrolls and `sheet` lies in it, `zoom` times as wide, from 1 to `most`. `onZoom` gets the size once the fingers lift.
 * Listeners are native: React's touchmove is passive and could not stop the app from growing too.
 */
export default function usePinch({ frame, sheet, zoom, most, onZoom }) {
  const live = useRef(null);
  live.current = { zoom, most, onZoom };
  useEffect(() => {
    const box = frame.current;
    const dialog = box.closest('[role="dialog"]');
    let start = null;
    const down = ({ touches }) => {
      if (touches.length !== 2) return;
      const at = middle(touches);
      const rect = sheet.current.getBoundingClientRect();
      start = { spread: spread(touches), zoom: live.current.zoom, now: live.current.zoom, spot: { x: (at.x - rect.left) / rect.width, y: (at.y - rect.top) / rect.height } };
    };
    const move = (event) => {
      if (!start || event.touches.length !== 2) return;
      event.preventDefault();
      start.now = Math.min(live.current.most, Math.max(1, start.zoom * (spread(event.touches) / start.spread)));
      sheet.current.style.width = `${start.now * 100}%`;
      follow(box, dialog, sheet.current, start.spot, middle(event.touches));
    };
    const up = () => { if (start) live.current.onZoom(start.now); start = null; };
    const still = (event) => event.preventDefault();
    box.addEventListener('touchstart', down, { passive: true });
    box.addEventListener('touchmove', move, { passive: false });
    box.addEventListener('touchend', up);
    box.addEventListener('touchcancel', up);
    dialog.addEventListener('gesturestart', still);
    return () => {
      box.removeEventListener('touchstart', down);
      box.removeEventListener('touchmove', move);
      box.removeEventListener('touchend', up);
      box.removeEventListener('touchcancel', up);
      dialog.removeEventListener('gesturestart', still);
    };
  }, [frame, sheet]);
}
