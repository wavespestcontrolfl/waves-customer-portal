// Where a control drawn over a text box (its mic, its recording bar) has to live
// to scroll with the box. `position: fixed` plus a scroll listener is always a
// frame late, so the control hopped while a phone scrolled (owner 2026-12-22).
// Placed inside the box's own scrolling area, the browser moves both together.

const MARK = 'data-box-area';

function holdsAbsolute(style) {
  return /relative|absolute|fixed|sticky/.test(style.position) || [style.transform, style.filter, style.perspective].some((value) => value && value !== 'none');
}

const clips = (value) => Boolean(value) && value !== 'visible';

/**
 * The nearest ancestor an absolute control can sit in and still scroll with
 * `el`. The box's own parent becomes one (release undoes it) when the page has
 * none inside the scrolling area. `clippers` are the ancestors that cut off
 * what sticks out of them.
 */
export function boxArea(el) {
  let area = null;
  let parent = null;
  const clippers = [];
  for (let node = el.parentElement; node && node !== document.documentElement; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.display === 'contents') continue;
    if (!parent) parent = node;
    if (!area && holdsAbsolute(style)) area = node;
    if (clips(style.overflowX) || clips(style.overflowY)) {
      clippers.push(node);
      if (/auto|scroll/.test(`${style.overflowX} ${style.overflowY}`)) break;
    }
  }
  if (area || !parent) return { area: area || document.body, clippers, release: () => {} };
  parent.setAttribute(MARK, 'true');
  return { area: parent, clippers, release: () => parent.removeAttribute(MARK) };
}

/** A window position ({ top, left }) as a position inside `area`. It does not change while the area scrolls. */
export function insideArea(area, { top, left }) {
  const rect = area.getBoundingClientRect();
  return {
    top: top - rect.top - area.clientTop + area.scrollTop,
    left: left - rect.left - area.clientLeft + area.scrollLeft,
  };
}

/** True when nothing around the box would cut off { left, top, width, height }. The scrolling area itself may, above and below. */
export function fitsUncut(clippers, { left, top, width, height }) {
  return clippers.every((node, at) => {
    const rect = node.getBoundingClientRect();
    if (left < rect.left || left + width > rect.right) return false;
    const scroller = at === clippers.length - 1 && /auto|scroll/.test(getComputedStyle(node).overflowY);
    return scroller || (top >= rect.top && top + height <= rect.bottom);
  });
}

/** Runs `update` once scrolling has rested. While it moves, the control rides with its box and needs nothing. */
export function onScrollRest(update, waitMs = 120) {
  let timer = null;
  const run = () => { timer = null; update(); };
  return {
    moved: () => { clearTimeout(timer); timer = setTimeout(run, waitMs); },
    moving: () => timer !== null,
    stop: () => clearTimeout(timer),
  };
}

// The page's bars either live outside the scrolling area or are pinned inside it.
function isPinnedOver(over, area) {
  for (let node = over; node && !node.contains(area); node = node.parentElement) {
    if (/fixed|sticky/.test(getComputedStyle(node).position)) return true;
  }
  return false;
}

/** True when a bar of the page, such as the phone's tabs, lies over { left, top, width, height }. Our own mic and bar do not count. */
export function isCovered({ area, clippers }, { left, top, width, height }) {
  if (typeof document.elementsFromPoint !== 'function') return false;
  const scroller = clippers.at(-1) || document.body;
  const xs = [left + 4, left + width - 4];
  const ys = [top + 4, top + height - 4];
  return xs.some((x) => ys.some((y) => {
    const over = document.elementsFromPoint(x, y).find((el) => !el.closest('[data-focused-box-mic]'));
    return Boolean(over) && (!scroller.contains(over) || isPinnedOver(over, area));
  }));
}
