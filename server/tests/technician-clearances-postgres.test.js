/**
 * WDO and Arborjet clearances (owner 2026-12-25) on real PostgreSQL: a technician set to Off for the
 * clearance is not offered or given that work by any automatic path, still takes the rest of its line,
 * and the office is warned, not blocked. Also the migration's starting rows.
 *
 * DB-gated: skips without DATABASE_URL, runs in CI against the migrated database. Synthetic rows only,
 * inside a transaction that is rolled back.
 */
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const path = require('path');
const { randomUUID } = require('node:crypto');
const migration = require('../models/migrations/20261225040000_technician_clearances');
const jobMigration = require('../models/migrations/20261226230000_technician_job_skills');
const jobsNowMigration = require('../models/migrations/20261228220000_technician_job_skills_follow_sold_services');
const clearedMigration = require('../models/migrations/20261226010000_technician_clearances_default_cleared');
const { clearanceFor } = require('../services/auto-dispatch/service-category');
const capabilities = require('../services/technician-capabilities');
const { capabilityOffWarningsFor } = require('../services/technician-eligibility');
const { pickLineTechnician, resolveLineTechnician } = require('../services/scheduling/line-technician');
const { _internals: { assignableTechnicians } } = require('../services/scheduling/office-auto-technician');
const { _internals: { makeCapabilityFn } } = require('../services/auto-dispatch');

jest.setTimeout(60000);

const WDO = { service_type: 'WDO Inspection' };
const PALM = { service_type: 'Semiannual Palm Injection Service' };
const TERMITE = { service_type: 'Termite Spot Treatment Service' };
const SHRUB = { service_type: 'Bi-Monthly Tree & Shrub Care Service' };
const DAY = '2099-07-06';

describe('clearanceFor', () => {
  test('a key passed as the name (a key-only slot search) still names the clearance', () => {
    expect(clearanceFor({ serviceType: 'wdo_inspection' })).toBe('wdo');
    expect(clearanceFor({ serviceType: 'palm_injection_semiannual' })).toBe('arborjet');
    expect(clearanceFor({ serviceType: 'palm_treatment' })).toBeNull();
    expect(clearanceFor({})).toBeNull();
  });
});

describe('the auto-dispatch capability read', () => {
  test('Off for the clearance drops the technician; the category alone sets the score', () => {
    const read = makeCapabilityFn(new Map([
      ['hire:termite', { level: 'qualified', active: true }], ['hire:wdo', { level: 'review_required', active: false }],
    ]));
    expect(read('hire', ['termite', 'wdo'])).toBe('deactivated');
    expect(read('hire', ['termite'])).toBe('qualified');
    expect(read('hire', 'termite')).toBe('qualified');
    expect(read('owner', ['termite', 'wdo'])).toBe('missing');
  });
});

