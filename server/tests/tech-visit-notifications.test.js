// These are the alerts as a technician gets them; tech-alerts-off*.test.js covers the switch off.
process.env.GATE_TECH_ALERTS = 'true';

// tech-visit-notifications.js — the assigned field tech's card + one-line
// push for assignment / removal / move / cancel (Field Team Program Phase 0
// item 2). Silent rules are the contract: gate off, the actor's own change,
// a non-assignable recipient. A push failure never loses the card.
// The feed insert, as (technicianId, row) with the payload parsed back —
// resolve false to fail the insert.
const mockWriteCard = jest.fn().mockResolvedValue(undefined);
const mockSendToAdminUser = jest.fn().mockResolvedValue({ subscriptions: 1, sent: 1 });
const mockSendOpts = [];
// Runs inside the sender right before beforeHandoff: a change that lands
// between composing a push and handing it to the provider.
let mockBeforeLeg = null;
// A multi-device fan-out, one entry per device ({ sent }), like the real
// sender: a recheck before each leg, onDelivered for each device that has it.
let mockLegs = null;
let mockLegsSent = [];
// What each device that got the push shows as its second line, in order.
let mockLegBodies = [];
// The device row the sender hands the per-device form: a leg's own (its
// platform, default the staff app on an iPhone), or one default device.
// A staff-app row's route data, as the sender reads it (subscription_data).
const mockRouteData = JSON.stringify({ topic: 'com.wavespestcontrol.wavespay', environment: 'production', session_exp: 4102444800 });
const mockDefaultDevice = { id: 'dev-1', platform: 'ios', device_token: 'tok-dev-1', subscription_data: mockRouteData };
const mockDeviceOf = (leg) => (leg
  ? { id: leg.id, platform: leg.platform === undefined ? 'ios' : leg.platform, device_token: leg.token || `tok-${leg.id}`, subscription_data: leg.data || mockRouteData }
  : mockDefaultDevice);
// The notification one device gets: the sender's per-device form (a function
// of the staff id and the device row) or one notification for every device.
const mockAsDevice = (id, notification, leg) => (typeof notification === 'function'
  ? notification(id, mockDeviceOf(leg))
  : notification);
// The staff-app sign-ups namedDevices reads at a handoff: null = every iOS
// device the mock sender presents; an Error = the read fails.
let mockStaffAppRows = null;
// Runs after a leg's beforeHandoff passed, while that leg is "in flight".
let mockAfterCheck = null;

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
// The sender's two-step filter, as namedDevices reapplies it: none by default.
let mockMfaFilter = (query) => query;
jest.mock('../services/push-notifications', () => ({
  staffMfaPushFilter: (query) => mockMfaFilter(query),
  // Options are recorded apart, so the copy assertions below stay about the
  // notification itself. Like the real sender, beforeHandoff runs at the
  // device's final boundary; false sends nothing.
  sendToAdminUser: async (id, notification, opts) => {
    mockSendOpts.push(opts);
    if (mockLegs) {
      let sent = 0;
      for (const leg of mockLegs) {
        if (mockBeforeLeg) await mockBeforeLeg(leg);
        if (opts && typeof opts.beforeHandoff === 'function' && (await opts.beforeHandoff()) === false) {
          return { subscriptions: mockLegs.length, sent, superseded: true };
        }
        if (mockAfterCheck) await mockAfterCheck(leg);
        if (leg.sent) {
          sent += 1;
          mockLegsSent.push(leg.id);
          mockLegBodies.push(mockAsDevice(id, notification, leg).body);
          if (opts.onDelivered) opts.onDelivered({ id: leg.id });
        }
      }
      if (!sent) return { subscriptions: mockLegs.length, sent: 0, failed: mockLegs.length };
      return mockSendToAdminUser(id, mockAsDevice(id, notification));
    }
    if (mockBeforeLeg) await mockBeforeLeg();
    if (opts && typeof opts.beforeHandoff === 'function' && (await opts.beforeHandoff()) === false) return { superseded: true };
    return mockSendToAdminUser(id, mockAsDevice(id, notification));
  },
}));

// The kinds this technician turned down on the notification settings.
const mockTurnedDown = new Set();
jest.mock('../services/alert-choice-scope', () => ({ turnedDown: async (_, alert) => mockTurnedDown.has(alert) }));

