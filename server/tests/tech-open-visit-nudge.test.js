// These are the alerts as a technician gets them; tech-alerts-off*.test.js covers the switch off.
process.env.GATE_TECH_ALERTS = 'true';

// tech-open-visit-nudge.js — the evening "you still have open visits from
// today" reminder (owner ask 2026-09-28). When it may go out is
// evening-nudge-timing-postgres.test.js. Covers the paid-text gate, the
// query's status/date scoping, per-technician grouping and message shape,
// eligibility/phone skips, the durable per-tech/per-day dedupe claim, and
// the internal-alert recipient override.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/twilio', () => ({ sendSMS: jest.fn(), isKnownOwnerPhone: jest.fn(() => false) }));
jest.mock('../services/push-notifications', () => ({ sendToAdminUser: jest.fn() }));
jest.mock('../services/notification-triggers', () => ({ triggerNotification: jest.fn() }));
jest.mock('../services/evening-nudge-timing', () => ({
  ...jest.requireActual('../services/evening-nudge-timing'), eveningTiming: jest.fn(),
}));

const db = require('../models/db');
const TwilioService = require('../services/twilio');
const PushService = require('../services/push-notifications');
const logger = require('../services/logger');
const { triggerNotification } = require('../services/notification-triggers');
const { eveningTiming } = require('../services/evening-nudge-timing');
const { runTechOpenVisitNudge, _test } = require('../services/tech-open-visit-nudge');

const GATE = 'GATE_TECH_OPEN_VISIT_NUDGE';

function chain(overrides = {}) {
  const c = {
    join: jest.fn(() => c),
    leftJoin: jest.fn(() => c),
    where: jest.fn(() => c),
    whereIn: jest.fn(() => c),
    whereNotNull: jest.fn(() => c),
    whereNull: jest.fn(() => c),
    whereNotExists: jest.fn(() => c),
    whereBetween: jest.fn(() => c),
    orderBy: jest.fn(() => c),
    select: jest.fn().mockResolvedValue([]),
    insert: jest.fn(() => c),
    onConflict: jest.fn(() => c),
    ignore: jest.fn(() => c),
    returning: jest.fn().mockResolvedValue(['new-id']),
    update: jest.fn().mockResolvedValue(1),
  };
  Object.assign(c, overrides);
  // The service also reads re-services still open from earlier days (the query
  // that asks for scheduled_date < today). A test that fixes the rows of "today's
  // visits" gets no carry-over rows, so those tests stay about today's stops.
  if (overrides.select) {
    const todayRows = overrides.select;
    c.isCarry = false;
    c.where = jest.fn((...args) => { if (args[1] === '<') c.isCarry = true; return c; });
    c.select = jest.fn((...args) => (c.isCarry ? Promise.resolve([]) : todayRows(...args)));
  }
  return c;
}

// One open visit row shaped exactly like the service's own select().
function visitRow({
  id, techId, techName = 'Tech', employmentStatus = 'active', fieldDispatchable = true,
  techPhone = '941-555-0101', windowStart = '09:00:00', serviceType = 'Pest Control',
  custFirst = 'Ana', custLast = 'Ruiz', status = 'on_site',
}) {
  return {
    visit_id: id,
    status,
    window_start: windowStart,
    service_type: serviceType,
    technician_id: techId,
    tech_name: techName,
    employment_status: employmentStatus,
    field_dispatchable: fieldDispatchable,
    tech_phone: techPhone,
    cust_first_name: custFirst,
    cust_last_name: custLast,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env[GATE];
  eveningTiming.mockResolvedValue('send');
  db.raw = jest.fn((sql) => ({ raw: sql }));
  TwilioService.sendSMS.mockResolvedValue({ success: true, sid: 'SM123', deliveryOutcome: 'accepted' });
  // Fixture techs are the owner (texted) unless a test says otherwise.
  TwilioService.isKnownOwnerPhone.mockReturnValue(true);
  PushService.sendToAdminUser.mockResolvedValue({ sent: 0 });
});

describe('when it runs', () => {
  test.each(['2026-09-28T21:58:00Z', '2026-09-29T02:00:00Z'])('outside 6 PM to 10 PM ET (%s): no db call at all', async (at) => {
    expect(await runTechOpenVisitNudge({ now: new Date(at) })).toEqual({ status: 'off_hours' });
    expect(db).not.toHaveBeenCalled();
  });
});

describe('query scoping', () => {
  beforeEach(() => { process.env[GATE] = 'true'; });

  test('scopes to today\'s ET calendar date and the open-status allowlist', async () => {
    const reads = [];
    db.mockImplementation((table) => {
      if (table === 'scheduled_services as s') { const c = chain(); reads.push(c); return c; }
      return chain();
    });
    // 11:30 PM UTC on 2026-09-28 is 7:30 PM ET the same day — not a UTC
    // date-boundary edge case yet.
    await runTechOpenVisitNudge({ now: new Date('2026-09-28T23:30:00Z') });
    const visitChain = reads[0]; // the sweep's read of today's stops
    expect(visitChain.where).toHaveBeenCalledWith('s.scheduled_date', '2026-09-28');
    expect(visitChain.whereIn).toHaveBeenCalledWith('s.status', ['pending', 'confirmed', 'en_route', 'on_site']);
    expect(visitChain.whereNotNull).toHaveBeenCalledWith('s.technician_id');
  });

  test('ET date boundary: 1:30 AM UTC is still 9:30 PM ET the PREVIOUS day', async () => {
    const reads = [];
    db.mockImplementation((table) => {
      if (table === 'scheduled_services as s') { const c = chain(); reads.push(c); return c; }
      return chain();
    });
    // 2026-09-29T01:30:00Z = 2026-09-28 21:30 America/New_York (EDT, UTC-4).
    await runTechOpenVisitNudge({ now: new Date('2026-09-29T01:30:00Z') });
    expect(reads[0].where).toHaveBeenCalledWith('s.scheduled_date', '2026-09-28');
  });
});