describeDb('clearances on PostgreSQL', () => {
  let database;
  let trx;
  let hire;
  let owner;

  const technician = async (extra = {}) => {
    const id = randomUUID();
    await trx('technicians').insert({ id, name: `Synthetic ${id.slice(0, 8)}`, role: 'technician', active: true, employment_status: 'active', field_dispatchable: true, ...extra });
    return id;
  };
  const rowsOf = (id) => trx('technician_capabilities').where({ technician_id: id }).whereIn('service_category', ['wdo', 'arborjet'])
    .orderBy('service_category').select('service_category', 'active');

  beforeAll(() => {
    const config = require(path.join(__dirname, '..', 'knexfile.js'));
    database = require('knex')(config.development || config);
  });
  afterAll(() => database.destroy());
  beforeEach(async () => {
    process.env.GATE_TECH_JOB_TYPE_CHECKS = 'true';
    process.env.GATE_SERVICE_LINE_MAP = 'live';
    delete process.env.GATE_TERRITORY_ROUTING;
    trx = await database.transaction();
    hire = await technician();
    owner = await technician();
    await capabilities.seedNewHireCapabilities(trx, hire);
    await trx('service_line_techs').del();
    await trx('service_line_techs').insert(['termite', 'lawn'].map((line) => ({ service_category: line, home_technician_id: hire, gap_technician_id: owner })));
  });
  afterEach(async () => {
    await trx.rollback();
    delete process.env.GATE_TECH_JOB_TYPE_CHECKS;
    delete process.env.GATE_SERVICE_LINE_MAP;
  });

  test.each([['WDO', WDO, TERMITE, 'wdo', 'WDO inspection'], ['Arborjet', PALM, SHRUB, 'arborjet', 'Arborjet injection']])('%s goes to the owner while the hire is Off for it; the rest of the line stays his', async (_name, needs, plain, clearance, label) => {
    await capabilities.writeCapabilities(trx, hire, [{ service_category: clearance, state: 'off' }], owner);
    const pick = (service) => pickLineTechnician(trx, { serviceType: service.service_type, date: DAY });
    expect(await pick(needs)).toMatchObject({ technicianId: owner, reason: 'gap_capability_off' });
    expect(await resolveLineTechnician(trx, { serviceType: needs.service_type, date: DAY })).toMatchObject({ technicianId: owner, reason: 'gap_capability_off' });
    expect(await pick(plain)).toMatchObject({ technicianId: hire, reason: 'home' });

    // Slot offers, the office Auto choice (as the visit and as an add-on), and the save-time check.
    const off = async (rows) => (await capabilities.inactiveCapabilitiesForServices(trx, [hire, owner], rows)).map((r) => r.technician_id);
    expect(await off([needs])).toEqual([hire]);
    expect(await off([plain])).toEqual([]);
    const auto = async (extra) => (await assignableTechnicians(trx, { day: DAY, ...extra })).map((t) => t.id);
    expect(await auto({ serviceType: needs.service_type })).not.toContain(hire);
    expect(await auto({ serviceType: needs.service_type })).toContain(owner);
    expect(await auto({ serviceType: plain.service_type, serviceAddons: [needs] })).not.toContain(hire);
    expect(await auto({ serviceType: plain.service_type })).toContain(hire);
    const refuse = (id, why) => new Error(`${id} ${why}`);
    await expect(capabilities.assertCapabilitiesActive(trx, hire, [{ id: 'v1', ...plain }, { id: 'v2', ...needs }], refuse))
      .rejects.toThrow(`v2 cannot be assigned to a technician deactivated for ${label}`);
    await expect(capabilities.assertCapabilitiesActive(trx, owner, [{ id: 'v2', ...needs }], refuse)).resolves.toBeUndefined();

    // The office may still assign by hand: one warning line.
    expect(await capabilityOffWarningsFor(hire, [needs], { conn: trx })).toHaveLength(1);

    await capabilities.writeCapabilities(trx, hire, [{ service_category: clearance, state: 'qualified' }], owner);
    expect(await pick(needs)).toMatchObject({ technicianId: hire, reason: 'home' });
    expect(await off([needs])).toEqual([]);
  });

  test('office Auto keeps the catalog line for the main service while job type checks are off: Off for general pest does not drop a lawn row', async () => {
    delete process.env.GATE_TECH_JOB_TYPE_CHECKS;
    const palm = await trx('services').where({ service_key: 'palm_treatment' }).first('id', 'service_key', 'name');
    await capabilities.writeCapabilities(trx, hire, [{ service_category: 'general', state: 'off' }, { service_category: 'arborjet', state: 'off' }], owner);
    const auto = async (serviceType, extra) => (await assignableTechnicians(trx, { day: DAY, serviceType, ...extra })).map((t) => t.id);
    expect(await auto(palm.name, { serviceId: palm.id, serviceKey: palm.service_key })).toContain(hire);
    expect(await auto(PALM.service_type)).not.toContain(hire);
  });

  test('the migration starts everyone not taking field work at Off, leaves the rest alone, and goes down and up', async () => {
    const prospective = await technician({ active: false, employment_status: 'prospective' });
    const notYetInField = await technician({ field_dispatchable: false });
    await jobsNowMigration.down(trx); // these two came after this one, so they are undone first
    await jobMigration.down(trx);
    await migration.down(trx);
    expect(await rowsOf(hire)).toEqual([]);
    await migration.up(trx);
    await migration.up(trx);
    const off = [{ service_category: 'arborjet', active: false }, { service_category: 'wdo', active: false }];
    expect(await rowsOf(prospective)).toEqual(off);
    expect(await rowsOf(notYetInField)).toEqual(off);
    expect(await rowsOf(owner)).toEqual([]);
  });

  test('a new hire starts Cleared and is given the work', async () => {
    for (const needs of [WDO, PALM]) {
      expect(await pickLineTechnician(trx, { serviceType: needs.service_type, date: DAY })).toMatchObject({ technicianId: hire, reason: 'home' });
    }
    const states = Object.fromEntries((await capabilities.listCapabilities(trx, hire)).map((c) => [c.service_category, c.state]));
    expect(states).toMatchObject({ wdo: 'qualified', arborjet: 'qualified', termite: 'review_required' });
  });

  test('the second migration clears every technician and keeps who verified a row already Cleared', async () => {
    const prospective = await technician({ active: false, employment_status: 'prospective' });
    await jobsNowMigration.down(trx); // these two came after this one, so they are undone first
    await jobMigration.down(trx);
    await migration.down(trx);
    await migration.up(trx);
    await capabilities.writeCapabilities(trx, hire, [{ service_category: 'wdo', state: 'qualified' }], owner);
    await clearedMigration.up(trx);
    await clearedMigration.up(trx);
    const on = [{ service_category: 'arborjet', active: true }, { service_category: 'wdo', active: true }];
    for (const id of [prospective, hire, owner]) expect(await rowsOf(id)).toEqual(on);
    const everyone = await trx('technicians').count('* as n').first();
    const cleared = await trx('technician_capabilities').whereIn('service_category', ['wdo', 'arborjet']).where({ active: true, capability_level: 'qualified' }).count('* as n').first();
    expect(Number(cleared.n)).toBe(2 * Number(everyone.n));
    expect(await trx('technician_capabilities').where({ technician_id: hire, service_category: 'wdo' }).first('source', 'verified_by')).toEqual({ source: 'admin', verified_by: owner });
  });
});
