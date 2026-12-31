/**
 * Staff > Skills by job (owner 2026-12-26): every service that is sold has a job, a job turned Off keeps that work,
 * and only that work, from the technician at every place skills are read, and a group's own row follows its jobs.
 *
 * The database half skips without DATABASE_URL and runs in CI against the migrated database. Synthetic rows only,
 * inside a transaction that is rolled back.
 */
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const path = require('path');
const { randomUUID } = require('node:crypto');
const firstJobs = require('../models/migrations/20261226230000_technician_job_skills');
const jobsNow = require('../models/migrations/20261228220000_technician_job_skills_follow_sold_services');
const { JOB_SKILLS, jobsOf, skillNeeds } = require('../services/technician-skills');
const { RETIRED_SALE_SERVICE_KEYS } = require('../services/pricing-engine/retired-sale-catalog');
const { CAPABILITY_CATEGORIES } = require('../services/auto-dispatch/service-category');
const capabilities = require('../services/technician-capabilities');
const { capabilityOffWarningsFor } = require('../services/technician-eligibility');
const { lineOfferRanking, pickLineTechnician } = require('../services/scheduling/line-technician');
const { _internals: { assignableTechnicians } } = require('../services/scheduling/office-auto-technician');
const { normalizePreferences } = require('../services/auto-dispatch/preferences');
const { _internals: { makeCapabilityFn } } = require('../services/auto-dispatch');

jest.setTimeout(60000);

const DAY = '2099-07-06';
const jobOf = (serviceType) => skillNeeds({ serviceType })[0];

describe('which job a service is', () => {
  test('the migration and the code hold the same jobs', () => {
    expect([...jobsNow.JOBS].sort()).toEqual([...JOB_SKILLS].sort());
    expect(new Set(JOB_SKILLS.map((skill) => skill.split('.')[0]))).toEqual(new Set(CAPABILITY_CATEGORIES));
  });

  test.each([
    ['Quarterly Pest Control Service', 'general.general_pest'],
    ['Cockroach Treatment Service', 'general.cockroach'],
    ['Cockroach Treatment Service (Vehicle)', 'general.cockroach'],
    ['Bed Bug Treatment Service', 'general.bed_bugs'],
    ['Flea Control Service', 'general.fleas'],
    ['One-Time Mosquito Control Service', 'mosquito.one_time'],
    ['Every 6 Weeks Lawn Care Service', 'lawn.lawn_care'],
    ['Lawn Fertilization & Weed Control Service', 'lawn.lawn_care'],
    ['Lawn Care + Pest Control', 'lawn.lawn_care'],
    ['Tree & Shrub Care Service', 'lawn.tree_shrub'],
    ['Rodent Trap Check', 'rodent.trap_checks'],
    ['Rodent Exclusion Service', 'exclusion.sealing'],
    ['Slab Pre-Treat Termite Service', 'termite.slab'],
    ['Termite Foam Service', 'termite.foam_spot'],
    ['Termite Spot Treatment Service', 'termite.foam_spot'],
  ])('%s is %s', (name, job) => expect(jobOf(name)).toBe(job));

  // Off the list, and still on the books of whoever has one.
  test.each([
    ['Initial Native Roach Knockdown Service', 'general.cockroach'],
    ['German Roach Cleanout Service', 'general.cockroach'],
    ['pest_initial_german_knockdown', 'general.cockroach'],
    ['Initial Pest Cleanout Service', 'general.general_pest'],
    ['Fire Ant Treatment Service', 'general.general_pest'],
    ['Tick Control Service', 'general.fleas'],
    ['Core Aeration Service', 'lawn.lawn_care'],
    ['Rodent Wire Mesh Exclusion Service', 'exclusion.sealing'],
    ['Roof-Entry Cover / Bird Box Service', 'exclusion.sealing'],
    ['Termite Pretreatment Service', 'termite.slab'],
    ['Termite Liquid Treatment Service', 'termite.foam_spot'],
    ['Termite Trenching Service', 'termite.foam_spot'],
  ])('booked before, %s is %s', (name, job) => expect(jobOf(name)).toBe(job));

  test('powderpost beetle work is the Bora-Care job, by its library row', () => {
    const catalog = { service_key: 'powderpost_beetle', category: 'termite', name: 'Powderpost Beetle Treatment Service' };
    expect(skillNeeds({ catalog, serviceKey: catalog.service_key, serviceType: catalog.name })).toEqual(['termite.bora_care', 'termite']);
  });

  test('a combined visit needs every job it names in the group', () => {
    expect(skillNeeds({ serviceType: 'Lawn Care + Tree & Shrub' })).toEqual(['lawn.lawn_care', 'lawn.tree_shrub', 'lawn']);
    expect(skillNeeds({ serviceType: 'lawn_care+tree_shrub' })).toEqual(['lawn.lawn_care', 'lawn.tree_shrub', 'lawn']);
    expect(skillNeeds({ serviceType: 'Lawn Care + Pest Control' })).toEqual(['lawn.lawn_care', 'lawn']);
  });

  test('the free assessment follows its group, not lawn care', () => {
    expect(skillNeeds({ line: 'lawn', serviceKey: 'lawn_inspection', serviceType: 'Waves Assessment' })).toEqual(['lawn']);
    expect(skillNeeds({ line: 'general', catalog: { service_key: 'lawn_inspection', name: 'Waves Assessment' } })).toEqual(['general']);
  });

  test('a service that fits no job needs its group alone; WDO and Arborjet need the group and the clearance', () => {
    expect(skillNeeds({ serviceType: 'Something New' })).toEqual(['general']);
    expect(skillNeeds({ serviceType: 'WDO Inspection' })).toEqual(['termite', 'wdo']);
    expect(skillNeeds({ serviceType: 'Palm Injection Service' })).toEqual(['lawn', 'arborjet']);
  });
});

