import { beforeEach, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({ getFastCompletionAttempt: vi.fn(), deleteFastCompletionAttempt: vi.fn() }));
const adminFetch = vi.hoisted(() => vi.fn());
vi.mock('./completion-resume-store', () => store);
vi.mock('../utils/admin-fetch', () => ({ adminFetch }));
import clearSentCompletion from './clearSentCompletion';

const body = { idempotencyKey: 'key 1', photos: ['p'] };
beforeEach(() => {
  vi.resetAllMocks();
  store.getFastCompletionAttempt.mockResolvedValue({ available: true, attempt: { body } });
  store.deleteFastCompletionAttempt.mockResolvedValue(true);
});

it('deletes exactly the copy whose own send finished', async () => {
  adminFetch.mockResolvedValue({ state: 'succeeded' });
  expect(await clearSentCompletion('v1', 't1')).toBe(true);
  expect(adminFetch).toHaveBeenCalledWith('/admin/dispatch/v1/completion-status?idempotencyKey=key%201');
  expect(store.deleteFastCompletionAttempt).toHaveBeenCalledWith('v1', 't1', body);
});

it.each(['succeeded_other_key', 'completed_no_attempt', 'resumable', 'running', 'failed', 'none', undefined])('keeps the copy when the server says %s', async (state) => {
  adminFetch.mockResolvedValue({ state });
  expect(await clearSentCompletion('v1', 't1')).toBe(false);
  expect(store.deleteFastCompletionAttempt).not.toHaveBeenCalled();
});

it('keeps the copy with no signal', async () => {
  adminFetch.mockRejectedValue(new Error('offline'));
  expect(await clearSentCompletion('v1', 't1')).toBe(false);
  expect(store.deleteFastCompletionAttempt).not.toHaveBeenCalled();
});

it('asks nothing when the device cannot be read', async () => {
  store.getFastCompletionAttempt.mockResolvedValue({ available: false, attempt: null });
  expect(await clearSentCompletion('v1', 't1')).toBe(false);
  expect(adminFetch).not.toHaveBeenCalled();
});

it.each([
  ['a newer copy was saved meanwhile', { available: true, attempt: { body: { idempotencyKey: 'key 2' } } }, false],
  ['the device cannot be read', { available: false, attempt: null }, false],
  ['another scan deleted it first', { available: true, attempt: null }, true],
])('when nothing was deleted because %s, answers from what is left', async (_why, left, gone) => {
  adminFetch.mockResolvedValue({ state: 'succeeded' });
  store.deleteFastCompletionAttempt.mockResolvedValue(false);
  store.getFastCompletionAttempt.mockResolvedValueOnce({ available: true, attempt: { body } }).mockResolvedValueOnce(left);
  expect(await clearSentCompletion('v1', 't1')).toBe(gone);
});
