// @vitest-environment jsdom
import React, { useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import PageSwipe from './PageSwipe';

const SECTIONS = ['board', 'schedule', 'truck'];
const opened = vi.fn();
const scrollTo = vi.fn();

function Page({ start = 'schedule', disabled }) {
  const [tab, setTab] = useState(start);
  return (
    <main id="admin-main">
      <PageSwipe sections={SECTIONS} active={tab} disabled={disabled} data-testid="page"
        onSelect={(next) => { opened(next); setTab(next); }}>
        <nav className="ui-workspace-command" aria-label="Tabs" />
        <p>Page words</p>
        <div data-own-swipe>Visits</div>
        <div role="dialog">Pop-up</div>
        <input aria-label="Search" />
      </PageSwipe>
    </main>
  );
}

const words = () => screen.getByText('Page words');
// Stands in for the browser's own `animate`: what each moving part is at, while a move holds it.
const held = new Map();
function animate(frames) {
  const move = { at: frames[1].transform, cancel: () => { if (held.get(this) === move) held.delete(this); } };
  held.set(this, move);
  return move;
}
const slides = () => held.size > 0;
const wait = (ms) => act(() => vi.advanceTimersByTime(ms));
const finger = (x) => ({ touches: [{ clientX: x, clientY: 300 }], cancelable: true });
// Puts a finger down, moves it by `dx` and lifts it. Says where the page and its tabs were under the finger, or null when
// the page did not follow.
function swipe(target, dx) {
  fireEvent.touchStart(target, finger(200));
  const followed = !fireEvent.touchMove(target, finger(200 + dx));
  const at = followed ? [screen.getByTestId('page'), screen.getByRole('navigation')].map((part) => held.get(part).at) : null;
  fireEvent.touchEnd(target, { touches: [] });
  return at;
}
const moved = (x) => [`translateX(${x}px)`, `translateX(${-x}px)`];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('innerWidth', 390);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(358);
  HTMLElement.prototype.scrollTo = scrollTo;
  HTMLElement.prototype.animate = animate;
});
afterEach(() => { cleanup(); held.clear(); delete HTMLElement.prototype.scrollTo; delete HTMLElement.prototype.animate; vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.clearAllMocks(); });

it('opens the next section on a left swipe and the one before on a right swipe, from its top', () => {
  render(<Page />);
  expect(swipe(words(), -150)).toEqual(moved(-150));
  expect(opened.mock.calls).toEqual([['truck']]);
  expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'instant' });
  expect(slides()).toBe(true);
  wait(180);
  expect(slides()).toBe(false);
  swipe(words(), 150);
  expect(opened.mock.calls).toEqual([['truck'], ['schedule']]);
});

it.each([['board', 160, 40], ['truck', -160, -40]])('gives only a little at the end of the row (%s)', (start, dx, at) => {
  render(<Page start={start} />);
  expect(swipe(words(), dx)).toEqual(moved(at));
  wait(180);
  expect(slides()).toBe(false);
  expect(opened).not.toHaveBeenCalled();
});

it('slides back after a short swipe', () => {
  render(<Page />);
  expect(swipe(words(), -30)).toEqual(moved(-30));
  wait(180);
  expect(slides()).toBe(false);
  expect(opened).not.toHaveBeenCalled();
});

it.each([
  ['the visits, which change the day', () => screen.getByText('Visits')],
  ['a pop-up', () => screen.getByRole('dialog')],
  ['a field', () => screen.getByLabelText('Search')],
])('leaves a swipe on %s alone', (_, target) => {
  render(<Page />);
  expect(swipe(target(), -150)).toBeNull();
  expect(opened).not.toHaveBeenCalled();
});

it('stays while someone is typing', () => {
  render(<Page />);
  screen.getByLabelText('Search').focus();
  expect(swipe(words(), -150)).toBeNull();
});

it('stays while the page is held, and on a computer', () => {
  const { unmount } = render(<Page disabled />);
  expect(swipe(words(), -150)).toBeNull();
  unmount();
  vi.stubGlobal('innerWidth', 1200);
  render(<Page />);
  expect(swipe(words(), -150)).toBeNull();
  expect(opened).not.toHaveBeenCalled();
});

it('comes back when the next section is slow, and slides that one in once it lands', () => {
  const props = { sections: SECTIONS, onSelect: opened, 'data-testid': 'page', children: <><nav className="ui-workspace-command" /><p>Page words</p></> };
  const { rerender } = render(<PageSwipe {...props} active="schedule" />);
  swipe(words(), -150);
  expect(opened.mock.calls).toEqual([['truck']]);
  wait(180);
  wait(1000);
  expect(slides()).toBe(false);
  rerender(<PageSwipe {...props} active="truck" />);
  expect(slides()).toBe(true);
  wait(180);
  expect(slides()).toBe(false);
});
