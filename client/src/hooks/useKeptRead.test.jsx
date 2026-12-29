// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import useKeptRead from './useKeptRead';
import { useSettledDay } from '../pages/admin/useDayStrips';

vi.mock('../lib/adminReadCache', async (original) => ({ ...await original(), readLastList: vi.fn(() => null), keepLastList: vi.fn() }));
const { readLastList } = await import('../lib/adminReadCache');

const answers = () => {
  const waiting = [];
  const read = vi.fn(() => new Promise((resolve, reject) => waiting.push({ resolve, reject })));
  return { read, answer: (value) => act(async () => waiting.shift().resolve(value)), refuse: (err) => act(async () => waiting.shift().reject(err)) };
};
const show = (read, props) => renderHook(({ key, ...rest }) => useKeptRead(key, read, rest), { initialProps: { key: 'day-1', ...props } });

beforeEach(() => readLastList.mockReturnValue(null));

describe('rows that stay while they are read again', () => {
  it('keeps the rows on screen during a second read, then shows the new ones', async () => {
    const { read, answer } = answers();
    const { result, rerender } = show(read, { again: 0 });
    expect(result.current).toMatchObject({ value: undefined, answered: false });
    await answer(['a']);
    rerender({ key: 'day-1', again: 1 });
    expect(result.current).toMatchObject({ value: ['a'], known: true, fresh: false });
    await answer(['b']);
    expect(result.current).toMatchObject({ value: ['b'], fresh: true });
  });

  it('never shows one day\'s rows on another day, even when the first day answers late', async () => {
    const { read, answer } = answers();
    const { result, rerender } = show(read);
    rerender({ key: 'day-2' });
    await answer(['day 1 row']);
    expect(result.current.value).toBeUndefined();
    await answer(['day 2 row']);
    expect(result.current.value).toEqual(['day 2 row']);
    rerender({ key: 'day-3' });
    expect(result.current.value).toBeUndefined();
  });

  it('shows the phone\'s last copy at once, not yet known to be right', async () => {
    readLastList.mockReturnValue(['old']);
    const { read } = answers();
    const { result } = show(read);
    expect(result.current).toMatchObject({ value: ['old'], known: false, answered: true });
  });

  it('keeps the rows when a read fails, and clears them on a refusal', async () => {
    const { read, answer, refuse } = answers();
    const { result, rerender } = show(read, { again: 0 });
    await answer(['a']);
    rerender({ key: 'day-1', again: 1 });
    await refuse(Object.assign(new Error('down'), { status: 503 }));
    expect(result.current).toMatchObject({ value: ['a'], fresh: false });
    rerender({ key: 'day-1', again: 2 });
    await refuse(Object.assign(new Error('no'), { status: 403 }));
    expect(result.current).toMatchObject({ value: undefined, known: false, answered: true });
  });

  it('has nothing to wait for, and reads nothing, when it is off', () => {
    const { read } = answers();
    const { result } = show(read, { enabled: false });
    expect(result.current.answered).toBe(true);
    expect(read).not.toHaveBeenCalled();
  });
});

describe('the day and the strips above it', () => {
  const day = (props) => renderHook((p) => useSettledDay(p.date, p), { initialProps: { date: '2026-12-28', here: true, ready: false, ...props } });

  it('waits for the strips half a second at most, then stays drawn while they are read again', () => {
    vi.useFakeTimers();
    try {
      const { result, rerender } = day();
      expect(result.current).toBe(false);
      act(() => vi.advanceTimersByTime(500));
      expect(result.current).toBe(true);
      rerender({ date: '2026-12-28', here: true, ready: false });
      expect(result.current).toBe(true);
      rerender({ date: '2026-12-29', here: true, ready: false });
      expect(result.current).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('is drawn at once when the strips have answered', () => {
    expect(day({ ready: true }).result.current).toBe(true);
  });
});
