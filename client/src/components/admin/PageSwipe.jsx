// admin-ui-standard: v1
// On a phone, a sideways finger opens the section beside the open one (owner 2026-12-24).
import { useCallback, useLayoutEffect, useRef } from 'react';
import useIsMobile from '../../hooks/useIsMobile';
import useSwipeSideways from '../../hooks/useSwipeSideways';

const SLIDE_MS = 180;
// A section whose code is still on its way: the open one comes back until it lands.
const GIVE_UP_MS = 1000;
const across = (x) => ({ transform: `translateX(${x}px)` });

// The page itself slides, so nothing is wrapped around it. `sections`: their keys, in the order of the tabs.
export default function PageSwipe({ sections, active, onSelect, disabled, children, ...page }) {
  const boxRef = useRef(null);
  const at = useRef(0); // where the page is, and the moves that hold it there
  const moves = useRef([]);
  const timer = useRef(0);
  const from = useRef(0); // the side the next section comes in from
  const isMobile = useIsMobile();
  const beside = (step) => sections[sections.indexOf(active) + step];

  // At rest nothing holds the page: a transform would hold every fixed part inside it.
  const rest = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = 0;
    moves.current.forEach((move) => move.cancel());
    moves.current = [];
    at.current = 0;
  }, []);
  // The tabs move the other way, so they stay where they are. Not with `style`: the themes have rules on it, so a phone
  // would work out every style on the page again at each move of the finger.
  const slide = useCallback((x, animated, then = rest) => {
    const before = moves.current;
    const ms = animated && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? SLIDE_MS : 0;
    moves.current = [[boxRef.current, 1], [boxRef.current.querySelector('.ui-workspace-command'), -1]]
      .filter(([part]) => part?.animate)
      .map(([part, way]) => part.animate([across(at.current * way), across(x * way)], { duration: ms, easing: 'ease-out', fill: 'both' }));
    before.forEach((move) => move.cancel());
    at.current = x;
    clearTimeout(timer.current);
    timer.current = animated ? setTimeout(then, ms) : 0;
  }, [rest]);

  useSwipeSideways(boxRef, {
    onTouch: () => {},
    // The visits slide to the next day and a map pans, so a touch there is theirs. So is one in a pop-up, and
    // while someone types the page stays: leaving it would drop what they wrote.
    ready: (target) => isMobile && !disabled && !timer.current
      && !target.closest('[data-own-swipe], [role="dialog"]') && !document.activeElement?.matches('input, textarea'),
    onDrag: (dx) => slide(beside(dx < 0 ? 1 : -1) ? dx : dx / 4, false),
    onEnd: (step) => {
      const next = step && beside(step);
      if (!next) { slide(0, true); return; }
      from.current = step;
      slide(-step * boxRef.current.clientWidth, true, () => { timer.current = setTimeout(rest, GIVE_UP_MS); });
      onSelect(next);
    },
  });

  // The next section starts one page over, at its top, and slides in.
  useLayoutEffect(() => {
    const step = from.current;
    if (!step) return;
    from.current = 0;
    document.getElementById('admin-main')?.scrollTo({ top: 0, behavior: 'instant' });
    at.current = step * boxRef.current.clientWidth;
    slide(0, true);
  }, [active, slide]);
  useLayoutEffect(() => rest, [rest]);

  return <div ref={boxRef} {...page}>{children}</div>;
}
