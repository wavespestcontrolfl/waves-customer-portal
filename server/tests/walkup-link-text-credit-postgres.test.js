// Real PostgreSQL transactions (rolled back): a quote link texted from a technician's phone credits that technician
// for 14 days, when the form comes back with the same number (owner 2026-12-21). Synthetic names and numbers.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomInt } = require('node:crypto');
const { testPhone } = require('./helpers/test-phone');
const { resolveFormTech } = require('../services/lead-webhook-intake');
const { checkWalkupScan, stampWalkupScan, ringWalkupScanReview, walkupScanNote } = require('../services/walkup-scan-credit');
const { autoFillSoldBy } = require('../services/estimate-sold-by');

jest.setTimeout(60000);
// The matcher reads every customer another suite left behind, so the number and the house are made for this run.
const PHONE = testPhone();
const TEN = PHONE.slice(2);
const HOUSE = randomInt(20000, 90000);
const HOUR = 3600000;
const ago = (hours) => new Date(Date.now() - hours * HOUR);

postgres('credit for a texted quote link', () => {
  let database; let trx; let tech;
  const add = async (table, row) => (await trx(table).insert(row).returning('id'))[0].id;
  const newTech = (patch = {}) => add('technicians', { name: 'Sample Alpha', employment_type: 'w2', active: true, role: 'technician', ...patch });
  const text = (patch = {}, hours = 2) => add('walkup_link_texts', {
    phone: PHONE, requested_by: tech, technician_id: tech, consent_text: 'x', outcome: 'sent', created_at: ago(hours), sent_at: ago(hours), ...patch,
  });
  const form = (patch = {}, receivedAt = undefined) => resolveFormTech({ walkupTechId: null, formSource: 'astro-walkup', rawPhone: `(${TEN.slice(0, 3)}) ${TEN.slice(3, 6)}-${TEN.slice(6)}`, ...patch }, { database: trx, receivedAt });
  // The form saved its customer, then checks who gets the credit.
  const submit = async (walkupTech, customer = {}) => {
    const customerId = await add('customers', { first_name: 'Sample', last_name: 'Customer', phone: PHONE, address_line1: `${HOUSE} Sample Way`, city: 'Bradenton', zip: '34202', pipeline_stage: 'new_lead' });
    const scan = await checkWalkupScan({
      walkupTech, account: { created: true }, phoneFormatted: PHONE, customerId, fullAddress: `${HOUSE} Sample Way, Bradenton, FL 34202`, zip: '34202', database: trx, ...customer,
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
    const estimate = await add('estimates', { customer_name: 'Sample Customer', status: 'draft', address: `${HOUSE} Sample Way`, customer_id: customerId });
    await add('leads', { first_name: 'Sample', phone: PHONE, lead_type: 'form_submission', status: 'new', customer_id: customerId, estimate_id: estimate, extracted_data: stamp });
    expect(await autoFillSoldBy(trx, await trx('estimates').where({ id: estimate }).first())).toMatchObject({ sold_by_source: 'scan', sold_by_technician_id: tech });
  });

  // The real alert rules run (110 characters, one sentence); a break would throw here and nothing would ring.
  it.each([
    ['late_text', 15 * 24, {}, 'Christopher texted a quote link over 14 days ago; Sold by stayed blank.'],
    ['existing_customer', 2, { account: undefined }, 'Christopher texted a quote link matching an existing customer; Sold by stayed blank.'],
    ['existing_customer', 15 * 24, { account: undefined }, 'Christopher texted a quote link over 14 days ago matching an existing customer; Sold by stayed blank.'],
    ['ad_lead', 15 * 24, { leadSource: { channel: 'paid' } }, 'Christopher texted a quote link over 14 days ago matching an ad lead; Sold by stayed blank.'],
    ['unknown', 15 * 24, null, 'Christopher texted a quote link over 14 days ago with an unconfirmed address match; Sold by stayed blank.'],
  ])('%s after %s hours: the office decides, and reads that it was a text and how old', async (verdict, hours, customer, why) => {
    const notify = jest.spyOn(require('../services/notification-service'), 'notifyAdmin').mockResolvedValue({});
    await trx('technicians').where({ id: tech }).update({ name: 'Christopher Sample' });
    await text({}, hours);
    const { customerId, scan } = await submit(await form(), customer || {});
    if (customer) expect(scan.verdict).toBe(verdict);
    await ringWalkupScanReview({ ...scan, verdict }, { customerId, firstName: 'Sample', lastName: 'Customer', database: trx });
    expect(notify.mock.calls.map((call) => call[2])).toEqual([why]);
  });

  it('nobody for another number, another form, or no text', async () => {
    expect(await form()).toBeNull();
    await text();
    expect(await form({ rawPhone: testPhone().slice(2) })).toBeNull();
    expect(await form({ rawPhone: '' })).toBeNull();
    expect(await form({ formSource: 'contact' })).toBeNull();
    expect(await form({ utmMedium: 'qr' })).toBeNull(); // an office login's code was scanned: it credits nobody
  });

  it.each([`0${TEN}`, `11${TEN}`, `+44${TEN}`, `551${TEN}`])('nobody for %s: it only ends like the number that got the text', async (rawPhone) => {
    await text();
    expect(await form({ rawPhone })).toBeNull();
  });

  it.each([
    ['a text that failed', { outcome: 'failed', sent_at: null }],
    ['a text with no clear answer', { outcome: 'claimed', sent_at: null }],
    ['a text from an office login', { technician_id: null }],
    ['a text that went out only after the form arrived', { sent_at: new Date(Date.now() + HOUR) }],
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

  it('counts from the moment the form arrived, not from when it is handled', async () => {
    await text({}, 14 * 24 + 1);
    expect(await form({}, ago(2))).toMatchObject({ late: false });
    const other = await newTech({ name: 'Sample Bravo' });
    await text({ technician_id: other, requested_by: other }, 1); // sent after the form came in
    expect(await form({}, ago(2))).toMatchObject({ id: tech });
    expect(await form()).toMatchObject({ id: other });
  });

  it('a scanned code wins over a text, also the code of someone who left', async () => {
    await text();
    const scanned = await newTech({ name: 'Sample Bravo' });
    const found = await form({ walkupCode: scanned, walkupTechId: scanned });
    expect(found).toMatchObject({ id: scanned });
    expect(found.via).toBeUndefined();
    await trx('technicians').where({ id: scanned }).update({ active: false });
    expect(await form({ walkupCode: scanned, walkupTechId: scanned })).toBeNull();
  });
});
