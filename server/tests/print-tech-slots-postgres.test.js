// Real PostgreSQL transactions (rolled back): reusable print technician slots (owner 2026-12-01,
// "build slots") — date-scoped slot history, auto-fill Sold by from business card / door hanger /
// tech badge QR scans, self-booked quote_wizard commission credit, and Payroll slot routes.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

let mockConnection;
jest.mock('../models/db', () => new Proxy((...args) => mockConnection(...args), {
  get(_target, key) {
    const value = mockConnection?.[key];
    return typeof value === 'function' ? value.bind(mockConnection) : value;
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => {
    req.technicianId = req.headers['x-test-tech'] || null;
    req.technician = { id: req.technicianId, name: req.headers['x-test-name'] || 'Owner Admin', email: req.headers['x-test-email'] || 'contact@wavespestcontrol.com' };
    req.techRole = req.headers['x-test-role'] || 'admin';
    next();
  },
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/intelligence-bar/ib-access', () => ({
  requireFullAccess: (req, res, next) => (req.headers['x-test-full-access'] === 'false' ? res.status(403).json({ error: 'Owner account required' }) : next()),
}));

const { randomUUID } = require('node:crypto');
const express = require('express');
const {
  resolveSlotTechnicianAt,
  listSlots,
  assignSlot,
  deleteSlotAssignment,
} = require('../services/print-tech-slots');
const {
  autoFillSoldBy,
  autoFillSoldByEstimateId,
  setEstimateSoldBy,
  loadSoldByForList,
} = require('../services/estimate-sold-by');
const { syncCommissionLines } = require('../services/payroll-commission');
const { _internals: publicQuoteInternals } = require('../routes/public-quote');
const migration = require('../models/migrations/20261201230000_print_tech_slots');

jest.setTimeout(60000);

postgres('reusable print technician slots (PostgreSQL)', () => {
  let database;
  let trx;
  let server;
  let baseUrl;
  const OLD_SOLD_BY = process.env.GATE_COMMISSION_SOLD_BY;
  const OLD_PAYROLL = process.env.GATE_PAYROLL;
  const OLD_PAY_LINES = process.env.GATE_PAYROLL_PAY_LINES;
  const OLD_LEDGER = process.env.GATE_PAYROLL_COMMISSION_LEDGER;
  const ADMIN_ID = randomUUID();

  const makeTech = async (name, patch = {}) => {
    const id = randomUUID();
    await trx('technicians').insert({
      id,
      name,
      employment_type: 'w2',
      employment_status: 'active',
      active: true,
      role: 'technician',
      ...patch,
    });
    return id;
  };

  const makeCustomer = async (patch = {}) => {
    const id = randomUUID();
    await trx('customers').insert({
      id,
      first_name: 'Sample',
      last_name: 'Homeowner',
      phone: `+1941555${String(Math.floor(1000 + Math.random() * 8999))}`,
      address_line1: '101 Sample Palm Way',
      city: 'Bradenton',
      zip: '34211',
      ...patch,
    });
    return id;
  };

  const makeEstimate = async (customerId, patch = {}) => {
    const id = randomUUID();
    await trx('estimates').insert({
      id,
      customer_id: customerId,
      customer_name: 'Sample Homeowner',
      customer_phone: '+19415550199',
      address: '101 Sample Palm Way, Bradenton, FL 34211',
      status: 'draft',
      source: 'admin',
      token: randomUUID().replace(/-/g, ''),
      ...patch,
    });
    return id;
  };

  const makeLead = async (customerId, patch = {}) => {
    const id = randomUUID();
    await trx('leads').insert({
      id,
      first_name: 'Sample',
      last_name: 'Homeowner',
      phone: '+19415550199',
      address: '101 Sample Palm Way',
      city: 'Bradenton',
      zip: '34211',
      lead_type: 'quote_wizard',
      first_contact_channel: 'form',
      status: 'new',
      customer_id: customerId,
      ...patch,
    });
    return id;
  };

  const reqApi = async (method, path, { headers = {}, body } = {}) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-test-tech': ADMIN_ID,
        'x-test-role': 'admin',
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  };

  beforeAll(async () => {
    const knex = require('knex');
    const config = require('../knexfile');
    const cfg = config.test || config.development || { client: 'pg', connection: process.env.DATABASE_URL };
    database = knex({ ...cfg, connection: process.env.DATABASE_URL });
    const app = express();
    app.use(express.json());
    app.use('/api/admin/payroll', require('../routes/admin-payroll'));
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.destroy();
  });

  beforeEach(async () => {
    trx = await database.transaction();
    mockConnection = trx;
    process.env.GATE_COMMISSION_SOLD_BY = 'true';
    process.env.GATE_PAYROLL = 'true';
    process.env.GATE_PAYROLL_PAY_LINES = 'true';
    process.env.GATE_PAYROLL_COMMISSION_LEDGER = 'true';
    await trx('technicians').insert({
      id: ADMIN_ID,
      name: 'Owner Admin',
      employment_type: 'owner',
      employment_status: 'active',
      active: true,
      role: 'admin',
    });
  });

  afterEach(async () => {
    if (OLD_SOLD_BY === undefined) delete process.env.GATE_COMMISSION_SOLD_BY; else process.env.GATE_COMMISSION_SOLD_BY = OLD_SOLD_BY;
    if (OLD_PAYROLL === undefined) delete process.env.GATE_PAYROLL; else process.env.GATE_PAYROLL = OLD_PAYROLL;
    if (OLD_PAY_LINES === undefined) delete process.env.GATE_PAYROLL_PAY_LINES; else process.env.GATE_PAYROLL_PAY_LINES = OLD_PAY_LINES;
    if (OLD_LEDGER === undefined) delete process.env.GATE_PAYROLL_COMMISSION_LEDGER; else process.env.GATE_PAYROLL_COMMISSION_LEDGER = OLD_LEDGER;
    mockConnection = null;
    if (trx) { await trx.rollback(); trx = null; }
  });

  test('migration seeds tech2/tech3 slots and door_hanger/tech_badge lead sources', async () => {
    const slots = await trx('print_tech_slots').orderBy('slot_code').select('slot_code', 'label', 'mention_code');
    expect(slots).toEqual(expect.arrayContaining([
      { slot_code: 'tech2', label: 'Tech 2', mention_code: 'W2' },
      { slot_code: 'tech3', label: 'Tech 3', mention_code: 'W3' },
    ]));
    const sources = await trx('lead_sources')
      .whereIn('source_type', ['door_hanger', 'tech_badge'])
      .orderBy('source_type')
      .select('source_type', 'name', 'channel');
    expect(sources).toEqual([
      { source_type: 'door_hanger', name: 'Door hanger', channel: 'offline' },
      { source_type: 'tech_badge', name: 'Tech badge', channel: 'offline' },
    ]);
  });

  test('date-scoped slot history routes scans to the holder on that date, handles vacancy, and allows prospective W-2 hires', async () => {
    const john = await makeTech('John First', { employment_status: 'prospective' });
    const mike = await makeTech('Mike Second');
    const owner = await makeTech('Non W2 Owner', { employment_type: 'owner' });

    await expect(assignSlot('tech2', { technicianId: owner, effectiveFrom: '2027-01-04' }, ADMIN_ID, trx))
      .rejects.toMatchObject({ status: 409 });

    await assignSlot('tech2', { technicianId: john, effectiveFrom: '2027-01-04', note: 'Start date' }, ADMIN_ID, trx);
    await assignSlot('tech2', { technicianId: null, effectiveFrom: '2027-08-01', note: 'Seat vacant' }, ADMIN_ID, trx);
    await assignSlot('tech2', { technicianId: mike, effectiveFrom: '2027-08-15', note: 'Replacement hire' }, ADMIN_ID, trx);

    // Before first start date: unassigned
    expect(await resolveSlotTechnicianAt(trx, 'tech2', '2027-01-03')).toBeNull();
    // During John's tenure
    expect(await resolveSlotTechnicianAt(trx, 'tech2', '2027-05-12')).toMatchObject({
      slotCode: 'tech2', label: 'Tech 2', mentionCode: 'W2', technicianId: john, effectiveFrom: '2027-01-04',
    });
    // During vacancy
    expect(await resolveSlotTechnicianAt(trx, 'tech2', '2027-08-05')).toBeNull();
    // After Mike takes over (same printed cards!)
    expect(await resolveSlotTechnicianAt(trx, 'tech2', '2027-08-20')).toMatchObject({
      slotCode: 'tech2', technicianId: mike, effectiveFrom: '2027-08-15',
    });

    // Upserting same date replaces cleanly without duplicates
    const updated = await assignSlot('tech2', { technicianId: mike, effectiveFrom: '2027-08-01' }, ADMIN_ID, trx);
    expect(updated.technicianId).toBe(mike);
    expect(await resolveSlotTechnicianAt(trx, 'tech2', '2027-08-05')).toMatchObject({ technicianId: mike });

    const listed = await listSlots(trx, { today: '2027-06-01' });
    const slot2 = listed.slots.find((s) => s.slotCode === 'tech2');
    expect(slot2.currentHolder).toMatchObject({ technicianId: john, technicianName: 'John First' });
    expect(slot2.upcoming).toHaveLength(2);

    // Delete works and audits
    await deleteSlotAssignment(updated.id, ADMIN_ID, trx);
    expect(await resolveSlotTechnicianAt(trx, 'tech2', '2027-08-05')).toMatchObject({ technicianId: john });
  });

  test('autoFillSoldBy credits business_card, door_hanger, and tech_badge leads across both estimate link shapes', async () => {
    const tech2 = await makeTech('Alex RouteTwo');
    const tech3 = await makeTech('Sam RouteThree');
    await assignSlot('tech2', { technicianId: tech2, effectiveFrom: '2027-01-04' }, ADMIN_ID, trx);
    await assignSlot('tech3', { technicianId: tech3, effectiveFrom: '2027-01-04' }, ADMIN_ID, trx);

    const cust1 = await makeCustomer();
    const est1 = await makeEstimate(cust1, { source: 'admin' });
    const lead1 = await makeLead(cust1, {
      estimate_id: est1,
      created_at: new Date('2027-02-10T15:00:00Z'),
      extracted_data: JSON.stringify({
        attribution: { utm: { source: 'door_hanger', medium: 'print', content: 'tech2' } },
      }),
    });

    const filled1 = await autoFillSoldBy(trx, await trx('estimates').where({ id: est1 }).first(), {
      now: () => new Date('2027-02-10T16:00:00Z'),
    });
    expect(filled1).toMatchObject({
      sold_by_technician_id: tech2,
      sold_by_source: 'print',
      sold_by_lead_id: lead1,
    });

    // Quote-wizard draft linked via estimate_data.lead_id (not leads.estimate_id)
    const cust2 = await makeCustomer();
    const lead2 = await makeLead(cust2, {
      created_at: new Date('2027-02-11T15:00:00Z'),
      extracted_data: JSON.stringify({
        utm: { source: 'business_card', content: 'tech3' },
        landing_url: 'https://www.wavespestcontrol.com/quote/?utm_source=business_card&utm_content=tech3',
      }),
    });
    const est2 = await makeEstimate(cust2, {
      source: 'quote_wizard',
      estimate_data: JSON.stringify({ lead_id: lead2 }),
    });
    const filled2 = await autoFillSoldByEstimateId(est2, {
      database: trx,
      now: () => new Date('2027-02-11T16:00:00Z'),
    });
    expect(filled2).toMatchObject({
      sold_by_technician_id: tech3,
      sold_by_source: 'print',
      sold_by_lead_id: lead2,
    });

    // loadSoldByForList surfaces printSlot, printSlotLabel, printSource
    const byId = await loadSoldByForList(trx, [filled1, filled2]);
    expect(byId.get(est1)).toMatchObject({
      technicianId: tech2,
      name: 'Alex RouteTwo',
      source: 'print',
      printSlot: 'tech2',
      printSlotLabel: 'Tech 2',
      printSource: 'Door hanger',
    });
    expect(byId.get(est2)).toMatchObject({
      technicianId: tech3,
      source: 'print',
      printSlot: 'tech3',
      printSlotLabel: 'Tech 3',
      printSource: 'Business card',
    });
  });

  test('respects gate off, paid click precedence, yard sign exclusion, office/cleared lock, and retired-draft transfer', async () => {
    const tech2 = await makeTech('Alex RouteTwo');
    await assignSlot('tech2', { technicianId: tech2, effectiveFrom: '2027-01-04' }, ADMIN_ID, trx);
    const cust = await makeCustomer();

    // Paid click beats business_card tag
    const paidEst = await makeEstimate(cust);
    await makeLead(cust, {
      estimate_id: paidEst,
      gclid: 'google-click-123',
      created_at: new Date('2027-02-10T15:00:00Z'),
      extracted_data: JSON.stringify({ utm: { source: 'business_card', content: 'tech2' } }),
    });
    const paidRes = await autoFillSoldBy(trx, await trx('estimates').where({ id: paidEst }).first(), {
      now: () => new Date('2027-02-10T16:00:00Z'),
    });
    expect(paidRes.sold_by_source).toBeNull();

    // Yard sign never triggers tech commission
    const signEst = await makeEstimate(cust);
    await makeLead(cust, {
      estimate_id: signEst,
      created_at: new Date('2027-02-10T15:00:00Z'),
      extracted_data: JSON.stringify({ utm: { source: 'yard_sign', medium: 'print', content: 'tech2' } }),
    });
    const signRes = await autoFillSoldBy(trx, await trx('estimates').where({ id: signEst }).first(), {
      now: () => new Date('2027-02-10T16:00:00Z'),
    });
    expect(signRes.sold_by_source).toBeNull();

    // Superseded archived unbooked draft transfers credit cleanly to the office estimate
    const draftEst = await makeEstimate(cust, { source: 'lead_webhook' });
    const cardLead = await makeLead(cust, {
      estimate_id: draftEst,
      created_at: new Date('2027-02-10T15:00:00Z'),
      extracted_data: JSON.stringify({ utm: { source: 'business_card', content: 'tech2' } }),
    });
    await autoFillSoldBy(trx, await trx('estimates').where({ id: draftEst }).first(), {
      now: () => new Date('2027-02-10T16:00:00Z'),
    });
    // Archive unbooked draft and point lead to new office estimate
    await trx('estimates').where({ id: draftEst }).update({ archived_at: new Date('2027-02-10T16:30:00Z') });
    const officeEst = await makeEstimate(cust, { source: 'admin' });
    await trx('leads').where({ id: cardLead }).update({ estimate_id: officeEst });
    const transferred = await autoFillSoldBy(trx, await trx('estimates').where({ id: officeEst }).first(), {
      now: () => new Date('2027-02-10T17:00:00Z'),
    });
    expect(transferred).toMatchObject({ sold_by_technician_id: tech2, sold_by_source: 'print', sold_by_lead_id: cardLead });

    // Admin clearing Sold by prevents autoFillSoldBy from refilling
    await setEstimateSoldBy({ database: trx, estimateId: officeEst, technicianId: null, actorId: ADMIN_ID });
    const afterClear = await autoFillSoldBy(trx, await trx('estimates').where({ id: officeEst }).first(), {
      now: () => new Date('2027-02-10T18:00:00Z'),
    });
    expect(afterClear.sold_by_source).toBe('cleared');
    expect(afterClear.sold_by_technician_id).toBeNull();

    // Gate off leaves estimate untouched
    delete process.env.GATE_COMMISSION_SOLD_BY;
    const darkEst = await makeEstimate(cust);
    await makeLead(cust, {
      estimate_id: darkEst,
      created_at: new Date('2027-02-10T15:00:00Z'),
      extracted_data: JSON.stringify({ utm: { source: 'business_card', content: 'tech2' } }),
    });
    const darkRes = await autoFillSoldBy(trx, await trx('estimates').where({ id: darkEst }).first(), {
      now: () => new Date('2027-02-10T16:00:00Z'),
    });
    expect(darkRes.sold_by_source).toBeNull();
  });

  test('self-booked quote_wizard estimate credited to print slot creates commission_sales and locks Sold by', async () => {
    const tech2 = await makeTech('Alex RouteTwo');
    await assignSlot('tech2', { technicianId: tech2, effectiveFrom: '2027-01-04' }, ADMIN_ID, trx);
    const cust = await makeCustomer();
    const lead = await makeLead(cust, {
      created_at: new Date('2027-02-10T15:00:00Z'),
      extracted_data: JSON.stringify({ utm: { source: 'business_card', content: 'tech2' } }),
    });
    const wizardEst = await makeEstimate(cust, {
      source: 'quote_wizard',
      estimate_data: JSON.stringify({ lead_id: lead }),
    });
    await autoFillSoldBy(trx, await trx('estimates').where({ id: wizardEst }).first(), {
      now: () => new Date('2027-02-10T15:05:00Z'),
    });

    // Simulate booking.js archiving wizard draft + creating scheduled_services with source_estimate_id
    await trx('estimates').where({ id: wizardEst }).update({ archived_at: new Date('2027-02-10T15:10:00Z') });
    await trx('scheduled_services').insert({
      id: randomUUID(),
      customer_id: cust,
      service_type: 'General Pest Control',
      scheduled_date: '2027-02-15',
      status: 'confirmed',
      source_estimate_id: wizardEst,
      created_at: new Date('2027-02-10T15:10:00Z'),
    });

    // Not surely a plan, so payroll waits for the office check.
    const check = (estimateId, acceptedOn) => ({
      estimate_id: estimateId, technician_id: tech2, customer_id: cust, service_category: 'one_time', is_recurring: false,
      accepted_on: acceptedOn, locked_rate_bps: 500,
    });
    await syncCommissionLines(trx, { weekEnd: '2027-02-14' });
    expect(await trx('commission_sales').where({ estimate_id: wizardEst }).first()).toBeUndefined();
    await trx('commission_plan_events').insert(check(wizardEst, '2027-02-10'));
    await syncCommissionLines(trx, { weekEnd: '2027-02-14' });
    const sale = await trx('commission_sales').where({ estimate_id: wizardEst }).first();
    expect(sale).toBeTruthy();
    expect(sale.technician_id).toBe(tech2);

    // Once a commission_sales row exists, setEstimateSoldBy refuses edits (409)
    await expect(setEstimateSoldBy({
      database: trx,
      estimateId: wizardEst,
      technicianId: null,
      actorId: ADMIN_ID,
    })).rejects.toMatchObject({ statusCode: 409 });

    // Persisted Maps evidence beats stale print UTMs even without a stored referrer
    const mapsEst = await makeEstimate(cust, { source: 'lead_webhook' });
    await makeLead(cust, {
      estimate_id: mapsEst,
      created_at: new Date('2027-02-10T15:00:00Z'),
      extracted_data: JSON.stringify({
        attribution: { utm: { source: 'business_card', content: 'tech2' } },
        source_evidence: { kind: 'google_business', label: 'Google Maps', basis: 'Observed a Google Maps referral.' },
      }),
    });
    const mapsFilled = await autoFillSoldBy(trx, await trx('estimates').where({ id: mapsEst }).first(), {
      now: () => new Date('2027-02-10T16:00:00Z'),
    });
    expect(mapsFilled.sold_by_source).toBeNull();
  });

  test('consumed quote_wizard draft stays immutable and a later wizard run mints a fresh draft preserving print attribution with its own commission window', async () => {
    const tech2 = await makeTech('Alex RouteTwo');
    await assignSlot('tech2', { technicianId: tech2, effectiveFrom: '2027-01-01' }, ADMIN_ID, trx);
    const cust = await makeCustomer();
    const lead = await makeLead(cust, {
      created_at: new Date('2027-01-10T15:00:00Z'),
      extracted_data: JSON.stringify({ utm: { source: 'business_card', content: 'tech2' } }),
    });
    const est1 = await makeEstimate(cust, {
      source: 'quote_wizard',
      status: 'draft',
      sold_by_technician_id: tech2,
      sold_by_source: 'print',
      sold_by_lead_id: lead,
      archived_at: new Date('2027-01-10T16:00:00Z'),
      estimate_data: JSON.stringify({ lead_id: lead }),
    });
    await trx('scheduled_services').insert({
      id: randomUUID(),
      customer_id: cust,
      service_type: 'General Pest Control',
      scheduled_date: '2027-01-15',
      status: 'confirmed',
      source_estimate_id: est1,
      created_at: new Date('2027-01-10T16:00:00Z'),
    });

    // Already consumed by a live booking → must NOT overwrite est1
    const state1 = await publicQuoteInternals.wizardDraftConsumedState(trx, est1, new Date('2027-01-10T16:00:00Z'));
    expect(state1).toBe('consumed_keep_immutable');

    // Staff-archived unbooked draft stays staff_archived
    const staffArchivedEst = await makeEstimate(cust, {
      source: 'quote_wizard',
      status: 'draft',
      archived_at: new Date('2027-01-10T16:00:00Z'),
    });
    expect(await publicQuoteInternals.wizardDraftConsumedState(trx, staffArchivedEst, new Date())).toBe('staff_archived');

    // Mint a fresh draft for the later wizard run while est1 remains archived & untouched
    const minted = await publicQuoteInternals.insertFreshWizardDraft(trx, {
      leadId: lead,
      priorEstimateId: est1,
      estFields: {
        customer_id: cust,
        customer_name: 'Sample Homeowner',
        customer_phone: '+19415550199',
        address: '202 Second Property Way, Bradenton, FL 34211',
        service_interest: 'Lawn Care',
      },
      estimateDataObj: { lead_id: lead },
      carried: false,
      carriedAddressFlag: null,
      clearedUnderLock: false,
    });
    expect(minted.claimBlocked).toBe(false);
    expect(minted.id).toBeTruthy();
    expect(minted.id).not.toBe(est1);

    const est1Row = await trx('estimates').where({ id: est1 }).first();
    expect(est1Row.archived_at).toBeTruthy();
    expect(est1Row.sold_by_technician_id).toBe(tech2);

    // autoFillSoldByEstimateId automatically preserves print attribution on the replacement wizard draft
    const autoFilledReplacement = await autoFillSoldByEstimateId(minted.id, {
      database: trx,
      now: () => new Date('2027-04-10T15:30:00Z'),
    });
    expect(autoFilledReplacement).toMatchObject({
      sold_by_technician_id: tech2,
      sold_by_source: 'print',
      sold_by_lead_id: lead,
    });

    // Self-book the replacement quote 3 months later → two separate commission_sales windows
    await trx('estimates').where({ id: minted.id }).update({ archived_at: new Date('2027-04-10T16:00:00Z') });
    await trx('scheduled_services').insert({
      id: randomUUID(),
      customer_id: cust,
      service_type: 'Lawn Care',
      scheduled_date: '2027-04-15',
      status: 'confirmed',
      source_estimate_id: minted.id,
      created_at: new Date('2027-04-10T16:00:00Z'),
    });

    await trx('commission_plan_events').insert([[est1, '2027-01-10'], [minted.id, '2027-04-10']].map(([estimateId, acceptedOn]) => ({
      estimate_id: estimateId, technician_id: tech2, customer_id: cust, service_category: 'one_time', is_recurring: false,
      accepted_on: acceptedOn, locked_rate_bps: 500,
    })));
    await syncCommissionLines(trx, { weekEnd: '2027-04-14' });
    const sales = await trx('commission_sales')
      .whereIn('estimate_id', [est1, minted.id])
      .orderBy('accepted_on', 'asc')
      .select(
        'estimate_id',
        'technician_id',
        trx.raw("to_char(accepted_on, 'YYYY-MM-DD') as accepted_on"),
        trx.raw("to_char(window_end, 'YYYY-MM-DD') as window_end"),
      );
    expect(sales).toEqual([
      { estimate_id: est1, technician_id: tech2, accepted_on: '2027-01-10', window_end: '2028-01-09' },
      { estimate_id: minted.id, technician_id: tech2, accepted_on: '2027-04-10', window_end: '2028-04-09' },
    ]);

    // If an admin explicitly cleared Sold by on a wizard draft for a lead, a replacement draft stays cleared
    const clearedLead = await makeLead(cust, {
      created_at: new Date('2027-01-12T15:00:00Z'),
      extracted_data: JSON.stringify({ utm: { source: 'business_card', content: 'tech2' } }),
    });
    await makeEstimate(cust, {
      source: 'quote_wizard',
      status: 'draft',
      sold_by_source: 'cleared',
      archived_at: new Date('2027-01-12T16:00:00Z'),
      estimate_data: JSON.stringify({ lead_id: clearedLead }),
    });
    const estAfterClear = await makeEstimate(cust, {
      source: 'quote_wizard',
      status: 'draft',
      estimate_data: JSON.stringify({ lead_id: clearedLead }),
    });
    const afterClearFilled = await autoFillSoldByEstimateId(estAfterClear, {
      database: trx,
      now: () => new Date('2027-04-12T15:30:00Z'),
    });
    expect(afterClearFilled.sold_by_source).toBeNull();
  });

  test('syncCommissionLines serializes on estimates FOR UPDATE with overlapping Sold by edits', async () => {
    // Runs on real committed rows across two connections so PG row locks actually contend.
    const techA = randomUUID();
    const techB = randomUUID();
    const custId = randomUUID();
    const estId = randomUUID();
    const visitId = randomUUID();
    try {
      await database('technicians').insert([
        { id: techA, name: 'Race Tech A', employment_type: 'w2', employment_status: 'active', active: true, role: 'technician' },
        { id: techB, name: 'Race Tech B', employment_type: 'w2', employment_status: 'active', active: true, role: 'technician' },
      ]);
      await database('customers').insert({
        id: custId, first_name: 'Race', last_name: 'Customer',
        phone: `+1941555${String(Math.floor(1000 + Math.random() * 8999))}`,
        address_line1: '303 Lock Test Ln', city: 'Bradenton', zip: '34211',
      });
      await database('estimates').insert({
        id: estId, customer_id: custId, customer_name: 'Race Customer', customer_phone: '+19415550188',
        address: '303 Lock Test Ln, Bradenton, FL 34211', status: 'draft', source: 'quote_wizard',
        sold_by_technician_id: techA, sold_by_source: 'print', archived_at: new Date('2027-03-05T15:00:00Z'),
      });
      await database('scheduled_services').insert({
        id: visitId, customer_id: custId, service_type: 'General Pest Control',
        scheduled_date: '2027-03-08', status: 'confirmed', source_estimate_id: estId,
        created_at: new Date('2027-03-05T15:00:00Z'),
      });

      // The office checked it for techB, so only a sync that reads the new Sold by pays it.
      await database('commission_plan_events').insert({
        estimate_id: estId, technician_id: techB, customer_id: custId, service_category: 'one_time', is_recurring: false,
        accepted_on: '2027-03-05', locked_rate_bps: 500,
      });

      // Tx1 holds FOR UPDATE on estimates (simulating an admin Sold by edit in flight from techA -> techB)
      let releaseTx1;
      const gate = new Promise((r) => { releaseTx1 = r; });
      let markLocked;
      const tx1Locked = new Promise((r) => { markLocked = r; });
      const tx1Done = database.transaction(async (t1) => {
        await t1('estimates').where({ id: estId }).forUpdate().first();
        markLocked();
        await gate;
        await t1('estimates').where({ id: estId }).update({
          sold_by_technician_id: techB,
          sold_by_source: 'office',
          sold_by_set_by: null,
          sold_by_set_at: new Date(),
        });
      });
      await tx1Locked;

      // Tx2 runs syncCommissionLines while Tx1 holds the estimate lock: Tx2 must wait for Tx1,
      // then observe techB (never stale techA).
      let syncDone = false;
      const syncPromise = database.transaction(async (t2) => {
        await syncCommissionLines(t2, { weekEnd: '2027-03-07' });
        syncDone = true;
      });

      await new Promise((r) => setTimeout(r, 80));
      expect(syncDone).toBe(false);
      releaseTx1();
      await Promise.all([tx1Done, syncPromise]);

      const sale = await database('commission_sales').where({ estimate_id: estId }).first();
      expect(sale).toBeTruthy();
      expect(sale.technician_id).toBe(techB);
    } finally {
      await database('commission_plan_events').where({ estimate_id: estId }).del().catch(() => {});
      await database.raw('ALTER TABLE commission_sales DISABLE TRIGGER protect_commission_sales').catch(() => {});
      await database('commission_sales').where({ estimate_id: estId }).del().catch(() => {});
      await database.raw('ALTER TABLE commission_sales ENABLE TRIGGER protect_commission_sales').catch(() => {});
      await database('scheduled_services').where({ id: visitId }).del().catch(() => {});
      await database('estimates').where({ id: estId }).del().catch(() => {});
      await database('customers').where({ id: custId }).del().catch(() => {});
      await database('technicians').whereIn('id', [techA, techB]).del().catch(() => {});
    }
  });

  test('admin payroll /print-slots routes enforce auth and support GET/PUT/DELETE', async () => {
    const tech2 = await makeTech('Alex RouteTwo');

    // Non-admin rejected
    const forbidden = await reqApi('GET', '/api/admin/payroll/print-slots', { headers: { 'x-test-role': 'technician' } });
    expect(forbidden.status).toBe(403);

    // Write requires owner full access
    const noFull = await reqApi('PUT', '/api/admin/payroll/print-slots/tech2/assignments', {
      headers: { 'x-test-full-access': 'false' },
      body: { technicianId: tech2, effectiveFrom: '2027-01-04' },
    });
    expect(noFull.status).toBe(403);

    // Valid PUT + GET + DELETE
    const putRes = await reqApi('PUT', '/api/admin/payroll/print-slots/tech2/assignments', {
      body: { technicianId: tech2, effectiveFrom: '2027-01-04', note: 'Route 2 hire' },
    });
    expect(putRes.status).toBe(200);
    expect(putRes.data.assignment).toMatchObject({
      slotCode: 'tech2', technicianId: tech2, effectiveFrom: '2027-01-04',
    });

    const getRes = await reqApi('GET', '/api/admin/payroll/print-slots');
    expect(getRes.status).toBe(200);
    expect(getRes.data.slots.find((s) => s.slotCode === 'tech2').assignments).toHaveLength(1);

    const delRes = await reqApi('DELETE', `/api/admin/payroll/print-slots/assignments/${putRes.data.assignment.id}`);
    expect(delRes.status).toBe(200);
    expect(delRes.data).toMatchObject({ removed: true, slotCode: 'tech2' });
  });

  test('migration down refuses when assignments or print-credited estimates exist', async () => {
    const tech2 = await makeTech('Alex RouteTwo');
    await assignSlot('tech2', { technicianId: tech2, effectiveFrom: '2027-01-04' }, ADMIN_ID, trx);
    await expect(migration.down(trx)).rejects.toThrow(/slot assignment/);
  });
});
