// Real PostgreSQL transactions (rolled back): Sold by from a scanned Quote QR code (owner 2026-12-21), which
// credits the technician who showed the code and never pays by itself. All names are synthetic.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomInt, randomUUID } = require('node:crypto');
const { autoFillSoldBy, creditCreator, setEstimateSoldBy } = require('../services/estimate-sold-by');
const { checkWalkupScan, stampWalkupScan, ringWalkupScanReview } = require('../services/walkup-scan-credit');
const alerts = require('../services/tech-walkup-alerts');

jest.setTimeout(60000);
// Other suites share this database and leave customers on 941-555 numbers, so who is new here is a person made for this run.
// 999 is no real area code. One house number for every street, because the matcher compares house number and ZIP.
const [EXCHANGE, LINE] = [String(randomInt(200, 1000)), String(randomInt(0, 10000)).padStart(4, '0')];
const PHONE = `+1999${EXCHANGE}${LINE}`;
const PHONE_TYPED = `(999) ${EXCHANGE}-${LINE}`;
const HOUSE = randomInt(20000, 90000);
const EMAIL_TAG = randomUUID().slice(0, 8);

postgres('Sold by from a scanned Quote QR code', () => {
  let database;
  let trx;
  const OLD_GATE = process.env.GATE_COMMISSION_SOLD_BY;

  const insertId = async (table, row) => {
    const [made] = await trx(table).insert(row).returning('id');
    return made.id || made;
  };
  const tech = (patch = {}) => insertId('technicians', {
    name: 'Sample Alpha', employment_type: 'w2', active: true, role: 'technician', ...patch,
  });
  const customer = (patch = {}) => insertId('customers', {
    first_name: 'Sample', last_name: 'Customer', phone: '+19415550111', address_line1: '1 Sample St', city: 'Bradenton', zip: '34202', ...patch,
  });
  const estimate = (patch = {}) => insertId('estimates', {
    customer_name: 'Sample Customer', status: 'draft', address: '1 Sample St, Bradenton, FL 34202', ...patch,
  });
  // The lead the web form inserts after a scan.
  const scan = async (technicianId, { credit = 'new', draft = null } = {}) => {
    const customerId = await customer({ phone: PHONE, pipeline_stage: 'new_lead' });
    const leadId = await insertId('leads', {
      first_name: 'Sample', phone: PHONE, lead_type: 'form_submission', first_contact_channel: 'form', status: 'new',
      assigned_to: technicianId, customer_id: customerId,
      extracted_data: stampWalkupScan({ stage: 'lead_webhook_received' }, {
        walkupTech: { id: technicianId, name: 'Sample Alpha' }, verdict: credit,
      }, { customerId, draftEstimateId: draft }),
    });
    return { customerId, leadId };
  };
  // The office makes an estimate from the lead.
  const linked = async (seen, patch = {}) => {
    const id = await estimate({ customer_id: seen.customerId, ...patch });
    await trx('leads').where({ id: seen.leadId }).update({ estimate_id: id });
    return id;
  };
  const fill = async (id) => autoFillSoldBy(trx, await trx('estimates').where({ id }).first());

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use an isolated local/CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    delete process.env.GATE_COMMISSION_SOLD_BY;
    trx = await database.transaction();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await trx.rollback();
    if (OLD_GATE === undefined) delete process.env.GATE_COMMISSION_SOLD_BY; else process.env.GATE_COMMISSION_SOLD_BY = OLD_GATE;
  });
  afterAll(() => database?.destroy());

  it.each([['on', 'true'], ['off', '']])('credits the technician with the Sold by switch %s', async (_word, value) => {
    process.env.GATE_COMMISSION_SOLD_BY = value;
    const id = await tech();
    const seen = await scan(id);
    const est = await linked(seen);
    const credited = { sold_by_source: 'scan', sold_by_technician_id: id, sold_by_lead_id: seen.leadId };
    expect(await fill(est)).toMatchObject(credited);
    expect(await trx('estimates').where({ id: est }).first()).toMatchObject(credited);
  });

  it('credits the draft the form made, not a later form draft for the same customer', async () => {
    const draft = await estimate({ source: 'lead_webhook' });
    const seen = await scan(await tech(), { draft });
    await trx('estimates').where({ id: draft }).update({ customer_id: seen.customerId });
    expect((await fill(draft)).sold_by_source).toBe('scan');
    const later = await estimate({ source: 'lead_webhook', customer_id: seen.customerId });
    expect((await fill(later)).sold_by_source).toBeNull();
  });

  it('stays with the technician who showed the code when the office reassigns the lead', async () => {
    const id = await tech();
    const seen = await scan(id);
    await trx('leads').where({ id: seen.leadId }).update({ assigned_to: await tech({ name: 'Sample Bravo' }) });
    expect((await fill(await linked(seen))).sold_by_technician_id).toBe(id);
  });

  it.each([
    ['an admin', { role: 'admin' }], ['a contractor', { employment_type: '1099' }], ['a former technician', { active: false }],
  ])('credits nobody for the code of %s', async (_who, patch) => {
    const seen = await scan(await tech(patch));
    expect((await fill(await linked(seen))).sold_by_source).toBeNull();
  });

  it('credits no admin for a phone they handed over either', async () => {
    const est = await estimate();
    const row = await trx('estimates').where({ id: est }).first();
    expect((await creditCreator(trx, row, { technicianId: await tech({ role: 'admin' }) })).sold_by_source).toBeNull();
    expect((await creditCreator(trx, row, { technicianId: await tech() })).sold_by_source).toBe('creator');
  });

  it.each(['existing_customer', 'open_lead', 'unknown'])('leaves a scan stamped %s to the office', async (credit) => {
    const seen = await scan(await tech(), { credit });
    expect((await fill(await linked(seen))).sold_by_source).toBeNull();
  });

  it('credits nothing once the estimate or the lead belongs to another customer', async () => {
    const id = await tech();
    const other = await customer();
    expect((await fill(await linked(await scan(id), { customer_id: other }))).sold_by_source).toBeNull();
    // Merged: both rows point at the older customer, the stamp still names the one the form created.
    const merged = await scan(id);
    const est = await linked(merged, { customer_id: other });
    await trx('leads').where({ id: merged.leadId }).update({ customer_id: other });
    expect((await fill(est)).sold_by_source).toBeNull();
  });

  it('lets the office choice stand, on this estimate and on the next one for the customer', async () => {
    const seen = await scan(await tech());
    const first = await linked(seen);
    await fill(first);
    await setEstimateSoldBy({ database: trx, estimateId: first, technicianId: null, actorId: null });
    expect((await fill(first)).sold_by_source).toBe('cleared');
    expect((await fill(await linked(seen))).sold_by_source).toBeNull();
  });

  it('follows the lead to a second estimate until one is accepted', async () => {
    const seen = await scan(await tech());
    const first = await linked(seen);
    await fill(first);
    expect((await fill(await linked(seen))).sold_by_source).toBe('scan');
    await trx('estimates').where({ id: first }).update({ accepted_at: new Date() });
    expect((await fill(await linked(seen))).sold_by_source).toBeNull();
  });

  describe('who counts as new', () => {
    // The form has saved its own customer when the check runs.
    const check = async (patch = {}) => (await checkWalkupScan({
      walkupTech: { id: randomUUID(), name: 'Sample Alpha', role: 'technician' }, account: { created: true }, phoneFormatted: PHONE, email: `sample.person.${EMAIL_TAG}@example.com`,
      customerId: await customer({ phone: PHONE, address_line1: `${HOUSE} Sample Way`, pipeline_stage: 'new_lead' }),
      fullAddress: `${HOUSE} Sample Way, Bradenton, FL 34202`, zip: '34202', database: trx, ...patch,
    }))?.verdict;

    it('is a phone and an address no other customer has, with no open lead', async () => {
      expect(await check()).toBe('new');
    });

    it('is nobody for the code of an admin, or for no code', async () => {
      expect(await check({ walkupTech: { id: randomUUID(), name: 'Sample Admin', role: 'admin' } })).toBeUndefined();
      expect(await check({ walkupTech: null })).toBeUndefined();
    });

    it('is not a customer the form found, or one whose account was already there', async () => {
      expect(await check({ account: undefined })).toBe('existing_customer');
      expect(await check({ account: { accountId: randomUUID(), existingCustomer: { id: randomUUID() } } })).toBe('existing_customer');
    });

    it('is not known without an address', async () => {
      expect(await check({ fullAddress: '' })).toBe('unknown');
    });

    it('is neither of two forms sent at the same moment', async () => {
      const second = await customer({ phone: PHONE, address_line1: `${HOUSE} Sample Way`, pipeline_stage: 'new_lead' });
      expect(await check()).toBe('existing_customer');
      expect(await check({ customerId: second })).toBe('existing_customer');
    });

    it('is not someone who came from one of our ads', async () => {
      expect(await check({ leadSource: { source: 'google_ads', channel: 'paid' } })).toBe('ad_lead');
    });

    it.each([
      ['a customer whose phone was typed another way', 'customers', { phone: PHONE_TYPED, address_line1: '5 Other St' }, 'existing_customer'],
      ['a new phone and address with the email of a customer', 'customers', { phone: '+19415550123', address_line1: '5 Other St', email: `Sample.Person.${EMAIL_TAG}@Example.com ` }, 'existing_customer'],
      ['a new phone at a customer address', 'customers', { phone: '+19415550123', address_line1: `${HOUSE} Sample Way` }, 'existing_customer'],
      ['a phone with an open lead typed another way', 'leads', { first_name: 'Sample', phone: PHONE_TYPED, status: 'new', lead_type: 'inbound_call' }, 'open_lead'],
      ['known when another street has that house number and ZIP', 'customers', { phone: '+19415550123', address_line1: `${HOUSE} Orchard Ln` }, 'unknown'],
      ['an email with an open lead on another phone', 'leads', { first_name: 'Sample', phone: '+19415550123', email: `Sample.Person.${EMAIL_TAG}@Example.com`, status: 'new', lead_type: 'inbound_call' }, 'open_lead'],
      ['a phone with an open lead', 'leads', { first_name: 'Sample', phone: PHONE, status: 'new', lead_type: 'inbound_call' }, 'open_lead'],
    ])('is not %s', async (_who, table, row, verdict) => {
      await (table === 'customers' ? customer(row) : insertId(table, row));
      expect(await check()).toBe(verdict);
    });
  });

  it('rings the office for a scan it must decide, not for the same person sending the form again', async () => {
    const ring = jest.spyOn(alerts, 'ringExistingMatchAlert').mockResolvedValue();
    const id = await tech();
    const review = (verdict, customerId, patch = {}) => ringWalkupScanReview(verdict && { walkupTech: { id, name: 'Sample Alpha' }, verdict }, {
      customerId, firstName: 'Sample', lastName: 'Customer', database: trx, ...patch,
    });
    const credited = (customerId, patch = {}) => insertId('leads', {
      first_name: 'Sample', phone: PHONE, lead_type: 'form_submission', status: 'new', customer_id: customerId,
      extracted_data: { walkup_tech: { id, name: 'Sample Alpha', credit: 'new', customer_id: customerId } }, ...patch,
    });
    const again = await customer();
    await credited(again);
    await review('existing_customer', again);
    await review('new', again);
    await review(null, again);
    expect(ring).not.toHaveBeenCalled();
    // Last week's scan, a scan a merge brought here, or two forms whose notes are both saved already, do not hide this one.
    const other = await customer();
    await credited(other, { created_at: new Date(Date.now() - 7 * 24 * 3600000) });
    await credited(other, { extracted_data: { walkup_tech: { id, name: 'Sample Alpha', credit: 'new', customer_id: again } } });
    for (let i = 0; i < 2; i += 1) {
      await trx('customer_interactions').insert({
        customer_id: other, interaction_type: 'note', subject: 'Form submission', body: 'Walk-up QR scanned on site with Sample Alpha',
      });
    }
    await review('existing_customer', other);
    expect(ring).toHaveBeenCalledTimes(1);
    expect(ring.mock.calls[0][0]).toMatchObject({ hasExistingCustomer: true, dedupe: { dedupeKey: `walkup-scan-match:${other}:${id}`, dedupeWindowMs: 86400000 } });
  });
});
