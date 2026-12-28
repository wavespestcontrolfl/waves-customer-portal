// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { keepVisitPick, keepVisitRates, visitPicks, visitRate } from '../../lib/visit-rates';
import { adminFetch } from '../../lib/adminFetch';
import useVisitPicks from './useVisitPicks';

vi.mock('../../lib/adminFetch', () => ({ adminFetch: vi.fn() }));

const GEL = { id: 'GEL', name: 'Gel' };
const ON = { productId: 'GEL', added: true };
beforeEach(() => localStorage.clear());
afterEach(cleanup);

function open(rows, products = [GEL, { id: 'OTHER' }]) {
  const add = vi.fn();
  const remove = vi.fn();
  const view = renderHook((props) => useVisitPicks('v1', 'pest', props.products, props.rows, add, remove), { initialProps: { products, rows } });
  return { add, remove, show: (next) => view.rerender({ products: [GEL, { id: 'OTHER' }], rows: next }), close: view.unmount };
}

it('adds each picked product once, when the product list has loaded', () => {
  keepVisitPick('v1', 'pest', 'GEL');
  keepVisitPick('v2', 'pest', 'OTHER');
  const sheet = open([], []);
  expect(sheet.add).not.toHaveBeenCalled();
  sheet.show([]);
  sheet.show([ON]);
  expect(sheet.add.mock.calls).toEqual([[GEL]]);
});

it('switches on one that is there and off, and leaves one that is on', () => {
  keepVisitPick('v1', 'pest', 'GEL');
  expect(open([{ ...ON, active: false }]).add).toHaveBeenCalledWith(GEL);
  expect(open([ON]).add).not.toHaveBeenCalled();
});

it.each([['removed', []], ['switched off', [{ ...ON, active: false }]]])('a pick %s on the sheet is forgotten, and its rate stays', (_how, after) => {
  keepVisitPick('v1', 'pest', 'GEL');
  keepVisitRates('v1', { GEL: { amount: 1, unit: 'oz', per: 'gallon' } }, true);
  const sheet = open([]);
  sheet.show([ON]);
  expect(visitPicks('v1', 'pest')).toEqual(['gel']);
  sheet.show(after);
  expect(visitPicks('v1', 'pest')).toEqual([]);
  expect(visitRate('v1', 'GEL')).toMatchObject({ amount: 1 });
});

it('one a pick added and Diagnose took back comes off a saved draft; the technician’s own stays', () => {
  keepVisitPick('v1', 'pest', 'GEL');
  const first = open([]);
  first.show([ON]);
  first.close();
  keepVisitPick('v1', 'pest', 'GEL', false);
  const again = open([ON]);
  expect(again.remove).toHaveBeenCalledWith('GEL');
  again.close();
  expect(open([ON]).remove).not.toHaveBeenCalled(); // added by hand since

  keepVisitPick('v1', 'pest', 'GEL');
  open([{ ...ON, added: false }]).close(); // already on the sheet when it was picked
  keepVisitPick('v1', 'pest', 'GEL', false);
  expect(open([ON]).remove).not.toHaveBeenCalled();
});

it('a visit since changed to other work starts with none of its old picks', () => {
  keepVisitPick('v1', 'lawn', 'GEL');
  expect(open([]).add).not.toHaveBeenCalled();
});

const uses = (answer) => adminFetch.mockReset().mockImplementation(async () => answer());
const says = (body) => ({ ok: true, json: async () => body });

it('a pick its answer no longer gives this visit is dropped before the screen adds it', async () => {
  uses(() => says({ uses: { 'cat-flea': ['OTHER'], 'ghost-ant': ['GEL'] } }));
  keepVisitPick('v1', 'pest', 'GEL', true, 'ghost-ant');
  keepVisitPick('v1', 'pest', 'TEKKO', true, 'cat-flea');
  const sheet = open([]);
  expect(sheet.add).not.toHaveBeenCalled(); // not before the answer
  await waitFor(() => expect(sheet.add.mock.calls).toEqual([[GEL]]));
  expect(visitPicks('v1', 'pest')).toEqual(['gel']);
  expect(adminFetch).toHaveBeenCalledWith('/tech/snap-id/visit/v1/uses?slugs=ghost-ant,cat-flea');
});

it('one already on a saved draft stays with what was recorded, though its answer no longer gives it', async () => {
  uses(() => says({ uses: { 'cat-flea': ['GEL'] } }));
  keepVisitPick('v1', 'pest', 'GEL', true, 'cat-flea');
  const first = open([]);
  await waitFor(() => expect(first.add).toHaveBeenCalled());
  first.show([ON]);
  first.close();
  uses(() => says({ uses: { 'cat-flea': [] } }));
  const again = open([{ ...ON, amountEntered: true, totalAmount: '4' }]);
  await waitFor(() => expect(visitPicks('v1', 'pest')).toEqual([]));
  expect(again.remove).not.toHaveBeenCalled();
  again.close();
  expect(open([ON]).remove).not.toHaveBeenCalled(); // nor on the next opening
});

