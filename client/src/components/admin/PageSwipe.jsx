// admin-ui-standard: v1
// On a phone, a sideways finger opens the section beside the open one (owner 2026-12-24).
import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef } from 'react';
import useIsMobile from '../../hooks/useIsMobile';
import useSwipeSideways from '../../hooks/useSwipeSideways';
import { hasLeaveGuards } from '../../lib/navigation-guard';

const SLIDE_MS = 180;
// A section whose code is still on its way: the open one comes back until it lands.
const GIVE_UP_MS = 1000;
const across = (x) => ({ transform: `translateX(${x}px)` });
const SwipeContext = createContext(null);

// Around a page that stays loaded while another is open: only the open one may add its row to the swipe.
export function SwipeScope({ open, children }) {
  const page = useContext(SwipeContext);
  return <SwipeContext.Provider value={open ? page : null}>{children}</SwipeContext.Provider>;
}

// Opens what is `step` places from the open one. A screen that is not in the row has nothing beside it.
function beside({ sections, active, onSelect }, step) {
  const at = sections.indexOf(active);
  const next = at >= 0 && sections[at + step];
  return next ? () => onSelect(next) : null;
}

// For a page with a second row of its own: a swipe goes through `sections` first, then on to the next page. `held`: a swipe
// does nothing. Null when the page has no row to swipe, or is hidden.
export function useSwipeRow(row) {
  const page = useContext(SwipeContext);
  useLayoutEffect(() => {
    if (!page || !row) return undefined;
    page.row.current = row;
    return () => { page.row.current = null; };
  });
  const active = row?.active;
  useLayoutEffect(() => page?.arrive(), [page, active]);
}
// A record is open, or a choice is not saved: a swipe does nothing.
export function useSwipeHold(held) {
  useSwipeRow(held ? { held } : null);
}

// Spread on an open form inside a page: while it is there, a swipe does nothing, so what is in it is not dropped.
export const swipeHold = (held) => (held ? { 'data-swipe-hold': '' } : null);

// The page itself slides, so nothing is wrapped around it. `sections`: their keys, in the order of the tabs.
export default function PageSwipe({ sections, active, onSelect, disabled, children, ...page }) {
  const boxRef = useRef(null);
  const at = useRef(0); // where the page is, and the moves that hold it there
  const moves = useRef([]);
  const timer = useRef(0);
  const from = useRef(0); // the side the next section comes in from
  const row = useRef(null); // the open page's own second row (useSwipeRow)
  const isMobile = useIsMobile();
  const opener = (step) => (row.current?.sections && beside(row.current, step)) || beside({ sections, active, onSelect }, step);

  // At rest nothing holds the page: a transform would hold every fixed part inside it.
  const rest = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = 0;
    moves.current.forEach((move) => move.cancel());
    moves.current = [];
    at.current = 0;
  }, []);
  // The tabs, and a part marked `data-swipe-still`, move the other way, so they stay where they are. Not with `style`: the themes have rules on it, so a phone
  // would work out every style on the page again at each move of the finger.
  const slide = useCallback((x, animated, then = rest) => {
    const before = moves.current;
    const ms = animated && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? SLIDE_MS : 0;
    const still = [...boxRef.current.querySelectorAll('.ui-workspace-command, [data-swipe-still]')].filter((part) => !part.closest('[hidden]'));
    moves.current = [[boxRef.current, 1], ...still.map((part) => [part, -1])]
      .filter(([part]) => part.animate)
      .map(([part, way]) => part.animate([across(at.current * way), across(x * way)], { duration: ms, easing: 'ease-out', fill: 'both' }));
    before.forEach((move) => move.cancel());
    at.current = x;
    clearTimeout(timer.current);
    timer.current = animated ? setTimeout(then, ms) : 0;
  }, [rest]);

  useSwipeSideways(boxRef, {
    onTouch: () => {},
    // The visits slide to the next day and a map pans, so a touch there is theirs. So is one in a pop-up, and
    // while someone types, or has work that is not saved, the page stays: leaving it would drop what they wrote.
    // The page may itself stand in a pop-up, as a customer record does over Schedule.
    ready: (target) => isMobile && !disabled && !row.current?.held && !timer.current && !hasLeaveGuards()
      && !boxRef.current.querySelector('[data-swipe-hold]')
      && !boxRef.current.contains(target.closest('[data-own-swipe], [role="dialog"]')) && !document.activeElement?.matches('input, textarea'),
    onDrag: (dx) => slide(opener(dx < 0 ? 1 : -1) ? dx : dx / 4, false),
    onEnd: (step) => {
      const open = step && opener(step);
      if (!open) { slide(0, true); return; }
      from.current = step;
      slide(-step * boxRef.current.clientWidth, true, () => { timer.current = setTimeout(rest, GIVE_UP_MS); });
      open();
    },
  });

  // The next section starts one page over, at its top, and slides in.
  const arrive = useCallback(() => {
    const step = from.current;
    if (!step) return;
    from.current = 0;
    boxRef.current.closest('#admin-main')?.scrollTo({ top: 0, behavior: 'instant' });
    at.current = step * boxRef.current.clientWidth;
    slide(0, true);
  }, [slide]);
  useLayoutEffect(arrive, [active, arrive]);
  useLayoutEffect(() => rest, [rest]);

  const context = useMemo(() => ({ row, arrive }), [arrive]);
  return <SwipeContext.Provider value={context}><div ref={boxRef} {...page}>{children}</div></SwipeContext.Provider>;
}