const db = require('../models/db');
// The card transaction (lock + check + insert) runs against the same mock.
const transactions = [];
db.transaction = (fn) => { transactions.push(fn); return fn(db); };
// The SQL text (what the update mock reads) with its bindings beside it.
db.raw = jest.fn((sql, bindings) => ({ sql, bindings, toString: () => sql }));
let cardSeq = 0;
// Every written card, as stored, so the summary's claim (an UPDATE … RETURNING
// over held cards) runs against what deliver() wrote.
const cardRows = [];
// The lease cutoff the last bundle sweep read claims against.
let bundleLeaseCutoff = null;
// How many bundle clears (payload - 'push_bundle') fail before one succeeds.
let mockClearFailures = 0;
// How many claim renewals (a bundle's handoff recheck) throw before one succeeds.
let mockRenewFailures = 0;
function cardsTable() {
  let runFilter = null;
  let idFilter = null;
  // The bundle sweep filters on its own mark (payload->>'push_bundle'), its
  // claim token (payload->>'push_claim') and a lease cutoff.
  let bundleFilter = false;
  let claimFilter = null;
  let leaseCutoff = null;
  let techFilter = null;
  let notInFilter = null;
  const held = (r) => (bundleFilter ? r.payload.push_bundle : r.payload.push_held_run);
  const claimOpen = (r) => !r.payload.push_claimed_at
    || (leaseCutoff != null && new Date(r.payload.push_claimed_at).getTime() < new Date(leaseCutoff).getTime());
  const chain = {
    whereIn: jest.fn((col, vals) => { if (col === 'id') idFilter = vals.map(String); return chain; }),
    where: jest.fn((col, val) => { if (col === 'technician_id') techFilter = String(val); return chain; }),
    whereNotIn: jest.fn((col, vals) => { if (col === 'id') notInFilter = vals.map(String); return chain; }),
    // The bundle's "a held card of this tech outside the bundle" read.
    first: jest.fn(async () => {
      const row = cardRows.find((r) => held(r) && !r.dismissed_at
        && (!techFilter || String(r.technician_id) === techFilter) && (!notInFilter || !notInFilter.includes(String(r.id))));
      return row ? { id: row.id } : undefined;
    }),
    whereNull: jest.fn(() => chain),
    whereRaw: jest.fn((sql, bindings) => {
      if (/push_held_run' = \?/.test(sql)) runFilter = String(bindings[0]);
      if (/push_bundle' IS NOT NULL/.test(sql)) bundleFilter = true;
      if (/push_claimed_at'\)::timestamptz < \?/.test(sql)) {
        leaseCutoff = bindings[0];
        if (bundleFilter) bundleLeaseCutoff = bindings[0];
      }
      if (/push_claim' = \?/.test(sql)) claimFilter = String(bindings[0]);
      return chain;
    }),
    // By ids: the bundle's read of which of its cards are still uncleared.
    // Otherwise the sweep's read of held, unclaimed, uncleared bundle cards.
    select: jest.fn(async () => {
      // The ownership read: the cards still carrying this sweep's token.
      if (claimFilter) return cardRows.filter((r) => idFilter.includes(String(r.id)) && r.payload.push_claim === claimFilter).map((r) => ({ id: r.id }));
      if (idFilter) return cardRows.filter((r) => idFilter.includes(String(r.id)) && !r.dismissed_at).map((r) => ({ id: r.id }));
      return cardRows.filter((r) => held(r) && claimOpen(r) && !r.dismissed_at)
        .map((r) => ({ id: r.id, technician_id: r.technician_id, created_at: r.created_at }));
    }),
    modify: jest.fn((fn) => { fn(chain); return chain; }),
    // The summary's three writes, told apart by their payload expression:
    // claim (stamp push_claimed_at, RETURNING), confirm (drop both marks) and
    // release (drop the claim). db.raw returns its SQL text here.
    update: jest.fn(({ payload }) => {
      const sql = String(payload);
      const [claimedAt, token] = (payload && payload.bindings) || [];
      const apply = () => {
        // A claim renewal: this owner's cards get a fresh claim time.
        if (sql.includes("jsonb_set(payload, '{push_claimed_at}'")) {
          if (mockRenewFailures > 0) {
            mockRenewFailures -= 1;
            throw new Error('db down');
          }
          const mine = cardRows.filter((r) => idFilter.includes(String(r.id)) && r.payload.push_claim === claimFilter);
          for (const r of mine) r.payload.push_claimed_at = claimedAt;
          return mine.map((r) => ({ id: r.id }));
        }
        if (sql.includes("jsonb_build_object('push_claimed_at'")) {
          const claimed = cardRows.filter((r) => held(r) && claimOpen(r) && !r.dismissed_at
            && (!runFilter || r.payload.push_held_run === runFilter)
            && (!techFilter || String(r.technician_id) === techFilter)
            && (!idFilter || idFilter.includes(String(r.id))));
          for (const r of claimed) {
            r.payload.push_claimed_at = claimedAt || 'now';
            if (token) r.payload.push_claim = token;
          }
          return claimed.map((r) => ({ id: r.id, technician_id: r.technician_id, payload: { ...r.payload }, created_at: r.created_at }));
        }
        if (sql.includes("- 'push_bundle'") && mockClearFailures > 0) {
          mockClearFailures -= 1;
          throw new Error('write refused');
        }
        let rows = idFilter
          ? cardRows.filter((r) => idFilter.includes(String(r.id)))
          : cardRows.filter((r) => held(r) && (!runFilter || r.payload.push_held_run === runFilter));
        if (claimFilter) rows = rows.filter((r) => r.payload.push_claim === claimFilter);
        for (const r of rows) {
          delete r.payload.push_claimed_at;
          if (sql.includes("- 'push_claim'")) delete r.payload.push_claim;
          if (sql.includes("- 'push_held_run'")) delete r.payload.push_held_run;
          if (sql.includes("- 'push_bundle'")) delete r.payload.push_bundle;
        }
        return rows.length;
      };
      return { returning: jest.fn(async () => apply()), then: (res, rej) => Promise.resolve().then(apply).then(res, rej), catch: (fn) => Promise.resolve().then(apply).catch(fn) };
    }),
  };
  return {
    ...chain,
    insert: jest.fn((row) => ({
      returning: jest.fn(async () => {
        const stored = { ...row, payload: JSON.parse(row.payload), created_at: new Date() };
        const ok = await mockWriteCard(row.technician_id, stored);
        if (ok === false) throw new Error('insert failed');
        cardSeq += 1;
        stored.id = `card-${cardSeq}`;
        cardRows.push(stored);
        return [{ id: stored.id }];
      }),
    })),
  };
}

// The push recheck's "is there a NEWER card for this tech + visit?" query,
// answered by newerCard (null = this notice's card is still the newest).
let newerCard = null;
let lastNewerChain = null;
// newerFromRows: answer from the stored cards instead — a later card for the
// same tech and visit (insertion order stands in for (created_at, id)).
let newerFromRows = false;
function newerCardsQuery() {
  const c = {};
  const asked = {};
  for (const m of ['whereIn']) c[m] = jest.fn(() => c);
  // The bundle's read: not one of its own cards, and written after them.
  c.whereNotIn = jest.fn((col, vals) => { if (col === 'n.id') asked.notIn = vals.map(String); return c; });
  c.where = jest.fn((col, val) => { if (col === 'n.technician_id') asked.tech = String(val); return c; });
  c.whereRaw = jest.fn((sql, bindings) => { if (/visit_id' = \?/.test(sql)) asked.visit = String(bindings[0]); return c; });
  c.whereNot = jest.fn((col, val) => { if (col === 'n.id') asked.card = String(val); return c; });
  c.first = jest.fn(async () => {
    if (newerCard || !newerFromRows) return newerCard;
    if (asked.notIn) {
      const lastOwn = Math.max(...asked.notIn.map((id) => cardRows.findIndex((r) => String(r.id) === id)));
      const later = cardRows.slice(lastOwn + 1).find((r) => !asked.notIn.includes(String(r.id))
        && String(r.technician_id) === asked.tech && String(r.payload.visit_id) === asked.visit);
      return later ? { id: later.id } : null;
    }
    const at = cardRows.findIndex((r) => String(r.id) === asked.card);
    const later = cardRows.slice(at + 1).find((r) => String(r.technician_id) === asked.tech && String(r.payload.visit_id) === asked.visit);
    return later ? { id: later.id } : null;
  });
  lastNewerChain = c;
  return c;
}
const logger = require('../services/logger');
const notices = require('../services/tech-visit-notifications');

const TECH = { id: 'tech-1', name: 'Tech One', employment_status: 'active', field_dispatchable: true };
const ADAM_ID = '11111111-1111-4111-8111-111111111111';
const ADAM = { id: ADAM_ID, name: 'Adam Benetti', employment_status: 'active', field_dispatchable: true };
const VISIT = {
  id: 'visit-1', service_type: 'Pest Control', scheduled_date: '2026-09-10', window_start: '09:00:00', window_end: '11:00:00',
  technician_id: 'tech-1', status: 'confirmed', cust_first_name: 'Ana', cust_last_name: 'Ruiz', cust_address: '4312 Cortez Rd W', cust_city: 'Bradenton',
};

function chain(first, firstImpl = null) {
  const c = {};
  for (const m of ['where', 'leftJoin', 'select', 'forShare']) c[m] = jest.fn(() => c);
  c.first = jest.fn(firstImpl || (async () => first));
  return c;
}

// namedDevices' read of a tech's staff-app sign-ups, as the query asked.
let lastStaffAppQuery = null;
function staffAppChain() {
  const c = { calls: [] };
  for (const m of ['join', 'where', 'whereIn', 'whereNull', 'whereRaw']) {
    c[m] = jest.fn((...args) => { c.calls.push([m, ...args]); return c; });
  }
  c.select = jest.fn(async () => {
    if (mockStaffAppRows instanceof Error) throw mockStaffAppRows;
    if (mockStaffAppRows) return mockStaffAppRows;
    const devices = mockLegs ? mockLegs.map(mockDeviceOf) : [mockDefaultDevice];
    return devices.filter((d) => d.platform === 'ios').map((d) => ({ id: d.id, device_token: d.device_token, subscription_data: d.subscription_data }));
  });
  lastStaffAppQuery = c;
  return c;
}

// technicians rows by id; one visit row for scheduled_services.
// visits: rows by id (the loader's where('s.id', id)), for tests with several visits.
function visitsChain(visits) {
  let id = null;
  const c = {};
  for (const m of ['leftJoin', 'select', 'forShare']) c[m] = jest.fn(() => c);
  c.where = jest.fn((col, val) => { if (col === 's.id') id = val; return c; });
  c.first = jest.fn(async () => visits[id] || null);
  return c;
}

function prime({ techs = { 'tech-1': TECH, [ADAM_ID]: ADAM }, visit = VISIT, visits = null } = {}) {
  newerCard = null;
  db.mockImplementation((table) => {
    if (table === 'technicians') {
      const c = chain(null);
      c.where = jest.fn((arg) => { c.first = jest.fn(async () => techs[arg.id] || null); return c; });
      return c;
    }
    if (table === 'scheduled_services as s') return visits ? visitsChain(visits) : chain(visit);
    if (table === 'push_subscriptions as ps') return staffAppChain();
    if (table === 'tech_notifications') return cardsTable();
    if (table === 'tech_notifications as n') return newerCardsQuery();
    if (table === 'tech_notifications as o') {
      const c = {};
      for (const m of ['whereIn', 'max']) c[m] = jest.fn(() => c);
      return c;
    }
    throw new Error(`unexpected table ${table}`);
  });
}

// A non-auto-dispatch mover's push is held for the bundle sweep; this runs the
// sweep once the tech's changes have gone quiet. The auto-dispatch actor is
// never bundled and, outside a run, pushes on its own at once.
const flushNow = () => notices.flushBundledPushes({ now: new Date(Date.now() + notices.BUNDLE_QUIET_MS + 1000) });

test('a change starts quiet only when no card in the push touches today or tomorrow; a card with no date rings', () => {
  const { visitAlertKind } = require('../services/tech-visit-notifications')._test;
  const { etDateString, addETDays } = require('../utils/datetime-et');
  const day = (n) => etDateString(addETDays(new Date(), n));
  const later = { date: day(5), previous_date: day(4) };
  expect(visitAlertKind('rescheduled', [later])).toBe('tech_visit_later');
  expect(visitAlertKind('assigned', [{ date: day(2) }])).toBe('tech_visit_later');
  for (const soon of [{ date: day(0) }, { date: day(1) }, { date: day(5), previous_date: day(0) }, { date: day(5), prior_day_unknown: true }, {}]) {
    expect(visitAlertKind('rescheduled', [later, soon])).toBe('tech_visit_rescheduled');
  }
});

describe('notifyTechVisitChange', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.GATE_TECH_VISIT_NOTIFICATIONS = 'true';
    prime();
  });
  afterAll(() => { delete process.env.GATE_TECH_VISIT_NOTIFICATIONS; });

  test('gate off (unset) → nothing is read or written', async () => {
    delete process.env.GATE_TECH_VISIT_NOTIFICATIONS;
    const out = await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'assigned', technicianId: 'tech-1', actorId: ADAM_ID });
    expect(out).toEqual({ sent: false, skipped: 'gate_off' });
    expect(db).not.toHaveBeenCalled();
    expect(mockWriteCard).not.toHaveBeenCalled();
  });

  test('the actor is never told about their own change (Adam assigning Adam)', async () => {
    const out = await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'assigned', technicianId: ADAM_ID, actorId: ADAM_ID });
    expect(out).toEqual({ sent: false, skipped: 'self' });
    expect(mockWriteCard).not.toHaveBeenCalled();
    expect(mockSendToAdminUser).not.toHaveBeenCalled();
  });

  test.each([
    ['prospective placeholder', { employment_status: 'prospective', field_dispatchable: false }],
    ['inactive account', { employment_status: 'inactive', field_dispatchable: true }],
    ['office-only admin', { employment_status: 'active', field_dispatchable: false }],
  ])('a %s never receives a card or a push', async (_label, row) => {
    prime({ techs: { 'tech-9': { id: 'tech-9', name: 'Tech Nine', ...row }, [ADAM_ID]: ADAM } });
    const out = await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'assigned', technicianId: 'tech-9', actorId: ADAM_ID });
    expect(out).toEqual({ sent: false, skipped: 'not_assignable' });
    expect(mockWriteCard).not.toHaveBeenCalled();
  });

  test('assigned: one feed row with the composed card + the push naming the visit', async () => {
    const out = await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'assigned', technicianId: 'tech-1', actorId: ADAM_ID });
    expect(out).toEqual({ sent: true });
    expect(mockWriteCard).toHaveBeenCalledTimes(1);
    const [techId, row] = mockWriteCard.mock.calls[0];
    expect(techId).toBe('tech-1');
    expect(row.type).toBe('visit_assigned');
    expect(row.message).toBe('New visit on your route: Ruiz — Pest Control · Thu Sep 10, 9–11 AM · 4312 Cortez Rd W, Bradenton · Assigned by Adam');
    expect(row.payload).toMatchObject({
      kind: 'assigned', visit_id: 'visit-1', headline: 'New visit on your route', customer_name: 'Ruiz',
      service_type: 'Pest Control', when: 'Thu Sep 10, 9–11 AM', address: '4312 Cortez Rd W, Bradenton', actor: 'by Adam',
      customer_full_name: 'Ana Ruiz', street: '4312 Cortez Rd W',
    });
    // Owner 2026-11-18 (replacing the one-line ruling of 2026-09-05): the
    // push's second line names the customer in full, the service, the time
    // and the street.
    await flushNow();
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({
      title: 'You have a new visit on your route',
      body: 'Ana Ruiz · Pest Control\nThu Sep 10, 9–11 AM · 4312 Cortez Rd W',
      url: '/admin/dispatch?tab=schedule&date=2026-09-10&appointment=visit-1&alert=visit', tag: 'visit-visit-1',
    }));
  });

  test('tracking push keeps generic title + PII-free deep link, and sends customer details only to verified staff devices (2026-12-18)', async () => {
    const tracking = {
      technicianId: 'tech-1',
      visitId: 'visit-1',
      stage: 1,
      promisedWindow: { start_at: '2026-09-10T13:00:00.000Z', end_at: '2026-09-10T15:00:00.000Z' },
      pushTitle: 'Arrival window passed',
      pushBody: 'Stale Name · Pest Control · Thu Sep 10, 9–11 AM',
      url: '/admin/dispatch?tab=schedule&date=2026-09-10&appointment=visit-1&alert=arrival',
      cardId: null,
    };
    await notices.pushTrackingNotice(tracking);
    // Verified iOS Waves Admin device gets live customer full name + service + promised window.
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({
      title: 'Arrival window passed',
      body: 'Ana Ruiz · Pest Control · Thu Sep 10, 9–11 AM',
      url: '/admin/dispatch?tab=schedule&date=2026-09-10&appointment=visit-1&alert=arrival',
      tag: 'visit-visit-1',
    }));
    // Unverified device (no matching staff app iOS subscription) gets body stripped to ''.
    mockSendToAdminUser.mockClear();
    mockStaffAppRows = [];
    try {
      await notices.pushTrackingNotice(tracking);
      expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({
        title: 'Arrival window passed',
        body: '',
        url: '/admin/dispatch?tab=schedule&date=2026-09-10&appointment=visit-1&alert=arrival',
      }));
    } finally {
      mockStaffAppRows = null;
    }
  });

  test('before the window ends the tracking push says to leave, and names the customer only on a verified staff phone', async () => {
    const end = new Date(Date.now() + 35 * 60000);
    const promisedWindow = { start_at: new Date(end.getTime() - 120 * 60000).toISOString(), end_at: end.toISOString() };
    const mocks = { technicianId: 'tech-1', visitId: 'visit-1', stage: 1, promisedWindow, pushTitle: 'Leave now for your visit', url: '/admin/dispatch?tab=schedule&date=2026-09-10&appointment=visit-1&alert=arrival', cardId: null };
    await notices.pushTrackingNotice(mocks);
    const named = mockSendToAdminUser.mock.calls[0][1];
    expect(named.title).toBe('Leave now for Ana Ruiz');
    expect(named.body).toMatch(/^Pest Control · /);
    mockSendToAdminUser.mockClear();
    mockStaffAppRows = [];
    try {
      await notices.pushTrackingNotice(mocks);
      expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({ title: 'Leave now for your visit', body: '' }));
    } finally {
      mockStaffAppRows = null;
    }
  });

  test('unassigned names who has it now; rescheduled carries the previous slot; cancelled names the actor', async () => {
    // Each card is prepared against the row the change COMMITTED.
    prime({ visit: { ...VISIT, technician_id: ADAM_ID } });
    await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'unassigned', technicianId: 'tech-1', actorId: ADAM_ID });
    expect(mockWriteCard.mock.calls[0][1]).toMatchObject({
      type: 'visit_unassigned',
      payload: { headline: 'Moved off your route', now_with: 'Adam Benetti', actor: 'by Adam' },
    });

    prime();
    await notices.notifyTechVisitChange({
      visitId: 'visit-1', kind: 'rescheduled', technicianId: 'tech-1', actorId: 'customer_self_serve',
      previous: { date: '2026-09-09', windowStart: '13:00', windowEnd: '15:00' },
    });
    expect(mockWriteCard.mock.calls[1][1]).toMatchObject({
      type: 'visit_rescheduled',
      payload: { headline: 'Visit moved', previous_when: 'Wed Sep 9, 1–3 PM', when: 'Thu Sep 10, 9–11 AM', actor: 'by the customer online' },
    });

    prime({ visit: { ...VISIT, status: 'cancelled' } });
    await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'cancelled', technicianId: 'tech-1', actorId: ADAM_ID });
    expect(mockWriteCard.mock.calls[2][1]).toMatchObject({
      type: 'visit_cancelled',
      payload: { headline: 'Visit cancelled', actor: 'by Adam' },
    });
    await flushNow();
    expect(mockSendToAdminUser).toHaveBeenLastCalledWith('tech-1', expect.objectContaining({
      title: 'A visit on your route was cancelled', body: 'Ana Ruiz · Pest Control\nThu Sep 10, 9–11 AM · 4312 Cortez Rd W',
    }));
  });

  test('a text-reply move (reschedule-sms actor customer_sms) reads "by text", not "online"', async () => {
    await notices.notifyTechVisitChange({
      visitId: 'visit-1', kind: 'rescheduled', technicianId: 'tech-1', actorId: 'customer_sms',
      previous: { date: '2026-09-09', windowStart: '13:00', windowEnd: '15:00' },
    });
    expect(mockWriteCard.mock.calls[0][1].payload.actor).toBe('by the customer by text');
    // The SMS move executor's own initiator (an accepted offer) reads the same.
    await notices.notifyTechVisitChange({
      visitId: 'visit-1', kind: 'rescheduled', technicianId: 'tech-1', actorId: require('../services/sms-scheduling-act').INITIATED_BY,
      previous: { date: '2026-09-09', windowStart: '13:00', windowEnd: '15:00' },
    });
    expect(mockWriteCard.mock.calls[1][1].payload.actor).toBe('by the customer by text');
  });

  test('a card the committed row already contradicts is dropped (deploy overlap: two instances, two queues)', async () => {
    // assigned / rescheduled: the row must still name the recipient.
    prime({ visit: { ...VISIT, technician_id: ADAM_ID } });
    expect(await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'assigned', technicianId: 'tech-1' })).toEqual({ sent: false, skipped: 'stale' });
    expect(await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'rescheduled', technicianId: 'tech-1' })).toEqual({ sent: false, skipped: 'stale' });
    // unassigned: the row must NOT name them any more.
    prime();
    expect(await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'unassigned', technicianId: 'tech-1' })).toEqual({ sent: false, skipped: 'stale' });
    // cancelled: a compensated (reverted) cancel never reaches the tech.
    expect(await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'cancelled', technicianId: 'tech-1' })).toEqual({ sent: false, skipped: 'stale' });
    // assigned / rescheduled on a visit that has since ended: nothing to announce.
    prime({ visit: { ...VISIT, status: 'cancelled' } });
    expect(await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'assigned', technicianId: 'tech-1' })).toEqual({ sent: false, skipped: 'stale' });
    prime({ visit: { ...VISIT, status: 'completed' } });
    expect(await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'rescheduled', technicianId: 'tech-1' })).toEqual({ sent: false, skipped: 'stale' });
    expect(mockWriteCard).not.toHaveBeenCalled();
    expect(mockSendToAdminUser).not.toHaveBeenCalled();
  });

  test('a visit skipped by a plan pause tells its tech the stop left the route; an unskipped live row does not', async () => {
    prime({ visit: { ...VISIT, status: 'skipped' } });
    expect(await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'cancelled', technicianId: 'tech-1', previousStatus: 'confirmed' })).toEqual({ sent: true });
    expect(mockWriteCard.mock.calls[0][1]).toMatchObject({ type: 'visit_cancelled' });
    prime();
    expect(await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'cancelled', technicianId: 'tech-1', previousStatus: 'confirmed' })).toEqual({ sent: false, skipped: 'stale' });
  });

  test('a moved-off card on a visit that has since ended names the terminal state, never "Now with B" (the previous holder still hears it)', async () => {
    prime({ visit: { ...VISIT, status: 'completed', technician_id: ADAM_ID } });
    await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'unassigned', technicianId: 'tech-1', actorId: ADAM_ID });
    expect(mockWriteCard.mock.calls[0][1]).toMatchObject({
      type: 'visit_unassigned',
      payload: { headline: 'Moved off your route', now_with: null, ended: 'completed', actor: 'by Adam' },
    });
    expect(mockWriteCard.mock.calls[0][1].message).toContain('Now completed');
    expect(mockWriteCard.mock.calls[0][1].message).not.toContain('Now with');
    prime({ visit: { ...VISIT, status: 'no_show', technician_id: ADAM_ID } });
    await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'unassigned', technicianId: 'tech-1' });
    expect(mockWriteCard.mock.calls[1][1].payload).toMatchObject({ now_with: null, ended: 'a no-show' });
    // A live visit still names the holder.
    prime({ visit: { ...VISIT, technician_id: ADAM_ID } });
    await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'unassigned', technicianId: 'tech-1' });
    expect(mockWriteCard.mock.calls[2][1].payload).toMatchObject({ now_with: 'Adam Benetti', ended: null });
  });

  test('a voice-agent booking still pending office review is silent to everyone — reassigned, moved, or cancelled; once confirmed it announces', async () => {
    prime({ visit: { ...VISIT, status: 'pending', source_action: 'voice_agent' } });
    expect(await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'assigned', technicianId: 'tech-1' })).toEqual({ sent: false, skipped: 'stale' });
    expect(await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'rescheduled', technicianId: 'tech-1' })).toEqual({ sent: false, skipped: 'stale' });
    prime({ visit: { ...VISIT, status: 'pending', source_action: 'voice_agent', technician_id: ADAM_ID } });
    expect(await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'unassigned', technicianId: 'tech-1' })).toEqual({ sent: false, skipped: 'stale' });
    // Cancelled straight from pending: the row reads cancelled now, so the
    // writer's pre-transition status is what keeps it silent.
    prime({ visit: { ...VISIT, status: 'cancelled', source_action: 'voice_agent' } });
    expect(await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'cancelled', technicianId: 'tech-1', previousStatus: 'pending' })).toEqual({ sent: false, skipped: 'stale' });
    expect(mockWriteCard).not.toHaveBeenCalled();
    // A confirmed voice booking that is cancelled DOES tell its tech.
    expect(await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'cancelled', technicianId: 'tech-1', previousStatus: 'confirmed' })).toEqual({ sent: true });
    // A pending row from any OTHER creator (announced at insert) still notifies.
    prime({ visit: { ...VISIT, status: 'pending', source_action: 'outbound_callback' } });
    expect(await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'assigned', technicianId: 'tech-1' })).toEqual({ sent: true });
    prime({ visit: { ...VISIT, status: 'confirmed', source_action: 'voice_agent' } });
    expect(await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'assigned', technicianId: 'tech-1' })).toEqual({ sent: true });
  });

  test('a failed feed insert means NO push for that card (a push with no card behind it sends the tech to an empty feed)', async () => {
    mockWriteCard.mockResolvedValueOnce(false);
    const out = await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'assigned', technicianId: 'tech-1', actorId: 'auto_dispatch' });
    expect(out).toEqual({ sent: false, skipped: 'error' });
    expect(mockSendToAdminUser).not.toHaveBeenCalled();
    // The insert error's message carries the SQL with its bound values (the
    // customer's name and address) — the log line names the visit and the
    // driver code only.
    const logged = logger.error.mock.calls.map((c) => c[0]).join('\n');
    expect(logged).toContain('card not written for visit visit-1');
    expect(logged).not.toContain('insert failed');
    expect(logged).not.toContain('Ruiz');
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('card not written'));
  });

  test('the card carries the unit (line 2) — the tech has no details link to find the door', async () => {
    prime({ visit: { ...VISIT, address_line2: 'Apt 4' } });
    await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'assigned', technicianId: 'tech-1' });
    expect(mockWriteCard.mock.calls[0][1].payload.address).toBe('4312 Cortez Rd W, Apt 4, Bradenton');
    prime({ visit: { ...VISIT, service_address_line1: '88 Palm Ave', address_line2: 'Unit 12', service_address_city: 'Parrish' } });
    await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'assigned', technicianId: 'tech-1' });
    expect(mockWriteCard.mock.calls[1][1].payload.address).toBe('88 Palm Ave, Unit 12, Parrish');
    // The line-2 column is the canonical stamped-vs-customer resolution, on the visit read.
    expect(db.raw).toHaveBeenCalledWith(expect.stringContaining('as address_line2'));
  });

  test('the card names the visit\'s stamped service address when one exists (a different property than the address on file)', async () => {
    prime({ visit: { ...VISIT, service_address_line1: '88 Palm Ave', service_address_city: 'Parrish' } });
    await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'assigned', technicianId: 'tech-1', actorId: ADAM_ID });
    expect(mockWriteCard.mock.calls[0][1].payload.address).toBe('88 Palm Ave, Parrish');
  });

  test('the committed snapshot fills the card when it matches the row; a snapshot the row has moved past is dropped (the later move\'s own card lands)', async () => {
    // Matching snapshot (the hook wrote exactly what the row holds): fills the card.
    await notices.notifyTechVisitChange({
      visitId: 'visit-1', kind: 'assigned', technicianId: 'tech-1', actorId: ADAM_ID,
      snapshot: { date: '2026-09-10', windowStart: '09:00', windowEnd: '11:00' },
    });
    expect(mockWriteCard.mock.calls[0][1].payload.when).toBe('Thu Sep 10, 9–11 AM');
    await flushNow();
    expect(mockSendToAdminUser).toHaveBeenCalledTimes(1);
    jest.clearAllMocks();
    // Superseded: the row was moved again after this hook committed.
    const out = await notices.notifyTechVisitChange({
      visitId: 'visit-1', kind: 'rescheduled', technicianId: 'tech-1', actorId: ADAM_ID,
      previous: { date: '2026-09-09', windowStart: '13:00', windowEnd: '15:00' },
      snapshot: { date: '2026-09-12', windowStart: '13:00', windowEnd: '15:00' },
    });
    expect(out).toEqual({ sent: false, skipped: 'stale' });
    // Only supplied fields are compared: a date-only snapshot on the row's date passes.
    await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'assigned', technicianId: 'tech-1', actorId: ADAM_ID, snapshot: { date: '2026-09-10' } });
    expect(mockWriteCard).toHaveBeenCalledTimes(1);
    expect(mockWriteCard).not.toHaveBeenCalledWith('tech-1', expect.objectContaining({ type: 'visit_rescheduled' }));
  });

  test('a push failure is logged and the card still counts as sent', async () => {
    mockSendToAdminUser.mockRejectedValueOnce(new Error('apns down'));
    const out = await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'assigned', technicianId: 'tech-1', actorId: 'auto_dispatch' });
    expect(out).toEqual({ sent: true });
    expect(mockWriteCard).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('push failed'));
  });

  test('a current push is re-checked at the provider boundary and sent', async () => {
    const out = await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'assigned', technicianId: 'tech-1', actorId: 'auto_dispatch' });
    expect(out).toEqual({ sent: true });
    // The recheck is the sender's beforeHandoff (each device's final
    // boundary, after FCM's OAuth too) — codex #5421 r2/r3.
    expect(mockSendOpts[mockSendOpts.length - 1].beforeHandoff).toEqual(expect.any(Function));
    // The newer-card check compares against the card this notice wrote, and
    // every card type sharing the visit- collapse tag counts (tracking too).
    expect(lastNewerChain.whereNot).toHaveBeenCalledWith('n.id', 'card-' + cardSeq);
    expect(lastNewerChain.whereRaw).toHaveBeenCalledWith("n.payload->>'visit_id' = ?", ['visit-1']);
    expect(lastNewerChain.whereIn).toHaveBeenCalledWith('n.type', expect.arrayContaining(['visit_assigned', 'follow_through_tracking']));
    expect(mockSendToAdminUser).toHaveBeenCalledTimes(1);
  });

  test('a stale push is skipped when a NEWER card exists for the same tech and visit (the newer push lands)', async () => {
    newerCard = { id: 'card-newer' };
    const out = await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'assigned', technicianId: 'tech-1', actorId: 'auto_dispatch' });
    // The card is durable; only the push is withheld.
    expect(out).toEqual({ sent: true });
    expect(mockWriteCard).toHaveBeenCalledTimes(1);
    expect(mockSendToAdminUser).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('stale assigned push skipped'));
  });

  test('the push is skipped when the visit row no longer satisfies cardStands at send time', async () => {
    // The card's own read (FOR SHARE, in its transaction) sees tech-1; the
    // plain read at the provider boundary sees the visit already moved to tech-2.
    db.mockImplementation((table) => {
      if (table === 'technicians') {
        const c = chain(null);
        c.where = jest.fn((arg) => { c.first = jest.fn(async () => ({ 'tech-1': TECH, [ADAM_ID]: ADAM })[arg.id] || null); return c; });
        return c;
      }
      if (table === 'scheduled_services as s') {
        const c = chain(null);
        c.first = jest.fn(async () => (c.forShare.mock.calls.length ? VISIT : { ...VISIT, technician_id: 'tech-2' }));
        return c;
      }
      if (table === 'tech_notifications') return cardsTable();
      if (table === 'tech_notifications as n') return newerCardsQuery();
      throw new Error(`unexpected table ${table}`);
    });
    const out = await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'assigned', technicianId: 'tech-1', actorId: 'auto_dispatch' });
    expect(out).toEqual({ sent: true });
    expect(mockWriteCard).toHaveBeenCalledTimes(1);
    expect(mockSendToAdminUser).not.toHaveBeenCalled();
  });

  test('a recheck ERROR still sends (a missed alert is worse than a rare misordered one), as its first line only, and never throws', async () => {
    newerCard = null;
    const realFirst = newerCardsQuery;
    db.mockImplementation((table) => {
      if (table === 'tech_notifications as n') { const c = realFirst(); c.first = jest.fn(async () => { throw new Error('boom'); }); return c; }
      if (table === 'technicians') {
        const c = chain(null);
        c.where = jest.fn((arg) => { c.first = jest.fn(async () => ({ 'tech-1': TECH, [ADAM_ID]: ADAM })[arg.id] || null); return c; });
        return c;
      }
      if (table === 'scheduled_services as s') return chain(VISIT);
      if (table === 'tech_notifications') return cardsTable();
      throw new Error(`unexpected table ${table}`);
    });
    const out = await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'assigned', technicianId: 'tech-1', actorId: 'auto_dispatch' });
    expect(out).toEqual({ sent: true });
    expect(mockSendToAdminUser).toHaveBeenCalledTimes(1);
    // Unverified: the visit's details go only to a device whose recheck passed.
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({ title: 'You have a new visit on your route', body: '' }));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('recheck failed'));
  });

  test('a tracking push re-runs the detector\'s check at the provider boundary, stands down for a newer card, and fails CLOSED on recheck errors', async () => {
    const tracking = { technicianId: 'tech-1', visitId: 'visit-1', pushTitle: 'Arrival window passed', url: '/admin/dispatch?tab=schedule&date=2026-09-10&appointment=visit-1&alert=arrival', cardId: 'card-t' };
    // Current: detector says still overdue, no newer card → sent.
    const checkCurrent = jest.fn(async () => true);
    await notices.pushTrackingNotice(tracking, { checkCurrent });
    expect(checkCurrent).toHaveBeenCalledWith(db);
    expect(mockSendToAdminUser).toHaveBeenCalledTimes(1);
    expect(lastNewerChain.whereNot).toHaveBeenCalledWith('n.id', 'card-t');
    // The detector says it is no longer overdue (arrival/completion/reassignment) → not sent.
    mockSendToAdminUser.mockClear();
    await notices.pushTrackingNotice(tracking, { checkCurrent: async () => false });
    expect(mockSendToAdminUser).not.toHaveBeenCalled();
    // Recheck throws a DB error → fails CLOSED for tracking pushes (never sends an unverified push).
    mockSendToAdminUser.mockClear();
    await notices.pushTrackingNotice(tracking, { checkCurrent: async () => { throw new Error('db timeout'); } });
    expect(mockSendToAdminUser).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('skipping tracking push'));
    // A newer visit_* card for the same tech and visit → not sent.
    newerCard = { id: 'card-newer' };
    await notices.pushTrackingNotice(tracking, { checkCurrent: async () => true });
    expect(mockSendToAdminUser).not.toHaveBeenCalled();
  });

  test('a read failure never throws to the writer', async () => {
    db.mockImplementation(() => { throw new Error('db down'); });
    await expect(notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'assigned', technicianId: 'tech-1' }))
      .resolves.toEqual({ sent: false, skipped: 'error' });
    expect(logger.error).toHaveBeenCalled();
  });
});

