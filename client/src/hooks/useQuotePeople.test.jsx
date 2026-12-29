// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import useQuotePeople from './useQuotePeople';

afterEach(() => vi.unstubAllGlobals());

const rows = (kind, page, total) => Array.from(
  { length: Math.min(100, total - (page - 1) * 100) },
  (_, at) => ({ id: `${kind}-${(page - 1) * 100 + at}` }),
);

it('Load waits for the slower list, so every lead can still be reached', async () => {
  let answerLeads;
  const slow = new Promise((resolve) => { answerLeads = resolve; });
  vi.stubGlobal('fetch', vi.fn(async (path) => {
    const page = Number(new URL(path, 'http://x').searchParams.get('page'));
    const leads = path.includes('/admin/leads');
    if (leads && page === 1) await slow;
    const total = leads ? 150 : 130;
    return { ok: true, json: async () => ({ [leads ? 'leads' : 'customers']: rows(leads ? 'lead' : 'customer', page, total), total }) };
  }));
  const { result } = renderHook(() => useQuotePeople({ search: 'rich', token: 't', off: false, askLeads: true }));
  await waitFor(() => expect(result.current.customers).toHaveLength(100));
  expect(result.current.paging.more).toBe('loading');

  await act(async () => answerLeads());
  await waitFor(() => expect(result.current.paging.more).toBe('idle'));
  expect(result.current.paging).toMatchObject({ shown: 200, total: 280 });
  await act(async () => result.current.paging.onMore());
  expect(result.current.customers).toHaveLength(130);
  expect(result.current.leads).toHaveLength(150);
  expect(result.current.paging).toMatchObject({ shown: 280, total: 280 });
});
