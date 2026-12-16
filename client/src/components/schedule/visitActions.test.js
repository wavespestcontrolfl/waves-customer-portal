import { expect, it } from 'vitest';
import { canOpenMoveLink } from './visitActions';

const live = { moveId: 'v', targetDate: '2026-12-15', dataDate: '2026-12-15', isAdminRole: true, online: true };
const visit = { id: 'v', status: 'confirmed' };

it('opens the move form for an eligible visit on the current live schedule', () => {
  expect(canOpenMoveLink(visit, live)).toBe(true);
});

it.each([
  { offlineSnapshotAt: '2026-12-15T19:30:00Z' }, { online: false }, { hasScheduleError: true },
  { dataDate: '2026-12-16' }, { targetDate: null, dataDate: null }, { moveId: null }, { isAdminRole: false },
])('does not open the move form with %j', (override) => {
  expect(canOpenMoveLink(visit, { ...live, ...override })).toBe(false);
});
