/**
 * quick_move (Intelligence Bar) on REAL Postgres rows: the card, the Quick Move handler, the Quick Move engine and
 * the rebooker are all real. Proves two things the fake-database suite cannot:
 *   - an unchanged visit or plan is NOT refused: what the card pinned is what the rebooker reads under its locks;
 *   - a change that lands AFTER Confirm re-planned and BEFORE the writer runs moves nothing (Codex #10287 round 1).
 * The bar's plan move (reschedule_appointment, gap #22) runs here too: its card is SAVED to ib_pending_actions and read
 * back before Confirm, because jsonb returns object keys in its own order (2026-12-23: every such move was refused).
 * Fixtures are fictitious; every row is removed after its test. Runs in the DB-gated CI step; skips without DATABASE_URL.
 */
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/weather-forecast', () => ({
  getDailyRainOutlook: jest.fn().mockResolvedValue(null),
  getHourlyRainOutlook: jest.fn().mockResolvedValue(null),
  forecastLinkForZip: jest.fn(() => null),
}));

const { randomUUID } = require('node:crypto');
const { etDateString, addETDays, dateOnlyString } = require('../utils/datetime-et');

jest.setTimeout(120000);

postgres('quick_move is bound to the approved card (real Postgres)', () => {
  let db;
  let dispatch;
  let executeQuickMoveTool;
  const made = { customers: [], techs: [] };
  const today = etDateString();
  const day = (n) => etDateString(addETDays(new Date(), n));

  beforeAll(() => {
    const { hostname } = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(hostname)) throw new Error('Use a disposable local database');
    process.env.GATE_IB_QUICK_MOVE = 'true';
    process.env.GATE_COLLECTIVE_SERIES_ANCHOR = 'true';
    process.env.GATE_ADMIN_COLLECTIVE_MOVE = 'true';
    process.env.GATE_IB_SERIES_MOVE = 'true';
    db = require('../models/db');
    dispatch = require('../routes/admin-dispatch');
    ({ executeQuickMoveTool } = require('../services/intelligence-bar/quick-move-tools'));
  });
  // Each test leaves no visit behind: the next one's overlap check reads the same day. The connection closes even
  // when a delete fails, or Jest never exits.
  afterEach(async () => {
    jest.restoreAllMocks();
    const mine = (table) => db(table).whereIn('customer_id', made.customers);
    await db('ib_pending_actions').whereIn('requested_by', made.techs).del();
    await mine('reschedule_log').del();
    await mine('series_moves').del();
    await mine('scheduled_services').update({ visit_id: null });
    await mine('service_visits').del();
    await mine('scheduled_services').whereNotNull('parent_service_id').del();
    await mine('scheduled_services').whereNotNull('recurring_parent_id').del();
    await mine('scheduled_services').del();
    await db('customers').whereIn('id', made.customers).del();
    await db('technicians').whereIn('id', made.techs).del();
    made.customers.length = 0;
    made.techs.length = 0;
  });
  afterAll(async () => {
    delete process.env.GATE_IB_QUICK_MOVE;
    delete process.env.GATE_COLLECTIVE_SERIES_ANCHOR;
    delete process.env.GATE_ADMIN_COLLECTIVE_MOVE;
    delete process.env.GATE_IB_SERIES_MOVE;
    await db.destroy();
  });

  async function makeTech() {
    const id = randomUUID();
    await db('technicians').insert({ id, name: `Synthetic Quick ${id.slice(0, 6)}`, employment_status: 'active', field_dispatchable: true });
    made.techs.push(id);
    return id;
  }
  async function makeCustomer() {
    const id = randomUUID();
    await db('customers').insert({
      id, first_name: 'Quickzq', last_name: 'Movefixture', active: true, email: `${id}@example.invalid`, address_line1: '1 Example Way', city: 'Test City', zip: '00000',
      phone: `+1941555${String(Math.floor(Math.random() * 10000)).padStart(4, '0')}`,
    });
    made.customers.push(id);
    return id;
  }
  async function makeVisit(customerId, technicianId, over = {}) {
    const [row] = await db('scheduled_services').insert({
      id: randomUUID(), customer_id: customerId, technician_id: technicianId, service_type: 'Quarterly Pest Control', status: 'confirmed',
      scheduled_date: today, window_start: '09:00', window_end: '10:00', estimated_duration_minutes: 30, ...over,
    }).returning('*');
    return row;
  }
  // A one-time visit today, or a quarterly plan whose visit today has two later ones.
  async function fixture({ plan = false } = {}) {
    const customerId = await makeCustomer();
    const techId = await makeTech();
    if (!plan) return { customerId, techId, visit: await makeVisit(customerId, techId), later: [] };
    const base = { is_recurring: true, recurring_ongoing: true, recurring_pattern: 'quarterly' };
    const root = await makeVisit(customerId, techId, { ...base, status: 'completed', scheduled_date: day(-91) });
    const child = (over) => makeVisit(customerId, techId, { ...base, recurring_parent_id: root.id, ...over });
    const visit = await child({});
    const later = [await child({ status: 'pending', scheduled_date: day(91) }), await child({ status: 'pending', scheduled_date: day(182) })];
    return { customerId, techId, root, base, visit, later };
  }
  const input = (f) => ({ appointment_id: f.visit.id, reason: 'weather_rain', new_date: day(1), time: '1:00 PM' });
  const actor = (f) => ({ isAdmin: true, technicianId: f.techId });
  const slots = async (f) => (await db('scheduled_services').whereIn('id', [f.visit, ...f.later].map((v) => v.id)).orderBy('scheduled_date'))
    .map((r) => `${dateOnlyString(r.scheduled_date)} ${String(r.window_start).slice(0, 5)}`);
  // Confirms the card; `race` runs after Confirm re-planned, just before the handler (the gap under test).
  async function confirm(f, card, race) {
    if (race) {
      const real = dispatch.quickMoveReply;
      jest.spyOn(dispatch, 'quickMoveReply').mockImplementation(async (handler, args) => {
        if (handler === 'commit') await race();
        return real(handler, args);
      });
    }
    return executeQuickMoveTool('quick_move', { ...input(f), confirmed: true, _verified_quick_move_version: card._version }, actor(f));
  }
  async function cardOf(f) {
    const card = await executeQuickMoveTool('quick_move', input(f), actor(f));
    expect(card).toMatchObject({ preview: true, quick_move: true });
    return card;
  }

  test('an unchanged one-time visit moves as shown', async () => {
    const f = await fixture();
    expect(await confirm(f, await cardOf(f))).toMatchObject({ success: true });
    expect(await slots(f)).toEqual([`${day(1)} 13:00`]);
  });

  test('an unchanged visit with an overlap on the card moves, and says so', async () => {
    const f = await fixture();
    await makeVisit(await makeCustomer(), f.techId, { scheduled_date: day(1), window_start: '13:00', window_end: '14:00' });
    const card = await cardOf(f);
    expect(card.overlaps).toHaveLength(1);
    expect(await confirm(f, card)).toMatchObject({ success: true });
    expect(await slots(f)).toEqual([`${day(1)} 13:00`]);
  });

  test('an unchanged plan moves with every later visit the card listed', async () => {
    const f = await fixture({ plan: true });
    const card = await cardOf(f);
    expect(card.series_move.occurrences).toHaveLength(3);
    const shown = card.series_move.occurrences.map((o) => `${o.to_date} ${o.to_start.slice(0, 5)}`).sort();
    expect(await confirm(f, card)).toMatchObject({ success: true });
    expect(await slots(f)).toEqual(shown);
  });

  const group = async (f) => {
    const date = today;
    const [g] = await db('service_visits').insert({
      customer_id: f.customerId, scheduled_date: date, window_start: '09:00', window_end: '10:00', stop_seq: 1, technician_id: f.techId,
      stop_base_key: require('../services/visit-groups').stopBaseKey({ propertyId: null, customerId: f.customerId, scheduledDate: date }),
      group_family: 'recurring_property_service', status: 'open', created_by: 'test',
    }).returning('id');
    const partner = await makeVisit(f.customerId, f.techId);
    await db('scheduled_services').whereIn('id', [f.visit.id, partner.id]).update({ visit_id: g.id });
  };
  const edit = (patch) => (f) => db('scheduled_services').where({ id: f.visit.id }).update(patch);
  const races = [
    ['its time changed', edit({ window_start: '11:00', window_end: '12:00' })],
    ['it was grouped with another service', group],
    ['another visit took the new time', async (f) => makeVisit(await makeCustomer(), f.techId, { scheduled_date: day(1), window_start: '13:00', window_end: '14:00' })],
    ['it got another technician', async (f) => edit({ technician_id: await makeTech() })(f)],
    ['a follow-up visit was linked to it', (f) => makeVisit(f.customerId, f.techId, { parent_service_id: f.visit.id, source_action: 'ai_call_pipeline_followup', status: 'pending', customer_confirmed: false, scheduled_date: day(14) })],
  ];
  test.each(races)('guard: a one-time visit does not move when %s after the last check', async (_label, change) => {
    const f = await fixture();
    let before;
    const out = await confirm(f, await cardOf(f), async () => { await change(f); before = await slots(f); });
    expect(out).toMatchObject({ code: 'not_moved' });
    expect(await slots(f)).toEqual(before);
  });

  test.each([
    ...races,
    ['a later visit moved', (f) => db('scheduled_services').where({ id: f.later[0].id }).update({ window_start: '15:00', window_end: '16:00' })],
    ['a later visit was added', (f) => makeVisit(f.customerId, f.techId, { ...f.base, recurring_parent_id: f.root.id, status: 'pending', scheduled_date: day(273) })],
  ])('guard: no visit of a plan moves when %s after the last check', async (_label, change) => {
    const f = await fixture({ plan: true });
    let before;
    const out = await confirm(f, await cardOf(f), async () => { await change(f); before = await slots(f); });
    expect(out).toMatchObject({ code: 'not_moved' });
    expect(await slots(f)).toEqual(before);
  });

  // The plan-move card as the route stores it, claimed by Confirm: what comes back is what Postgres kept.
  async function savedPlanMove(f) {
    const PendingActions = require('../services/intelligence-bar/pending-actions');
    const { planSeriesMove } = require('../services/intelligence-bar/series-move');
    const newDate = day(1);
    const { plan, refusal } = await planSeriesMove({ appointmentId: f.visit.id, newDate, window: { start: '13:00', end: '14:00' } });
    expect(refusal).toBeUndefined();
    const card = await PendingActions.createPendingAction({
      toolName: 'reschedule_appointment', requestedBy: f.techId, summary: 'Synthetic plan move',
      params: { appointment_id: f.visit.id, new_date: newDate, new_time_window: '1:00 PM', _series_move: plan },
    });
    const { params } = await db('ib_pending_actions').where({ id: card.id }).first('params');
    return { plan, params };
  }
  const confirmPlanMove = (f, params) => require('../services/intelligence-bar/tools')
    .executeTool('reschedule_appointment', params, { ...actor(f), confirmed: true });

  test('guard: an unchanged plan-move card still moves the plan after its save to the database', async () => {
    const f = await fixture({ plan: true });
    await makeVisit(await makeCustomer(), f.techId, { scheduled_date: day(1), window_start: '13:00', window_end: '14:00' });
    const { plan, params } = await savedPlanMove(f);
    expect(plan.occurrences).toHaveLength(3);
    expect(plan.conflict_snapshot).toHaveLength(1);
    // The fault itself: same content, other key order.
    expect(params._series_move).toEqual(plan);
    expect(JSON.stringify(params._series_move)).not.toBe(JSON.stringify(plan));
    expect(await confirmPlanMove(f, params)).toMatchObject({ success: true, plan_move: true, visits_moved: 3 });
    expect(await slots(f)).toEqual(plan.occurrences.map((o) => `${o.to_date} ${o.to_start.slice(0, 5)}`).sort());
  });

  test.each([
    ['a later visit changed its window', (f) => db('scheduled_services').where({ id: f.later[0].id }).update({ window_start: '15:00', window_end: '16:00' })],
    ['a later visit changed its date', (f) => db('scheduled_services').where({ id: f.later[1].id }).update({ scheduled_date: day(183) })],
    ['another visit took the new time', async (f) => makeVisit(await makeCustomer(), f.techId, { scheduled_date: day(1), window_start: '13:00', window_end: '14:00' })],
  ])('guard: a saved plan-move card moves nothing when %s', async (_label, change) => {
    const f = await fixture({ plan: true });
    const { params } = await savedPlanMove(f);
    await change(f);
    const before = await slots(f);
    expect(await confirmPlanMove(f, params)).toMatchObject({ preview_changed: true });
    expect(await slots(f)).toEqual(before);
  });
});