describe('runTechOpenVisitNudge — grouping, eligibility, sends', () => {
  beforeEach(() => { process.env[GATE] = 'true'; });

  test('groups multiple visits for one technician into ONE text; unassignable and no-phone techs are skipped without sending', async () => {
    const rows = [
      visitRow({ id: 'v1', techId: 'tech-a', techName: 'Maria Lopez', custFirst: 'Ana', custLast: 'Ruiz', windowStart: '09:00:00' }),
      visitRow({ id: 'v2', techId: 'tech-a', techName: 'Maria Lopez', custFirst: 'Ben', custLast: 'Cole', windowStart: '13:00:00' }),
      // Prospective / not field-dispatchable — never texted.
      visitRow({ id: 'v3', techId: 'tech-b', techName: 'Ex Tech', employmentStatus: 'inactive', custFirst: 'Cy', custLast: 'Dole' }),
      // Active + field-dispatchable, no phone on file → not the owner, so it
      // gets the tech-home card (+ push) instead of a text.
      visitRow({ id: 'v4', techId: 'tech-c', techName: 'No Phone Tech', techPhone: null, custFirst: 'Dee', custLast: 'Earl' }),
    ];
    db.mockImplementation((table) => {
      if (table === 'scheduled_services as s') return chain({ select: jest.fn().mockResolvedValue(rows) });
      if (table === 'tech_notifications') return chain();
      return chain();
    });

    const r = await runTechOpenVisitNudge({ now: new Date('2026-09-28T23:00:00Z') });

    expect(r).toEqual({ status: 'ok', techs: 3, sent: 2, skipped: 1, waiting: 0, visits: 4, carryover: 0 });
    expect(TwilioService.sendSMS).toHaveBeenCalledTimes(1);
    const [to, body] = TwilioService.sendSMS.mock.calls[0];
    expect(to).toBe('+19415550101');
    expect(body).toContain('Waves: 2 visits from today are still open');
    expect(body).toContain('Ana R.');
    expect(body).toContain('Ben C.');
    expect(PushService.sendToAdminUser).toHaveBeenCalledWith('tech-c', expect.any(Object));
  });

  test('the owner text is internal_alert + allowOwnerSms, with no unknown-recipient override', async () => {
    const rows = [visitRow({ id: 'v1', techId: 'tech-a' })];
    db.mockImplementation((table) => {
      if (table === 'scheduled_services as s') return chain({ select: jest.fn().mockResolvedValue(rows) });
      return chain();
    });
    await runTechOpenVisitNudge({ now: new Date('2026-09-28T23:00:00Z') });
    expect(TwilioService.sendSMS).toHaveBeenCalledWith(
      '+19415550101',
      expect.any(String),
      // allowOwnerSms: the owner is the only tech, so without it twilio.js
      // turns the text into an admin-bell notice instead of an SMS.
      expect.objectContaining({ messageType: 'internal_alert', allowOwnerSms: true }),
    );
    expect(TwilioService.sendSMS.mock.calls[0][2]).not.toHaveProperty('allowUnknownInternalAlertRecipient');
  });

  test('a tech with no open visits today never appears — no row, no send', async () => {
    db.mockImplementation((table) => {
      if (table === 'scheduled_services as s') return chain({ select: jest.fn().mockResolvedValue([]) });
      return chain();
    });
    const r = await runTechOpenVisitNudge({ now: new Date('2026-09-28T23:00:00Z') });
    expect(r).toEqual({ status: 'ok', techs: 0, sent: 0, skipped: 0, waiting: 0, visits: 0, carryover: 0 });
    expect(TwilioService.sendSMS).not.toHaveBeenCalled();
  });

  test('completed/cancelled/other-day visits are excluded by the query itself, not filtered client-side', async () => {
    // The service trusts the DB query's own status/date scoping — assert it
    // asked for exactly the open allowlist (covered above) and does no
    // additional client-side status filtering that could mask a query bug:
    // every row the mock returns is treated as open.
    const rows = [visitRow({ id: 'v1', techId: 'tech-a' })];
    db.mockImplementation((table) => {
      if (table === 'scheduled_services as s') return chain({ select: jest.fn().mockResolvedValue(rows) });
      return chain();
    });
    const r = await runTechOpenVisitNudge({ now: new Date('2026-09-28T23:00:00Z') });
    expect(r.visits).toBe(1);
  });

  test('more than 5 open visits: only 5 listed, then "+N more"', async () => {
    const rows = Array.from({ length: 7 }, (_, i) => visitRow({
      id: `v${i}`, techId: 'tech-a', custFirst: `Cust${i}`, custLast: 'Zz', windowStart: `0${(i % 9) + 1}:00:00`,
    }));
    db.mockImplementation((table) => {
      if (table === 'scheduled_services as s') return chain({ select: jest.fn().mockResolvedValue(rows) });
      return chain();
    });
    await runTechOpenVisitNudge({ now: new Date('2026-09-28T23:00:00Z') });
    const body = TwilioService.sendSMS.mock.calls[0][1];
    const lines = body.split('\n');
    // header + 5 listed + "+2 more"
    expect(lines).toHaveLength(7);
    expect(lines[lines.length - 1]).toBe('+2 more');
    expect(body).toContain('Waves: 7 visits from today are still open');
  });

  test('a never-started visit is listed but marked "(not started)"; a started one is not', async () => {
    const rows = [
      visitRow({ id: 'v1', techId: 'tech-a', custFirst: 'Ana', custLast: 'Ruiz', status: 'on_site', windowStart: '09:00:00' }),
      visitRow({ id: 'v2', techId: 'tech-a', custFirst: 'Bo', custLast: 'Lee', status: 'confirmed', windowStart: '11:00:00' }),
    ];
    db.mockImplementation((table) => {
      if (table === 'scheduled_services as s') return chain({ select: jest.fn().mockResolvedValue(rows) });
      return chain();
    });
    await runTechOpenVisitNudge({ now: new Date('2026-09-28T23:00:00Z') });
    const lines = TwilioService.sendSMS.mock.calls[0][1].split('\n');
    expect(lines[0]).toContain('Tap to close out:');
    expect(lines[1]).toBe('9:00 AM - Ana R. - Pest Control');
    expect(lines[2]).toBe('11:00 AM - Bo L. - Pest Control (not started)');
  });

  test('a visit whose window starts after the send time (an evening stop) is left out; no window is kept', async () => {
    const reads = [];
    db.mockImplementation((table) => {
      if (table === 'scheduled_services as s') { const c = chain(); reads.push(c); return c; }
      return chain();
    });
    await runTechOpenVisitNudge({ now: new Date('2026-09-28T23:00:00Z') }); // 7:00 PM EDT
    const windowFilter = reads[0].where.mock.calls.map((c) => c[0]).find((a) => typeof a === 'function');
    expect(windowFilter).toBeDefined();
    const q = { whereNull: jest.fn(() => q), orWhere: jest.fn(() => q) };
    windowFilter(q);
    expect(q.whereNull).toHaveBeenCalledWith('s.window_start');
    expect(q.orWhere).toHaveBeenCalledWith('s.window_start', '<=', '19:00');
  });

  test('message never contains a full last name — first name + last initial only', async () => {
    const rows = [visitRow({ id: 'v1', techId: 'tech-a', custFirst: 'Alexandra', custLast: 'Winterbottom' })];
    db.mockImplementation((table) => {
      if (table === 'scheduled_services as s') return chain({ select: jest.fn().mockResolvedValue(rows) });
      return chain();
    });
    await runTechOpenVisitNudge({ now: new Date('2026-09-28T23:00:00Z') });
    const body = TwilioService.sendSMS.mock.calls[0][1];
    expect(body).toContain('Alexandra W.');
    expect(body).not.toContain('Winterbottom');
  });

  test('a definite Twilio refusal is counted as skipped and is not tried again that day', async () => {
    TwilioService.sendSMS.mockResolvedValue({ success: false, error: 'blocked' });
    const rows = [visitRow({ id: 'v1', techId: 'tech-a' })];
    const notifChains = [];
    db.mockImplementation((table) => {
      if (table === 'scheduled_services as s') return chain({ select: jest.fn().mockResolvedValue(rows) });
      if (table === 'tech_notifications') { const c = chain({ del: jest.fn().mockResolvedValue(1) }); notifChains.push(c); return c; }
      return chain();
    });
    const r = await runTechOpenVisitNudge({ now: new Date('2026-09-28T23:00:00Z') });
    expect(r).toEqual({ status: 'ok', techs: 1, sent: 0, skipped: 1, waiting: 0, visits: 1, carryover: 0 });
    // The job runs every 2 minutes: a released claim would try the same text all evening.
    expect(notifChains.every((c) => c.del.mock.calls.length === 0)).toBe(true);
  });

  test('a thrown send keeps the claim — the text may be out, so no second copy', async () => {
    TwilioService.sendSMS.mockRejectedValue(new Error('socket hang up'));
    const rows = [visitRow({ id: 'v1', techId: 'tech-a' })];
    const notifChains = [];
    db.mockImplementation((table) => {
      if (table === 'scheduled_services as s') return chain({ select: jest.fn().mockResolvedValue(rows) });
      if (table === 'tech_notifications') { const c = chain({ del: jest.fn().mockResolvedValue(1) }); notifChains.push(c); return c; }
      return chain();
    });
    const r = await runTechOpenVisitNudge({ now: new Date('2026-09-28T23:00:00Z') });
    expect(r).toEqual({ status: 'ok', techs: 1, sent: 0, skipped: 1, waiting: 0, visits: 1, carryover: 0 });
    expect(notifChains.every((c) => c.del.mock.calls.length === 0)).toBe(true);
  });
});

