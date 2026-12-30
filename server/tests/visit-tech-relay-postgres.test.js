/**
 * GATE_CUSTOMER_TEXT_TO_VISIT_TECH (census M3) against REAL Postgres: which
 * technician a customer's text reaches (services/visit-tech-relay.js) — en
 * route or on site, else the technician's next open stop in the dispatch
 * day-plan order — and the tech-home card it writes.
 *
 * Runs in the DB-gated CI step (DATABASE_URL on the migrated waves_test
 * database) or a local scratch Postgres migrated with `knex migrate:latest`;
 * it skips without one. Fixtures are fictitious. Every row it makes is removed
 * in afterAll.
 */
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/push-notifications', () => ({ sendToAdminUser: jest.fn(async () => ({ sent: 1 })) }));

const { randomUUID } = require('node:crypto');
const { testPhone } = require('./helpers/test-phone');
const { KNOWN_CALLER_PHONE_COLS } = require('../utils/known-caller-phone');

jest.setTimeout(60000);

postgres('visit tech relay (real Postgres)', () => {
  let db;
  let relay;
  let today;
  const made = { techIds: [], customerIds: [], visitIds: [] };

  async function makeTech(name, { role = 'technician', status = 'active', dispatchable = true } = {}) {
    const [row] = await db('technicians')
      .insert({ name: `${name} ${randomUUID().slice(0, 8)}`, role, employment_status: status, field_dispatchable: dispatchable, active: true })
      .returning(['id', 'name']);
    made.techIds.push(row.id);
    return row;
  }

  async function makeCustomer(firstName) {
    const id = randomUUID();
    await db('customers').insert({
      id, first_name: firstName, last_name: 'Fixture', phone: `fixture-${id.slice(0, 8)}`,
      address_line1: '100 Test Lane', city: 'Test City', zip: '00000',
    });
    made.customerIds.push(id);
    return { id, first_name: firstName, last_name: 'Fixture' };
  }

  async function visit(customer, tech, status, windowStart) {
    const id = randomUUID();
    await db('scheduled_services').insert({
      id, customer_id: customer.id, technician_id: tech.id, scheduled_date: today, status,
      service_type: 'Fixture General Pest Control', window_start: windowStart,
    });
    made.visitIds.push(id);
    return id;
  }

  // Other suites leave customers on 202-555 numbers. Two customers on one number get no copy, so a number that somebody
  // already has would fail these cases by chance.
  async function freshPhone() {
    for (;;) {
      const digits = testPhone().slice(2);
      const held = await db('customers').where((q) => KNOWN_CALLER_PHONE_COLS.forEach((col) => {
        q.orWhereRaw("regexp_replace(COALESCE(??, ''), '[^0-9]', '', 'g') LIKE ?", [col, `%${digits}`]);
      })).first('id');
      if (!held) return `+1${digits}`;
    }
  }

  const idsOf = (techs) => techs.map((t) => String(t.id)).sort();

  beforeAll(async () => {
    db = require('../models/db');
    relay = require('../services/visit-tech-relay');
    today = require('../utils/datetime-et').etDateString();
  });

  afterAll(async () => {
    if (made.techIds.length) await db('tech_notifications').whereIn('technician_id', made.techIds).del();
    if (made.visitIds.length) await db('scheduled_services').whereIn('id', made.visitIds).del();
    if (made.customerIds.length) await db('sms_log').whereIn('customer_id', made.customerIds).del();
    if (made.customerIds.length) await db('customers').whereIn('id', made.customerIds).del();
    if (made.techIds.length) await db('technicians').whereIn('id', made.techIds).del();
    await db.destroy();
  });

  test('Undo puts back the technician\'s own card: closed with the X, or answered (only a later answer closes it again)', async () => {
    const router = require('../routes/tech-notifications');
    const { scopeRouteNotices } = require('../services/tech-notice-scope');
    const call = async (tech, id) => {
      const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json: jest.fn() };
      const handler = router.stack.find((layer) => layer.route?.path === '/:id/restore').route.stack[0].handle;
      await handler({ params: { id }, technicianId: tech.id }, res, (err) => { throw err; });
      return res.statusCode;
    };
    const tech = await makeTech('Synthetic Undo');
    const someoneElse = await makeTech('Synthetic Other');
    const customer = await makeCustomer('Undo');
    const from = '+12025550146';
    const ago = (minutes) => new Date(Date.now() - minutes * 60000);
    const [{ id }] = await db('tech_notifications').insert({ technician_id: tech.id, type: 'tech_line_sms', message: 'Fixture', created_at: ago(60),
      payload: JSON.stringify({ from, customer_id: customer.id, body: 'Fixture' }) }).returning('id');
    const listed = async () => (await scopeRouteNotices(db('tech_notifications').where({ technician_id: tech.id }).whereNull('dismissed_at'), db, today)).map((card) => card.id);
    const answer = (at) => db('sms_log').insert({ direction: 'outbound', from_phone: '+12025550100', to_phone: from, customer_id: customer.id, message_body: 'Fixture', message_type: 'manual',
      status: 'delivered', twilio_sid: `SM${randomUUID()}`, metadata: JSON.stringify({ human_authored: true }), created_at: at });
    expect(await listed()).toEqual([id]);
    await answer(ago(30));
    expect(await listed()).toEqual([]);
    expect(await call(someoneElse, id)).toBe(404);
    expect(await call(tech, id)).toBe(200);
    expect(await listed()).toEqual([id]);
    await db('tech_notifications').where({ id }).update({ read: true, dismissed_at: new Date() });
    expect(await call(tech, id)).toBe(200);
    expect(await listed()).toEqual([id]);
    await answer(new Date(Date.now() + 1000));
    expect(await listed()).toEqual([]);
    expect(await call(tech, 'nope')).toBe(404);
  });

  test('one card per customer: unanswered texts join; an answered one, another customer and another sender do not', async () => {
    const { writeTextCard } = require('../services/tech-text-card');
    const tech = await makeTech('Synthetic Reader');
    const customer = await makeCustomer('Card');
    const other = await makeCustomer('Other');
    const from = '+12025550144';
    const write = async (body, who = customer, phone = from) => {
      const id = randomUUID();
      await writeTextCard(db, { id, technicianId: tech.id, message: body, maxBody: 40,
        payload: { headline: 'Text from your customer', from: phone, customer_id: who.id, customer_name: who.first_name, body, media_count: 1 } });
      return id;
    };
    const open = () => db('tech_notifications').where({ technician_id: tech.id }).whereNull('dismissed_at').orderBy('created_at');
    await Promise.all([write('one'), write('two')]);
    await write('someone else', other);
    await write('another phone', customer, '+12025550145');
    const joined = (await open()).find((card) => card.payload.texts);
    expect(joined.payload.body.split('\n').sort()).toEqual(['one', 'two']);
    expect(joined.payload.media_count).toBe(2);
    expect(await open()).toHaveLength(3);
    // Too long together: the oldest text goes, the newest is whole.
    await write('a longer text that takes most of it');
    expect((await open()).at(-1).payload.body).toMatch(/^(one|two)\na longer text that takes most of it$/);
    // A person answered: the next text starts over.
    await db('sms_log').insert({ customer_id: customer.id, direction: 'outbound', from_phone: '+15555559499', to_phone: from, message_body: 'On it', message_type: 'manual',
      status: 'delivered', twilio_sid: `SMO${randomUUID().replace(/-/g, '')}`, metadata: JSON.stringify({ human_authored: true }) });
    await write('thanks');
    expect((await open()).at(-1).payload.body).toBe('thanks');
  });

  test('en route or on site: the visit\'s technician; the next open stop too; a later stop and a done visit do not count', async () => {
    const hire = await makeTech('Synthetic Hire');
    const onTheWay = await makeCustomer('Enroute');
    const nextUp = await makeCustomer('Nextup');
    const later = await makeCustomer('Later');
    const done = await makeCustomer('Done');
    await visit(done, hire, 'completed', '07:00');
    const onTheWayVisit = await visit(onTheWay, hire, 'en_route', '08:00');
    const nextUpVisit = await visit(nextUp, hire, 'confirmed', '10:00');
    await visit(later, hire, 'confirmed', '13:00');

    expect(idsOf(await relay.visitTechniciansFor(onTheWay.id))).toEqual([String(hire.id)]);
    expect(idsOf(await relay.visitTechniciansFor(nextUp.id))).toEqual([String(hire.id)]);
    // Each technician carries the visit that qualified (the text card's Reply texts through it).
    expect(String((await relay.visitTechniciansFor(onTheWay.id))[0].visitId)).toBe(onTheWayVisit);
    expect(String((await relay.visitTechniciansFor(nextUp.id))[0].visitId)).toBe(nextUpVisit);
    expect(await relay.visitTechniciansFor(later.id)).toEqual([]);
    expect(await relay.visitTechniciansFor(done.id)).toEqual([]);
  });

  test('route_order outranks the window in the day plan', async () => {
    const hire = await makeTech('Synthetic Hire');
    const routedFirst = await makeCustomer('Routed');
    const earlyWindow = await makeCustomer('Early');
    await visit(earlyWindow, hire, 'confirmed', '08:00');
    const routedId = await visit(routedFirst, hire, 'confirmed', '11:00');
    await db('scheduled_services').where({ id: routedId }).update({ route_order: 1 });

    expect(idsOf(await relay.visitTechniciansFor(routedFirst.id))).toEqual([String(hire.id)]);
    expect(await relay.visitTechniciansFor(earlyWindow.id)).toEqual([]);
  });

  test('live stops only (pre-push audit P1): an expired hold or a tracker-complete row never blocks the real next stop; a tracker-active row counts as underway', async () => {
    const hire = await makeTech('Synthetic Hire');
    const deadHold = await makeCustomer('Deadhold');
    const trackerDone = await makeCustomer('Trackerdone');
    const realNext = await makeCustomer('Realnext');
    const trackerActive = await makeCustomer('Trackeractive');
    const holdId = await visit(deadHold, hire, 'confirmed', '07:00');
    await db('scheduled_services').where({ id: holdId }).update({ reservation_expires_at: new Date(Date.now() - 60 * 60 * 1000) });
    const doneId = await visit(trackerDone, hire, 'confirmed', '08:00');
    await db('scheduled_services').where({ id: doneId }).update({ track_state: 'complete' });
    await visit(realNext, hire, 'confirmed', '10:00');

    expect(await relay.visitTechniciansFor(deadHold.id)).toEqual([]);
    expect(await relay.visitTechniciansFor(trackerDone.id)).toEqual([]);
    expect(idsOf(await relay.visitTechniciansFor(realNext.id))).toEqual([String(hire.id)]);

    // status can trail the tracker: 'confirmed' + track_state 'en_route' is underway.
    const other = await makeTech('Synthetic Other');
    const activeId = await visit(trackerActive, other, 'confirmed', '15:00');
    await db('scheduled_services').where({ id: activeId }).update({ track_state: 'en_route' });
    await visit(await makeCustomer('Earlier'), other, 'confirmed', '09:00');
    expect(idsOf(await relay.visitTechniciansFor(trackerActive.id))).toEqual([String(other.id)]);
  });

  test('a visit on hold is off the route: its customer reaches nobody, and the customer after it is next', async () => {
    const before = process.env.GATE_VISIT_HOLD;
    process.env.GATE_VISIT_HOLD = 'true';
    try {
      const hire = await makeTech('Synthetic Hire');
      const [held, next] = [await makeCustomer('Onhold'), await makeCustomer('Afterhold')];
      const heldId = await visit(held, hire, 'confirmed', '08:00');
      await db('scheduled_services').where({ id: heldId }).update({ held_at: new Date() });
      await visit(next, hire, 'confirmed', '10:00');
      expect(await relay.visitTechniciansFor(held.id)).toEqual([]);
      expect(idsOf(await relay.visitTechniciansFor(next.id))).toEqual([String(hire.id)]);
    } finally {
      if (before === undefined) delete process.env.GATE_VISIT_HOLD; else process.env.GATE_VISIT_HOLD = before;
    }
  });

  test('one appointment is one stop (pre-push audit P1): a confirmed row beside an on-site sibling is the current stop, so the next customer is next', async () => {
    const hire = await makeTech('Synthetic Hire');
    const twoServices = await makeCustomer('Twoservices');
    const nextCustomer = await makeCustomer('Nextcustomer');
    await visit(twoServices, hire, 'on_site', '08:00');
    await visit(twoServices, hire, 'confirmed', '08:00');
    await visit(nextCustomer, hire, 'confirmed', '10:00');

    expect(idsOf(await relay.visitTechniciansFor(twoServices.id))).toEqual([String(hire.id)]);
    expect(idsOf(await relay.visitTechniciansFor(nextCustomer.id))).toEqual([String(hire.id)]);
  });

  test('a dead sibling with a stale tracker state does not hide a real next stop (pre-push audit P1)', async () => {
    const hire = await makeTech('Synthetic Hire');
    const customer = await makeCustomer('Stalesibling');
    const later = await makeCustomer('Laterone');
    const cancelledId = await visit(customer, hire, 'cancelled', '08:00');
    await db('scheduled_services').where({ id: cancelledId }).update({ track_state: 'en_route' });
    const expiredId = await visit(customer, hire, 'confirmed', '08:00');
    await db('scheduled_services').where({ id: expiredId }).update({ track_state: 'en_route', reservation_expires_at: new Date(Date.now() - 60 * 60 * 1000) });
    await visit(customer, hire, 'confirmed', '08:00');
    await visit(later, hire, 'confirmed', '11:00');

    expect(idsOf(await relay.visitTechniciansFor(customer.id))).toEqual([String(hire.id)]);
    expect(await relay.visitTechniciansFor(later.id)).toEqual([]);
  });

  test('an admin technician (the owner), an inactive technician and an office-only account get no copy', async () => {
    const owner = await makeTech('Synthetic Owner', { role: 'admin' });
    const former = await makeTech('Synthetic Former', { status: 'inactive' });
    const office = await makeTech('Synthetic Office', { dispatchable: false });
    const ownersCustomer = await makeCustomer('Owners');
    const formersCustomer = await makeCustomer('Formers');
    const officesCustomer = await makeCustomer('Offices');
    await visit(ownersCustomer, owner, 'on_site', '09:00');
    await visit(formersCustomer, former, 'on_site', '09:00');
    await visit(officesCustomer, office, 'on_site', '09:00');

    expect(await relay.visitTechniciansFor(ownersCustomer.id)).toEqual([]);
    expect(await relay.visitTechniciansFor(formersCustomer.id)).toEqual([]);
    expect(await relay.visitTechniciansFor(officesCustomer.id)).toEqual([]);
  });

  test('a saved service-contact number held by ONE customer resolves to that customer; a shared one resolves to nobody (Codex #6760 r1)', async () => {
    const hire = await makeTech('Synthetic Hire');
    const customer = await makeCustomer('Household');
    const contactPhone = await freshPhone();
    await db('customers').where({ id: customer.id }).update({ service_contact_phone: contactPhone });
    await visit(customer, hire, 'en_route', '09:00');

    expect((await relay.customerForPhone(db, contactPhone))?.id).toBe(customer.id);
    const sent = await relay.relayCustomerTextToVisitTech({ from: contactPhone, body: 'The gate is open' });
    expect(sent).toBe(1);
    const cards = await db('tech_notifications').where({ technician_id: hire.id });
    expect(cards).toHaveLength(1);
    // A Reply would text the phone on file, not this service contact: the card gets no Reply.
    const payload = typeof cards[0].payload === 'string' ? JSON.parse(cards[0].payload) : cards[0].payload;
    expect(payload.reply_visit_id).toBeNull();

    const neighbor = await makeCustomer('Neighbor');
    await db('customers').where({ id: neighbor.id }).update({ secondary_phone: contactPhone });
    expect(await relay.customerForPhone(db, contactPhone)).toBeNull();
    expect(await relay.relayCustomerTextToVisitTech({ from: contactPhone, body: 'Hello' })).toBe(0);
  });

  test('a number that is one customer\'s primary and another\'s service contact relays nothing (pre-push audit P1)', async () => {
    const hire = await makeTech('Synthetic Hire');
    const owner = await makeCustomer('Primaryholder');
    const other = await makeCustomer('Contactholder');
    const phone = await freshPhone();
    await db('customers').where({ id: owner.id }).update({ phone });
    await db('customers').where({ id: other.id }).update({ service_contact2_phone: phone });
    await visit(owner, hire, 'en_route', '09:00');

    expect(await relay.relayCustomerTextToVisitTech({ from: phone, body: 'The gate is open' })).toBe(0);
    expect(await db('tech_notifications').where({ technician_id: hire.id })).toHaveLength(0);
  });

  test('the relay writes one tech-home text card and one push for the visit\'s technician', async () => {
    const hire = await makeTech('Synthetic Hire');
    const customer = await makeCustomer('Gate');
    const phone = await freshPhone();
    await db('customers').where({ id: customer.id }).update({ phone });
    const visitId = await visit(customer, hire, 'en_route', '09:00');
    const { sendToAdminUser } = require('../services/push-notifications');
    sendToAdminUser.mockClear();

    const sent = await relay.relayCustomerTextToVisitTech({ from: phone, body: 'The gate is open', mediaCount: 0, messageSid: 'SM-relay' });

    expect(sent).toBe(1);
    const cards = await db('tech_notifications').where({ technician_id: hire.id });
    expect(cards).toHaveLength(1);
    expect(cards[0].type).toBe('tech_line_sms');
    const payload = typeof cards[0].payload === 'string' ? JSON.parse(cards[0].payload) : cards[0].payload;
    expect(payload).toMatchObject({ headline: 'Text from your customer', customer_id: customer.id, customer_name: 'Gate Fixture', body: 'The gate is open' });
    // The text came from the phone on file: Reply texts back through the visit that qualified.
    expect(payload.reply_visit_id).toBe(visitId);
    expect(sendToAdminUser).toHaveBeenCalledTimes(1);
    expect(sendToAdminUser).toHaveBeenCalledWith(hire.id, expect.objectContaining({ title: 'Text from Gate Fixture', url: '/admin/dispatch?tab=schedule&notices=1', tag: 'waves-sms_reply-SM-relay' }));

    // A text with card details: the technician learns one came, on the card and the lock screen, not its words.
    await relay.relayCustomerTextToVisitTech({ from: phone, body: 'My card is 4242 4242 4242 4242', messageSid: 'SM-money' });
    // One card for the customer: the second takes in the first one's words and replaces it.
    const both = await db('tech_notifications').where({ technician_id: hire.id }).orderBy('created_at');
    expect(both.map((card) => card.dismissed_at === null)).toEqual([false, true]);
    expect(both[1].payload.body).toBe('The gate is open\nA message with card or account details. The office has it.');
    expect(both[1].payload.texts).toHaveLength(2);
    expect(JSON.stringify([both, sendToAdminUser.mock.calls])).not.toContain('mailed a check');
    expect(sendToAdminUser).toHaveBeenLastCalledWith(hire.id, expect.objectContaining({ body: 'A message with card or account details. The office has it.' }));

    // A card number sent in parts: the second numbers-only text within half an hour is hidden, against the real table.
    const said = (message_body, twilio_sid, secondsAgo = 0) => db('sms_log').insert({ created_at: new Date(Date.now() - secondsAgo * 1000), customer_id: customer.id, direction: 'inbound', from_phone: phone, to_phone: '+19413187612', message_body, twilio_sid, status: 'received', message_type: 'inbound' });
    await said('4242', 'SM-part-1');
    await relay.relayCustomerTextToVisitTech({ from: phone, body: '4242', messageSid: 'SM-part-1' });
    expect(sendToAdminUser).toHaveBeenLastCalledWith(hire.id, expect.objectContaining({ body: '4242' }));
    await said('5353', 'SM-part-2');
    await relay.relayCustomerTextToVisitTech({ from: phone, body: '5353', messageSid: 'SM-part-2' });
    expect(sendToAdminUser).toHaveBeenLastCalledWith(hire.id, expect.objectContaining({ body: 'A message with card or account details. The office has it.' }));
    // The first piece's saved card, a message by its sid, another sender, and a number an hour later.
    const { numberPieces } = require('../services/tech-visit-texts');
    const now = new Date();
    expect(await numberPieces(db, [{ from: phone, body: '4242', at: now }, { from: phone, body: '4242', at: now, sid: 'SM-part-1' },
      { from: '+19415550177', body: '4242', at: now }, { from: phone, body: '4242', at: new Date(now.getTime() + 3600000) }])).toEqual([true, true, false, false]);

    // Each set of texts against the real log: which of them a technician does not read.
    const { numberPieceIds } = require('../services/tech-visit-texts');
    const held = async (...bodies) => {
      await db('sms_log').where({ customer_id: customer.id }).del();
      for (const [i, body] of bodies.entries()) await said(body, `SM-w${i + 1}`, 600 - i * 60);
      const sids = bodies.map((_b, i) => `SM-w${i + 1}`);
      const pieces = await numberPieceIds(db, 'twilio_sid', sids);
      return sids.map((sid) => pieces.has(sid));
    };
    expect(await held('first 4242', 'next 4242', 'next 4242', 'last 4242')).toEqual([true, true, true, true]);
    expect(await held('CVV is', '123')).toEqual([false, true]); // the first is hidden by its own words
    expect(await held('42', '42', '42', '42', '42', '42', '42', '42')).toEqual(Array(8).fill(true));
    expect(await held('Gate is 4521', 'See you at 10:30', '2 dogs in the yard')).toEqual([false, false, false]);
    // A saved card is trimmed and has no sid: a lone gate code logged with a space does not count itself.
    expect(await held('4521 ')).toEqual([false]);
    expect(await numberPieces(db, [{ from: phone, body: '4521', at: new Date(Date.now() - 600000) }])).toEqual([false]);
    expect(await held('Its 42424242', '42424242 thanks!', 'Dog is in the yard')).toEqual([true, true, false]);
    // A bell row saved before the second piece came is hidden when a technician reads the list.
    const { technicianRowCopies } = require('../services/notification-triggers');
    const saved = (twilioSid, body) => ({ id: twilioSid, title: 'Text from Gate Fixture', body, detail: null, metadata: { triggerKey: 'sms_reply', payload: { twilioSid, message: body, billing: false } } });
    expect((await technicianRowCopies([saved('SM-w1', 'Its 42424242'), saved('SM-w3', 'Dog is in the yard')], db)).map((row) => row.body))
      .toEqual(['A message with card or account details. The office has it.', 'Dog is in the yard']);
    // A follow-up reminder that quotes a piece, by the log id of its own text or of another text it speaks for.
    const logId = async (twilio_sid) => (await db('sms_log').where({ twilio_sid, customer_id: customer.id }).first('id')).id;
    const [piece, plain] = [await logId('SM-w1'), await logId('SM-w3')];
    const reminder = (sms_log_id, spoke_for) => ({ id: 'f', title: 'Follow up', body: '“Spray the garage”', detail: null, metadata: { triggerKey: 'sms_operational_followup', billing: false, sms_log_id, spoke_for } });
    expect((await technicianRowCopies([reminder(piece), reminder(plain, [plain, piece]), reminder(plain, [plain])], db)).map((row) => row.body))
      .toEqual(['A message with card or account details. The office has it.', 'A message with card or account details. The office has it.', '“Spray the garage”']);
  });
});
