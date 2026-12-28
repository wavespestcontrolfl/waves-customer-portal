/**
 * The address box's buttons and the "a real mismatch stays" rule on real PostgreSQL, through the real routes:
 * nothing but a person closes a mismatch, a kept address stays kept, and a change carries the upcoming visits
 * without touching finished ones. Synthetic addresses only; no geocoder, socket or message leaves the test.
 */
const { randomUUID } = require('crypto');
const express = require('express');

// CI's DB-gated step selects suites by this exact line (.github/workflows/tests.yml).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

const mockStaff = '00000000-0000-4000-8000-0000000000aa';
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../utils/cron-lock', () => ({ runExclusive: (_name, fn) => fn() }));
jest.mock('../middleware/admin-auth', () => {
  const pass = (req, _res, next) => { Object.assign(req, { techRole: 'admin', technicianId: mockStaff }); next(); };
  return { ...jest.requireActual('../middleware/admin-auth'), adminAuthenticate: pass, requireAdmin: pass, requireTechOrAdmin: pass };
});
jest.mock('../services/geocoder', () => ({
  ...jest.requireActual('../services/geocoder'),
  ensureCustomerGeocoded: jest.fn(async () => null), regeocodeCustomerAddressGuarded: jest.fn(async () => null),
}));
jest.mock('../services/dispatch-assignment', () => ({
  ...jest.requireActual('../services/dispatch-assignment'),
  emitDispatchJobUpdate: jest.fn(async () => {}), flushDispatchQualityDates: jest.fn(async () => {}),
}));

// The first save loads the whole customer editor.
jest.setTimeout(30000);