describe('auto-dispatch: one push per run (owner ruling 2026-10-03)', () => {
  const move = (actorId) => notices.notifyTechVisitChange({
    visitId: 'visit-1', kind: 'rescheduled', technicianId: 'tech-1', actorId,
    previous: { date: '2026-09-09', windowStart: '13:00', windowEnd: '15:00' },
  });
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.GATE_TECH_VISIT_NOTIFICATIONS = 'true';
    cardRows.length = 0;
    notices._test.setCurrentAutoDispatchRun(null);
    prime();
  });
  afterAll(() => {
    delete process.env.GATE_TECH_VISIT_NOTIFICATIONS;
  });

  test('a move card carries its ISO days, so the Today page can tell a today/tomorrow change from a far one', async () => {
    await move(ADAM_ID);
    expect(mockWriteCard.mock.calls[0][1].payload).toMatchObject({ date: '2026-09-10', previous_date: '2026-09-09' });
  });

  test('a move that also changes the tech keeps the old day on BOTH cards (a move off today is still a today change)', async () => {
    prime({ visit: { ...VISIT, technician_id: ADAM_ID } });
    notices.notifyAssignmentChange({
      visitId: 'visit-1', fromTechId: 'tech-1', toTechId: ADAM_ID, actorId: 'auto_dispatch',
      snapshot: { date: '2026-09-10' }, previous: { date: '2026-09-09', windowStart: '13:00', windowEnd: '15:00' },
    });
    await new Promise((r) => setTimeout(r, 0));
    await Promise.all([...notices._test.visitQueues.values()]);
    expect(mockWriteCard.mock.calls.map(([, row]) => [row.type, row.payload.date, row.payload.previous_date])).toEqual([
      ['visit_unassigned', '2026-09-10', '2026-09-09'],
      ['visit_assigned', '2026-09-10', '2026-09-09'],
    ]);
  });

  test('inside a run: an auto-dispatch move writes its card marked with the run and holds its push; any other mover is bundled', async () => {
    notices._test.setCurrentAutoDispatchRun('run-1');
    await move('auto_dispatch');
    expect(mockWriteCard).toHaveBeenCalledTimes(1);
    expect(mockWriteCard.mock.calls[0][1].payload).toMatchObject({ actor: 'by auto-dispatch', push_held_run: 'run-1' });
    expect(mockSendToAdminUser).not.toHaveBeenCalled();

    // Any other mover is held for the bundle sweep, never for the run's summary.
    await move('customer_self_serve');
    expect(mockWriteCard.mock.calls[1][1].payload).not.toHaveProperty('push_held_run');
    expect(mockWriteCard.mock.calls[1][1].payload).toHaveProperty('push_bundle');
    expect(mockSendToAdminUser).not.toHaveBeenCalled();
  });

  test('the run sends ONE push per tech for exactly the cards it held, opening the cards on Schedule; a second run starts from zero', async () => {
    notices._test.setCurrentAutoDispatchRun('run-9');
    const visitFor = (id, tech) => ({ ...VISIT, id, technician_id: tech });
    for (const [id, tech] of [['v-1', 'tech-1'], ['v-2', 'tech-1'], ['v-3', 'tech-2']]) {
      prime({ techs: { 'tech-1': TECH, 'tech-2': { ...TECH, id: 'tech-2' }, [ADAM_ID]: ADAM }, visit: visitFor(id, tech) });
      await notices.notifyTechVisitChange({ visitId: id, kind: 'rescheduled', technicianId: tech, actorId: 'auto_dispatch' });
    }
    expect(mockSendToAdminUser).not.toHaveBeenCalled();

    expect(await notices.pushAutoDispatchSummary({ runId: 'run-9' })).toEqual({ pushed: 2 });
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', {
      title: 'Auto-dispatch moved 2 visits', body: '', url: '/admin/dispatch?tab=schedule&notices=1', tag: 'auto-dispatch-run-9', priority: 'high', techAlert: 'tech_visit_rescheduled',
    });
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-2', expect.objectContaining({ title: 'Auto-dispatch moved 1 visit' }));

    // A back-to-back run that moved nothing pushes nothing (pre-push audit P1).
    mockSendToAdminUser.mockClear();
    expect(await notices.pushAutoDispatchSummary({ runId: 'run-10' })).toEqual({ pushed: 0 });
    expect(mockSendToAdminUser).not.toHaveBeenCalled();
  });

  test('the run summary counts only the moves whose banner is on, and closes the rest', async () => {
    notices._test.setCurrentAutoDispatchRun('r');
    await move('auto_dispatch');
    await move('auto_dispatch');
    Object.assign(cardRows[0].payload, { date: '2099-01-02', previous_date: '2099-01-03' });
    mockTurnedDown.add('tech_visit_rescheduled');
    try {
      expect(await notices.pushAutoDispatchSummary({ runId: 'r' })).toEqual({ pushed: 1 });
      expect(mockSendToAdminUser).toHaveBeenCalledTimes(1);
      expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({ title: 'Auto-dispatch moved 1 visit', techAlert: 'tech_visit_later' }));
      for (const r of cardRows) expect(r.payload).not.toHaveProperty('push_held_run');
      mockSendToAdminUser.mockClear();
      mockTurnedDown.add('tech_visit_later');
      notices._test.setCurrentAutoDispatchRun('r'); // the summary closed the run
      await move('auto_dispatch');
      expect(await notices.pushAutoDispatchSummary({ runId: 'r' })).toEqual({ pushed: 0 });
      expect(mockSendToAdminUser).not.toHaveBeenCalled();
    } finally { mockTurnedDown.clear(); }
  });

  test('the notifications kill switch off DROPS the held batch: no push now, none when it comes back on (Codex #5786 P2)', async () => {
    notices._test.setCurrentAutoDispatchRun('r');
    await move('auto_dispatch');
    delete process.env.GATE_TECH_VISIT_NOTIFICATIONS;
    expect(await notices.pushAutoDispatchSummary({ runId: 'r' })).toEqual({ pushed: 0 });
    expect(cardRows[0].payload).not.toHaveProperty('push_held_run');
    process.env.GATE_TECH_VISIT_NOTIFICATIONS = 'true';
    expect(await notices.beginAutoDispatchRun('later')).toEqual({ pushed: 0 });
    expect(mockSendToAdminUser).not.toHaveBeenCalled();
  });

  test('held cards survive a crash: the next run\'s start pushes them on their own, and its summary counts only its own (Codex #5786 P2)', async () => {
    notices._test.setCurrentAutoDispatchRun('crashed-run');
    await move('auto_dispatch');
    // The process dies here — no summary. The marks are on the rows.
    expect(await notices.beginAutoDispatchRun('next-run')).toEqual({ pushed: 1 });
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({ title: 'Auto-dispatch moved 1 visit', tag: 'auto-dispatch-recovered-next-run' }));
    mockSendToAdminUser.mockClear();
    expect(await notices.pushAutoDispatchSummary({ runId: 'next-run' })).toEqual({ pushed: 0 });
    expect(mockSendToAdminUser).not.toHaveBeenCalled();
  });

  test('a failed summary send releases the claim: the held cards stay recoverable for the next run (Codex #5786 P2)', async () => {
    notices._test.setCurrentAutoDispatchRun('r1');
    await move('auto_dispatch');
    mockSendToAdminUser.mockRejectedValueOnce(new Error('provider down'));
    expect(await notices.pushAutoDispatchSummary({ runId: 'r1' })).toEqual({ pushed: 0 });
    expect(cardRows[0].payload).toMatchObject({ push_held_run: 'r1' });
    expect(cardRows[0].payload).not.toHaveProperty('push_claimed_at');
    expect(await notices.beginAutoDispatchRun('r2')).toEqual({ pushed: 1 });
    expect(cardRows[0].payload).not.toHaveProperty('push_held_run');
  });

  test('a send every device refused (the sender reports, not throws) keeps the batch for a retry; no devices at all closes it', async () => {
    notices._test.setCurrentAutoDispatchRun('r1');
    await move('auto_dispatch');
    mockSendToAdminUser.mockResolvedValueOnce({ subscriptions: 2, sent: 0, failed: 2 });
    expect(await notices.pushAutoDispatchSummary({ runId: 'r1' })).toEqual({ pushed: 0 });
    expect(cardRows[0].payload).toMatchObject({ push_held_run: 'r1' });
    expect(cardRows[0].payload).not.toHaveProperty('push_claimed_at');

    mockSendToAdminUser.mockResolvedValueOnce({ subscriptions: 0, sent: 0, failed: 0 });
    expect(await notices.beginAutoDispatchRun('r2')).toEqual({ pushed: 0 });
    expect(cardRows[0].payload).not.toHaveProperty('push_held_run');
  });

  test('the held mark is removed only after the push is handed off', async () => {
    notices._test.setCurrentAutoDispatchRun('r1');
    await move('auto_dispatch');
    mockSendToAdminUser.mockImplementationOnce(async () => {
      // mid-handoff: still held, claimed
      expect(cardRows[0].payload).toMatchObject({ push_held_run: 'r1', push_claimed_at: expect.anything() });
      return { subscriptions: 1, sent: 1 };
    });
    expect(await notices.pushAutoDispatchSummary({ runId: 'r1' })).toEqual({ pushed: 1 });
    expect(cardRows[0].payload).not.toHaveProperty('push_held_run');
  });

  test('a dropped (stale) card is never counted', async () => {
    notices._test.setCurrentAutoDispatchRun('r');
    prime({ visit: { ...VISIT, technician_id: ADAM_ID } });
    await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'rescheduled', technicianId: 'tech-1', actorId: 'auto_dispatch' });
    expect(mockWriteCard).not.toHaveBeenCalled();
    expect(await notices.pushAutoDispatchSummary({ runId: 'r' })).toEqual({ pushed: 0 });
  });

  test('outside a run nothing is held (a late card after the summary pushes on its own)', async () => {
    notices._test.setCurrentAutoDispatchRun(null);
    await move('auto_dispatch');
    expect(mockSendToAdminUser).toHaveBeenCalledTimes(1);
  });
});

