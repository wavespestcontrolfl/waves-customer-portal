// Team tab capabilities editor (Field Team Program, Phase 0 item 4):
// GET/PUT /admin/timetracking/technicians/:id/capabilities, the roster
// summary, and the new-hire seed on create. Mock style mirrors
// admin-timetracking-employment-status.test.js.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/time-tracking', () => ({}));
jest.mock('../services/push-notifications', () => ({ deactivateStaffUser: jest.fn(async () => 1) }));
jest.mock('../sockets', () => ({ disconnectStaffSockets: jest.fn() }));
jest.mock('../services/tech-photo', () => ({ resolveTechPhotoUrl: jest.fn(async (_k, fallback) => fallback) }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (_req, _res, next) => next(),
}));
jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn().mockImplementation(() => ({ send: jest.fn() })),
  PutObjectCommand: jest.fn(), GetObjectCommand: jest.fn(), DeleteObjectCommand: jest.fn(),
}));
jest.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: jest.fn() }));

const db = require('../models/db');
const router = require('../routes/admin-timetracking');
const {
  createTechnician, getTechnicianCapabilities, listTechnicians, putTechnicianCapabilities,
} = router._handlers;
const {
  EDITOR_CATEGORIES, normalizeCapabilityEntries, stateOf,
} = require('../services/technician-capabilities');

const { JOB_SKILLS, jobsOf } = require('../services/technician-skills');

const TECH = {
  id: 'tech-1', name: 'Jordan Reyes', email: 'jordan@wavespestcontrol.com', role: 'technician',
  active: true, employment_status: 'active', field_dispatchable: true,
};

function makeChain({ rows = [], first, returning = [] } = {}) {
  const chain = {};
  for (const m of ['insert', 'orderBy', 'orderByRaw', 'select', 'update', 'where', 'whereNot', 'whereIn', 'whereNotIn', 'whereNotNull', 'whereRaw', 'forUpdate', 'leftJoin', 'onConflict']) {
    chain[m] = jest.fn(() => chain);
  }
  chain.first = jest.fn(async () => first);
  chain.returning = jest.fn(async () => returning);
  chain.ignore = jest.fn(async () => undefined);
  chain.merge = jest.fn(async () => undefined);
  chain.then = (res, rej) => Promise.resolve(rows).then(res, rej);
  return chain;
}

