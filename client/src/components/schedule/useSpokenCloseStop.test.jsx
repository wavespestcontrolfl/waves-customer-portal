// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { etDateString } from '../../lib/timezone';
import { askToCloseStop } from '../tech/wavesVoiceCommands';

const notice = vi.hoisted(() => vi.fn());
vi.mock('./ScheduleSaveNotice', () => ({ showScheduleSaveNotice: notice }));
import useSpokenCloseStop from './useSpokenCloseStop';

const today = etDateString();
const visit = (id, more) => ({ id, technicianId: 't1', customerId: id, address: `${id} St`, status: 'on_site', ...more });
const DAY = { date: today, services: [visit('done', { status: 'completed' }), visit('theirs', { technicianId: 't2' }), visit('here'), visit('later', { status: 'confirmed' })] };
const use = (props) => {
  const at = { data: DAY, loading: false, error: null, staffId: 't1', setViewMode: vi.fn(), setDate: vi.fn(), onClose: vi.fn(), ...props };
  return { ...at, ...renderHook((now) => useSpokenCloseStop({ ...at, ...now })) };
};
beforeEach(() => notice.mockReset());
afterEach(cleanup);

it('opens the closeout of the stop the signed-in person is at', () => {
  const { onClose } = use();
  let taken;
  act(() => { taken = askToCloseStop(); });
  expect(taken).toBe(true);
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(onClose).toHaveBeenCalledWith(DAY.services[2]);
});

it('takes a command said before Schedule was open, once the day is read', () => {
  expect(askToCloseStop()).toBe(false);
  const { onClose, rerender } = use({ data: null, loading: true });
  expect(onClose).not.toHaveBeenCalled();
  rerender({ data: DAY, loading: false });
  expect(onClose).toHaveBeenCalledWith(DAY.services[2]);
});

it('goes to today first when another day is on screen', () => {
  const { onClose, setViewMode, setDate, rerender } = use({ data: { ...DAY, date: '2020-01-02' } });
  act(() => { askToCloseStop(); });
  expect(setViewMode).toHaveBeenCalledWith('day');
  expect(setDate).toHaveBeenCalledWith(today);
  expect(onClose).not.toHaveBeenCalled();
  rerender({ data: DAY });
  expect(onClose).toHaveBeenCalledWith(DAY.services[2]);
});

it('opens nothing when the person is at no stop, even with one coming up', () => {
  const { onClose } = use({ data: { ...DAY, services: DAY.services.filter((s) => s.id !== 'here') } });
  act(() => { askToCloseStop(); });
  expect(onClose).not.toHaveBeenCalled();
  expect(notice).toHaveBeenCalledWith('No stop is on site.');
});
