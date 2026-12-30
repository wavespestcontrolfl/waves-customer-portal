/**
 * What clears a promise, against live Postgres (owner 2026-12-30): a promised visit when the visit is done, not booked;
 * a technician follow-up when they were reached or the visit is done; money, damage or a complaint only by the owner;
 * and a promised quote's draft does not expire while the promise is open. Synthetic data.
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/notification-triggers', () => ({ triggerNotification: jest.fn() }));
jest.mock('../services/estimate-deposits', () => ({ sweepTerminalEstimateDeposits: jest.fn() }));

const { randomUUID } = require('node:crypto');
const { testPhone } = require('./helpers/test-phone');
const { etDateString, addETDays, parseETDateTime } = require('../utils/datetime-et');

const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;
const HOUR = 3600000;
const inDays = (n) => etDateString(addETDays(new Date(), n));

maybeDescribe('what clears a promise (live Postgres)', () => {
  let db; let cc; let customer; let call;
  const evidence = process.env.PROMISE_EVIDENCE_CLOSE; const ledger = process.env.GATE_CALL_COMMITMENTS;

  beforeAll(() => {
    process.env.PROMISE_EVIDENCE_CLOSE = 'true'; process.env.GATE_CALL_COMMITMENTS = 'true';
    db = require('../models/db');
    cc = require('../services/call-commitments');
  });
  afterAll(async () => {
    if (evidence === undefined) delete process.env.PROMISE_EVIDENCE_CLOSE; else process.env.PROMISE_EVIDENCE_CLOSE = evidence;
    if (ledger === undefined) delete process.env.GATE_CALL_COMMITMENTS; else process.env.GATE_CALL_COMMITMENTS = ledger;
    await db.destroy();
  });
  beforeEach(async () => {
    const phone = testPhone();
    [customer] = await db('customers').insert({ first_name: 'Fixture', last_name: 'Promise', phone, email: `${randomUUID()}@example.com`,
      address_line1: '1 Test St', city: 'Bradenton', state: 'FL', zip: '34205', referral_code: randomUUID().slice(0, 10) }).returning('*');
    call = await insertCall({ from_phone: phone, created_at: new Date(Date.now() - 48 * HOUR) });
  });
  afterEach(async () => {
    const calls = db('call_log').where({ customer_id: customer.id }).select('id');
    await db('estimates').where({ customer_id: customer.id }).del();
    await db('call_commitments').whereIn('call_log_id', calls).del();
    await db('scheduled_services').where({ customer_id: customer.id }).del();
    await db('call_log').where({ customer_id: customer.id }).del();
    await db('customers').where({ id: customer.id }).del();
  });

  async function insertCall(over) {
    const [row] = await db('call_log').insert({ twilio_call_sid: `CA${randomUUID().replaceAll('-', '').slice(0, 30)}`, direction: 'inbound', to_phone: '+15555550100',
      status: 'completed', duration_seconds: 60, customer_id: customer.id, ...over }).returning('*');
    return row;
  }
  async function promise(kind, over = {}) {
    const [row] = await db('call_commitments').insert({ call_log_id: call.id, commitment_key: `waves:${kind}:${randomUUID()}`, party: 'waves', kind,
      description: 'Fixture promise', source: 'ai', evidence: '[]', status: 'open', last_seen_generation: 1, ...over }).returning('*');
    return row;
  }
  async function visit(over = {}) {
    const [row] = await db('scheduled_services').insert({ customer_id: customer.id, scheduled_date: inDays(2), service_type: 'Pest Control', status: 'confirmed',
      source_call_log_id: call.id, ...over }).returning('*');
    return row;
  }
  const judged = async (row) => { await cc.refreshFulfillment(db, call.id); return db('call_commitments').where({ id: row.id }).first(); };
  const listed = async (row, over = {}) => (await cc.listOpenCommitments(db, { customerId: customer.id, withBooked: true, ...over })).find((r) => r.id === row.id);
  const endOf = (day) => parseETDateTime(`${day}T23:59`).getTime();

  test('booking the visit only moves the date; doing it keeps the promise', async () => {
    const row = await promise('schedule_visit');
    const booked = await visit();
    expect(await judged(row)).toMatchObject({ status: 'open', fulfillment: { awaiting_visit: true, record_id: booked.id } });
    const shown = await listed(row);
    expect([new Date(shown.effective_due_at).getTime(), shown.overdue]).toEqual([endOf(inDays(2)), false]);
    // The SQL order and the code agree on the date.
    const sql = await db('call_commitments as cc').join('call_log as cl', 'cl.id', 'cc.call_log_id').where('cc.id', row.id).first(db.raw(`(${cc.effectiveDueSql('cc', 'cl')}) as due`));
    expect(sql.due.getTime()).toBe(endOf(inDays(2)));
    // Whoever asks "is this still unbooked" no longer sees it.
    expect(await listed(row, { withBooked: false })).toBeUndefined();

    await db('scheduled_services').where({ id: booked.id }).update({ scheduled_date: inDays(5) });
    await judged(row);
    expect(new Date((await listed(row)).effective_due_at).getTime()).toBe(endOf(inDays(5)));

    await db('scheduled_services').where({ id: booked.id }).update({ status: 'completed', completed_at: new Date() });
    expect(await judged(row)).toMatchObject({ status: 'fulfilled', fulfillment: { kind: 'visit_completed', record_id: booked.id } });
    expect((await judged(row)).status).toBe('fulfilled');
  });

  test('a visit that was missed leaves the promise late; a cancelled one gives the promise its own date back', async () => {
    const row = await promise('schedule_visit');
    const booked = await visit({ scheduled_date: inDays(-1) });
    await judged(row);
    expect((await listed(row)).overdue).toBe(true);
    await db('scheduled_services').where({ id: booked.id }).update({ status: 'cancelled' });
    expect((await judged(row)).fulfillment).toBeNull();
    expect(new Date((await listed(row)).effective_due_at).getTime()).toBe(new Date(call.created_at).getTime() + 72 * HOUR);
  });

  test('a finished visit marked not done again is found by the sweep, and the promise is owed again', async () => {
    const row = await promise('schedule_visit');
    const booked = await visit({ status: 'completed', completed_at: new Date() });
    expect((await judged(row)).status).toBe('fulfilled');
    expect(await cc.listSlotKeptCallIds(db)).not.toContain(call.id);
    await db('scheduled_services').where({ id: booked.id }).update({ status: 'confirmed', completed_at: null });
    expect(await cc.listSlotKeptCallIds(db)).toContain(call.id);
    expect(await judged(row)).toMatchObject({ status: 'open', fulfilled_at: null, fulfillment: { awaiting_visit: true, record_id: booked.id } });
  });

  test('a call with no customer on it still waits for its own visit', async () => {
    const row = await promise('schedule_visit');
    await visit();
    await db('call_log').where({ id: call.id }).update({ customer_id: null });
    expect((await judged(row)).fulfillment).toMatchObject({ awaiting_visit: true });
    await db('call_log').where({ id: call.id }).update({ customer_id: customer.id });
  });

  test('the office moving the promise wins over the booked day', async () => {
    const row = await promise('schedule_visit');
    await visit();
    await judged(row);
    const due = new Date(Date.now() + 200 * HOUR).toISOString();
    await cc.applyHumanUpdate(db, row.id, { action: 'edit', due_at: due, dueType: 'deadline' });
    expect(new Date((await listed(row)).effective_due_at).toISOString()).toBe(due);
  });

  test('a promise a booking closed before this rule stays closed', async () => {
    const booked = await visit();
    const row = await promise('schedule_visit', { status: 'fulfilled', fulfilled_at: new Date(), fulfillment: JSON.stringify({ kind: 'appointment_booked', record_type: 'scheduled_service',
      record_id: booked.id, strength: 'association', basis: 'visit_booked_for_same_customer_within_14_days', closed_by: 'promise_evidence', judged_customer_id: customer.id, closed_at: new Date().toISOString() }) });
    expect((await judged(row)).status).toBe('fulfilled');
  });

  test.each(['schedule_visit', 'technician_follow_up'])('arriving at a visit nobody linked to the promise (%s) does not keep it; finishing does, and undoing that reopens it', async (kind) => {
    const arrived = new Date(call.created_at.getTime() + 24 * HOUR);
    const day = etDateString(arrived);
    const row = await promise(kind, { due_at: arrived });
    const came = await visit({ source_call_log_id: null, status: 'on_site', scheduled_date: day, arrived_at: arrived, created_at: new Date(Date.now() - 20 * 24 * HOUR) });
    expect(await judged(row)).toMatchObject({ status: 'open', fulfillment: { awaiting_visit: true, record_id: came.id } });
    await db('scheduled_services').where({ id: came.id }).update({ status: 'completed', completed_at: arrived });
    expect(await judged(row)).toMatchObject({ status: 'fulfilled', fulfillment: { basis: 'promised_visit_done', record_id: came.id } });
    await db('scheduled_services').where({ id: came.id }).update({ status: 'on_site', completed_at: null });
    expect(await cc.listSlotKeptCallIds(db)).toContain(call.id);
    expect(await judged(row)).toMatchObject({ status: 'open', fulfillment: { awaiting_visit: true, record_id: came.id } });
  });

  test("a technician's Done on a promise only the owner clears is a note: open, no bell, and once however often it runs", async () => {
    const marked = require('../services/service-report/visit-promises');
    const row = await promise('other', { description: 'Refund the July visit' });
    const marks = [{ id: row.id, mark: 'done', version: marked.promiseVersion(row.description, row.reviewed_at) }];
    for (let run = 0; run < 2; run += 1) {
      const results = await marked.applyVisitPromiseMarks(db, { customerId: customer.id, marks, visitDate: inDays(0) });
      expect(results).toEqual([{ id: row.id, mark: 'done', applied: true, stays_open: true }]);
      expect(await marked.unsavedVisitPromiseMarks(db, { customerId: customer.id, marks, results })).toEqual([]);
    }
    const kept = await db('call_commitments').where({ id: row.id }).first();
    expect([kept.status, kept.human_note.match(/marked by the technician/g).length]).toEqual(['open', 1]);
    // The note did not save: the office hears about it.
    expect(await marked.unsavedVisitPromiseMarks(db, { customerId: customer.id, marks, results: [{ id: row.id, mark: 'done', applied: false, stays_open: true }] })).toHaveLength(1);
  });

  test('the technician at the booked visit still sees the promise, and Partly keeps it open after the visit with its own date', async () => {
    const marked = require('../services/service-report/visit-promises');
    const row = await promise('technician_follow_up', { description: 'Check under the dishwasher' });
    const booked = await visit();
    expect((await judged(row)).fulfillment).toMatchObject({ awaiting_visit: true });
    const { promises } = await marked.loadVisitPromises(db, { customerId: customer.id, forTechnician: true }).then((r) => (Array.isArray(r) ? { promises: r } : r));
    expect(promises.map((p) => p.id)).toEqual([row.id]);
    await marked.applyVisitPromiseMarks(db, { customerId: customer.id, visitDate: inDays(0), marks: [{ id: row.id, mark: 'partly', version: promises[0].version, stillLeft: 'the sink' }] });
    await db('scheduled_services').where({ id: booked.id }).update({ status: 'completed', completed_at: new Date() });
    const after = await judged(row);
    expect([after.status, after.human_state, Boolean(after.fulfillment?.awaiting_visit)]).toEqual(['open', 'confirmed', false]);
  });

  test('a promise the office confirms goes back to its own date: the portal no longer follows its visit', async () => {
    const row = await promise('schedule_visit');
    await visit();
    expect((await judged(row)).fulfillment).toMatchObject({ awaiting_visit: true });
    await cc.applyHumanUpdate(db, row.id, { action: 'confirm' });
    expect(await judged(row)).toMatchObject({ status: 'open', human_state: 'confirmed', fulfillment: null });
  });

  test("the call's details show the booked visit's day, as the list does", async () => {
    const row = await promise('schedule_visit', { due_at: new Date(Date.now() - HOUR), due_basis: 'stated' });
    await visit();
    await judged(row);
    const [shown] = await cc.listForCall(db, call.id);
    expect(new Date(shown.effective_due_at).getTime()).toBe(endOf(inDays(2)));
    expect(new Date((await listed(row)).effective_due_at).getTime()).toBe(endOf(inDays(2)));
  });

  test('a technician follow-up is kept by a call that reached them, even with a visit booked', async () => {
    const row = await promise('technician_follow_up');
    await visit();
    expect((await judged(row)).fulfillment).toMatchObject({ awaiting_visit: true });
    await insertCall({ direction: 'outbound', from_phone: '+15555550100', to_phone: customer.phone, source: 'admin-callback', created_at: new Date(Date.now() - HOUR),
      bridged_at: new Date(Date.now() - HOUR), duration_seconds: 120, processing_status: 'processed', v2_extraction_status: 'valid', ai_extraction_enriched: JSON.stringify({ meta: { is_voicemail: false } }) });
    expect(await judged(row)).toMatchObject({ status: 'fulfilled', fulfillment: { basis: 'customer_reached_by_call' } });
  });

  test('a technician follow-up is kept by a call from the Call Log button, once the customer was on the line', async () => {
    const row = await promise('technician_follow_up');
    const placed = (seconds) => ({ relatedCallId: call.id, callback_policy: 'card', customer_leg: { status: 'completed', duration_seconds: seconds } });
    const back = await insertCall({ direction: 'outbound', from_phone: '+15555550100', to_phone: customer.phone, source: 'admin-callback', created_at: new Date(Date.now() - HOUR),
      bridged_at: new Date(Date.now() - HOUR), duration_seconds: 120, processing_status: 'processed', v2_extraction_status: 'valid', ai_extraction_enriched: JSON.stringify({ meta: { is_voicemail: false } }),
      metadata: JSON.stringify(placed('5')) });
    expect((await judged(row)).status).toBe('open');
    await db('call_log').where({ id: back.id }).update({ metadata: JSON.stringify(placed('90')) });
    expect(await judged(row)).toMatchObject({ status: 'fulfilled', fulfillment: { basis: 'customer_reached_by_call', record_id: back.id } });
  });

  test('a technician follow-up is kept by the visit made for it, once done', async () => {
    const row = await promise('technician_follow_up');
    const made = await visit({ source_call_log_id: null });
    expect((await judged(row)).status).toBe('open');
    await db('scheduled_services').where({ id: made.id }).update({ status: 'completed', completed_at: new Date() });
    expect(await judged(row)).toMatchObject({ status: 'fulfilled', fulfillment: { kind: 'visit_completed' } });
    // Marked done by mistake: the sweep finds it and it is open again.
    await db('scheduled_services').where({ id: made.id }).update({ status: 'confirmed', completed_at: null });
    expect(await cc.listSlotKeptCallIds(db)).toContain(call.id);
    expect((await judged(row)).status).toBe('open');
  });

  test('money, damage or a complaint: due in a day, never closed by itself, and only the owner clears it', async () => {
    const { refuseUnlessOwner } = require('../services/promise-owner-only');
    const money = await promise('other', { description: 'Refund the July visit', channel: 'sms' });
    const plain = await promise('other', { description: 'Send the irrigation sheet; the credit card is on file' });
    expect([(await listed(money)).owner_only, (await listed(plain)).owner_only]).toEqual([true, false]);
    const sheet = await promise('other', { description: 'Send the irrigation sheet' });
    expect(new Date((await listed(money)).effective_due_at).getTime()).toBe(new Date(call.created_at).getTime() + 24 * HOUR);
    await db('customers').where({ id: customer.id }).update({ pipeline_stage: 'churned', churned_at: inDays(0), pipeline_stage_changed_at: new Date() });
    expect([(await judged(money)).status, (await judged(sheet)).status]).toEqual(['open', 'dismissed']);
    for (const action of ['fulfill', 'dismiss', 'edit']) await expect(refuseUnlessOwner(db, money.id, { action, owner: false })).rejects.toMatchObject({ status: 403 });
    await refuseUnlessOwner(db, money.id, { action: 'edit', moved: true, owner: false });
    await refuseUnlessOwner(db, money.id, { action: 'fulfill', owner: true });
    await refuseUnlessOwner(db, plain.id, { action: 'fulfill', owner: false });
    // Any open-ended promise from a complaint call is the owner's too.
    await db('call_log').where({ id: call.id }).update({ disposition: 'complaint_escalated' });
    await expect(refuseUnlessOwner(db, plain.id, { action: 'fulfill', owner: false })).rejects.toMatchObject({ status: 403 });
  });

  test('a promised quote keeps its unsent draft until the promise ends', async () => {
    const { runEstimateExpiration } = require('../services/estimate-expiration');
    const row = await promise('send_estimate');
    const [draft] = await db('estimates').insert({ customer_id: customer.id, customer_name: 'Fixture Promise', status: 'draft', token: randomUUID().replaceAll('-', ''), expires_at: new Date(Date.now() - HOUR) }).returning('*');
    const status = async () => { await runEstimateExpiration(); return (await db('estimates').where({ id: draft.id }).first()).status; };
    expect(await status()).toBe('draft');
    await db('call_commitments').where({ id: row.id }).update({ status: 'dismissed' });
    expect(await status()).toBe('expired');
  });
});