function response() {
  return { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
}

async function invoke(handler, req) {
  const res = response();
  const next = jest.fn();
  await handler(req, res, next);
  if (next.mock.calls[0]?.[0]) throw next.mock.calls[0][0];
  return res;
}

// A fake connection keyed by table: `capRows` answers the joined
// capabilities read, `futureVisits` the offboarding-style visit list, and
// every technician_capabilities write is captured on `writes`.
function fakeConn({ tech = TECH, capRows = [], futureVisits = [] } = {}) {
  const writes = [];
  const merges = [];
  const conn = jest.fn((table) => {
    if (table === 'technicians') return makeChain({ first: tech });
    if (table === 'technician_capabilities as tc') return makeChain({ rows: capRows });
    if (table === 'scheduled_services as s') return makeChain({ rows: futureVisits });
    if (table === 'technician_capabilities') {
      const chain = makeChain({ rows: capRows });
      chain.insert = jest.fn((row) => { writes.push(row); return chain; });
      chain.merge = jest.fn(async (cols) => { merges.push(cols); });
      return chain;
    }
    throw new Error(`Unexpected table: ${table}`);
  });
  conn.fn = { now: jest.fn(() => 'NOW') };
  conn.raw = jest.fn(async () => undefined);
  conn.writes = writes;
  conn.merges = merges;
  return conn;
}

function installDb(conn) {
  db.mockImplementation((...args) => conn(...args));
  db.fn = conn.fn;
  db.raw = conn.raw;
  db.transaction = jest.fn(async (cb) => cb(conn));
}

beforeEach(() => jest.clearAllMocks());

describe('stateOf / normalizeCapabilityEntries', () => {
  test('rows map to the three states auto-dispatch already understands; no row is unset', () => {
    expect(stateOf(null)).toBe('unset');
    expect(stateOf({ capability_level: 'qualified', active: true })).toBe('qualified');
    expect(stateOf({ capability_level: 'review_required', active: true })).toBe('review_required');
    expect(stateOf({ capability_level: 'qualified', active: false })).toBe('off');
  });

  test('rejects unknown categories, unknown states, duplicates, and oversized notes', () => {
    expect(normalizeCapabilityEntries(undefined).error).toMatch(/non-empty array/);
    expect(normalizeCapabilityEntries([]).error).toMatch(/non-empty array/);
    expect(normalizeCapabilityEntries([{ service_category: 'plumbing', state: 'qualified' }]).error).toMatch(/service_category/);
    expect(normalizeCapabilityEntries([{ service_category: 'lawn', state: 'expert' }]).error).toMatch(/state/);
    expect(normalizeCapabilityEntries([{ service_category: 'wdo', state: 'review_required' }]).error).toBe('state must be one of qualified, off');
    expect(normalizeCapabilityEntries([{ service_category: 'wdo', state: 'qualified' }]).entries).toHaveLength(1);
    expect(normalizeCapabilityEntries([
      { service_category: 'lawn', state: 'qualified' }, { service_category: 'lawn', state: 'off' },
    ]).error).toMatch(/more than once/);
    expect(normalizeCapabilityEntries([{ service_category: 'lawn', state: 'off', notes: 'x'.repeat(501) }]).error).toMatch(/500/);
    expect(normalizeCapabilityEntries([{ service_category: 'lawn', state: 'off', notes: 42 }]).error).toMatch(/notes/);
    expect(normalizeCapabilityEntries([{ service_category: 'lawn', state: 'off', expected_updated_at: 'yesterday' }]).error).toMatch(/expected_updated_at/);
    const ok = normalizeCapabilityEntries([{ service_category: 'lawn', state: 'qualified', notes: '  saw the fungicide round  ', expected_updated_at: '2026-09-05T10:00:00.000Z' }]);
    expect(ok.entries).toEqual([{ service_category: 'lawn', state: 'qualified', notes: 'saw the fungicide round', expected_updated_at: '2026-09-05T10:00:00.000Z' }]);
    // omitted note → undefined (preserve); '' or null → null (clear); omitted baseline → undefined (no check); null → "I saw no row"
    const [omitted, cleared, nulled] = normalizeCapabilityEntries([
      { service_category: 'lawn', state: 'off' },
      { service_category: 'rodent', state: 'off', notes: '' },
      { service_category: 'termite', state: 'off', notes: null, expected_updated_at: null },
    ]).entries;
    expect(omitted).toEqual({ service_category: 'lawn', state: 'off', notes: undefined, expected_updated_at: undefined });
    expect(cleared.notes).toBeNull();
    expect(nulled).toMatchObject({ notes: null, expected_updated_at: null });
  });
});

describe('GET /technicians/:id/capabilities', () => {
  test('returns every category, missing rows as unset, with the verifier name', async () => {
    installDb(fakeConn({
      capRows: [
        { service_category: 'lawn', capability_level: 'qualified', active: true, source: 'admin', notes: null, verified_by: 'adam', verified_by_name: 'Adam', verified_at: 'T1', updated_at: 'T1' },
        { service_category: 'termite', capability_level: 'review_required', active: false, source: 'admin', notes: 'not yet', verified_by: 'adam', verified_by_name: 'Adam', verified_at: 'T2', updated_at: 'T2' },
      ],
    }));
    const res = await invoke(getTechnicianCapabilities, { params: { id: 'tech-1' } });
    expect(res.statusCode).toBe(200);
    expect(res.body.capabilities.map((c) => c.service_category)).toEqual(EDITOR_CATEGORIES);
    const byCat = Object.fromEntries(res.body.capabilities.map((c) => [c.service_category, c]));
    expect(byCat.lawn).toMatchObject({ state: 'qualified', verified_by_name: 'Adam', label: 'Lawn, tree & shrub' });
    expect(byCat.termite).toMatchObject({ state: 'off', notes: 'not yet' });
    expect(byCat.general).toMatchObject({ state: 'unset', verified_by: null, notes: null });
  });

  test('404 for an unknown technician', async () => {
    installDb(fakeConn({ tech: null }));
    const res = await invoke(getTechnicianCapabilities, { params: { id: 'nope' } });
    expect(res.statusCode).toBe(404);
  });
});

describe('PUT /technicians/:id/capabilities', () => {
  test('400 on a bad body before any transaction', async () => {
    installDb(fakeConn());
    const res = await invoke(putTechnicianCapabilities, {
      params: { id: 'tech-1' }, technicianId: 'adam',
      body: { capabilities: [{ service_category: 'lawn', state: 'expert' }] },
    });
    expect(res.statusCode).toBe(400);
    expect(db.transaction).not.toHaveBeenCalled();
  });

  test('a group sets every job in it, with the caller as verifier; Off flips active and keeps the level column mergeable-safe', async () => {
    const conn = fakeConn({
      futureVisits: [
        { id: 'v1', scheduled_date: '2026-09-10', service_type: 'Lawn Fertilization', first_name: 'Pat', last_name: 'Lee' },
        { id: 'v2', scheduled_date: '2026-09-11', service_type: 'Quarterly Pest Control', first_name: 'Sam', last_name: 'Ng' },
      ],
    });
    installDb(conn);
    const res = await invoke(putTechnicianCapabilities, {
      params: { id: 'tech-1' }, technicianId: 'adam',
      body: {
        capabilities: [
          { service_category: 'general', state: 'qualified', notes: 'ride-along 9/4' },
          { service_category: 'lawn', state: 'off' },
        ],
      },
    });
    expect(res.statusCode).toBe(200);
    const written = Object.fromEntries(conn.writes.map((row, i) => [row.service_category, { row, merged: conn.merges[i] }]));
    expect(Object.keys(written).sort()).toEqual(['general', 'lawn', ...jobsOf('general'), ...jobsOf('lawn')].sort());
    expect(written['general.bed_bugs'].row).toMatchObject({
      technician_id: 'tech-1', capability_level: 'qualified', active: true,
      source: 'admin', notes: null, verified_by: 'adam', verified_at: 'NOW',
    });
    // The note goes on the group's own row.
    expect(written.general.row.notes).toBe('ride-along 9/4');
    expect(written.general.merged).toContain('notes');
    expect(written['lawn.fungus'].row).toMatchObject({
      technician_id: 'tech-1', active: false, verified_by: 'adam', notes: null,
    });
    // The Off write must NOT overwrite an existing level on conflict — only
    // `active` (and the audit stamps) merge, so turning it back on restores
    // the prior level.
    expect(written['general.bed_bugs'].merged).toEqual(expect.arrayContaining(['capability_level', 'active', 'verified_by']));
    // Off keeps the level; an OMITTED note keeps the stored note (not merged)
    expect(written['lawn.fungus'].merged).not.toContain('capability_level');
    expect(written['lawn.fungus'].merged).not.toContain('notes');
    // Only the lawn visit is reported back for manual reassignment; the
    // pest visit is unaffected by turning lawn off. Nothing is moved.
    expect(res.body.futureAssignedVisits).toEqual([
      { id: 'v1', scheduledDate: '2026-09-10', serviceType: 'Lawn Fertilization', customerName: 'Pat Lee' },
    ]);
    expect(res.body.capabilities).toHaveLength(EDITOR_CATEGORIES.length);
  });

  test('no future-visit read when nothing is turned off; 404 for an unknown tech', async () => {
    const conn = fakeConn();
    installDb(conn);
    const res = await invoke(putTechnicianCapabilities, {
      params: { id: 'tech-1' }, technicianId: 'adam',
      body: { capabilities: [{ service_category: 'mosquito', state: 'review_required' }] },
    });
    expect(res.statusCode).toBe(200);
    expect(conn.mock.calls.map((c) => c[0])).not.toContain('scheduled_services as s');
    expect(res.body.futureAssignedVisits).toEqual([]);

    installDb(fakeConn({ tech: null }));
    const missing = await invoke(putTechnicianCapabilities, {
      params: { id: 'nope' }, technicianId: 'adam',
      body: { capabilities: [{ service_category: 'mosquito', state: 'qualified' }] },
    });
    expect(missing.statusCode).toBe(404);
  });
});

describe('PUT /technicians/:id/capabilities — optimistic baseline', () => {
  function connWithRow(currentUpdatedAt) {
    const conn = fakeConn();
    const inner = conn.getMockImplementation();
    conn.mockImplementation((table) => {
      if (table === 'technician_employment_periods') {
        const c = makeChain({ first: null });
        for (const m of ['whereNull', 'whereNotNull', 'whereNot', 'orderBy', 'insert', 'update', 'del']) c[m] = jest.fn(() => c);
        return c;
      }
      if (table === 'technician_capabilities') {
        const chain = inner(table);
        chain.first = jest.fn(async () => (currentUpdatedAt === undefined ? undefined : { updated_at: currentUpdatedAt }));
        return chain;
      }
      return inner(table);
    });
    return conn;
  }

  test('a matching baseline writes; a mismatched one is refused 409 CAPABILITY_STALE naming the category, nothing written', async () => {
    let conn = connWithRow(new Date('2026-09-05T10:00:00.000Z'));
    installDb(conn);
    const ok = await invoke(putTechnicianCapabilities, {
      params: { id: 'tech-1' }, technicianId: 'adam',
      body: { capabilities: [{ service_category: 'lawn', state: 'qualified', expected_updated_at: '2026-09-05T10:00:00Z' }] },
    });
    expect(ok.statusCode).toBe(200);
    expect(conn.writes.length).toBeGreaterThan(0);

    conn = connWithRow(new Date('2026-09-05T10:05:00.000Z'));
    installDb(conn);
    const stale = await invoke(putTechnicianCapabilities, {
      params: { id: 'tech-1' }, technicianId: 'adam',
      body: { capabilities: [{ service_category: 'lawn', state: 'qualified', expected_updated_at: '2026-09-05T10:00:00Z' }] },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.body).toMatchObject({ code: 'CAPABILITY_STALE', service_category: 'lawn' });
    expect(conn.writes).toHaveLength(0);
  });

  test('a valid first entry followed by a stale second one: the error escapes the transaction (everything rolls back), response is 409', async () => {
    const conn = fakeConn();
    const inner = conn.getMockImplementation();
    let capReads = 0;
    conn.mockImplementation((table) => {
      const chain = inner(table);
      if (table === 'technician_employment_periods') {
        const c = makeChain({ first: null });
        for (const m of ['whereNull', 'whereNotNull', 'whereNot', 'orderBy', 'insert', 'update', 'del']) c[m] = jest.fn(() => c);
        return c;
      }
      if (table === 'technician_capabilities') {
        // first entry (general) matches its baseline; second (lawn) does not
        chain.first = jest.fn(async () => (capReads++ === 0
          ? { updated_at: new Date('2026-09-05T10:00:00.000Z') }
          : { updated_at: new Date('2026-09-05T10:05:00.000Z') }));
      }
      return chain;
    });
    installDb(conn);
    const res = await invoke(putTechnicianCapabilities, {
      params: { id: 'tech-1' }, technicianId: 'adam',
      body: { capabilities: [
        { service_category: 'general', state: 'qualified', expected_updated_at: '2026-09-05T10:00:00Z' },
        { service_category: 'lawn', state: 'off', expected_updated_at: '2026-09-05T10:00:00Z' },
      ] },
    });
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: 'CAPABILITY_STALE', service_category: 'lawn' });
    // Every baseline is checked before the first write, and the transaction callback REJECTED (a normal
    // return would have committed).
    expect(conn.writes).toHaveLength(0);
    await expect(db.transaction.mock.results[0].value).rejects.toMatchObject({ code: 'CAPABILITY_STALE' });
  });

  test('"I saw no row" (null) is stale once a row exists; an omitted baseline never reads the row', async () => {
    let conn = connWithRow(new Date('2026-09-05T10:00:00.000Z'));
    installDb(conn);
    const stale = await invoke(putTechnicianCapabilities, {
      params: { id: 'tech-1' }, technicianId: 'adam',
      body: { capabilities: [{ service_category: 'lawn', state: 'qualified', expected_updated_at: null }] },
    });
    expect(stale.statusCode).toBe(409);
    conn = connWithRow(undefined);
    installDb(conn);
    const fresh = await invoke(putTechnicianCapabilities, {
      params: { id: 'tech-1' }, technicianId: 'adam',
      body: { capabilities: [{ service_category: 'lawn', state: 'qualified', expected_updated_at: null }] },
    });
    expect(fresh.statusCode).toBe(200);
    conn = connWithRow(new Date('2026-09-05T10:00:00.000Z'));
    installDb(conn);
    const unchecked = await invoke(putTechnicianCapabilities, {
      params: { id: 'tech-1' }, technicianId: 'adam',
      body: { capabilities: [{ service_category: 'lawn', state: 'qualified' }] },
    });
    expect(unchecked.statusCode).toBe(200);
    const capChains = conn.mock.results.filter((r, i) => conn.mock.calls[i][0] === 'technician_capabilities').map((r) => r.value);
    expect(capChains.some((c) => c.first.mock.calls.length)).toBe(false);
  });
});

