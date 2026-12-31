// @vitest-environment jsdom
import React, { useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import PageSwipe, { SwipeScope, swipeHold, useSwipeRow } from './PageSwipe';
import { MemoryRouter } from 'react-router-dom';
import { StaffInboxPane } from './StaffChatInbox';
import AdminCommandHeader from './AdminCommandHeader';
import { Switch, SwitchRow } from '../ui';
import { FieldSwitchRow } from '../tech/FieldSwitch';
import { registerLeaveGuard } from '../../lib/navigation-guard';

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

it('opens nothing from a screen that is not one of the tabs', () => {
  render(<Page start="new-estimate" />);
  swipe(words(), -150);
  swipe(words(), 150);
  expect(opened).not.toHaveBeenCalled();
});

it('stays while the page holds work that is not saved', () => {
  const release = registerLeaveGuard(() => true);
  render(<Page />);
  expect(swipe(words(), -150)).toBeNull();
  release();
  expect(swipe(words(), -150)).toEqual(moved(-150));
});

it('holds the open tab row still, not one on a hidden page, and every part marked to stay', () => {
  render(
    <PageSwipe sections={SECTIONS} active="schedule" onSelect={opened} data-testid="page">
      <div hidden><nav className="ui-workspace-command" data-testid="hidden-tabs" /></div>
      <nav className="ui-workspace-command" data-testid="tabs" />
      <div data-swipe-still data-testid="lists" />
      <p>Page words</p>
    </PageSwipe>,
  );
  fireEvent.touchStart(words(), finger(200));
  fireEvent.touchMove(words(), finger(160));
  expect(['page', 'tabs', 'lists'].map((id) => held.get(screen.getByTestId(id)).at)).toEqual([-40, 40, 40].map((x) => `translateX(${x}px)`));
  expect(held.has(screen.getByTestId('hidden-tabs'))).toBe(false);
});

function Texts({ chatOpen }) {
  const [list, setList] = useState('all');
  useSwipeRow({ sections: ['all', 'spam'], active: list, onSelect: setList, held: chatOpen });
  return <p>{`Texts ${list}`}</p>;
}
function Messages({ chatOpen }) {
  const [tab, setTab] = useState('texts');
  return (
    <PageSwipe sections={['texts', 'calls']} active={tab} onSelect={setTab} data-testid="page">
      <div hidden={tab !== 'texts'}><SwipeScope open={tab === 'texts'}><Texts chatOpen={chatOpen} /></SwipeScope></div>
      {tab === 'calls' && <p>Calls</p>}
    </PageSwipe>
  );
}

it('goes through the second row of a page, then on to the next page', () => {
  render(<Messages />);
  const swipePage = (dx) => {
    fireEvent.touchStart(screen.getByTestId('page'), finger(200));
    fireEvent.touchMove(screen.getByTestId('page'), finger(200 + dx));
    fireEvent.touchEnd(screen.getByTestId('page'), { touches: [] });
  };
  swipePage(-150);
  expect(screen.getByText('Texts spam')).toBeTruthy();
  expect(screen.queryByText('Calls')).toBeNull();
  expect(slides()).toBe(true); // the list that opened slides in
  wait(180);
  expect(slides()).toBe(false);
  swipePage(-150);
  expect(screen.getByText('Calls')).toBeTruthy();
  wait(180);
  swipePage(150); // Texts stayed loaded, and its lists no longer take the swipe
  expect(screen.queryByText('Calls')).toBeNull();
  expect(screen.getByText('Texts spam')).toBeTruthy();
});

it('does nothing while a chat is open', () => {
  render(<Messages chatOpen />);
  fireEvent.touchStart(screen.getByTestId('page'), finger(200));
  expect(fireEvent.touchMove(screen.getByTestId('page'), finger(50))).toBe(true);
  expect(slides()).toBe(false);
});

it('does nothing while a technician chat is open, and swipes again once it closes', () => {
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
  const page = (openId) => (
    <MemoryRouter>
      <PageSwipe sections={['texts', 'calls']} active="texts" onSelect={opened} data-testid="page">
        <StaffInboxPane chat={{ openId, active: true, close: vi.fn() }} dictation={{}}><Texts /></StaffInboxPane>
      </PageSwipe>
    </MemoryRouter>
  );
  const follows = () => {
    fireEvent.touchStart(screen.getByTestId('page'), finger(200));
    return !fireEvent.touchMove(screen.getByTestId('page'), finger(50));
  };
  const { rerender } = render(page('tech-1'));
  expect(screen.queryByText('Texts all')).toBeNull();
  expect(follows()).toBe(false);
  rerender(page(''));
  expect(follows()).toBe(true);
});

it('slides inside a pop-up, leaves the page behind it where it was, and stays while a form in it is open', () => {
  const popup = (form) => (
    <>
      <main id="admin-main">Behind</main>
      <div role="dialog">
        <PageSwipe sections={['summary', 'billing']} active="summary" onSelect={opened} data-testid="page"><form {...swipeHold(form)} /></PageSwipe>
      </div>
    </>
  );
  const swipePage = () => {
    fireEvent.touchStart(screen.getByTestId('page'), finger(200));
    fireEvent.touchMove(screen.getByTestId('page'), finger(50));
    fireEvent.touchEnd(screen.getByTestId('page'), { touches: [] });
  };
  const { rerender } = render(popup(true));
  swipePage();
  expect(opened).not.toHaveBeenCalled();
  rerender(popup(false));
  swipePage();
  expect(opened).toHaveBeenCalledWith('billing');
  expect(scrollTo).not.toHaveBeenCalled();
});

function Tabbed({ start = 'one', children }) {
  const [tab, setTab] = useState(start);
  const [part, setPart] = useState('a');
  const rows = { one: [], two: ['a', 'b'], three: [] };
  return (
    <main id="admin-main">
      <div data-testid="page">
        <AdminCommandHeader swipe title="Things" sections={Object.keys(rows).map((key) => ({ key, label: key }))} activeKey={tab}
          onSectionChange={(key) => { opened(key); setTab(key); setPart('a'); }}
          secondarySections={rows[tab].map((key) => ({ key, label: key }))} secondaryActiveKey={part} onSecondaryChange={(key) => { opened(key); setPart(key); }} />
        <p>Page words</p>
        {children}
      </div>
      <p>Room under a short page</p>
    </main>
  );
}
const go = (dx, target = words()) => {
  fireEvent.touchStart(target, finger(200));
  fireEvent.touchMove(target, finger(200 + dx));
  fireEvent.touchEnd(target, { touches: [] });
  wait(200);
};
const went = () => opened.mock.calls.map(([key]) => key);

it('swipes a page from its shared header, through the second row and on, also from the room under a short page', () => {
  render(<Tabbed />);
  go(-150, screen.getByText('Room under a short page'));
  go(-150);
  go(-150);
  go(150);
  expect(went()).toEqual(['two', 'b', 'three', 'two']);
});

it('leaves a header without `swipe` alone', () => {
  render(<div><AdminCommandHeader title="Things" sections={[{ key: 'one', label: 'one' }, { key: 'two', label: 'two' }]} activeKey="one" onSectionChange={opened} /><p>Page words</p></div>);
  go(-150);
  expect(opened).not.toHaveBeenCalled();
});

it.each([
  ['typed words', <textarea key="f" aria-label="field" />, (field) => { fireEvent.focusIn(field); fireEvent.input(field, { target: { value: 'Hello' } }); }, (field) => fireEvent.input(field, { target: { value: '' } })],
  ['a tick', <input key="f" type="checkbox" aria-label="field" />, (field) => fireEvent.click(field), (field) => fireEvent.click(field)],
  ['a pick', <select key="f" aria-label="field"><option>A</option><option>B</option></select>, (field) => { fireEvent.focusIn(field); fireEvent.change(field, { target: { value: 'B' } }); }, (field) => fireEvent.change(field, { target: { value: 'A' } })],
  ['words from the mic beside it', <div key="f"><button type="button" className="ui-mic">Mic</button><textarea aria-label="field" /></div>, (field) => { fireEvent.click(screen.getByText('Mic')); field.value = 'Said'; }, (field) => { field.value = ''; }],
])('keeps %s: the page stays until it is gone', (_what, form, put, undo) => {
  render(<Tabbed>{form}</Tabbed>);
  put(screen.getByLabelText('field'));
  go(-150);
  expect(opened).not.toHaveBeenCalled();
  undo(screen.getByLabelText('field'));
  go(-150);
  expect(went()).toEqual(['two']);
});

it('does not take a search or a filter for work', () => {
  render(<Tabbed><input type="search" aria-label="search" /><div data-swipe-free><select aria-label="filter"><option>A</option><option>B</option></select></div></Tabbed>);
  fireEvent.input(screen.getByLabelText('search'), { target: { value: 'Avery' } });
  fireEvent.change(screen.getByLabelText('filter'), { target: { value: 'B' } });
  go(-150);
  expect(went()).toEqual(['two']);
});

it.each([[true, ['b', 'truck']], [false, ['truck']]])('adds the second row of a header to a page that swipes already (swipe: %s)', (swipe, expected) => {
  function Hub() {
    const [tab, setTab] = useState('schedule');
    const [part, setPart] = useState('a');
    const pick = (set) => (key) => { opened(key); set(key); };
    return (
      <PageSwipe sections={SECTIONS} active={tab} onSelect={pick(setTab)}>
        <AdminCommandHeader swipe={swipe} title="Schedule" sections={SECTIONS.map((key) => ({ key, label: key }))} activeKey={tab} onSectionChange={pick(setTab)}
          secondarySections={tab === 'schedule' ? ['a', 'b'].map((key) => ({ key, label: key })) : []} secondaryActiveKey={part} onSecondaryChange={pick(setPart)} />
        <p>Page words</p>
      </PageSwipe>
    );
  }
  render(<Hub />);
  expected.forEach(() => go(-150));
  expect(went()).toEqual(expected);
});

it('lets go when a radio button is put back, on a phone where a tap gives no focus', () => {
  const pick = (label) => { fireEvent.pointerDown(screen.getByLabelText(label)); fireEvent.click(screen.getByLabelText(label)); };
  render(<Tabbed><form>{['Match', 'Mismatch'].map((word) => <label key={word}><input type="radio" name="mark" defaultChecked={word === 'Match'} />{word}</label>)}</form></Tabbed>);
  pick('Mismatch');
  go(-150);
  expect(opened).not.toHaveBeenCalled();
  pick('Match');
  go(-150);
  expect(went()).toEqual(['two']);
});

function Turns({ free }) {
  const [on, setOn] = useState(false);
  const row = <SwitchRow label="Text customer" checked={on} onChange={setOn} />;
  return free ? <div data-swipe-free>{row}</div> : row;
}
const tapWords = () => { fireEvent.pointerDown(screen.getByText('Text customer')); fireEvent.click(screen.getByText('Text customer')); };

it('keeps a switch turned in a form, by a tap on its words, until it is turned back', () => {
  render(<Tabbed><Turns /></Tabbed>);
  tapWords();
  expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true');
  go(-150);
  expect(opened).not.toHaveBeenCalled();
  tapWords();
  go(-150);
  expect(went()).toEqual(['two']);
});

it("keeps a technician screen's switch turned in a form by a tap on its knob, which takes no focus on an iPhone", () => {
  const Field = () => { const [on, setOn] = useState(false); return <FieldSwitchRow label="Text customer" checked={on} onChange={setOn} />; };
  render(<Tabbed><Field /></Tabbed>);
  const box = screen.getByRole('switch');
  fireEvent.pointerDown(box.firstChild);
  fireEvent.click(box);
  go(-150);
  expect(opened).not.toHaveBeenCalled();
});

it('does not take a filter switch, or a switch alone in a list, for work', () => {
  const Alone = () => { const [on, setOn] = useState(false); return <Switch aria-label="Rule" checked={on} onChange={setOn} />; };
  render(<Tabbed><Turns free /><Alone /></Tabbed>);
  tapWords();
  fireEvent.pointerDown(screen.getByRole('switch', { name: 'Rule' }));
  fireEvent.click(screen.getByRole('switch', { name: 'Rule' }));
  go(-150);
  expect(went()).toEqual(['two']);
});