describe('bundled pushes for any other mover (owner 2026-10-22)', () => {
  const TECH2 = { ...TECH, id: 'tech-2' };
  const techs = { 'tech-1': TECH, 'tech-2': TECH2, [ADAM_ID]: ADAM };
  let visitRows = {};
  // An office move of one visit; each visit row matches its own card.
  const officeMove = async (id, { tech = 'tech-1', kind = 'rescheduled', actorId = 'admin' } = {}) => {
    visitRows[id] = { ...VISIT, id, technician_id: tech };
    return notices.notifyTechVisitChange({
      visitId: id, kind, technicianId: tech, actorId,
      previous: kind === 'rescheduled' ? { date: '2026-09-09', windowStart: '13:00', windowEnd: '15:00' } : null,
    });
  };
  const quiet = () => new Date(Date.now() + notices.BUNDLE_QUIET_MS + 1000);
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.GATE_TECH_VISIT_NOTIFICATIONS = 'true';
    cardRows.length = 0;
    notices._test.setCurrentAutoDispatchRun(null);
    visitRows = {};
    newerFromRows = true;
    mockBeforeLeg = null;
    mockLegs = null;
    mockLegsSent = [];
    mockLegBodies = [];
    mockStaffAppRows = null;
    mockMfaFilter = (query) => query;
    mockAfterCheck = null;
    bundleLeaseCutoff = null;
    mockClearFailures = 0;
    mockRenewFailures = 0;
    prime({ techs, visits: visitRows });
  });
  afterAll(() => {
    newerFromRows = false;
    delete process.env.GATE_TECH_VISIT_NOTIFICATIONS;
  });

  test('the card is written at once with its own push held; nothing is pushed yet', async () => {
    expect(await officeMove('v-1')).toEqual({ sent: true });
    expect(mockWriteCard).toHaveBeenCalledTimes(1);
    expect(cardRows[0].payload.push_bundle).toEqual({ kind: 'rescheduled', snapshot: null, previous_status: null });
    expect(mockSendToAdminUser).not.toHaveBeenCalled();
  });

  test('a burst of 17 moves for one tech sends ONE push once it goes quiet, opening the cards on Schedule', async () => {
    for (let i = 1; i <= 17; i += 1) await officeMove(`v-${i}`);
    expect(mockSendToAdminUser).not.toHaveBeenCalled();
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 1 });
    expect(mockSendToAdminUser).toHaveBeenCalledTimes(1);
    // Three visits listed, two lines each, then the rest as a count.
    const line = 'Ana Ruiz · Pest Control\nThu Sep 10, 9–11 AM · 4312 Cortez Rd W';
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', {
      title: '17 visits on your route moved', body: [line, line, line, '+14 more'].join('\n'),
      url: '/admin/dispatch?tab=schedule&notices=1', tag: `route-changes-${cardRows[0].id}`, priority: 'high', techAlert: 'tech_visit_rescheduled',
    });
    for (const r of cardRows) expect(r.payload).not.toHaveProperty('push_bundle');
    // Sent once: the next tick finds nothing.
    mockSendToAdminUser.mockClear();
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 0 });
    expect(mockSendToAdminUser).not.toHaveBeenCalled();
  });

  describe('kinds the technician turned down', () => {
    afterEach(() => mockTurnedDown.clear());

    test('a bundle names only the changes whose banner is on, whichever came first', async () => {
      mockTurnedDown.add('tech_visit_assigned');
      await officeMove('v-1', { kind: 'assigned' });
      await officeMove('v-2');
      expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 1 });
      expect(mockSendToAdminUser).toHaveBeenCalledTimes(1);
      expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({ title: 'A visit on your route moved', tag: 'visit-v-2', techAlert: 'tech_visit_rescheduled' }));
      for (const r of cardRows) expect(r.payload).not.toHaveProperty('push_bundle');
    });

    test('a change after tomorrow follows its own switch beside one for today', async () => {
      mockTurnedDown.add('tech_visit_later');
      await officeMove('v-1');
      await officeMove('v-2');
      Object.assign(cardRows[0].payload, { date: '2099-01-02', previous_date: '2099-01-03' });
      await notices.flushBundledPushes({ now: quiet() });
      expect(mockSendToAdminUser).toHaveBeenCalledTimes(1);
      expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({ tag: 'visit-v-2', techAlert: 'tech_visit_rescheduled' }));
    });

    test('the banner speaks for the cards it names, so clearing those takes it down', async () => {
      mockTurnedDown.add('tech_visit_assigned');
      await officeMove('v-1', { kind: 'assigned' });
      await officeMove('v-2');
      cardRows[1].id = '00000000-0000-4000-8000-000000000002';
      cardRows[0].id = '00000000-0000-4000-8000-000000000001';
      await notices.flushBundledPushes({ now: quiet() });
      expect(mockSendToAdminUser.mock.calls[0][1].alertRef).toEqual({ source: 'card', ids: [cardRows[1].id] });
    });

    test('a bundle of nothing else sends no push and is done', async () => {
      mockTurnedDown.add('tech_visit_rescheduled');
      await officeMove('v-1');
      expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 0 });
      expect(mockSendToAdminUser).not.toHaveBeenCalled();
      expect(cardRows[0].payload).not.toHaveProperty('push_bundle');
    });

    test('a visit that was added and then moved still says it was added', async () => {
      mockTurnedDown.add('tech_visit_rescheduled');
      await officeMove('v-1', { kind: 'assigned' });
      await officeMove('v-1');
      await notices.flushBundledPushes({ now: quiet() });
      expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({ techAlert: 'tech_visit_assigned' }));
    });
  });

  test('a bundle of ONE visit sends exactly the push it would have sent, with the same stale checks', async () => {
    await officeMove('v-1');
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 1 });
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', {
      title: 'A visit on your route moved',
      body: 'Ana Ruiz · Pest Control\nThu Sep 10, 9–11 AM · 4312 Cortez Rd W\nWas Wed Sep 9, 1–3 PM',
      url: '/admin/dispatch?tab=schedule&date=2026-09-10&appointment=v-1&alert=visit', tag: 'visit-v-1', priority: 'high', techAlert: 'tech_visit_rescheduled',
    });
    expect(mockSendOpts[mockSendOpts.length - 1]).toEqual(expect.objectContaining({ beforeHandoff: expect.any(Function) }));
  });

  test('a held push reads a stop still on the route as the visit is now; a moved-off stop keeps the words its card was written with (#7569)', async () => {
    await officeMove('v-1');
    // tech-2 held v-2; it now sits on tech-1's route.
    visitRows['v-2'] = { ...VISIT, id: 'v-2', technician_id: 'tech-1' };
    await notices.notifyTechVisitChange({ visitId: 'v-2', kind: 'unassigned', technicianId: 'tech-2', actorId: 'admin' });
    // Both visits change again during the hold, with no card of their own.
    Object.assign(visitRows['v-1'], { window_start: '13:00:00', window_end: '15:00:00' });
    Object.assign(visitRows['v-2'], { scheduled_date: '2026-09-11', service_address_line1: '9 Example Ln' });
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 2 });
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({
      title: 'A visit on your route moved',
      body: 'Ana Ruiz · Pest Control\nThu Sep 10, 1–3 PM · 4312 Cortez Rd W\nWas Wed Sep 9, 1–3 PM',
    }));
    // The former holder never reads the visit's new day or address.
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-2', expect.objectContaining({
      title: 'A visit was moved off your route',
      body: 'Ana Ruiz · Pest Control\nThu Sep 10, 9–11 AM · 4312 Cortez Rd W',
    }));
  });

  test('a single held push the visit has since contradicted is skipped at send time (the later change speaks)', async () => {
    await officeMove('v-1');
    // The visit moved to another tech before the sweep: the held "moved" push is stale.
    visitRows['v-1'].technician_id = 'tech-2';
    await notices.flushBundledPushes({ now: quiet() });
    expect(mockSendToAdminUser).not.toHaveBeenCalled();
    expect(cardRows[0].payload).not.toHaveProperty('push_bundle');
  });

  test('one visit moved twice is one change: the newest card is the one pushed', async () => {
    await officeMove('v-1');
    await officeMove('v-1');
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 1 });
    expect(mockSendToAdminUser).toHaveBeenCalledTimes(1);
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({ tag: 'visit-v-1' }));
  });

  test('mixed kinds read as "changed", each line saying what happened, soonest first; each tech gets their own one push', async () => {
    await officeMove('v-1', { kind: 'assigned' });
    await officeMove('v-2');
    // The moved visit is earlier that day, so it is listed first.
    Object.assign(visitRows['v-2'], { window_start: '07:00:00', window_end: '08:00:00' });
    await officeMove('v-3', { tech: 'tech-2', kind: 'assigned' });
    await officeMove('v-4', { tech: 'tech-2', kind: 'assigned' });
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 2 });
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({
      title: '2 visits on your route changed',
      body: 'Moved: Ana Ruiz · Pest Control\nThu Sep 10, 7–8 AM · 4312 Cortez Rd W\nNew: Ana Ruiz · Pest Control\nThu Sep 10, 9–11 AM · 4312 Cortez Rd W',
    }));
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-2', expect.objectContaining({
      title: 'You have 2 new visits on your route',
      body: 'Ana Ruiz · Pest Control\nThu Sep 10, 9–11 AM · 4312 Cortez Rd W\nAna Ruiz · Pest Control\nThu Sep 10, 9–11 AM · 4312 Cortez Rd W',
    }));
  });

  test('nothing goes out while changes keep landing; the oldest waiting the longer bound sends anyway', async () => {
    await officeMove('v-1');
    await officeMove('v-2');
    expect(await notices.flushBundledPushes({ now: new Date() })).toEqual({ pushed: 0 });
    expect(cardRows[0].payload.push_bundle).toBeTruthy();
    cardRows[0].created_at = new Date(Date.now() - notices.BUNDLE_MAX_WAIT_MS - 1000);
    expect(await notices.flushBundledPushes({ now: new Date() })).toEqual({ pushed: 1 });
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({ title: '2 visits on your route moved' }));
  });

  test('a card the tech already cleared is not counted (they saw it)', async () => {
    await officeMove('v-1');
    await officeMove('v-2');
    await officeMove('v-3');
    cardRows[0].dismissed_at = new Date();
    await notices.flushBundledPushes({ now: quiet() });
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({ title: '2 visits on your route moved' }));
  });

  test('an auto-dispatch move inside a run keeps the run\'s own summary, never the bundle', async () => {
    notices._test.setCurrentAutoDispatchRun('run-1');
    await officeMove('v-1', { actorId: 'auto_dispatch' });
    expect(cardRows[0].payload).toMatchObject({ push_held_run: 'run-1' });
    expect(cardRows[0].payload).not.toHaveProperty('push_bundle');
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 0 });
  });

  test('the notifications kill switch off DROPS held bundles: no push now, none later', async () => {
    await officeMove('v-1');
    delete process.env.GATE_TECH_VISIT_NOTIFICATIONS;
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 0 });
    expect(cardRows[0].payload).not.toHaveProperty('push_bundle');
    process.env.GATE_TECH_VISIT_NOTIFICATIONS = 'true';
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 0 });
    expect(mockSendToAdminUser).not.toHaveBeenCalled();
  });

  test('a failed count push releases the claim; the next tick sends it', async () => {
    await officeMove('v-1');
    await officeMove('v-2');
    mockSendToAdminUser.mockRejectedValueOnce(new Error('provider down'));
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 0 });
    expect(cardRows[0].payload.push_bundle).toBeTruthy();
    expect(cardRows[0].payload).not.toHaveProperty('push_claimed_at');
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 1 });
    expect(cardRows[0].payload).not.toHaveProperty('push_bundle');
  });

  test('a count push every device refused keeps the bundle for a retry; no devices at all closes it', async () => {
    await officeMove('v-1');
    await officeMove('v-2');
    mockSendToAdminUser.mockResolvedValueOnce({ subscriptions: 2, sent: 0, failed: 2 });
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 0 });
    expect(cardRows[0].payload.push_bundle).toBeTruthy();
    mockSendToAdminUser.mockResolvedValueOnce({ subscriptions: 0, sent: 0, failed: 0 });
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 0 });
    expect(cardRows[0].payload).not.toHaveProperty('push_bundle');
  });

  test('a visit completed during the hold drops out of the count; all gone stale sends nothing and closes', async () => {
    await officeMove('v-1');
    await officeMove('v-2');
    await officeMove('v-3');
    visitRows['v-2'].status = 'completed';
    await notices.flushBundledPushes({ now: quiet() });
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({ title: '2 visits on your route moved' }));

    mockSendToAdminUser.mockClear();
    await officeMove('v-4');
    await officeMove('v-5');
    visitRows['v-4'].status = 'cancelled';
    visitRows['v-5'].status = 'completed';
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 0 });
    expect(mockSendToAdminUser).not.toHaveBeenCalled();
    for (const r of cardRows) expect(r.payload).not.toHaveProperty('push_bundle');
  });

  test('a newer card for a visit (written after the hold) takes that visit out: its own push speaks', async () => {
    await officeMove('v-1');
    await officeMove('v-2');
    cardRows.push({ id: 'card-later', technician_id: 'tech-1', type: 'follow_through_tracking', payload: { visit_id: 'v-1' }, created_at: new Date() });
    await notices.flushBundledPushes({ now: quiet() });
    expect(mockSendToAdminUser).toHaveBeenCalledTimes(1);
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({ tag: 'visit-v-2' }));
  });

  test('two cards of one visit with the same timestamp: the push never depends on their order (Codex #6459 r1 P1)', async () => {
    await officeMove('v-1', { kind: 'assigned' });
    await officeMove('v-1');
    // Same time, ids that sort the other way round: either card order gives the same push.
    cardRows[1].created_at = cardRows[0].created_at;
    cardRows[0].id = 'card-z';
    cardRows[1].id = 'card-a';
    await notices.flushBundledPushes({ now: quiet() });
    expect(mockSendToAdminUser).toHaveBeenCalledTimes(1);
    // Both still stand: the new visit is the one the tech must hear.
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({ title: 'You have a new visit on your route', tag: 'visit-v-1' }));
  });

  test('a visit gone stale between composing and the first handoff: nothing is sent, and the next tick sends the right push (Codex #6459 r1 P2)', async () => {
    await officeMove('v-1', { kind: 'assigned' });
    await officeMove('v-2', { kind: 'assigned' });
    mockBeforeLeg = async () => { visitRows['v-1'].status = 'cancelled'; mockBeforeLeg = null; };
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 0 });
    expect(mockSendToAdminUser).not.toHaveBeenCalled();
    expect(cardRows[0].payload.push_bundle).toBeTruthy();
    expect(cardRows[0].payload).not.toHaveProperty('push_claimed_at');
    // Composed again: one new visit left, so its own push, not "2 new visits".
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 1 });
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({ title: 'You have a new visit on your route', tag: 'visit-v-2' }));
  });

  test('a card the tech clears after the claim, before the handoff, is not pushed (Codex #6459 r1 P2)', async () => {
    await officeMove('v-1');
    await officeMove('v-2');
    mockBeforeLeg = async () => { cardRows[0].dismissed_at = new Date(); mockBeforeLeg = null; };
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 0 });
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 1 });
    expect(mockSendToAdminUser).toHaveBeenCalledTimes(1);
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({ tag: 'visit-v-2' }));
  });

  test('a first device that FAILED does not count: a change before the second device composes the push again (pre-push audit P1)', async () => {
    await officeMove('v-1', { kind: 'assigned' });
    await officeMove('v-2', { kind: 'assigned' });
    mockLegs = [{ id: 'd1', sent: false }, { id: 'd2', sent: true }];
    // The first leg fails at the provider; v-1 is cancelled before the second leg.
    mockBeforeLeg = async (leg) => { if (leg.id === 'd2') visitRows['v-1'].status = 'cancelled'; };
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 0 });
    expect(mockSendToAdminUser).not.toHaveBeenCalled();
    expect(cardRows[0].payload.push_bundle).toBeTruthy();
    mockLegs = null;
    mockBeforeLeg = null;
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 1 });
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({ title: 'You have a new visit on your route', tag: 'visit-v-2' }));
  });

  test('once a device has it, a change to its copy before the next device skips the rest: no stale line, no second push to the first', async () => {
    await officeMove('v-1');
    await officeMove('v-2');
    mockLegs = [{ id: 'd1', sent: true }, { id: 'd2', sent: true }];
    // The push names v-1, which completes before d2: d2 would show a stale line.
    mockBeforeLeg = async (leg) => { if (leg.id === 'd2') visitRows['v-1'].status = 'completed'; };
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 1 });
    expect(mockLegsSent).toEqual(['d1']);
    for (const r of cardRows) expect(r.payload).not.toHaveProperty('push_bundle');
  });

  test('a later device gets the same push while its copy still holds; nothing is retried', async () => {
    await officeMove('v-1');
    await officeMove('v-2');
    mockLegs = [{ id: 'd1', sent: true }, { id: 'd2', sent: true }, { id: 'd3', sent: true }];
    mockBeforeLeg = async (leg) => { if (leg.id === 'd3') visitRows['v-2'].status = 'completed'; };
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 1 });
    expect(mockLegsSent).toEqual(['d1', 'd2']);
    for (const r of cardRows) expect(r.payload).not.toHaveProperty('push_bundle');
  });

  test('a visit that reads differently before the first handoff: nothing is sent, and the next tick sends the new words (pre-push audit P1)', async () => {
    await officeMove('v-1');
    // A move the card never heard of lands as the push is handed off.
    mockBeforeLeg = async () => { Object.assign(visitRows['v-1'], { window_start: '13:00:00', window_end: '15:00:00' }); mockBeforeLeg = null; };
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 0 });
    expect(mockSendToAdminUser).not.toHaveBeenCalled();
    expect(cardRows[0].payload.push_bundle).toBeTruthy();
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 1 });
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({
      body: 'Ana Ruiz · Pest Control\nThu Sep 10, 1–3 PM · 4312 Cortez Rd W\nWas Wed Sep 9, 1–3 PM',
    }));
  });

  test('a handoff recheck ERROR still sends the bundle, as its first line only (pre-push audit P1)', async () => {
    await officeMove('v-1');
    await officeMove('v-2');
    mockRenewFailures = 1;
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 1 });
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({ title: '2 visits on your route moved', body: '' }));
    for (const r of cardRows) expect(r.payload).not.toHaveProperty('push_bundle');
  });

  test('a visit whose recheck ERRORS stays in the bundle, unnamed: the push names no visit (pre-push audit P1)', async () => {
    await officeMove('v-1');
    await officeMove('v-2');
    Object.defineProperty(visitRows, 'v-2', { get() { throw new Error('db down'); }, configurable: true });
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 1 });
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({ title: '2 visits on your route moved', body: '' }));
  });

  test('a visit read that fails at a later handoff still reaches every device, as the first line only from there (pre-push audit P1)', async () => {
    await officeMove('v-1');
    await officeMove('v-2');
    mockLegs = [{ id: 'd1', sent: true }, { id: 'd2', sent: true }];
    mockBeforeLeg = async (leg) => {
      if (leg.id === 'd2') Object.defineProperty(visitRows, 'v-1', { get() { throw new Error('db down'); }, configurable: true });
    };
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 1 });
    expect(mockLegsSent).toEqual(['d1', 'd2']);
    expect(mockLegBodies[0]).toMatch(/^Ana Ruiz · Pest Control\n/);
    expect(mockLegBodies[1]).toBe('');
  });

  test('a visit read that fails at the first handoff sends now, as the first line only, not on a later tick (pre-push audit P1)', async () => {
    await officeMove('v-1');
    await officeMove('v-2');
    mockBeforeLeg = async () => {
      Object.defineProperty(visitRows, 'v-1', { get() { throw new Error('db down'); }, configurable: true });
      mockBeforeLeg = null;
    };
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 1 });
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({ title: '2 visits on your route moved', body: '' }));
  });

  test('a browser gets the first line only; the staff app gets the visit\'s details (pre-push audit P0: a shared browser)', async () => {
    mockLegs = [{ id: 'phone', sent: true, platform: 'ios' }, { id: 'browser', sent: true, platform: null }];
    await officeMove('v-1', { kind: 'assigned', actorId: 'auto_dispatch' });
    expect(mockLegBodies).toEqual(['Ana Ruiz · Pest Control\nThu Sep 10, 9–11 AM · 4312 Cortez Rd W', '']);
  });

  test('a bundled push names its visits on the staff app only; a browser gets the count line', async () => {
    await officeMove('v-1');
    await officeMove('v-2');
    mockLegs = [{ id: 'browser', sent: true, platform: 'web' }, { id: 'phone', sent: true, platform: 'ios' }];
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 1 });
    const line = 'Ana Ruiz · Pest Control\nThu Sep 10, 9–11 AM · 4312 Cortez Rd W';
    expect(mockLegBodies).toEqual(['', [line, line].join('\n')]);
  });

  test('a phone that a newer sign-in took over during the send gets the first line only (pre-push audit P0)', async () => {
    mockLegs = [{ id: 'd1', sent: true }, { id: 'd2', sent: true }];
    // d2's token was re-pointed to another sign-in after the sender read the rows.
    mockBeforeLeg = async (leg) => { if (leg.id === 'd2') mockStaffAppRows = [{ id: 'd1', device_token: 'tok-d1', subscription_data: mockRouteData }]; };
    await officeMove('v-1', { kind: 'assigned', actorId: 'auto_dispatch' });
    expect(mockLegBodies).toEqual(['Ana Ruiz · Pest Control\nThu Sep 10, 9–11 AM · 4312 Cortez Rd W', '']);
  });

  test('only a staff-app sign-up of this tech is read as one: no customer on the row, the staff topic, the current sign-in (pre-push audit P0)', async () => {
    mockStaffAppRows = [];
    await officeMove('v-1', { kind: 'assigned', actorId: 'auto_dispatch' });
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({ title: 'You have a new visit on your route', body: '' }));
    expect(lastStaffAppQuery.calls).toEqual(expect.arrayContaining([
      ['where', { 'ps.admin_user_id': 'tech-1', 'ps.active': true, 'ps.platform': 'ios', 't.active': true }],
      ['whereNull', 'ps.customer_id'],
      ['whereRaw', 'ps.staff_token_version = t.auth_token_version'],
      ['whereRaw', "ps.subscription_data::jsonb->>'topic' = ?", ['com.wavespestcontrol.wavespay']],
      // A token another row holds, in any letter case and any state, is ambiguous.
      ['whereRaw', 'NOT EXISTS (SELECT 1 FROM push_subscriptions o WHERE o.id <> ps.id AND lower(o.device_token) = lower(ps.device_token))'],
      // The sign-in that registered the phone still stands.
      ['whereRaw', expect.stringContaining("(ps.subscription_data::jsonb->>'session_exp')::numeric > extract(epoch FROM clock_timestamp())")],
    ]));
  });

  test('a device read that fails sends the first line only; a bundle\'s too', async () => {
    mockStaffAppRows = new Error('db down');
    await officeMove('v-1', { kind: 'assigned', actorId: 'auto_dispatch' });
    expect(mockSendToAdminUser).toHaveBeenLastCalledWith('tech-1', expect.objectContaining({ title: 'You have a new visit on your route', body: '' }));
    await officeMove('v-2');
    await officeMove('v-3');
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 1 });
    expect(mockSendToAdminUser).toHaveBeenLastCalledWith('tech-1', expect.objectContaining({ title: '2 visits on your route moved', body: '' }));
  });

  test('a bundled push to a phone another sign-in took over shows that phone the count line only', async () => {
    await officeMove('v-1');
    await officeMove('v-2');
    mockLegs = [{ id: 'd1', sent: true }, { id: 'd2', sent: true }];
    mockStaffAppRows = [{ id: 'd2', device_token: 'tok-d2', subscription_data: mockRouteData }];
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 1 });
    expect(mockLegBodies[0]).toBe('');
    expect(mockLegBodies[1]).toMatch(/^Ana Ruiz · Pest Control\n/);
  });

  test('a tech who left field work before the held push goes hears nothing, and the bundle closes (pre-push audit P1)', async () => {
    await officeMove('v-1');
    await officeMove('v-2');
    const was = techs['tech-1'];
    techs['tech-1'] = { ...TECH, field_dispatchable: false };
    try {
      expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 0 });
      expect(mockSendToAdminUser).not.toHaveBeenCalled();
      for (const r of cardRows) expect(r.payload).not.toHaveProperty('push_bundle');
    } finally {
      techs['tech-1'] = was;
    }
  });

  test('an immediate push to a tech who left field work after the card is never sent (pre-push audit P1)', async () => {
    const was = techs['tech-1'];
    // The card is written while tech-1 does field work; the flag drops before the handoff.
    mockBeforeLeg = async () => { techs['tech-1'] = { ...TECH, field_dispatchable: false }; };
    try {
      await officeMove('v-1', { kind: 'assigned', actorId: 'auto_dispatch' });
      expect(cardRows).toHaveLength(1);
      expect(mockSendToAdminUser).not.toHaveBeenCalled();
    } finally {
      techs['tech-1'] = was;
    }
  });

  test('an immediate push reads a stop still on the route as the visit is at the handoff (pre-push audit P1)', async () => {
    mockBeforeLeg = async () => { Object.assign(visitRows['v-1'], { service_address_line1: '9 Example Ln' }); };
    await officeMove('v-1', { kind: 'assigned', actorId: 'auto_dispatch' });
    expect(cardRows[0].payload).toMatchObject({ street: '4312 Cortez Rd W' });
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({
      body: 'Ana Ruiz · Pest Control\nThu Sep 10, 9–11 AM · 9 Example Ln',
    }));
  });

  test('an immediate moved-off push keeps the words its card was written with (#7569)', async () => {
    visitRows['v-1'] = { ...VISIT, id: 'v-1', technician_id: 'tech-2' };
    mockBeforeLeg = async () => { Object.assign(visitRows['v-1'], { scheduled_date: '2026-09-11', service_address_line1: '9 Example Ln' }); };
    await notices.notifyTechVisitChange({ visitId: 'v-1', kind: 'unassigned', technicianId: 'tech-1', actorId: 'auto_dispatch' });
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({
      title: 'A visit was moved off your route',
      body: 'Ana Ruiz · Pest Control\nThu Sep 10, 9–11 AM · 4312 Cortez Rd W',
    }));
  });

  test('the handoff device read reapplies the sender\'s two-step filter (pre-push audit P0)', async () => {
    mockMfaFilter = (query) => query.whereRaw('(t.mfa_enabled_at IS NULL OR ps.staff_mfa = true)');
    await officeMove('v-1', { kind: 'assigned', actorId: 'auto_dispatch' });
    expect(lastStaffAppQuery.calls).toEqual(expect.arrayContaining([
      ['whereRaw', '(t.mfa_enabled_at IS NULL OR ps.staff_mfa = true)'],
    ]));
  });

  test('a phone whose row now routes differently than the row the sender read gets the first line only (pre-push audit P0)', async () => {
    mockStaffAppRows = [{ id: 'dev-1', device_token: 'tok-dev-1', subscription_data: JSON.stringify({ topic: 'com.wavespestcontrol.wavespay', environment: 'sandbox', session_exp: 4102444800 }) }];
    await officeMove('v-1', { kind: 'assigned', actorId: 'auto_dispatch' });
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({ title: 'You have a new visit on your route', body: '' }));
  });

  test('a single unverified visit gets its own first line only', async () => {
    await officeMove('v-1', { kind: 'assigned' });
    Object.defineProperty(visitRows, 'v-1', { get() { throw new Error('db down'); }, configurable: true });
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 1 });
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({ title: 'You have a new visit on your route', body: '', tag: 'visit-v-1' }));
  });

  test('a cancelled visit sorts by the start its card was written with: an early cancel is listed, not folded into "+N more" (pre-push audit P1)', async () => {
    for (const id of ['v-1', 'v-2', 'v-3']) await officeMove(id, { kind: 'assigned' });
    visitRows['v-4'] = { ...VISIT, id: 'v-4', status: 'cancelled', window_start: '07:00:00', window_end: '08:00:00' };
    await notices.notifyTechVisitChange({ visitId: 'v-4', kind: 'cancelled', technicianId: 'tech-1', actorId: 'admin' });
    expect(cardRows[3].payload).toMatchObject({ window_start: '07:00' });
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 1 });
    const added = 'New: Ana Ruiz · Pest Control\nThu Sep 10, 9–11 AM · 4312 Cortez Rd W';
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({
      title: '4 visits on your route changed',
      body: ['Cancelled: Ana Ruiz · Pest Control\nThu Sep 10, 7–8 AM · 4312 Cortez Rd W', added, added, '+1 more'].join('\n'),
    }));
  });

  test('outside a run, an auto-dispatch move still pushes on its own and is never bundled (Codex #6459 r1 P2)', async () => {
    notices._test.setCurrentAutoDispatchRun(null);
    await officeMove('v-1', { actorId: 'auto_dispatch' });
    expect(cardRows[0].payload).not.toHaveProperty('push_bundle');
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({ tag: 'visit-v-1' }));
  });

  test('a claim a dead sweep left is taken again within the five-minute bound (Codex #6459 r1 P2)', async () => {
    await officeMove('v-1');
    const now = quiet();
    await notices.flushBundledPushes({ now });
    expect(bundleLeaseCutoff).toEqual(new Date(now.getTime() - notices.BUNDLE_CLAIM_LEASE_MS));
    expect(notices.BUNDLE_CLAIM_LEASE_MS).toBeLessThanOrEqual(notices.BUNDLE_MAX_WAIT_MS);
  });

  test('after an hour of failures only the old cards are dropped; a newer change in the same bundle keeps its retries (Codex #6459 r1 P1)', async () => {
    await officeMove('v-1');
    await officeMove('v-2');
    cardRows[0].created_at = new Date(Date.now() - notices.BUNDLE_GIVE_UP_MS - 1000);
    mockSendToAdminUser.mockRejectedValueOnce(new Error('provider down'));
    expect(await notices.flushBundledPushes({ now: new Date() })).toEqual({ pushed: 0 });
    expect(cardRows[0].payload).not.toHaveProperty('push_bundle');
    expect(cardRows[1].payload.push_bundle).toBeTruthy();
    expect(cardRows[1].payload).not.toHaveProperty('push_claimed_at');
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 1 });
    expect(mockSendToAdminUser).toHaveBeenLastCalledWith('tech-1', expect.objectContaining({ tag: 'visit-v-2' }));
  });

  test('a bundle of one whose push threw, or every device refused, is kept and sent on the next tick (Codex pre-push P1)', async () => {
    await officeMove('v-1');
    mockSendToAdminUser.mockRejectedValueOnce(new Error('provider down'));
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 0 });
    expect(cardRows[0].payload.push_bundle).toBeTruthy();
    expect(cardRows[0].payload).not.toHaveProperty('push_claimed_at');

    mockSendToAdminUser.mockResolvedValueOnce({ subscriptions: 2, sent: 0, failed: 2 });
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 0 });
    expect(cardRows[0].payload.push_bundle).toBeTruthy();

    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 1 });
    expect(cardRows[0].payload).not.toHaveProperty('push_bundle');
    expect(mockSendToAdminUser).toHaveBeenLastCalledWith('tech-1', expect.objectContaining({ tag: 'visit-v-1' }));
  });

  test('a bundle of one gone stale is closed, not retried', async () => {
    await officeMove('v-1');
    newerCard = { id: 'card-newer' };
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 0 });
    expect(mockSendToAdminUser).not.toHaveBeenCalled();
    expect(cardRows[0].payload).not.toHaveProperty('push_bundle');
  });

  test('a push that keeps failing is dropped once its oldest card is an hour old (no endless retry)', async () => {
    await officeMove('v-1');
    await officeMove('v-2');
    mockSendToAdminUser.mockRejectedValue(new Error('provider down'));
    try {
      expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 0 });
      expect(cardRows[0].payload.push_bundle).toBeTruthy();
      const later = new Date(Date.now() + notices.BUNDLE_GIVE_UP_MS + 1000);
      expect(await notices.flushBundledPushes({ now: later })).toEqual({ pushed: 0 });
      for (const r of cardRows) expect(r.payload).not.toHaveProperty('push_bundle');
    } finally {
      mockSendToAdminUser.mockReset();
      mockSendToAdminUser.mockResolvedValue({ subscriptions: 1, sent: 1 });
    }
  });

  test('a sweep that runs past its lease loses its cards to a later sweep: ONE push, and the late one clears nothing of the new owner (pre-push audit P1)', async () => {
    await officeMove('v-1');
    await officeMove('v-2');
    const first = quiet();
    const later = new Date(first.getTime() + notices.BUNDLE_CLAIM_LEASE_MS + 1000);
    let second = null;
    // The first sweep stalls before its handoff; a later sweep, past the lease, takes the cards over and sends.
    mockBeforeLeg = async () => {
      mockBeforeLeg = null;
      second = await notices.flushBundledPushes({ now: later });
    };
    const firstOut = await notices.flushBundledPushes({ now: first });
    expect(second).toEqual({ pushed: 1 });
    expect(firstOut).toEqual({ pushed: 0 });
    expect(mockSendToAdminUser).toHaveBeenCalledTimes(1);
    for (const r of cardRows) {
      expect(r.payload).not.toHaveProperty('push_bundle');
      expect(r.payload).not.toHaveProperty('push_claim');
    }
  });

  test('a push the provider accepted is never reopened when its clear fails (Codex #6459 r2 P2)', async () => {
    await officeMove('v-1');
    await officeMove('v-2');
    // The clear fails once; the second try clears.
    mockClearFailures = 1;
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 1 });
    for (const r of cardRows) expect(r.payload).not.toHaveProperty('push_bundle');
    // Both tries fail: the cards stay claimed (never released), so the next tick sends nothing.
    mockSendToAdminUser.mockClear();
    await officeMove('v-3');
    await officeMove('v-4');
    mockClearFailures = 2;
    const now = quiet();
    expect(await notices.flushBundledPushes({ now })).toEqual({ pushed: 1 });
    expect(cardRows[2].payload).toMatchObject({ push_bundle: expect.anything(), push_claim: expect.any(String) });
    expect(await notices.flushBundledPushes({ now })).toEqual({ pushed: 0 });
    expect(mockSendToAdminUser).toHaveBeenCalledTimes(1);
  });

  test('each device handoff renews the claim: a slow fan-out is never taken over mid-send (Codex #6459 r3 P2)', async () => {
    await officeMove('v-1');
    await officeMove('v-2');
    mockLegs = [{ id: 'd1', sent: true }, { id: 'd2', sent: true }];
    let second = null;
    // Before the second device, the claim is as old as a lease (a slow first leg)...
    mockBeforeLeg = async (leg) => {
      if (leg.id !== 'd2') return;
      for (const r of cardRows) r.payload.push_claimed_at = new Date(Date.now() - notices.BUNDLE_CLAIM_LEASE_MS - 10000).toISOString();
    };
    // ...and while the second device is in flight, another sweep runs.
    mockAfterCheck = async (leg) => {
      if (leg.id !== 'd2') return;
      second = await notices.flushBundledPushes({ now: new Date() });
    };
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 1 });
    // The renewal at the second handoff kept the claim: the other sweep took nothing.
    expect(second).toEqual({ pushed: 0 });
    expect(mockLegsSent).toEqual(['d1', 'd2']);
    expect(mockSendToAdminUser).toHaveBeenCalledTimes(1);
  });

  test('a new change for the tech that lands after the claim joins the same bundle: one push, not two (Codex #6459 r3 P2)', async () => {
    await officeMove('v-1');
    await officeMove('v-2');
    mockLegs = [{ id: 'd1', sent: true }];
    mockBeforeLeg = async () => { mockBeforeLeg = null; await officeMove('v-3'); };
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 0 });
    expect(mockSendToAdminUser).not.toHaveBeenCalled();
    // Composed again with all three once quiet.
    expect(await notices.flushBundledPushes({ now: quiet() })).toEqual({ pushed: 1 });
    expect(mockSendToAdminUser).toHaveBeenCalledTimes(1);
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({ title: '3 visits on your route moved' }));
  });

  test('past the longest wait the bundle goes out as it is; a change that lands meanwhile waits for the next one', async () => {
    await officeMove('v-1');
    await officeMove('v-2');
    cardRows[0].created_at = new Date(Date.now() - notices.BUNDLE_MAX_WAIT_MS - 1000);
    mockLegs = [{ id: 'd1', sent: true }];
    mockBeforeLeg = async () => { mockBeforeLeg = null; await officeMove('v-3'); };
    expect(await notices.flushBundledPushes({ now: new Date() })).toEqual({ pushed: 1 });
    expect(mockSendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({ title: '2 visits on your route moved' }));
    expect(cardRows[2].payload.push_bundle).toBeTruthy();
  });

  test('the run summary and the bundle share one claim core: a run claim carries an owner token too', async () => {
    notices._test.setCurrentAutoDispatchRun('run-7');
    await officeMove('v-1', { actorId: 'auto_dispatch' });
    mockSendToAdminUser.mockImplementationOnce(async () => {
      expect(cardRows[0].payload).toMatchObject({ push_held_run: 'run-7', push_claimed_at: expect.any(String), push_claim: expect.any(String) });
      return { subscriptions: 1, sent: 1 };
    });
    expect(await notices.pushAutoDispatchSummary({ runId: 'run-7' })).toEqual({ pushed: 1 });
    expect(cardRows[0].payload).not.toHaveProperty('push_held_run');
    expect(cardRows[0].payload).not.toHaveProperty('push_claim');
  });

  test('a sweep read failure never throws to the scheduler', async () => {
    db.mockImplementation(() => { throw new Error('db down'); });
    await expect(notices.flushBundledPushes({ now: quiet() })).resolves.toEqual({ pushed: 0 });
  });
});

