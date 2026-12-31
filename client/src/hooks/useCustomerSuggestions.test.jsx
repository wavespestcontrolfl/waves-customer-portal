// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { adminFetch } from '../utils/admin-fetch';
import useCustomerSuggestions from './useCustomerSuggestions';

vi.mock('../utils/admin-fetch', () => ({ adminFetch: vi.fn() }));

const named = (...names) => ({ customers: names.map((name) => ({ id: name, name })), total: names.length });
const search = (query, enabled, options) => renderHook(({ q, on }) => useCustomerSuggestions(q, on, options), { initialProps: { q: query, on: enabled } });
const names = (result) => result.current.results.map((c) => c.name);
const pages = () => adminFetch.mock.calls.map(([path]) => new URL(path, 'http://x').searchParams.get('page'));

beforeEach(() => { adminFetch.mockReset(); });

it('an answer to older text never replaces a newer one', async () => {
  let answerOld;
  adminFetch
    .mockImplementationOnce(() => new Promise((resolve) => { answerOld = resolve; }))
    .mockResolvedValueOnce(named('Newer'));
  const { result, rerender } = search('sm');
  await waitFor(() => expect(adminFetch).toHaveBeenCalledTimes(1));
  rerender({ q: 'smith' });
  await waitFor(() => expect(names(result)).toEqual(['Newer']));
  await act(async () => answerOld(named('Older')));
  expect(names(result)).toEqual(['Newer']);
});

it('a failure is reported, not shown as no match, and Retry asks again', async () => {
  adminFetch.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(named('Smith'));
  const { result } = search('smith');
  await waitFor(() => expect(result.current).toMatchObject({ results: [], failed: true, status: 'error' }));
  act(() => result.current.retry());
  await waitFor(() => expect(names(result)).toEqual(['Smith']));
});

it('asks nothing for one letter or while it is off', async () => {
  search('s');
  search('smith', false);
  await new Promise((resolve) => { setTimeout(resolve, 300); });
  expect(adminFetch).not.toHaveBeenCalled();
});

it('Load reaches every match, once each, and a page that fails can be asked for again', async () => {
  const all = Array.from({ length: 230 }, (_, at) => ({ id: at }));
  const page = (n) => ({ customers: all.slice((n - 1) * 100, n * 100), total: 230 });
  adminFetch
    .mockResolvedValueOnce(page(1))
    .mockRejectedValueOnce(new Error('down'))
    // A row that moved to this page while the list was open is not listed twice.
    .mockResolvedValueOnce({ ...page(2), customers: [all[99], ...page(2).customers] })
    .mockResolvedValueOnce(page(3));
  const { result } = search('richard');
  await waitFor(() => expect(result.current.paging).toMatchObject({ shown: 100, total: 230, more: 'idle' }));
  await act(() => result.current.paging.onMore());
  expect(result.current.paging).toMatchObject({ shown: 100, more: 'failed' });
  await act(() => result.current.paging.onMore());
  expect(result.current.paging).toMatchObject({ shown: 200, more: 'idle' });
  await act(() => result.current.paging.onMore());
  expect(result.current.results.map((c) => c.id)).toEqual(all.map((c) => c.id));
  expect(result.current.paging).toMatchObject({ shown: 230, total: 230 });
  expect(pages()).toEqual(['1', '2', '2', '3']);
});

it('rows stay while the text grows only when asked to, and never under different text', async () => {
  adminFetch.mockResolvedValueOnce(named('Jan')).mockReturnValue(new Promise(() => {}));
  const kept = search('ja', true, { keepRows: true });
  await waitFor(() => expect(names(kept.result)).toEqual(['Jan']));
  kept.rerender({ q: 'jan', on: true });
  expect(names(kept.result)).toEqual(['Jan']);
  expect(kept.result.current.paging.more).toBe('loading');
  kept.rerender({ q: 'bob', on: true });
  expect(names(kept.result)).toEqual([]);
});
