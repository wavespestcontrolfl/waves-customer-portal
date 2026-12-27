/** GET /admin/schedule/unassigned: the visits nobody has yet, for the office only (owner 2026-12-26). */
jest.mock('../models/db', () => jest.fn(() => { throw new Error('db must not be touched'); }));
jest.mock('../services/unassigned-visits', () => ({ ...jest.requireActual('../services/unassigned-visits'), listUnassignedVisits: jest.fn() }));

const { listUnassignedVisits } = require('../services/unassigned-visits');
const { requireAdmin } = require('../middleware/admin-auth');
const router = require('../routes/admin-schedule');

const { stack } = router.stack.find((l) => l.route?.path === '/unassigned' && l.route.methods.get).route;
const get = async () => {
  const res = { set: jest.fn(), json: jest.fn() };
  const next = jest.fn();
  await stack[stack.length - 1].handle({ params: {}, query: {} }, res, next);
  return { res, next };
};

test('only an admin reaches the handler', () => {
  expect(stack.map((layer) => layer.handle)).toContain(requireAdmin);
});

test('answers the list, never cached; a failed read is an error, not an empty list', async () => {
  listUnassignedVisits.mockResolvedValueOnce([{ id: 'visit-1' }]);
  const { res } = await get();
  expect(res.set).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
  expect(res.json).toHaveBeenCalledWith({ visits: [{ id: 'visit-1' }] });
  const failure = new Error('down');
  listUnassignedVisits.mockRejectedValueOnce(failure);
  const failed = await get();
  expect(failed.next).toHaveBeenCalledWith(failure);
  expect(failed.res.json).not.toHaveBeenCalled();
});
