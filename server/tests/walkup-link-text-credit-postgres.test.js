// Real PostgreSQL transactions (rolled back): a quote link texted from a technician's phone credits that technician
// for 14 days, when the form comes back with the same number (owner 2026-12-21). Synthetic names and numbers.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { resolveFormTech } = require('../services/lead-webhook-intake');
const { checkWalkupScan, stampWalkupScan, ringWalkupScanReview, walkupScanNote } = require('../services/walkup-scan-credit');
const { autoFillSoldBy } = require('../services/estimate-sold-by');
const adminAlerts = require('../services/tech-walkup-alerts');

jest.setTimeout(60000);
const PHONE = '+19415550177';
const HOUR = 3600000;
const ago = (hours) => new Date(Date.now() - hours * HOUR);

postgres('credit for a texted quote link', () => {
  let database; let trx; let tech;
  const add = async (table, row) => (await trx(table).insert(row).returning('id'))[0].id;
  const newTech = (patch = {}) => add('technicians', { name: 'Sample Alpha', employment_type: 'w2', active: true, role: 'technician', ...patch });
  const text = (patch = {}, hours = 2) => add('walkup_link_texts', {
    phone: PHONE, requested_by: tech, technician_id: tech, consent_text: 'x', outcome: 'sent', created_at: ago(hours), sent_at: ago(hours), ...patch,
  });
  const form = (patch = {}) => resolveFormTech({ walkupTechId: null, formSource: 'astro-walkup', rawPhone: '(941) 555-0177', ...patch }, { database: trx });
  // The form saved its customer, then checks who gets the credit.
  const submit = async (walkupTech, customer = {}) => {
    const customerId = await add('customers', { first_name: 'Sample', last_name: 'Customer', phone: PHONE, address_line1: '77 Sample Way', city: 'Bradenton', zip: '34202', pipeline_stage: 'new_lead' });
    const scan = await checkWalkupScan({
      walkupTech, account: { created: true }, phoneFormatted: PHONE, customerId, fullAddress: '77 Sample Way, Bradenton, FL 34202', zip: '34202', database: trx, ...customer,
    });
    return { customerId, scan };
  };

  beforeAll(() => {
    if (!['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname)) throw new Error('Use an isolated local/CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  afterAll(() => database?.destroy());
  beforeEach(async () => { trx = await database.transaction(); tech = await newTech(); });
  afterEach(async () => { jest.restoreAllMocks(); await trx.rollback(); });

  it('credits the technician on the estimate made from the form', async () => {
    await text({}, 13 * 24);
    const found = await form();
    expect(found).toMatchObject({ id: tech, via: 'text', late: false });
    const { customerId, scan } = await submit(found);
    expect(scan.verdict).toBe('new');
    const stamp = stampWalkupScan({}, scan, { customerId });
    expect(stamp.walkup_tech).toMatchObject({ id: tech, credit: 'new', via: 'text' });
    expect(walkupScanNote(found)).toBe('Walk-up quote link texted by Sample Alpha');
    const estimate = await add('estimates', { customer_name: 'Sample Customer', status: 'draft', address: '77 Sample Way', customer_id: customerId });
    await add('leads', { first_name: 'Sample', phone: PHONE, lead_type: 'form_submission', status: 'new', customer_id: customerId, estimate_id: estimate, extracted_data: stamp });
    expect(await autoFillSoldBy(trx, await trx('estimates').where({ id: estimate }).first())).toMatchObject({ sold_by_source: 'scan', sold_by_technician_id: tech });
  });

  it('after 14 days the office decides, and its alert says why', async () => {
    const ring = jest.spyOn(adminAlerts, 'ringExistingMatchAlert').mockResolvedValue();
    await text({}, 14 * 24 + 1);
    const { customerId, scan } = await submit(await form());
    expect(scan.verdict).toBe('late_text');
    await ringWalkupScanReview(scan, { customerId, firstName: 'Sample', lastName: 'Customer', database: trx });
    expect(ring.mock.calls[0][0]).toMatchObject({ why: 'texted a quote link more than 14 days ago', hasExistingCustomer: false });
  });

  it('an existing customer goes to the office, however new the text', async () => {
    await text();
    expect((await submit(await form(), { account: undefined })).scan.verdict).toBe('existing_customer');
  });

  it('nobody for another number, another form, or no text', async () => {
    expect(await form()).toBeNull();
    await text();
    expect(await form({ rawPhone: '9415550178' })).toBeNull();
    expect(await form({ rawPhone: '' })).toBeNull();
    expect(await form({ formSource: 'contact' })).toBeNull();
  });

  it.each(['09415550177', '119415550177', '+449415550177', '5519415550177'])('nobody for %s: it only ends like the number that got the text', async (rawPhone) => {
    await text();
    expect(await form({ rawPhone })).toBeNull();
  });

  it.each([
    ['a text that failed', { outcome: 'failed', sent_at: null }],
    ['a text with no clear answer', { outcome: 'claimed', sent_at: null }],
    ['a text from an office login', { technician_id: null }],
  ])('nobody for %s', async (_label, patch) => {
    await text(patch);
    expect(await form()).toBeNull();
  });

  it('the newest text decides', async () => {
    const other = await newTech({ name: 'Sample Bravo' });
    await text({}, 50);
    await text({ technician_id: other, requested_by: other }, 2);
    expect(await form()).toMatchObject({ id: other });
    await text({ outcome: 'failed', sent_at: null }, 1.5); // never arrived, so it changes nothing
    expect(await form()).toMatchObject({ id: other });
    await text({ technician_id: null }, 1);
    expect(await form()).toBeNull();
  });

  it('a scanned code wins over a text, also the code of someone who left', async () => {
    await text();
    const scanned = await newTech({ name: 'Sample Bravo' });
    const found = await form({ walkupTechId: scanned });
    expect(found).toMatchObject({ id: scanned });
    expect(found.via).toBeUndefined();
    await trx('technicians').where({ id: scanned }).update({ active: false });
    expect(await form({ walkupTechId: scanned })).toBeNull();
  });
});
