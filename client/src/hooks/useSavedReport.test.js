// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import useSavedReport from './useSavedReport';

const adminFetch = vi.hoisted(() => vi.fn());
vi.mock('../lib/adminFetch', () => ({ adminFetch }));

const answer = (project) => ({ ok: true, json: async () => ({ project, photos: [] }) });
let onDraft; let onSent; let settle;
const open = () => renderHook(({ id }) => useSavedReport(id, { onDraft, onSent }), { initialProps: { id: 'p-1' } });

beforeEach(() => {
  onDraft = vi.fn(); onSent = vi.fn();
  adminFetch.mockImplementation(() => new Promise((resolve, reject) => { settle = { resolve, reject }; }));
});
afterEach(cleanup);

describe('useSavedReport', () => {
  it.each([
    ['a sent report', { status: 'sent' }],
    ['a draft', { status: 'draft' }],
  ])('does nothing with %s that arrives after the form closed', async (_name, project) => {
    const { unmount } = open();
    unmount();
    await act(async () => { settle.resolve(answer(project)); });
    expect(onSent).not.toHaveBeenCalled();
    expect(onDraft).not.toHaveBeenCalled();
  });

  it('keeps the newest report when an older answer comes late', async () => {
    const { result, rerender } = open();
    const first = settle;
    rerender({ id: 'p-2' });
    await act(async () => { settle.resolve(answer({ id: 'p-2', status: 'draft' })); });
    await act(async () => { first.resolve(answer({ id: 'p-1', status: 'sent' })); });
    expect(onDraft.mock.calls.map(([project]) => project.id)).toEqual(['p-2']);
    expect(onSent).not.toHaveBeenCalled();
    await waitFor(() => expect(result.current.status).toBe('ready'));
  });
});
