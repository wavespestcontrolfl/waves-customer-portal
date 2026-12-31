// Real migrated PostgreSQL, synthetic records, rolled back after every test. What a technician does with an estimate of a customer
// on their route (owner 2026-12-30): follow up, extend, mark won with billing, mark lost with a reason, delete a draft. The text
// and email senders are doubles: nothing leaves.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  for (const name of ['raw', 'transaction', 'schema']) Object.defineProperty(db, name, { get: () => (typeof db.connection[name] === 'function' ? db.connection[name].bind(db.connection) : db.connection[name]) });
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
let mockStaff;
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { Object.assign(req, { technician: mockStaff, technicianId: mockStaff.id, techRole: mockStaff.role }); next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
}));
const mockSend = jest.fn();
jest.mock('../services/messaging/send-customer-message', () => ({ ...jest.requireActual('../services/messaging/send-customer-message'), sendCustomerMessage: (...args) => mockSend(...args) }));
const mockBell = jest.fn(async () => null);
jest.mock('../services/admin-alert-compose', () => ({ ...jest.requireActual('../services/admin-alert-compose'), raiseAdminAlert: (...args) => mockBell(...args) }));
const mockWin = jest.fn();
jest.mock('../services/estimate-manual-acceptance', () => ({ ...jest.requireActual('../services/estimate-manual-acceptance'), markEstimateManuallyAccepted: (...args) => mockWin(...args) }));

const { testPhone } = require('./helpers/test-phone');
const { randomUUID } = require('node:crypto');
const express = require('express');
const { etDateString, addETDays } = require('../utils/datetime-et');

jest.setTimeout(60000);

// The sender's own order: the caller's last check, its own preparation, the check at the provider, then the provider.
let mockProvider;
const sendWith = (outcome, between) => async ({ preDispatchCheck, preSendCheck }) => {
  const last = await preDispatchCheck();
  if (!last.ok) return { sent: false, blocked: true, deliveryOutcome: 'not_sent', code: last.code, reason: last.reason };
  if (between) await between();
  const atProvider = await preSendCheck({});
  if (!atProvider.ok) return { sent: false, blocked: true, deliveryOutcome: 'not_sent', code: atProvider.code, reason: atProvider.reason };
  mockProvider();
  if (outcome instanceof Error) throw outcome;
  return outcome;
};