describe('dedupe — one text per technician per ET day', () => {
  beforeEach(() => { process.env[GATE] = 'true'; });

  test('claims a dedupe_key row keyed on technician + ET date before sending', async () => {
    const rows = [visitRow({ id: 'v1', techId: 'tech-a' })];
    let notifChain;
    db.mockImplementation((table) => {
      if (table === 'scheduled_services as s') return chain({ select: jest.fn().mockResolvedValue(rows) });
      if (table === 'tech_notifications') { notifChain = notifChain || chain(); return notifChain; }
      return chain();
    });
    await runTechOpenVisitNudge({ now: new Date('2026-09-28T23:00:00Z') });
    expect(notifChain.insert).toHaveBeenCalledWith(expect.objectContaining({
      technician_id: 'tech-a',
      type: 'tech_open_visit_nudge',
      dedupe_key: 'tech_open_visit_nudge:tech-a:2026-09-28',
      // Born read + dismissed: a send marker, never a tech-home card.
      read: true,
      dismissed_at: expect.any(Date),
    }));
    expect(notifChain.onConflict).toHaveBeenCalledWith('dedupe_key');
    expect(notifChain.ignore).toHaveBeenCalled();
    expect(TwilioService.sendSMS).toHaveBeenCalledTimes(1);
  });

  test('a second run the same ET day (claim already taken) sends nothing', async () => {
    const rows = [visitRow({ id: 'v1', techId: 'tech-a' })];
    db.mockImplementation((table) => {
      if (table === 'scheduled_services as s') return chain({ select: jest.fn().mockResolvedValue(rows) });
      // The unique index already holds this key — onConflict/ignore means
      // the insert returns no id on the second run.
      if (table === 'tech_notifications') return chain({ returning: jest.fn().mockResolvedValue([]) });
      return chain();
    });
    const r = await runTechOpenVisitNudge({ now: new Date('2026-09-28T23:00:00Z') });
    expect(r).toEqual({ status: 'ok', techs: 1, sent: 0, skipped: 1, waiting: 0, visits: 1, carryover: 0 });
    expect(TwilioService.sendSMS).not.toHaveBeenCalled();
  });
});

describe('pure helpers', () => {
  test('customerLabel: first name + last initial, or first-name-only, or "Customer" with neither', () => {
    expect(_test.customerLabel({ customerFirst: 'Ana', customerLast: 'Ruiz' })).toBe('Ana R.');
    expect(_test.customerLabel({ customerFirst: 'Ana', customerLast: '' })).toBe('Ana');
    expect(_test.customerLabel({ customerFirst: '', customerLast: '' })).toBe('Customer');
  });

  test('clock12 formats a TIME column as 12-hour ET clock text', () => {
    expect(_test.clock12('09:00:00')).toBe('9:00 AM');
    expect(_test.clock12('13:05:00')).toBe('1:05 PM');
    expect(_test.clock12('00:00:00')).toBe('12:00 AM');
    expect(_test.clock12(null)).toBeNull();
  });

  test('dedupeKeyFor is stable per technician + ET date', () => {
    expect(_test.dedupeKeyFor('tech-a', '2026-09-28')).toBe('tech_open_visit_nudge:tech-a:2026-09-28');
  });
});