it('one on a saved draft that no longer fits comes off when nothing was entered for it', async () => {
  uses(() => says({ uses: { 'cat-flea': ['GEL'] } }));
  keepVisitPick('v1', 'pest', 'GEL', true, 'cat-flea');
  const first = open([]);
  await waitFor(() => expect(first.add).toHaveBeenCalled());
  first.show([ON]);
  first.close();
  uses(() => says({ uses: { 'cat-flea': [] } }));
  const again = open([ON]);
  await waitFor(() => expect(again.remove).toHaveBeenCalledWith('GEL'));
});

it.each([
  ['an amount entered', { amountEntered: true }, true], ['an amount typed on the pest sheet', { amountTyped: true, totalAmount: '4' }, true],
  ['gallons sprayed', { sprayedGallons: '2', rateAutoSized: true, totalAmount: '1.6' }, true], ['a gel or bait amount', { totalAmount: '4' }, true],
  ['last time\'s amount', { fromLast: true, totalAmount: 4 }, false], ['the plan\'s amount', { fromPlan: true, totalAmount: '4' }, false],
  ['the amount for the home', { rateAutoSized: true, plannedGallons: 1, totalAmount: '0.8' }, false],
])('undoing Use with %s on the row: stays %s', (_what, row, stays) => {
  keepVisitPick('v1', 'pest', 'GEL');
  const first = open([]);
  first.show([ON]);
  first.close();
  keepVisitPick('v1', 'pest', 'GEL', false);
  expect(open([{ ...ON, ...row }]).remove).toHaveBeenCalledTimes(stays ? 0 : 1);
});

it('one taken off while the check is out is not put back', async () => {
  let answer;
  uses(() => new Promise((resolve) => { answer = () => resolve(says({ uses: { 'ghost-ant': ['GEL'] } })); }));
  keepVisitPick('v1', 'pest', 'GEL', true, 'ghost-ant');
  const sheet = open([ON]);
  sheet.show([]);
  await act(async () => answer());
  expect(visitPicks('v1', 'pest')).toEqual([]);
  expect(sheet.add).not.toHaveBeenCalled();
});

it.each([['no signal', () => { throw new Error('offline'); }], ['a server error', () => ({ ok: false })]])('with %s the pick stands', async (_what, answer) => {
  uses(answer);
  keepVisitPick('v1', 'pest', 'GEL', true, 'ghost-ant');
  const sheet = open([]);
  await waitFor(() => expect(sheet.add).toHaveBeenCalledWith(GEL));
});

it('a planned product taken off, picked again and then undone comes off, though the saved draft brings back the plan\'s own row', () => {
  keepVisitPick('v1', 'pest', 'GEL');
  const first = open([]); // the technician had taken the planned row off
  first.show([ON]);
  first.close();
  keepVisitPick('v1', 'pest', 'GEL', false);
  expect(open([{ productId: 'GEL' }]).remove).toHaveBeenCalledWith('GEL');
});

it('a pick made while the check is out is not touched by it', async () => {
  let answer;
  uses(() => new Promise((resolve) => { answer = () => resolve(says({ uses: { 'cat-flea': [] } })); }));
  keepVisitPick('v1', 'pest', 'OTHER', true, 'cat-flea');
  const sheet = open([]);
  keepVisitPick('v1', 'pest', 'GEL', true, 'ghost-ant');
  await act(async () => answer());
  await waitFor(() => expect(sheet.add.mock.calls).toEqual([[GEL]]));
});

it('an answer that stalls halfway, or comes after the screen closed, changes nothing', async () => {
  vi.useFakeTimers();
  try {
    uses(() => ({ ok: true, json: () => new Promise(() => {}) }));
    keepVisitPick('v1', 'pest', 'GEL', true, 'ghost-ant');
    const sheet = open([]);
    await act(async () => { await vi.advanceTimersByTimeAsync(5900); });
    expect(sheet.add).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(sheet.add).toHaveBeenCalledWith(GEL);
    sheet.close();

    let answer;
    uses(() => new Promise((resolve) => { answer = () => resolve(says({ uses: { 'ghost-ant': [] } })); }));
    open([]).close();
    await act(async () => answer());
    expect(visitPicks('v1', 'pest')).toEqual(['gel']);
  } finally { vi.useRealTimers(); }
});
