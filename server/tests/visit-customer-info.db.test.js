const SKIP = !process.env.DATABASE_URL;
// The "Customer info" card's service on the real migrated schema. Every test runs inside one outer transaction that is
// rolled back, so nothing is left behind. Names are synthetic.
const { randomUUID } = require('crypto');

let mockDb;
jest.mock('../models/db', () => new Proxy(function db() {}, {
  apply: (_t, _this, args) => mockDb(...args),
  get: (_t, prop) => mockDb[prop],
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { etDateString, addETDays } = require('../utils/datetime-et');
const { readVisitCustomerInfo, saveVisitCustomerInfo } = require('../services/visit-customer-info');
const { withoutIds } = require('./helpers/without-ids');

jest.setTimeout(30000);
(SKIP ? describe.skip : describe)('visit customer info on PostgreSQL', () => {
  let database;
  let trx;
  let techId;
  let customerId;
  let homeId;
  let visitId;

  const requester = (role, id) => ({ techRole: role, technicianId: id, ip: '127.0.0.1', get: () => 'jest' });
  const tech = () => requester('technician', techId);
  const admin = () => requester('admin', techId);
  const read = (req = tech(), id = visitId) => readVisitCustomerInfo(trx, req, id);
  const prefs = () => trx('property_preferences').where({ customer_id: customerId }).first();
  const addHome = async (fields) => (await trx('customer_properties').insert({
    customer_id: customerId, address_line1: '10 Sample St', city: 'Bradenton', state: 'FL', zip: '34205', active: true, ...fields,
  }).returning('id'))[0].id;
  const addVisit = async (fields = {}) => (await trx('scheduled_services').insert({
    customer_id: customerId, technician_id: techId, property_id: homeId, scheduled_date: etDateString(), service_type: 'Lawn Care Service', status: 'confirmed', ...fields,
  }).returning('id'))[0].id;
  // Reads the card, then saves one section the way the card does.
  const save = async (section, changes, { clear = [], req = tech(), id = visitId, info = null } = {}) => {
    const seen = info || await read(req, id);
    return saveVisitCustomerInfo(trx, req, id, { section, customerId: seen.customerId, version: seen[section].version, changes, clear });
  };
  const refused = (work) => work.then(() => { throw new Error('expected a refusal'); }, (err) => err.refusal || { status: err.status, body: { code: err.code } });

  beforeAll(() => {
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  afterAll(() => database.destroy());
  beforeEach(async () => {
    trx = await database.transaction();
    mockDb = trx;
    [{ id: techId }] = await trx('technicians').insert({ name: 'Ada Example' }).returning('id');
    [{ id: customerId }] = await trx('customers').insert({
      first_name: 'Pat', last_name: 'Sample', phone: '+15555550100', waveguard_tier: 'Gold',
      address_line1: '10 Sample St', city: 'Bradenton', state: 'FL', zip: '34205',
    }).returning('id');
    homeId = await addHome({ is_primary: true });
    visitId = await addVisit();
  });
  afterEach(() => trx.rollback());

  test('a first save on a customer with nothing on file writes only the sent fields and names them in the audit', async () => {
    const before = await read();
    expect(before).toMatchObject({ editable: true, reason: null, secondHome: false, sprinklers: { showInches: true, irrigationRunMinutes: null, wateringDays: [] }, pets: { pets: [] } });
    const after = await save('sprinklers', { irrigationRunMinutes: '20', irrigationZones: '6', wateringDays: ['Sat', 'Tue'], irrigationInchesPerWeek: '' });
    expect(after.sprinklers).toMatchObject({ irrigationRunMinutes: 20, irrigationZones: 6, wateringDays: ['Tue', 'Sat'], irrigationInchesPerWeek: null });
    const row = await prefs();
    expect(row).toMatchObject({ irrigation_run_minutes: 20, irrigation_zones: 6, irrigation_system: true });
    // The technician reads the timer, so what was saved counts as checked at this home.
    expect([...row.irrigation_confirmed_fields].sort()).toEqual(['irrigation_run_minutes', 'watering_days']);
    const audit = await trx('audit_log').where({ resource_id: customerId, action: 'customer.visit_info.updated' });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_type: 'technician', metadata: { visit_id: visitId, section: 'sprinklers' } });
  });

  test('a blank never removes a saved value; naming it in clear does', async () => {
    await save('sprinklers', { irrigationRunMinutes: '20', irrigationZones: '6' });
    await save('sprinklers', { irrigationRunMinutes: '', irrigationZones: '7' });
    expect(await prefs()).toMatchObject({ irrigation_run_minutes: 20, irrigation_zones: 7 });
    await save('sprinklers', {}, { clear: ['irrigationRunMinutes'] });
    expect(await prefs()).toMatchObject({ irrigation_run_minutes: null, irrigation_zones: 7 });
  });

  test('two phones: the second save is 409 with the current facts and writes nothing', async () => {
    const opened = await read();
    await save('sprinklers', { irrigationRunMinutes: '20' }, { info: opened });
    const late = await refused(save('sprinklers', { irrigationRunMinutes: '35' }, { info: opened }));
    expect(late).toMatchObject({ status: 409, body: { code: 'info_changed', info: { sprinklers: { irrigationRunMinutes: 20 } } } });
    expect((await prefs()).irrigation_run_minutes).toBe(20);
    // The other section was not touched, so an editor open on it still saves.
    await save('pets', { pets: [{ from: null, name: 'Biscuit', type: 'Dog' }] }, { info: opened });
    expect((await prefs()).pet_count).toBe(1);
  });

  test('a technician cannot write anything but the listed fields', async () => {
    const info = await read();
    const body = (extra) => ({ section: 'sprinklers', customerId, version: info.sprinklers.version, changes: {}, clear: [], ...extra });
    for (const bad of [{ changes: { propertyGateCode: '1234' } }, { changes: { lawn_sqft: 9000 } }, { clear: ['lockboxCode'] }, { section: 'billing' }, { section: 'constructor' }, { changes: { petsSecuredPlan: 'x' } }]) {
      expect(await refused(saveVisitCustomerInfo(trx, tech(), visitId, body(bad)))).toMatchObject({ status: 400 });
    }
    expect(await prefs()).toBeUndefined();
  });

  test("only the technician's own live visit: another's is refused, a finished one is read-only, an admin is not limited", async () => {
    const other = requester('technician', randomUUID());
    expect(await refused(read(other))).toMatchObject({ status: 403 });
    const info = await read();
    expect(await refused(save('sprinklers', { irrigationZones: '4' }, { req: other, info }))).toMatchObject({ status: 403 });
    await trx('scheduled_services').where({ id: visitId }).update({ status: 'completed' });
    expect(await read()).toMatchObject({ editable: false, reason: expect.stringContaining('finished') });
    expect(await refused(save('sprinklers', { irrigationZones: '4' }, { info }))).toMatchObject({ status: 403 });
    await trx('scheduled_services').where({ id: visitId }).update({ scheduled_date: etDateString(addETDays(new Date(), -30)) });
    expect(await refused(read())).toMatchObject({ status: 403 });
    expect((await save('sprinklers', { irrigationZones: '4' }, { req: admin() })).sprinklers.irrigationZones).toBe(4);
  });

  test("a second home's facts stay on the second home, and the main home's are not shown there", async () => {
    await save('pets', { pets: [{ from: null, name: 'Biscuit', type: 'Dog' }] });
    await save('sprinklers', { irrigationZones: '6' });
    const secondHome = await addHome({ address_line1: '99 Other Ave', is_primary: false });
    const secondVisit = await addVisit({ property_id: secondHome, service_address_line1: '99 Other Ave', service_address_city: 'Bradenton', service_address_zip: '34205' });
    const there = await read(tech(), secondVisit);
    expect(there).toMatchObject({ editable: true, secondHome: true, sprinklers: { irrigationZones: null }, pets: { pets: [] } });
    const saved = await save('sprinklers', { irrigationZones: '2', wateringDays: ['Mon'] }, { id: secondVisit });
    expect(saved.sprinklers).toMatchObject({ irrigationZones: 2, wateringDays: ['Mon'] });
    expect((await prefs()).irrigation_zones).toBe(6);
    const override = await trx('property_preference_overrides').where({ property_id: secondHome }).first();
    expect(override.overrides).toEqual({ irrigation_zones: 2, watering_days: ['Mon'], irrigation_system: true });
  });

  test("the Visit Brief shows the pets of the visit's own home, not the main home's", async () => {
    await trx('property_preferences').insert({ customer_id: customerId, pet_count: 2, pet_details: 'Two dogs', pets_secured_plan: 'Dogs in the garage', property_gate_code: '4821' });
    const secondHome = await addHome({ address_line1: '99 Other Ave', is_primary: false });
    const secondVisit = await addVisit({ property_id: secondHome, service_address_line1: '99 Other Ave', service_address_city: 'Bradenton', service_address_zip: '34205' });
    const brief = async (id) => {
      const svc = await trx('scheduled_services').where({ id }).first();
      return (await require('../services/previsit-brief').deterministicVisitFacts(svc, trx)).access;
    };
    await save('pets', { pets: [{ from: null, name: 'Mochi', type: 'Cat' }] }, { id: secondVisit });
    expect(await brief(secondVisit)).toMatchObject({ pets: '1 pet(s)', petsSecuredPlan: null });
    expect(await brief(visitId)).toMatchObject({ pets: 'Two dogs', petsSecuredPlan: 'Dogs in the garage' });
    // A lawn visit there is warned about a fish pond saved for that home, and not about the main home's.
    const warnings = async (id) => (await require('../services/previsit-brief').deterministicVisitFacts({ ...await trx('scheduled_services').where({ id }).first(), service_type: 'Lawn Fertilization' }, trx)).labelAnimalWarnings || [];
    await trx('property_preferences').where({ customer_id: customerId }).update({ pets_structured: JSON.stringify([{ name: 'Koi', type: 'Fish pond' }]) });
    expect(await warnings(secondVisit)).toEqual([]);
    await save('pets', { pets: [{ from: 0 }, { from: null, name: 'Goldie', type: 'Fish pond' }] }, { id: secondVisit });
    expect(JSON.stringify(await warnings(secondVisit))).toMatch(/Goldie/);
    // A code in that home's pet text is hidden, whichever home it opens.
    const { overrides } = await trx('property_preference_overrides').where({ property_id: secondHome }).first();
    await trx('property_preference_overrides').where({ property_id: secondHome }).update({ overrides: JSON.stringify({ ...overrides, lockbox_code: 'ZB19', pet_details: 'Cat, box ZB19', pets_secured_plan: 'Gate 4821, cat inside' }) });
    const hidden = await brief(secondVisit);
    expect(`${hidden.pets} ${hidden.petsSecuredPlan}`).not.toMatch(/ZB19|4821/);
    await save('pets', {}, { id: secondVisit, clear: ['pets'], req: admin() });
    expect(await brief(secondVisit)).toMatchObject({ pets: null, petsSecuredPlan: null });
  });

  test("a plan saved for a second home does not sit beside the main home's pets", async () => {
    await trx('property_preferences').insert({ customer_id: customerId, pet_count: 2, pet_details: 'Two dogs' });
    const secondHome = await addHome({ address_line1: '99 Other Ave', is_primary: false });
    const secondVisit = await addVisit({ property_id: secondHome, service_address_line1: '99 Other Ave', service_address_city: 'Bradenton', service_address_zip: '34205' });
    await save('pets', { petsSecuredPlan: 'Cat stays inside' }, { id: secondVisit });
    const svc = await trx('scheduled_services').where({ id: secondVisit }).first();
    expect((await require('../services/previsit-brief').deterministicVisitFacts(svc, trx)).access).toMatchObject({ pets: null, petsSecuredPlan: 'Cat stays inside' });
  });

  test('a visit that matches no home shows no facts and takes no save, for a technician or an admin', async () => {
    await save('sprinklers', { irrigationZones: '6' });
    const info = await read();
    await addHome({ address_line1: '99 Other Ave', is_primary: false });
    const lost = await addVisit({ property_id: null });
    for (const req of [tech(), admin()]) {
      const seen = await read(req, lost);
      expect(seen).toMatchObject({ editable: false, reason: expect.stringContaining("isn't matched") });
      expect(seen.sprinklers).toBeUndefined();
      expect(await refused(save('sprinklers', { irrigationZones: '1' }, { req, id: lost, info }))).toMatchObject({ status: 409, body: { code: 'home_unknown' } });
    }
    expect((await prefs()).irrigation_zones).toBe(6);
  });

  test('weekly inches needs a lawn customer', async () => {
    await trx('customers').where({ id: customerId }).update({ waveguard_tier: null, lawn_type: null });
    await trx('scheduled_services').where({ id: visitId }).update({ service_type: 'Quarterly Pest Control' });
    expect((await read()).sprinklers.showInches).toBe(false);
    expect(await refused(save('sprinklers', { irrigationInchesPerWeek: '1' }))).toMatchObject({ status: 400, body: { error: expect.stringContaining('lawn customers') } });
    // Nor removed: the card never showed the number that is on file.
    await trx('property_preferences').insert({ customer_id: customerId, irrigation_inches_per_week: 1 });
    expect(await refused(save('sprinklers', {}, { clear: ['irrigationInchesPerWeek'] }))).toMatchObject({ status: 400 });
    expect(Number((await prefs()).irrigation_inches_per_week)).toBe(1);
    expect((await save('sprinklers', { irrigationRunMinutes: '15' })).sprinklers.irrigationRunMinutes).toBe(15);
  });

  test.each([['irrigationRunMinutes', '0'], ['irrigationRunMinutes', '241'], ['irrigationInchesPerWeek', '6'], ['irrigationZones', '2.5'], ['irrigationControllerBrand', 'acme'], ['wateringDays', ['Monday']]])('%s = %j is refused in plain words', async (field, value) => {
    const out = await refused(save('sprinklers', { [field]: value }));
    expect(out.status).toBe(400);
    expect(out.body.error).not.toMatch(/irrigation|"/);
  });

  test('the timer saves as one record: a new brand drops the old model and phone-app answer', async () => {
    await save('sprinklers', { irrigationControllerBrand: 'hunter', irrigationControllerModel: 'x2' });
    await trx('property_preferences').where({ customer_id: customerId }).update({ irrigation_controller_app: 'yes' });
    await save('sprinklers', { irrigationZones: '3' });
    expect((await prefs()).irrigation_controller_app).toBe('yes');
    await save('sprinklers', { irrigationControllerBrand: 'rachio' }, { clear: ['irrigationControllerModel'] });
    expect(await prefs()).toMatchObject({ irrigation_controller_brand: 'rachio', irrigation_controller_model: null, irrigation_controller_app: null });
    expect(await refused(save('sprinklers', { irrigationControllerModel: 'x2' }))).toMatchObject({ status: 400 });
  });

  test("an office edit does not count as checked at the timer, a technician's does", async () => {
    await save('sprinklers', { irrigationRunMinutes: '20' });
    await save('sprinklers', { irrigationRunMinutes: '30' }, { req: admin() });
    expect((await prefs()).irrigation_confirmed_fields).toEqual([]);
    await trx('property_preferences').where({ customer_id: customerId }).update({ irrigation_home_changed_at: new Date() });
    expect((await read()).sprinklers.fromLastHome).toBe(true);
    // Saving the same number again confirms it for this home.
    expect((await save('sprinklers', { irrigationRunMinutes: '30' })).sprinklers.fromLastHome).toBe(false);
  });

  test('pets: an edit keeps each pet\'s other details, and the count follows the list', async () => {
    await trx('property_preferences').insert({
      customer_id: customerId, pet_count: 2, pet_details: 'Animal on property (tech confirmed 12/20)',
      pets_structured: JSON.stringify([{ name: 'Biscuit', type: 'Dog', breed: 'Beagle', temperament: 'Cautious' }, { name: 'Mochi', species: 'cat', friendly: true }]),
    });
    const after = await save('pets', { pets: [{ from: 1, name: 'Mochi', type: 'cat' }, { from: 0, name: 'Biscotti', type: 'Dog' }, { from: null, name: 'Koi', type: 'Fish pond' }], petsSecuredPlan: 'Inside with the owner' });
    expect(after.pets.pets.map((p) => p.name)).toEqual(['Mochi', 'Biscotti', 'Koi']);
    const row = await prefs();
    expect(row.pets_structured).toEqual([
      { name: 'Mochi', species: 'cat', friendly: true },
      { name: 'Biscotti', type: 'Dog', breed: 'Beagle', temperament: 'Cautious' },
      { name: 'Koi', type: 'Fish pond', breed: '', indoor: '', temperament: '' },
    ]);
    // The dog-flag line is replaced by the real list; a person's own note would stay.
    expect(row).toMatchObject({ pet_count: 3, pet_details: null, pets_secured_plan: 'Inside with the owner' });
  });

  test('pets: another kind drops the breed that went with the old one', async () => {
    await trx('property_preferences').insert({ customer_id: customerId, pet_count: 1, pets_structured: JSON.stringify([{ name: 'Biscuit', type: 'Dog', breed: 'Beagle', indoor: 'Yes' }]) });
    await save('pets', { pets: [{ from: 0, name: 'Biscuit', type: 'Cat' }] });
    expect((await prefs()).pets_structured).toEqual([{ name: 'Biscuit', type: 'Cat', breed: '', indoor: 'Yes' }]);
    // "dog" from an older form, picked as "Dog", is the same kind.
    await trx('property_preferences').where({ customer_id: customerId }).update({ pets_structured: JSON.stringify([{ name: 'Biscuit', type: 'dog', breed: 'Beagle' }]) });
    await save('pets', { pets: [{ from: 0, type: 'Dog' }] });
    expect((await prefs()).pets_structured).toEqual([{ name: 'Biscuit', type: 'Dog', breed: 'Beagle' }]);
    // A kind filled in for the first time takes nothing away.
    await trx('property_preferences').where({ customer_id: customerId }).update({ pets_structured: JSON.stringify([{ name: 'Biscuit', type: '', breed: 'Beagle' }]) });
    await save('pets', { pets: [{ from: 0, type: 'Dog' }] });
    expect((await prefs()).pets_structured).toEqual([{ name: 'Biscuit', type: 'Dog', breed: 'Beagle' }]);
    expect(await refused(save('pets', { petsSecuredPlan: ['x'] }))).toMatchObject({ status: 400 });
  });

  test('pets: a count with no names opens as blank rows, and "no pets" empties the list, the count, the note and the plan', async () => {
    await trx('property_preferences').insert({ customer_id: customerId, pet_count: 2, pet_details: 'Two big dogs', pets_secured_plan: 'Dogs in the garage' });
    expect((await read()).pets).toMatchObject({ pets: [{ name: '', type: '' }, { name: '', type: '' }], petDetails: 'Two big dogs' });
    await save('pets', { pets: [{ from: 0, name: 'Rex', type: 'Dog' }, { from: 1, name: '', type: '' }] });
    expect(await prefs()).toMatchObject({ pet_count: 2, pet_details: 'Two big dogs' });
    await save('pets', { pets: [] });
    expect((await prefs()).pet_count).toBe(2);
    // "No pets" wins over a plan typed in the same save.
    await save('pets', { petsSecuredPlan: 'Dogs in the yard' }, { clear: ['pets'] });
    expect(await prefs()).toMatchObject({ pet_count: 0, pets_structured: [], pet_details: null, pets_secured_plan: null });
  });

  test('a technician never reads or writes a gate code through the pet text; the office still sees it', async () => {
    await trx('property_preferences').insert({ customer_id: customerId, property_gate_code: '4821', pets_secured_plan: 'Dog inside, gate code 4821' });
    const seen = await read();
    expect(withoutIds(seen)).not.toContain('4821');
    expect((await read(admin())).pets.petsSecuredPlan).toContain('4821');
    // Sending back what was shown changes nothing; editing it, or typing a code, is refused.
    await save('pets', { petsSecuredPlan: seen.pets.petsSecuredPlan });
    expect(await refused(save('pets', { petsSecuredPlan: `${seen.pets.petsSecuredPlan} now` }))).toMatchObject({ status: 400 });
    expect(await refused(save('pets', { petsSecuredPlan: 'Side gate code is 9911' }))).toMatchObject({ status: 400 });
    expect((await prefs()).pets_secured_plan).toBe('Dog inside, gate code 4821');
  });

  test("a code saved on the customer or on another home is hidden from a technician too, in every pet field", async () => {
    await trx('customers').where({ id: customerId }).update({ gate_code: 'K7QX' });
    const otherHome = await addHome({ address_line1: '99 Other Ave', is_primary: false });
    await trx('property_preference_overrides').insert({ customer_id: customerId, property_id: otherHome, overrides: JSON.stringify({ lockbox_code: 'ZB19' }) });
    await trx('property_preferences').insert({
      customer_id: customerId, pets_secured_plan: 'Dog inside, let yourself in with K7QX', pet_details: 'Cat hides by the box, ZB19',
      pets_structured: JSON.stringify([{ name: 'Biscuit K7QX', type: 'Dog', breed: 'Beagle ZB19' }]), pet_count: 1,
    });
    const seen = JSON.stringify(await read());
    expect(seen).toContain('Biscuit');
    expect(seen).not.toMatch(/K7QX|ZB19/);
    expect(JSON.stringify(await read(admin()))).toMatch(/K7QX.*ZB19|ZB19.*K7QX/);
    // Nor typed back in, where the next technician would read it.
    expect(await refused(save('pets', { petsSecuredPlan: 'Use ZB19' }))).toMatchObject({ status: 400 });
  });

  test('a short code on either home\'s own record is hidden', async () => {
    const otherHome = await addHome({ address_line1: '99 Other Ave', is_primary: false });
    await trx('property_preference_overrides').insert({ customer_id: customerId, property_id: otherHome, overrides: JSON.stringify({ garage_code: 'K4' }) });
    await trx('property_preferences').insert({ customer_id: customerId, lockbox_code: '9', pets_secured_plan: 'Cat in, press 9 then K4' });
    expect((await read()).pets.petsSecuredPlan).toBe('Cat in, press [redacted] then [redacted]');
  });

  test('a visit on hold is closed to the technician, also when the hold lands during a save; the office still sees it', async () => {
    const was = process.env.GATE_VISIT_HOLD;
    process.env.GATE_VISIT_HOLD = 'true';
    const hold = () => trx('scheduled_services').where({ id: visitId }).update({ held_at: new Date() });
    const Scope = require('../services/technician-visit-scope');
    const lockVisit = Scope.lockOwnedLiveVisit;
    const lock = jest.spyOn(Scope, 'lockOwnedLiveVisit').mockImplementation(async (...args) => { const row = await lockVisit(...args); await hold(); return row; });
    try {
      expect(await refused(save('sprinklers', { irrigationZones: '4' }))).toMatchObject({ status: 403 });
      expect(await prefs()).toBeUndefined();
      await hold();
      expect(await refused(read())).toMatchObject({ status: 403 });
      expect(await read(admin())).toMatchObject({ editable: true });
    } finally {
      lock.mockRestore();
      if (was === undefined) delete process.env.GATE_VISIT_HOLD; else process.env.GATE_VISIT_HOLD = was;
    }
  });

  test("a first save locks the customer's record before it compares versions", async () => {
    const info = await read();
    const seen = [];
    const note = ({ sql }) => { if (/insert into "property_preferences"/.test(sql)) seen.push('created'); else if (/"property_preferences".*for update/s.test(sql)) seen.push('locked'); };
    database.on('query', note);
    try { await save('pets', { pets: [{ from: null, name: 'Rex', type: 'Dog' }] }, { info }); } finally { database.removeListener('query', note); }
    expect(seen.slice(0, 2)).toEqual(['created', 'locked']);
  });

  test('numbers checked at the timer while the card was open count as a change', async () => {
    await trx('property_preferences').insert({ customer_id: customerId, irrigation_run_minutes: 20, irrigation_home_changed_at: new Date() });
    const opened = await read();
    expect(opened.sprinklers.fromLastHome).toBe(true);
    await trx('property_preferences').where({ customer_id: customerId }).update({ irrigation_confirmed_fields: JSON.stringify(['irrigation_run_minutes']) });
    expect(await refused(save('sprinklers', { irrigationRunMinutes: '35' }, { info: opened }))).toMatchObject({ status: 409, body: { code: 'info_changed' } });
  });

  test("a phone-app answer the customer gave while the card was open is not wiped by a timer save", async () => {
    await trx('property_preferences').insert({ customer_id: customerId, irrigation_controller_brand: 'hunter', irrigation_controller_model: 'x2' });
    const opened = await read();
    await trx('property_preferences').where({ customer_id: customerId }).update({ irrigation_controller_app: 'yes' });
    expect(await refused(save('sprinklers', { irrigationControllerBrand: 'rain_bird' }, { info: opened }))).toMatchObject({ status: 409, body: { code: 'info_changed' } });
    expect(await prefs()).toMatchObject({ irrigation_controller_brand: 'hunter', irrigation_controller_app: 'yes' });
  });

  test('codes filed in the access codes section or the neighborhood gate directory are hidden too, however they are written', async () => {
    const file = (row) => trx('customer_access_codes').insert({ customer_id: customerId, kind: 'door', life: 'visit', status: 'dismissed', source_type: 'staff', value_hash: randomUUID(), ...row });
    await file({ code: '7305#' });
    await file({ code: 'bluebird' });
    await file({ code: 'gate 6612, door 9043#', life: 'standing', status: 'active' });
    const [{ id: hood }] = await trx('neighborhoods').insert({ name: 'Sample Oaks', match_key: `sample-${randomUUID()}`, source: 'office' }).returning('id');
    await trx('customer_properties').where({ id: homeId }).update({ neighborhood_id: hood });
    await trx('neighborhood_access').insert({ neighborhood_id: hood, access_type: 'keypad', code: 'QT88', instructions: 'Press 3177 at the box, then 55-20 or B-71, or 8-4-6. Use the side gate. Dial 5 for the guard, or show https://pass.example/v/kxw', source: 'office' });
    const shown = async (plan) => {
      await trx('property_preferences').insert({ customer_id: customerId, pets_secured_plan: plan }).onConflict('customer_id').merge();
      return (await read()).pets.petsSecuredPlan;
    };
    for (const [plan, code] of [['Cat in, 7305 for the door', /7305/], ['Cat in, say Bluebird', /bluebird/i], ['Cat in, say Blue Bird', /blue/i], ['Cat in, then 66-12', /66/], ['Cat in, QT88 out front', /QT88/], ['Cat in, 3177 out front', /3177/], ['Cat in, 5520 out front', /5520/], ['Cat in, 55 20 out front', /55/], ['Cat in, B71 out front', /B71/], ['Cat in, 8 4 6 out front', /8/]]) {
      expect(await shown(plan)).not.toMatch(code);
      expect(await shown(plan)).toContain('[redacted]');
    }
    // A one or two character code is hidden as a word, and never inside another word or number.
    await file({ code: '#7' });
    await file({ code: 'B2' });
    expect(await shown('Cat in, press 7 or b2 out front')).toBe('Cat in, press [redacted] or [redacted] out front');
    expect(await shown('Dog weighs 70 lb, see vitB2x')).toBe('Dog weighs 70 lb, see vitB2x');
    // The words beside a code are not codes.
    expect(await shown('Dog stays behind the side gate, door closed')).toBe('Dog stays behind the side gate, door closed');
    expect(await shown('Cat in, dial 5 out front')).toBe('Cat in, dial [redacted] out front');
    expect(await shown('Cat in, pass.example/v/kxw')).not.toMatch(/kxw/);
    await file({ code: null, instructions: 'Blue Heron', kind: 'other' });
    expect(await shown('Cat in, tell them blue heron')).not.toMatch(/heron/i);
    // A neighbor's visitor pass opens the same gate.
    const [{ id: neighbor }] = await trx('customers').insert({ first_name: 'Kim', last_name: 'Sample', phone: '+15555550111' }).returning('id');
    const [{ id: theirHome }] = await trx('customer_properties').insert({ customer_id: neighbor, address_line1: '12 Sample St', city: 'Bradenton', state: 'FL', zip: '34205', active: true, is_primary: true, neighborhood_id: hood }).returning('id');
    await trx('customer_access_codes').insert({ customer_id: neighbor, property_id: theirHome, kind: 'pass', life: 'standing', status: 'active', source_type: 'staff', value_hash: randomUUID(), instructions: 'https://pass.example/n/qrs' });
    expect(await shown('Cat in, https://pass.example/n/qrs')).not.toMatch(/qrs/);
    expect(await shown('Two dogs. Use the side gate.')).toBe('Two dogs. Use the side gate.');
    await save('pets', { petsSecuredPlan: 'Use the side gate, dogs are inside' });
  });

  test('a count above the rows the card shows is not cut down by an edit', async () => {
    await trx('property_preferences').insert({ customer_id: customerId, pet_count: 25 });
    const rows = (await read()).pets.pets.map((_, from) => ({ from }));
    expect(rows).toHaveLength(20);
    await save('pets', { pets: [{ from: 0, name: 'Rex', type: 'Dog' }, ...rows.slice(1)] });
    expect((await prefs()).pet_count).toBe(25);
  });

  test('a pet detail saved elsewhere while the card was open is not removed by the older card', async () => {
    const pet = { name: 'Biscuit', type: 'Dog', breed: 'Beagle', temperament: '' };
    await trx('property_preferences').insert({ customer_id: customerId, pet_count: 1, pets_structured: JSON.stringify([pet]) });
    const opened = await read();
    await trx('property_preferences').where({ customer_id: customerId }).update({ pets_structured: JSON.stringify([{ ...pet, temperament: 'Bites' }]) });
    expect(await refused(save('pets', {}, { clear: ['pets'], info: opened }))).toMatchObject({ status: 409, body: { code: 'info_changed' } });
    expect((await prefs()).pets_structured[0].temperament).toBe('Bites');
  });

  test('watering days saved in an older spelling show as those days, and a change to them is seen', async () => {
    await trx('property_preferences').insert({ customer_id: customerId, watering_days: JSON.stringify(['Monday', 'Thurs']) });
    const opened = await read();
    expect(opened.sprinklers.wateringDays).toEqual(['Mon', 'Thu']);
    await trx('property_preferences').where({ customer_id: customerId }).update({ watering_days: JSON.stringify(['Monday', 'Friday']) });
    expect(await refused(save('sprinklers', { wateringDays: ['Tue'] }, { info: opened }))).toMatchObject({ status: 409 });
  });

  test("a second home's first pet list does not keep the main home's note or plan", async () => {
    await trx('property_preferences').insert({ customer_id: customerId, pet_details: 'Two dogs', pets_secured_plan: 'Dogs in the garage' });
    const secondHome = await addHome({ address_line1: '99 Other Ave', is_primary: false });
    const secondVisit = await addVisit({ property_id: secondHome, service_address_line1: '99 Other Ave', service_address_city: 'Bradenton', service_address_zip: '34205' });
    await save('pets', { pets: [{ from: null, name: 'Mochi', type: 'Cat' }] }, { id: secondVisit });
    const { prefs: there } = await require('../services/property-preferences-store').readEffectivePreferences(trx, customerId, secondHome);
    expect(there).toMatchObject({ pet_count: 1, pet_details: null, pets_secured_plan: null });
    expect(await prefs()).toMatchObject({ pet_details: 'Two dogs', pets_secured_plan: 'Dogs in the garage' });
  });

  test('a first save with nothing in it leaves no record behind', async () => {
    await save('sprinklers', { irrigationZones: ' ' });
    await save('pets', {});
    expect(await prefs()).toBeUndefined();
  });

  test('spaces are a blank, not a removal', async () => {
    await save('sprinklers', { irrigationControllerBrand: 'hunter', irrigationControllerModel: 'x2', irrigationRunMinutes: '20' });
    await save('sprinklers', { irrigationControllerBrand: '  ', irrigationControllerModel: ' ', irrigationRunMinutes: ' ', irrigationZones: '5' });
    expect(await prefs()).toMatchObject({ irrigation_controller_brand: 'hunter', irrigation_controller_model: 'x2', irrigation_run_minutes: 20, irrigation_zones: 5 });
  });

  test('a pet name with a hidden part cannot be edited around it', async () => {
    await trx('property_preferences').insert({ customer_id: customerId, property_gate_code: '4821', pet_count: 1, pets_structured: JSON.stringify([{ name: 'Biscuit 4821', type: 'Dog' }]) });
    const [{ name }] = (await read()).pets.pets;
    expect(name).toBe('Biscuit [redacted]');
    expect(await refused(save('pets', { pets: [{ from: 0, name: 'Biscotti [redacted]' }] }))).toMatchObject({ status: 400 });
    await save('pets', { pets: [{ from: 0, name, type: 'Cat' }] });
    expect((await prefs()).pets_structured[0]).toMatchObject({ name: 'Biscuit 4821', type: 'Cat' });
  });

  test('pet text with a hidden part is not the technician\'s to change or remove; the office can', async () => {
    const pets = [{ name: 'Biscuit 4821', type: 'Dog', breed: 'Beagle 4821' }, { name: 'Mochi', type: 'Cat' }];
    await trx('property_preferences').insert({ customer_id: customerId, property_gate_code: '4821', pet_count: 2, pets_secured_plan: 'Inside, 4821', pets_structured: JSON.stringify(pets) });
    const rows = [{ from: 0, name: 'Biscotti' }, { from: 1 }];
    for (const [changes, clear] of [[{ pets: rows }, []], [{ pets: [{ from: 1 }] }, []], [{ pets: [{ from: 0, type: 'Cat' }, { from: 1 }] }, []], [{ petsSecuredPlan: 'Outside' }, []], [{}, ['petsSecuredPlan']], [{}, ['pets']]]) {
      expect(await refused(save('pets', changes, { clear }))).toMatchObject({ status: 400, body: { error: expect.stringContaining('hidden') } });
    }
    await save('pets', { pets: [{ from: 0 }] });
    expect((await prefs()).pets_structured).toEqual([pets[0]]);
    await save('pets', {}, { clear: ['pets'], req: admin() });
    expect(await prefs()).toMatchObject({ pet_count: 0, pets_secured_plan: null });
  });

  test('the old-home warning is only about numbers the card shows', async () => {
    await trx('property_preferences').insert({ customer_id: customerId, irrigation_inches_per_week: 1, irrigation_home_changed_at: new Date() });
    expect((await read()).sprinklers.fromLastHome).toBe(true);
    await trx('customers').where({ id: customerId }).update({ waveguard_tier: null, lawn_type: null });
    await trx('scheduled_services').where({ id: visitId }).update({ service_type: 'Quarterly Pest Control' });
    expect((await read()).sprinklers).toMatchObject({ showInches: false, fromLastHome: false });
  });

  test("a save judges the lawn check on its own connection, and a failed one stops only the inches", async () => {
    const Schema = require('../services/property-preferences-schema');
    const info = await read();
    const lawnCheck = jest.spyOn(Schema, 'customerQualifiesForLawnInches').mockImplementation(async (_customer, conn) => conn('no_such_table').first());
    try {
      expect(await refused(save('sprinklers', { irrigationInchesPerWeek: '1' }, { info }))).toMatchObject({ status: 503 });
      expect((await save('sprinklers', { irrigationZones: '4' }, { info })).sprinklers.irrigationZones).toBe(4);
      expect(lawnCheck.mock.calls.every(([, conn]) => conn?.isTransaction && conn !== trx)).toBe(true);
    } finally { lawnCheck.mockRestore(); }
  });

  test('a hidden code that changed while the card was open still counts as a change', async () => {
    const plan = (code) => trx('property_preferences').insert({ customer_id: customerId, property_gate_code: code, pets_secured_plan: `Dog inside, gate code ${code}` }).onConflict('customer_id').merge();
    await plan('4821');
    const opened = await read();
    await plan('4822');
    const now = await read();
    expect(now.pets.petsSecuredPlan).toBe(opened.pets.petsSecuredPlan);
    expect(await refused(save('pets', {}, { clear: ['petsSecuredPlan'], info: opened }))).toMatchObject({ status: 409, body: { code: 'info_changed' } });
    expect((await prefs()).pets_secured_plan).toContain('4822');
  });

  test('a pet row with a missing or blank name or kind keeps what is saved, unless the row clears it', async () => {
    const pet = { name: 'Biscuit', type: 'Dog', breed: 'Beagle' };
    await trx('property_preferences').insert({ customer_id: customerId, pet_count: 1, pets_structured: JSON.stringify([pet]) });
    await save('pets', { pets: [{ from: 0 }] });
    await save('pets', { pets: [{ from: 0, name: ' ', type: '' }] });
    expect((await prefs()).pets_structured).toEqual([pet]);
    for (const bad of [null, 'Biscuit', { from: 5 }, { from: 'length' }, { from: '0' }, {}, [], { name: 'Rex' }, { from: 0, name: ['x'] }, { from: 0, clear: ['breed'] }]) {
      expect(await refused(save('pets', { pets: [bad] }))).toMatchObject({ status: 400 });
    }
    await save('pets', { pets: [{ from: 0, name: '', type: 'Dog', clear: ['name'] }] });
    expect((await prefs()).pets_structured).toEqual([{ ...pet, name: '' }]);
  });

  test("a visit moved to the customer's other home during the read never answers with the first home's facts", async () => {
    await trx('property_preferences').insert({ customer_id: customerId, irrigation_zones: 6 });
    const otherHome = await addHome({ address_line1: '99 Other Ave', is_primary: false });
    const lawnCheck = jest.spyOn(require('../services/property-preferences-schema'), 'customerQualifiesForLawnInches').mockImplementation(async () => {
      await trx('scheduled_services').where({ id: visitId }).update({ property_id: otherHome });
      return true;
    });
    try {
      expect(await refused(read())).toMatchObject({ status: 409, body: { code: 'visit_changed' } });
      // The main home changed and the visit did not: the same.
      await trx('scheduled_services').where({ id: visitId }).update({ property_id: homeId });
      lawnCheck.mockImplementation(async () => {
        await trx('customer_properties').where({ id: homeId }).update({ is_primary: false });
        await trx('customer_properties').where({ id: otherHome }).update({ is_primary: true });
        await trx('customers').where({ id: customerId }).update({ address_line1: '99 Other Ave' });
        return true;
      });
      expect(await refused(read())).toMatchObject({ status: 409, body: { code: 'visit_changed' } });
    } finally { lawnCheck.mockRestore(); }
  });

  test.each([
    ['the older sprinkler save', '/irrigation-capture', { irrigation_run_minutes: 20 }],
    ['the mowing day save', '/mowing-day', { mowingDay: 'Tue' }],
  ])('%s takes its locks in the same order as this card, so the two cannot deadlock', async (_name, path, body) => {
    const route = require('../routes/admin-lawn-assessment').stack.find((layer) => layer.route?.path === path).route;
    const locks = [];
    const note = ({ sql }) => { if (/pg_advisory_xact_lock/.test(sql)) locks.push('preferences'); else if (/scheduled_services.*for update/s.test(sql)) locks.push('visit'); };
    database.on('query', note);
    try {
      const reply = await new Promise((resolve, reject) => {
        const res = { status: (code) => ({ json: (body) => resolve({ code, body }) }), json: (body) => resolve({ code: 200, body }) };
        route.stack.at(-1).handle({ ...tech(), body: { customerId, serviceId: visitId, ...body } }, res, reject);
      });
      if (path === '/irrigation-capture') expect(reply).toMatchObject({ code: 200 });
    } finally { database.removeListener('query', note); }
    expect(locks.slice(0, 2)).toEqual(['preferences', 'visit']);
  });

  test('an editor opened before the customer moved saves nothing at the new home', async () => {
    await trx('property_preferences').insert({ customer_id: customerId, pet_count: 1 });
    const opened = await read();
    const moveTo = async (address) => {
      await trx('customers').where({ id: customerId }).update({ address_line1: address });
      await trx('customer_properties').where({ id: homeId }).update({ address_line1: address });
    };
    await moveTo('77 New Home Rd');
    const pets = { pets: [{ from: null, name: 'Biscuit', type: 'Dog' }] };
    expect(await refused(save('pets', pets, { info: opened }))).toMatchObject({ status: 409, body: { code: 'info_changed' } });
    // Back at the same address, the move stamp alone still tells the two apart.
    await moveTo('10 Sample St');
    await trx('property_preferences').where({ customer_id: customerId }).update({ irrigation_home_changed_at: new Date() });
    expect(await refused(save('pets', pets, { info: opened }))).toMatchObject({ status: 409, body: { code: 'info_changed' } });
    expect((await prefs()).pet_count).toBe(1);
  });
});