describe('recipient, absence, and failure outcomes (Codex r1)', () => {
  beforeEach(() => { process.env[GATE] = 'true'; });
  afterEach(() => { delete process.env.ADAM_PHONE; });

  test("the owner's office-line tech phone is swapped for the owner's own cell", async () => {
    // Waves-owned office line on the owner's technicians row (usableCell refuses it).
    const officeLine = '+19413187612';
    process.env.ADAM_PHONE = '941-555-0199';
    TwilioService.isKnownOwnerPhone.mockImplementation((p) => String(p).replace(/\D/g, '').endsWith('9413187612'));
    const rows = [visitRow({ id: 'v1', techId: 'tech-owner', techPhone: officeLine })];
    db.mockImplementation((table) => {
      if (table === 'scheduled_services as s') return chain({ select: jest.fn().mockResolvedValue(rows) });
      return chain();
    });
    const r = await runTechOpenVisitNudge({ now: new Date('2026-09-28T23:00:00Z') });
    expect(r.sent).toBe(1);
    expect(TwilioService.sendSMS).toHaveBeenCalledWith('+19415550199', expect.any(String), expect.objectContaining({ allowOwnerSms: true }));
    expect(TwilioService.sendSMS.mock.calls[0][0]).not.toBe(officeLine);
  });

  test('any tech who is not the owner gets a tech-home card + push, never a text (keeps staff out of customer threads)', async () => {
    TwilioService.isKnownOwnerPhone.mockReturnValue(false);
    PushService.sendToAdminUser.mockResolvedValue({ sent: 1 });
    const rows = [visitRow({ id: 'v1', techId: 'tech-b', techPhone: '941-555-0144' })];
    const notifChains = [];
    db.mockImplementation((table) => {
      if (table === 'scheduled_services as s') return chain({ select: jest.fn().mockResolvedValue(rows) });
      if (table === 'tech_notifications') { const c = chain(); notifChains.push(c); return c; }
      return chain();
    });
    const r = await runTechOpenVisitNudge({ now: new Date('2026-09-28T23:00:00Z') });
    expect(r).toMatchObject({ sent: 1, skipped: 0 });
    expect(TwilioService.sendSMS).not.toHaveBeenCalled();
    // The marker row is published as a visible card with the live list.
    const card = notifChains.find((c) => c.update.mock.calls.length);
    expect(card.update).toHaveBeenCalledWith(expect.objectContaining({
      read: false, dismissed_at: null, message: expect.stringContaining('1 visit from today still open.'),
    }));
    expect(PushService.sendToAdminUser).toHaveBeenCalledWith('tech-b', expect.objectContaining({
      title: '1 visit from today still open', url: '/admin/dispatch?tab=schedule&notices=1',
    }));
  });

  test('technician alerts off: another technician\'s open visits go to the office, with no push', async () => {
    delete process.env.GATE_TECH_ALERTS;
    const tell = jest.spyOn(require('../services/tech-alerts'), 'tellOffice').mockResolvedValue(true);
    TwilioService.isKnownOwnerPhone.mockReturnValue(false);
    const rows = [visitRow({ id: 'v1', techId: 'tech-b', techPhone: '941-555-0144' })];
    db.mockImplementation((table) => (table === 'scheduled_services as s' ? chain({ select: jest.fn().mockResolvedValue(rows) }) : chain()));
    expect(await runTechOpenVisitNudge({ now: new Date('2026-09-28T23:00:00Z') })).toMatchObject({ sent: 1 });
    const [[told], ...more] = tell.mock.calls;
    tell.mockRestore();
    process.env.GATE_TECH_ALERTS = 'true';
    expect(PushService.sendToAdminUser).not.toHaveBeenCalled();
    expect(TwilioService.sendSMS).not.toHaveBeenCalled();
    expect(more).toEqual([]);
    expect([told.technicianId, told.banner, told.say('', 'Terry'), told.why('Terry')]).toEqual(['tech-b', true, 'Terry has 1 open visit', '1 visit from today still open']);
  });

  test('while their shift runs, the one evening card also says to clock out', async () => {
    TwilioService.isKnownOwnerPhone.mockReturnValue(false);
    const rows = [visitRow({ id: 'v1', techId: 'tech-b', techPhone: '941-555-0144' })];
    const notes = [];
    const shift = chain({ first: jest.fn().mockResolvedValue({ id: 'shift-1' }) });
    db.mockImplementation((table) => {
      if (table === 'scheduled_services as s') return chain({ select: jest.fn().mockResolvedValue(rows) });
      if (table === 'time_entries') return shift;
      if (table === 'tech_notifications') { const c = chain(); notes.push(c); return c; }
      return chain();
    });
    await runTechOpenVisitNudge({ now: new Date('2026-09-28T23:00:00Z') });
    expect(shift.where).toHaveBeenCalledWith({ technician_id: 'tech-b', entry_type: 'shift', status: 'active' });
    const [card] = notes.flatMap((c) => c.update.mock.calls).map(([patch]) => patch).filter((patch) => patch.payload);
    expect(card.message).toMatch(/You are still clocked in\. Clock out when you are done\.$/);
    expect(JSON.parse(card.payload)).toMatchObject({ clock_out: true });
    expect(PushService.sendToAdminUser).toHaveBeenCalledWith('tech-b', expect.objectContaining({ body: 'Close them out, then clock out.' }));
  });

  test('a push that reaches no device still leaves the card — counted as sent, slot kept', async () => {
    TwilioService.isKnownOwnerPhone.mockReturnValue(false);
    PushService.sendToAdminUser.mockResolvedValue({ sent: 0 });
    const rows = [visitRow({ id: 'v1', techId: 'tech-b', techPhone: '941-555-0144' })];
    const notifChains = [];
    db.mockImplementation((table) => {
      if (table === 'scheduled_services as s') return chain({ select: jest.fn().mockResolvedValue(rows) });
      if (table === 'tech_notifications') { const c = chain({ del: jest.fn().mockResolvedValue(1) }); notifChains.push(c); return c; }
      return chain();
    });
    const r = await runTechOpenVisitNudge({ now: new Date('2026-09-28T23:00:00Z') });
    expect(r).toMatchObject({ sent: 1, skipped: 0 });
    expect(notifChains.every((c) => c.del.mock.calls.length === 0)).toBe(true);
  });

  test('members of one visit group are ONE stop: one line, services joined, count by stop', async () => {
    const rows = [
      { ...visitRow({ id: 'v1', techId: 'tech-a', custFirst: 'Ana', custLast: 'Ruiz', serviceType: 'Pest Control', windowStart: '09:00:00', status: 'confirmed' }), stop_id: 'grp-1' },
      { ...visitRow({ id: 'v2', techId: 'tech-a', custFirst: 'Ana', custLast: 'Ruiz', serviceType: 'Lawn Care', windowStart: '09:00:00', status: 'on_site' }), stop_id: 'grp-1' },
      visitRow({ id: 'v3', techId: 'tech-a', custFirst: 'Bo', custLast: 'Lee', windowStart: '11:00:00' }),
    ];
    let notifChain;
    db.mockImplementation((table) => {
      if (table === 'scheduled_services as s') return chain({ select: jest.fn().mockResolvedValue(rows) });
      if (table === 'tech_notifications') { notifChain = notifChain || chain(); return notifChain; }
      return chain();
    });
    await runTechOpenVisitNudge({ now: new Date('2026-09-28T23:00:00Z') });
    const lines = TwilioService.sendSMS.mock.calls[0][1].split('\n');
    expect(lines[0]).toContain('Waves: 2 visits from today are still open');
    // One member started → the stop is started (no "(not started)").
    expect(lines[1]).toBe('9:00 AM - Ana R. - Pest Control + Lawn Care');
    expect(lines).toHaveLength(3);
    const payload = JSON.parse(notifChain.insert.mock.calls[0][0].payload);
    expect(payload.visit_ids).toEqual(['v1', 'v2', 'v3']);
    expect(payload.count).toBe(2);
  });

  test('a failed claim insert logs an error tag, never err.message (it can carry customer names)', async () => {
    const rows = [visitRow({ id: 'v1', techId: 'tech-a', custFirst: 'Alexandra', custLast: 'Winterbottom' })];
    const dbErr = Object.assign(new Error('insert into "tech_notifications" ... Alexandra W. - duplicate'), { code: '23502' });
    db.mockImplementation((table) => {
      if (table === 'scheduled_services as s') return chain({ select: jest.fn().mockResolvedValue(rows) });
      if (table === 'tech_notifications') return chain({ returning: jest.fn().mockRejectedValue(dbErr) });
      return chain();
    });
    const r = await runTechOpenVisitNudge({ now: new Date('2026-09-28T23:00:00Z') });
    expect(r).toMatchObject({ sent: 0, skipped: 1 });
    const logged = [...logger.error.mock.calls, ...logger.warn.mock.calls, ...logger.info.mock.calls].map((c) => String(c[0])).join('\n');
    expect(logged).toContain('23502');
    expect(logged).not.toContain('Alexandra');
  });

  test('a tech marked out today (checked at the send boundary) gets nothing and the slot goes back', async () => {
    const rows = [visitRow({ id: 'v1', techId: 'tech-a' })];
    const notifChains = [];
    let absenceChain;
    db.mockImplementation((table) => {
      if (table === 'scheduled_services as s') return chain({ select: jest.fn().mockResolvedValue(rows) });
      if (table === 'technician_absences') {
        absenceChain = chain({ select: jest.fn().mockResolvedValue([{ technician_id: 'tech-a', absence_date: '2026-09-28' }]) });
        return absenceChain;
      }
      if (table === 'tech_notifications') { const c = chain({ del: jest.fn().mockResolvedValue(1) }); notifChains.push(c); return c; }
      return chain();
    });
    const r = await runTechOpenVisitNudge({ now: new Date('2026-09-28T23:00:00Z') });
    expect(r).toMatchObject({ sent: 0, skipped: 1 });
    expect(TwilioService.sendSMS).not.toHaveBeenCalled();
    expect(PushService.sendToAdminUser).not.toHaveBeenCalled();
    expect(notifChains.some((c) => c.del.mock.calls.length > 0)).toBe(true);
    expect(absenceChain.whereIn).toHaveBeenCalledWith('technician_id', ['tech-a']);
  });

  test('GATE_TECH_WORK_DAYS on: a visit a Monday-to-Thursday tech holds on a Friday still gets its nudge (the nudge opts out of off days)', async () => {
    process.env.GATE_TECH_WORK_DAYS = 'true';
    try {
      const rows = [visitRow({ id: 'v1', techId: 'tech-a' })];
      db.mockImplementation((table) => {
        if (table === 'scheduled_services as s') return chain({ select: jest.fn().mockResolvedValue(rows) });
        // Were the nudge to ask for off days, this is the row it would read.
        if (table === 'technicians') return chain({ select: jest.fn().mockResolvedValue([{ id: 'tech-a', work_days: [1, 2, 3, 4] }]) });
        return chain();
      });
      // 2026-10-30 23:00 UTC = 7 PM ET on a Friday.
      const r = await runTechOpenVisitNudge({ now: new Date('2026-10-30T23:00:00Z') });
      expect(r).toMatchObject({ sent: 1, skipped: 0 });
      expect(TwilioService.sendSMS).toHaveBeenCalledTimes(1);
      expect(db.mock.calls.map((c) => c[0])).not.toContain('technicians');
    } finally {
      delete process.env.GATE_TECH_WORK_DAYS;
    }
  });
});