describe('notifyAssignmentChange (both sides of a tech change)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.GATE_TECH_VISIT_NOTIFICATIONS = 'true';
    prime({ techs: { 'tech-1': TECH, 'tech-2': { ...TECH, id: 'tech-2', name: 'Tech Two' }, [ADAM_ID]: ADAM } });
  });

  test('previous holder hears it left, new holder hears it arrived; the actor is skipped on their own side', async () => {
    prime({ techs: { 'tech-1': TECH, 'tech-2': { ...TECH, id: 'tech-2', name: 'Tech Two' }, [ADAM_ID]: ADAM }, visit: { ...VISIT, technician_id: 'tech-2' } });
    await notices.notifyAssignmentChange({ visitId: 'visit-1', fromTechId: 'tech-1', toTechId: 'tech-2', actorId: ADAM_ID });
    expect(mockWriteCard.mock.calls.map(([id, row]) => [id, row.type])).toEqual([
      ['tech-1', 'visit_unassigned'],
      ['tech-2', 'visit_assigned'],
    ]);
    jest.clearAllMocks();
    // Adam takes it himself: only the tech who lost it hears.
    prime({ techs: { 'tech-1': TECH, 'tech-2': { ...TECH, id: 'tech-2', name: 'Tech Two' }, [ADAM_ID]: ADAM }, visit: { ...VISIT, technician_id: ADAM_ID } });
    await notices.notifyAssignmentChange({ visitId: 'visit-1', fromTechId: 'tech-1', toTechId: ADAM_ID, actorId: ADAM_ID });
    expect(mockWriteCard.mock.calls.map(([id, row]) => [id, row.type])).toEqual([['tech-1', 'visit_unassigned']]);
  });

  test('both cards are written BEFORE any push is awaited (a slow push cannot reorder a rapid A→B, B→C)', async () => {
    prime({ techs: { 'tech-1': TECH, 'tech-2': { ...TECH, id: 'tech-2', name: 'Tech Two' }, [ADAM_ID]: ADAM }, visit: { ...VISIT, technician_id: 'tech-2' } });
    const order = [];
    mockWriteCard.mockImplementation(async (techId, row) => { order.push(`card:${techId}:${row.type}`); return true; });
    mockSendToAdminUser.mockImplementation(async (techId) => {
      order.push(`push:${techId}`);
      await new Promise((r) => setTimeout(r, 5));
    });
    await notices.notifyAssignmentChange({ visitId: 'visit-1', fromTechId: 'tech-1', toTechId: 'tech-2', actorId: 'auto_dispatch' });
    expect(order).toEqual(['card:tech-1:visit_unassigned', 'card:tech-2:visit_assigned', 'push:tech-1', 'push:tech-2']);
    mockWriteCard.mockResolvedValue(undefined);
    mockSendToAdminUser.mockResolvedValue({ sent: 1 });
  });

  test('two changes to the same visit apply in call order even when the first one reads slower (A→B, then B→C)', async () => {
    const order = [];
    mockWriteCard.mockImplementation(async (techId, row) => { order.push(`${techId}:${row.type}`); return true; });
    // The first hook's visit read is slow; the second's is instant.
    let visitReads = 0;
    db.mockImplementation((table) => {
      if (table === 'technicians') {
        const c = { where: jest.fn((arg) => { c.first = jest.fn(async () => ({ ...TECH, id: arg.id, name: arg.id })); return c; }), first: jest.fn() };
        return c;
      }
      if (table === 'scheduled_services as s') {
        // The row as each hook's reads see it: B→C commits after the first
        // hook's two reads (one per side), so those see B, the rest see C.
        const row = { ...VISIT, technician_id: visitReads < 2 ? 'tech-2' : 'tech-3' };
        const slow = visitReads++ === 0;
        return chain(null, slow ? () => new Promise((r) => setTimeout(() => r(row), 20)) : () => Promise.resolve(row));
      }
      if (table === 'tech_notifications') return cardsTable();
      throw new Error(`unexpected table ${table}`);
    });
    const first = notices.notifyAssignmentChange({ visitId: 'visit-1', fromTechId: 'tech-1', toTechId: 'tech-2', actorId: ADAM_ID });
    const second = notices.notifyAssignmentChange({ visitId: 'visit-1', fromTechId: 'tech-2', toTechId: 'tech-3', actorId: ADAM_ID });
    await Promise.all([first, second]);
    expect(order).toEqual([
      'tech-1:visit_unassigned', 'tech-2:visit_assigned',
      'tech-2:visit_unassigned', 'tech-3:visit_assigned',
    ]);
    expect(notices._test.visitQueues.size).toBe(0);
    mockWriteCard.mockResolvedValue(undefined);
  });

  test('A→B then B→C both committed before the first card is prepared: B hears only "moved off" — the stale "new visit" is dropped, C hears it arrived', async () => {
    const order = [];
    mockWriteCard.mockImplementation(async (techId, row) => { order.push(`${techId}:${row.type}`); return true; });
    db.mockImplementation((table) => {
      if (table === 'technicians') {
        const c = { where: jest.fn((arg) => { c.first = jest.fn(async () => ({ ...TECH, id: arg.id, name: arg.id })); return c; }), first: jest.fn() };
        return c;
      }
      if (table === 'scheduled_services as s') return chain({ ...VISIT, technician_id: 'tech-3' });
      if (table === 'tech_notifications') return cardsTable();
      throw new Error(`unexpected table ${table}`);
    });
    await Promise.all([
      notices.notifyAssignmentChange({ visitId: 'visit-1', fromTechId: 'tech-1', toTechId: 'tech-2', actorId: ADAM_ID }),
      notices.notifyAssignmentChange({ visitId: 'visit-1', fromTechId: 'tech-2', toTechId: 'tech-3', actorId: ADAM_ID }),
    ]);
    expect(order).toEqual(['tech-1:visit_unassigned', 'tech-2:visit_unassigned', 'tech-3:visit_assigned']);
    // A's card names who holds the visit NOW (the row), not the hook's own
    // destination B — A never gets a B→C notice to correct it.
    expect(mockWriteCard.mock.calls[0][1].payload.now_with).toBe('tech-3');
    mockWriteCard.mockResolvedValue(undefined);
  });

  test('the stale check and the feed insert share ONE transaction with the visit row locked (no transition can land between them)', async () => {
    transactions.length = 0;
    const reads = [];
    db.mockImplementation((table) => {
      if (table === 'technicians') {
        const c = { where: jest.fn((arg) => { c.first = jest.fn(async () => ({ ...TECH, id: arg.id, name: arg.id })); return c; }), first: jest.fn() };
        return c;
      }
      if (table === 'scheduled_services as s') {
        const c = chain(null, async () => { reads.push(c.forShare.mock.calls[0]); return { ...VISIT, technician_id: 'tech-2' }; });
        return c;
      }
      if (table === 'tech_notifications') {
        return { insert: jest.fn(async () => { reads.push('insert'); }) };
      }
      throw new Error(`unexpected table ${table}`);
    });
    await notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'assigned', technicianId: 'tech-2', actorId: ADAM_ID });
    // One transaction; inside it the row read is FOR SHARE OF s, then the insert.
    expect(transactions).toHaveLength(1);
    expect(reads).toEqual([['s'], 'insert']);
  });

  test('a direct creation notice queues behind a pending change for the same visit', async () => {
    const order = [];
    mockWriteCard.mockImplementation(async (techId, row) => { order.push(`${techId}:${row.type}`); return true; });
    let visitReads = 0;
    db.mockImplementation((table) => {
      if (table === 'technicians') {
        const c = { where: jest.fn((arg) => { c.first = jest.fn(async () => ({ ...TECH, id: arg.id, name: arg.id })); return c; }), first: jest.fn() };
        return c;
      }
      if (table === 'scheduled_services as s') {
        // The creation's read sees its own row; the change commits after it.
        const row = { ...VISIT, technician_id: visitReads < 1 ? 'tech-1' : 'tech-2' };
        const slow = visitReads++ === 0;
        return chain(null, slow ? () => new Promise((r) => setTimeout(() => r(row), 20)) : () => Promise.resolve(row));
      }
      if (table === 'tech_notifications') return cardsTable();
      throw new Error(`unexpected table ${table}`);
    });
    const creation = notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'assigned', technicianId: 'tech-1', actorId: 'customer_self_serve' });
    const change = notices.notifyAssignmentChange({ visitId: 'visit-1', fromTechId: 'tech-1', toTechId: 'tech-2', actorId: ADAM_ID });
    await Promise.all([creation, change]);
    expect(order).toEqual(['tech-1:visit_assigned', 'tech-1:visit_unassigned', 'tech-2:visit_assigned']);
    mockWriteCard.mockResolvedValue(undefined);
  });

  test('notifyVisitCancelled without a technicianId reads the assigned tech from the row', async () => {
    db.mockImplementation((table) => {
      if (table === 'scheduled_services') {
        const c = { where: jest.fn(() => c), first: jest.fn(async () => ({ technician_id: 'tech-1' })) };
        return c;
      }
      if (table === 'technicians') {
        const c = { where: jest.fn(() => c), first: jest.fn(async () => TECH) };
        return c;
      }
      if (table === 'scheduled_services as s') return chain({ ...VISIT, status: 'cancelled' });
      if (table === 'tech_notifications') return cardsTable();
      throw new Error(`unexpected table ${table}`);
    });
    await notices.notifyVisitCancelled({ visitId: 'visit-1' });
    expect(mockWriteCard).toHaveBeenCalledWith('tech-1', expect.objectContaining({ type: 'visit_cancelled' }));
  });

  test('no change (same tech, or both null) is a no-op; gate off never reads', async () => {
    expect(notices.notifyAssignmentChange({ visitId: 'visit-1', fromTechId: 'tech-1', toTechId: 'tech-1' })).toBeNull();
    expect(notices.notifyAssignmentChange({ visitId: 'visit-1', fromTechId: null, toTechId: null })).toBeNull();
    delete process.env.GATE_TECH_VISIT_NOTIFICATIONS;
    expect(notices.notifyAssignmentChange({ visitId: 'visit-1', fromTechId: 'tech-1', toTechId: 'tech-2' })).toBeNull();
    expect(db).not.toHaveBeenCalled();
  });

  test('a creation notice handed a caller trx waits for that commit too', async () => {
    let resolveCommit;
    const trx = { executionPromise: new Promise((res) => { resolveCommit = res; }) };
    notices.notifyTechVisitChange({ visitId: 'visit-1', kind: 'assigned', technicianId: 'tech-1', actorId: 'customer_estimate_accept', trx });
    await Promise.resolve();
    expect(mockWriteCard).not.toHaveBeenCalled();
    resolveCommit();
    await new Promise((r) => setImmediate(r));
    expect(mockWriteCard).toHaveBeenCalledWith('tech-1', expect.objectContaining({ type: 'visit_assigned' }));
    expect(mockWriteCard.mock.calls[0][1].payload.actor).toBe('by the customer online');
  });

  test('inside a caller transaction the notice waits for the OUTERMOST commit and is dropped on rollback', async () => {
    prime({ techs: { 'tech-1': TECH, 'tech-2': { ...TECH, id: 'tech-2', name: 'Tech Two' }, [ADAM_ID]: ADAM }, visit: { ...VISIT, technician_id: 'tech-2' } });
    let resolveCommit; let rejectCommit;
    const trx = { executionPromise: new Promise((res, rej) => { resolveCommit = res; rejectCommit = rej; }) };
    notices.notifyAssignmentChange({ visitId: 'visit-1', fromTechId: 'tech-1', toTechId: 'tech-2', actorId: ADAM_ID, trx });
    await Promise.resolve();
    expect(mockWriteCard).not.toHaveBeenCalled();
    resolveCommit();
    await new Promise((r) => setImmediate(r));
    expect(mockWriteCard).toHaveBeenCalledTimes(2);

    jest.clearAllMocks();
    const rolled = { executionPromise: new Promise((_res, rej) => { rejectCommit = rej; }) };
    notices.notifyAssignmentChange({ visitId: 'visit-1', fromTechId: 'tech-1', toTechId: 'tech-2', actorId: ADAM_ID, trx: rolled });
    rejectCommit(new Error('rollback'));
    await new Promise((r) => setImmediate(r));
    expect(mockWriteCard).not.toHaveBeenCalled();
  });
});

