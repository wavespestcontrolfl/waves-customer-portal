// POST /api/admin/customers/:id/autopay-off — staff stop automatic charges and
// the saved card stays. Rides the portal's own disable (autopay-disable.js,
// pinned by autopay-disable.test.js); this pins the route around it.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
let mockCustomer;
const mockTrx = { trx: true };
const mockWrites = [];
jest.mock('../models/db', () => {
  const db = jest.fn((table) => {
    const chain = { where: () => chain, whereNull: () => chain, first: async () => mockCustomer };
    for (const write of ['update', 'del', 'delete', 'insert']) chain[write] = async () => { mockWrites.push(`${table}:${write}`); };
    return chain;
  });
  db.transaction = jest.fn((run) => run(mockTrx));
  return db;
});
const mockDisable = jest.fn();
const mockNotice = jest.fn().mockResolvedValue(undefined);
jest.mock('../services/autopay-disable', () => ({
  AUTOPAY_OFF_UPDATES: { autopay_enabled: false, autopay_paused_until: null, autopay_pause_reason: null },
  disableAutopayInTransaction: (...a) => mockDisable(...a),
  sendAutopayDisabledNotice: (...a) => mockNotice(...a),
}));

const { requireAdmin } = require('../middleware/admin-auth');
const router = require('../routes/admin-billing-health');

const layer = router.stack.find((l) => l.route?.path === '/customers/:id/autopay-off');
const call = async () => {
  const res = { json: jest.fn(), status: jest.fn().mockReturnThis() };
  const next = jest.fn();
  await layer.route.stack.at(-1).handle({ params: { id: 'cust-1' }, technicianId: 'admin-1' }, res, next);
  return { res, next };
};

beforeEach(() => { mockCustomer = { id: 'cust-1' }; mockWrites.length = 0; mockDisable.mockReset(); mockNotice.mockClear(); });

test('is POST-only on the admin-only router', () => {
  expect(Object.keys(layer.route.methods)).toEqual(['post']);
  expect(router.stack.findIndex((l) => l.handle === requireAdmin)).toBeGreaterThan(-1);
  expect(router.stack.findIndex((l) => l.handle === requireAdmin)).toBeLessThan(router.stack.indexOf(layer));
});

test('turns Auto Pay off through the shared disable, names the staff member, and removes no card', async () => {
  mockDisable.mockResolvedValue({ transition: true, methodId: 'pm-1' });
  const { res } = await call();
  expect(mockDisable).toHaveBeenCalledWith(mockTrx, 'cust-1', {
    updates: { autopay_enabled: false, autopay_paused_until: null, autopay_pause_reason: null },
    details: { source: 'admin_customer_page', actor_id: 'admin-1' },
  });
  expect(mockWrites).toEqual([]);
  expect(mockNotice).toHaveBeenCalledWith({ customerId: 'cust-1', paymentMethodId: 'pm-1' });
  expect(res.json).toHaveBeenCalledWith({ success: true, turned_off: true });
});

test('a second tap on an already-off customer sends no second notice', async () => {
  mockDisable.mockResolvedValue({ transition: false, methodId: null });
  const { res } = await call();
  expect(mockNotice).not.toHaveBeenCalled();
  expect(res.json).toHaveBeenCalledWith({ success: true, turned_off: false });
});

test('an unknown customer is a 404 and changes nothing', async () => {
  mockCustomer = undefined;
  const { res } = await call();
  expect(res.status).toHaveBeenCalledWith(404);
  expect(mockDisable).not.toHaveBeenCalled();
});

test('a failed turn-off reaches the error handler and sends no notice', async () => {
  mockDisable.mockRejectedValue(new Error('db down'));
  const { res, next } = await call();
  expect(next).toHaveBeenCalledWith(expect.any(Error));
  expect(mockNotice).not.toHaveBeenCalled();
  expect(res.json).not.toHaveBeenCalled();
});
