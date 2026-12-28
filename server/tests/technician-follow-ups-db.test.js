/**
 * A technician's Follow-ups (owner 2026-12-27) against live Postgres: only their own open, held and to-book visits, with no
 * price, phone number, gate code or office wording in the answer. It refuses any database but a private QA one or CI's.
 */
process.env.GATE_VISIT_HOLD = 'true';
const { randomUUID } = require('crypto');

const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;

maybeDescribe('technician follow-ups (live Postgres)', () => {
  let db;
  let follow;
  let daysAgo;
  const [me, other, customer] = [randomUUID(), randomUUID(), randomUUID()];
  const visits = [];

  async function visit(technicianId, days, over = {}) {
    const id = randomUUID();
    await db('scheduled_services').insert({
      id, customer_id: customer, technician_id: technicianId, scheduled_date: daysAgo(days), service_type: 'Rodent Trapping', status: 'confirmed', estimated_price: 117, ...over,
    });
    visits.push(id);
    return id;
  }
  const card = async (jobId, type, payload) => (await db('dispatch_alerts').insert({ type, severity: 'info', job_id: jobId, payload: JSON.stringify(payload) }).returning('id'))[0].id;

  beforeAll(async () => {
    const target = new URL(process.env.DATABASE_URL);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(target.pathname);
    const ci = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(target.hostname) && target.pathname === '/waves_test';
    if (!privateQa && !ci) throw new Error('Use a private QA or isolated CI database');
    db = require('../models/db');
    follow = require('../services/technician-follow-ups').technicianFollowUps;
    const { etDateString, addETDays } = require('../utils/datetime-et');
    daysAgo = (days) => etDateString(addETDays(new Date(), -days));
    await db('technicians').insert([me, other].map((id) => ({ id, name: `Synthetic ${id.slice(0, 6)}` })));
    await db('customers').insert({ id: customer, first_name: 'Pat', last_name: 'Synthetic', phone: '+15555550100' });
  });

  afterAll(async () => {
    if (!db) return;
    await db('dispatch_alerts').whereIn('job_id', visits).del();
    await db('scheduled_services').whereIn('id', visits).del();
    await db('customers').where({ id: customer }).del();
    await db('technicians').whereIn('id', [me, other]).del();
    await db.destroy();
  });

  test('lists their own visits only, and nothing the office keeps', async () => {
    const late = await visit(me, 2);
    const there = await visit(me, 3, { status: 'on_site' });
    await visit(me, 20); // past the days a technician can open it
    await visit(me, 0); // today is not over
    await visit(me, 2, { status: 'completed' });
    await visit(other, 2);
    const held = await visit(me, 1, { held_at: new Date(), hold_note: 'Call in January, gate code 4821' });
    await visit(other, 1, { held_at: new Date() });
    const done = await visit(me, 4, { status: 'completed' });
    const old = await visit(me, 30, { status: 'completed' });
    const theirs = await visit(other, 4, { status: 'completed' });
    const payload = { incompleteReason: 'Dog in the yard', amount: 250, invoiceId: 'inv-1', officeOnly: 'secret' };
    const toBook = await card(done, 'visit_incomplete', payload);
    const oldCard = await card(old, 'visit_incomplete', payload);
    await card(theirs, 'visit_incomplete', payload);
    await card(done, 'setup_fee_office_billing', payload);

    const answer = await follow(me);
    expect(answer.visits.map((row) => [row.sourceRecordId, row.metadata.arrived])).toEqual([[late, false], [there, true]]);
    expect(answer.held).toEqual([expect.objectContaining({ id: held, customerName: 'Pat Synthetic', daysOnHold: 0 })]);
    expect(answer.alerts.map((row) => [row.id, row.closed_to_tech]).sort()).toEqual([[toBook, false], [oldCard, true]].sort());
    expect(answer.alerts[0].payload).toEqual({ incompleteReason: 'Dog in the yard' });
    // Not their ids or times: a random id or a millisecond can hold the digits of the price.
    const said = JSON.stringify(answer).replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}|\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, '');
    for (const secret of ['4821', '5555550100', '117', 'inv-1', 'secret', '"amount"']) expect(said).not.toContain(secret);
  });

  test('a visit that was booked since is settled', async () => {
    const source = await visit(me, 5, { status: 'completed' });
    const id = await card(source, 'visit_incomplete', {});
    // Booked a minute after the alert: made back to back, the two can share a millisecond, and then neither is later.
    await visit(me, -3, { followup_source_service_id: source, created_at: new Date(Date.now() + 60000) });
    const row = (await follow(me)).alerts.find((alert) => alert.id === id);
    expect(row.followup_settled).toBe('booked');
  });
});
