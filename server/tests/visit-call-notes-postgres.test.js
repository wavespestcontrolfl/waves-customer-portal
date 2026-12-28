'use strict';

/**
 * The "Before you go" box on real PostgreSQL, through its route. Every "never" of the owner's brief has a test here.
 * Synthetic people, numbers and addresses only.
 */
const SKIP = !process.env.DATABASE_URL;
process.env.GATE_ONSITE_CONTACT_AUTO_TEXTS = 'true'; // as in production: only staff's own tick may turn texts on
jest.setTimeout(60000);

const http = require('node:http');
const crypto = require('node:crypto');
const express = require('express');

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockSend = jest.fn(async () => ({ sent: true }));
jest.mock('../services/messaging/send-customer-message', () => ({
  ...jest.requireActual('../services/messaging/send-customer-message'), sendCustomerMessage: (...args) => mockSend(...args),
}));
let mockUser = { technicianId: null, techRole: 'admin' };
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { Object.assign(req, mockUser, { technician: { id: mockUser.technicianId, role: mockUser.techRole } }); next(); },
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));

const db = require('../models/db');
const onsite = require('../services/onsite-contact');
const notes = require('../services/visit-call-notes');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { withoutIds } = require('./helpers/without-ids');

const run = String(Math.floor(10000 + Math.random() * 89999));
const phone = (n) => `+1941${run}${String(n).padStart(2, '0')}`;
const CUSTOMER = phone(11);
const PERSON = phone(42);
const TECH_PHONE = phone(22);
const HOME = { address_line1: '100 Test Palm Way', city: 'Bradenton', zip: '34211' };
const HOME_2 = { address_line1: '200 Sample Heron Ct', city: 'Bradenton', zip: '34211' };
const day = (n) => etDateString(addETDays(new Date(), n));
const ago = (n) => addETDays(new Date(), -n);
const describePg = SKIP ? describe.skip : describe;