postgres("a technician's actions on their clients' estimates", () => {
  let database;
  let trx;
  let me;
  let colleague;
  const env = { ...process.env };

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 4 } });
  });
  beforeEach(async () => {
    process.env.GATE_WALKUP_TECH_ESTIMATE = 'true';
    process.env.GATE_TECH_BILLING = 'true';
    trx = await database.transaction();
    require('../models/db').connection = trx;
    me = await technician();
    colleague = await technician();
    mockStaff = me;
    mockSend.mockReset().mockImplementation(sendWith({ sent: true }));
    mockProvider = jest.fn();
    mockWin.mockReset().mockResolvedValue({ alreadyAccepted: false, warnings: [], estimate: {}, conversion: { secret: 'plan row' } });
    mockBell.mockClear();
  });
  afterEach(async () => { process.env = { ...env }; if (trx) await trx.rollback(); });
  afterAll(async () => { await database?.destroy(); });

  async function technician(fields = {}) {
    const id = randomUUID();
    return (await trx('technicians').insert({ id, name: 'Synthetic Tech', email: `${id}@example.invalid`, role: 'technician', active: true, can_create_estimates: true, ...fields }).returning('*'))[0];
  }
  async function estimateFor(owner, fields = {}) {
    const customerId = randomUUID();
    await trx('customers').insert({ id: customerId, first_name: 'Dana', last_name: 'Sample', phone: testPhone() });
    const [{ id: visitId }] = await trx('scheduled_services').insert({
      customer_id: customerId, technician_id: owner.id, scheduled_date: etDateString(addETDays(new Date(), 1)), service_type: 'Quarterly Pest Control', status: 'confirmed',
    }).returning('id');
    const id = randomUUID();
    const [row] = await trx('estimates').insert({
      id, token: `fixture-${id}`, status: 'sent', sent_at: new Date(Date.now() - 86400000), expires_at: new Date(Date.now() + 5 * 86400000), customer_id: customerId,
      customer_name: 'Dana Sample', customer_phone: '+19415550131', address: '9 Sample Rd, Bradenton, FL', monthly_total: 59, estimate_data: {}, pricing_authority: 'SERVER', ...fields,
    }).returning('*');
    return { ...row, visitId };
  }
  const read = (id) => trx('estimates').where({ id }).first();
  async function call(method, path, body) {
    const app = express();
    app.use(express.json());
    app.use('/e', require('../routes/admin-estimates'));
    app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/e${path}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: res.status, body: await res.json() };
    } finally { await new Promise((resolve) => { server.close(resolve); }); }
  }
  const LOST = { status: 'declined', disposition: 'declined_price', competitorName: 'Not Kept Co' };
  const every = (id) => [
    ['GET', `/${id}/follow-up-draft`], ['POST', `/${id}/follow-up`, { message: 'Any questions?' }], ['POST', `/${id}/extend`, { days: 7, silent: true }],
    ['POST', `/${id}/mark-accepted`, {}], ['PATCH', `/${id}`, LOST], ['DELETE', `/${id}`],
  ];

  test("a colleague's client, a group and a commercial proposal are refused on every action, and nothing changes or goes out", async () => {
    mockStaff = { ...me, can_manage_billing: true };
    await trx('technicians').where({ id: me.id }).update({ can_manage_billing: true });
    const theirs = await estimateFor(colleague);
    const group = await estimateFor(me, { estimate_group_id: randomUUID() });
    const commercial = await estimateFor(me, { estimate_data: { proposal: { enabled: true } } });
    const newHome = await estimateFor(me, { estimate_data: { move: { moveId: randomUUID() } } });
    const parked = await estimateFor(me, { last_send_error: 'tech_send_uncertain' });
    const archived = await estimateFor(me);
    await trx('customers').where({ id: archived.customer_id }).update({ deleted_at: new Date() });
    for (const [row, status] of [[theirs, 404], [archived, 404], [group, 409], [newHome, 409], [parked, 409], [commercial, 409]]) {
      for (const request of every(row.id)) expect([request[1], (await call(...request)).status]).toEqual([request[1], status]);
      expect(await read(row.id)).toMatchObject({ status: 'sent', expires_at: row.expires_at, last_follow_up_at: null });
    }
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockWin).not.toHaveBeenCalled();
  });

  test('every other estimates route stays with the office, and so do the other settings on the row', async () => {
    const mine = await estimateFor(me);
    for (const request of [['GET', '/'], ['GET', `/${mine.id}/pricing-audit`], ['POST', `/${mine.id}/archive`], ['POST', `/${mine.id}/send-booking-link`], ['PUT', `/${mine.id}`, {}]]) {
      expect([request[1], (await call(...request)).status]).toEqual([request[1], 403]);
    }
    expect((await call('PATCH', `/${mine.id}`, { isPriority: true, billByInvoice: true, showOneTimeOption: true, status: 'sent' })).status).toBe(200);
    expect(await read(mine.id)).toMatchObject({ is_priority: mine.is_priority, bill_by_invoice: mine.bill_by_invoice, show_one_time_option: mine.show_one_time_option });
  });

  test('two follow-up taps send one text; a text that did not go frees the turn', async () => {
    const mine = await estimateFor(me);
    mockSend.mockImplementationOnce(sendWith({ sent: false, blocked: true, reason: 'blocked' }));
    expect((await call('POST', `/${mine.id}/follow-up`, { message: 'Any questions?' })).status).toBe(422);
    expect((await read(mine.id)).last_follow_up_at).toBeNull();
    expect((await call('POST', `/${mine.id}/follow-up`, { message: 'Any questions?' })).status).toBe(200);
    expect(await call('POST', `/${mine.id}/follow-up`, { message: 'Any questions?' })).toMatchObject({ status: 422, body: { error: expect.stringMatching(/just went out/) } });
    expect(mockProvider).toHaveBeenCalledTimes(2);
    expect((await read(mine.id)).follow_up_count).toBe(1);
  });

  test('never texts about an estimate that is not out, nor a quote the customer started that nobody sent', async () => {
    for (const fields of [{ status: 'draft', sent_at: null }, { status: 'send_failed' }, { source: 'plan_restart' }]) {
      const row = await estimateFor(me, fields);
      expect([fields, (await call('POST', `/${row.id}/follow-up`, { message: 'Any questions?' })).status]).toEqual([fields, 422]);
    }
    expect(mockProvider).not.toHaveBeenCalled();
  });

  test('sends nothing to an address the office has just corrected, and never revives an estimate that did not go out', async () => {
    const { fenceOwnEstimate } = require('../services/tech-estimate-actions');
    const req = { technicianId: me.id, techRole: 'technician' };
    for (const change of [{ customer_phone: '+19415550199' }, { customer_email: 'new@example.invalid' }]) {
      const seen = await estimateFor(me, { customer_email: 'old@example.invalid' });
      await trx('estimates').where({ id: seen.id }).update(change);
      await expect(trx.transaction((inner) => fenceOwnEstimate(inner, req, seen))).rejects.toMatchObject({ statusCode: 409 });
    }
    const failed = await estimateFor(me, { status: 'send_failed', sent_at: null });
    expect((await call('POST', `/${failed.id}/extend`, { days: 7, silent: true })).status).toBe(409);
    expect((await read(failed.id)).status).toBe('send_failed');
    expect(mockSend).not.toHaveBeenCalled();
  });

  test('an extension given away before its text and email stands, and tells nobody', async () => {
    const { extendEstimate } = require('../services/estimate-extension');
    const mine = await estimateFor(me);
    let checks = 0;
    const beforeWrite = async () => { checks += 1; if (checks === 2) throw Object.assign(new Error('gone'), { statusCode: 404 }); };
    const { smsResult, emailResult } = await extendEstimate({ estimate: mine, days: 7, silent: false, entryPoint: 'admin_estimate_extend', workflow: 'x', smsMetadata: {}, beforeWrite });
    expect([checks, smsResult.sent, emailResult.sent]).toEqual([2, false, false]);
    expect(mockSend).not.toHaveBeenCalled();
    expect((await read(mine.id)).expires_at.getTime()).toBeGreaterThan(mine.expires_at.getTime());
  });

  test('a send that breaks before the provider frees the turn, and the app and the text share one', async () => {
    const mine = await estimateFor(me);
    const broken = Object.assign(new Error('down'), { providerOutcome: { deliveryOutcome: 'not_sent' } });
    mockSend.mockImplementationOnce(sendWith(broken));
    expect((await call('POST', `/${mine.id}/follow-up`, { message: 'Any questions?' })).status).toBe(500);
    expect((await read(mine.id)).last_follow_up_at).toBeNull();
    mockSend.mockImplementationOnce(async (input) => { await input.preDispatchCheck(); return sendWith({ sent: true })(input); });
    expect((await call('POST', `/${mine.id}/follow-up`, { message: 'Any questions?' })).status).toBe(200);
    // The office corrects the phone while the text is being made ready.
    const moved = await estimateFor(me);
    mockSend.mockImplementationOnce(async (input) => { await trx('estimates').where({ id: moved.id }).update({ customer_phone: '+19415550199' }); return sendWith({ sent: true })(input); });
    expect((await call('POST', `/${moved.id}/follow-up`, { message: 'Any questions?' })).status).toBe(422);
    // Or between the last check and the provider: the turn is free again.
    const late = await estimateFor(me);
    mockSend.mockImplementationOnce(sendWith({ sent: true }, () => trx('scheduled_services').where({ id: late.visitId }).update({ technician_id: colleague.id })));
    expect((await call('POST', `/${late.id}/follow-up`, { message: 'Any questions?' })).status).toBe(422);
    expect((await read(late.id)).last_follow_up_at).toBeNull();
    expect(mockProvider).toHaveBeenCalledTimes(2);
    // The customer says yes in that moment: no follow-up either.
    const won = await estimateFor(me);
    mockSend.mockImplementationOnce(sendWith({ sent: true }, () => trx('estimates').where({ id: won.id }).update({ status: 'accepted' })));
    expect((await call('POST', `/${won.id}/follow-up`, { message: 'Any questions?' })).status).toBe(422);
    expect(mockProvider).toHaveBeenCalledTimes(2);
    // Or the office holds it for its address.
    const heldBack = await estimateFor(me);
    mockSend.mockImplementationOnce(sendWith({ sent: true }, () => trx('estimates').where({ id: heldBack.id }).update({ estimate_data: { addressUnverified: true } })));
    expect((await call('POST', `/${heldBack.id}/follow-up`, { message: 'Any questions?' })).status).toBe(422);
    expect(mockProvider).toHaveBeenCalledTimes(2);
    // Held back by the sender, though it answers "sent".
    const held = await estimateFor(me);
    mockSend.mockImplementationOnce(sendWith({ sent: true, deliveryOutcome: 'not_sent' }));
    expect((await call('POST', `/${held.id}/follow-up`, { message: 'Any questions?' })).status).toBe(422);
    expect(await read(held.id)).toMatchObject({ last_follow_up_at: null, follow_up_count: held.follow_up_count });
  });

  test('a text that may have gone keeps the turn, and a late answer never frees a newer one', async () => {
    const mine = await estimateFor(me);
    mockSend.mockImplementationOnce(sendWith({ sent: false, deliveryOutcome: 'uncertain', reason: 'timeout' }));
    expect((await call('POST', `/${mine.id}/follow-up`, { message: 'Any questions?' })).status).toBe(422);
    expect(await call('POST', `/${mine.id}/follow-up`, { message: 'Any questions?' })).toMatchObject({ status: 422, body: { error: expect.stringMatching(/just went out/) } });
    expect(mockProvider).toHaveBeenCalledTimes(1);
    const { releaseFollowUp } = require('../services/tech-estimate-actions');
    await releaseFollowUp(mine, new Date(Date.now() - 90000), { sent: false, blocked: true });
    expect((await read(mine.id)).last_follow_up_at).not.toBeNull();
  });

  test('a text overtaken while it was made ready does not go too', async () => {
    const mine = await estimateFor(me);
    const newer = new Date();
    mockSend.mockImplementationOnce(sendWith({ sent: true }, () => trx('estimates').where({ id: mine.id }).update({ last_follow_up_at: newer })));
    expect(await call('POST', `/${mine.id}/follow-up`, { message: 'Any questions?' })).toMatchObject({ status: 422, body: { error: expect.stringMatching(/just went out/) } });
    expect(mockProvider).not.toHaveBeenCalled();
    expect((await read(mine.id)).last_follow_up_at).toEqual(newer);
  });

  test("a walk-up quote's own limit on sends holds for a follow-up and an extension's text", async () => {
    const mine = await estimateFor(me);
    const [intake] = await trx('tech_walkup_intakes').insert({
      technician_id: me.id, customer_id: mine.customer_id, estimate_id: mine.id, customer_was_created: true, submitted_first_name: 'Dana', submitted_last_name: 'Sample',
      submitted_phone_raw: '9415550131', submitted_address: '9 Sample Rd', consent_text_version: 'x', consent_text: 'x', consent_phone_normalized: '+19415550131', consent_at: new Date(),
      idempotency_key: randomUUID(), send_count: 2, expires_at: new Date(Date.now() + 86400000),
    }).returning('id');
    const count = async () => (await trx('tech_walkup_intakes').where({ id: intake.id }).first()).send_count;
    mockSend.mockImplementationOnce(sendWith({ sent: false, deliveryOutcome: 'not_sent' }));
    expect((await call('POST', `/${mine.id}/follow-up`, { message: 'Any questions?' })).status).toBe(422);
    expect(await count()).toBe(2); // given back
    // An extension whose text was refused, with no email on file: given back. One that may have gone: counted.
    mockSend.mockResolvedValueOnce({ sent: false, blocked: true, reason: 'opted_out' });
    expect((await call('POST', `/${mine.id}/extend`, { days: 7 })).status).toBe(200);
    expect(await count()).toBe(2);
    mockSend.mockResolvedValueOnce({ sent: false, deliveryOutcome: 'uncertain' });
    expect((await call('POST', `/${mine.id}/extend`, { days: 7 })).status).toBe(200);
    expect(await count()).toBe(3);
    await trx('tech_walkup_intakes').where({ id: intake.id }).update({ send_count: 2 });
    // Another send holds the estimate by the time the extension's own would go: nothing goes, and nothing is counted.
    const claimed = await estimateFor(me);
    const sending = [];
    await require('../services/estimate-extension').extendEstimate({ estimate: claimed, days: 7, silent: false, entryPoint: 'x', workflow: 'x', smsMetadata: {},
      beforeWrite: async (t, at) => { sending.push(at?.sending === true); if (!at) await t('estimates').where({ id: claimed.id }).update({ estimate_data: { estimatorEngine: { delivering_at: new Date().toISOString(), delivering_token: 'other' } } }); } });
    expect(sending).toEqual([false]);
    mockSend.mockImplementationOnce(sendWith({ sent: true }));
    expect((await call('POST', `/${mine.id}/follow-up`, { message: 'Any questions?' })).status).toBe(200);
    expect(await count()).toBe(3);
    await trx('estimates').where({ id: mine.id }).update({ last_follow_up_at: null });
    mockSend.mockImplementationOnce(sendWith({ sent: true }));
    expect(await call('POST', `/${mine.id}/follow-up`, { message: 'Any questions?' })).toMatchObject({ status: 422, body: { error: expect.stringMatching(/as many times as it may/) } });
    expect(mockProvider).toHaveBeenCalledTimes(2);
    mockSend.mockClear();
    expect(await call('POST', `/${mine.id}/extend`, { days: 7 })).toMatchObject({ status: 200, body: { sms: { sent: false }, email: { sent: false } } });
    expect(mockSend).not.toHaveBeenCalled();
  });

  test('extends without a text when they choose so, marks lost with a reason, and deletes a draft', async () => {
    const mine = await estimateFor(me);
    const [lead] = await trx('leads').insert({ first_name: 'Dana', phone: '+19415550131', status: 'estimate_sent', estimate_id: mine.id, customer_id: mine.customer_id }).returning('*');
    const other = await estimateFor(colleague); // a lead since moved to someone else, and one already won
    const [moved, converted] = await trx('leads').insert([{ first_name: 'Robin', phone: '+19415550131', status: 'estimate_sent', estimate_id: mine.id, customer_id: other.customer_id }, { first_name: 'Dana', status: 'contacted', estimate_id: mine.id, customer_id: mine.customer_id, converted_at: new Date() }]).returning('*');
    expect((await call('POST', `/${mine.id}/extend`, { days: 14, silent: true })).status).toBe(200);
    expect((await read(mine.id)).expires_at.getTime()).toBeGreaterThan(mine.expires_at.getTime());
    expect(mockSend).not.toHaveBeenCalled();
    expect((await call('PATCH', `/${mine.id}`, LOST)).status).toBe(200);
    expect(await read(mine.id)).toMatchObject({ status: 'declined', disposition: 'declined_price' });
    expect(await trx('leads').where({ id: lead.id }).first()).toMatchObject({ status: 'lost', lost_reason: 'price', lost_to_competitor: null }); // as on the office's page
    expect(await trx('leads').whereIn('id', [moved.id, converted.id]).orderBy('status').pluck('status')).toEqual(['contacted', 'estimate_sent']);
    const draft = await estimateFor(me, { status: 'draft', sent_at: null });
    expect((await call('DELETE', `/${draft.id}`)).status).toBe(200);
    expect(await read(draft.id)).toBeUndefined();
  });

  test('nothing lands once the visit is given away after the first check', async () => {
    const { fenceOwnEstimate, winOnRoute } = require('../services/tech-estimate-actions');
    const mine = await estimateFor(me);
    const req = { technicianId: me.id, techRole: 'technician', technician: { can_manage_billing: true } };
    await expect(trx.transaction((inner) => fenceOwnEstimate(inner, req, mine))).resolves.toBeUndefined();
    await trx('scheduled_services').where({ id: mine.visitId }).update({ technician_id: colleague.id });
    await expect(trx.transaction((inner) => fenceOwnEstimate(inner, req, mine))).rejects.toMatchObject({ statusCode: 404 });
    await expect(trx.transaction((inner) => winOnRoute(req).beforeCommit(inner, { estimate: mine }))).rejects.toMatchObject({ statusCode: 404 });
    const save = jest.fn();
    await expect(require('../services/tech-estimate-actions').saveEdit({ ...req, body: LOST }, mine, save)).rejects.toMatchObject({ statusCode: 404 });
    expect(save).not.toHaveBeenCalled();
    // Their own switches, taken away after the first check.
    const kept = await estimateFor(me);
    const win = () => trx.transaction((inner) => winOnRoute(req).beforeCommit(inner, { estimate: kept }));
    await expect(win()).rejects.toMatchObject({ statusCode: 403 });
    await trx('technicians').where({ id: me.id }).update({ can_manage_billing: true });
    await expect(win()).resolves.toBeUndefined();
    await trx('technicians').where({ id: me.id }).update({ can_create_estimates: false });
    await expect(win()).rejects.toMatchObject({ statusCode: 404 });
    await trx('technicians').where({ id: me.id }).update({ can_create_estimates: true });
    // Still on the route, but the office turned it into a proposal, grouped it or put it away meanwhile.
    for (const [change, statusCode] of [[{ estimate_data: { proposal: { enabled: true } } }, 409], [{ estimate_group_id: randomUUID() }, 409], [{ archived_at: new Date() }, 404]]) {
      const row = await estimateFor(me, change);
      const stale = { ...row, estimate_data: {}, estimate_group_id: null, archived_at: null };
      await expect(trx.transaction((inner) => fenceOwnEstimate(inner, req, stale))).rejects.toMatchObject({ statusCode });
    }
  });

  test('delete and extend ask again inside the save, and change nothing when refused', async () => {
    const actions = require('../services/tech-estimate-actions');
    const draft = await estimateFor(me, { status: 'draft', sent_at: null });
    const mine = await estimateFor(me);
    const fence = jest.spyOn(actions, 'fenceOwnEstimate').mockRejectedValue(Object.assign(new Error('The office handles this estimate. Ask them.'), { statusCode: 409 }));
    try {
      expect((await call('DELETE', `/${draft.id}`)).status).toBe(409);
      expect((await call('POST', `/${mine.id}/extend`, { days: 7, silent: true })).status).toBe(409);
      expect(fence).toHaveBeenCalledTimes(2);
    } finally { fence.mockRestore(); }
    expect(await read(draft.id)).toMatchObject({ status: 'draft' });
    expect(await read(mine.id)).toMatchObject({ status: 'sent', expires_at: mine.expires_at });
  });

  test('marks won only with "Can handle billing", never as a prepaid year, and the admins hear about it', async () => {
    const mine = await estimateFor(me);
    const won = () => call('POST', `/${mine.id}/mark-accepted`, { billingTerm: 'prepay_annual', source: 'verbal_annual_prepay', monthlyTotal: 59, oneTimeTotal: null });
    expect((await won()).status).toBe(403);
    expect(mockWin).not.toHaveBeenCalled();
    await trx('technicians').where({ id: me.id }).update({ can_manage_billing: true });
    expect((await won()).status).toBe(403); // an admin's phone in Field view: the sign-in says no
    mockStaff = { ...me, can_manage_billing: true };
    mockWin.mockResolvedValue({ alreadyAccepted: false, warnings: ['Book the first visit'], estimate: { id: mine.id, customer_id: mine.customer_id }, conversion: { secret: 'plan row' } });
    expect(await won()).toEqual({ status: 200, body: { success: true, alreadyAccepted: false, warnings: ['Book the first visit'] } });
    expect(mockWin.mock.calls[0][0]).toMatchObject({ estimateId: mine.id, source: 'verbal_yes', billingTerm: 'standard', beforeCommit: expect.any(Function) });
    // The accept's own step before it converts anything: the price is still the one on the technician's screen.
    const { beforeConvert } = mockWin.mock.calls[0][0];
    await expect(beforeConvert(trx, { estimate: mine })).resolves.toBeUndefined();
    await expect(beforeConvert(trx, { estimate: { ...mine, monthly_total: '69.00' } })).rejects.toMatchObject({ statusCode: 409 });
    await expect(beforeConvert(trx, { estimate: { ...mine, onetime_total: '99.00' } })).rejects.toMatchObject({ statusCode: 409 });
    expect(mockBell).toHaveBeenCalledTimes(1);
    const key = () => mockBell.mock.calls.at(-1)[2].dedupeKey;
    const first = key();
    mockWin.mockResolvedValue({ alreadyAccepted: false, warnings: [], estimate: { id: randomUUID(), customer_id: mine.customer_id } });
    await won();
    expect(key()).not.toBe(first); // each won estimate rings on its own
  });

  test('marks won for a customer they added themselves, before any visit is booked', async () => {
    const { winOnRoute } = require('../services/tech-estimate-actions');
    const mine = await estimateFor(me);
    await trx('scheduled_services').where({ id: mine.visitId }).del();
    await trx('technicians').where({ id: me.id }).update({ can_manage_billing: true });
    const req = { technicianId: me.id, techRole: 'technician', technician: { can_manage_billing: true } };
    const commit = () => trx.transaction((inner) => winOnRoute(req).beforeCommit(inner, { estimate: mine }));
    await expect(commit()).rejects.toMatchObject({ statusCode: 404 });
    await trx('customers').where({ id: mine.customer_id }).update({ assigned_to: me.id });
    await expect(commit()).resolves.toBeUndefined();
  });

  test('without the estimate switch there is nothing', async () => {
    const mine = await estimateFor(me);
    await trx('technicians').where({ id: me.id }).update({ can_create_estimates: false });
    for (const request of every(mine.id)) expect([request[1], (await call(...request)).status]).toEqual([request[1], 404]);
  });
});
