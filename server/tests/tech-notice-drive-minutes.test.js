// The drive on an open "Leave now" alert: read fresh for the visits the card already carries, and never at the feed's cost.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/no-show-tracking-rules', () => ({ loadDriveMinutes: jest.fn() }));

const { loadDriveMinutes } = require('../services/no-show-tracking-rules');
const { attachDriveMinutes } = require('../services/tech-notice-visits');

const conn = {};
const tracking = (...ids) => ({ type: 'follow_through_tracking', payload: {}, visits: ids.map((id) => ({ id })) });
beforeEach(() => jest.clearAllMocks());

test('adds the minutes to a Leave now visit, and to no other card', async () => {
  loadDriveMinutes.mockResolvedValue(new Map([['v1', 12]]));
  const other = { type: 'visit_assigned', payload: {}, visits: [{ id: 'v1' }] };
  const [first, second, unchanged] = await attachDriveMinutes([tracking('v1'), tracking('v2'), other], conn);
  expect(loadDriveMinutes).toHaveBeenCalledTimes(1);
  expect(loadDriveMinutes).toHaveBeenCalledWith(conn, ['v1', 'v2']);
  expect(first.visits).toEqual([{ id: 'v1', driveMinutes: 12 }]);
  expect(second.visits).toEqual([{ id: 'v2' }]); // no truck position or no pin: left out, never 0
  expect(unchanged).toBe(other);
});

test('asks nothing without a Leave now visit the technician may open', async () => {
  const cards = [{ type: 'visit_assigned', visits: [{ id: 'v1' }] }, { type: 'follow_through_tracking', payload: { visit_id: 'v2' } }];
  expect(await attachDriveMinutes(cards, conn)).toBe(cards);
  expect(loadDriveMinutes).not.toHaveBeenCalled();
});

test('a failed read leaves the cards as they were', async () => {
  loadDriveMinutes.mockRejectedValue(new Error('down'));
  const cards = [tracking('v1')];
  expect(await attachDriveMinutes(cards, conn)).toBe(cards);
});