describePg('visit call notes', () => {
  let server; let baseUrl; let customerId; let techId; let otherTechId; let home; let calls;

  const asOffice = () => { mockUser = { technicianId: techId, techRole: 'admin' }; };
  const asTech = (id = techId) => { mockUser = { technicianId: id, techRole: 'technician' }; };
  async function api(visitId, tap) {
    const res = await fetch(`${baseUrl}/api/admin/schedule/${visitId}/visit-notes`, tap
      ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(tap) } : {});
    return { status: res.status, body: await res.json() };
  }
  const property = (address) => db('customer_properties').insert({ customer_id: customerId, active: true, is_primary: false, state: 'FL', ...address }).returning('id').then(([r]) => r.id);
  const visit = (fields = {}) => db('scheduled_services').insert({
    customer_id: customerId, technician_id: techId, property_id: home, scheduled_date: day(1), window_start: '09:00', window_end: '10:00',
    service_type: 'Pest Control', status: 'confirmed', ...fields,
  }).returning('id').then(([r]) => r.id);
  async function call(extraction = {}, fields = {}) {
    const { property: prop = {}, ...rest } = extraction;
    const [row] = await db('call_log').insert({
      customer_id: customerId, direction: 'inbound', from_phone: CUSTOMER, to_phone: phone(99), twilio_call_sid: `CA${crypto.randomBytes(16).toString('hex')}`,
      v2_extraction_status: 'valid', created_at: ago(1),
      ai_extraction_enriched: JSON.stringify({
        meta: { is_spam: false }, caller: { first_name: 'Dana', relationship_to_property: 'landlord' },
        property: { service_address: { street_line_1: HOME.address_line1, city: HOME.city, postal_code: HOME.zip, raw_text: '100 Test Palm Way' }, access_notes: 'Key is under the blue pot.', ...prop }, ...rest,
      }), ...fields,
    }).returning('id');
    calls.push(row.id);
    return row.id;
  }
  const person = (fields = {}) => ({ secondary_contacts: [{ first_name: 'Terry', last_name: 'Sample', phone_e164: PERSON, role: 'tenant', ...fields }] });
  const savedContact = (visitId) => db('visit_onsite_contacts').where({ scheduled_service_id: visitId }).first();

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/admin/schedule/:visitId/visit-notes', require('../routes/admin-visit-notes'));
    app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
    server = http.createServer(app);
    await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });
  beforeEach(async () => {
    jest.clearAllMocks();
    calls = [];
    const tech = (n, tel) => ({ name: `Test Tech ${n}`, email: `tech-${n}-${crypto.randomUUID()}@test.invalid`, phone: tel, role: 'technician', active: true, employment_status: 'active' });
    [{ id: techId }, { id: otherTechId }] = await db('technicians').insert([tech(1, TECH_PHONE), tech(2, null)]).returning('id');
    [{ id: customerId }] = await db('customers').insert({ first_name: 'Dana', last_name: 'Example', phone: CUSTOMER, email: `c-${crypto.randomUUID()}@test.invalid`, state: 'FL', active: true, ...HOME }).returning('id');
    const existing = await db('customer_properties').where({ customer_id: customerId, active: true }).first('id');
    home = existing ? existing.id : await property({ ...HOME, is_primary: true });
    asOffice();
  });
  afterEach(async () => {
    await db('scheduled_services').where({ customer_id: customerId }).del();
    await db('call_log').whereIn('id', calls).del();
    await db('customer_properties').where({ customer_id: customerId }).del();
    await db('customers').where({ id: customerId }).del();
    await db('technicians').whereIn('id', [techId, otherTechId]).del();
  });
  afterAll(async () => {
    if (server) await new Promise((resolve) => { server.close(resolve); });
    await db.destroy();
  });

  describe('what shows on the stop', () => {
    test('a call that booked the visit shows its lines, with who said it and when', async () => {
      const callId = await call({ property: { pets_on_property: { present: true, species_notes: 'Friendly dog in the yard.' }, household_children_or_elderly: 'Two small kids' } });
      const id = await visit({ source_call_log_id: callId });
      asTech();
      const { body } = await api(id);
      expect(body.lines.map((l) => l.key)).toEqual(['access', 'pets', 'people']);
      expect(body.lines[0]).toMatchObject({ text: 'Key is under the blue pot.', saidBy: 'Dana (landlord)', saidOn: etDateString(ago(1)) });
    });

    test('a technician never gets a price, a phone number, a code or a suggestion', async () => {
      const callId = await call({ property: { access_notes: `Go in by the side gate. Gate code is 4471. Call ${PERSON} first. She was quoted $129 a visit.` }, ...person() });
      const id = await visit({ source_call_log_id: callId });
      asTech();
      const { body } = await api(id);
      // Without the random ids: one in about 185 holds a 129 or a 4471.
      const raw = JSON.stringify(body).replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, 'id');
      expect(body.lines[0]).toMatchObject({ text: 'Go in by the side gate.', withheld: true });
      expect(raw).not.toMatch(/4471|129|\$/);
      expect(raw).not.toContain(PERSON.slice(-7));
      expect(body.onSiteContact).toEqual({ name: 'Terry Sample', role: 'tenant', roleLabel: 'Tenant' });
      expect(body.offers).toEqual([]);
      asOffice();
      const office = await api(id);
      // The offer's key is a hash and its phone number is random here: either can hold a 4471 by chance.
      const officeText = withoutIds(office.body).replace(/contact:[0-9a-f]{16}/g, 'contact:key').replaceAll(office.body.offers[0].person.phone, 'phone');
      expect(officeText).not.toContain('4471');
      expect(office.body.offers[0].person.phone).toContain(PERSON.slice(-4));
    });

    test('nothing reaches a technician who does not own the visit, or after it has ended', async () => {
      const callId = await call();
      const id = await visit({ source_call_log_id: callId });
      asTech(otherTechId);
      expect((await api(id)).status).toBe(404);
      await db('scheduled_services').where({ id }).update({ status: 'completed' });
      asTech();
      const ended = await api(id);
      expect(ended.body.lines || []).toEqual([]);
      asOffice();
      expect((await api(id)).body.lines).toHaveLength(1);
    });

    test('a note about another house never shows, to anyone', async () => {
      await property(HOME_2);
      const other = await visit({ scheduled_date: day(2), created_at: ago(5) });
      await call({ property: { service_address: { street_line_1: HOME_2.address_line1, city: HOME_2.city, postal_code: HOME_2.zip, raw_text: HOME_2.address_line1 } }, ...person() });
      await call({ property: { service_address: { street_line_1: '900 Nowhere Test Rd', city: 'Venice', postal_code: '34285', raw_text: '900 Nowhere Test Rd' } }, ...person() });
      const { body } = await api(other);
      expect(body).toMatchObject({ lines: [], offers: [] });
    });

    test('an unclear house is only offered to the office, with the address the caller gave', async () => {
      await property(HOME_2);
      const id = await visit({ created_at: ago(5) });
      await call({ property: { service_address: { street_line_1: HOME.address_line1, street_line_2: 'Unit B', city: HOME.city, postal_code: HOME.zip, raw_text: '100 Test Palm Way Unit B' } } });
      const { body } = await api(id);
      expect(body.lines).toEqual([]);
      expect(body.offers[0]).toMatchObject({ key: 'access', address: '100 Test Palm Way Unit B' });
    });

    test('two visits fit: nothing is guessed, and one tap puts it on that visit only', async () => {
      const callId = await call({}, { created_at: ago(1) });
      const [a, b] = [await visit({ created_at: ago(5) }), await visit({ created_at: ago(5), scheduled_date: day(8) })];
      expect((await api(a)).body.lines).toEqual([]);
      expect((await api(b)).body.offers).toHaveLength(1);
      const tapped = await api(a, { callId, key: 'access', action: 'put_on' });
      expect(tapped.body.lines).toHaveLength(1);
      expect((await api(b)).body).toMatchObject({ lines: [], offers: [] });
    });

    test('a visit more than two weeks after the call is only offered, unless the call booked it', async () => {
      const onBooks = await visit({ created_at: ago(5), scheduled_date: day(30) });
      await call();
      expect((await api(onBooks)).body).toMatchObject({ lines: [], offers: [{ key: 'access' }] });
      const callId = await call();
      const booked = await visit({ source_call_log_id: callId, scheduled_date: day(40) });
      expect((await api(booked)).body.lines).toMatchObject([{ callId }]);
    });

    test('a visit soon at another house does not make an old note fresh at this one', async () => {
      const callAt = { property: { service_address: { street_line_1: HOME_2.address_line1, city: HOME_2.city, postal_code: HOME_2.zip, raw_text: HOME_2.address_line1 }, access_notes: 'Key is under the pot' } };
      const other = await property(HOME_2);
      await visit({ created_at: ago(5), scheduled_date: day(2) });
      const later = await visit({ created_at: ago(5), scheduled_date: day(40), property_id: other });
      await call(callAt);
      expect((await api(later)).body).toMatchObject({ lines: [], offers: [{ key: 'access' }] });
    });

    test('notes marked wrong never push a live one off the list', async () => {
      const five = { property: { access_notes: 'Key is under the pot', household_children_or_elderly: 'Baby naps at noon', no_spray_areas: 'Herb bed by the lanai',
        chemical_sensitivity_note: 'Asthma', pets_on_property: { present: true, species_notes: 'Brown dog' } } };
      const older = await call(five, { created_at: ago(2) });
      const wrong = [await call(five), await call(five, { created_at: ago(1.5) })];
      const id = await visit({ created_at: ago(5) });
      const keys = ['access', 'pets', 'people', 'no_spray', 'sensitivity'];
      for (const callId of wrong) for (const key of keys) await api(id, { callId, key, action: 'wrong' });
      const office = (await api(id)).body.lines;
      expect(office).toHaveLength(11);
      expect(office.slice(0, 5).map((l) => [l.callId, l.key])).toEqual(keys.map((key) => [older, key]));
      asTech();
      expect((await api(id)).body.lines.map((l) => l.key)).toEqual(keys);
    });

    test('a call from another number is never shown on its own, only offered', async () => {
      const id = await visit({ created_at: ago(5) });
      await call({}, { from_phone: phone(77) });
      const { body } = await api(id);
      expect(body.lines).toEqual([]);
      expect(body.offers).toHaveLength(1);
    });

    test('a finished visit keeps its lines: the next visit of the series never inherits them', async () => {
      const callId = await call({}, { created_at: ago(3) });
      const first = await visit({ source_call_log_id: callId, scheduled_date: day(-1), status: 'completed' });
      const next = await visit({ scheduled_date: day(30), created_at: ago(5), recurring_parent_id: first });
      const { body } = await api(next);
      expect(body).toMatchObject({ lines: [], offers: [] });
    });
  });

  describe('held for a later booking', () => {
    test('a call with no visit is offered when that house is booked, and books nothing itself', async () => {
      await call(person());
      expect(await db('scheduled_services').where({ customer_id: customerId })).toHaveLength(0);
      const id = await visit();
      const { body } = await api(id);
      expect(body.lines).toEqual([]);
      expect(body.offers.map((o) => o.label)).toEqual(['Call to get in', 'Getting in']);
    });

    test('it is dropped after 60 days', async () => {
      await call(person(), { created_at: ago(61) });
      expect((await api(await visit())).body.offers).toEqual([]);
    });
  });

  describe('the person to call', () => {
    test('reading the stop saves nobody, and a technician cannot answer an offer', async () => {
      const callId = await call(person({ on_site: true }));
      const id = await visit({ source_call_log_id: callId });
      await api(id);
      asTech();
      await api(id);
      expect(await savedContact(id)).toBeUndefined();
      const { key } = (asOffice(), (await api(id)).body.offers[0]);
      asTech();
      expect((await api(id, { callId, key, action: 'put_on' })).status).toBe(403);
      expect(await savedContact(id)).toBeUndefined();
    });

    describe('shown by name when the call clearly belongs to this visit', () => {
      const LINE = require('../config/twilio-numbers').fieldTech[0].number;
      const before = process.env.GATE_TECH_LINES;
      const holdLine = async () => {
        process.env.GATE_TECH_LINES = 'true';
        await db('technicians').where({ twilio_number: LINE }).update({ twilio_number: null });
        await db('technicians').where({ id: techId }).update({ twilio_number: LINE, field_dispatchable: true });
      };
      afterEach(() => { if (before === undefined) delete process.env.GATE_TECH_LINES; else process.env.GATE_TECH_LINES = before; });
      const seen = async (id, as = asTech) => { as(); return (await api(id)).body.onSiteContact; };

      test('no number given: the technician and the office both see the name and role', async () => {
        const id = await visit({ source_call_log_id: await call(person({ phone_e164: null })) });
        expect(await seen(id)).toEqual({ name: 'Terry Sample', role: 'tenant', roleLabel: 'Tenant' });
        asOffice();
        expect((await api(id)).body.offers).toMatchObject([{ techSees: true, person: { name: 'Terry Sample', roleLabel: 'Tenant', phone: null } }]);
        expect(await savedContact(id)).toBeUndefined();
      });

      test('the number goes only to the technician of this stop, and only one who holds a Waves line', async () => {
        const id = await visit({ source_call_log_id: await call(person()) });
        expect(await seen(id)).toEqual({ name: 'Terry Sample', role: 'tenant', roleLabel: 'Tenant' });
        await holdLine();
        expect(await seen(id)).toMatchObject({ name: 'Terry Sample', phone: PERSON, smsOptedOut: false });
        asTech(otherTechId);
        expect((await api(id)).status).toBe(404);
        await db('scheduled_services').where({ id }).update({ status: 'completed' });
        expect(await seen(id) ?? null).toBeNull();
      });

      test('a contact the office saved carries its number to that technician too', async () => {
        await holdLine();
        const id = await visit();
        const parsed = onsite.parseOrThrowOnSiteContact({ name: 'Staff Pick', phone: phone(55), role: 'other' });
        await db.transaction((trx) => onsite.saveOnSiteContactInTx(trx, { scheduledServiceId: id, parsed, updatedBy: techId }));
        expect(await seen(id)).toMatchObject({ name: 'Staff Pick', phone: phone(55) });
      });

      test('a tenant who called on their own phone is the person, with that phone', async () => {
        await holdLine();
        const tenant = { first_name: 'Terry', last_name: 'Sample', relationship_to_property: 'tenant' };
        const id = await visit({ source_call_log_id: await call({ caller: tenant }, { from_phone: PERSON }) });
        expect(await seen(id)).toMatchObject({ name: 'Terry Sample', roleLabel: 'Tenant', phone: PERSON });
        // Not their own phone, and no other was given: nobody to show.
        const borrowed = await visit({ source_call_log_id: await call({ caller: { ...tenant, caller_id_disclaimed: true } }, { from_phone: PERSON }) });
        expect(await seen(borrowed)).toBeNull();
        // The customer is the tenant: they are already on the stop.
        const own = await visit({ source_call_log_id: await call({ caller: { ...tenant, first_name: 'Dana' } }) });
        expect(await seen(own)).toBeNull();
      });

      test.each([
        ['a buyer', { role: 'home_buyer', on_site: true }], ['someone only mentioned', { role: 'landlord', on_site: false }],
        ['the person who pays', { is_billing_party: true }], ['the customer by name', { first_name: 'Dana', last_name: 'Example', phone_e164: null }],
        ['a gift', { notes: 'A surprise for them' }],
      ])('never %s', async (_name, fields) => {
        const id = await visit({ source_call_log_id: await call(person(fields)) });
        expect(await seen(id)).toBeNull();
      });

      test('two visits fit: nobody shows until the office picks the visit, even with no number', async () => {
        const [a, b] = [await visit({ created_at: ago(5) }), await visit({ created_at: ago(5), scheduled_date: day(8) })];
        const callId = await call(person({ phone_e164: null }));
        expect(await seen(a)).toBeNull();
        asOffice();
        const offer = (await api(a)).body.offers.find((o) => o.person);
        expect(offer).toMatchObject({ label: 'At the house', person: { name: 'Terry Sample', phone: null } });
        await api(a, { callId, key: offer.key, action: 'put_on' });
        expect(await seen(a)).toMatchObject({ name: 'Terry Sample' });
        expect(await seen(b)).toBeNull();
        // The office can take that back.
        asOffice();
        await api(a, { callId, key: offer.key, action: 'dismiss' });
        expect(await seen(a)).toBeNull();
      });

      test.each([['with a number', {}, 1], ['with only a name', { phone_e164: null }, 1], ['from a call months ago', {}, 100]])('Not needed takes them off the stop, %s', async (_name, fields, days) => {
        const callId = await call(person(fields), { created_at: ago(days) });
        const id = await visit({ source_call_log_id: callId });
        const [offer] = (asOffice(), (await api(id)).body.offers);
        expect(offer.techSees).toBe(true);
        await api(id, { callId, key: offer.key, action: 'dismiss' });
        expect(await seen(id)).toBeNull();
      });

      test("a technician's call saves them first, texts nobody, and never reaches another technician's stop", async () => {
        const { visitTarget } = require('../services/tech-line-texts');
        const id = await visit({ source_call_log_id: await call(person()) });
        expect(await visitTarget({ technicianId: otherTechId, techRole: 'technician' }, id, 'onsite')).toMatchObject({ status: 403 });
        expect(await savedContact(id)).toBeUndefined();
        expect(await visitTarget({ technicianId: techId, techRole: 'technician' }, id, 'onsite')).toMatchObject({ to: PERSON, name: 'Terry Sample' });
        expect(await savedContact(id)).toMatchObject({ phone_e164: PERSON, role: 'tenant' });
        expect(mockSend).not.toHaveBeenCalled();
        expect(await db('visit_text_recipients').where({ scheduled_service_id: id })).toEqual([]);
        // Taken off by the office afterwards: the call does not bring them back.
        await db('visit_onsite_contacts').where({ scheduled_service_id: id }).del();
        expect(await seen(id)).toBeNull();
        expect(await visitTarget({ technicianId: techId, techRole: 'technician' }, id, 'onsite')).toMatchObject({ code: 'ONSITE_CONTACT_NOT_FOUND' });
      });

      test('a same-job replacement carries the person', async () => {
        const from = await visit({ source_call_log_id: await call(person({ phone_e164: null })) });
        const to = await visit({ scheduled_date: day(4) });
        await db.transaction((trx) => notes.copyForReplacement(trx, { fromVisitId: from, toVisitId: to }));
        expect(await seen(to)).toMatchObject({ name: 'Terry Sample' });
      });
    });

    test('what they saw, how to reach them and days to avoid: the newest call only, and never offered one by one', async () => {
      const said = (where, more = {}) => ({ caller: { first_name: 'Dana', relationship_to_property: 'owner', preferred_contact_method: 'sms' },
        service_request: { pests_observed: [{ pest_type: 'roaches_german', location_on_property: where, first_observed: 'two weeks ago', prior_treatment_attempts: 'store spray, paid $129', ...more }] },
        scheduling: { blackout_dates: [day(-3), day(6)] } });
      const id = await visit({ created_at: ago(9) });
      await call(said('garage'), { created_at: ago(3) });
      await call(said('kitchen cabinets'));
      asTech();
      const { lines } = (await api(id)).body;
      const of = (key) => lines.filter((l) => l.key === key).map((l) => l.text);
      expect(of('pest')).toEqual(['German roaches: kitchen cabinets. First seen: two weeks ago.']);
      expect(of('contact_by')).toEqual(['Prefers a text']);
      expect(of('away')).toHaveLength(1);
      expect(of('away')[0]).not.toContain(',');
      await visit({ created_at: ago(9), scheduled_date: day(8) });
      asOffice();
      expect((await api(id)).body.offers.map((o) => o.key)).toEqual(['access', 'access']);
    });

    test('a promise shows only while it is open, only on the visit its call is about, and never an office follow-up', async () => {
      const callId = await call();
      const id = await visit({ source_call_log_id: callId });
      const promise = (party, kind, description, fields = {}) => db('call_commitments').insert({ call_log_id: callId, commitment_key: `${party}:${kind}:${description}`.slice(0, 160), party, kind, description, source: 'human', ...fields });
      await promise('waves', 'technician_follow_up', 'Treat the attic too. Said it would be $129.');
      await promise('waves', 'other', 'Bring a ladder', { status: 'fulfilled' });
      await promise('waves', 'send_appointment_confirmation', 'Agent will text a confirmation');
      await promise('customer', 'other', 'Leave the garage open');
      asTech();
      const said = async (visitId) => (await api(visitId)).body.lines.filter((l) => l.key.endsWith('_said')).map((l) => [l.key, l.text]);
      expect(await said(id)).toEqual([['we_said', 'Treat the attic too.'], ['they_said', 'Leave the garage open.']]);
      expect(await said(await visit({ created_at: ago(5), scheduled_date: day(3) }))).toEqual([]);
    });

    test('directions to the door and parking stay, and a code hides only its own fact', async () => {
      const { noteLines } = notes._test;
      const access = (text) => noteLines({ property: { access_notes: text } }).map((l) => l.text);
      expect(access('Unit B: In back, take left walkway | Access: Tenant John')).toEqual(['Unit B: In back, take left walkway. Access: Tenant John']);
      expect(access('Parking: Use driveway')).toEqual(['Parking: Use driveway']);
      const id = await visit({ source_call_log_id: await call({ property: { access_notes: 'Gate: Code 4471 | Parking: Use driveway' } }) });
      asTech();
      expect((await api(id)).body.lines[0]).toMatchObject({ text: 'Parking: Use driveway', withheld: true });
    });

    test('one tap saves the contact, sends no text and leaves no automatic texts on', async () => {
      const callId = await call(person({ wants_appointment_texts: true, wants_notifications: true }));
      const id = await visit({ source_call_log_id: callId });
      const { key } = (await api(id)).body.offers[0];
      const { body } = await api(id, { callId, key, action: 'put_on' });
      expect(await savedContact(id)).toMatchObject({ name: 'Terry Sample', phone_e164: PERSON, role: 'tenant' });
      expect(body.contact).toMatchObject({ name: 'Terry Sample', confirmed: false, saidBy: 'Dana (landlord)' });
      expect(body.onSiteContact.phone).toBe(PERSON);
      expect(mockSend).not.toHaveBeenCalled();
      for (const table of ['customer_reminder_contacts', 'recipient_optin', 'service_contact_notification_prefs']) {
        expect(await db(table).where({ customer_id: customerId })).toEqual([]);
      }
      // The row every automatic visit text (confirmation, reminders, on my way) needs to reach an on-site contact.
      expect(await db('visit_text_recipients').where({ scheduled_service_id: id })).toEqual([]);
      asTech();
      const tech = await api(id);
      expect(tech.body.contact).toMatchObject({ confirmed: false });
      expect(JSON.stringify(tech.body)).not.toContain(PERSON.slice(-7));
      asOffice();
      expect((await api(id, { callId, key, action: 'confirm' })).body.contact.confirmed).toBe(true);
    });

    test('a contact staff entered is never replaced', async () => {
      const callId = await call(person());
      const id = await visit({ source_call_log_id: callId });
      const { key } = (await api(id)).body.offers[0];
      const parsed = onsite.parseOrThrowOnSiteContact({ name: 'Staff Pick', phone: phone(55), role: 'other' });
      await db.transaction((trx) => onsite.saveOnSiteContactInTx(trx, { scheduledServiceId: id, parsed, updatedBy: techId }));
      expect((await api(id)).body.offers).toEqual([]);
      const tap = await api(id, { callId, key, action: 'put_on' });
      expect(tap).toMatchObject({ status: 409, body: { code: 'contact_exists' } });
      const again = onsite.parseOrThrowOnSiteContact({ name: 'Terry Sample', phone: PERSON, role: 'tenant' });
      const write = await db.transaction((trx) => onsite.saveOnSiteContactInTx(trx, { scheduledServiceId: id, parsed: again, updatedBy: techId, mode: 'edit', onlyIfEmpty: true }));
      expect(write.changed).toBe(false);
      expect(await savedContact(id)).toMatchObject({ name: 'Staff Pick' });
    });

    test.each([
      ['a home buyer', { role: 'home_buyer' }], ['an agent', { role: 'real_estate_agent' }], ['a lender', { role: 'lender' }],
      ['an unclear role', { role: 'unknown' }], ['the person who pays', { is_billing_party: true }],
      ["the caller's own number", { phone_e164: CUSTOMER }], ["a staff member's number", { phone_e164: TECH_PHONE }],
      ['a gift', { notes: 'This is a surprise gift for them' }],
    ])('is never offered for %s', async (_name, fields) => {
      const callId = await call(person(fields));
      const { body } = await api(await visit({ source_call_log_id: callId }));
      expect(body.offers).toEqual([]);
    });

    test('is never offered for a staff number that is only in the settings', async () => {
      const before = process.env.OWNER_PHONE;
      process.env.OWNER_PHONE = PERSON;
      try {
        const callId = await call(person());
        expect((await api(await visit({ source_call_log_id: callId }))).body.offers).toEqual([]);
      } finally { if (before === undefined) delete process.env.OWNER_PHONE; else process.env.OWNER_PHONE = before; }
    });

    test('important only: small talk never reaches the box, for a technician or the office', async () => {
      const { noteLines } = require('../services/visit-call-notes')._test;
      const lines = (access, species) => noteLines({ property: { access_notes: access, pets_on_property: { present: true, species_notes: species } } }).map((l) => l.text);
      expect(lines('Caller will be home all day. The house is mostly empty. Occupant answered the door.', 'Pets; species not stated')).toEqual([]);
      expect(lines(null, null)).toEqual([]);
      expect(lines('Home until four. Her son can let the technician in. She likes the lanai.', 'dog')).toEqual(['Her son can let the technician in.', 'dog']);
      for (const kept of ['Call the owner before arrival.', 'Asked us not to enter before she arrives.', 'Listing agent will provide access.', 'Tell the gate attendant he is on the list.',
        'She won\u2019t be home until noon.', 'She will meet the technician outside.', 'He may leave the door unlocked.', 'It is at the end of the cul-de-sac.']) expect(lines(kept, null)).toHaveLength(1);
    });

    test('two people named: the office picks one, and the other is no longer offered', async () => {
      const two = [...person().secondary_contacts, { first_name: 'Robin', phone_e164: phone(43), role: 'family_member' }];
      const callId = await call({ secondary_contacts: two });
      const id = await visit({ source_call_log_id: callId });
      const { offers } = (await api(id)).body;
      expect(offers.map((o) => o.person.name)).toEqual(['Terry Sample', 'Robin']);
      const { body } = await api(id, { callId, key: offers[1].key, action: 'put_on' });
      expect(body.offers).toEqual([]);
      expect(await savedContact(id)).toMatchObject({ name: 'Robin', role: 'relative' });
    });

    test('the last contact at the same house is offered with its date, never at another house', async () => {
      const old = await visit({ scheduled_date: day(-30), status: 'completed' });
      await db('visit_onsite_contacts').insert({ scheduled_service_id: old, name: 'Terry Sample', phone_e164: PERSON, phone_key: onsite.phoneKeyOf(PERSON), role: 'tenant' });
      const elsewhere = await visit({ property_id: await property(HOME_2) });
      expect((await api(elsewhere)).body.offers).toEqual([]);
      const id = await visit();
      expect((await api(id)).body.offers[0]).toMatchObject({ key: 'last_contact', usedOn: day(-30) });
      expect(await savedContact(id)).toBeUndefined();
      await api(id, { key: 'last_contact', action: 'put_on' });
      expect(await savedContact(id)).toMatchObject({ name: 'Terry Sample', role: 'tenant' });
    });
  });

  describe('taps and moves', () => {
    test('done and wrong are kept; a wrong line leaves the technician and stays for the office', async () => {
      const callId = await call({ property: { household_children_or_elderly: 'Baby naps at noon' } });
      const id = await visit({ source_call_log_id: callId });
      asTech();
      const done = await api(id, { callId, key: 'people', action: 'done' });
      expect(done.body.lines.find((l) => l.key === 'people').state).toBe('done');
      const wrong = await api(id, { callId, key: 'access', action: 'wrong' });
      expect(wrong.body.lines.map((l) => l.key)).toEqual(['people']);
      asOffice();
      expect((await api(id)).body.lines.find((l) => l.key === 'access').state).toBe('wrong');
      expect(await api(id, { callId, key: 'nope', action: 'done' })).toMatchObject({ status: 404 });
    });

    test('a same-job replacement carries the lines and the contact, and is not a new save', async () => {
      const callId = await call(person());
      const from = await visit({ source_call_log_id: callId });
      const { key } = (await api(from)).body.offers[0];
      await api(from, { callId, key, action: 'put_on' });
      await api(from, { callId, key: 'access', action: 'done' });
      const to = await visit({ scheduled_date: day(4) });
      await db.transaction((trx) => notes.copyForReplacement(trx, { fromVisitId: from, toVisitId: to }));
      const { body } = await api(to);
      expect(body.lines).toMatchObject([{ key: 'access', state: 'done' }]);
      expect(body.contact).toMatchObject({ key });
      expect(await savedContact(to)).toMatchObject({ name: 'Terry Sample' });
      expect(mockSend).not.toHaveBeenCalled();
      expect(await db('customer_reminder_contacts').where({ customer_id: customerId })).toEqual([]);
      expect(await db('visit_text_recipients').whereIn('scheduled_service_id', [from, to])).toEqual([]);
    });

    test("the contact leaves the technician's view once the visit has ended", async () => {
      const id = await visit();
      await db('visit_onsite_contacts').insert({ scheduled_service_id: id, name: 'Terry Sample', phone_e164: PERSON, phone_key: onsite.phoneKeyOf(PERSON), role: 'tenant' });
      const read = (role, status) => onsite.loadSingleOnSiteContactForRequest(db, { id, customer_id: customerId, status }, { techRole: role, technicianId: techId });
      expect(await read('technician', 'on_site')).toMatchObject({ name: 'Terry Sample' });
      expect(await read('technician', 'completed')).toBeNull();
      expect(await read('admin', 'completed')).toMatchObject({ name: 'Terry Sample' });
    });
  });
});