describe('formatWhen', () => {
  const { formatWhen } = notices._test;
  test('ET day label + compressed window', () => {
    expect(formatWhen('2026-09-10', '09:00:00', '11:00:00')).toBe('Thu Sep 10, 9–11 AM');
    expect(formatWhen('2026-09-10', '11:00', '13:00')).toBe('Thu Sep 10, 11 AM–1 PM');
    expect(formatWhen('2026-09-10', '09:30', null)).toBe('Thu Sep 10, 9:30 AM');
    expect(formatWhen(new Date('2026-09-10T12:00:00Z'), null, null)).toBe('Thu Sep 10');
    expect(formatWhen(null, '09:00', '11:00')).toBeNull();
  });
});

describe('a visit handed to the customer to pick a day (Quick Move)', () => {
  const { composeCard } = notices._test;
  const visit = (extra = {}) => ({
    id: 'visit-1', service_type: 'Quarterly Pest Control Service', status: 'pending',
    scheduled_date: '2026-11-11', window_start: null, window_end: null,
    customer_pick_by: new Date('2026-11-05T01:00:00Z'), // Wed, Nov 4 at 8 PM ET
    cust_first_name: 'Pat', cust_last_name: 'Sample', cust_address: '100 Example St', cust_city: 'Bradenton',
    ...extra,
  });

  test('the card says the customer is picking, never the parking date', () => {
    const card = composeCard({ kind: 'rescheduled', visit: visit(), actorText: 'the office', previous: { date: '2026-11-03', windowStart: '09:00', windowEnd: '10:00' } });
    expect(card.payload.when).toBe('the customer picks a day by Wed 8 PM');
    expect(JSON.stringify(card)).not.toMatch(/Nov 11/);
  });

  test('a deadline off the hour keeps its minutes (24 hours after the text, on a quarter hour)', () => {
    const card = composeCard({ kind: 'rescheduled', visit: visit({ customer_pick_by: new Date('2026-11-04T16:15:00Z') }), actorText: 'the office', previous: null });
    expect(card.payload.when).toBe('the customer picks a day by Wed 11:15 AM');
  });

  test('once the visit has a time it reads like any visit', () => {
    const card = composeCard({ kind: 'rescheduled', visit: visit({ window_start: '09:00:00', window_end: '11:00:00' }), actorText: 'the office', previous: null });
    expect(card.payload.when).toBe('Wed Nov 11, 9–11 AM');
  });

  test('its push says the customer is picking, and names the stamped street when the booking has one', () => {
    const { pushDetail, partsFromVisit } = notices._test;
    expect(pushDetail(partsFromVisit(visit(), 'assigned')))
      .toBe('Pat Sample · Quarterly Pest Control Service\nThe customer picks a day by Wed 8 PM · 100 Example St');
    expect(pushDetail(partsFromVisit(visit({ service_address_line1: '7 Sample Ct' }), 'rescheduled', 'Tue Nov 3, 9–10 AM')))
      .toBe('Pat Sample · Quarterly Pest Control Service\nThe customer picks a day by Wed 8 PM · 7 Sample Ct\nWas Tue Nov 3, 9–10 AM');
  });
});

