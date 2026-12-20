// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { adminFetch } from '../lib/adminFetch';
import useCustomerSuggestions from './useCustomerSuggestions';

vi.mock('../lib/adminFetch', () => ({ adminFetch: vi.fn() }));

const found = (...names) => ({ ok: true, json: async () => ({ customers: names.map((name, id) => ({ id, name })) }) });
const search = (query, enabled) => renderHook(({ q, on }) => useCustomerSuggestions(q, on), { initialProps: { q: query, on: enabled } });

beforeEach(() => { adminFetch.mockReset(); });

it('an answer to older text never replaces a newer one', async () => {
  let answerOld;
  adminFetch
    .mockImplementationOnce(() => new Promise((resolve) => { answerOld = resolve; }))
    .mockResolvedValueOnce(found('Newer'));
  const { result, rerender } = search('sm');
  await waitFor(() => expect(adminFetch).toHaveBeenCalledTimes(1));
  rerender({ q: 'smith' });
  await waitFor(() => expect(result.current.results.map((c) => c.name)).toEqual(['Newer']));
  await act(async () => answerOld(found('Older')));
  expect(result.current.results.map((c) => c.name)).toEqual(['Newer']);
});

it.each([
  ['a refusal', () => adminFetch.mockResolvedValue({ ok: false, json: async () => ({ error: 'no' }) })],
  ['a dropped connection', () => adminFetch.mockRejectedValue(new TypeError('Failed to fetch'))],
])('%s is reported, not shown as no match', async (_label, answer) => {
  answer();
  const { result } = search('smith');
  await waitFor(() => expect(result.current).toEqual({ results: [], failed: true }));
});

it('asks nothing for one letter or while it is off', async () => {
  search('s');
  search('smith', false);
  await new Promise((resolve) => { setTimeout(resolve, 300); });
  expect(adminFetch).not.toHaveBeenCalled();
});
