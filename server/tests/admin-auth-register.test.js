/**
 * POST /api/admin/auth/register — provisioning hardening.
 *
 * A registered account's password is chosen by the OWNER and handed over
 * out-of-band, so register must arm must_change_password (the middleware
 * enforces the rotation; register arming it is what these tests pin).
 * Licensing fields are captured at provisioning because nothing else in the
 * product populates them for a new account, and the daily license-expiry
 * watch reads technicians.license_expiry.
 */

jest.mock('../models/db', () => jest.fn());
jest.mock('bcryptjs', () => ({
  compare: jest.fn(),
  hash: jest.fn(async () => 'hashed-password'),
}));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => next(),
  requireAdmin: (_req, _res, next) => next(),
}));
jest.mock('../config', () => ({ jwt: { secret: 'test-secret' } }));
jest.mock('../services/push-notifications', () => ({ deactivateStaffUser: jest.fn() }));
jest.mock('../sockets', () => ({ disconnectStaffSockets: jest.fn() }));

const db = require('../models/db');
const router = require('../routes/admin-auth');
const { register } = router._handlers;

const VALID_PASSWORD = 'Correct-Horse-77!';

function response() {
  return {
    statusCode: 200,
    body: null,
    cookie: jest.fn(),
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

async function invoke(req) {
  const res = response();
  const next = jest.fn((err) => { throw err; });
  await register(req, res, next);
  expect(next).not.toHaveBeenCalled();
  return res;
}

// Register's DB usage: lockStaffAccountMutations (trx.raw), the canonical
// email duplicate probe (builder chain ending in .first), and the insert.
function installDb({ existing = null } = {}) {
  const inserts = [];
  // The raw conditions of the duplicate probe, as register sent them.
  inserts.probes = [];
  db.fn = { now: jest.fn(() => 'NOW') };
  db.mockImplementation((table) => {
    const builder = {
      where: jest.fn(() => builder),
      whereNull: jest.fn(() => builder),
      whereNotNull: jest.fn(() => builder),
      whereRaw: jest.fn((text, bindings) => { inserts.probes.push({ text, bindings }); return builder; }),
      whereIn: jest.fn(() => builder),
      orderBy: jest.fn(() => builder),
      first: jest.fn(async () => (table === 'technician_employment_periods' ? null : existing)),
      insert: jest.fn((values) => {
        // The technicians insert is a single row; capabilities and employment periods
        // seed on the same trx and are tracked separately.
        if (table === 'technicians' && !Array.isArray(values)) inserts.push(values);
        return {
          // register seeds technician_capabilities on the same trx
          onConflict: jest.fn(() => ({ ignore: jest.fn(async () => undefined) })),
          returning: jest.fn(async () => [{
            id: 'tech-new',
            name: values.name,
            email: values.email,
            role: values.role,
            must_change_password: values.must_change_password,
            fl_applicator_license: values.fl_applicator_license,
            license_expiry: values.license_expiry,
          }]),
        };
      }),
    };
    return builder;
  });
  const trx = (...args) => db(...args);
  trx.raw = jest.fn(async () => undefined);
  trx.fn = db.fn;
  db.transaction = jest.fn(async (callback) => callback(trx));
  db.raw = jest.fn(async () => undefined);
  return inserts;
}

function baseBody(extra = {}) {
  return {
    name: 'New Technician',
    email: 'newtech@example.test',
    password: VALID_PASSWORD,
    role: 'technician',
    ...extra,
  };
}

describe('register provisioning hardening', () => {
  beforeEach(() => jest.clearAllMocks());

  test('arms must_change_password on the inserted account and reports it', async () => {
    const inserts = installDb();
    const res = await invoke({ body: baseBody() });
    expect(res.statusCode).toBe(201);
    expect(inserts).toHaveLength(1);
    expect(inserts[0].must_change_password).toBe(true);
    // Rotation pairing (matches rotate-legacy-staff-passwords): the
    // timestamp stays NULL until the hire actually rotates the credential.
    expect(inserts[0].password_changed_at).toBeNull();
    expect(res.body.mustChangePassword).toBe(true);
  });

  test('stores licensing fields provided at provisioning', async () => {
    const inserts = installDb();
    const res = await invoke({
      body: baseBody({ fl_applicator_license: ' JF123456 ', license_expiry: '2027-06-30' }),
    });
    expect(res.statusCode).toBe(201);
    expect(inserts[0].fl_applicator_license).toBe('JF123456');
    expect(inserts[0].license_expiry).toBe('2027-06-30');
    expect(res.body.flApplicatorLicense).toBe('JF123456');
    expect(res.body.licenseExpiry).toBe('2027-06-30');
  });

  test('licensing fields default to null when omitted or empty', async () => {
    const inserts = installDb();
    const res = await invoke({ body: baseBody({ fl_applicator_license: '', license_expiry: '' }) });
    expect(res.statusCode).toBe(201);
    expect(inserts[0].fl_applicator_license).toBeNull();
    expect(inserts[0].license_expiry).toBeNull();
  });

  test.each([
    ['not-a-date'],
    ['2027-13-01'],
    ['2027-02-30'],
    ['06/30/2027'],
    ['0000-01-01'],
    [20270630],
  ])('rejects malformed license_expiry %p with 400 and inserts nothing', async (bad) => {
    const inserts = installDb();
    const res = await invoke({ body: baseBody({ license_expiry: bad }) });
    expect(res.statusCode).toBe(400);
    expect(inserts).toHaveLength(0);
  });

  test('rejects an over-length applicator license with 400', async () => {
    const inserts = installDb();
    const res = await invoke({ body: baseBody({ fl_applicator_license: 'X'.repeat(51) }) });
    expect(res.statusCode).toBe(400);
    expect(inserts).toHaveLength(0);
  });

  test('duplicate canonical email still conflicts before any insert', async () => {
    const inserts = installDb({ existing: { id: 'tech-existing' } });
    const res = await invoke({ body: baseBody() });
    expect(res.statusCode).toBe(409);
    expect(inserts).toHaveLength(0);
  });

  test("the duplicate probe covers every row's staff email and linked Google address", async () => {
    // One mailbox, one staff row: a new account's email may not be a mailbox another staff member signs in with
    // (staff-hire-packet-postgres.test.js proves the read on PostgreSQL through the Team tab writers).
    const inserts = installDb({ existing: { id: 'tech-google' } });
    const res = await invoke({ body: baseBody({ email: ' NewTech@Example.test ' }) });
    expect(res.statusCode).toBe(409);
    expect(inserts).toHaveLength(0);
    expect(inserts.probes).toContainEqual({
      text: '(LOWER(BTRIM(email)) = ? OR LOWER(google_email) = ?)',
      bindings: ['newtech@example.test', 'newtech@example.test'],
    });
  });

  test('rejects roles outside admin/technician', async () => {
    const inserts = installDb();
    const res = await invoke({ body: baseBody({ role: 'csr' }) });
    expect(res.statusCode).toBe(400);
    expect(inserts).toHaveLength(0);
  });

  // Owner-only access model (owner ruling 2026-09-28): register is one of
  // exactly two places a technicians row's email is ever written outside
  // migrations (the other is admin-timetracking.js's createTechnician /
  // updateTechnician), and ibFullAccess() keys authorization on that
  // column — a non-owner admin registering a fresh admin account with the
  // owner's email would otherwise grant themselves full IB access at their
  // next login (log in, change the forced password, done).
  describe('owner-only access model (full-access email assignment)', () => {
    afterEach(() => {
      delete process.env.IB_FULL_ACCESS_EMAILS;
    });

    test('a non-owner admin cannot register a new account with the full-access email', async () => {
      const inserts = installDb();
      const res = await invoke({
        body: baseBody({ email: 'contact@wavespestcontrol.com', role: 'admin' }),
        technician: { id: 'admin-2', role: 'admin', email: 'virginia@wavespestcontrol.com' },
        techRole: 'admin',
      });
      expect(res.statusCode).toBe(403);
      expect(res.body).toEqual({ error: 'Only the owner account can change this email address.' });
      expect(inserts).toHaveLength(0);
    });

    test('the full-access owner CAN register a new account with the full-access email', async () => {
      const inserts = installDb();
      const res = await invoke({
        body: baseBody({ email: 'contact@wavespestcontrol.com', role: 'admin' }),
        technician: { id: 'admin-1', role: 'admin', email: 'contact@wavespestcontrol.com' },
        techRole: 'admin',
      });
      expect(res.statusCode).toBe(201);
      expect(inserts).toHaveLength(1);
      expect(inserts[0].email).toBe('contact@wavespestcontrol.com');
    });

    test('a mixed-case/whitespace variant of the full-access email is also refused for a non-owner', async () => {
      const inserts = installDb();
      const res = await invoke({
        body: baseBody({ email: '  Contact@WavesPestControl.COM  ', role: 'admin' }),
        technician: { id: 'admin-2', role: 'admin', email: 'virginia@wavespestcontrol.com' },
        techRole: 'admin',
      });
      expect(res.statusCode).toBe(403);
      expect(inserts).toHaveLength(0);
    });

    test('an IB_FULL_ACCESS_EMAILS override protects the NEW email at register too', async () => {
      process.env.IB_FULL_ACCESS_EMAILS = 'owner@example.test';
      const inserts = installDb();
      const res = await invoke({
        body: baseBody({ email: 'owner@example.test', role: 'admin' }),
        technician: { id: 'admin-2', role: 'admin', email: 'virginia@wavespestcontrol.com' },
        techRole: 'admin',
      });
      expect(res.statusCode).toBe(403);
      expect(inserts).toHaveLength(0);
    });

    test('a non-owner admin cannot register another admin account even with a non-owner email', async () => {
      const inserts = installDb();
      const res = await invoke({
        body: baseBody({ email: 'shadow-admin@wavespestcontrol.com', role: 'admin' }),
        technician: { id: 'admin-2', role: 'admin', email: 'virginia@wavespestcontrol.com' },
        techRole: 'admin',
      });
      expect(res.statusCode).toBe(403);
      expect(res.body.error).toMatch(/owner account/i);
      expect(inserts).toHaveLength(0);
    });
  });
});