describe('an open card read against its visit as it is now (owner 2026-11-04)', () => {
  const { liveCard, moverText } = notices._test;
  const TECH = 'tech-1';
  const cardRow = (type, payload, createdAt = '2026-10-02T08:11:00Z') => ({
    id: 'card-1', type, technician_id: TECH, created_at: createdAt,
    payload: { visit_id: 'visit-1', customer_name: 'Sample', service_type: 'Quarterly Pest Control Service', ...payload },
  });
  const live = (extra = {}) => ({
    id: 'visit-1', scheduled_date: '2026-11-05', window_start: '08:00:00', window_end: '09:00:00', status: 'confirmed',
    technician_id: TECH, customer_pick_by: null, cancelled_at: null, created_at: '2026-10-01T12:00:00Z',
    source_action: null, source_estimate_id: null, self_booking_id: null, holder_name: 'Pat Example', ...extra,
  });

  test('a card that still matches its visit is left as written', () => {
    const row = cardRow('visit_rescheduled', { when: 'Thu Nov 5, 8–9 AM', previous_when: 'Fri Nov 6, 11 AM–12 PM', actor: 'by auto-dispatch' });
    expect(liveCard(row, live(), null)).toBe(row);
  });

  test('a visit moved since its card: the card\'s time is struck, the time it has now shown, with the last mover', () => {
    const row = cardRow('visit_rescheduled', { when: 'Thu Nov 5, 8–9 AM', date: '2026-11-05', previous_when: 'Fri Nov 6, 11 AM–12 PM', actor: 'by auto-dispatch' });
    const out = liveCard(row, live({ scheduled_date: '2026-11-09', window_start: '16:00:00', window_end: '17:00:00' }),
      { initiated_by: 'customer_self_serve', created_at: '2026-11-04T19:49:51Z' });
    expect(out.type).toBe('visit_rescheduled');
    expect(out.payload).toMatchObject({
      previous_when: 'Thu Nov 5, 8–9 AM', previous_date: '2026-11-05', when: 'Mon Nov 9, 4–5 PM', date: '2026-11-09',
      actor: 'by the customer', changed_at: '2026-11-04T19:49:51.000Z', changed_again: true,
    });
    expect(row.payload.when).toBe('Thu Nov 5, 8–9 AM');
  });

  test('a new-visit card whose visit moved reads as a move; a move logged before the card names no one', () => {
    const row = cardRow('visit_assigned', { when: 'Sat Nov 14, 4–5 PM', date: '2026-11-14', actor: 'by the customer online', headline: 'New visit on your route' }, '2026-10-31T16:20:00Z');
    const out = liveCard(row, live(), { initiated_by: 'admin', created_at: '2026-10-31T16:00:00Z' });
    expect(out).toMatchObject({ type: 'visit_rescheduled', payload: { headline: 'New visit on your route', previous_when: 'Sat Nov 14, 4–5 PM', when: 'Thu Nov 5, 8–9 AM', actor: null, changed_at: null } });
  });

  test('a visit now on another tech\'s route, or cancelled, says so', () => {
    const row = cardRow('visit_assigned', { when: 'Thu Nov 5, 8–9 AM' });
    // The former holder reads nothing of the visit as it is now: its own time, no new holder.
    const off = liveCard(row, live({ technician_id: 'tech-2', scheduled_date: '2026-11-20', window_start: '13:00:00', window_end: '14:00:00' }), { initiated_by: 'admin', created_at: '2026-11-03T21:50:00Z' });
    expect(off).toMatchObject({ type: 'visit_unassigned', payload: { headline: 'Moved off your route', when: 'Thu Nov 5, 8–9 AM', now_with: null, now_elsewhere: true, ended: null, actor: null, changed_at: null } });
    expect(JSON.stringify(off)).not.toMatch(/Nov 20|Pat Example/);
    expect(liveCard(row, live({ technician_id: null }), null)).toMatchObject({ type: 'visit_unassigned', payload: { now_with: null, now_elsewhere: false } });
    expect(liveCard(row, live({ status: 'cancelled', cancelled_at: '2026-11-03T15:00:00Z' }), null))
      .toMatchObject({ type: 'visit_cancelled', payload: { headline: 'Visit cancelled', actor: null, changed_at: '2026-11-03T15:00:00.000Z' } });
  });

  test('an older card that took the visit off (or onto) today or tomorrow gives the "Was" line', () => {
    const row = cardRow('visit_rescheduled', { when: 'Thu Nov 5, 8–9 AM', previous_when: 'Wed Oct 28, 8–9 AM', actor: 'by auto-dispatch' });
    const out = liveCard(row, live(), null, 'Wed Nov 4, 9–10 AM');
    expect(out).toMatchObject({ type: 'visit_rescheduled', payload: { previous_when: 'Wed Nov 4, 9–10 AM', when: 'Thu Nov 5, 8–9 AM', actor: 'by auto-dispatch' } });
    expect(out.payload.changed_again).toBeUndefined();
    // The card's own slot is no news: left as written.
    expect(liveCard(row, live(), null, 'Thu Nov 5, 8–9 AM')).toBe(row);
  });

  test('a card that took the visit off today, then a silent move: "Was" stays today\'s slot', () => {
    const row = cardRow('visit_rescheduled', { when: 'Wed Nov 11, 9–10 AM', date: '2026-11-11', previous_when: 'Wed Nov 4, 9–10 AM', previous_date: '2026-11-04' });
    const out = liveCard(row, live({ scheduled_date: '2026-12-04', window_start: '09:00:00', window_end: '10:00:00' }), null, 'Wed Nov 4, 9–10 AM');
    expect(out.payload).toMatchObject({ previous_when: 'Wed Nov 4, 9–10 AM', previous_date: null, when: 'Fri Dec 4, 9–10 AM', changed_again: true });
  });

  test('a moved-off card stays as written while it names the holder, names no one after a later handover, and comes back with the visit', () => {
    const offCard = cardRow('visit_unassigned', { when: 'Thu Nov 5, 8–9 AM', headline: 'Moved off your route', now_with: 'Lee Sample', actor: 'by Virginia' });
    expect(liveCard(offCard, live({ technician_id: 'tech-3', holder_name: 'Lee Sample' }), null)).toBe(offCard);
    expect(liveCard(offCard, live({ technician_id: 'tech-4', holder_name: 'Kim Other' }), null))
      .toMatchObject({ type: 'visit_unassigned', payload: { now_with: null, now_elsewhere: true, actor: null, when: 'Thu Nov 5, 8–9 AM' } });
    // A recorded end ("Now cancelled") stays while the visit is still ended that way.
    const endedCard = cardRow('visit_unassigned', { when: 'Thu Nov 5, 8–9 AM', headline: 'Moved off your route', now_with: null, ended: 'cancelled', actor: 'by Virginia' });
    expect(liveCard(endedCard, live({ technician_id: 'tech-3', holder_name: 'Lee Sample', status: 'cancelled' }), null)).toBe(endedCard);
    expect(liveCard(endedCard, live({ technician_id: 'tech-3', holder_name: 'Lee Sample', status: 'confirmed' }), null))
      .toMatchObject({ payload: { ended: null, now_with: null, now_elsewhere: true } });
    expect(liveCard(offCard, live(), { initiated_by: 'admin', created_at: '2026-11-03T21:50:00Z' }))
      .toMatchObject({ type: 'visit_assigned', payload: { headline: 'Back on your route', when: 'Thu Nov 5, 8–9 AM', actor: 'by the office', changed_again: true, now_with: null } });
  });

  test('a cancelled card keeps its own line while cancelled, and says so when the visit is back', () => {
    const gone = cardRow('visit_cancelled', { when: 'Thu Nov 5, 8–9 AM', headline: 'Visit cancelled', actor: 'by the customer online' });
    expect(liveCard(gone, live({ status: 'cancelled', cancelled_at: '2026-11-03T15:00:00Z' }), null))
      .toMatchObject({ type: 'visit_cancelled', payload: { actor: 'by the customer online', changed_at: null } });
    expect(liveCard(gone, live(), null)).toMatchObject({ type: 'visit_assigned', payload: { headline: 'Back on your route' } });
  });

  test('a plan pause\'s skip stays a cancellation card, never "Back on your route"', () => {
    const skipped = cardRow('visit_cancelled', { when: 'Thu Nov 5, 8–9 AM', headline: 'Visit cancelled', actor: 'by the customer online' });
    expect(liveCard(skipped, live({ status: 'skipped' }), null))
      .toMatchObject({ type: 'visit_cancelled', payload: { headline: 'Visit cancelled', actor: 'by the customer online' } });
  });

  test('a customer-pick hand-off keeps its "picks a day" text', () => {
    const row = cardRow('visit_rescheduled', { when: 'the customer picks a day by Wed 8 PM' });
    expect(liveCard(row, live({ window_start: null, window_end: null, customer_pick_by: new Date('2026-11-05T01:00:00Z') }), null)).toBe(row);
  });

  test.each([
    ['by the customer online', { source_estimate_id: 'est-1' }, 'Customer accepted the estimate online'],
    ['by the customer online', { self_booking_id: 'sb-1' }, 'Customer booked online'],
    ['by the office', { source_action: 'ai_call_pipeline' }, 'Booked from a phone call (AI)'],
    ['by the office', { source_action: 'package_followup_auto' }, 'Booked as a follow-up visit'],
  ])('a new visit booked with its card (%s) names how it came in', (actor, source, line) => {
    const row = cardRow('visit_assigned', { when: 'Thu Nov 5, 8–9 AM', actor }, '2026-10-01T12:03:00Z');
    expect(liveCard(row, live(source), null).payload.actor_line).toBe(line);
  });

  test('a named staff actor, or a card written well after the booking, keeps its own line', () => {
    expect(liveCard(cardRow('visit_assigned', { when: 'Thu Nov 5, 8–9 AM', actor: 'by Virginia' }, '2026-10-01T12:03:00Z'), live({ source_action: 'ai_call_pipeline' }), null).payload.actor_line).toBeUndefined();
    expect(liveCard(cardRow('visit_assigned', { when: 'Thu Nov 5, 8–9 AM', actor: 'by the office' }, '2026-10-03T09:00:00Z'), live({ source_action: 'ai_call_pipeline' }), null).payload.actor_line).toBeUndefined();
  });

  test.each([
    ['admin', 'by the office'], ['admin_ib', 'by the office'], ['auto_dispatch', 'by auto-dispatch'],
    ['day_replan', 'by the route re-plan'], ['booking_make_room', 'to fit a new booking'], ['weather_auto', 'by the rain-out sweep'], ['customer_self_serve', 'by the customer'],
    ['tech', 'by the technician'], ['machine', 'automatically'], [null, 'by the office'],
  ])('mover %s reads "%s"', (initiatedBy, text) => {
    expect(moverText(initiatedBy)).toBe(text);
  });
});

