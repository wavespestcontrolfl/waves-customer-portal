/**
 * Which visit a re-service puts right (services/corrects-visit.js) and whose callback it is (services/callback-credit.js),
 * against REAL Postgres. Runs in the DB-gated CI step or a local migrated scratch database; skips without one. Fixtures
 * are fictitious and removed in afterAll.
 */
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

jest.mock('../middleware/admin-auth', () => ({ adminAuthenticate: (_req, _res, next) => next(), requireAdmin: (_req, _res, next) => next() }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');

jest.setTimeout(60000);

postgres('the visit a re-service puts right (real Postgres)', () => {
  let db;
  let links;
  let credit;
  let owner;
  let hire;
  const made = { techs: [], customers: [] };

  async function tech(name) {
    const [row] = await db('technicians')
      .insert({ name: `${name} ${randomUUID().slice(0, 8)}`, role: 'technician', employment_status: 'active', field_dispatchable: true, active: true })
      .returning(['id']);
    made.techs.push(row.id);
    return String(row.id);
  }
  async function customer() {
    const id = randomUUID();
    await db('customers').insert({
      id, first_name: 'Synthetic', last_name: 'Fixture', phone: `fixture-${id.slice(0, 8)}`, address_line1: '100 Test Lane', city: 'Test City', zip: '00000',
    });
    made.customers.push(id);
    return id;
  }
  async function home(customerId, line, over = {}) {
    const [row] = await db('customer_properties')
      .insert({ customer_id: customerId, address_line1: line, city: 'Test City', state: 'FL', zip: '00000', active: true, ...over }).returning(['id']);
    return row.id;
  }

  // Each finished visit gets its completion record, a minute after the one before, so a test reads as the days happened.
  let clock = Date.parse('2029-01-01T12:00:00Z');
  async function visit(customerId, date, over = {}, { outcome = 'completed' } = {}) {
    const row = { id: randomUUID(), customer_id: customerId, technician_id: hire, scheduled_date: date, service_type: 'Quarterly Pest Control', status: 'completed', is_callback: false, ...over };
    await db('scheduled_services').insert(row);
    if (row.status === 'completed') await finish(row, outcome);
    return row.id;
  }
  async function finish(row, outcome = 'completed') {
    clock += 60 * 1000;
    await db('service_records').insert({
      id: randomUUID(), customer_id: row.customer_id, technician_id: row.technician_id, service_date: row.scheduled_date, service_type: row.service_type,
      is_callback: row.is_callback, scheduled_service_id: row.id, status: 'completed', structured_notes: JSON.stringify({ visitOutcome: outcome }), created_at: new Date(clock),
    });
  }
  const reservice = (customerId, date, over = {}) => visit(customerId, date, { service_type: 'Pest Control Re-Service', is_callback: true, technician_id: owner, status: 'confirmed', ...over });
  const linkOf = async (id) => {
    const row = await db('scheduled_services').where({ id }).first('corrects_visit_id', 'corrects_visit_set_by');
    return [row.corrects_visit_id, row.corrects_visit_set_by];
  };
  const sync = (...args) => db.transaction((trx) => links.syncReserviceLinks(trx, ...args));
  const callbacks = async (start, endDate, options = {}) => credit.callbackCreditByTechnician(db, { start, endDate, ...options });

  beforeAll(async () => {
    db = require('../models/db');
    links = require('../services/corrects-visit');
    credit = require('../services/callback-credit');
    owner = await tech('Synthetic Owner');
    hire = await tech('Synthetic Hire');
  });
  afterAll(async () => {
    for (const table of ['service_records', 'scheduled_services', 'customer_properties']) await db(table).whereIn('customer_id', made.customers).del();
    await db('customers').whereIn('id', made.customers).del();
    await db('technicians').whereIn('id', made.techs).del();
    await db.destroy();
  });

  test('one earlier visit fits: the link is set by itself', async () => {
    const c = await customer();
    await visit(c, '2041-01-02');                                              // more than 60 days before
    const original = await visit(c, '2041-03-20');
    await visit(c, '2041-03-25', { service_type: 'Lawn Fertilization' });      // another kind of service
    await visit(c, '2041-03-26', { status: 'cancelled' });
    await visit(c, '2041-03-27', {}, { outcome: 'customer_declined' });        // nothing was done
    await visit(c, '2041-03-28', { service_type: 'Pest Control Re-Service', is_callback: true });
    const id = await reservice(c, '2041-04-01');

    await sync(id);

    expect(await linkOf(id)).toEqual([original, 'automatic']);
  });

  test('several fit, or none: the link stays blank and the office picks from exactly those that fit', async () => {
    const c = await customer();
    const older = await visit(c, '2041-03-01');
    const newer = await visit(c, '2041-03-20', { technician_id: owner });
    const id = await reservice(c, '2041-04-01');
    const alone = await reservice(await customer(), '2041-04-01');

    await sync([id, alone]);

    expect(await linkOf(id)).toEqual([null, null]);
    expect(await linkOf(alone)).toEqual([null, null]);
    expect(await links.readBox(alone)).toEqual({ box: null });
    const { box } = await links.readBox(id);
    expect(box.visits.map((v) => [v.id, v.date, v.picked])).toEqual([[newer, '2041-03-20', false], [older, '2041-03-01', false]]);
    expect(box.visits[1].technician).toMatch(/^Synthetic Hire/);
  });

  test('a customer with two homes: the visit at the other home does not count', async () => {
    const c = await customer();
    const [a, b] = [await home(c, '1 Palm Ave'), await home(c, '2 Shell St')];
    const here = await visit(c, '2041-03-01', { property_id: a });
    await visit(c, '2041-03-20', { property_id: b, technician_id: owner });
    const id = await reservice(c, '2041-04-01', { property_id: a });

    await sync(id);

    expect(await linkOf(id)).toEqual([here, 'automatic']);
  });

  test('a visit with no property was at the primary home, never at the rental', async () => {
    const c = await customer();
    const [primary, rental] = [await home(c, '1 Palm Ave', { is_primary: true }), await home(c, '2 Shell St')];
    const atHome = await visit(c, '2062-03-01');
    const atRental = await visit(c, '2062-03-20', { property_id: rental, technician_id: owner });
    const [blank, onPrimary, onRental] = [await reservice(c, '2062-04-01'), await reservice(c, '2062-04-02', { property_id: primary }), await reservice(c, '2062-04-03', { property_id: rental, technician_id: hire })];

    await sync([blank, onPrimary, onRental]);

    expect([await linkOf(blank), await linkOf(onPrimary), await linkOf(onRental)]).toEqual([[atHome, 'automatic'], [atHome, 'automatic'], [atRental, 'automatic']]);
  });

  test('a visit with an address saved on it was at that address, on file or not', async () => {
    const c = await customer();
    await home(c, '1 Palm Ave', { is_primary: true });
    const rental = await home(c, '2 Shell St');
    const atHome = await visit(c, '2064-03-01');
    const atRental = await visit(c, '2064-03-10', { service_address_line1: '2 Shell Street', service_address_zip: '00000-1234' });
    await visit(c, '2064-03-20', { service_address_line1: '9 Old House Rd', technician_id: owner });
    const [main, second] = [await reservice(c, '2064-04-01'), await reservice(c, '2064-04-03', { property_id: rental })];

    await sync([main, second]);

    expect([await linkOf(main), await linkOf(second)]).toEqual([[atHome, 'automatic'], [atRental, 'automatic']]);
  });

  test('the customer moved: a visit at the old address is not the one put right at the new one', async () => {
    const c = await customer();
    const primary = await home(c, '7 New St', { is_primary: true });            // the property was changed in place
    await visit(c, '2069-03-20', { property_id: primary, service_address_line1: '7 Old St', service_address_zip: '00000' });
    const id = await reservice(c, '2069-04-01', { property_id: primary, status: 'completed' });

    await sync(id);

    expect(await linkOf(id)).toEqual([null, null]);
    expect([...await callbacks('2069-04-01', '2069-04-30')]).toEqual([[owner, 1]]);
  });

  test.each([['E', 'East'], ['Dr', 'Drive'], ['A-12', '12-A'], ['1-1', '1']])('Unit %s is not Unit %s', async (short, long) => {
    const c = await customer();
    await home(c, '5 Bay Dr', { address_line2: `Unit ${short}`, is_primary: true });
    await visit(c, '2041-03-20', { service_address_line1: '5 Bay Dr', service_address_line2: `Unit ${long}`, service_address_zip: '00000' });
    const id = await reservice(c, '2041-04-01');
    await sync(id);
    expect(await linkOf(id)).toEqual([null, null]);
  });

  test('one street in two cities, with no ZIP saved, is two homes', async () => {
    const c = await customer();
    await home(c, '3 Gulf Rd', { is_primary: true });
    await visit(c, '2070-03-20', { service_address_line1: '3 Gulf Rd', service_address_city: 'Other City' });
    const id = await reservice(c, '2070-04-01', { service_address_line1: '3 Gulf Rd', service_address_city: 'Test City' });
    await sync(id);
    expect(await linkOf(id)).toEqual([null, null]);
  });

  test('two units of one building are two homes', async () => {
    const c = await customer();
    const [one, two] = [await home(c, '5 Bay Dr', { address_line2: 'Unit 1', is_primary: true }), await home(c, '5 Bay Dr', { address_line2: 'Unit 2', address_key: '5 bay dr unit 2' })];
    const unitTwo = await visit(c, '2066-03-20', { service_address_line1: '5 Bay Drive #2', service_address_line2: 'Unit 2', service_address_zip: '00000' });
    const [atOne, atTwo] = [await reservice(c, '2066-04-01', { property_id: one }), await reservice(c, '2066-04-02', { property_id: two })];

    await sync([atOne, atTwo]);

    expect([await linkOf(atOne), await linkOf(atTwo)]).toEqual([[null, null], [unitTwo, 'automatic']]);
  });

  test('a linked visit whose address is corrected to another home no longer counts', async () => {
    const c = await customer();
    const [here, there] = [await home(c, '1 Palm Ave', { is_primary: true }), await home(c, '2 Shell St')];
    const original = await visit(c, '2068-03-20', { property_id: here });
    const id = await reservice(c, '2068-04-01', { property_id: here, status: 'completed' });
    await sync(id);
    expect([...await callbacks('2068-04-01', '2068-04-30')]).toEqual([[hire, 1]]);

    await db('scheduled_services').where({ id: original }).update({ property_id: there });

    expect([...await callbacks('2068-04-01', '2068-04-30')]).toEqual([[owner, 1]]);
  });

  test('an edit elsewhere on the plan never undoes the office\'s pick on a finished visit', async () => {
    const c = await customer();
    const older = await visit(c, '2071-03-01');
    await visit(c, '2071-03-20', { technician_id: owner });
    const id = await reservice(c, '2071-04-01', { status: 'completed' });
    const next = await reservice(c, '2071-09-01', { recurring_parent_id: id });
    const { box } = await links.readBox(id);
    await links.setLink(id, { pick: older, stamp: box.stamp });
    await finish({ id, customer_id: c, technician_id: owner, scheduled_date: '2071-04-02', service_type: 'Lawn Care Re-Service', is_callback: true });

    await sync(next, { wholePlan: true });

    expect(await linkOf(id)).toEqual([older, 'office']);
  });

  test('an open re-service changed to another service drops the office\'s pick too', async () => {
    const c = await customer();
    const pest = await visit(c, '2041-03-20');
    const id = await reservice(c, '2041-04-01');
    const { box } = await links.readBox(id);
    await links.setLink(id, { pick: pest, stamp: box.stamp });
    await db('scheduled_services').where({ id }).update({ service_type: 'Lawn Care Re-Service' });
    await sync(id);
    expect(await linkOf(id)).toEqual([null, null]);
  });

  test('a link more than 60 days old still counts, in a report of that month alone', async () => {
    const c = await customer();
    const original = await visit(c, '2072-01-05');
    const id = await reservice(c, '2072-02-01');
    await sync(id);
    await db('scheduled_services').where({ id }).update({ scheduled_date: '2072-06-10', status: 'completed' });
    await finish({ id, customer_id: c, technician_id: owner, scheduled_date: '2072-06-10', service_type: 'Pest Control Re-Service', is_callback: true });

    expect((await linkOf(id))[0]).toBe(original);
    expect([...await callbacks('2072-06-01', '2072-06-30')]).toEqual([[hire, 1]]);
  });

  test('a stored link holds for every record of the re-service, one with another day and service too', async () => {
    const c = await customer();
    const original = await visit(c, '2067-03-20');
    const id = await reservice(c, '2067-04-01', { status: 'completed' });
    await sync(id);
    await finish({ id, customer_id: c, technician_id: owner, scheduled_date: '2067-08-01', service_type: 'Lawn Care Re-Service', is_callback: true });

    expect((await linkOf(id))[0]).toBe(original);
    expect([...await callbacks('2067-08-01', '2067-08-31')]).toEqual([[hire, 1]]);
    // The office still sees the link that counts, and can take it off.
    const { box } = await links.readBox(id);
    expect(box.visits.map((v) => [v.id, v.picked])).toEqual([[original, true]]);
    await links.setLink(id, { pick: null, stamp: box.stamp });
    expect([...await callbacks('2067-08-01', '2067-08-31')]).toEqual([[owner, 1]]);
  });

  test('an old record with no visit counts as a second one that fits, and is not offered', async () => {
    const c = await customer();
    const listed = await visit(c, '2065-03-01');
    await finish({ id: null, customer_id: c, technician_id: owner, scheduled_date: '2065-03-20', service_type: 'Quarterly Pest Control', is_callback: false });
    const id = await reservice(c, '2065-04-01');

    await sync(id);

    expect(await linkOf(id)).toEqual([null, null]);
    expect((await links.readBox(id)).box.visits.map((v) => v.id)).toEqual([listed]);
  });

  test('the route: a pick left out is refused, null is None of these', async () => {
    const c = await customer();
    await visit(c, '2041-03-20');
    const id = await reservice(c, '2041-04-01');
    await sync(id);
    const express = require('express');
    const app = express().use(express.json()).use('/:visitId/corrects-visit', require('../routes/admin-corrects-visit'));
    const server = app.listen(0);
    try {
      const url = `http://127.0.0.1:${server.address().port}/${id}/corrects-visit`;
      const post = (body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const { box } = await (await fetch(url)).json();
      expect((await post({ stamp: box.stamp })).status).toBe(400);
      expect((await linkOf(id))[1]).toBe('automatic');
      expect((await (await post({ stamp: box.stamp, pick: null })).json()).box.none).toBe(true);
    } finally { server.close(); }
  });

  test('an address move links by the saved day, and leaves an edit that also moves the day to the edit', async () => {
    const src = require('fs').readFileSync(require.resolve('../services/appointment-address'), 'utf8');
    expect(src).toContain('syncReserviceLinks(trx, movedIds.filter(() => !plan.editedVisit))');
    const route = require('fs').readFileSync(require.resolve('../routes/admin-schedule'), 'utf8');
    expect(route).toContain('syncReserviceLinks(trx, [req.params.id, ...addressUpdatedIds], { wholePlan: true })');
  });

  test('a finished re-service is read as the score reads it, not from a later record where nothing was done', async () => {
    const c = await customer();
    const pest = await visit(c, '2063-03-20');
    const row = { id: await reservice(c, '2063-04-01', { status: 'completed' }), customer_id: c, technician_id: owner, scheduled_date: '2063-08-01', service_type: 'Lawn Care Re-Service', is_callback: true };
    await finish(row, 'customer_declined');

    await sync(row.id);

    expect(await linkOf(row.id)).toEqual([pest, 'automatic']);
  });

  test('a booked series is linked visit by visit, and a regular visit is left out', async () => {
    const c = await customer();
    const original = await visit(c, '2041-03-20');
    const ids = [await reservice(c, '2041-04-01'), await reservice(c, '2041-05-01'), await visit(c, '2041-05-02', { status: 'confirmed' })];
    const rows = await db('scheduled_services').whereIn('id', ids);

    await db.transaction(async (trx) => expect(await links.linkIfReservice(trx, rows)).toBe(rows));

    expect(await Promise.all(ids.map(linkOf))).toEqual([[original, 'automatic'], [original, 'automatic'], [null, null]]);
  });

  test('an edit to the plan never overwrites the choice the office is saving on another visit of it', async () => {
    const c = await customer();
    await visit(c, '2041-03-20');
    const first = await reservice(c, '2041-04-01');
    const second = await reservice(c, '2041-04-08', { recurring_parent_id: first });
    const office = await db.transaction();
    await office('scheduled_services').where({ id: second }).update({ corrects_visit_set_by: 'cleared' });
    await sync(first, { wholePlan: true });
    await office.commit();
    expect(await linkOf(second)).toEqual([null, 'cleared']);
  });

  test('a choice made from a list that has changed since is refused, None of these too', async () => {
    const c = await customer();
    await visit(c, '2041-03-10');
    const id = await reservice(c, '2041-04-01');
    const { box } = await links.readBox(id);
    await visit(c, '2041-03-20');
    for (const pick of [null, box.visits[0].id]) await expect(links.setLink(id, { pick, stamp: box.stamp })).rejects.toMatchObject({ status: 409 });

    const now = (await links.readBox(id)).box;
    await db('scheduled_services').where({ id }).update({ scheduled_date: '2041-04-02' });
    await expect(links.setLink(id, { pick: null, stamp: now.stamp })).rejects.toMatchObject({ status: 409 });
    expect(await linkOf(id)).toEqual([null, null]);
  });

  test('with no link, a callback is never guessed onto a technician who only served the customer\'s other home', async () => {
    const c = await customer();
    const [a, b] = [await home(c, '1 Palm Ave'), await home(c, '2 Shell St')];
    await visit(c, '2061-03-20', { property_id: b });
    await reservice(c, '2061-04-01', { property_id: a, status: 'completed' });

    expect([...await callbacks('2061-04-01', '2061-04-30')]).toEqual([[owner, 1]]);
  });

  test('the office\'s pick decides whose callback it is, on the dashboard and in the score; none of them leaves it with who did it', async () => {
    const c = await customer();
    const older = await visit(c, '2042-03-01');                                // the hire's
    await visit(c, '2042-03-20', { technician_id: owner });
    const id = await reservice(c, '2042-04-01', { status: 'completed' });
    const score = { distinctVisits: true, performedSourcesOnly: true, excludeInternalTests: true };
    // Not linked: the newest visit is assumed, as before.
    expect([...await callbacks('2042-04-01', '2042-04-30')]).toEqual([[owner, 1]]);

    const { box } = await links.readBox(id);
    const picked = await links.setLink(id, { pick: older, stamp: box.stamp });

    expect(picked.box.visits.find((v) => v.picked).id).toBe(older);
    expect(await linkOf(id)).toEqual([older, 'office']);
    expect([...await callbacks('2042-04-01', '2042-04-30')]).toEqual([[hire, 1]]);
    expect([...await callbacks('2042-04-01', '2042-04-30', score)]).toEqual([[hire, 1]]);
    await sync(id);
    expect(await linkOf(id)).toEqual([older, 'office']);

    // A page opened before that pick cannot overwrite it.
    await expect(links.setLink(id, { pick: null, stamp: box.stamp })).rejects.toMatchObject({ status: 409 });
    const cleared = await links.setLink(id, { pick: null, stamp: picked.box.stamp });
    expect(cleared.box.none).toBe(true);
    await sync(id);
    expect(await linkOf(id)).toEqual([null, 'cleared']);
    expect([...await callbacks('2042-04-01', '2042-04-30', score)]).toEqual([[owner, 1]]);
  });

  test('none of them is final: a hire\'s newer visit is not guessed after the office said no', async () => {
    const c = await customer();
    await visit(c, '2043-03-20');
    const id = await reservice(c, '2043-04-01', { status: 'completed' });
    const { box } = await links.readBox(id);
    await links.setLink(id, { pick: null, stamp: box.stamp });

    expect([...await callbacks('2043-04-01', '2043-04-30')]).toEqual([[owner, 1]]);
  });

  test('the office can only pick a visit that fits', async () => {
    const c = await customer();
    await visit(c, '2041-03-20');
    const lawn = await visit(c, '2041-03-21', { service_type: 'Lawn Fertilization' });
    const someoneElses = await visit(await customer(), '2041-03-20');
    const id = await reservice(c, '2041-04-01');
    const { box } = await links.readBox(id);

    for (const pick of [lawn, someoneElses]) await expect(links.setLink(id, { pick, stamp: box.stamp })).rejects.toMatchObject({ status: 409 });
    await expect(links.setLink(id, { pick: 'x', stamp: box.stamp })).rejects.toMatchObject({ status: 400 });
    await expect(links.setLink(randomUUID(), { pick: null, stamp: box.stamp })).rejects.toMatchObject({ status: 404 });
    expect(await links.readBox(randomUUID())).toBeUndefined();
  });

  test('a visit edited into a re-service is linked, and one edited back is not', async () => {
    const c = await customer();
    const original = await visit(c, '2041-03-20');
    const id = await visit(c, '2041-04-01', { status: 'confirmed' });
    await sync(id);
    expect(await linkOf(id)).toEqual([null, null]);

    await db('scheduled_services').where({ id }).update({ is_callback: true, service_type: 'Pest Control Re-Service' });
    await sync(id);
    expect(await linkOf(id)).toEqual([original, 'automatic']);

    await db('scheduled_services').where({ id }).update({ is_callback: false, service_type: 'Quarterly Pest Control' });
    await sync(id);
    expect(await linkOf(id)).toEqual([null, null]);
  });

  test('a re-service changed from pest to lawn drops the pest visit and finds the lawn one, on every visit of the plan', async () => {
    const c = await customer();
    const pest = await visit(c, '2041-03-20');
    const lawn = await visit(c, '2041-03-21', { service_type: 'Lawn Fertilization' });
    const first = await reservice(c, '2041-04-01');
    const second = await reservice(c, '2041-04-08', { recurring_parent_id: first });
    await sync(first, { wholePlan: true });
    expect([await linkOf(first), await linkOf(second)]).toEqual([[pest, 'automatic'], [pest, 'automatic']]);

    await db('scheduled_services').whereIn('id', [first, second]).update({ service_type: 'Lawn Care Re-Service' });
    await sync(first, { wholePlan: true });
    expect([await linkOf(first), await linkOf(second)]).toEqual([[lawn, 'automatic'], [lawn, 'automatic']]);
  });

  test('blank when it was booked, set when it is finished; a link outlives a move past 60 days', async () => {
    const c = await customer();
    const original = await visit(c, '2041-03-20', { status: 'confirmed' });
    const id = await reservice(c, '2041-04-01');
    await sync(id);
    expect(await linkOf(id)).toEqual([null, null]);

    await db('scheduled_services').where({ id: original }).update({ status: 'completed' });
    await finish(await db('scheduled_services').where({ id: original }).first());
    await sync(id);
    expect(await linkOf(id)).toEqual([original, 'automatic']);

    await db('scheduled_services').where({ id }).update({ scheduled_date: '2041-07-01' });
    await sync(id);
    expect(await linkOf(id)).toEqual([original, 'automatic']);
  });

  test('the linked visit is cancelled or deleted: the link goes, and the credit falls back to the visit before it', async () => {
    const c = await customer();
    await visit(c, '2044-03-01');
    const gone = await visit(c, '2044-03-20', { technician_id: owner });
    const id = await reservice(c, '2044-04-01', { status: 'completed' });
    const { box } = await links.readBox(id);
    await links.setLink(id, { pick: gone, stamp: box.stamp });
    expect([...await callbacks('2044-04-01', '2044-04-30')]).toEqual([[owner, 1]]);

    await db('scheduled_services').where({ id: gone }).update({ status: 'cancelled' });
    expect([...await callbacks('2044-04-01', '2044-04-30')]).toEqual([[hire, 1]]);

    await db('service_records').where({ scheduled_service_id: gone }).del();
    await db('scheduled_services').where({ id: gone }).del();
    expect((await linkOf(id))[0]).toBeNull();
    await sync(id);
    expect((await linkOf(id))[1]).toBe('automatic');
  });

  test('two customers merged: the link holds; the merge undone: it comes apart', async () => {
    const [kept, merged] = [await customer(), await customer()];
    const original = await visit(merged, '2041-03-20');
    const id = await reservice(merged, '2041-04-01');
    await sync(id);
    await db('scheduled_services').where({ customer_id: merged }).update({ customer_id: kept });
    await db('service_records').where({ customer_id: merged }).update({ customer_id: kept });
    await sync(id);
    expect(await linkOf(id)).toEqual([original, 'automatic']);

    await db('scheduled_services').where({ id: original }).update({ customer_id: merged });
    await db.transaction((trx) => links.dropLinksAcrossCustomers(trx, [kept, merged]));
    expect(await linkOf(id)).toEqual([null, null]);
  });

  test('a visit someone else is editing never holds up a booking, and a failure never undoes one', async () => {
    const c = await customer();
    const original = await visit(c, '2041-03-20');
    const id = await reservice(c, '2041-04-01');
    const other = await db.transaction();
    await other('scheduled_services').where({ id: original }).forUpdate();
    await sync(id);
    await other.rollback();
    expect(await linkOf(id)).toEqual([null, null]);

    const note = `kept ${randomUUID()}`;
    await db.transaction(async (trx) => {
      await trx('scheduled_services').where({ id }).update({ notes: note });
      await links.syncReserviceLinks(trx, 'not-a-uuid');                       // Postgres refuses the query
      await trx('scheduled_services').where({ id }).update({ status: 'confirmed' });
    });
    expect((await db('scheduled_services').where({ id }).first('notes')).notes).toBe(note);
  });
});
