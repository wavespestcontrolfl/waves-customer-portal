/**
 * GATE_CALL_NEW_NUMBER_BOOKING through PostgreSQL (owner 2026-12-22): a strong name-and-address match from a number
 * not on file may book, and everything else for that number stays locked until the office confirms it. Synthetic
 * names, numbers and addresses only; every write is rolled back. Skips without DATABASE_URL.
 */
const SKIP = !process.env.DATABASE_URL;

jest.setTimeout(60000);
let mockConn;
jest.mock('../models/db', () => {
  const proxy = (...args) => mockConn(...args);
  proxy.raw = (...args) => mockConn.raw(...args);
  proxy.transaction = (...args) => mockConn.transaction(...args);
  Object.defineProperty(proxy, 'fn', { get: () => mockConn.fn });
  return proxy;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  ...jest.requireActual('../middleware/admin-auth'),
  adminAuthenticate: (req, _res, next) => { req.techRole = req.headers['x-test-role'] || 'admin'; next(); },
}));

const fs = require('fs');
const path = require('path');
const knex = require('knex');
const express = require('express');
const { randomUUID } = require('crypto');
const crmLink = require('../services/call-crm-address-link');
const booking = require('../services/call-new-number-booking');
const guard = require('../services/call-billing-payer-guard');

const GATES = { GATE_CALL_CRM_ADDRESS_LINK: 'true', GATE_CALL_NEW_NUMBER_BOOKING: 'true' };
const saved = Object.fromEntries(Object.keys(GATES).map((k) => [k, process.env[k]]));
const NEW_NUMBER = '+19415550188';
const EXACT = { first_name: 'Morgan', last_name: 'Brooks' };

afterAll(() => Object.entries(saved).forEach(([k, v]) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; }));
beforeEach(() => Object.assign(process.env, GATES));