describe('formatPromisedWindow', () => {
  const { formatPromisedWindow } = notices;
  test('reads the promised window instants, in ET, same style as formatWhen', () => {
    // 13:00Z / 15:00Z = 9 AM / 11 AM EDT.
    expect(formatPromisedWindow('2026-09-10T13:00:00.000Z', '2026-09-10T15:00:00.000Z')).toBe('Thu Sep 10, 9–11 AM');
  });
  test('a service block shorter than the arrival promise does not shrink the rendered window', () => {
    // The promise was 9-11 AM; a same-day service block of 9-10 AM (or any
    // other mutable visit field) must never be consulted here — this
    // function only ever sees the two promised instants (codex P1).
    const promised = formatPromisedWindow('2026-09-10T13:00:00.000Z', '2026-09-10T15:00:00.000Z');
    expect(promised).toBe('Thu Sep 10, 9–11 AM');
    expect(promised).not.toContain('9–10 AM');
  });
  test('no end instant renders a single time, matching formatWhen', () => {
    expect(formatPromisedWindow('2026-09-10T13:30:00.000Z', null)).toBe('Thu Sep 10, 9:30 AM');
  });
  test('no start instant is null', () => {
    expect(formatPromisedWindow(null, '2026-09-10T15:00:00.000Z')).toBeNull();
  });
});


describe('recordTrackingNotice (dedupe_key revival for an auto-superseded row)', () => {
  const { recordTrackingNotice } = notices;
  const techRow = { id: 'tech-a', employment_status: 'active', field_dispatchable: true };

  beforeAll(() => { process.env.GATE_NOSHOW_DETECTOR = 'true'; });
  afterAll(() => { delete process.env.GATE_NOSHOW_DETECTOR; });

  // A -> B -> A across sweeps: trackingKey is deterministic (no-show-detector.js),
  // so A's third-tick notice reuses the EXACT dedupe_key its own first-tick
  // notice used. dedupe_key is a GLOBAL unique index (unlike dispatch_alerts'
  // partial one), so once that row exists — dismissed or not — a plain insert
  // always conflicts. The fix distinguishes the sweep's own auto-dismissal
  // (payload.superseded_at stamped) from a tech's real Got-it tap (routes/
  // tech-notifications.js /dismiss, /confirm-start — no stamp) and revives
  // the same row only in the former case (codex P1, pre-push audit on
  // f32a48e35).
  function fakeTrx({ techResult = techRow, insertRows = [], reviveRows = [] } = {}) {
    const first = jest.fn().mockResolvedValue(techResult);
    const techWhere = jest.fn(() => ({ first }));
    const technicians = { where: techWhere };

    const insertReturning = jest.fn().mockResolvedValue(insertRows);
    const insertIgnore = jest.fn(() => ({ returning: insertReturning }));
    const onConflict = jest.fn(() => ({ ignore: insertIgnore }));
    const insert = jest.fn(() => ({ onConflict }));

    const reviveReturning = jest.fn().mockResolvedValue(reviveRows);
    const reviveUpdate = jest.fn(() => ({ returning: reviveReturning }));
    const reviveWhereRaw = jest.fn(() => ({ update: reviveUpdate }));
    const reviveWhereNotNull = jest.fn(() => ({ whereRaw: reviveWhereRaw }));
    const reviveWhere = jest.fn(() => ({ whereNotNull: reviveWhereNotNull }));
    const techNotifications = { insert, where: reviveWhere };

    const trx = jest.fn((name) => {
      if (name === 'technicians') return technicians;
      if (name === 'tech_notifications') return techNotifications;
      throw new Error(`fake trx: unexpected table ${name}`);
    });
    trx.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
    return {
      trx, techWhere, first, insert, onConflict, insertIgnore, insertReturning,
      reviveWhere, reviveWhereNotNull, reviveWhereRaw, reviveUpdate, reviveReturning,
    };
  }

  const args = { visitId: 'visit-1', technicianId: 'tech-a', stage: 2, dedupeKey: 'tracking:visit-1:2026-09-10T13:00:00.000Z:2:tech_late:tech-a',
    message: 'The promised window ended over 30 minutes ago; no arrival is recorded.', payload: { customer_name: 'Test Customer' } };

  test('a plain insert (no conflict) never touches the revive path', async () => {
    const mocks = fakeTrx({ insertRows: [{ id: 'row-1' }] });
    const result = await recordTrackingNotice(mocks.trx, args);
    expect(result).toMatchObject({ technicianId: 'tech-a', visitId: 'visit-1' });
    expect(mocks.reviveWhere).not.toHaveBeenCalled();
  });

  test('a conflict with no matching dismissed+superseded row stays quiet (already active, or a human dismissed it)', async () => {
    const mocks = fakeTrx({ insertRows: [], reviveRows: [] });
    const result = await recordTrackingNotice(mocks.trx, args);
    expect(result).toBeNull();
    expect(mocks.reviveWhere).toHaveBeenCalledWith({ dedupe_key: args.dedupeKey });
    expect(mocks.reviveWhereNotNull).toHaveBeenCalledWith('dismissed_at');
    expect(mocks.reviveWhereRaw.mock.calls[0][0]).toMatch(/payload->>'superseded_at'.*IS NOT NULL/);
  });

  test('a conflict against an auto-superseded, dismissed row revives it in place', async () => {
    const mocks = fakeTrx({ insertRows: [], reviveRows: [{ id: 'row-1' }] });
    const result = await recordTrackingNotice(mocks.trx, args);
    expect(result).toMatchObject({ technicianId: 'tech-a', visitId: 'visit-1' });
    expect(mocks.reviveUpdate).toHaveBeenCalledWith(expect.objectContaining({
      technician_id: 'tech-a', message: args.message, payload: args.payload, read: false, dismissed_at: null,
    }));
  });

  // codex P1 (pre-push audit on bb2ff6752): routes/tech-notifications.js's
  // GET feed classifies freshness and orders its 20-row window by
  // created_at. A revive that bumped only updated_at would keep the row's
  // ORIGINAL created_at — a stage-2 tracking card re-alerted days after its
  // first occurrence would still sort/classify as stale, not the fresh
  // occurrence it actually is.
  // The arrival-check push stays generic: the owner's 2026-11-18 ruling put
  // customer details on the visit-change pushes only. Round 1 put the
  // customer's name in the tracking push title; round 5 took it back out and
  // left it on the durable card.
  test('push title and URL stay generic while verified-device body carries full customer details (2026-12-18)', async () => {
    const mocks = fakeTrx({ insertRows: [{ id: 'row-1' }] });
    const fullArgs = {
      ...args,
      payload: {
        customer_name: 'Example',
        customer_full_name: 'Jordan Example',
        service_type: 'Quarterly Pest Control',
        when: 'Thu Sep 10, 9–11 AM',
        promised_window: { start_at: '2026-09-10T13:00:00.000Z', end_at: '2026-09-10T15:00:00.000Z' },
      },
    };
    const stage2 = await recordTrackingNotice(mocks.trx, fullArgs);
    expect(stage2.pushTitle).toBe('Arrival window passed');
    expect(stage2.pushTitle).not.toMatch(/Jordan|Example/);
    expect(stage2.url).toBe('/admin/dispatch?tab=schedule&date=2026-09-10&appointment=visit-1&alert=arrival');
    expect(stage2.url).not.toMatch(/Jordan|Example/);
    expect(stage2.pushBody).toBe('Jordan Example · Quarterly Pest Control · Thu Sep 10, 9–11 AM');
    expect(stage2.stage).toBe(2);
    expect(stage2.promisedStartAt).toBe('2026-09-10T13:00:00.000Z');
    const stage1 = await recordTrackingNotice(fakeTrx({ insertRows: [{ id: 'row-2' }] }).trx, { ...fullArgs, stage: 1 });
    expect(stage1.pushTitle).toBe('Arrival window passed');
    expect(stage1.stage).toBe(1);
    const open = { start_at: new Date(Date.now() - 85 * 60000).toISOString(), end_at: new Date(Date.now() + 35 * 60000).toISOString() };
    const early = await recordTrackingNotice(fakeTrx({ insertRows: [{ id: 'row-3' }] }).trx, { ...fullArgs, stage: 1, payload: { ...fullArgs.payload, promised_window: open } });
    expect(early.pushTitle).toBe('Leave now for your visit');
    // The identifying detail is still written to the row the tech feed renders.
    expect(mocks.insert.mock.calls[0][0].payload).toEqual(fullArgs.payload);
  });

  test('a revive refreshes created_at, not just updated_at — the row reads as a fresh occurrence', async () => {
    const mocks = fakeTrx({ insertRows: [], reviveRows: [{ id: 'row-1' }] });
    await recordTrackingNotice(mocks.trx, args);
    const updateArg = mocks.reviveUpdate.mock.calls[0][0];
    expect(updateArg.created_at).toBeInstanceOf(Date);
    expect(updateArg.updated_at).toBeInstanceOf(Date);
    // Same instant for both — one revive is one "this is now" stamp, not two.
    expect(updateArg.created_at.getTime()).toBe(updateArg.updated_at.getTime());
  });
});

describe('the second line stays inside the providers\' payload (pre-push audit P1)', () => {
  const { fitBody, BODY_BYTE_BUDGET } = require('../services/tech-visit-notifications')._test;
  test('a short line is unchanged; a long multibyte one is cut to the byte budget, with "…"', () => {
    expect(fitBody('Ana Ruiz · Pest Control')).toBe('Ana Ruiz · Pest Control');
    expect(fitBody('')).toBe('');
    const long = `${'Ñandú 🐜 '.repeat(400)}`;
    const cut = fitBody(long);
    expect(Buffer.byteLength(cut, 'utf8')).toBeLessThanOrEqual(BODY_BYTE_BUDGET);
    expect(cut.endsWith('…')).toBe(true);
    expect(long.startsWith(cut.slice(0, -1))).toBe(true);
  });
});
