/**
 * Which of a customer's same-day jobs share one invoice (services/linked-day-jobs.js), through the real routers, real
 * staff tokens and migrated PostgreSQL. Synthetic records only; deleted in afterAll.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.setTimeout(60000);

const SKIP = !process.env.DATABASE_URL;
const describeOrSkip = SKIP ? describe.skip : describe;
const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');
const { randomUUID } = require('node:crypto');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { linkedSet, loadDays } = require('../services/linked-day-jobs');
const { visitsOf } = require('../services/linked-visit');

const job = (id, start, end, over = {}) => ({ id, start, end, technician_id: 't1', route_order: null, ownInvoice: null, choice: null, ...over });
const linked = (jobs, others = []) => [...linkedSet(jobs, others)].sort();

describe('which jobs link', () => {
  test('back to back links; more than an hour apart does not', () => {
    expect(linked([job('a', '08:00', '09:00'), job('b', '09:00', '10:00'), job('c', '14:00', '15:00')])).toEqual(['a', 'b']);
    expect(linked([job('a', '08:00', '09:00'), job('b', '10:00', '11:00')])).toEqual(['a', 'b']);
    expect(linked([job('a', '08:00', '09:00'), job('b', '10:01', '11:00')])).toEqual([]);
  });

  test("another customer's job in between keeps them apart, on that technician's route only", () => {
    const pair = [job('a', '08:00', '09:00'), job('b', '10:00', '11:00')];
    expect(linked(pair, [job('x', '09:00', '10:00')])).toEqual([]);
    expect(linked(pair, [job('x', '09:00', '10:00', { technician_id: 't2' })])).toEqual(['a', 'b']);
    expect(linked(pair, [job('x', '07:00', '08:00'), job('y', '12:00', '13:00')])).toEqual(['a', 'b']);
  });

  test('a shared start time is settled by the route order; unknown order stays apart', () => {
    const pair = [job('a', '08:00', '09:00', { route_order: 1 }), job('b', '09:00', '10:00', { route_order: 2 })];
    expect(linked(pair, [job('x', '09:00', '10:00', { route_order: 3 })])).toEqual(['a', 'b']);
    expect(linked(pair, [job('x', '09:00', '10:00')])).toEqual([]);
  });

  test("a second technician's job does not hide another customer in between", () => {
    const day = [job('a', '08:00', '09:00'), job('b', '09:00', '10:00', { technician_id: 't2' }), job('c', '10:00', '11:00')];
    expect(linked(day)).toEqual(['a', 'b', 'c']);
    expect(linked(day, [job('x', '09:00', '10:00')])).toEqual(['a', 'b']);
  });

  test('jobs booked after a hand-made set join it only when they run back to back with it', () => {
    const pair = [job('a', '08:00', '09:00', { choice: true }), job('b', '09:00', '10:00', { choice: true })];
    expect(linked([...pair, job('c', '14:00', '15:00'), job('d', '15:00', '16:00'), job('e', '16:00', '17:00')])).toEqual(['a', 'b']);
    expect(linked([...pair, job('c', '10:00', '11:00')])).toEqual(['a', 'b', 'c']);
    const later = [job('d', '14:00', '15:00'), job('e', '15:00', '16:00'), job('f', '16:00', '17:00'), job('g', '17:00', '18:00')];
    expect(linked([...pair, job('c', '10:00', '11:00'), ...later])).toEqual(['a', 'b', 'c']);
  });

  test('a saved Link on a job that now bills on its own does not stop a later pair from linking', () => {
    const old = [job('a', '08:00', '09:00', { choice: true, ownInvoice: 'Invoiced' }), job('b', '09:00', '10:00', { choice: true, ownInvoice: 'Invoiced' })];
    expect(linked([...old, job('c', '14:00', '15:00'), job('d', '15:00', '16:00')])).toEqual(['c', 'd']);
  });

  test('jobs the office left out do not keep a later pair from linking', () => {
    const left = [job('a', '08:00', '09:00', { choice: false }), job('b', '09:00', '10:00', { choice: false })];
    expect(linked([...left, job('c', '14:00', '15:00'), job('d', '15:00', '16:00')])).toEqual(['c', 'd']);
  });

  test('two technicians at once link; the longest run wins; a job with no time never links by itself', () => {
    expect(linked([job('a', '09:00', '10:00'), job('b', '09:00', '10:00', { technician_id: 't2' })])).toEqual(['a', 'b']);
    const day = [job('a', '08:00', '09:00'), job('b', '09:00', '10:00'), job('c', '13:00', '14:00'), job('d', '14:00', '15:00'), job('e', '15:00', '16:00')];
    expect(linked(day)).toEqual(['c', 'd', 'e']);
    expect(linked([job('a', '08:00', '09:00'), job('b', null, null)])).toEqual([]);
  });

  test("the office's answer beats the automatic one, never for a job on its own invoice", () => {
    const day = (over) => [job('a', '08:00', '09:00', { choice: true }), job('b', '09:00', '10:00', over), job('c', '14:00', '15:00', { choice: true })];
    expect(linked(day({ choice: false }))).toEqual(['a', 'c']);
    expect(linked(day())).toEqual(['a', 'b', 'c']);
    expect(linked(day({ choice: true, ownInvoice: 'Annual prepay' }))).toEqual(['a', 'c']);
  });
});

// Owner 2026-12-30, linked-visit.js: which jobs are one visit, whatever shares an invoice.
describe('which jobs are one visit', () => {
  const visit = (id, start, over = {}) => ({ id, window_start: start, scheduled_date: '2027-01-13', customer_id: 'c', property_id: 'home', technician_id: 't1', ...over });
  const visits = (jobs, onInvoice = []) => visitsOf(jobs, new Set(onInvoice)).map((ids) => [...ids].sort().join('')).sort();

  test('one home and technician, starting within two hours; two homes, technicians or an unsaved home are not', () => {
    expect(visits([visit('a', '08:00'), visit('b', '10:00')])).toEqual(['ab']);
    expect(visits([visit('a', '08:00'), visit('b', '10:01')])).toEqual([]);
    for (const over of [{ property_id: 'rental' }, { technician_id: 't2' }, { property_id: null }, { visit_id: 'old group' }]) {
      expect(visits([visit('a', '08:00'), visit('b', '09:00', over)])).toEqual([]);
    }
    expect(visits([visit('a', '08:00', { property_id: null }), visit('b', '09:00', { property_id: null })])).toEqual([]);
  });

  test('jobs on one invoice are one visit at their own home only', () => {
    const jobs = [visit('a', '08:00'), visit('b', '11:00'), visit('c', '12:00', { property_id: 'rental' })];
    expect(visits(jobs, ['a', 'b', 'c'])).toEqual(['ab']);
  });

  test("the invoice answer goes along with a tap's own jobs, never with what a close-out saved by itself", () => {
    const { applyInvoiceAnswers } = require('../services/linked-visit');
    const at = new Date();
    const choices = (by) => {
      const jobs = ['a', 'b'].map((id) => ({ id, said_invoice: true, said_by: by, said_at: at, said_here: false }));
      applyInvoiceAnswers(jobs);
      return jobs.map((job) => job.choice);
    };
    expect([choices('office'), choices(null)]).toEqual([[true, true], [null, null]]);
  });

  test("the office's Link joins any home, technician or hour, and brings along what goes with them; Unlink takes one out", () => {
    const far = visit('c', '15:00', { property_id: 'rental', technician_id: 't2', visit_group: 'g1' });
    expect(visits([visit('a', '08:00', { visit_group: 'g1' }), visit('b', '09:00'), far])).toEqual(['abc']);
    expect(visits([visit('a', '08:00'), visit('b', '09:00', { unlinked: true }), visit('d', '09:30')], ['a', 'b', 'd'])).toEqual(['ad']);
    expect(visits([visit('a', '08:00'), visit('b', '09:00', { unlinked: true })])).toEqual([]);
    const pairs = [visit('a', '06:00', { visit_group: 'g1' }), visit('b', '09:00', { visit_group: 'g1' }), visit('c', '12:00', { visit_group: 'g2' }), visit('d', '15:00', { visit_group: 'g2' })];
    expect(visits(pairs)).toEqual(['ab', 'cd']);
    expect(visits(pairs.slice(1))).toEqual(['cd']);
  });
});

describeOrSkip('the Same-day jobs box', () => {
  const priorGate = process.env.GATE_LINKED_JOBS_ONE_INVOICE;
  const day = (offset) => etDateString(addETDays(new Date(), offset));
  const today = day(0);
  const staff = {};
  const ids = { customer: randomUUID(), other: randomUUID(), home1: randomUUID(), home2: randomUUID(), a: randomUUID(), b: randomUUID(), c: randomUUID(), x: randomUUID() };
  let db; let server; let baseUrl;

  async function call(who, path, body) {
    const token = jwt.sign({ technicianId: staff[who].id, type: 'access', tokenVersion: 1 }, process.env.JWT_SECRET);
    const res = await fetch(`${baseUrl}/api/admin/schedule${path}`, {
      method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() };
  }
  const box = async (who = 'office', id = ids.a) => (await call(who, `/${id}/same-day-jobs`)).body.box;
  const seenBy = async (from) => (await box('office', from))?.stamp || 'none';
  const link = async (who, jobId, on, from = ids.a) => call(who, `/${from}/same-day-jobs`, { jobId, linked: on, stamp: await seenBy(from) });
  const names = { [ids.a]: 'a', [ids.b]: 'b', [ids.c]: 'c' };
  const onInvoice = (found) => found.jobs.filter((j) => j.sharesInvoice).map((j) => names[j.id]).join('');

  beforeAll(async () => {
    db = require('../models/db');
    const app = express();
    app.use(express.json());
    app.use('/api/admin/schedule/:visitId/same-day-jobs', require('../routes/admin-same-day-jobs'));
    app.use('/api/admin/schedule', require('../routes/admin-schedule'));
    app.use((err, req, res, next) => res.status(500).json({ error: String(err && err.message) }));
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    for (const [name, role] of [['office', 'admin'], ['tech', 'technician'], ['otherTech', 'technician']]) {
      [staff[name]] = await db('technicians').insert({ name: `Linked Jobs ${name}`, role, employment_status: 'active', auth_token_version: 1 }).returning('*');
    }
    for (const id of [ids.customer, ids.other]) {
      await db('customers').insert({ id, first_name: 'Synthetic', last_name: 'Linked', phone: `+1555${id.slice(0, 7)}`, active: true, billing_mode: 'per_visit' });
    }
    for (const [id, line1] of [[ids.home1, '12 Test Palm Ave'], [ids.home2, '48 Test Shell St']]) {
      await db('customer_properties').insert({ id, customer_id: ids.customer, address_line1: line1, city: 'Bradenton', state: 'FL', zip: '34208', active: true, is_primary: id === ids.home1 });
    }
  });

  beforeEach(async () => {
    process.env.GATE_LINKED_JOBS_ONE_INVOICE = 'true';
    const visit = { customer_id: ids.customer, technician_id: staff.tech.id, scheduled_date: today, service_type: 'Quarterly Pest Control', status: 'confirmed', estimated_price: 100 };
    await db('scheduled_services').insert([
      { ...visit, id: ids.a, property_id: ids.home1, window_start: '08:00', window_end: '09:00', route_order: 1 },
      { ...visit, id: ids.b, property_id: ids.home2, window_start: '09:00', window_end: '10:00', route_order: 2, estimated_price: 50.5 },
      { ...visit, id: ids.c, property_id: ids.home1, window_start: '14:00', window_end: '15:00', route_order: 4, estimated_price: 40 },
      { ...visit, id: ids.x, customer_id: ids.other, window_start: '11:00', window_end: '12:00', route_order: 3 },
    ]);
  });
  afterEach(async () => {
    const jobs = [ids.a, ids.b, ids.c];
    await db('visit_billing_dispositions').whereIn('scheduled_service_id', jobs).del();
    await db('linked_day_groups').where({ customer_id: ids.customer }).del();
    await db('invoices').where({ customer_id: ids.customer }).del();
    await db('service_records').whereIn('scheduled_service_id', jobs).del();
    await db('scheduled_services').whereIn('customer_id', [ids.customer, ids.other]).del();
    await db('customers').where({ id: ids.customer }).update({ billing_mode: 'per_visit' });
    if (priorGate === undefined) delete process.env.GATE_LINKED_JOBS_ONE_INVOICE; else process.env.GATE_LINKED_JOBS_ONE_INVOICE = priorGate;
  });
  afterAll(async () => {
    if (server) await new Promise((r) => server.close(r));
    if (!db) return;
    await db('customer_properties').where({ customer_id: ids.customer }).del();
    await db('customers').whereIn('id', [ids.customer, ids.other]).del();
    await db('technicians').whereIn('id', Object.values(staff).map((s) => s.id)).del();
    await db.destroy();
  });

  test('the box, its total and the day list tag; gate off shows neither', async () => {
    const found = await box();
    expect(onInvoice(found)).toBe('ab');
    expect(found).toMatchObject({ count: 2, total: 150.5 });
    expect(found.jobs[0]).toMatchObject({ start: '08:00', title: '12 Test Palm Ave', sub: 'Quarterly Pest Control', price: 100, canChange: true });
    const tagged = async () => (await call('office', `?date=${today}`)).body.services.filter((s) => s.linkedJobs).map((s) => names[s.id]).sort().join('');
    expect(await tagged()).toBe('ab');
    process.env.GATE_LINKED_JOBS_ONE_INVOICE = 'false';
    expect(await box()).toBeNull();
    expect(await tagged()).toBe('');
  });

  test('the office links and unlinks; the choice survives a move within the day, and a Link holds once both jobs are on another day', async () => {
    expect(onInvoice((await link('office', ids.c, true)).body.box)).toBe('abc');
    expect(onInvoice((await link('office', ids.b, false)).body.box)).toBe('ac');
    await db('scheduled_services').where({ id: ids.c }).update({ window_start: '16:00', window_end: '17:00' });
    expect(onInvoice(await box())).toBe('ac');
    await db('scheduled_services').where({ id: ids.c }).update({ scheduled_date: day(1), window_start: '09:00', window_end: '10:00' });
    expect((await box()).count).toBe(0);
    await db('scheduled_services').where({ id: ids.a }).update({ scheduled_date: day(1), window_start: '15:00', window_end: '16:00' });
    expect(onInvoice(await box('office', ids.a))).toBe('ca'); // both there again: the office's Link holds
  });

  test('a job with no end time runs for its own length', async () => {
    await db('scheduled_services').where({ id: ids.x }).update({ window_start: '06:00', window_end: '07:00' });
    await db('scheduled_services').where({ id: ids.a }).update({ window_end: null, estimated_duration_minutes: 90 });
    await db('scheduled_services').where({ id: ids.b }).update({ window_start: '10:30', window_end: '11:30' });
    expect(onInvoice(await box())).toBe('ab');
  });

  test('with nothing linked, Link joins the job to the opened one', async () => {
    await link('office', ids.b, false);
    const apart = await box();
    expect(apart.jobs.map((j) => j.canChange)).toEqual([false, true, true]);
    expect(onInvoice((await link('office', ids.c, true)).body.box)).toBe('ac');
  });

  test('a technician reads the box and cannot change it; another technician sees no visit', async () => {
    const seen = await box('tech');
    expect(onInvoice(seen)).toBe('ab');
    expect(seen.jobs.some((j) => j.canChange)).toBe(false);
    expect((await link('tech', ids.c, true)).status).toBe(403);
    expect(onInvoice(await box())).toBe('ab');
    expect((await call('otherTech', `/${ids.a}/same-day-jobs`)).status).toBe(404);
  });

  test("another technician's job is counted but never shown, and hides the total", async () => {
    await link('office', ids.c, true);
    await db('scheduled_services').where({ id: ids.b }).update({ technician_id: staff.otherTech.id });
    const seen = await box('tech');
    expect(seen.jobs.map((j) => names[j.id])).toEqual(['a', 'c']);
    expect(seen).toMatchObject({ count: 3, total: null });
    expect(JSON.stringify(seen)).not.toContain('48 Test Shell St');
    expect(await box('otherTech', ids.b)).toBeNull();
    expect((await box()).total).toBe(190.5);
  });

  test('a Link left over from a set that ended does not rejoin the next one', async () => {
    await link('office', ids.b, false);
    await link('office', ids.c, true);
    expect((await link('office', ids.a, false)).body.box.count).toBe(0);
    expect(onInvoice((await link('office', ids.b, true, ids.a)).body.box)).toBe('ab');
  });

  test('Link from a job the office had left out joins only those two', async () => {
    await link('office', ids.b, false);
    expect(onInvoice((await link('office', ids.c, true, ids.b)).body.box)).toBe('bc');
  });

  test('a hand-made set survives a move later that day', async () => {
    expect(onInvoice((await link('office', ids.c, true)).body.box)).toBe('abc');
    await db('scheduled_services').where({ id: ids.b }).update({ window_start: '17:00', window_end: '18:00' });
    expect(onInvoice(await box())).toBe('acb');
  });

  test('a job closed with nothing done, or marked free, adds nothing; one with no price hides the total', async () => {
    await db('service_records').insert({ customer_id: ids.customer, scheduled_service_id: ids.a, technician_id: staff.tech.id, service_date: today, service_type: 'Quarterly Pest Control', status: 'completed', structured_notes: JSON.stringify({ visitOutcome: 'incomplete' }) });
    await db('scheduled_services').where({ id: ids.a }).update({ status: 'completed' });
    expect(await box()).toMatchObject({ count: 0 }); // closed without being held: it already went out by itself
    const [group] = await db('linked_day_groups').insert({ customer_id: ids.customer, service_date: today }).returning('id');
    await db('linked_day_jobs').insert({ scheduled_service_id: ids.a, group_id: group.id, idempotency_key: 'k', request_hash: 'h' });
    expect(await box()).toMatchObject({ total: 50.5 });
    await db('visit_billing_dispositions').insert({ scheduled_service_id: ids.b, disposition: 'intentionally_free' });
    expect(await box()).toMatchObject({ total: 0 });
    await db('visit_billing_dispositions').where({ scheduled_service_id: ids.b }).del();
    await db('scheduled_services').where({ id: ids.b }).update({ estimated_price: null });
    const found = await box();
    expect(found.total).toBeNull();
    expect(found.jobs[1]).toMatchObject({ price: null, ownInvoice: null });
  });

  test('once the group is on its way out the box shows what went, and nothing can change', async () => {
    const [group] = await db('linked_day_groups').insert({ customer_id: ids.customer, service_date: today, status: 'sent' }).returning('id');
    await db('scheduled_services').whereIn('id', [ids.a, ids.b]).update({ status: 'completed' });
    await db('linked_day_jobs').insert([ids.a, ids.b].map((id, i) => ({ scheduled_service_id: id, group_id: group.id, idempotency_key: id, request_hash: 'h', state: 'sent', amount: i ? null : 100 })));
    const found = await box();
    expect(onInvoice(found)).toBe('ab');
    expect(found).toMatchObject({ count: 2, total: 100 });
    expect(found.jobs.some((j) => j.canChange)).toBe(false);
    expect(await link('office', ids.c, true)).toMatchObject({ status: 409, body: { error: 'These jobs were already sent.' } });
  });

  test('Send is for the office only, and only with something finished to send', async () => {
    const stamp = await seenBy(ids.a);
    expect((await call('tech', `/${ids.a}/same-day-jobs/send`, { stamp })).status).toBe(403);
    expect((await call('office', `/${ids.a}/same-day-jobs/send`, {})).status).toBe(400);
    expect(await call('office', `/${ids.a}/same-day-jobs/send`, { stamp })).toMatchObject({ status: 409 });
    expect(await db('linked_day_groups').where({ customer_id: ids.customer }).first()).toBeUndefined();
  });

  test('money only its own close-out settles keeps a job on its own', async () => {
    await db('scheduled_services').where({ id: ids.a }).update({ pending_setup_fee: 99 });
    expect((await box()).jobs.map((j) => j.ownInvoice)).toEqual(['Own invoice', null, null]);
    await db('scheduled_services').where({ id: ids.a }).update({ pending_setup_fee: null });
    const [estimate] = await db('estimates').insert({ customer_id: ids.customer }).returning('id');
    await db('estimate_card_holds').insert({ estimate_id: estimate.id, scheduled_service_id: ids.b, status: 'held' });
    expect((await box()).jobs.map((j) => j.ownInvoice)).toEqual([null, 'Own invoice', null]);
    await db('estimate_card_holds').where({ estimate_id: estimate.id }).del();
    // Two jobs without a price of their own would each bill the customer's one plan fee.
    await db('customers').where({ id: ids.customer }).update({ billing_mode: 'per_application', per_application_fee: 80 });
    await db('scheduled_services').where({ id: ids.b }).update({ estimated_price: null });
    expect((await box()).jobs.map((j) => j.ownInvoice)).toEqual([null, 'Own invoice', null]);
    await db('scheduled_services').where({ id: ids.b }).update({ estimated_price: 50.5 });
    // A paid inspection's credit is printed on its own receipt.
    const [inspection] = await db('services').insert({ service_key: `fixture_inspection_${ids.b.slice(0, 8)}`, name: 'Fixture inspection', category: 'inspection' }).returning('id');
    await db('scheduled_services').where({ id: ids.b }).update({ service_id: inspection.id });
    expect((await box()).jobs.map((j) => j.ownInvoice)).toEqual([null, 'Own invoice', null]);
    // Also one known only by the name of its service kept on the visit.
    await db('scheduled_services').where({ id: ids.b }).update({ service_id: null, service_key_snapshot: `fixture_inspection_${ids.b.slice(0, 8)}` });
    expect((await box()).jobs.map((j) => j.ownInvoice)).toEqual([null, 'Own invoice', null]);
    await db('scheduled_services').where({ id: ids.b }).update({ service_key_snapshot: null });
    await db('services').where({ id: inspection.id }).del();
    // A callback is free, unless the office asked for an invoice on it: then it bills itself.
    await db('scheduled_services').where({ id: ids.b }).update({ is_callback: true, create_invoice_on_complete: true });
    expect((await box()).jobs.map((j) => j.ownInvoice)).toEqual([null, 'Own invoice', null]);
    await db('scheduled_services').where({ id: ids.b }).update({ create_invoice_on_complete: false });
    expect((await box()).jobs.map((j) => j.ownInvoice)).toEqual([null, null, null]);
    await db('scheduled_services').where({ id: ids.b }).update({ is_callback: false });
    // A card being saved for one appointment, not saved yet.
    await db('appointment_card_requests').insert({ customer_id: ids.customer, scheduled_service_id: ids.b, status: 'pending', token: 'fixture-linked-card' });
    expect((await box()).jobs.map((j) => j.ownInvoice)).toEqual([null, 'Own invoice', null]);
    await db('appointment_card_requests').where({ scheduled_service_id: ids.b }).del();
    // A won commercial proposal bills on its own terms, on a customer still marked residential too.
    const proposal = { enabled: true, buildings: [{ name: 'Hall', services: [{ service: 'Pest control', frequency: 'monthly', price: 50 }] }] };
    await db('estimates').where({ id: estimate.id }).update({ status: 'accepted', estimate_data: JSON.stringify({ proposal }) });
    await db('scheduled_services').where({ id: ids.c }).update({ source_estimate_id: estimate.id });
    expect((await box()).jobs.map((j) => j.ownInvoice)).toEqual([null, null, 'Own invoice']);
    await db('scheduled_services').where({ id: ids.c }).update({ source_estimate_id: null });
    await db('estimates').where({ id: estimate.id }).del();
  });

  test("a new caller's stop in between keeps two jobs apart, and a business address bills on its own", async () => {
    await db('scheduled_services').where({ id: ids.b }).update({ window_start: '10:00', window_end: '11:00' });
    expect(onInvoice(await box())).toBe('ab');
    await db('scheduled_services').where({ id: ids.x }).update({ customer_id: null, window_start: '09:00', window_end: '10:00' });
    expect(onInvoice(await box())).toBe('');
    await db('scheduled_services').where({ id: ids.x }).update({ customer_id: ids.other });
    await db('customer_properties').where({ id: ids.home2 }).update({ property_type: 'Commercial' });
    expect((await box()).jobs.map((j) => j.ownInvoice)).toEqual([null, 'Own invoice', null]);
    await db('customer_properties').where({ id: ids.home2 }).update({ property_type: null });
  });

  test('a Link from a list that has changed since is refused; an online slot hold is not a stop; an estimate names the home', async () => {
    const stamp = await seenBy(ids.a);
    await link('office', ids.b, false);
    expect((await call('office', `/${ids.a}/same-day-jobs`, { jobId: ids.c, linked: true, stamp })).status).toBe(409);
    expect((await call('office', `/${ids.a}/same-day-jobs`, { jobId: ids.c, linked: true })).status).toBe(400);
    expect((await box()).count).toBe(0);
    await db('linked_day_choices').whereIn('scheduled_service_id', [ids.a, ids.b, ids.c]).del();
    await db('scheduled_services').where({ id: ids.x }).update({ customer_id: null, window_start: '09:00', window_end: '10:00', route_order: 2, reservation_expires_at: new Date(Date.now() + 600000) });
    expect(onInvoice(await box())).toBe('ab');
    const [estimate] = await db('estimates').insert({ customer_id: ids.customer, address: '77 Estimate Way, Apt 4, Bradenton, FL 34208' }).returning('id');
    await db('scheduled_services').where({ id: ids.b }).update({ property_id: null, source_estimate_id: estimate.id });
    expect((await box()).jobs[1].title).toMatch(/^77 Estimate Way\b.*\b4$/); // the unit too
    await db('scheduled_services').where({ id: ids.b }).del();
    await db('scheduled_services').where({ id: ids.x }).del();
    await db('estimates').where({ id: estimate.id }).del();
  });

  test('a part prepayment bills on its own, a full one and a free callback count nothing, and the visit address wins', async () => {
    await db('scheduled_services').where({ id: ids.a }).update({ prepaid_amount: 20, prepaid_method: 'cash', service_address_line1: '9 Stamped Ct', service_address_line2: 'Unit 4' });
    await db('scheduled_services').where({ id: ids.b }).update({ prepaid_amount: 50.5, prepaid_method: 'cash' });
    const found = await box();
    expect(found.jobs.map((j) => [j.price, j.ownInvoice])).toEqual([[null, 'Own invoice'], [0, null], [40, null]]);
    expect(found.jobs[0].title).toBe('9 Stamped Ct Unit 4');
    await db('scheduled_services').where({ id: ids.c }).update({ is_callback: true, estimated_price: null });
    expect((await box()).jobs[2].price).toBe(0);
  });

  test('an invoice linked only through the service record, or that covers the job, keeps it on its own', async () => {
    const invoice = { customer_id: ids.customer, invoice_number: `R-${ids.b.slice(0, 8)}`, token: ids.c, status: 'sent', subtotal: 50.5, total: 50.5, line_items: '[]' };
    const [record] = await db('service_records').insert({ customer_id: ids.customer, scheduled_service_id: ids.b, technician_id: staff.tech.id, service_date: today, service_type: 'Quarterly Pest Control', status: 'completed' }).returning('id');
    const [bill] = await db('invoices').insert({ ...invoice, service_record_id: record.id }).returning('id');
    await db('visit_billing_dispositions').insert({ scheduled_service_id: ids.c, disposition: 'billed_elsewhere', invoice_id: bill.id });
    expect((await box()).jobs.map((j) => j.ownInvoice)).toEqual([null, 'Invoiced', 'Invoiced']);
    await db('invoices').where({ id: bill.id }).update({ status: 'refunded' });
    expect((await box()).jobs.map((j) => j.ownInvoice)).toEqual([null, 'Invoiced', 'Invoiced']);
    await db('invoices').where({ id: bill.id }).update({ status: 'void' });
    expect((await box()).jobs.map((j) => j.ownInvoice)).toEqual([null, null, null]);
  });

  test('annual prepay, blank billing, another payer and an invoiced job stay on their own', async () => {
    for (const [mode, says] of [['annual_prepay', 'Annual prepay'], [null, 'Own invoice']]) {
      await db('customers').where({ id: ids.customer }).update({ billing_mode: mode });
      const found = await box();
      expect(found.count).toBe(0);
      expect(found.jobs.every((j) => j.ownInvoice === says && !j.linked && j.price === null)).toBe(true);
      expect(found.visit).toBeNull();
    }
    await db('customers').where({ id: ids.customer }).update({ billing_mode: 'per_visit' });
    await db('invoices').insert({ customer_id: ids.customer, scheduled_service_id: ids.b, invoice_number: `T-${ids.b.slice(0, 8)}`, token: ids.b, status: 'draft', subtotal: 50.5, total: 50.5, line_items: '[]' });
    const found = await box();
    expect(found.jobs[1]).toMatchObject({ ownInvoice: 'Invoiced', sharesInvoice: false });
    expect(found.count).toBe(0);
    await db('invoices').where({ scheduled_service_id: ids.b }).del();
  });

  // Owner 2026-12-30: linked jobs are one visit, and every job can be unlinked, prepaid too.
  describe('one visit', () => {
    const together = (found) => found.jobs.filter((j) => j.linked).map((j) => names[j.id]).sort().join('');
    const tagged = async () => (await call('office', `?date=${today}`)).body.services.filter((s) => s.linkedJobs).map((s) => names[s.id]).sort().join('');
    const move = (id, over) => db('scheduled_services').where({ id }).update(over);
    // a (home 1, 8 AM) and c (home 1, 9 AM), billed as `mode`; b is at another home at 1 PM.
    const pair = async (mode) => {
      await db('customers').where({ id: ids.customer }).update({ billing_mode: mode });
      await move(ids.c, { window_start: '09:00', window_end: '10:00' });
      await move(ids.b, { window_start: '13:00', window_end: '14:00' });
    };

    test.each([['annual_prepay', 'Prepaid'], [null, 'Billed separately']])('jobs billed as %s are linked, say how they bill, and unlink and link again without touching an invoice', async (mode, bills) => {
      await pair(mode);
      const found = await box();
      expect([together(found), found.visit, found.count]).toEqual(['ac', { count: 2, bills }, 0]);
      expect(found.jobs.map((j) => j.canChange)).toEqual([true, true, true]);
      expect(await tagged()).toBe('ac');
      const apart = (await link('office', ids.c, false)).body.box;
      expect([together(apart), apart.visit, apart.count]).toEqual(['', null, 0]);
      expect(await tagged()).toBe('');
      const again = (await link('office', ids.c, true)).body.box;
      expect([together(again), again.visit, again.count]).toEqual(['ac', { count: 2, bills }, 0]);
    });

    test('a job someone else pays for is linked with its neighbor and stays off the shared invoice', async () => {
      await pair('per_visit');
      const [payer] = await db('payers').insert({ display_name: 'Synthetic Payer' }).returning('id');
      await move(ids.c, { payer_id: payer.id });
      await move(ids.b, { window_start: '09:00', window_end: '10:00', route_order: 2 });
      const found = await box();
      expect([together(found), onInvoice(found), found.visit]).toEqual(['abc', 'ab', { count: 2, bills: null }]);
      const apart = (await link('office', ids.c, false)).body.box;
      expect([together(apart), onInvoice(apart), apart.count]).toEqual(['ab', 'ab', 2]);
      await move(ids.c, { payer_id: null });
      await db('payers').where({ id: payer.id }).del();
      expect(onInvoice(await box())).toBe('ab'); // unlinked: it stays off the invoice when it starts to bill the customer
    });

    test('Unlink takes one of three out of the visit and the invoice; the other two stay on both', async () => {
      await move(ids.b, { property_id: ids.home1 });
      await move(ids.c, { window_start: '10:00', window_end: '11:00' });
      const all = await box();
      expect([together(all), onInvoice(all), all.visit]).toEqual(['abc', 'abc', null]); // the invoice line says it all
      const two = (await link('office', ids.b, false)).body.box;
      expect([together(two), onInvoice(two), two.visit]).toEqual(['ac', 'ac', null]);
    });

    test('two homes share an invoice and are no visit, until the office links them', async () => {
      const [found] = await loadDays(db, [today], ids.customer);
      expect([found.linked.size, found.visits]).toEqual([2, []]);
      await link('office', ids.b, false);
      await link('office', ids.b, true);
      const [linkedByHand] = await loadDays(db, [today], ids.customer);
      expect(linkedByHand.visits).toEqual([new Set([ids.a, ids.b])]);
    });

    test.each([['annual_prepay'], ['per_visit']])('unlinked jobs (%s) stay unlinked wherever they are moved, by any screen', async (mode) => {
      await pair(mode);
      await link('office', ids.c, false);
      for (const offset of [1, 5]) {
        await db('scheduled_services').whereIn('id', [ids.a, ids.c]).update({ scheduled_date: day(offset) });
        const found = await box();
        expect([together(found), onInvoice(found)]).toEqual(['', '']);
      }
    });

    test('a hand-made pair stays linked when both move, also hours apart; one moved alone links with nobody by it', async () => {
      await move(ids.b, { status: 'cancelled' });
      expect(together((await link('office', ids.c, true)).body.box)).toBe('ac');
      await db('scheduled_services').whereIn('id', [ids.a, ids.c]).update({ scheduled_date: day(3) });
      const moved = await box();
      expect([together(moved), onInvoice(moved)]).toEqual(['ac', 'ac']);
      await move(ids.b, { status: 'confirmed', scheduled_date: day(4) });
      await move(ids.c, { scheduled_date: day(4), window_start: '16:00', window_end: '17:00' });
      expect(together(await box('office', ids.b))).toBe('');
    });

    test('two pairs linked by hand stay two visits, and one that was taken apart does not join the next', async () => {
      await db('customers').where({ id: ids.customer }).update({ billing_mode: 'annual_prepay' });
      const e = randomUUID();
      const at = (hour) => ({ window_start: `${hour}:00`, window_end: `${hour + 1}:00` });
      await move(ids.a, at(10)); await move(ids.b, at(13)); await move(ids.c, at(16));
      const { id, track_view_token, reschedule_token, idempotency_key, ...row } = await db('scheduled_services').where({ id: ids.c }).first();
      await db('scheduled_services').insert({ ...row, id: e, ...at(19) });
      const visits = async () => (await loadDays(db, [today], ids.customer))[0].visits.map((v) => [...v].sort());
      await link('office', ids.b, true);
      await link('office', e, true, ids.c);
      expect((await visits()).sort()).toEqual([[ids.a, ids.b].sort(), [ids.c, e].sort()].sort());
      await link('office', ids.b, false);
      expect(await visits()).toEqual([[ids.c, e].sort()]);
      await link('office', e, false, ids.c);
      await link('office', e, true, ids.c);
      expect(await visits()).toEqual([[ids.c, e].sort()]);
    });

    test('an Unlink of another job keeps the answer of one whose partner is still on another day', async () => {
      await pair('per_visit');
      const [payer] = await db('payers').insert({ display_name: 'Synthetic Payer' }).returning('id');
      await move(ids.c, { payer_id: payer.id, scheduled_date: day(1) });
      expect(onInvoice((await link('office', ids.b, true)).body.box)).toBe('ab');
      await move(ids.a, { scheduled_date: day(1) });
      expect(together(await box())).toBe('ac');
      const saved = () => db('linked_day_choices').where({ scheduled_service_id: ids.a }).first();
      const before = await saved();
      expect(together((await link('office', ids.c, false)).body.box)).toBe('');
      expect(await saved()).toEqual(before);
      await move(ids.b, { scheduled_date: day(1) });
      expect(onInvoice(await box())).toBe('ab');
      await move(ids.c, { payer_id: null });
      await db('payers').where({ id: payer.id }).del();
    });

    test('so does an Unlink on another invoice of that day', async () => {
      await pair('per_visit');
      const e = randomUUID();
      const { id, track_view_token, reschedule_token, idempotency_key, ...row } = await db('scheduled_services').where({ id: ids.c }).first();
      await db('scheduled_services').insert({ ...row, id: e, scheduled_date: day(1), window_start: '16:00', window_end: '17:00' });
      await move(ids.c, { scheduled_date: day(1), window_start: '15:00', window_end: '16:00' });
      expect(onInvoice((await link('office', ids.b, true)).body.box)).toBe('ab');
      await move(ids.a, { scheduled_date: day(1) });
      const saved = () => db('linked_day_choices').where({ scheduled_service_id: ids.a }).first();
      const before = await saved();
      expect((await box()).count).toBe(2);
      expect((await link('office', e, false)).body.box.count).toBe(0);
      expect(await saved()).toEqual(before);
      await move(ids.b, { scheduled_date: day(1) });
      expect(onInvoice(await box())).toBe('ab');
    });

    test("a technician's own two separate jobs never show another technician's pair as the bottom line", async () => {
      await db('customers').where({ id: ids.customer }).update({ billing_mode: 'annual_prepay' });
      const { id, track_view_token, reschedule_token, idempotency_key, ...row } = await db('scheduled_services').where({ id: ids.c }).first();
      const theirs = { ...row, technician_id: staff.otherTech.id };
      await db('scheduled_services').insert([{ ...theirs, id: randomUUID(), window_start: '10:00', window_end: '11:00' }, { ...theirs, id: randomUUID(), window_start: '11:00', window_end: '12:00' }]);
      await move(ids.b, { property_id: ids.home1, window_start: '18:00', window_end: '19:00' });
      const seen = await box('tech');
      expect([seen.jobs.length, together(seen), seen.visit]).toEqual([3, '', null]);
      expect((await box()).visit).toEqual({ count: 2, bills: 'Prepaid' });
    });

    // A made-up job like c, by itself unless `over` puts it beside another.
    const another = async (over) => {
      const { id, track_view_token, reschedule_token, idempotency_key, ...row } = await db('scheduled_services').where({ id: ids.c }).first();
      const [made] = await db('scheduled_services').insert({ ...row, id: randomUUID(), ...over }).returning('id');
      return made.id;
    };
    const visitsOn = async (date) => (await loadDays(db, [date], ids.customer))[0].visits.map((v) => [...v].sort());

    test('Link from a job that bills on its own joins its visit, never the invoice two others share', async () => {
      const [payer] = await db('payers').insert({ display_name: 'Synthetic Payer' }).returning('id');
      const e = await another({ window_start: '18:00', window_end: '19:00' });
      await move(ids.c, { payer_id: payer.id });
      expect(onInvoice(await box('office', ids.c))).toBe('ab');
      const found = (await link('office', e, true, ids.c)).body.box;
      expect([onInvoice(found), found.count, found.jobs.find((j) => j.id === e).sharesInvoice]).toEqual(['ab', 2, false]);
      expect(await visitsOn(today)).toEqual([[ids.c, e].sort()]);
      await move(ids.c, { payer_id: null });
      await db('payers').where({ id: payer.id }).del();
    });

    test('a job linked to one of two homes on one invoice joins that home only; unlinked again, the two homes are still two visits', async () => {
      expect([onInvoice(await box()), await visitsOn(today)]).toEqual(['ab', []]);
      const found = (await link('office', ids.c, true)).body.box;
      expect([onInvoice(found), await visitsOn(today)]).toEqual(['abc', [[ids.a, ids.c].sort()]]);
      await link('office', ids.c, false);
      expect([onInvoice(await box()), await visitsOn(today)]).toEqual(['ab', []]);
    });

    test('a job linked to a hand-made pair while one of the two is on another day: all three are one visit once it is back', async () => {
      await db('customers').where({ id: ids.customer }).update({ billing_mode: 'annual_prepay' });
      const e = await another({ window_start: '20:00', window_end: '21:00' });
      await move(ids.b, { window_start: '13:00', window_end: '14:00' });
      await move(ids.c, { window_start: '17:00', window_end: '18:00' });
      await link('office', ids.b, true);
      await link('office', e, true, ids.c);
      await move(ids.b, { scheduled_date: day(1) });
      await link('office', ids.c, true);
      expect(await visitsOn(today)).toEqual([[ids.a, ids.c, e].sort()]);
      await move(ids.b, { scheduled_date: today });
      expect(await visitsOn(today)).toEqual([[ids.a, ids.b, ids.c, e].sort()]);
    });

    test('a Link from a box whose jobs changed times since is refused', async () => {
      await pair('annual_prepay');
      const stamp = await seenBy(ids.b);
      await move(ids.c, { window_start: '09:30', window_end: '10:30' });
      expect(await call('office', `/${ids.b}/same-day-jobs`, { jobId: ids.b, linked: true, stamp })).toMatchObject({ status: 409 });
      expect((await link('office', ids.b, true, ids.b)).status).toBe(200);
    });

    test("what a close-out saved on another day does not let a job slide onto the office's own invoice", async () => {
      await db('linked_day_choices').insert({ scheduled_service_id: ids.c, service_date: day(1), linked: false });
      await link('office', ids.b, false);
      expect(onInvoice((await link('office', ids.b, true)).body.box)).toBe('ab');
      await move(ids.c, { window_start: '10:00', window_end: '11:00' });
      expect(onInvoice(await box())).toBe('ab');
    });

    test('an unlinked job linked again from a job that bills on its own stays off the invoice', async () => {
      const [payer] = await db('payers').insert({ display_name: 'Synthetic Payer' }).returning('id');
      const e = await another({ window_start: '18:00', window_end: '19:00', payer_id: payer.id });
      await move(ids.c, { window_start: '10:00', window_end: '11:00' });
      expect(onInvoice(await box())).toBe('abc');
      expect(onInvoice((await link('office', ids.c, false)).body.box)).toBe('ab');
      expect(onInvoice((await link('office', ids.c, true, e)).body.box)).toBe('ab');
      expect((await visitsOn(today)).some((visit) => visit.includes(ids.c) && visit.includes(e))).toBe(true);
      await db('scheduled_services').where({ id: e }).del();
      await db('payers').where({ id: payer.id }).del();
    });

    test('nothing can be linked to a finished job through the open one it is linked with', async () => {
      await pair('annual_prepay');
      await move(ids.b, { window_start: '18:00', window_end: '19:00' });
      await move(ids.a, { status: 'completed' });
      const button = async (from) => (await box('office', from)).jobs.find((j) => j.id === ids.b).canChange;
      expect([await button(ids.a), await button(ids.c)]).toEqual([false, true]);
      expect((await call('office', `?date=${today}`)).body.services.some((s) => 'linkedVisit' in s)).toBe(false);
    });

    test('once the morning invoice is out, the afternoon pair can still be unlinked and linked; the sent jobs cannot', async () => {
      const e = await another({ window_start: '15:00', window_end: '16:00' });
      const [group] = await db('linked_day_groups').insert({ customer_id: ids.customer, service_date: today, status: 'sent' }).returning('id');
      await db('scheduled_services').whereIn('id', [ids.a, ids.b]).update({ status: 'completed' });
      await db('linked_day_jobs').insert([ids.a, ids.b].map((id, i) => ({ scheduled_service_id: id, group_id: group.id, idempotency_key: id, request_hash: 'h', state: 'sent', amount: i ? null : 100 })));
      const buttons = (found) => found.jobs.filter((j) => j.canChange).map((j) => j.id).sort();
      expect(buttons(await box('office', ids.c))).toEqual([ids.c, e].sort());
      const apart = (await link('office', e, false, ids.c)).body.box;
      expect([onInvoice(apart), apart.total, buttons(apart), await visitsOn(today)]).toEqual(['ab', 100, [e], []]);
      const again = (await link('office', e, true, ids.c)).body.box;
      expect([onInvoice(again), again.total, await visitsOn(today)]).toEqual(['ab', 100, [[ids.c, e].sort()]]);
      expect(await link('office', ids.a, false, ids.c)).toMatchObject({ status: 409, body: { error: 'These jobs were already sent.' } });
    });

    test("what a close-out saves is in nobody's name, also over an older office answer", async () => {
      await move(ids.c, { window_start: '10:00', window_end: '11:00' });
      await db('linked_day_choices').insert([ids.a, ids.b].map((id) => ({ scheduled_service_id: id, service_date: day(1), linked: null, visit_group: ids.home1, chosen_by: staff.office.id })));
      const [found] = await loadDays(db, [today], ids.customer);
      await require('../services/linked-day-hold').closed({ day: found }, { svc: { id: ids.c }, attempt: { id: randomUUID() }, payload: {} });
      const rows = await db('linked_day_choices').whereIn('scheduled_service_id', [ids.a, ids.b]);
      expect(rows.map((row) => [row.linked, row.chosen_by, row.visit_group])).toEqual([[true, null, ids.home1], [true, null, ids.home1]]);
    });

    test('a close-out of other jobs keeps the answer of one whose partner is still on another day', async () => {
      await pair('per_visit');
      const e = await another({ scheduled_date: day(1), window_start: '16:00', window_end: '17:00' });
      await move(ids.c, { scheduled_date: day(1), window_start: '15:00', window_end: '16:00' });
      expect(onInvoice((await link('office', ids.b, true)).body.box)).toBe('ab');
      await move(ids.a, { scheduled_date: day(1) });
      const saved = (id) => db('linked_day_choices').where({ scheduled_service_id: id }).first();
      const before = await saved(ids.a);
      const [found] = await loadDays(db, [day(1)], ids.customer);
      await require('../services/linked-day-hold').closed({ day: found }, { svc: { id: e }, attempt: { id: randomUUID() }, payload: {} });
      expect([await saved(ids.a), (await saved(ids.c)).linked, (await saved(e)).linked]).toEqual([before, true, true]);
      await move(ids.b, { scheduled_date: day(1) });
      expect(onInvoice(await box())).toBe('abc');
    });

    test('a finished job that went out has no button; the open one can still be unlinked; a technician has none', async () => {
      await pair('annual_prepay');
      await move(ids.a, { status: 'completed' });
      expect((await box()).jobs.map((j) => [names[j.id], j.canChange])).toEqual([['a', false], ['c', true], ['b', false]]);
      expect((await link('office', ids.a, false)).status).toBe(409);
      const seen = await box('tech');
      expect([together(seen), seen.jobs.some((j) => j.canChange)]).toEqual(['ac', false]);
      expect((await link('tech', ids.c, false)).status).toBe(403);
    });
  });

  test('a cancelled job and another customer are never in the box; one job left shows none', async () => {
    await db('scheduled_services').where({ id: ids.b }).update({ status: 'cancelled' });
    expect((await box()).jobs.map((j) => names[j.id])).toEqual(['a', 'c']);
    await db('scheduled_services').where({ id: ids.c }).update({ status: 'cancelled' });
    expect(await box()).toBeNull();
  });
});