describe('what a strong link may do before the number is confirmed', () => {
  const call = { metadata: { crm_address_link: { linked: true, tier: 'strong_full_name' } } };
  const state = (bookingAllowed) => crmLink.resolvePendingCrmLinkState({
    call, customerId: 'cust-1', callSecondaryContacts: [{ phone: '+19415550177' }], bookingAllowed,
  });
  const gateArgs = { v2SmsBlocked: false, v2EmailBlocked: false, genericBookingUnbookable: false, inboundCanCreate: true, outboundCanCreate: false, isOutbound: false, serviceResolution: { reason: null } };

  test('it may book', () => {
    expect(state(true).resolveBookingGate(gateArgs).canCreate).toBe(true);
    expect(state(false).resolveBookingGate(gateArgs)).toMatchObject({ canCreate: false, skippedReason: 'pending_crm_address_link' });
  });
  test('every normal booking rule still holds it', () => {
    expect(state(true).resolveBookingGate({ ...gateArgs, inboundCanCreate: false, serviceResolution: { reason: 'no_service' } })).toMatchObject({ canCreate: false, skippedReason: 'no_service' });
    expect(state(true).resolveBookingGate({ ...gateArgs, genericBookingUnbookable: true }).canCreate).toBe(false);
  });
  test.each([
    ['the link is still unconfirmed', (s) => s.pending, true],
    ['no texts or emails after the booking', (s) => { const g = s.resolveBookingGate(gateArgs); return [g.v2SmsBlocked, g.v2EmailBlocked]; }, [true, true]],
    ['no texts or emails before the booking', (s) => s.applyCommsHold(false, false), { v2SmsBlocked: true, v2EmailBlocked: true }],
    ['no reschedule, cancel or saved facts (no verified customer)', (s) => s.verifiedCustomerId, null],
    ['no claim for estimate email', (s) => s.verifiedProcToken('tok'), null],
    ['the number is not written to the contact', (s) => s.callerPhoneUnverified, true],
    ['no payer is created or put on the visit', (s) => s.verifiedOnly(() => 'payer-1'), null],
    ['no second-contact opt-ins', (s) => s.callSecondaryContacts, []],
    ['a held booking still files its office card', (s) => s.shouldFileSkippedBookingCard(), true],
  ])('%s', (_name, read, expected) => { expect(read(state(true))).toEqual(expected); });

  test('no flexible time is picked for them, and no missed visit is moved', () => {
    expect(state(true).resolveBookingGate(gateArgs).mayPickFlexTime).toBe(false);
    expect(state(true).mayMoveVisit({ action: 'apply' })).toBe(false);
    const confirmed = crmLink.resolvePendingCrmLinkState({ call: { metadata: {} }, customerId: 'cust-1' });
    expect([confirmed.resolveBookingGate(gateArgs).mayPickFlexTime, confirmed.mayMoveVisit({ action: 'apply' }), confirmed.mayMoveVisit({ action: 'review' })]).toEqual([true, true, false]);
  });

  test('wiring: the booking path asks each of these, and writes the card with the visit', () => {
    const src = fs.readFileSync(path.join(__dirname, '../services/call-recording-processor.js'), 'utf8');
    // Both read the raw extraction again, so an emptied contact list does not stop them.
    expect(src.match(/await [\w.(]*(?:\(\) => )?resolveCallBillingPayer\(/g)).toEqual(['await pendingCrmLink.verifiedOnly(() => resolveCallBillingPayer(']);
    expect(src).toMatch(/\.recordForCall\(\{\s+scheduledServiceId: svc\.id,\s+customerId: pendingCrmLink\.verifiedCustomerId,/);
    expect(src).toMatch(/bookingGate\.mayPickFlexTime && !isMarinTranscriptOnlyCall\) \{\s+const flexOutcome/);
    expect(src).toContain('settleMakeup(pendingCrmLink.mayMoveVisit(svc.__makeup)');
    expect(src).toMatch(/if \(created\) \{\s+await newNumber\.booked\(trx, created\);/);
    expect(src).toMatch(/await lockCustomerComms\(trx, customer\.id\);\s+await newNumber\.recheck\(trx\);/);
    // Each way a visit is found instead of made is checked before anything on it changes.
    expect(src).toMatch(/const existing = await findExistingCallAppointment\(\{[^}]*\}\);\s+await newNumber\.reuse\(trx, existing\);/);
    expect(src).toContain('const attachMatch = await newNumber.reuse(trx, attachable.row &&');
    expect(src).toMatch(/if \(existingByKey\) \{\s+await newNumber\.reuse\(trx, existingByKey\);/);
    expect(src).toMatch(/unexpected state'\);\s+\}\)\.catch\(heldResult\);/);
  });
});

(SKIP ? describe.skip : describe)('a visit booked from a number not on file (PostgreSQL)', () => {
  let database; let trx; let server; let base; let customerId; let callId; let visitId; let link;

  beforeAll(async () => {
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    const app = express();
    app.use(express.json());
    app.use('/admin/triage', require('../routes/admin-triage'));
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => { await new Promise((resolve) => server.close(resolve)); await database.destroy(); });

  beforeEach(async () => {
    trx = await database.transaction();
    mockConn = trx;
    [customerId, callId, visitId] = [randomUUID(), randomUUID(), randomUUID()];
    await trx('customers').insert({ id: customerId, ...EXACT, phone: '+19415550101', address_line1: '2401 Cedar Creek Ln', city: 'Bradenton', state: 'FL', zip: '34203', active: true });
    await trx('call_log').insert({ id: callId, twilio_call_sid: `CA${randomUUID()}`, direction: 'inbound', from_phone: NEW_NUMBER, to_phone: '+19415550100', processing_token: 'tok' });
    link = await runLink(callId);
    await trx('scheduled_services').insert({ id: visitId, customer_id: customerId, scheduled_date: '2027-01-12', service_type: 'Pest Control Service', status: 'pending', source_call_log_id: callId });
  });
  afterEach(async () => { await trx.rollback(); });

  const crmArgs = (id = callId, extracted = EXACT, over = {}) => ({
    conn: trx, call: { id, from_phone: NEW_NUMBER, metadata: {} }, procToken: 'tok', extracted: { ...extracted, address_line1: '2401 Cedar Creek Ln' },
    v2CanonicalExtraction: { call_nature: 'existing_customer_service', caller: { relationship_to_property: 'owner' } },
    v2ApprovedExtraction: { scheduling: { status: 'confirmed', confirmed_start_at: '2027-01-12T10:00:00-05:00' } },
    statedAddress: { street_line_1: '2401 Cedar Creek Ln', city: 'Bradenton', postal_code: '34203' },
    transcription: 'Caller: This is Morgan Brooks.', callerAni: NEW_NUMBER, ...over,
  });
  const runLink = (id, extracted) => crmLink.runCallCrmAddressLink(crmArgs(id, extracted));
  const mayBook = (over = {}) => booking.strongLinkMayBook(trx, { customerId, link, crmArgs: crmArgs(), ...over });
  const lane = (over = {}) => booking.newNumberBooking({ pending: true, customerId, link, crmArgs: crmArgs(), ...over });
  const visit = async (over = {}) => ({ ...(await trx('scheduled_services').where({ id: visitId }).first()), ...over });
  const file = async () => lane().booked(trx, await visit());
  const heldFor = (step) => step.then(() => null, (err) => booking.heldResult(err).__held.reason);
  const card = () => trx('triage_items').where({ call_log_id: callId, reason_code: 'new_number_booking' }).first();
  const held = () => guard.checkOpenUnresolvedBillingPartyHold(trx, visitId, null, { throwOnError: true });
  const office = async (action) => {
    const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
    return require('../services/sms-household-link-admin').handleHouseholdLinkRoute(trx, { body: { action, phone: NEW_NUMBER, customerId } }, res);
  };
  const put = async (verb) => {
    const row = await card();
    const res = await fetch(`${base}/admin/triage/${row.id}/${verb}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ expected_updated_at: row.updated_at }) });
    return { status: res.status, body: await res.json() };
  };

  test('the number is asked about again when the visit is written: removed, or owned by someone else, it books nothing', async () => {
    expect(await heldFor(lane().recheck(trx))).toBeNull();
    expect((await office('unlink')).code).toBe(200);
    expect(await heldFor(lane().recheck(trx))).toBe('pending_crm_address_link');
    // Anyone but an unconfirmed caller passes untouched.
    expect(await heldFor(lane({ pending: false }).recheck(trx))).toBeNull();
    await expect((async () => booking.heldResult(new Error('other')))()).rejects.toThrow('other');
  });

  test('a retry earns nothing from the earlier match: a caller ID they disclaim, or a second account like this one, books nothing', async () => {
    const stamped = { ...crmArgs().call, metadata: { crm_address_link: { linked: true, tier: 'strong_full_name' } } };
    const retry = (over) => mayBook({ link: { linked: false }, crmArgs: crmArgs(callId, EXACT, { call: stamped, ...over }) });
    expect(await retry()).toBe(true);
    expect(await retry({ v2CanonicalExtraction: { call_nature: 'existing_customer_service', caller: { relationship_to_property: 'owner', caller_id_disclaimed: true } } })).toBe(false);
    await trx('customers').insert({ id: randomUUID(), ...EXACT, phone: '+19415550103', address_line1: '2401 Cedar Creek Ln', city: 'Bradenton', state: 'FL', zip: '34203', active: true });
    expect(await retry()).toBe(false);
  });

  test('a visit this call did not make is held for the office and never touched, even one staff tied to the call; its own keeps its hold', async () => {
    // visitId carries this call's id, as a visit staff made for the call or attached to it does.
    expect(await heldFor(lane().reuse(trx, await visit()))).toBe('ambiguous_existing_appointment');
    await file();
    expect(await heldFor(lane().reuse(trx, await visit({ id: randomUUID() })))).toBe('ambiguous_existing_appointment');
    expect(await heldFor(lane().reuse(trx, null))).toBeNull();
    expect((await lane().reuse(trx, await visit())).id).toBe(visitId);
    expect(await lane({ pending: false }).reuse(trx, { id: 'any' })).toEqual({ id: 'any' });
    expect(await held()).toBe('unresolved_billing_party_hold');
  });

  test('the visit must be at this account\'s own address, not another one the caller mentioned', async () => {
    const at = (line1, city, zip) => visit({ service_address_line1: line1, service_address_city: city, service_address_zip: zip });
    expect(await heldFor(lane().booked(trx, await at('77 Heron Point Dr', 'Sarasota', '34231')))).toBe('pending_crm_address_link');
    expect(await card()).toBeUndefined();
    expect(await heldFor(lane().booked(trx, await at('2401 Cedar Creek Ln', 'Bradenton', '34203')))).toBeNull();
    expect(await card()).toMatchObject({ status: 'open' });
    // Rebooked after that visit was cancelled: the same card, on the new visit.
    const again = randomUUID();
    await trx('scheduled_services').insert({ id: again, customer_id: customerId, scheduled_date: '2027-01-12', service_type: 'Pest Control Service', status: 'pending', source_call_log_id: callId });
    await lane().booked(trx, await visit({ id: again }));
    expect((await card()).payload.scheduled_service_id).toBe(again);
  });

  test('confirming the number on another account never releases a card whose number was removed', async () => {
    await file();
    expect((await office('unlink')).code).toBe(200);
    const other = randomUUID();
    await trx('customers').insert({ id: other, first_name: 'Dana', last_name: 'Reed', phone: '+19415550102', active: true });
    for (const customer of [other, customerId]) await booking.settleNewNumberCards(trx, { phone: NEW_NUMBER, customerId: customer, action: 'confirm', actorId: 'admin' });
    expect(await card()).toMatchObject({ status: 'open' });
    expect(await held()).toBe('unresolved_billing_party_hold');
  });
  test('confirming for one customer leaves another customer\'s open card alone', async () => {
    await file();
    await booking.settleNewNumberCards(trx, { phone: NEW_NUMBER, customerId: randomUUID(), action: 'confirm', actorId: 'admin' });
    expect(await held()).toBe('unresolved_billing_party_hold');
  });

  test('another owner of the number does not close the card; Remove still works', async () => {
    await file();
    await trx('customers').insert({ id: randomUUID(), first_name: 'Dana', last_name: 'Reed', phone: NEW_NUMBER, active: true });
    expect(await put('resolve')).toMatchObject({ status: 409, body: { code: 'NUMBER_UNCONFIRMED' } });
    const shown = await card();
    expect(await booking.settleNumberFromCard(trx, { cardId: shown.id, action: 'unlink', expectedUpdatedAt: shown.updated_at, actorId: 'admin' })).toMatchObject({ ok: true });
    expect((await put('resolve')).status).toBe(200);
  });

  test('once removed through the card, a later link of the same number does not block closing it', async () => {
    await file();
    expect((await office('unlink')).code).toBe(200);
    const later = randomUUID();
    await trx('call_log').insert({ id: later, twilio_call_sid: `CA${randomUUID()}`, direction: 'inbound', from_phone: NEW_NUMBER, to_phone: '+19415550100', processing_token: 'tok' });
    expect(await runLink(later)).toMatchObject({ linked: true });
    expect(await mayBook({ crmArgs: crmArgs(later) })).toBe(true);
    // Nor does the old card act on the new link.
    const old = await card();
    for (const action of ['confirm', 'unlink']) expect(await booking.settleNumberFromCard(trx, { cardId: old.id, action, expectedUpdatedAt: old.updated_at, actorId: 'admin' })).toMatchObject({ ok: false, status: 409 });
    expect(await crmLink.numberStateOn(trx, customerId, NEW_NUMBER)).toBe('waiting');
    // And the call it was removed from neither books again nor touches its visit, before or after the card is closed.
    expect(await heldFor(lane().recheck(trx))).toBe('pending_crm_address_link');
    expect((await put('resolve')).status).toBe(200);
    expect(await heldFor(lane().recheck(trx))).toBe('pending_crm_address_link');
  });

  test('the contact change and its card succeed or fail together', async () => {
    await file();
    const before = (await trx('customers').where({ id: customerId }).first()).service_preferences;
    await trx.raw("ALTER TABLE triage_items ADD CONSTRAINT no_unlink CHECK (COALESCE(payload->>'unlinked', '') <> 'true') NOT VALID");
    await expect(office('unlink')).rejects.toThrow(/no_unlink/);
    expect((await trx('customers').where({ id: customerId }).first()).service_preferences).toEqual(before);
  });

  test('the card\'s buttons act on the card and version shown, or on nothing', async () => {
    await file();
    const shown = await card();
    const press = async (action, updatedAt = shown.updated_at) => {
      const res = await fetch(`${base}/admin/triage/${shown.id}/settle-number`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, expected_updated_at: updatedAt }) });
      return res.status;
    };
    const contact = async () => (await trx('customers').where({ id: customerId }).first()).service_contact_phone;
    expect(await press('confirm', '2026-01-01T00:00:00.000Z')).toBe(409);
    expect([await contact(), (await card()).status]).toEqual([null, 'open']);
    expect(await press('confirm')).toBe(200);
    expect([await contact(), (await card()).status]).toEqual([NEW_NUMBER, 'resolved']);
    // Another admin's stale Remove: the confirmed contact stays.
    expect(await press('unlink')).toBe(409);
    expect(await contact()).toBe(NEW_NUMBER);
  });

  test('a closed card changes nothing about the same number linked again later, whatever version is sent', async () => {
    await file();
    const shown = await card();
    await trx('triage_items').where({ id: shown.id }).update({ status: 'resolved' });
    expect(await crmLink.numberStateOn(trx, customerId, NEW_NUMBER)).toBe('waiting');
    const res = await fetch(`${base}/admin/triage/${shown.id}/settle-number`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'unlink', expected_updated_at: '1970-01-01T00:00:00.000Z' }) });
    expect([res.status, await crmLink.numberStateOn(trx, customerId, NEW_NUMBER)]).toEqual([409, 'waiting']);
  });

  test('Confirm and Remove hold the customer row before reading it', async () => {
    await file();
    const shown = await card();
    const seen = [];
    const watch = (q) => { if (/"customers"/.test(q.sql)) seen.push(q.sql); };
    trx.on('query', watch);
    await booking.settleNumberFromCard(trx, { cardId: shown.id, action: 'unlink', expectedUpdatedAt: shown.updated_at, actorId: 'admin' });
    const reads = seen.filter((sql) => /^select/i.test(sql) && !/recursive/.test(sql));
    expect(reads[0]).toMatch(/for update$/);
  });

  test('Remove on an open card never takes off a contact staff saved some other way since', async () => {
    await file();
    await trx('customers').where({ id: customerId }).update({ service_contact_name: 'Morgan Brooks', service_contact_phone: NEW_NUMBER, service_preferences: '{}' });
    const shown = await card();
    expect(await booking.settleNumberFromCard(trx, { cardId: shown.id, action: 'unlink', expectedUpdatedAt: shown.updated_at, actorId: 'admin' })).toMatchObject({ ok: false, status: 409 });
    expect((await trx('customers').where({ id: customerId }).first()).service_contact_phone).toBe(NEW_NUMBER);
  });

  test('only an exact full name on this call books, only while the number is held here, and only with the gate on', async () => {
    expect(link).toMatchObject({ linked: true, tier: 'strong_full_name' });
    expect(await mayBook()).toBe(true);
    expect(await mayBook({ crmArgs: crmArgs(callId, { first_name: 'Morgana', last_name: 'Brooks' }) })).toBe(false);
    // First name only is a weaker tier.
    expect(await mayBook({ crmArgs: crmArgs(callId, { first_name: 'Morgan', last_name: '' }) })).toBe(false);
    // A later call from the held number that did not itself match earns nothing.
    expect(await mayBook({ link: { linked: false } })).toBe(false);
    process.env.GATE_CALL_NEW_NUMBER_BOOKING = '1';
    expect(await mayBook()).toBe(false);
    process.env.GATE_CALL_NEW_NUMBER_BOOKING = 'true';
    await trx('customers').insert({ id: randomUUID(), first_name: 'Dana', last_name: 'Reed', phone: NEW_NUMBER, active: true });
    expect(await mayBook()).toBe(false);
  });

  test('only an approved extraction with a confirmed start books, never a time the older reader heard', async () => {
    for (const v2ApprovedExtraction of [null, { scheduling: { status: 'requested', confirmed_start_at: '2027-01-12T10:00:00-05:00' } }, { scheduling: { status: 'confirmed', confirmed_start_at: null } }]) {
      expect(await mayBook({ crmArgs: crmArgs(callId, EXACT, { v2ApprovedExtraction }) })).toBe(false);
    }
    expect(fs.readFileSync(path.join(__dirname, '../services/call-recording-processor.js'), 'utf8')).toMatch(/const crmArgs = \{[^}]*\bv2ApprovedExtraction,/);
  });

  test.each([
    ['staff unlinked the call', { customer_id: null }],
    ['staff chose the customer themselves', { metadata: JSON.stringify({ crm_address_link: { linked: true }, customer_link_override: { customer_id: null } }) }],
  ])('%s while this one waited: nothing is booked or reused', async (_name, change) => {
    await file();
    await trx('call_log').where({ id: callId }).update(change);
    expect(await heldFor(lane().reuse(trx, await visit()))).toBe('pending_crm_address_link');
    expect(await heldFor(lane().booked(trx, await visit({ id: randomUUID() })))).toBe('pending_crm_address_link');
    expect((await card()).payload.scheduled_service_id).toBe(visitId);
  });

  test('a newer pass took the call: this one stops, with no card and no booking', async () => {
    await file();
    await trx('call_log').where({ id: callId }).update({ processing_token: 'newer' });
    for (const step of [async () => lane().reuse(trx, await visit()), async () => lane().booked(trx, await visit({ id: randomUUID() }))]) {
      const err = await step().catch((e) => e);
      expect(err).toMatchObject({ abortProcessing: true });
      expect(() => booking.heldResult(err)).toThrow(/claim lost/);
    }
  });

  test('a number Confirm cannot save does not book', async () => {
    const abroad = { callerAni: '+442079460188' };
    const real = crmLink.currentCrmLinkDecision;
    try {
      crmLink.currentCrmLinkDecision = async () => ({ action: 'link', tier: 'strong_full_name', alreadyHeldOnTarget: true, customerId });
      expect(await mayBook()).toBe(true);
      expect(await mayBook({ crmArgs: crmArgs(callId, EXACT, abroad) })).toBe(false);
    } finally { crmLink.currentCrmLinkDecision = real; }
  });

  test('reprocessing a call that already has its visit does not ask the office to book again', async () => {
    const asks = async (over = {}) => (await booking.notBooked(trx, { pending: true, reason: 'held', call: { id: callId }, customerId, ...over })).askOffice;
    expect(await booking.notBooked(trx, { pending: true, reason: 'held', call: { id: callId }, customerId })).toMatchObject({ reason: booking.ALREADY_BOOKED, askOffice: false });
    // Only a follow-up left: the visit itself still needs booking.
    const followUp = randomUUID();
    await trx('scheduled_services').insert({ id: followUp, customer_id: customerId, scheduled_date: '2027-01-26', service_type: 'Pest Control Service', status: 'pending', source_call_log_id: callId, parent_service_id: visitId });
    await trx('scheduled_services').where({ id: visitId }).update({ status: 'cancelled' });
    expect(await asks()).toBe(true);
    expect(await booking.notBooked(trx, { pending: false, reason: 'no_service', call: { id: callId }, customerId })).toEqual({ reason: 'no_service', askOffice: false });
    const src = fs.readFileSync(path.join(__dirname, '../services/call-recording-processor.js'), 'utf8');
    expect(src).toContain('skippedReason: skip.reason, alreadyBooked: skip.alreadyBooked };');
    expect(src).toContain('fileSkippedBookingCard({ onlyIf: skip.askOffice,');
    // …nor does the later "approved but not booked" fallback.
    expect(src).toContain('const heldReasons = new Set([ALREADY_BOOKED,');
  });

  test('a nickname links but does not book, and neither does any weaker kind of match', async () => {
    const real = crmLink.currentCrmLinkDecision;
    try {
      crmLink.currentCrmLinkDecision = async (...args) => ({ ...(await real(...args)), tier: 'household_contact' });
      expect(await mayBook()).toBe(false);
    } finally { crmLink.currentCrmLinkDecision = real; }
    await trx('customers').where({ id: customerId }).update({ first_name: 'Michael' });
    const nickname = crmArgs(callId, { first_name: 'Mike', last_name: 'Brooks' });
    expect(await crmLink.currentCrmLinkDecision(trx, nickname)).toMatchObject({ action: 'link', tier: 'strong_full_name' });
    expect(await mayBook({ crmArgs: nickname })).toBe(false);
    expect(await mayBook({ crmArgs: crmArgs(callId, { first_name: 'Michael', last_name: 'Brooks' }) })).toBe(true);
  });

  test('a second call from the held number is not on file: it must match again, and an inbound text only labels the thread', async () => {
    const { findCustomerForCallContact } = require('../services/call-recording-processor')._test;
    expect(await findCustomerForCallContact(NEW_NUMBER, EXACT)).toBeNull();
    expect(await require('../utils/known-caller-phone').knownCallerPhoneExists(trx, NEW_NUMBER)).toBe(false);
    const row = await trx('customers').where({ id: customerId }).first();
    expect([row.phone, row.secondary_phone, row.service_contact_phone, row.service_contact2_phone, row.service_contact3_phone]).not.toContain(NEW_NUMBER);
    expect(row.service_preferences.auto_linked_sms_contacts).toEqual([expect.objectContaining({ phone: NEW_NUMBER, source: crmLink.AUTO_LINK_SOURCE })]);
    const second = randomUUID();
    await trx('call_log').insert({ id: second, twilio_call_sid: `CA${randomUUID()}`, direction: 'inbound', from_phone: NEW_NUMBER, to_phone: '+19415550100', processing_token: 'tok' });
    expect(await runLink(second, { first_name: 'Dana', last_name: 'Reed' })).toMatchObject({ linked: false });
    expect(await runLink(second)).toMatchObject({ linked: true, tier: 'strong_full_name' });
  });

  test('the visit is not charged automatically until the office confirms the number', async () => {
    expect(await held()).toBeNull();
    await file();
    expect(await held()).toBe('unresolved_billing_party_hold');
    await expect(guard.assertSelfPayVisitNotBillingHeld(trx, visitId, false, null)).rejects.toMatchObject({ code: 'UNRESOLVED_BILLING_PARTY_HOLD' });
    for (const verb of ['resolve', 'dismiss']) expect(await put(verb)).toMatchObject({ status: 409, body: { code: 'NUMBER_UNCONFIRMED' } });
    expect((await office('confirm')).code).toBe(200);
    expect(await card()).toMatchObject({ status: 'resolved', resolution_source: 'human' });
    expect(await held()).toBeNull();
    expect((await trx('customers').where({ id: customerId }).first()).service_contact_phone).toBe(NEW_NUMBER);
  });

  test.each(['offered', 'redeemed'])('an account with an %s inspection credit still in its window is booked by the office', async (status) => {
    const offer = { customer_id: customerId, source_scheduled_service_id: visitId, amount: 75, status, created_at: new Date(Date.now() - 86400000) };
    await trx('inspection_credit_offers').insert({ ...offer, expires_at: new Date(Date.now() - 3600000) });
    expect(await mayBook()).toBe(true);
    await trx('inspection_credit_offers').update({ expires_at: new Date(Date.now() + 3600000) }).where({ customer_id: customerId });
    expect(await heldFor(lane().recheck(trx))).toBe('pending_crm_address_link');
  });

  test('so is one owed a credit whose offer never saved', async () => {
    const inspection = randomUUID();
    await trx('scheduled_services').insert({ id: inspection, customer_id: customerId, scheduled_date: '2026-12-01', service_type: 'Pest Inspection', status: 'completed' });
    await trx('service_records').insert({ customer_id: customerId, scheduled_service_id: inspection, service_date: '2026-12-01', service_type: 'Pest Inspection', service_data: JSON.stringify({ inspectionCreditOptIn: true }) });
    expect(await heldFor(lane().recheck(trx))).toBe('pending_crm_address_link');
    // Saved after all, and since run out: nothing is owed.
    await trx('inspection_credit_offers').insert({ customer_id: customerId, source_scheduled_service_id: inspection, amount: 75, status: 'expired', created_at: new Date(Date.now() - 86400000), expires_at: new Date(Date.now() - 3600000) });
    expect(await heldFor(lane().recheck(trx))).toBeNull();
  });

  test('a held booking files the one protected "book this by hand" card, not a card of its own', () => {
    const src = fs.readFileSync(path.join(__dirname, '../services/call-recording-processor.js'), 'utf8');
    expect(src).toContain("!['on_file_house_number_conflict', 'pending_crm_address_link'].includes(svc.__held.reason)) await db('triage_items')");
    expect(src.match(/const heldReasons = new Set\(\[[^\]]*\]/)[0]).not.toContain('pending_crm_address_link');
  });

  test('the visit never turns into inspection credit, not even one promised in the same minute', async () => {
    const credit = require('../services/inspection-credit');
    await file();
    // The booking path records the booking next, as for any visit; then a closeout before it lands late.
    await credit.markBookingForInspectionCredit(trx, { customerId, scheduledServiceId: visitId, source: 'phone_call' });
    const inspection = randomUUID();
    await trx('scheduled_services').insert({ id: inspection, customer_id: customerId, scheduled_date: '2026-12-01', service_type: 'Rodent Inspection', status: 'completed' });
    await trx('inspection_credit_offers').insert({ customer_id: customerId, source_scheduled_service_id: inspection, source_service_key: 'rodent_inspection', amount: 75, status: 'offered', created_at: new Date(Date.now() - 3600000), expires_at: new Date(Date.now() + 86400000) });
    expect(await credit.redeemInspectionCreditForBooking({ customerId, scheduledServiceId: visitId, dbh: trx })).toMatchObject({ redeemed: 0 });
    await credit.sweepInspectionCreditRedemptions();
    expect(await trx('inspection_credit_offers').where({ customer_id: customerId }).first('status', 'credit_ledger_id')).toEqual({ status: 'offered', credit_ledger_id: null });
  });

  test('a card closed during the pass does not reopen the call at the end', async () => {
    const { settledCardReasons } = require('../services/call-recording-processor')._test;
    const reasons = ['text_number_differs', 'caller_phone_not_on_file'];
    await trx('triage_items').insert({ call_log_id: callId, reason_code: 'caller_phone_not_on_file', status: 'open', category: 'customer_field_conflict', severity: 'advisory', payload: '{}' });
    const settled = () => settledCardReasons(trx, callId, ['caller_phone_not_on_file', 'other'], reasons);
    expect(await settled()).toEqual([]);
    await file();
    expect(await settled()).toEqual(['caller_phone_not_on_file']);
    // The owed first name is judged the same way: open or claimed counts, closed does not.
    const owed = () => settledCardReasons(trx, callId, ['missing_first_name'], ['missing_first_name', ...reasons]);
    await trx('triage_items').insert({ call_log_id: callId, reason_code: 'missing_first_name', status: 'in_progress', category: 'customer_field_conflict', severity: 'advisory', payload: '{}' });
    expect(await owed()).toEqual([]);
    await trx('triage_items').where({ call_log_id: callId, reason_code: 'missing_first_name' }).update({ status: 'dismissed' });
    expect(await owed()).toEqual(['missing_first_name']);
  });

  test('a number the account lost, as a merge can do, still waits for Remove', async () => {
    await file();
    await trx('customers').where({ id: customerId }).update({ service_preferences: '{}' });
    expect(await put('resolve')).toMatchObject({ status: 409, body: { code: 'NUMBER_UNCONFIRMED' } });
    const shown = await card();
    const act = (action) => booking.settleNumberFromCard(trx, { cardId: shown.id, action, expectedUpdatedAt: shown.updated_at, actorId: 'admin' });
    expect(await act('confirm')).toMatchObject({ ok: false, status: 409 });
    expect(await act('unlink')).toMatchObject({ ok: true });
    expect((await put('resolve')).status).toBe(200);
  });

  test('its own visit is not reused once staff moved it to an address that is not this account\'s', async () => {
    await file();
    await trx('scheduled_services').where({ id: visitId }).update({ service_address_line1: '77 Heron Point Dr', service_address_city: 'Sarasota', service_address_zip: '34231' });
    expect(await heldFor(lane().reuse(trx, await visit()))).toBe('pending_crm_address_link');
  });

  test('a visit staff changed after this pass read it is held for the office, not reused from the old copy', async () => {
    await file();
    const asRead = await visit();
    const { service_address_line1: line1, status, source_call_log_id: source } = asRead;
    const other = randomUUID();
    await trx('customers').insert({ id: other, first_name: 'Riley', last_name: 'Stone', phone: '+19415550102', active: true });
    for (const edit of [{ service_address_line1: '77 Heron Point Dr' }, { customer_id: other }, { status: 'cancelled' }, { source_call_log_id: null }]) {
      await trx('scheduled_services').where({ id: visitId }).update(edit);
      expect([edit, await heldFor(lane().reuse(trx, asRead))]).toEqual([edit, 'ambiguous_existing_appointment']);
      await trx('scheduled_services').where({ id: visitId }).update({ service_address_line1: line1, customer_id: customerId, status, source_call_log_id: source });
    }
    // Held until this pass is done with it, so no edit lands in between.
    const seen = [];
    const watch = (q) => { if (/"scheduled_services"/.test(q.sql)) seen.push(q.sql); };
    trx.on('query', watch);
    expect((await lane().reuse(trx, asRead)).id).toBe(visitId);
    trx.removeListener('query', watch);
    expect(seen.some((sql) => /for update/.test(sql))).toBe(true);
  });

  test('processing a booked call again keeps it marked booked', async () => {
    const again = await booking.notBooked(trx, { pending: true, reason: 'held', call: { id: callId }, customerId });
    expect(again.alreadyBooked).toEqual({ scheduledServiceId: visitId, pendingOfficeReview: false });
    const { applyZeroTriageLayers } = require('../services/call-recording-processor')._test;
    const label = async (appointmentResult) => {
      await applyZeroTriageLayers({ call: { id: callId, from_phone: NEW_NUMBER, direction: 'inbound', customer_id: customerId }, callSid: 'CAtest', contactPhone: NEW_NUMBER, extracted: {}, v2Result: { status: 'valid', extraction: { call_nature: 'existing_customer_scheduling' } }, appointmentResult, pendingCrmAddressLink: true });
      return (await trx('call_log').where({ id: callId }).first()).disposition;
    };
    expect(await label({ scheduleCreated: false, skippedReason: again.reason })).toBe('existing_customer_routed');
    expect(await label({ scheduleCreated: false, skippedReason: again.reason, alreadyBooked: again.alreadyBooked })).toBe('booked');
  });

  test('one card for the number: the general one is closed by the booking, and not opened again after Remove', async () => {
    await trx('triage_items').insert({ call_log_id: callId, reason_code: 'caller_phone_not_on_file', status: 'open', category: 'customer_field_conflict', severity: 'advisory', payload: '{}' });
    // An earlier pass could not book: its task goes too. One skipped for another reason stays.
    const skipped = async (skipped_reason) => trx('triage_items').insert({ call_log_id: callId, reason_code: 'auto_booking_skipped_after_approval', status: 'open', category: 'time_ambiguous', severity: 'blocking', payload: JSON.stringify({ skipped_reason }) });
    await skipped('unparseable_date');
    await file();
    expect(await trx('triage_items').where({ call_log_id: callId, status: 'open' }).pluck('reason_code')).toEqual(expect.arrayContaining(['auto_booking_skipped_after_approval', 'new_number_booking']));
    await trx('triage_items').where({ call_log_id: callId, reason_code: 'auto_booking_skipped_after_approval' }).del();
    await skipped('pending_crm_address_link');
    await lane().reuse(trx, await visit());
    expect(await trx('triage_items').where({ call_log_id: callId, status: 'open' }).pluck('reason_code')).toEqual(['new_number_booking']);
    // The general card is not filed again while this one is open, nor after Remove. Another account's call still gets it.
    const asks = (who = customerId) => booking.numberCardAsks(trx, callId, who);
    expect(await asks()).toBe(true);
    expect(await asks(randomUUID())).toBe(false);
    expect((await office('unlink')).code).toBe(200);
    expect((await put('resolve')).status).toBe(200);
    expect(await asks()).toBe(true);
    await trx('triage_items').where({ call_log_id: callId, reason_code: 'new_number_booking' }).update({ payload: trx.raw("payload - 'unlinked'") });
    expect(await asks()).toBe(false);
    // Whatever the card says, the number stays marked unverified (nothing may save it to the account).
    expect(fs.readFileSync(path.join(__dirname, '../services/call-recording-processor.js'), 'utf8')).toMatch(/callerPhoneUnverified = true;\n\s*\/\/[^\n]*\n\s*if \(!await numberCardAsks\(db, call\.id, customerId\)\) \{\n\s*await db\('triage_items'\)/);
  });

  test('no no-show or late-cancel fee until the card is settled', async () => {
    const fee = () => guard.assertVisitNumberConfirmed(trx, visitId, null).then(() => null, (e) => e.code);
    expect(await fee()).toBeNull();
    // An unlinked payer's card holds invoices, as it does today; it does not start holding this fee.
    await trx('triage_items').insert({ call_log_id: callId, reason_code: 'unresolved_billing_party', status: 'open', category: 'billing_review', severity: 'blocking', payload: JSON.stringify({ scheduled_service_id: visitId }) });
    expect(await fee()).toBeNull();
    await file();
    expect(await fee()).toBe('NEW_NUMBER_BOOKING_HOLD');
    expect((await office('confirm')).code).toBe(200);
    expect(await fee()).toBeNull();
  });

  test('removing the number keeps the visit and its charge hold until someone resolves the card', async () => {
    await file();
    expect((await office('unlink')).code).toBe(200);
    expect(await trx('scheduled_services').where({ id: visitId }).first('status')).toEqual({ status: 'pending' });
    expect(await card()).toMatchObject({ status: 'open', payload: { unlinked: true } });
    expect(await held()).toBe('unresolved_billing_party_hold');
    expect(await mayBook()).toBe(false);
    expect((await put('resolve')).status).toBe(200);
    expect(await held()).toBeNull();
  });
});