describe('auto-dispatch', () => {
  test('one job Off in a combined visit drops the technician', () => {
    const read = makeCapabilityFn(new Map([
      ['hire:lawn', { level: 'review_required', active: true }],
      ['hire:lawn.lawn_care', { level: 'qualified', active: true }], ['hire:lawn.tree_shrub', { level: 'qualified', active: false }],
    ]));
    expect(read('hire', normalizePreferences(null, 'Lawn Care + Tree & Shrub').capability_categories)).toBe('deactivated');
  });

  test('Off for the job drops the technician; the rest of the group does not', () => {
    const read = makeCapabilityFn(new Map([
      ['hire:general', { level: 'review_required', active: true }],
      ['hire:general.bed_bugs', { level: 'qualified', active: false }], ['hire:general.general_pest', { level: 'qualified', active: true }],
    ]));
    const verdict = (name) => read('hire', normalizePreferences(null, name).capability_categories);
    expect(verdict('Bed Bug Treatment Service')).toBe('deactivated');
    expect(verdict('Quarterly Pest Control Service')).toBe('qualified');
    expect(normalizePreferences(null, 'Bed Bug Treatment Service').service_category).toBe('general');
  });
});

describeDb('jobs on PostgreSQL', () => {
  let database;
  let trx;
  let hire;
  let owner;
  const BED_BUGS = { service_type: 'Bed Bug Treatment Service' };
  const PEST = { service_type: 'Quarterly Pest Control Service' };

  const technician = async () => {
    const id = randomUUID();
    await trx('technicians').insert({ id, name: `Synthetic ${id.slice(0, 8)}`, role: 'technician', active: true, employment_status: 'active', field_dispatchable: true });
    return id;
  };
  const set = (entries) => capabilities.writeCapabilities(trx, hire, entries, owner);
  const states = async () => Object.fromEntries((await capabilities.listCapabilities(trx, hire)).map((c) => [c.service_category, c.state]));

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
    await trx('service_line_techs').insert({ service_category: 'general', home_technician_id: hire, gap_technician_id: owner });
  });
  afterEach(async () => {
    await trx.rollback();
    delete process.env.GATE_TECH_JOB_TYPE_CHECKS;
    delete process.env.GATE_SERVICE_LINE_MAP;
  });

  test('every service in the library has a job, the free assessment apart', async () => {
    const rows = await trx('services').select('service_key', 'category', 'name');
    const without = rows.filter((row) => !skillNeeds({ catalog: row, serviceKey: row.service_key, serviceType: row.name }).some((skill) => /\.|wdo|arborjet/.test(skill)));
    expect(without.map((row) => row.service_key)).toEqual(['lawn_inspection']);
  });

  test('every job is work that is still sold', async () => {
    const rows = await trx('services').where({ is_active: true, is_archived: false }).select('service_key', 'category', 'name');
    const sold = rows.filter((row) => !RETIRED_SALE_SERVICE_KEYS.has(row.service_key));
    const jobs = new Set(sold.map((row) => skillNeeds({ catalog: row, serviceKey: row.service_key, serviceType: row.name })[0]));
    expect(JOB_SKILLS.filter((job) => !jobs.has(job))).toEqual([]);
  });

  test('Off for bed bugs keeps bed bug work from him everywhere, and the rest of pest stays his', async () => {
    await set([{ service_category: 'general.bed_bugs', state: 'off' }]);
    const pick = (service) => pickLineTechnician(trx, { serviceType: service.service_type, date: DAY });
    expect(await pick(BED_BUGS)).toMatchObject({ technicianId: owner, reason: 'gap_capability_off' });
    expect(await pick(PEST)).toMatchObject({ technicianId: hire, reason: 'home' });

    const off = async (row) => (await capabilities.inactiveCapabilitiesForServices(trx, [hire, owner], [row])).map((r) => r.technician_id);
    expect(await off(BED_BUGS)).toEqual([hire]);
    expect(await off(PEST)).toEqual([]);
    const auto = async (service, addons = []) => (await assignableTechnicians(trx, { day: DAY, serviceType: service.service_type, serviceAddons: addons })).map((t) => t.id);
    expect(await auto(BED_BUGS)).not.toContain(hire);
    expect(await auto(PEST, [BED_BUGS])).not.toContain(hire);
    expect(await auto(PEST)).toContain(hire);

    // Online and phone booking name the job; the offer drops him for it and keeps him for the rest.
    const rank = async (skill) => (await lineOfferRanking(trx, { lines: [skill] })).rankOf(hire);
    expect(await rank('general.bed_bugs')).toBeNull();
    expect(await rank('general.general_pest')).toBe(0);

    // By hand: one warning that names the job, never a block.
    expect(await capabilityOffWarningsFor(hire, [BED_BUGS], { conn: trx })).toEqual([expect.stringMatching(/is set to Off for Bed bugs work\.$/)]);
    expect(await capabilityOffWarningsFor(hire, [PEST], { conn: trx })).toEqual([]);
    const refuse = (id, why) => new Error(`${id} ${why}`);
    await expect(capabilities.assertCapabilitiesActive(trx, hire, [{ id: 'v1', ...PEST }, { id: 'v2', ...BED_BUGS }], refuse))
      .rejects.toThrow('v2 cannot be assigned to a technician deactivated for Bed bugs');
    await expect(capabilities.assertCapabilitiesActive(trx, hire, [{ id: 'v1', ...PEST }], refuse)).resolves.toBeUndefined();
  });

  test("a group's own row: the jobs' setting while they agree, Needs review when mixed, Off only when every job is", async () => {
    const written = await set([{ service_category: 'general.bed_bugs', state: 'off' }]);
    expect(written).toEqual([{ service_category: 'general.bed_bugs', state: 'off' }, { service_category: 'general', state: 'review_required' }]);
    // The first job Off must not read as the group Off: that would take all pest work from him.
    await set([{ service_category: 'general.general_pest', state: 'off' }]);
    expect((await states()).general).toBe('review_required');
    await set(jobsOf('general').map((job) => ({ service_category: job, state: 'off' })));
    expect(await states()).toMatchObject({ general: 'off', lawn: 'review_required' });
    // The whole group at Off warns once.
    expect(await capabilityOffWarningsFor(hire, [BED_BUGS], { conn: trx })).toHaveLength(1);
    await set(jobsOf('general').map((job) => ({ service_category: job, state: 'qualified' })));
    expect((await states()).general).toBe('qualified');
    // A group sent whole (an app that has not reloaded) sets every job; the clearances stay.
    await set([{ service_category: 'termite', state: 'off' }]);
    const after = await states();
    expect(jobsOf('termite').map((job) => after[job])).toEqual(jobsOf('termite').map(() => 'off'));
    expect(after.wdo).toBe('qualified');
  });

  test('a note alone changes no setting', async () => {
    await set([{ service_category: 'general.bed_bugs', state: 'off' }]);
    const before = await states();
    const { entries } = capabilities.normalizeCapabilityEntries([{ service_category: 'general', notes: 'Rides along until March' }]);
    await set(entries);
    expect(await states()).toEqual(before);
    expect((await capabilities.listCapabilities(trx, hire)).find((c) => c.service_category === 'general').notes).toBe('Rides along until March');
  });

  test("the two migrations give each job its group's setting and who set it, and goes down and up", async () => {
    await set([{ service_category: 'lawn', state: 'off' }, { service_category: 'general', state: 'qualified' }]);
    const before = await states();
    await jobsNow.down(trx);
    expect(await trx('technician_capabilities').where({ technician_id: hire, service_category: 'lawn.aeration' }).first('active')).toEqual({ active: false });
    await firstJobs.down(trx);
    expect((await states())['lawn.fungus']).toBe('unset');
    await firstJobs.up(trx);
    await jobsNow.up(trx);
    await jobsNow.up(trx);
    expect(await trx('technician_capabilities').whereIn('service_category', firstJobs.JOBS.filter((job) => !jobsNow.JOBS.includes(job)))).toEqual([]);
    expect(await states()).toEqual(before);
    expect(await trx('technician_capabilities').where({ technician_id: hire, service_category: 'lawn.fungus' }).first('source', 'verified_by', 'notes'))
      .toEqual({ source: 'admin', verified_by: owner, notes: null });
    // No row for the group: none for its jobs.
    expect(await trx('technician_capabilities').where({ technician_id: owner })).toEqual([]);
  });
});