describe('send boundary and GSM-7 (Codex r1 comment)', () => {
  beforeEach(() => { process.env[GATE] = 'true'; });

  test('the text is GSM-7 only — no middle dot or em dash forcing UCS-2', async () => {
    const rows = [visitRow({ id: 'v1', techId: 'tech-a', windowStart: null })];
    db.mockImplementation((table) => {
      if (table === 'scheduled_services as s') return chain({ select: jest.fn().mockResolvedValue(rows) });
      return chain();
    });
    await runTechOpenVisitNudge({ now: new Date('2026-09-28T23:00:00Z') });
    const body = TwilioService.sendSMS.mock.calls[0][1];
    expect(body).not.toMatch(/[·—–]/);
    expect(body).toContain('No time - Ana R. - Pest Control');
  });

  test.each([
    ['OWNER_SMS_DISABLED', { success: true, sid: 'owner-sms-disabled', suppressed: true }],
    ['the SMS gate off', { success: true, sid: 'gate-blocked', gateBlocked: true }],
    ['a disabled template', { success: true, sid: 'template-disabled', templateDisabled: true }],
  ])('a success:true sentinel from %s is not counted as sent, and not tried again that day', async (_label, sentinel) => {
    TwilioService.sendSMS.mockResolvedValue(sentinel);
    const rows = [visitRow({ id: 'v1', techId: 'tech-a' })];
    const notifChains = [];
    db.mockImplementation((table) => {
      if (table === 'scheduled_services as s') return chain({ select: jest.fn().mockResolvedValue(rows) });
      if (table === 'tech_notifications') { const c = chain({ del: jest.fn().mockResolvedValue(1) }); notifChains.push(c); return c; }
      return chain();
    });
    const r = await runTechOpenVisitNudge({ now: new Date('2026-09-28T23:00:00Z') });
    expect(r).toMatchObject({ sent: 0, skipped: 1 });
    expect(notifChains.every((c) => c.del.mock.calls.length === 0)).toBe(true);
  });

  test('re-read at send time: a stop closed after the sweep is dropped from the text', async () => {
    const sweep = [
      visitRow({ id: 'v1', techId: 'tech-a', custFirst: 'Ana', custLast: 'Ruiz', windowStart: '09:00:00' }),
      visitRow({ id: 'v2', techId: 'tech-a', custFirst: 'Bo', custLast: 'Lee', windowStart: '11:00:00' }),
    ];
    const atSend = [sweep[1]]; // v1 completed between the sweep and the send
    let reads = 0;
    const visitChains = [];
    db.mockImplementation((table) => {
      if (table === 'scheduled_services as s') {
        reads += 1;
        const c = chain({ select: jest.fn().mockResolvedValue(reads === 1 ? sweep : atSend) });
        visitChains.push(c);
        return c;
      }
      return chain();
    });
    await runTechOpenVisitNudge({ now: new Date('2026-09-28T23:00:00Z') });
    const body = TwilioService.sendSMS.mock.calls[0][1];
    expect(body).toContain('Waves: 1 visit from today are still open');
    expect(body).toContain('Bo L.');
    expect(body).not.toContain('Ana R.');
    // The send-time read (reads: sweep today, sweep carry-over, send-time today) is scoped to this technician.
    expect(visitChains[2].where).toHaveBeenCalledWith('s.technician_id', 'tech-a');
  });

  test('re-read at send time: nothing left open → no text, slot given back', async () => {
    const sweep = [visitRow({ id: 'v1', techId: 'tech-a' })];
    let reads = 0;
    const notifChains = [];
    db.mockImplementation((table) => {
      if (table === 'scheduled_services as s') {
        reads += 1;
        return chain({ select: jest.fn().mockResolvedValue(reads === 1 ? sweep : []) });
      }
      if (table === 'tech_notifications') { const c = chain({ del: jest.fn().mockResolvedValue(1) }); notifChains.push(c); return c; }
      return chain();
    });
    const r = await runTechOpenVisitNudge({ now: new Date('2026-09-28T23:00:00Z') });
    expect(r).toMatchObject({ sent: 0, skipped: 1 });
    expect(TwilioService.sendSMS).not.toHaveBeenCalled();
    expect(notifChains.some((c) => c.del.mock.calls.length > 0)).toBe(true);
  });
});

test('a push-routed delivery (the routing layer delivered in-app) counts as sent and keeps the slot', async () => {
  process.env[GATE] = 'true';
  TwilioService.sendSMS.mockResolvedValue({ success: true, sid: 'push-1', pushRouted: true });
  const rows = [visitRow({ id: 'v1', techId: 'tech-a' })];
  const notifChains = [];
  db.mockImplementation((table) => {
    if (table === 'scheduled_services as s') return chain({ select: jest.fn().mockResolvedValue(rows) });
    if (table === 'tech_notifications') { const c = chain({ del: jest.fn().mockResolvedValue(1) }); notifChains.push(c); return c; }
    return chain();
  });
  const r = await runTechOpenVisitNudge({ now: new Date('2026-09-28T23:00:00Z') });
  expect(r).toMatchObject({ sent: 1, skipped: 0 });
  expect(notifChains.every((c) => c.del.mock.calls.length === 0)).toBe(true);
});

test('an uncommitted slot hold (no customer + reservation stamp) is filtered out in SQL', async () => {
  process.env[GATE] = 'true';
  const visitReads = [];
  db.mockImplementation((table) => {
    if (table === 'scheduled_services as s') { const c = chain(); visitReads.push(c); return c; }
    return chain();
  });
  await runTechOpenVisitNudge({ now: new Date('2026-09-28T23:00:00Z') });
  const fns = visitReads[0].where.mock.calls.map((c) => c[0]).filter((a) => typeof a === 'function');
  const probes = fns.map((fn) => {
    const q = { whereNull: jest.fn(() => q), orWhere: jest.fn(() => q), whereNotNull: jest.fn(() => q), orWhereNull: jest.fn(() => q) };
    fn(q);
    return q;
  });
  const hold = probes.find((q) => q.whereNotNull.mock.calls.length);
  expect(hold.whereNotNull).toHaveBeenCalledWith('s.customer_id');
  expect(hold.orWhereNull).toHaveBeenCalledWith('s.reservation_expires_at');
});

test('a failed send-time re-read for one tech releases its claim and the run carries on for the next', async () => {
  process.env[GATE] = 'true';
  const sweep = [
    visitRow({ id: 'v1', techId: 'tech-a', custFirst: 'Ana', custLast: 'Ruiz' }),
    visitRow({ id: 'v2', techId: 'tech-b', custFirst: 'Bo', custLast: 'Lee', techPhone: '941-555-0102' }),
  ];
  let reads = 0;
  const notifChains = [];
  db.mockImplementation((table) => {
    if (table === 'scheduled_services as s') {
      reads += 1;
      // Reads: 1 sweep today, 2 sweep carry-over, 3 the first send-time re-read.
      if (reads === 3) return chain({ select: jest.fn().mockRejectedValue(Object.assign(new Error('pool timeout'), { code: 'ETIMEDOUT' })) });
      return chain({ select: jest.fn().mockResolvedValue(sweep) });
    }
    if (table === 'tech_notifications') { const c = chain({ del: jest.fn().mockResolvedValue(1) }); notifChains.push(c); return c; }
    return chain();
  });
  const r = await runTechOpenVisitNudge({ now: new Date('2026-09-28T23:00:00Z') });
  expect(r).toMatchObject({ sent: 1, skipped: 1 });
  expect(notifChains.some((c) => c.del.mock.calls.length > 0)).toBe(true);
  expect(TwilioService.sendSMS).toHaveBeenCalledTimes(1);
});