describe('roster summary + new-hire seed', () => {
  test('GET /technicians carries per-tech counts of jobs; a tech with no rows is fully unset', async () => {
    const techs = [
      { ...TECH },
      { ...TECH, id: 'tech-2', name: 'Tech #2', employment_status: 'prospective', active: false, field_dispatchable: false },
    ];
    const conn = jest.fn((table) => {
      if (table === 'technicians') return makeChain({ rows: techs });
      if (table === 'technician_employment_periods') {
        const c = makeChain({ first: null });
        for (const m of ['whereNull', 'whereNotNull', 'whereNot', 'orderBy', 'insert', 'update', 'del']) c[m] = jest.fn(() => c);
        return c;
      }
      if (table === 'technician_capabilities') {
        return makeChain({
          rows: [
            { technician_id: 'tech-1', service_category: 'general.bed_bugs', capability_level: 'qualified', active: true },
            { technician_id: 'tech-1', service_category: 'lawn.fungus', capability_level: 'review_required', active: true },
            { technician_id: 'tech-1', service_category: 'termite.slab', capability_level: 'qualified', active: false },
          ],
        });
      }
      throw new Error(`Unexpected table: ${table}`);
    });
    installDb(conn);
    const res = await invoke(listTechnicians, { technician: { role: 'admin' } });
    expect(res.statusCode).toBe(200);
    const [t1, t2] = res.body.technicians;
    expect(t1.capability_summary).toEqual({ qualified: 1, review_required: 1, off: 1, unset: JOB_SKILLS.length - 3 });
    expect(t2.capability_summary).toEqual({ qualified: 0, review_required: 0, off: 0, unset: JOB_SKILLS.length });
    // Non-admin roster readers get the summary too (not PII), never payroll.
    const asTech = await invoke(listTechnicians, { technician: { role: 'technician' } });
    expect(asTech.body.technicians[0]).toHaveProperty('capability_summary');
    expect(asTech.body.technicians[0]).not.toHaveProperty('pay_rate');
  });

  test('GET /technicians: a technician reads its own phone and email but never a coworker\'s; an admin reads both', async () => {
    const techs = [
      { ...TECH, phone: '+19415550100' },
      { ...TECH, id: 'tech-2', name: 'Tech #2', email: 'tech2@example.com', phone: '+19415550101' },
    ];
    installDb(jest.fn((table) => {
      if (table === 'technicians') return makeChain({ rows: techs });
      if (table === 'technician_capabilities') return makeChain({ rows: [] });
      throw new Error(`Unexpected table: ${table}`);
    }));
    const asSelf = await invoke(listTechnicians, { technician: { id: 'tech-2', role: 'technician' }, technicianId: 'tech-2' });
    const [coworker, self] = asSelf.body.technicians;
    expect(coworker).toMatchObject({ id: 'tech-1', name: 'Jordan Reyes' });
    expect(coworker).not.toHaveProperty('phone');
    expect(coworker).not.toHaveProperty('email');
    expect(self).toMatchObject({ id: 'tech-2', phone: '+19415550101', email: 'tech2@example.com' });
    const asAdmin = await invoke(listTechnicians, { technician: { id: 'adam', role: 'admin' }, technicianId: 'adam' });
    expect(asAdmin.body.technicians.map((t) => [t.phone, t.email])).toEqual([
      ['+19415550100', 'jordan@wavespestcontrol.com'],
      ['+19415550101', 'tech2@example.com'],
    ]);
  });

  test('GATE_TECH_WORK_DAYS: the roster carries work_days and workDaysEnabled only while the gate is on; non-admin readers never see work_days', async () => {
    const techs = [{ ...TECH, work_days: [1, 2, 3, 4] }];
    const conn = jest.fn((table) => {
      if (table === 'technicians') return makeChain({ rows: techs });
      if (table === 'technician_capabilities') return makeChain({ rows: [] });
      throw new Error(`Unexpected table: ${table}`);
    });
    installDb(conn);
    try {
      const off = await invoke(listTechnicians, { technician: { role: 'admin' } });
      expect(off.body).not.toHaveProperty('workDaysEnabled');
      expect(off.body.technicians[0]).not.toHaveProperty('work_days');

      process.env.GATE_TECH_WORK_DAYS = 'true';
      const on = await invoke(listTechnicians, { technician: { role: 'admin' } });
      expect(on.body.workDaysEnabled).toBe(true);
      expect(on.body.technicians[0].work_days).toEqual([1, 2, 3, 4]);
      const asTech = await invoke(listTechnicians, { technician: { role: 'technician' } });
      expect(asTech.body.technicians[0]).not.toHaveProperty('work_days');
    } finally {
      delete process.env.GATE_TECH_WORK_DAYS;
    }
  });

  test('GATE_TECH_SHIFT_HOURS: the roster carries the shift hours as HH:MM and shiftHoursEnabled only while the gate is on; non-admin readers never see them', async () => {
    const techs = [{ ...TECH, shift_start: '07:00:00', shift_end: '17:30:00' }];
    installDb(jest.fn((table) => {
      if (table === 'technicians') return makeChain({ rows: techs });
      if (table === 'technician_capabilities') return makeChain({ rows: [] });
      throw new Error(`Unexpected table: ${table}`);
    }));
    try {
      const off = await invoke(listTechnicians, { technician: { role: 'admin' } });
      expect(off.body).not.toHaveProperty('shiftHoursEnabled');
      expect(off.body.technicians[0]).not.toHaveProperty('shift_start');
      expect(off.body.technicians[0]).not.toHaveProperty('shift_end');

      process.env.GATE_TECH_SHIFT_HOURS = 'true';
      const on = await invoke(listTechnicians, { technician: { role: 'admin' } });
      expect(on.body.shiftHoursEnabled).toBe(true);
      expect(on.body.technicians[0]).toMatchObject({ shift_start: '07:00', shift_end: '17:30' });
      const asTech = await invoke(listTechnicians, { technician: { role: 'technician' } });
      expect(asTech.body.technicians[0]).not.toHaveProperty('shift_start');
      expect(asTech.body.technicians[0]).not.toHaveProperty('shift_end');
    } finally {
      delete process.env.GATE_TECH_SHIFT_HOURS;
    }
  });

  test('creating a technician seeds every category at review_required on the same transaction', async () => {
    const conn = fakeConn();
    // createTechnician: email probe (first → none), then the insert.
    const probe = makeChain({ first: undefined });
    const insert = makeChain({ returning: [{ ...TECH, id: 'new-1' }] });
    const techQueue = [probe, insert];
    conn.mockImplementation((table) => {
      if (table === 'technicians') return techQueue.shift();
      if (table === 'technician_employment_periods') {
        const c = makeChain({ first: null });
        for (const m of ['whereNull', 'whereNotNull', 'whereNot', 'orderBy', 'insert', 'update', 'del']) c[m] = jest.fn(() => c);
        return c;
      }
      if (table === 'technician_capabilities') {
        const chain = makeChain();
        chain.insert = jest.fn((rows) => { conn.writes.push(rows); return chain; });
        return chain;
      }
      throw new Error(`Unexpected table: ${table}`);
    });
    installDb(conn);
    const res = await invoke(createTechnician, { body: { name: 'Casey', email: 'casey@example.com' } });
    expect(res.statusCode).toBe(200);
    expect(conn.writes).toHaveLength(1);
    const rows = conn.writes[0];
    expect(rows.map((r) => r.service_category)).toEqual(EDITOR_CATEGORIES);
    for (const r of rows) {
      // WDO and Arborjet: a new hire starts Cleared for both (owner 2026-12-26).
      const level = ['wdo', 'arborjet'].includes(r.service_category) ? 'qualified' : 'review_required';
      expect(r).toMatchObject({ technician_id: 'new-1', capability_level: level, active: true, source: 'system_default' });
    }
  });

  test('creating a pest-only technician seeds lawn and exclusion off while keeping pest lines review_required', async () => {
    const { defaultOffCategoriesForJobTitle, seedNewHireCapabilities } = require('../services/technician-capabilities');
    expect(defaultOffCategoriesForJobTitle('Pest Control Technician')).toEqual(['lawn', 'exclusion']);
    expect(defaultOffCategoriesForJobTitle('Lead Pest Technician')).toEqual(['lawn', 'exclusion']);
    expect(defaultOffCategoriesForJobTitle('Lawn & Pest Technician')).toEqual([]);
    expect(defaultOffCategoriesForJobTitle('Exclusion Specialist')).toEqual([]);
    expect(defaultOffCategoriesForJobTitle('')).toEqual([]);

    const conn = fakeConn();
    await seedNewHireCapabilities(conn, 'tech-pest', { jobTitle: 'Pest Control Technician' });
    expect(conn.writes).toHaveLength(1);
    const byCat = Object.fromEntries(conn.writes[0].map((r) => [r.service_category, r]));
    expect(byCat.lawn.active).toBe(false);
    expect(byCat.exclusion.active).toBe(false);
    expect(byCat['lawn.fungus'].active).toBe(false);
    expect(byCat['general.bed_bugs'].active).toBe(true);
    expect(byCat.general.active).toBe(true);
    expect(byCat.mosquito.active).toBe(true);
    expect(byCat.rodent.active).toBe(true);
    expect(byCat.termite.active).toBe(true);
  });
});
