jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/owner-alerts', () => ({ recordOwnerAlert: jest.fn().mockResolvedValue({ ok: true }) }));
jest.mock('../services/audit-log', () => ({ recordAuditEvent: jest.fn().mockResolvedValue(undefined) }));

const { recordOwnerAlert } = require('../services/owner-alerts');
const router = require('../routes/tech-sos');

function postHandler(path) {
  const layer = router.stack.find((l) => l.route && l.route.path === path && l.route.methods.post);
  return layer.route.stack[0].handle;
}

function makeRes() {
  const r = { statusCode: 200, body: null };
  r.status = jest.fn((c) => { r.statusCode = c; return r; });
  r.json = jest.fn((b) => { r.body = b; return r; });
  return r;
}

describe('POST /api/tech/sos/field-flag Waves Vision kinds', () => {
  beforeEach(() => jest.clearAllMocks());

  test('allows technician to log damage_shield pre-work proof', async () => {
    const r = makeRes();
    await postHandler('/field-flag')(
      { technicianId: 'tech-2', techRole: 'technician', technician: { name: 'Matt' }, body: { kind: 'damage_shield', note: 'Pre-existing torn pool screen on east patio' } },
      r,
      jest.fn(),
    );
    expect(r.statusCode).toBe(201);
    expect(r.body.kind).toBe('damage_shield');
    expect(recordOwnerAlert).toHaveBeenCalledTimes(1);
  });

  test('blocks non-admin technician from tagging pov_training with 403', async () => {
    const r = makeRes();
    await postHandler('/field-flag')(
      { technicianId: 'tech-2', techRole: 'technician', technician: { name: 'Matt' }, body: { kind: 'pov_training', note: 'Try tagging training standard' } },
      r,
      jest.fn(),
    );
    expect(r.statusCode).toBe(403);
    expect(recordOwnerAlert).not.toHaveBeenCalled();
  });

  test('allows admin to tag pov_training standard', async () => {
    const r = makeRes();
    await postHandler('/field-flag')(
      { technicianId: 'admin-1', techRole: 'admin', adminUser: { name: 'Adam' }, body: { kind: 'pov_training', note: 'Proper St. Augustine perimeter sweep' } },
      r,
      jest.fn(),
    );
    expect(r.statusCode).toBe(201);
    expect(r.body.kind).toBe('pov_training');
  });
});
