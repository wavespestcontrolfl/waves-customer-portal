// Tap to Pay handoff scope (codex #5568 r1 P1; tightened 2026-12-17 owner ruling):
// a technician mints a handoff only for an invoice bound to their own current
// assigned visit (invoice.scheduled_service_id); an admin is unscoped.
// /capture is admin-only (see the route).
const mockQuery = {
  where: jest.fn(),
  first: jest.fn(async () => null),
};
mockQuery.where.mockReturnValue(mockQuery);
const mockDb = jest.fn(() => mockQuery);
jest.mock('../models/db', () => mockDb);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../config', () => ({ jwt: { secret: 'staff-jwt-secret' } }));
jest.mock('../config/stripe-config', () => ({ secretKey: 'sk_test_placeholder' }));
jest.mock('../config/feature-gates', () => ({ isEnabled: jest.fn(() => false) }));
jest.mock('../services/audit-log', () => ({
  auditTerminalHandoffMint: jest.fn(), auditTerminalHandoffRateLimited: jest.fn(), auditTerminalHandoffValidate: jest.fn(), ipFromReq: jest.fn(), uaFromReq: jest.fn(),
}));
const mockFilter = jest.fn((_req, q) => q);
jest.mock('../services/technician-visit-scope', () => ({
  technicianCurrentVisitFilter: (...a) => mockFilter(...a),
  isTechnicianRequest: (req) => req.techRole === 'technician',
}));

const { _test } = require('../routes/stripe-terminal');

beforeEach(() => {
  jest.clearAllMocks();
  mockQuery.where.mockReturnValue(mockQuery);
  mockQuery.first.mockResolvedValue(null);
  mockFilter.mockImplementation((_req, q) => q);
});

describe('technicianMayCollectInvoice', () => {
  test('an admin collects any invoice without a scope lookup', async () => {
    await expect(_test.technicianMayCollectInvoice({ techRole: 'admin' }, { id: 'inv', customer_id: 'c1' })).resolves.toBe(true);
    expect(mockDb).not.toHaveBeenCalled();
  });

  test('a technician collects only an invoice bound to their own assigned visit', async () => {
    mockQuery.first.mockResolvedValueOnce({ id: 'svc-1' });
    await expect(_test.technicianMayCollectInvoice(
      { techRole: 'technician', technicianId: 't1' },
      { id: 'inv', customer_id: 'c1', scheduled_service_id: 'svc-1' },
    )).resolves.toBe(true);
    expect(mockQuery.where).toHaveBeenCalledWith({
      'scheduled_services.id': 'svc-1',
      customer_id: 'c1',
    });
    expect(mockFilter).toHaveBeenCalledWith(expect.objectContaining({ technicianId: 't1' }), mockQuery);

    mockQuery.first.mockResolvedValueOnce(null);
    await expect(_test.technicianMayCollectInvoice(
      { techRole: 'technician', technicianId: 't1' },
      { id: 'inv-other', customer_id: 'c1', scheduled_service_id: 'svc-other' },
    )).resolves.toBe(false);
  });

  test('an invoice with no customer or no scheduled_service_id is never collectible by a technician', async () => {
    await expect(_test.technicianMayCollectInvoice({ techRole: 'technician', technicianId: 't1' }, { id: 'inv', customer_id: null, scheduled_service_id: 'svc-1' })).resolves.toBe(false);
    await expect(_test.technicianMayCollectInvoice({ techRole: 'technician', technicianId: 't1' }, { id: 'inv', customer_id: 'c1', scheduled_service_id: null })).resolves.toBe(false);
    expect(mockDb).not.toHaveBeenCalled();
  });

  test('technicianMayCollectInvoiceLocked supports noWait under invoice lock and maps 55P03 to retryable 409 visit_busy', async () => {
    const busyErr = Object.assign(new Error('could not obtain lock'), { code: '55P03' });
    const q = {
      where: jest.fn(),
      forUpdate: jest.fn(),
      noWait: jest.fn(),
      first: jest.fn().mockRejectedValueOnce(busyErr),
    };
    q.where.mockReturnValue(q);
    q.forUpdate.mockReturnValue(q);
    q.noWait.mockReturnValue(q);
    const fakeTrx = jest.fn(() => q);
    await expect(_test.technicianMayCollectInvoiceLocked(
      fakeTrx,
      { techRole: 'technician', technicianId: 't1' },
      { id: 'inv-1', customer_id: 'c1', scheduled_service_id: 'svc-1' },
      { noWait: true },
    )).rejects.toMatchObject({ statusCode: 409, code: 'visit_busy' });
    expect(q.forUpdate).toHaveBeenCalledTimes(1);
    expect(q.noWait).toHaveBeenCalledTimes(1);
  });
});
