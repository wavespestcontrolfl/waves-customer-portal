// @vitest-environment jsdom
// The device scan re-runs when any sheet the page lists opens or closes, however many it lists (Codex P2 on #10582).
import { renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

const listFastCompletionAttempts = vi.hoisted(() => vi.fn(async () => ({ available: true, attempts: [] })));
vi.mock('../lib/completion-resume-store', async (original) => ({ ...(await original()), listFastCompletionAttempts }));
const clearSentCompletion = vi.hoisted(() => vi.fn(async () => false));
vi.mock('../lib/clearSentCompletion', () => ({ default: clearSentCompletion }));
import useSavedFastCompletions, { savedCompletionKind } from './useSavedFastCompletions';

it('scans again when the last listed sheet opens or closes', async () => {
  const schedule = [];
  const sheets = (last) => [null, null, null, null, null, null, last];
  const { rerender } = renderHook(({ openSheets }) => useSavedFastCompletions({ operatorId: 'tech-1', schedule, openSheets }), { initialProps: { openSheets: sheets(null) } });
  await waitFor(() => expect(listFastCompletionAttempts).toHaveBeenCalledTimes(1));
  rerender({ openSheets: sheets(null) });
  expect(listFastCompletionAttempts).toHaveBeenCalledTimes(1);
  rerender({ openSheets: sheets({ id: 'visit-1' }) });
  await waitFor(() => expect(listFastCompletionAttempts).toHaveBeenCalledTimes(2));
  rerender({ openSheets: sheets(null) });
  await waitFor(() => expect(listFastCompletionAttempts).toHaveBeenCalledTimes(3));
});

it.each(['termite_treatment', 'termite_inspection', 'rodent_trapping'])('reopens a saved %s in its own sheet', (type) => {
  expect(savedCompletionKind({ body: { structuredFindings: { type, values: {} } } }, null)).toBe(type);
});

it('reopens a saved mosquito plan visit, which has no typed findings, in its own sheet', () => {
  expect(savedCompletionKind({ sheet: 'mosquito', body: { structuredObservations: [] } }, null)).toBe('mosquito');
});

it('takes a closeout that was sent off the list and keeps one that was not', async () => {
  const attempts = ['sent', 'unsent'].map((serviceId) => ({ operatorId: 'tech-1', serviceId, storedAt: 1, summary: '' }));
  listFastCompletionAttempts.mockResolvedValueOnce({ available: true, attempts });
  clearSentCompletion.mockImplementation(async (id) => id === 'sent');
  const schedule = [];
  const { result } = renderHook(() => useSavedFastCompletions({ operatorId: 'tech-1', schedule }));
  await waitFor(() => expect(clearSentCompletion).toHaveBeenCalledWith('unsent', 'tech-1'));
  await waitFor(() => expect([...result.current.attempts.keys()]).toEqual(['unsent']));
});