postgres('address box buttons (real routes and queries)', () => {
  const OLD_GATES = { base: process.env.GATE_TRIAGE_AUTO_RESOLVE, ev: process.env.GATE_TRIAGE_AUTO_RESOLVE_EVIDENCE };
  const DAY = 86400000;
  const OLD = new Date(Date.now() - 30 * DAY);
  const HOME = { address_line1: '418 Oak St', city: 'Bradenton', zip: '34205' };
  let db; let server; let base; let customerId; let homeId; let seeded;

  beforeAll(async () => {
    process.env.GATE_TRIAGE_AUTO_RESOLVE = 'true';
    process.env.GATE_TRIAGE_AUTO_RESOLVE_EVIDENCE = 'true';
    db = require('../models/db');
    const app = express().use(express.json()).use('/triage', require('../routes/admin-triage'));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    base = `http://127.0.0.1:${server.address().port}/triage`;
  });
  afterAll(async () => {
    await new Promise((resolve) => { server.close(resolve); });
    for (const [name, value] of [['GATE_TRIAGE_AUTO_RESOLVE', OLD_GATES.base], ['GATE_TRIAGE_AUTO_RESOLVE_EVIDENCE', OLD_GATES.ev]]) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    await db.destroy();
  });
  beforeEach(async () => {
    [customerId, homeId, seeded] = [randomUUID(), randomUUID(), []];
    await db('customers').insert({ id: customerId, first_name: 'Fixture', last_name: 'Pick', phone: '+19415550100', state: 'FL', created_at: new Date(Date.now() - 90 * DAY), pipeline_stage: 'active_customer', ...HOME });
    await db('customer_properties').where({ customer_id: customerId }).del();
    await db('customer_properties').insert({ id: homeId, customer_id: customerId, active: true, is_primary: true, state: 'FL', ...HOME, address_key: `418oakstreet34205` });
  });
  afterEach(async () => {
    await db('scheduled_services').where({ customer_id: customerId }).update({ recurring_parent_id: null });
    await db('scheduled_services').where({ customer_id: customerId }).del();
    await db('call_log').whereIn('id', seeded).del();
    await db('customer_properties').where({ customer_id: customerId }).del();
    await db('customers').where({ id: customerId }).del();
  });

  // One call with its open cards: { reason: payload }.
  async function call(cards, over = {}) {
    const id = randomUUID();
    seeded.push(id);
    await db('call_log').insert({
      id, customer_id: customerId, twilio_call_sid: `CA${id.replace(/-/g, '')}`, direction: 'inbound', status: 'completed', review_status: 'open',
      from_phone: '+19415550100', to_phone: '+19415550199', created_at: OLD, ai_address_validation: JSON.stringify({ status: 'missing_component' }), ...over,
    });
    const rows = Object.entries(cards).map(([reason_code, payload]) => ({
      id: randomUUID(), call_log_id: id, category: 'address', severity: 'blocking', reason_code, status: 'open', payload: JSON.stringify(payload), created_at: OLD, updated_at: OLD,
    }));
    await db('triage_items').insert(rows);
    return { id, cards: Object.fromEntries(rows.map((r) => [r.reason_code, r.id])) };
  }
  const heard = (street, over = {}) => ({ heard_address: { street_line_1: street, ...over } });
  const statuses = async (callId) => Object.fromEntries((await db('triage_items').where({ call_log_id: callId }).select('reason_code', 'status')).map((r) => [r.reason_code, r.status]));
  const visit = async (over = {}) => {
    const id = randomUUID();
    await db('scheduled_services').insert({
      id, customer_id: customerId, property_id: homeId, scheduled_date: new Date(Date.now() + 5 * DAY).toISOString().slice(0, 10), service_type: 'Pest Control', status: 'confirmed',
      service_address_line1: '418 Oak St', service_address_line2: '', service_address_city: 'Bradenton', service_address_state: 'FL', service_address_zip: '34205', ...over,
    });
    return id;
  };
  const streetOf = async (id) => (await db('scheduled_services').where({ id }).first('service_address_line1')).service_address_line1;
  const ask = async (query = {}) => (await (await fetch(`${base}?${new URLSearchParams({ address_confirmation: 'true', status: 'active', customer_id: customerId, ...query })}`)).json()).address_notice;
  const post = async (path, body) => { const r = await fetch(`${base}/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, ...(await r.json()) }; };
  const pick = (notice, choice, over = {}) => post(`${notice.cardId}/address-pick`, { choice, seen: notice.message, ...over });
  const sweep = () => require('../services/triage-auto-resolve').runTriageAutoResolve();

  describe('nothing but a person closes a mismatch', () => {
    test('age, a booking and a finished visit leave it open; a card that agrees still closes', async () => {
      const mismatch = await call({ address_unverified: heard('412 Oak St'), missing_service_address: heard(null) });
      const agrees = await call({ address_unverified: heard('418 Oak St') });
      await visit({ created_at: new Date() });
      await visit({ status: 'completed', scheduled_date: new Date(Date.now() - DAY).toISOString().slice(0, 10), created_at: new Date() });
      await sweep();
      expect(await statuses(mismatch.id)).toEqual({ address_unverified: 'open', missing_service_address: 'open' });
      expect((await statuses(agrees.id)).address_unverified).not.toBe('open');
    });

    test('with the evidence gate off, age still cannot close it', async () => {
      const { gates } = require('../config/feature-gates');
      gates.triageAutoResolveEvidence = false;
      const mismatch = await call({ address_unverified: heard('412 Oak St') });
      await sweep();
      gates.triageAutoResolveEvidence = true;
      expect(await statuses(mismatch.id)).toEqual({ address_unverified: 'open' });
    });

    test('a verdict on another card leaves it; a verdict on it closes it', async () => {
      const { id, cards } = await call({ address_unverified: heard('412 Oak St'), not_confirmed: {} });
      expect(await post(`${cards.not_confirmed}/verdict`, { verdict: 'accept' })).toMatchObject({ ok: true });
      expect(await statuses(id)).toEqual({ address_unverified: 'open', not_confirmed: 'resolved' });
      expect(await post(`${cards.address_unverified}/verdict`, { verdict: 'accept' })).toMatchObject({ ok: true });
      expect(await statuses(id)).toMatchObject({ address_unverified: 'resolved' });
    });

    test('an address edit that makes them equal hands it back to the ordinary rules', async () => {
      const { id } = await call({ address_unverified: heard('412 Oak St') });
      await db('customer_properties').where({ id: homeId }).update({ address_line1: '412 Oak St' });
      await db('customers').where({ id: customerId }).update({ address_line1: '412 Oak St' });
      await sweep();
      expect((await statuses(id)).address_unverified).not.toBe('open');
    });
  });

  describe('Keep stays kept', () => {
    test('one tap closes the conflict, records who chose what, and the same mishearing never asks again', async () => {
      const { id, cards } = await call({ address_unverified: heard('412 Oak St'), missing_service_address: heard('412 Oak Street'), not_confirmed: {} });
      const notice = await ask();
      expect(notice).toMatchObject({ kind: 'differs', actions: ['keep', 'change'], choices: { keep: '418 Oak St', change: expect.stringMatching(/^412 Oak St(reet)?$/), ready: false, heard: [expect.anything()] } });
      expect(await pick(notice, 'keep')).toMatchObject({ ok: true, closed: 2 });
      expect(await statuses(id)).toEqual({ address_unverified: 'resolved', missing_service_address: 'resolved', not_confirmed: 'open' });
      const row = await db('triage_items').where({ id: cards.address_unverified }).first();
      expect(row).toMatchObject({ resolution_source: 'human', resolution_rule: 'address_confirmed', assigned_to: mockStaff });
      // It settled the address, not the call: a held visit and the missed-booking alert still stand.
      const { officeClosedCall } = require('../services/call-booking-miss-watchdog');
      expect(officeClosedCall(await db('triage_items').where({ call_log_id: id, status: 'resolved' }))).toBe(false);
      expect(row.payload.address_pick).toMatchObject({ choice: 'keep', by: mockStaff, address: { line1: '418 Oak St' }, heard: [{ line1: expect.stringMatching(/^412 Oak St/) }] });
      expect((await db('call_log').where({ id }).first('review_status')).review_status).toBe('open');

      const again = await call({ address_unverified: heard('412 Oak Street', { city: 'Bradenton' }) });
      expect(await ask()).toBeNull();
      await call({ address_unverified: heard('481 Oak St') });
      expect((await ask()).message).toContain('481 Oak St');
      await sweep();
      expect((await statuses(again.id)).address_unverified).not.toBe('open');
    });

    test('a unit still owed for the kept building stays open; one asked for the other building closes', async () => {
      const owed = await call({ address_unverified: heard('412 Oak St'), missing_unit_number: { unit_ask_building: { street_line_1: '418 Oak' } } });
      expect(await pick(await ask(), 'keep')).toMatchObject({ ok: true, closed: 1 });
      expect(await statuses(owed.id)).toEqual({ address_unverified: 'resolved', missing_unit_number: 'open' });
      await db('triage_items').where({ call_log_id: owed.id }).del();
      const other = await call({ address_unverified: heard('481 Oak St'), missing_unit_number: { unit_ask_building: { street_line_1: '481 Oak St' } } });
      expect(await pick(await ask(), 'keep')).toMatchObject({ ok: true, closed: 2 });
      expect(await statuses(other.id)).toEqual({ address_unverified: 'resolved', missing_unit_number: 'resolved' });
    });

    test('an address edit landing under the tap refuses it: nothing is kept that nobody saw', async () => {
      const { id } = await call({ address_unverified: heard('412 Oak St') });
      const notice = await ask({ property_id: homeId });
      const edit = await db.transaction();
      await edit('customers').where({ id: customerId }).update({ address_line1: '77 New Rd' });
      await edit('customer_properties').where({ id: homeId }).update({ address_line1: '77 New Rd' });
      const tap = pick(notice, 'keep', { property_id: homeId });
      await new Promise((resolve) => { setTimeout(resolve, 400); });
      await edit.commit();
      expect(await tap).toMatchObject({ status: 409, code: 'ADDRESS_ASK_CHANGED' });
      expect(await statuses(id)).toEqual({ address_unverified: 'open' });
    });

    test('No unit: one tap closes the ask, changes no address, and later calls are not asked again', async () => {
      const { settledUnitAsks } = require('../services/address-ask-notice');
      const asks = { address_unverified: heard('418 Oak St'), missing_unit_number: { unit_ask_building: { street_line_1: '418 Oak St' } }, not_confirmed: {} };
      const building = { street_line_1: '418 Oak Street', city: 'Bradenton', postal_code: '34205' };
      const settled = (at = building) => settledUnitAsks(db, ['missing_unit_number', 'not_confirmed'], { customer: { id: customerId }, building: at });
      expect(await settled()).toEqual([]);
      const { id } = await call(asks);
      const notice = await ask();
      expect(notice).toMatchObject({ kind: 'unit', actions: ['unit', 'no_unit'] });
      expect(await pick(notice, 'no_unit')).toMatchObject({ ok: true, closed: 2 });
      expect(await statuses(id)).toEqual({ address_unverified: 'resolved', missing_unit_number: 'resolved', not_confirmed: 'open' });
      expect(await db('customers').where({ id: customerId }).first('address_line1', 'address_line2')).toMatchObject({ address_line1: '418 Oak St' });
      // It settled the address, not the call: the held visit still waits to be booked.
      const { officeClosedCall } = require('../services/call-booking-miss-watchdog');
      expect(officeClosedCall(await db('triage_items').where({ call_log_id: id, status: 'resolved' }))).toBe(false);

      await call(asks);
      expect(await ask()).toBeNull();
      expect(await settled()).toEqual(['missing_unit_number']);
      expect(await settled({ ...building, street_line_1: '9 Pine Ct' })).toEqual([]);
      await call({ address_unverified: heard('418 Oak St', { street_line_2: 'Unit A' }) });
      expect(await ask()).toMatchObject({ kind: 'unit' });
    });

    test('it was kept for that home only', async () => {
      await call({ address_unverified: heard('412 Oak St') });
      await pick(await ask(), 'keep');
      await db('customer_properties').where({ id: homeId }).update({ address_line1: '77 New Rd' });
      await db('customers').where({ id: customerId }).update({ address_line1: '77 New Rd' });
      await call({ address_unverified: heard('412 Oak St') });
      expect(await ask()).toMatchObject({ kind: 'differs' });
    });

    test('never closes a staged visit change or an email card, and refuses an old screen', async () => {
      const { id } = await call({ address_unverified: heard('412 Oak St'), address_readback: { ...heard('412 Oak St'), reschedule_proposal: { x: 1 } }, email_unverified: {} });
      const notice = await ask();
      expect(await post(`${notice.cardId}/address-pick`, { choice: 'keep', seen: 'something older' })).toMatchObject({ status: 409, code: 'ADDRESS_ASK_CHANGED' });
      expect(await pick(notice, 'unit', { address: { line1: '418 Oak St', line2: '4', city: 'Bradenton', zip: '34205' } })).toMatchObject({ status: 409 });
      expect(await pick(notice, 'use_home')).toMatchObject({ status: 400 });
      expect(await statuses(id)).toMatchObject({ address_unverified: 'open' });
      expect(await pick(notice, 'keep')).toMatchObject({ ok: true, closed: 1 });
      expect(await statuses(id)).toEqual({ address_unverified: 'resolved', address_readback: 'open', email_unverified: 'open' });
    });

    test('a house-number card settles through its own rules', async () => {
      const { id } = await call({ on_file_house_number_conflict: { stated_street: '412 Oak St', dispute_customer_id: customerId } });
      expect(await pick(await ask(), 'keep')).toMatchObject({ ok: true, closed: 1 });
      expect(await statuses(id)).toEqual({ on_file_house_number_conflict: 'resolved' });
    });

    test('Confirm is a person\'s word: the same address does not ask again, a different one does', async () => {
      await call({ address_unverified: heard('418 Oak St') });
      const notice = await ask({ property_id: homeId });
      expect(notice).toMatchObject({ kind: 'unconfirmed', actions: ['change'], confirm: { cards: [expect.anything()] } });
      expect(await post('confirm-address', { customer_id: customerId, property_id: homeId, ...notice.confirm })).toMatchObject({ ok: true, address_notice: null });
      await call({ address_unverified: heard('418 Oak St') });
      expect(await ask()).toBeNull();
      await call({ address_unverified: heard('412 Oak St') });
      expect(await ask()).toMatchObject({ kind: 'differs', confirm: null });
    });
  });

  describe('Change', () => {
    const to = { line1: '412 Oak St', line2: '', city: 'Bradenton', zip: '34205' };
    const preview = async (notice) => (await fetch(`${base}/${notice.cardId}/address-change`)).json();

    test('names the upcoming visits, saves, moves them, and leaves finished and other-home visits alone', async () => {
      const rental = randomUUID();
      await db('customer_properties').insert({ id: rental, customer_id: customerId, active: true, is_primary: false, state: 'FL', address_line1: '9 Pine Ct', city: 'Bradenton', zip: '34205', address_key: '9pinecourt34205' });
      const upcoming = await visit();
      const bare = await visit({ property_id: null, service_address_line1: null, service_address_line2: null, service_address_city: null, service_address_state: null, service_address_zip: null });
      const atRental = await visit({ property_id: rental, service_address_line1: '9 Pine Ct' });
      const yesterday = new Date(Date.now() - DAY).toISOString().slice(0, 10);
      const finished = await visit({ status: 'completed', scheduled_date: yesterday, service_address_line1: null, service_address_city: null, service_address_zip: null, service_address_line2: null, service_address_state: null });
      const { id } = await call({ address_unverified: heard('412 Oak St') });
      const notice = await ask({ property_id: homeId });
      const card = await preview(notice);
      expect(card.from).toEqual({ line1: '418 Oak St', line2: '', city: 'Bradenton', zip: '34205' });
      expect(card.visits.map((v) => v.id).sort()).toEqual([upcoming, bare].sort());

      const saved = await pick(notice, 'change', { property_id: homeId, address: to, from: card.from });
      expect(saved).toMatchObject({ ok: true, closed: 1, left: [] });
      expect(saved.moved).toHaveLength(2);
      expect((await db('customers').where({ id: customerId }).first()).address_line1).toBe('412 Oak St');
      expect((await db('customer_properties').where({ id: homeId }).first()).address_line1).toBe('412 Oak St');
      expect(await Promise.all([upcoming, bare, atRental, finished].map(streetOf))).toEqual(['412 Oak St', '412 Oak St', '9 Pine Ct', '418 Oak St']);
      expect(await statuses(id)).toEqual({ address_unverified: 'resolved' });
      expect(await ask()).toBeNull();
    });

    test('a stop already under way is named before and after the save, and keeps the address the technician was sent to', async () => {
      const upcoming = await visit();
      const onSite = await visit({ status: 'on_site' });
      const driving = await visit({ status: 'en_route' });
      await call({ address_unverified: heard('412 Oak St') });
      const notice = await ask({ service_id: onSite });
      const card = await preview(notice);
      expect(card.visits.map((v) => v.id)).toEqual([upcoming]);
      expect(card.under_way.map((v) => v.id).sort()).toEqual([onSite, driving].sort());
      const saved = await pick(notice, 'change', { service_id: onSite, address: to, from: card.from });
      expect(saved.moved.map((v) => v.id)).toEqual([upcoming]);
      expect(saved.left.map((v) => v.id).sort()).toEqual([onSite, driving].sort());
      expect(await Promise.all([upcoming, onSite, driving].map(streetOf))).toEqual(['412 Oak St', '418 Oak St', '418 Oak St']);
    });

    test('a recurring plan follows: its live visits and the address future visits copy', async () => {
      const root = await visit({ is_recurring: true, recurring_ongoing: true, status: 'completed', scheduled_date: new Date(Date.now() - 60 * DAY).toISOString().slice(0, 10) });
      const next = await visit({ recurring_parent_id: root, is_recurring: true });
      await call({ address_unverified: heard('412 Oak St') });
      const notice = await ask();
      expect(await pick(notice, 'change', { address: to, from: (await preview(notice)).from })).toMatchObject({ ok: true, left: [] });
      expect([await streetOf(root), await streetOf(next)]).toEqual(['418 Oak St', '412 Oak St']);
      const { recurring_template_overrides: future } = await db('scheduled_services').where({ id: root }).first();
      expect(future.appointment_address.service_address_line1).toBe('412 Oak St');
    });

    test('a plan with nothing booked yet, and finished visits, with or without a saved home', async () => {
      const past = new Date(Date.now() - 60 * DAY).toISOString().slice(0, 10);
      const bare = { property_id: null, service_address_line1: null, service_address_line2: null, service_address_city: null, service_address_state: null, service_address_zip: null };
      const nextAddress = async (id) => require('../services/booking/visit-financial-stamps').recurringServiceAddress(await db('scheduled_services').where({ id }).first()).service_address_line1;
      const plan = await visit({ is_recurring: true, recurring_ongoing: true, status: 'completed', scheduled_date: past });
      await call({ address_unverified: heard('412 Oak St') });
      let notice = await ask();
      expect(await pick(notice, 'change', { address: to, from: (await preview(notice)).from })).toMatchObject({ ok: true, left: [] });
      expect([await streetOf(plan), await nextAddress(plan)]).toEqual(['418 Oak St', '412 Oak St']);

      await db('scheduled_services').where({ customer_id: customerId }).del();
      await db('customer_properties').where({ customer_id: customerId }).del();
      const [finished, barePlan] = [await visit({ ...bare, status: 'completed', scheduled_date: past }), await visit({ ...bare, is_recurring: true, recurring_ongoing: true, status: 'completed', scheduled_date: past })];
      const soon = await visit({ ...bare, lat: 27.5, lng: -82.5 });
      await call({ address_unverified: heard('481 Oak St') });
      notice = await ask();
      expect(await pick(notice, 'change', { address: { ...to, line1: '481 Oak St' }, from: (await preview(notice)).from })).toMatchObject({ ok: true, moved: [{ id: soon }], left: [] });
      expect(await db('scheduled_services').where({ id: soon }).first('lat', 'lng')).toEqual({ lat: null, lng: null });
      expect([await streetOf(finished), await streetOf(barePlan), await nextAddress(barePlan)]).toEqual(['412 Oak St', '412 Oak St', '481 Oak St']);
    });

    test('a visit moved to another home or finished during the save stays as it is', async () => {
      const rental = randomUUID();
      await db('customer_properties').insert({ id: rental, customer_id: customerId, active: true, is_primary: false, state: 'FL', address_line1: '9 Pine Ct', city: 'Bradenton', zip: '34205', address_key: '9pinecourt34205' });
      const [moving, finishing, staying] = [await visit(), await visit(), await visit()];
      await call({ address_unverified: heard('412 Oak St') });
      const notice = await ask({ property_id: homeId });
      const { from } = await preview(notice);
      const appointmentAddress = require('../services/appointment-address');
      const plan = appointmentAddress.planAppointmentAddress;
      const spy = jest.spyOn(appointmentAddress, 'planAppointmentAddress').mockImplementation(async (conn, id, ...rest) => {
        if (id === moving) await db('scheduled_services').where({ id }).update({ property_id: rental, service_address_line1: '9 Pine Ct' });
        if (id === finishing) await db('scheduled_services').where({ id }).update({ status: 'completed' });
        return plan(conn, id, ...rest);
      });
      const saved = await pick(notice, 'change', { property_id: homeId, address: to, from });
      spy.mockRestore();
      expect(saved).toMatchObject({ ok: true, moved: [{ id: staying }] });
      expect(saved.left.map((v) => v.id).sort()).toEqual([moving, finishing].sort());
      expect(await Promise.all([moving, finishing, staying].map(streetOf))).toEqual(['9 Pine Ct', '418 Oak St', '412 Oak St']);
    });

    test('saves nothing when incomplete, unchanged, or the address on file moved meanwhile', async () => {
      const { id } = await call({ address_unverified: heard('412 Oak St') });
      const notice = await ask();
      const { from } = await preview(notice);
      expect(await pick(notice, 'change', { address: { ...to, line1: 'Oak St' }, from })).toMatchObject({ status: 400, error: 'Missing: house number.' });
      expect(await pick(notice, 'change', { address: from, from })).toMatchObject({ status: 400, code: 'ADDRESS_UNCHANGED' });
      expect(await pick(notice, 'change', { address: to, from: { ...from, zip: '34209' } })).toMatchObject({ status: 409 });
      expect((await db('customers').where({ id: customerId }).first()).address_line1).toBe('418 Oak St');
      expect(await statuses(id)).toEqual({ address_unverified: 'open' });
    });

    test('a unit owed is added in place', async () => {
      await call({ missing_unit_number: { unit_ask_building: { street_line_1: '418 Oak St' } } });
      const notice = await ask();
      expect(notice).toMatchObject({ kind: 'unit', actions: ['unit', 'no_unit'] });
      const { from } = await preview(notice);
      expect(await pick(notice, 'unit', { address: { ...from, line2: 'Apt 4' }, from })).toMatchObject({ ok: true, closed: 1 });
      expect((await db('customers').where({ id: customerId }).first()).address_line2).toBe('Apt 4');
    });
  });

  test('a booked visit is judged at its own address', async () => {
    const booked = await visit();
    await call({ address_unverified: heard('412 Oak St') });
    expect(await ask({ service_id: booked })).toMatchObject({ kind: 'differs', edit: 'file', message: expect.stringMatching(/^On this visit: 418 Oak St/) });
    await db('scheduled_services').where({ id: booked }).update({ service_address_line1: '412 Oak St' });
    expect((await ask({ service_id: booked }))?.kind).not.toBe('differs');
  });
});