// ---------------------------------------------------------------------------
// Re-services open from earlier days
// ---------------------------------------------------------------------------
describe('re-service carry-over', () => {
  beforeEach(() => { process.env[GATE] = 'true'; });

  // 2026-10-28 23:00Z = 7 PM EDT on Wed Oct 28, 2026.
  const EVE = new Date('2026-10-28T23:00:00Z');

  function carryRow(over) {
    return { ...visitRow(over), scheduled_day: over.day };
  }

  // Routes the two scheduled_services reads apart: the carry-over query is the
  // only one that asks for scheduled_date < today. `reads` lists every chain.
  function mockVisits({ today = [], carry = [], atSend = null }) {
    const reads = [];
    const notifChains = [];
    let sends = 0;
    db.mockImplementation((table) => {
      if (table === 'scheduled_services as s') {
        const c = chain();
        c.isCarry = false;
        c.where = jest.fn((...a) => { if (a[1] === '<') c.isCarry = true; return c; });
        c.select = jest.fn(() => {
          const at = sends > 0 && atSend;
          const rows = c.isCarry ? (at ? atSend.carry : carry) : (at ? atSend.today : today);
          return Promise.resolve(rows);
        });
        reads.push(c);
        return c;
      }
      if (table === 'tech_notifications') {
        const c = chain({ del: jest.fn().mockResolvedValue(1) });
        notifChains.push(c);
        return c;
      }
      return chain();
    });
    // The first claim insert marks the move from sweep read to send-time read.
    const origImpl = db.getMockImplementation();
    db.mockImplementation((table) => {
      if (table === 'tech_notifications' && sends === 0) sends = 1;
      return origImpl(table);
    });
    return { reads, notifChains };
  }

  const carryStop = (id, day, extra = {}) => carryRow({
    id, techId: 'tech-a', day, custFirst: 'Dana', custLast: 'Quill', serviceType: 'Lawn Care Re-Service', status: 'confirmed', ...extra,
  });

  test('today + carry-overs: today header and lines unchanged, then the sub-header and dated lines; result carries the count', async () => {
    mockVisits({
      today: [visitRow({ id: 'v1', techId: 'tech-a' })],
      carry: [carryStop('c1', '2026-10-27'), carryStop('c2', '2026-10-26', { status: 'on_site', custFirst: 'Bo', custLast: 'Lee', serviceType: 'Pest Re-Service' })],
    });
    const r = await runTechOpenVisitNudge({ now: EVE });
    expect(r).toEqual({ status: 'ok', techs: 1, sent: 1, skipped: 0, waiting: 0, visits: 1, carryover: 2 });
    const lines = TwilioService.sendSMS.mock.calls[0][1].split('\n');
    expect(lines[0]).toMatch(/^Waves: 1 visit from today are still open\. Tap to close out: https:\/\/[^/ ]+\/admin\/dispatch\?tab=schedule&notices=1$/);
    expect(lines.slice(1)).toEqual([
      '9:00 AM - Ana R. - Pest Control',
      'Re-services still open from earlier days:',
      'Tue Oct 27 - Dana Q. - Lawn Care Re-Service (not started)',
      'Mon Oct 26 - Bo L. - Pest Re-Service',
    ]);
  });

  test('carry-overs only: still sends; plural header, no sub-header', async () => {
    mockVisits({ carry: [carryStop('c1', '2026-10-27'), carryStop('c2', '2026-10-26', { custFirst: 'Bo', custLast: 'Lee' })] });
    const r = await runTechOpenVisitNudge({ now: EVE });
    expect(r).toEqual({ status: 'ok', techs: 1, sent: 1, skipped: 0, waiting: 0, visits: 0, carryover: 2 });
    const lines = TwilioService.sendSMS.mock.calls[0][1].split('\n');
    expect(lines[0]).toMatch(/^Waves: 2 re-services from earlier days are still open\. Tap to close out: https:\/\/[^/ ]+\/admin\/dispatch\?tab=schedule&notices=1$/);
    expect(lines).toHaveLength(3);
    expect(lines[1]).toBe('Tue Oct 27 - Dana Q. - Lawn Care Re-Service (not started)');
    expect(TwilioService.sendSMS.mock.calls[0][1]).not.toContain('Re-services still open from earlier days:');
  });

  test('carry-overs only: singular header', async () => {
    mockVisits({ carry: [carryStop('c1', '2026-10-27')] });
    await runTechOpenVisitNudge({ now: EVE });
    expect(TwilioService.sendSMS.mock.calls[0][1].split('\n')[0])
      .toMatch(/^Waves: 1 re-service from earlier days is still open\. Tap to close out: /);
  });

  test('more than 5 carry-overs: five listed, then "+N more"', async () => {
    mockVisits({ today: [visitRow({ id: 'v1', techId: 'tech-a' })], carry: Array.from({ length: 8 }, (_, i) => carryStop(`c${i}`, '2026-10-27')) });
    await runTechOpenVisitNudge({ now: EVE });
    const lines = TwilioService.sendSMS.mock.calls[0][1].split('\n');
    // header, 1 today line, sub-header, 5 carry-overs, +3 more
    expect(lines).toHaveLength(9);
    expect(lines[8]).toBe('+3 more');
  });

  test('the date label comes from the date string with no timezone drift', () => {
    expect(_test.dayLabel('2026-10-27')).toBe('Tue Oct 27');
    expect(_test.dayLabel('2026-01-01')).toBe('Thu Jan 1');
    expect(_test.dayLabel('2026-12-31')).toBe('Thu Dec 31');
  });

  test('the text is GSM-7 only', async () => {
    mockVisits({ today: [visitRow({ id: 'v1', techId: 'tech-a' })], carry: [carryStop('c1', '2026-10-27')] });
    await runTechOpenVisitNudge({ now: EVE });
    expect(TwilioService.sendSMS.mock.calls[0][1]).not.toMatch(/[·—–'"\u2018-\u201f]/);
  });

  test('members of one stop collapse into one carry-over line; stops stay apart from today\'s', async () => {
    mockVisits({
      carry: [
        { ...carryStop('c1', '2026-10-27', { serviceType: 'Pest Re-Service' }), stop_id: 'grp' },
        { ...carryStop('c2', '2026-10-27', { serviceType: 'Lawn Care Re-Service', status: 'on_site' }), stop_id: 'grp' },
      ],
    });
    await runTechOpenVisitNudge({ now: EVE });
    const lines = TwilioService.sendSMS.mock.calls[0][1].split('\n');
    expect(lines[0]).toContain('Waves: 1 re-service from earlier days is still open');
    expect(lines[1]).toBe('Tue Oct 27 - Dana Q. - Pest Re-Service + Lawn Care Re-Service');
  });

  test('the carry-over query: before today, 30-day floor, callbacks or the two re-service keys, open statuses, no slot holds', async () => {
    const { reads } = mockVisits({ carry: [] });
    await runTechOpenVisitNudge({ now: EVE });
    const q = reads.find((c) => c.isCarry);
    expect(q.where).toHaveBeenCalledWith('s.scheduled_date', '<', '2026-10-28');
    expect(q.where).toHaveBeenCalledWith('s.scheduled_date', '>=', '2026-09-28');
    expect(q.whereIn).toHaveBeenCalledWith('s.status', ['pending', 'confirmed', 'en_route', 'on_site']);
    expect(q.whereNotNull).toHaveBeenCalledWith('s.technician_id');
    expect(q.leftJoin).toHaveBeenCalledWith('services', 's.service_id', 'services.id');
    expect(q.orderBy.mock.calls).toEqual([['s.scheduled_date', 'asc'], ['s.window_start', 'asc']]);
    expect(db.raw).toHaveBeenCalledWith("to_char(s.scheduled_date, 'YYYY-MM-DD') as scheduled_day");
    const probes = q.where.mock.calls.map((c) => c[0]).filter((a) => typeof a === 'function').map((fn) => {
      const p = {
        where: jest.fn(() => p), orWhereIn: jest.fn(() => p), whereNotNull: jest.fn(() => p), orWhereNull: jest.fn(() => p),
        whereNull: jest.fn(() => p), orWhereNotIn: jest.fn(() => p),
      };
      fn(p);
      return p;
    });
    const reservice = probes.find((p) => p.orWhereIn.mock.calls.some(([col]) => col === 'services.service_key'));
    expect(reservice.where).toHaveBeenCalledWith('s.is_callback', true);
    expect(reservice.orWhereIn).toHaveBeenCalledWith('services.service_key', ['pest_re_service', 'lawn_re_service']);
    const trackerGuard = probes.find((p) => p.whereNull.mock.calls.length);
    expect(trackerGuard.whereNull).toHaveBeenCalledWith('s.track_state');
    expect(trackerGuard.orWhereNotIn).toHaveBeenCalledWith('s.track_state', ['complete', 'cancelled']);
    const hold = probes.find((p) => p.orWhereNull.mock.calls.length);
    expect(hold.orWhereNull).toHaveBeenCalledWith('s.reservation_expires_at');
  });

  test('the 30-day floor does not drift across a DST change', () => {
    // Floor from the ET date string: 2026-11-02 minus 30 days crosses Nov 1 (fall back).
    mockVisits({});
    return _test.findCarryoverVisits(new Date('2026-11-02T23:00:00Z')).then(() => {
      const q = db.mock.results.map((r) => r.value).find((c) => c.where.mock.calls.some((a) => a[1] === '>='));
      expect(q.where).toHaveBeenCalledWith('s.scheduled_date', '>=', '2026-10-03');
    });
  });

  test('a tech marked out today gets nothing, carry-overs included, and the slot goes back', async () => {
    const { notifChains } = mockVisits({ carry: [carryStop('c1', '2026-10-27')] });
    const origImpl = db.getMockImplementation();
    db.mockImplementation((table) => (table === 'technician_absences'
      ? chain({ select: jest.fn().mockResolvedValue([{ technician_id: 'tech-a', absence_date: '2026-10-28' }]) })
      : origImpl(table)));
    const r = await runTechOpenVisitNudge({ now: EVE });
    expect(r).toMatchObject({ sent: 0, skipped: 1 });
    expect(TwilioService.sendSMS).not.toHaveBeenCalled();
    expect(notifChains.some((c) => c.del.mock.calls.length > 0)).toBe(true);
  });

  test('an unassignable tech with only carry-overs is skipped without a claim', async () => {
    const { notifChains } = mockVisits({ carry: [carryStop('c1', '2026-10-27', { employmentStatus: 'inactive' })] });
    const r = await runTechOpenVisitNudge({ now: EVE });
    expect(r).toMatchObject({ sent: 0, skipped: 1 });
    expect(notifChains.every((c) => c.insert.mock.calls.length === 0)).toBe(true);
    expect(TwilioService.sendSMS).not.toHaveBeenCalled();
  });

  test('the claim row is one per tech per ET day and its payload gains carryover_ids and carryover_count', async () => {
    const { notifChains } = mockVisits({
      today: [visitRow({ id: 'v1', techId: 'tech-a' })],
      carry: [carryStop('c1', '2026-10-27'), { ...carryStop('c2', '2026-10-26'), stop_id: 'c1' }],
    });
    await runTechOpenVisitNudge({ now: EVE });
    const claim = notifChains.find((c) => c.insert.mock.calls.length).insert.mock.calls[0][0];
    expect(claim.dedupe_key).toBe('tech_open_visit_nudge:tech-a:2026-10-28');
    expect(JSON.parse(claim.payload)).toEqual({ visit_ids: ['v1'], count: 1, carryover_ids: ['c1', 'c2'], carryover_count: 1 });
  });

  test('card path (non-owner tech): carry-over lines and payload; headline unchanged when today has visits', async () => {
    TwilioService.isKnownOwnerPhone.mockReturnValue(false);
    const { notifChains } = mockVisits({
      today: [visitRow({ id: 'v1', techId: 'tech-a' })],
      carry: [carryStop('c1', '2026-10-27')],
    });
    const r = await runTechOpenVisitNudge({ now: EVE });
    expect(r).toMatchObject({ sent: 1, skipped: 0, carryover: 1 });
    expect(TwilioService.sendSMS).not.toHaveBeenCalled();
    const card = notifChains.find((c) => c.update.mock.calls.length).update.mock.calls[0][0];
    expect(card.message.split('\n')).toEqual([
      '1 visit from today still open.',
      '9:00 AM - Ana R. - Pest Control',
      'Re-services still open from earlier days:',
      'Tue Oct 27 - Dana Q. - Lawn Care Re-Service (not started)',
    ]);
    expect(JSON.parse(card.payload)).toEqual({
      headline: '1 visit from today still open', visit_ids: ['v1'], count: 1, carryover_ids: ['c1'], carryover_count: 1,
    });
    expect(PushService.sendToAdminUser).toHaveBeenCalledWith('tech-a', expect.objectContaining({ title: '1 visit from today still open' }));
  });

  test('card path, carry-overs only: headline names the re-services', async () => {
    TwilioService.isKnownOwnerPhone.mockReturnValue(false);
    const { notifChains } = mockVisits({ carry: [carryStop('c1', '2026-10-27'), carryStop('c2', '2026-10-26')] });
    await runTechOpenVisitNudge({ now: EVE });
    const card = notifChains.find((c) => c.update.mock.calls.length).update.mock.calls[0][0];
    expect(card.message.split('\n')[0]).toBe('2 re-services from earlier days still open.');
    expect(card.message).not.toContain('Re-services still open from earlier days:');
    expect(JSON.parse(card.payload)).toMatchObject({ headline: '2 re-services from earlier days still open', count: 0, carryover_count: 2 });
    expect(PushService.sendToAdminUser).toHaveBeenCalledWith('tech-a', expect.objectContaining({ title: '2 re-services from earlier days still open' }));
  });

  test('send-time re-read drops a carry-over closed after the sweep read', async () => {
    const closed = carryStop('c1', '2026-10-26', { custFirst: 'Cy', custLast: 'Dole' });
    const open = carryStop('c2', '2026-10-27');
    const { reads } = mockVisits({
      today: [visitRow({ id: 'v1', techId: 'tech-a' })],
      carry: [closed, open],
      atSend: { today: [visitRow({ id: 'v1', techId: 'tech-a' })], carry: [open] },
    });
    await runTechOpenVisitNudge({ now: EVE });
    const body = TwilioService.sendSMS.mock.calls[0][1];
    expect(body).toContain('Dana Q.');
    expect(body).not.toContain('Cy D.');
    // sweep: today + carry; send: today + carry, each scoped to the technician
    expect(reads).toHaveLength(4);
    expect(reads[3].isCarry).toBe(true);
    expect(reads[3].where).toHaveBeenCalledWith('s.technician_id', 'tech-a');
  });

  test('send-time re-read: every stop (today and carry-over) closed → no text, slot given back', async () => {
    const { notifChains } = mockVisits({
      today: [visitRow({ id: 'v1', techId: 'tech-a' })],
      carry: [carryStop('c1', '2026-10-27')],
      atSend: { today: [], carry: [] },
    });
    const r = await runTechOpenVisitNudge({ now: EVE });
    expect(r).toMatchObject({ sent: 0, skipped: 1 });
    expect(TwilioService.sendSMS).not.toHaveBeenCalled();
    expect(notifChains.some((c) => c.del.mock.calls.length > 0)).toBe(true);
  });

  test('send-time re-read: only the carry-over is left → the text switches to the carry-over-only header', async () => {
    mockVisits({
      today: [visitRow({ id: 'v1', techId: 'tech-a' })],
      carry: [carryStop('c1', '2026-10-27')],
      atSend: { today: [], carry: [carryStop('c1', '2026-10-27')] },
    });
    await runTechOpenVisitNudge({ now: EVE });
    expect(TwilioService.sendSMS.mock.calls[0][1].split('\n')[0]).toMatch(/^Waves: 1 re-service from earlier days is still open/);
  });
});

// Owner 2026-11-04 "banner": the owner's nudge goes as a Waves Admin banner instead of the text.
describe('owner banner', () => {
  const NOW = new Date('2026-09-28T23:00:00Z');
  let notifChains;

  function seed({ owner = true, extraRows = [] } = {}) {
    TwilioService.isKnownOwnerPhone.mockReturnValue(owner);
    notifChains = [];
    const rows = [visitRow({ id: 'v1', techId: 'tech-a' }), ...extraRows];
    db.mockImplementation((table) => {
      if (table === 'scheduled_services as s') return chain({ select: jest.fn().mockResolvedValue(rows) });
      if (table === 'tech_notifications') { const c = chain({ del: jest.fn().mockResolvedValue(1) }); notifChains.push(c); return c; }
      return chain();
    });
  }
  const released = () => notifChains.some((c) => c.del.mock.calls.length > 0);

  beforeEach(() => {
    process.env[GATE] = 'true';
    triggerNotification.mockResolvedValue({ bellWritten: false, push: { sent: 1 } });
  });

  test('a phone takes it: the owner gets the banner and no text, and the slot stays claimed', async () => {
    seed();
    const r = await runTechOpenVisitNudge({ now: NOW });
    expect(r).toMatchObject({ sent: 1, skipped: 0 });
    expect(TwilioService.sendSMS).not.toHaveBeenCalled();
    expect(PushService.sendToAdminUser).not.toHaveBeenCalled();
    expect(triggerNotification).toHaveBeenCalledTimes(1);
    const [key, payload, opts] = triggerNotification.mock.calls[0];
    expect(key).toBe('open_visits_nudge');
    // The words of the text, minus the link.
    expect(payload.headline).toBe('1 visit from today are still open');
    expect(payload.lines).toEqual(['9:00 AM - Ana R. - Pest Control']);
    expect(payload.day).toBe('2026-09-28');
    // Push only, to the owner's own admin user alone.
    expect(opts).toEqual({ pushOnly: true, adminOnly: true, onlyUserIds: ['tech-a'] });
    expect(released()).toBe(false);
  });

  test('the card the tap opens is written first; when it cannot be written the banner still goes out', async () => {
    seed();
    await runTechOpenVisitNudge({ now: NOW });
    const card = notifChains.flatMap((c) => c.update.mock.calls.map(([row], i) => ({ row, at: c.update.mock.invocationCallOrder[i] })))[0];
    expect(card.row).toMatchObject({ read: false, dismissed_at: null });
    expect(JSON.parse(card.row.payload)).toMatchObject({ visit_ids: ['v1'] });
    expect(card.at).toBeLessThan(triggerNotification.mock.invocationCallOrder[0]);
    triggerNotification.mockClear();
    db.mockImplementation((table) => {
      if (table === 'scheduled_services as s') return chain({ select: jest.fn().mockResolvedValue([visitRow({ id: 'v1', techId: 'tech-a' })]) });
      return chain(table === 'tech_notifications' ? { update: jest.fn().mockRejectedValue(new Error('down')) } : {});
    });
    expect(await runTechOpenVisitNudge({ now: NOW })).toMatchObject({ sent: 1 });
    expect(triggerNotification).toHaveBeenCalledTimes(1);
  });

  test('no device accepts it (sent 0): the same text goes out, once, and the slot stays claimed', async () => {
    triggerNotification.mockResolvedValue({ bellWritten: false, push: { sent: 0 } });
    seed();
    const r = await runTechOpenVisitNudge({ now: NOW });
    expect(r).toMatchObject({ sent: 1, skipped: 0 });
    expect(triggerNotification).toHaveBeenCalledTimes(1);
    expect(TwilioService.sendSMS).toHaveBeenCalledTimes(1);
    expect(TwilioService.sendSMS).toHaveBeenCalledWith(
      '+19415550101',
      expect.stringContaining('Waves: 1 visit from today are still open. Tap to close out:'),
      expect.objectContaining({ messageType: 'internal_alert', allowOwnerSms: true }),
    );
    expect(released()).toBe(false);
  });

  test.each([
    ['no push result (preferences off, nobody to send to)', { bellWritten: false, push: null }],
    ['a policy silence', { bellWritten: false, push: { sent: 0, skipped: 'bell_policy' }, policySilenced: true }],
    ['a dispatch error', { bellWritten: false, push: null, error: 'boom' }],
    ['no result at all (unknown type)', undefined],
  ])('%s: falls back to the text', async (_name, result) => {
    triggerNotification.mockResolvedValue(result);
    seed();
    await runTechOpenVisitNudge({ now: NOW });
    expect(TwilioService.sendSMS).toHaveBeenCalledTimes(1);
  });

  test('the banner throws: the text still goes out and the error text is never logged', async () => {
    triggerNotification.mockRejectedValue(Object.assign(new Error('Ana Ruiz 941-555-0101'), { code: 'EBANNER' }));
    seed();
    const r = await runTechOpenVisitNudge({ now: NOW });
    expect(r).toMatchObject({ sent: 1, skipped: 0 });
    expect(TwilioService.sendSMS).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('Ana Ruiz');
  });

  test('technician alerts off and no phone takes the banner: an admin notification to find it on, and no text', async () => {
    delete process.env.GATE_TECH_ALERTS;
    const tell = jest.spyOn(require('../services/tech-alerts'), 'tellOffice').mockResolvedValue(true);
    triggerNotification.mockResolvedValue({ push: { sent: 0 } });
    seed();
    const r = await runTechOpenVisitNudge({ now: NOW });
    const calls = tell.mock.calls.map(([told]) => told.banner);
    tell.mockRestore();
    process.env.GATE_TECH_ALERTS = 'true';
    expect(r).toMatchObject({ sent: 1 });
    expect(calls).toEqual([false]);
    expect(TwilioService.sendSMS).not.toHaveBeenCalled();
  });

  test('no banner and the text is refused: skipped, and not tried again that day', async () => {
    triggerNotification.mockResolvedValue({ push: { sent: 0 } });
    TwilioService.sendSMS.mockResolvedValue({ success: false, error: 'blocked' });
    seed();
    const r = await runTechOpenVisitNudge({ now: NOW });
    expect(r).toMatchObject({ sent: 0, skipped: 1 });
    expect(released()).toBe(false);
  });

  test('a second run the same day (claim taken): no banner and no text', async () => {
    const rows = [visitRow({ id: 'v1', techId: 'tech-a' })];
    TwilioService.isKnownOwnerPhone.mockReturnValue(true);
    db.mockImplementation((table) => {
      if (table === 'scheduled_services as s') return chain({ select: jest.fn().mockResolvedValue(rows) });
      if (table === 'tech_notifications') return chain({ returning: jest.fn().mockResolvedValue([]) });
      return chain();
    });
    const r = await runTechOpenVisitNudge({ now: NOW });
    expect(r).toMatchObject({ sent: 0, skipped: 1 });
    expect(triggerNotification).not.toHaveBeenCalled();
    expect(TwilioService.sendSMS).not.toHaveBeenCalled();
  });

  test('another technician (not the owner): still a tech-home card + push, never the banner', async () => {
    PushService.sendToAdminUser.mockResolvedValue({ sent: 1 });
    seed({ owner: false });
    const r = await runTechOpenVisitNudge({ now: NOW });
    expect(r).toMatchObject({ sent: 1, skipped: 0 });
    expect(triggerNotification).not.toHaveBeenCalled();
    expect(TwilioService.sendSMS).not.toHaveBeenCalled();
    expect(PushService.sendToAdminUser).toHaveBeenCalledWith('tech-a', expect.objectContaining({ url: '/admin/dispatch?tab=schedule&notices=1' }));
  });

  test('headlineText: the sentence the text and the banner share, for today and for carry-over only', () => {
    const carry = [{ id: 'c1', ids: ['c1'], status: 'pending', day: '2026-09-26', serviceTypes: ['Lawn Re-service'], customerFirst: 'Bo', customerLast: 'Lee' }];
    expect(_test.headlineText([], carry)).toBe('1 re-service from earlier days is still open');
    expect(_test.headlineText([], [...carry, ...carry])).toBe('2 re-services from earlier days are still open');
    expect(_test.headlineText([{ ids: ['v'] }, { ids: ['w'] }], carry)).toBe('2 visits from today are still open');
  });

  test('paid-text gate off (or only loosely on): the banner still goes out, but never a text', async () => {
    for (const value of [undefined, '1']) {
      if (value) process.env[GATE] = value; else delete process.env[GATE];
      triggerNotification.mockResolvedValueOnce({ push: { sent: 1 } });
      seed();
      expect(await runTechOpenVisitNudge({ now: NOW })).toMatchObject({ sent: 1 });
      triggerNotification.mockResolvedValueOnce({ push: { sent: 0 } });
      seed();
      expect(await runTechOpenVisitNudge({ now: NOW })).toMatchObject({ sent: 0, skipped: 1 });
    }
    expect(TwilioService.sendSMS).not.toHaveBeenCalled();
  });

  test('not a good moment yet: nothing is sent or claimed, so the next run asks again', async () => {
    eveningTiming.mockResolvedValue('wait');
    seed();
    expect(await runTechOpenVisitNudge({ now: NOW })).toMatchObject({ sent: 0, waiting: 1 });
    expect(notifChains.every((c) => c.insert.mock.calls.length === 0)).toBe(true);
    expect(triggerNotification).not.toHaveBeenCalled();
    expect(TwilioService.sendSMS).not.toHaveBeenCalled();
  });

  test.each([[true], [false]])('still not free at 9:30 PM (owner: %s): the card, with nothing on the phone', async (owner) => {
    eveningTiming.mockResolvedValue('quiet');
    seed({ owner });
    expect(await runTechOpenVisitNudge({ now: NOW })).toMatchObject({ sent: 1 });
    expect(notifChains.some((c) => c.update.mock.calls.some(([row]) => row.dismissed_at === null))).toBe(true);
    expect(triggerNotification).not.toHaveBeenCalled();
    expect(PushService.sendToAdminUser).not.toHaveBeenCalled();
    expect(TwilioService.sendSMS).not.toHaveBeenCalled();
  });

  test('already reminded today: the truck is not even looked up', async () => {
    seed();
    const base = db.getMockImplementation();
    db.mockImplementation((table) => (table === 'tech_notifications'
      ? chain({ select: jest.fn().mockResolvedValue([{ dedupe_key: 'tech_open_visit_nudge:tech-a:2026-09-28' }]) }) : base(table)));
    expect(await runTechOpenVisitNudge({ now: NOW })).toMatchObject({ sent: 0, skipped: 1 });
    expect(eveningTiming).not.toHaveBeenCalled();
  });
});
