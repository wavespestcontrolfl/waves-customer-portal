'use strict';

jest.mock('../services/notification-service', () => {
  const actual = jest.requireActual('../services/notification-service');
  return {
    ...actual,
    notifyAdmin: jest.fn(),
  };
});

jest.mock('../services/admin-alert-compose', () => {
  const actual = jest.requireActual('../services/admin-alert-compose');
  return {
    ...actual,
    raiseAdminAlert: jest.fn(),
  };
});

const { raiseAdminAlert } = require('../services/admin-alert-compose');
const {
  runLeadSpeedSlaAlarm,
  runUnsentDraftQuotesAlarm,
  settleUnsentDraftQuotesAlarm,
  selectOverdueDigitalLeads,
  selectUnsentRecentDrafts,
  selectUnquotedQualifiedCalls,
  composeLeadSpeedAlert,
  composeUnsentDraftsAlert,
  isWithinOfficeHoursET,
  LEAD_SLA_ROLLING_KEY,
  UNSENT_DRAFTS_KEY_PREFIX,
} = require('../services/lead-quote-sla-alarms');

const OPEN_CAL = { start: '08:00', end: '20:00', closed: new Set() };

function makeTableChain(resultFn, state = {}) {
  const chain = {
    where: jest.fn().mockImplementation(function w(a, b, c) {
      if (typeof a === 'function') a.call(chain, chain);
      else if (typeof a === 'object' && a !== null) Object.assign(state, a);
      else if (c !== undefined) state[a] = c;
      else if (b !== undefined) state[a] = b;
      return chain;
    }),
    whereNull: jest.fn().mockReturnThis(),
    whereNotNull: jest.fn().mockReturnThis(),
    whereIn: jest.fn().mockImplementation((col, vals) => { state[`in:${col}`] = vals; return chain; }),
    whereNotIn: jest.fn().mockReturnThis(),
    whereRaw: jest.fn().mockImplementation((sql, binds) => {
      state.raws = [...(state.raws || []), { sql, binds }];
      return chain;
    }),
    orWhere: jest.fn().mockReturnThis(),
    orWhereIn: jest.fn().mockReturnThis(),
    orWhereNotIn: jest.fn().mockReturnThis(),
    orWhereRaw: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    orderByRaw: jest.fn().mockReturnThis(),
    groupBy: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    select: jest.fn().mockImplementation(() => {
      const p = Promise.resolve(resultFn('select', state));
      p.max = jest.fn().mockImplementation(() => Promise.resolve(resultFn('max', state)));
      return p;
    }),
    max: jest.fn().mockImplementation(() => Promise.resolve(resultFn('max', state))),
    first: jest.fn().mockImplementation(() => Promise.resolve(resultFn('first', state))),
    update: jest.fn().mockImplementation((patch) => Promise.resolve(resultFn('update', state, patch))),
  };
  return chain;
}

function makeFakeConn(handlers) {
  const conn = jest.fn((table) => {
    const fn = handlers[table] || (() => []);
    return makeTableChain(fn, { table });
  });
  conn.raw = jest.fn((sql, binds) => ({ sql, binds }));
  conn.fn = { now: jest.fn(() => 'NOW()') };
  return conn;
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('lead-quote-sla-alarms pure selectors & copy rules', () => {
  test('selectOverdueDigitalLeads enforces 15-min staffed office hours (8 AM–8 PM ET) and filters non-new/non-digital/test rows', () => {
    // 2026-12-01 is EST (UTC-5): 08:20 ET = 13:20 UTC
    const now = new Date('2026-12-01T13:20:00Z');
    const rows = [
      // Overnight 11:00 PM ET (04:00 UTC) -> due 08:15 ET (13:15 UTC) -> OVERDUE at 08:20 ET
      { id: 'l-overnight', status: 'new', first_contact_channel: 'website_quote', first_contact_at: '2026-12-01T04:00:00Z', created_at: '2026-12-01T04:00:00Z' },
      // Submitted 08:10 ET (13:10 UTC) -> due 08:25 ET -> NOT overdue yet
      { id: 'l-fresh', status: 'new', first_contact_channel: 'form', first_contact_at: '2026-12-01T13:10:00Z', created_at: '2026-12-01T13:10:00Z' },
      // Submitted 08:02 ET (13:02 UTC) -> due 08:17 ET -> OVERDUE
      { id: 'l-email', status: 'new', first_contact_channel: 'email', first_contact_at: '2026-12-01T13:02:00Z', created_at: '2026-12-01T13:02:00Z' },
      // Already contacted status -> excluded
      { id: 'l-contacted', status: 'contacted', first_contact_channel: 'website_quote', first_contact_at: '2026-12-01T04:00:00Z', created_at: '2026-12-01T04:00:00Z' },
      // Already has response_time_minutes -> excluded
      { id: 'l-responded', status: 'new', response_time_minutes: 4, first_contact_channel: 'website_quote', first_contact_at: '2026-12-01T04:00:00Z', created_at: '2026-12-01T04:00:00Z' },
      // Phone channel -> excluded
      { id: 'l-phone', status: 'new', first_contact_channel: 'phone', first_contact_at: '2026-12-01T04:00:00Z', created_at: '2026-12-01T04:00:00Z' },
      // Aged > 24h past SLA due -> excluded from rolling 24h window
      { id: 'l-stale', status: 'new', first_contact_channel: 'form', first_contact_at: '2026-11-29T15:00:00Z', created_at: '2026-11-29T15:00:00Z' },
    ];

    const picked = selectOverdueDigitalLeads(rows, { now, calendar: OPEN_CAL });
    expect(picked.map((r) => r.id)).toEqual(['l-overnight', 'l-email']);
  });

  test('isWithinOfficeHoursET respects 8 AM–8 PM ET (including 20:00 closing tick) and holiday blackouts', () => {
    // 07:59 ET = 12:59 UTC
    expect(isWithinOfficeHoursET(new Date('2026-12-01T12:59:00Z'), OPEN_CAL)).toBe(false);
    // 08:00 ET = 13:00 UTC
    expect(isWithinOfficeHoursET(new Date('2026-12-01T13:00:00Z'), OPEN_CAL)).toBe(true);
    // 19:59 ET = 00:59 UTC next day
    expect(isWithinOfficeHoursET(new Date('2026-12-02T00:59:00Z'), OPEN_CAL)).toBe(true);
    // 20:00 ET closing tick = 01:00 UTC next day (catches 19:55:01–20:00:00 ET deadlines)
    expect(isWithinOfficeHoursET(new Date('2026-12-02T01:00:00Z'), OPEN_CAL)).toBe(true);
    // 20:05 ET = 01:05 UTC next day (after hours)
    expect(isWithinOfficeHoursET(new Date('2026-12-02T01:05:00Z'), OPEN_CAL)).toBe(false);
    // Holiday blackout
    expect(isWithinOfficeHoursET(new Date('2026-12-25T15:00:00Z'), { start: '08:00', end: '20:00', closed: new Set(['2026-12-25']) })).toBe(false);
  });

  test('composeLeadSpeedAlert sanitizes dotted/punctuated names, deduplicates repeat form runs by phone, and uses check subject', () => {
    const now = new Date('2026-12-01T15:00:00Z');
    const repeatSamePerson = [
      { id: 'lead-1', first_name: 'Sam T.', last_name: 'O_Connor! [VIP]', phone: '941-555-0199', first_contact_channel: 'website_quote', first_contact_at: '2026-12-01T14:30:00Z' },
      { id: 'lead-2', first_name: 'Sam', last_name: 'OConnor', phone: '+1 (941) 555-0199', first_contact_channel: 'website_quote', first_contact_at: '2026-12-01T14:35:00Z' },
    ];
    const single = composeLeadSpeedAlert(repeatSamePerson, now);
    expect(single.spec.subject).toEqual({ type: 'check', id: LEAD_SLA_ROLLING_KEY });
    expect(single.spec.doneWhen).toBe('count_zero');
    expect(single.link).toBe('/admin/leads?lead=lead-1');
    expect(single.stored.title).toContain('Sam T O Connor VIP');
    expect(single.stored.title).not.toContain('2 new web leads');

    const multi = composeLeadSpeedAlert([
      { id: 'lead-a', first_name: 'Sam T.', last_name: '', phone: '9415550101', first_contact_channel: 'website_quote', first_contact_at: '2026-12-01T14:30:00Z' },
      { id: 'lead-b', first_name: 'Pat R.', last_name: '', phone: '9415550102', first_contact_channel: 'form', first_contact_at: '2026-12-01T14:40:00Z' },
    ], now);
    expect(multi.link).toBe('/admin/leads');
    expect(multi.stored.title).toBe('Leads — 2 new web leads waiting over 15 min');
    expect(multi.stored.body).toContain('Sam T');
    expect(multi.stored.body).toContain('Pat R');
  });

  test('selectUnsentRecentDrafts enforces 15m–7d window, requires same-property match for supersession, and sorts by highest dollar value', () => {
    const now = new Date('2026-12-01T22:30:00Z'); // 5:30 PM ET
    const drafts = [
      // Too fresh (5m old) -> excluded
      { id: 'd-fresh', status: 'draft', customer_id: 'c-1', customer_name: 'Fresh Lead', annual_total: 1200, created_at: '2026-12-01T22:25:00Z' },
      // Valid smaller draft (different property than later sent quote for same customer -> MUST remain unsent!)
      { id: 'd-small', status: 'draft', customer_id: 'c-2', property_id: 'prop-a', address: '100 Maple Rd, Bradenton, FL 34202', customer_name: 'Pat R.', onetime_total: 250, created_at: '2026-12-01T18:00:00Z' },
      // Valid larger draft (monthly * 12 = 1020)
      { id: 'd-big', status: 'draft', customer_id: 'c-3', property_id: 'prop-c', customer_name: 'Sam T.', monthly_total: 85, created_at: '2026-12-01T19:00:00Z' },
      // 5-day-old website-lead draft inside 7d window -> included
      { id: 'd-weekend', status: 'draft', source: 'lead_webhook', customer_id: 'c-6', property_id: 'prop-wk', customer_name: 'Maya L.', annual_total: 420, created_at: '2026-11-26T18:00:00Z' },
      // Superseded by a later REALLY DELIVERED quote for same phone AND same address
      { id: 'd-superseded', status: 'draft', customer_id: null, customer_phone: '941-555-0144', address: '410 Oakwood Ln, Bradenton, FL 34202', customer_name: 'Already Sent', annual_total: 900, created_at: '2026-12-01T16:00:00Z' },
      // Superseded by a later ACCEPTED manual quote whose state is abbreviated ("FL") vs AI draft's spelled-out ("Florida") and property_id populated vs null
      { id: 'd-state-spelled', status: 'draft', customer_id: 'c-state', property_id: null, customer_phone: '941-555-0188', address: '1200 Cypress Ridge Rd, Parrish, Florida 34219', customer_name: 'State Spelled', annual_total: 400, created_at: '2026-12-01T16:00:00Z' },
      // Same owner + same property, but later quote was a SUPPRESSED send (sent_at only, no delivery handoff) -> MUST stay unsent!
      { id: 'd-suppressed-later', status: 'draft', customer_id: 'c-5', property_id: 'prop-sup', customer_name: 'Suppressed Send', onetime_total: 150, created_at: '2026-12-01T16:30:00Z' },
      // Older than 7d -> excluded
      { id: 'd-old', status: 'draft', customer_id: 'c-4', customer_name: 'Old Draft', annual_total: 500, created_at: '2026-11-23T20:00:00Z' },
    ];
    const laterSent = [
      // Same address (St/Lane normalization) with real delivery handoff -> supersedes d-superseded
      { id: 's-1', status: 'sent', customer_id: null, customer_phone: '+19415550144', address: '410 Oakwood Lane, Bradenton, FL 34202', sent_at: '2026-12-01T17:00:00Z', handed_off_at: '2026-12-01T17:00:00Z', created_at: '2026-12-01T16:30:00Z' },
      // Same address with abbreviated "FL" and populated property_id -> supersedes d-state-spelled ("Florida", property_id null)
      { id: 's-state', status: 'accepted', customer_id: 'c-state', property_id: 'prop-state-1', customer_phone: '+19415550188', address: '1200 Cypress Ridge Rd, Parrish, FL 34219', sent_at: '2026-12-01T17:15:00Z', handed_off_at: '2026-12-01T17:15:00Z', created_at: '2026-12-01T17:00:00Z' },
      // Same customer c-2, DIFFERENT property_id -> must NOT supersede d-small!
      { id: 's-2', status: 'sent', customer_id: 'c-2', property_id: 'prop-b', address: '999 Rental Way, Bradenton, FL 34202', sent_at: '2026-12-01T20:00:00Z', handed_off_at: '2026-12-01T20:00:00Z', created_at: '2026-12-01T19:30:00Z' },
      // Suppressed send on c-5 / prop-sup (sent_at stamped, NO handed_off_at / accept_witness_at) -> must NOT supersede d-suppressed-later!
      { id: 's-3', status: 'sent', customer_id: 'c-5', property_id: 'prop-sup', sent_at: '2026-12-01T19:00:00Z', created_at: '2026-12-01T18:55:00Z' },
    ];
    const picked = selectUnsentRecentDrafts(drafts, laterSent, { now });
    expect(picked.map((d) => d.id)).toEqual(['d-big', 'd-weekend', 'd-small', 'd-suppressed-later']);

    const oneAlert = composeUnsentDraftsAlert([picked[0]]);
    expect(oneAlert.spec.link).toBe('/admin/estimates?editEstimateId=d-big');
    expect(oneAlert.spec.subject).toEqual({ type: 'check', id: UNSENT_DRAFTS_KEY_PREFIX });
    expect(oneAlert.total).toBe(1020);

    const twoAlert = composeUnsentDraftsAlert(picked);
    expect(twoAlert.spec.link).toBe('/admin/estimates?filter=drafts');
    expect(twoAlert.total).toBe(1840);
  });
});

describe('lead-quote-sla-alarms runners & truthful auto-close', () => {
  test('runLeadSpeedSlaAlarm skips contacted leads, alerts leads with only a scheduled follow-up timestamp, and closes truthfully when emptied', async () => {
    const now = new Date('2026-12-01T15:00:00Z'); // 10:00 AM ET
    const leadRows = [
      { id: 'lead-open', first_name: 'Jordan', last_name: 'Mills', phone: '9415550111', email: 'jordan@example.com', status: 'new', first_contact_channel: 'website_quote', first_contact_at: '2026-12-01T14:30:00Z', created_at: '2026-12-01T14:30:00Z' },
      { id: 'lead-emailed', first_name: 'Morgan', last_name: 'Ray', phone: '9415550122', email: 'morgan@example.com', status: 'new', first_contact_channel: 'form', first_contact_at: '2026-12-01T14:25:00Z', created_at: '2026-12-01T14:25:00Z' },
      // Scheduling a follow-up reminder stamps last_follow_up_at without contacting the lead -> must STILL alert!
      { id: 'lead-scheduled-only', first_name: 'Casey', last_name: 'Lee', phone: '9415550133', status: 'new', first_contact_channel: 'email', first_contact_at: '2026-12-01T14:20:00Z', created_at: '2026-12-01T14:20:00Z', last_follow_up_at: '2026-12-01T14:25:00Z' },
    ];
    const updates = [];
    const conn = makeFakeConn({
      leads: () => leadRows,
      notifications: (op, state, patch) => {
        if (op === 'first') return null;
        if (op === 'update') { updates.push(patch); return 1; }
        return [];
      },
      estimates: () => [],
    });
    raiseAdminAlert.mockResolvedValueOnce({ id: 'notif-1', suppressed: false });

    const judgeLeadsFn = jest.fn().mockResolvedValue(new Map([
      ['lead-open', { skip: 'no_contact_evidence' }],
      ['lead-emailed', { evidenceType: 'staff_email', evidenceId: 'em-1', at: new Date('2026-12-01T14:30:00Z') }],
      ['lead-scheduled-only', { skip: 'no_contact_evidence' }],
    ]));

    const res = await runLeadSpeedSlaAlarm({ now, conn, calendar: OPEN_CAL, judgeLeadsFn });
    expect(res).toMatchObject({ skipped: false, overdue: 2, alerted: 2, closed: 0 });
    expect(raiseAdminAlert).toHaveBeenCalledWith(
      'alert',
      expect.objectContaining({ area: 'Leads', doneWhen: 'count_zero', link: '/admin/leads' }),
      expect.objectContaining({
        dedupeKey: `${LEAD_SLA_ROLLING_KEY}:${now.toISOString()}`,
        bell: true,
        metadata: { overdue_lead_ids: ['lead-open', 'lead-scheduled-only'] },
      }),
    );

    // 20:00 ET closing tick evaluates a Friday 19:42:30 ET lead due at 19:57:30 ET before closed weekend.
    raiseAdminAlert.mockClear();
    const closingTick = new Date('2026-12-05T01:00:00Z'); // Fri Dec 4 2026 20:00 ET
    const fridayLateLead = {
      id: 'lead-pre-close',
      first_name: 'Devon',
      last_name: 'Cole',
      phone: '9415550166',
      status: 'new',
      first_contact_channel: 'website_quote',
      first_contact_at: '2026-12-05T00:42:30Z', // 19:42:30 ET -> due 19:57:30 ET
      created_at: '2026-12-05T00:42:30Z',
    };
    const connClose = makeFakeConn({
      leads: () => [fridayLateLead],
      notifications: (op) => (op === 'first' ? null : []),
      estimates: () => [],
    });
    raiseAdminAlert.mockResolvedValueOnce({ id: 'notif-close', suppressed: false });
    const closeRes = await runLeadSpeedSlaAlarm({
      now: closingTick,
      conn: connClose,
      calendar: { start: '08:00', end: '20:00', closed: new Set(['2026-12-05', '2026-12-06']) },
      judgeLeadsFn: jest.fn().mockResolvedValue(new Map([['lead-pre-close', { skip: 'no_contact_evidence' }]])),
    });
    expect(closeRes).toMatchObject({ skipped: false, overdue: 1, alerted: 1, closed: 0 });

    // Next tick: lead-open aged past 24h without contact -> closes with honest aged-past-24h reason (NOT "were contacted").
    const agedNow = new Date('2026-12-02T16:00:00Z');
    const agedUpdates = [];
    const agedConn = makeFakeConn({
      leads: (op, state) => {
        if (state['in:id']) return [leadRows[0]]; // still status='new' unworked!
        return [];
      },
      notifications: (op, state, patch) => {
        if (op === 'first') {
          return { id: 'notif-1', done_at: null, metadata: { overdue_lead_ids: ['lead-open'] } };
        }
        if (op === 'update') { agedUpdates.push(patch); return 1; }
        return [];
      },
      estimates: () => [],
    });
    const agedJudge = jest.fn().mockResolvedValue(new Map([['lead-open', { skip: 'no_contact_evidence' }]]));
    const closedRes = await runLeadSpeedSlaAlarm({ now: agedNow, conn: agedConn, calendar: OPEN_CAL, judgeLeadsFn: agedJudge });
    expect(closedRes).toMatchObject({ skipped: false, overdue: 0, alerted: 0, closed: 1 });
    expect(agedUpdates).toHaveLength(1);
    expect(agedUpdates[0].resolution.binds[0]).toContain('aged past 24h');
  });

  test('runLeadSpeedSlaAlarm after hours never rings a new bell but closes an existing bell once worked', async () => {
    const afterHours = new Date('2026-12-02T01:10:00Z'); // 8:10 PM ET
    const updates = [];
    const conn = makeFakeConn({
      notifications: (op, state, patch) => {
        if (op === 'first') {
          return { id: 'notif-open', done_at: null, metadata: { overdue_lead_ids: ['lead-1'] } };
        }
        if (op === 'update') { updates.push(patch); return 1; }
        return [];
      },
      leads: () => [{ id: 'lead-1', status: 'contacted', first_contact_channel: 'website_quote', created_at: '2026-12-01T23:00:00Z' }],
    });

    const res = await runLeadSpeedSlaAlarm({ now: afterHours, conn, calendar: OPEN_CAL });
    expect(res).toEqual({ skipped: true, reason: 'outside_office_hours', overdue: 0, alerted: 0, closed: 1 });
    expect(raiseAdminAlert).not.toHaveBeenCalled();
    expect(updates).toHaveLength(1);
    expect(updates[0].resolution.binds[0]).toBe('All overdue digital leads were contacted');
  });

  test('runLeadSpeedSlaAlarm preserves manually dismissed lead IDs and covers leads spanning closed weekends', async () => {
    // Friday Dec 4 2026 21:00 ET (= Dec 5 02:00 UTC); Sat Dec 5 & Sun Dec 6 closed -> due Mon Dec 7 08:15 ET (= Dec 7 13:15 UTC).
    const mondayMorning = new Date('2026-12-07T13:20:00Z'); // 08:20 ET, ~59h after submission (>48h)
    const weekendCal = { start: '08:00', end: '20:00', closed: new Set(['2026-12-05', '2026-12-06']) };
    const fridayLead = {
      id: 'lead-weekend',
      first_name: 'Riley',
      last_name: 'Grant',
      phone: '9415550177',
      status: 'new',
      first_contact_channel: 'website_quote',
      first_contact_at: '2026-12-05T02:00:00Z',
      created_at: '2026-12-05T02:00:00Z',
    };
    let capturedSince = null;
    const connWeekend = makeFakeConn({
      leads: (op, state) => {
        const sinceRaw = (state.raws || []).find((r) => r.sql.includes('COALESCE(first_contact_at, created_at) >= ?'));
        if (sinceRaw) capturedSince = sinceRaw.binds[0];
        return [fridayLead];
      },
      notifications: (op) => (op === 'first' ? null : []),
      estimates: () => [],
    });
    raiseAdminAlert.mockResolvedValueOnce({ id: 'notif-wknd', suppressed: false });
    const wkndRes = await runLeadSpeedSlaAlarm({
      now: mondayMorning,
      conn: connWeekend,
      calendar: weekendCal,
      judgeLeadsFn: jest.fn().mockResolvedValue(new Map([['lead-weekend', { skip: 'no_contact_evidence' }]])),
    });
    expect(wkndRes).toMatchObject({ skipped: false, overdue: 1, alerted: 1 });
    expect(capturedSince.getTime()).toBeLessThan(new Date(fridayLead.first_contact_at).getTime());

    // Admin marks the bell Done manually while lead-weekend is still unworked -> next tick must NOT re-ring!
    raiseAdminAlert.mockClear();
    const dismissedUpdates = [];
    const connDismissed = makeFakeConn({
      leads: () => [fridayLead],
      notifications: (op, state, patch) => {
        if (op === 'first') {
          return {
            id: 'notif-wknd',
            done_at: '2026-12-07T13:21:00Z',
            metadata: { overdue_lead_ids: ['lead-weekend'] },
          };
        }
        if (op === 'update') { dismissedUpdates.push(patch); return 1; }
        return [];
      },
      estimates: () => [],
    });
    const repeatRes = await runLeadSpeedSlaAlarm({
      now: new Date('2026-12-07T13:25:00Z'),
      conn: connDismissed,
      calendar: weekendCal,
      judgeLeadsFn: jest.fn().mockResolvedValue(new Map([['lead-weekend', { skip: 'no_contact_evidence' }]])),
    });
    expect(repeatRes).toMatchObject({ skipped: false, overdue: 1, alerted: 0, closed: 0 });
    expect(raiseAdminAlert).not.toHaveBeenCalled();
    expect(dismissedUpdates).toHaveLength(0);

    // Once a genuinely NEW overdue lead joins, it rings again.
    const secondLead = { ...fridayLead, id: 'lead-second', phone: '9415550188', first_name: 'Alex' };
    raiseAdminAlert.mockResolvedValueOnce({ id: 'notif-wknd-2', suppressed: false });
    const connNewLead = makeFakeConn({
      leads: () => [fridayLead, secondLead],
      notifications: (op) => (op === 'first'
        ? { id: 'notif-wknd', done_at: '2026-12-07T13:21:00Z', metadata: { overdue_lead_ids: ['lead-weekend'] } }
        : []),
      estimates: () => [],
    });
    const newRes = await runLeadSpeedSlaAlarm({
      now: new Date('2026-12-07T13:30:00Z'),
      conn: connNewLead,
      calendar: weekendCal,
      judgeLeadsFn: jest.fn().mockResolvedValue(new Map([
        ['lead-weekend', { skip: 'no_contact_evidence' }],
        ['lead-second', { skip: 'no_contact_evidence' }],
      ])),
    });
    expect(newRes).toMatchObject({ skipped: false, overdue: 2, alerted: 1, closed: 0 });
    expect(raiseAdminAlert).toHaveBeenCalledTimes(1);
  });

  test('runUnsentDraftQuotesAlarm posts daily EOD bell and skips closed holidays', async () => {
    const now = new Date('2026-12-01T22:30:00Z'); // 5:30 PM ET
    const holidayRes = await runUnsentDraftQuotesAlarm({
      now,
      conn: makeFakeConn({}),
      calendar: { start: '08:00', end: '20:00', closed: new Set(['2026-12-01']) },
    });
    expect(holidayRes).toEqual({ skipped: true, reason: 'closed_day', count: 0, alerted: false });

    let estimateCall = 0;
    const conn = makeFakeConn({
      estimates: () => {
        estimateCall += 1;
        return estimateCall === 1
          ? [{ id: 'est-1', status: 'draft', customer_id: 'c-1', customer_name: 'Taylor Brooks', service_interest: 'Quarterly Pest', annual_total: 480, created_at: '2026-12-01T19:00:00Z' }]
          : [];
      },
    });
    raiseAdminAlert.mockResolvedValueOnce({ id: 'notif-draft-1', suppressed: false });
    const res = await runUnsentDraftQuotesAlarm({ now, conn, calendar: OPEN_CAL });
    expect(res).toEqual({ skipped: false, count: 1, total: 480, alerted: true });
    expect(raiseAdminAlert).toHaveBeenCalledWith(
      'alert',
      expect.objectContaining({ area: 'Estimates', link: '/admin/estimates?editEstimateId=est-1' }),
      expect.objectContaining({
        dedupeKey: `${UNSENT_DRAFTS_KEY_PREFIX}:2026-12-01`,
        refreshOnDedupe: true,
        ringOnRefresh: expect.any(Function),
        metadata: { unsent_draft_ids: ['est-1'], total_dollars: 480 },
      }),
    );
    expect(raiseAdminAlert.mock.calls[0][2].ringOnRefresh()).toBe(false);
    expect(raiseAdminAlert.mock.calls[0][2].standingRefresh({}, { unsent_draft_ids: ['est-prev'] })).toEqual({
      metadata: { tracked_unsent_draft_ids: ['est-prev', 'est-1'] },
    });
  });

  test('settleUnsentDraftQuotesAlarm keeps bell open if listed draft is >48h unsent or another property was sent, and closes once same-property sent', async () => {
    const now = new Date('2026-12-04T15:00:00Z'); // >48h after Dec 1 draft
    const updatesStillOpen = [];
    let callIdx = 0;
    const stillUnsentConn = makeFakeConn({
      notifications: (op, state, patch) => {
        if (op === 'select') return [{ id: 'n-eod', metadata: { unsent_draft_ids: ['est-old-unsent'] } }];
        if (op === 'update') { updatesStillOpen.push(patch); return 1; }
        return [];
      },
      estimates: () => {
        callIdx += 1;
        return callIdx === 1
          ? [{ id: 'est-old-unsent', status: 'draft', customer_id: 'c-9', property_id: 'prop-1', customer_name: 'Pat StillWaiting', sent_at: null, archived_at: null, created_at: '2026-12-01T18:00:00Z' }]
          : [
            { id: 'est-sent-other-prop', status: 'sent', customer_id: 'c-9', property_id: 'prop-2', sent_at: '2026-12-04T14:00:00Z', handed_off_at: '2026-12-04T14:00:00Z', created_at: '2026-12-02T12:00:00Z' },
            // Same property but suppressed send (no handed_off_at) -> still keeps bell open!
            { id: 'est-sent-suppressed', status: 'sent', customer_id: 'c-9', property_id: 'prop-1', sent_at: '2026-12-04T14:15:00Z', created_at: '2026-12-04T14:10:00Z' },
            // Same property and real delivery, but OLDER quote (created BEFORE the replacement draft) resent later -> must NOT close bell!
            { id: 'est-resent-older', status: 'sent', customer_id: 'c-9', property_id: 'prop-1', sent_at: '2026-12-04T14:30:00Z', handed_off_at: '2026-12-04T14:30:00Z', created_at: '2026-12-01T12:00:00Z' },
          ];
      },
    });
    const stayOpenRes = await settleUnsentDraftQuotesAlarm({ now, conn: stillUnsentConn });
    expect(stayOpenRes).toEqual({ checked: 1, closed: 0 });
    expect(updatesStillOpen).toHaveLength(0);

    // Once superseded by a NEWER really delivered estimate (created after the draft) on the SAME property, it closes cleanly.
    const updatesClosed = [];
    callIdx = 0;
    const supersededConn = makeFakeConn({
      notifications: (op, state, patch) => {
        if (op === 'select') return [{ id: 'n-eod', metadata: { unsent_draft_ids: ['est-old-unsent'] } }];
        if (op === 'update') { updatesClosed.push(patch); return 1; }
        return [];
      },
      estimates: () => {
        callIdx += 1;
        return callIdx === 1
          ? [{ id: 'est-old-unsent', status: 'draft', customer_id: 'c-9', property_id: 'prop-1', customer_name: 'Pat StillWaiting', sent_at: null, archived_at: null, created_at: '2026-12-01T18:00:00Z' }]
          : [{ id: 'est-sent-newer', status: 'sent', customer_id: 'c-9', property_id: 'prop-1', sent_at: '2026-12-04T14:00:00Z', handed_off_at: '2026-12-04T14:00:00Z', created_at: '2026-12-04T13:55:00Z' }];
      },
    });
    const closedRes = await settleUnsentDraftQuotesAlarm({ now, conn: supersededConn });
    expect(closedRes).toEqual({ checked: 1, closed: 1 });
    expect(updatesClosed).toHaveLength(1);
    expect(updatesClosed[0].resolution.binds[0]).toBe('All listed draft quotes were sent or cleared');
  });

  test('runLeadSpeedSlaAlarm credits customer-matched human call when judgeLeads skips a duplicate same-phone lead as shared_phone', async () => {
    const now = new Date('2026-12-01T14:30:00Z'); // 9:30 AM ET
    const leadRow = {
      id: 'lead-dup-1',
      first_name: 'Maya',
      last_name: 'Patel',
      phone: '+19415550199',
      customer_id: 'cust-maya',
      estimate_id: null,
      twilio_call_sid: null,
      status: 'new',
      first_contact_channel: 'form',
      first_contact_at: '2026-12-01T12:46:00Z',
      created_at: '2026-12-01T12:46:00Z',
      response_time_minutes: null,
    };

    // Case 1: Human call belongs to cust-maya after 12:46Z -> SLA clears!
    const contactedConn = makeFakeConn({
      leads: () => [leadRow],
      estimates: (op) => (op === 'first' ? null : []),
      notifications: () => null,
      'call_log as cl': () => [{
        id: 'call-1',
        customer_id: 'cust-maya',
        twilio_call_sid: 'CA-human-1',
        at: '2026-12-01T12:50:17Z',
        origin_lead_id: null,
        relay_lead_id: null,
      }],
      'sms_log as os': () => [],
    });
    const resContacted = await runLeadSpeedSlaAlarm({
      now,
      conn: contactedConn,
      calendar: OPEN_CAL,
      judgeLeadsFn: jest.fn(async () => new Map([['lead-dup-1', { skip: 'shared_phone' }]])),
    });
    expect(resContacted).toMatchObject({ skipped: false, overdue: 0, alerted: 0 });
    expect(raiseAdminAlert).not.toHaveBeenCalled();

    // Case 2: Call belongs to a DIFFERENT customer on the shared phone -> MUST stay overdue!
    const diffCustomerConn = makeFakeConn({
      leads: () => [leadRow],
      estimates: (op) => (op === 'first' ? null : []),
      notifications: () => null,
      'call_log as cl': () => [{
        id: 'call-other',
        customer_id: 'cust-someone-else',
        twilio_call_sid: 'CA-other',
        at: '2026-12-01T12:50:17Z',
        origin_lead_id: null,
        relay_lead_id: null,
      }],
      'sms_log as os': () => [],
    });
    raiseAdminAlert.mockResolvedValueOnce({ id: 'notif-still-due', suppressed: false });
    const resStillDue = await runLeadSpeedSlaAlarm({
      now,
      conn: diffCustomerConn,
      calendar: OPEN_CAL,
      judgeLeadsFn: jest.fn(async () => new Map([['lead-dup-1', { skip: 'shared_phone' }]])),
    });
    expect(resStillDue).toMatchObject({ skipped: false, overdue: 1, alerted: 1 });
  });

  test('runUnsentDraftQuotesAlarm excludes booked customers, dedupes same customer+property drafts, and retires prior-day EOD bells', async () => {
    const now = new Date('2026-12-02T22:30:00Z'); // 5:30 PM ET
    const notifUpdates = [];
    let estCall = 0;
    const conn = makeFakeConn({
      estimates: () => {
        estCall += 1;
        if (estCall === 1) {
          return [
            { id: 'draft-booked', status: 'draft', customer_id: 'c-booked', property_id: 'p-1', customer_name: 'Booked Customer', annual_total: 900, created_at: '2026-12-02T14:00:00Z' },
            { id: 'draft-dup-low', status: 'draft', customer_id: 'c-dup', property_id: 'p-2', customer_name: 'Dup Customer', annual_total: 400, created_at: '2026-12-02T15:00:00Z' },
            { id: 'draft-dup-high', status: 'draft', customer_id: 'c-dup', property_id: 'p-2', customer_name: 'Dup Customer', annual_total: 750, created_at: '2026-12-02T14:30:00Z' },
          ];
        }
        return [];
      },
      scheduled_services: () => [
        { customer_id: 'c-booked', property_id: 'p-1', created_at: '2026-12-02T16:00:00Z' },
      ],
      notifications: (op, state, patch) => {
        if (op === 'update') { notifUpdates.push(patch); return 1; }
        return [];
      },
    });
    raiseAdminAlert.mockResolvedValueOnce({ id: 'notif-eod-dec2', suppressed: false });
    const res = await runUnsentDraftQuotesAlarm({ now, conn, calendar: OPEN_CAL });
    expect(res).toEqual({ skipped: false, count: 1, total: 750, alerted: true });
    expect(raiseAdminAlert).toHaveBeenCalledWith(
      'alert',
      expect.objectContaining({ link: '/admin/estimates?editEstimateId=draft-dup-high' }),
      expect.objectContaining({
        dedupeKey: `${UNSENT_DRAFTS_KEY_PREFIX}:2026-12-02`,
        metadata: { unsent_draft_ids: ['draft-dup-high'], total_dollars: 750 },
      }),
    );
    expect(notifUpdates).toHaveLength(1);
    expect(notifUpdates[0].resolution.binds[0]).toContain('Replaced by a newer end-of-day draft quote summary');
  });

  test('settleUnsentDraftQuotesAlarm closes EOD bell once customer books a live visit and closes older dated EOD rows when a newer day is open', async () => {
    const now = new Date('2026-12-03T15:00:00Z');
    const updates = [];
    let estCall = 0;
    const conn = makeFakeConn({
      notifications: (op, state, patch) => {
        if (op === 'select') {
          return [
            { id: 'n-dec1', created_at: '2026-12-01T22:30:00Z', metadata: { dedupeKey: `${UNSENT_DRAFTS_KEY_PREFIX}:2026-12-01`, unsent_draft_ids: ['draft-old'] } },
            { id: 'n-dec2', created_at: '2026-12-02T22:30:00Z', metadata: { dedupeKey: `${UNSENT_DRAFTS_KEY_PREFIX}:2026-12-02`, unsent_draft_ids: ['draft-booked'] } },
          ];
        }
        if (op === 'update') { updates.push(patch); return 1; }
        return [];
      },
      estimates: () => {
        estCall += 1;
        if (estCall === 1) {
          return [{ id: 'draft-booked', status: 'draft', customer_id: 'c-2', property_id: 'p-2', sent_at: null, archived_at: null, created_at: '2026-12-02T14:00:00Z' }];
        }
        return [];
      },
      scheduled_services: () => [
        { customer_id: 'c-2', property_id: 'p-2', created_at: '2026-12-03T10:00:00Z' },
      ],
    });
    const res = await settleUnsentDraftQuotesAlarm({ now, conn });
    expect(res).toEqual({ checked: 2, closed: 2 });
    expect(updates).toHaveLength(2);
    expect(updates[0].resolution.binds[0]).toContain('Replaced by a newer end-of-day draft quote summary');
    expect(updates[1].resolution.binds[0]).toBe('All listed draft quotes were sent or cleared');
  });

  test('selectUnquotedQualifiedCalls catches 48h qualified commercial/WDO/rodent calls and excludes vendor, short, booked, drafted, or delivered-quote calls', () => {
    const now = new Date('2026-12-03T22:30:00Z'); // 5:30 PM ET
    const callLeads = [
      // Valid qualified commercial Pre-Slab call (26h ago, callback_task_created, no quote/visit) -> CAUGHT
      {
        id: 'call-preslab',
        lead_type: 'inbound_call',
        status: 'contacted',
        is_qualified: true,
        first_name: 'Marco',
        last_name: 'Vega',
        phone: '+19415550201',
        twilio_call_sid: 'CA-preslab',
        service_interest: 'Pre-Slab Termidor',
        first_contact_at: '2026-12-02T20:30:00Z',
        created_at: '2026-12-02T20:30:00Z',
      },
      // Valid qualified rodent call with ONLY a suppressed (un-delivered) estimate -> STILL CAUGHT
      {
        id: 'call-rodent',
        lead_type: 'inbound_call',
        status: 'contacted',
        is_qualified: true,
        customer_id: 'c-rodent',
        first_name: 'Linda',
        last_name: 'Price',
        phone: '+19415550202',
        twilio_call_sid: 'CA-rodent',
        service_interest: 'Rodent Control',
        first_contact_at: '2026-12-03T15:00:00Z',
        created_at: '2026-12-03T15:00:00Z',
      },
      // Duplicate call from same person as call-rodent (older) -> deduped out
      {
        id: 'call-rodent-older',
        lead_type: 'inbound_call',
        status: 'contacted',
        is_qualified: true,
        customer_id: 'c-rodent',
        first_name: 'Linda',
        last_name: 'Price',
        phone: '+19415550202',
        twilio_call_sid: 'CA-rodent-2',
        service_interest: 'Rodent Control',
        first_contact_at: '2026-12-03T14:00:00Z',
        created_at: '2026-12-03T14:00:00Z',
      },
      // Unqualified vendor message (is_qualified: null, ai_agent) -> EXCLUDED
      {
        id: 'call-vendor',
        lead_type: 'inbound_call',
        status: 'new',
        is_qualified: null,
        first_name: 'Pestmaster',
        last_name: '',
        phone: '+19415550203',
        twilio_call_sid: 'CA-vendor',
        service_interest: '',
        first_contact_at: '2026-12-03T16:00:00Z',
        created_at: '2026-12-03T16:00:00Z',
      },
      // Short hang-up (<30s) -> EXCLUDED
      {
        id: 'call-short',
        lead_type: 'inbound_call',
        status: 'contacted',
        is_qualified: true,
        first_name: 'Short',
        last_name: 'Call',
        phone: '+19415550204',
        twilio_call_sid: 'CA-short',
        service_interest: 'Pest Control',
        first_contact_at: '2026-12-03T16:00:00Z',
        created_at: '2026-12-03T16:00:00Z',
      },
      // Already has active draft quote -> EXCLUDED from calls (covered by draft list)
      {
        id: 'call-has-draft',
        lead_type: 'inbound_call',
        status: 'contacted',
        is_qualified: true,
        first_name: 'Has',
        last_name: 'Draft',
        phone: '+19415550205',
        twilio_call_sid: 'CA-draft',
        service_interest: 'Lawn Care',
        first_contact_at: '2026-12-03T16:00:00Z',
        created_at: '2026-12-03T16:00:00Z',
      },
      // Already has delivered quote -> EXCLUDED
      {
        id: 'call-quoted',
        lead_type: 'inbound_call',
        status: 'contacted',
        is_qualified: true,
        first_name: 'Already',
        last_name: 'Quoted',
        phone: '+19415550206',
        twilio_call_sid: 'CA-quoted',
        service_interest: 'General Pest',
        first_contact_at: '2026-12-03T16:00:00Z',
        created_at: '2026-12-03T16:00:00Z',
      },
      // Already booked live visit -> EXCLUDED
      {
        id: 'call-booked',
        lead_type: 'inbound_call',
        status: 'contacted',
        is_qualified: true,
        customer_id: 'c-booked-call',
        first_name: 'Already',
        last_name: 'Booked',
        phone: '+19415550207',
        twilio_call_sid: 'CA-booked',
        service_interest: 'Waves Assessment',
        first_contact_at: '2026-12-03T16:00:00Z',
        created_at: '2026-12-03T16:00:00Z',
      },
      // Older than 48h -> EXCLUDED
      {
        id: 'call-old',
        lead_type: 'inbound_call',
        status: 'contacted',
        is_qualified: true,
        first_name: 'Too',
        last_name: 'Old',
        phone: '+19415550208',
        twilio_call_sid: 'CA-old',
        service_interest: 'WDO Inspection',
        first_contact_at: '2026-12-01T20:00:00Z',
        created_at: '2026-12-01T20:00:00Z',
      },
      // Too fresh (<15m) -> EXCLUDED
      {
        id: 'call-fresh',
        lead_type: 'inbound_call',
        status: 'new',
        is_qualified: true,
        first_name: 'Just',
        last_name: 'Called',
        phone: '+19415550209',
        twilio_call_sid: 'CA-fresh',
        service_interest: 'WDO Inspection',
        first_contact_at: '2026-12-03T22:25:00Z',
        created_at: '2026-12-03T22:25:00Z',
      },
    ];
    const callLogBySid = new Map([
      ['CA-preslab', { twilio_call_sid: 'CA-preslab', duration_seconds: 125, disposition: 'callback_task_created', answered_by: 'human', source: 'twilio' }],
      ['CA-rodent', { twilio_call_sid: 'CA-rodent', duration_seconds: 127, disposition: 'technician_follow_up', answered_by: 'human', source: 'twilio' }],
      ['CA-rodent-2', { twilio_call_sid: 'CA-rodent-2', duration_seconds: 60, disposition: 'callback_task_created', answered_by: 'human', source: 'twilio' }],
      ['CA-vendor', { twilio_call_sid: 'CA-vendor', duration_seconds: 41, disposition: 'callback_task_created', answered_by: 'ai_agent', source: 'twilio' }],
      ['CA-short', { twilio_call_sid: 'CA-short', duration_seconds: 18, disposition: 'callback_task_created', answered_by: 'human', source: 'twilio' }],
      ['CA-draft', { twilio_call_sid: 'CA-draft', duration_seconds: 140, disposition: 'callback_task_created', answered_by: 'human', source: 'twilio' }],
      ['CA-quoted', { twilio_call_sid: 'CA-quoted', duration_seconds: 210, disposition: 'estimate_send', answered_by: 'human', source: 'twilio' }],
      ['CA-booked', { twilio_call_sid: 'CA-booked', duration_seconds: 154, disposition: 'callback_task_created', answered_by: 'human', source: 'twilio' }],
    ]);
    const activeDrafts = [
      { id: 'est-draft-1', status: 'draft', customer_phone: '941-555-0205', created_at: '2026-12-03T16:10:00Z', archived_at: null },
    ];
    const laterSentEstimates = [
      // Real delivery for call-quoted -> excludes call-quoted
      { id: 'est-sent-1', status: 'sent', customer_phone: '+19415550206', created_at: '2026-12-03T16:15:00Z', sent_at: '2026-12-03T16:16:00Z', handed_off_at: '2026-12-03T16:16:00Z', archived_at: null },
      // Suppressed send (no handed_off_at) for call-rodent -> MUST NOT exclude call-rodent!
      { id: 'est-suppressed', status: 'sent', customer_id: 'c-rodent', created_at: '2026-12-03T15:10:00Z', sent_at: '2026-12-03T15:10:00Z', archived_at: null },
    ];
    const bookedByCustomer = new Map([
      ['c-booked-call', [{ customer_id: 'c-booked-call', created_at: '2026-12-03T16:05:00Z' }]],
    ]);

    const picked = selectUnquotedQualifiedCalls(callLeads, {
      now,
      callLogBySid,
      activeDrafts,
      laterSentEstimates,
      bookedByCustomer,
    });
    expect(picked.map((l) => l.id)).toEqual(['call-rodent', 'call-preslab']);

    // Calls-only alert sanitizes forbidden tokens and links cleanly
    const singleCallAlert = composeUnsentDraftsAlert([], [{
      ...picked[0],
      service_interest: 'ACT: pre_slab_termidor',
    }]);
    expect(singleCallAlert.spec.link).toBe('/admin/leads?lead=call-rodent');
    expect(singleCallAlert.composed.headline).toBe('Estimates — 1 qualified call needs a quote');

    // Combined drafts + calls alert stays within one EOD bell
    const combinedAlert = composeUnsentDraftsAlert(
      [{ id: 'd-1', customer_name: 'Sam T.', service_interest: 'Lawn Care', annual_total: 1200 }],
      picked,
    );
    expect(combinedAlert.spec.link).toBe('/admin/estimates?filter=drafts');
    expect(combinedAlert.composed.headline).toContain('1 draft + 2 unquoted calls ($1,200)');
    expect(combinedAlert.detail).toContain('unquoted call');
  });

  test('runUnsentDraftQuotesAlarm includes unquoted calls in EOD bell and settleUnsentDraftQuotesAlarm requires real quote delivery or booking (not an unsent draft)', async () => {
    const now = new Date('2026-12-03T22:30:00Z'); // 5:30 PM ET
    const unquotedCall = {
      id: 'lead-call-1',
      lead_type: 'inbound_call',
      status: 'contacted',
      is_qualified: true,
      customer_id: 'c-call-1',
      first_name: 'Marco',
      last_name: 'Vega',
      phone: '+19415550299',
      twilio_call_sid: 'CA-call-1',
      service_interest: 'Pre-Slab Termidor',
      first_contact_at: '2026-12-03T18:00:00Z',
      created_at: '2026-12-03T18:00:00Z',
    };
    const connRun = makeFakeConn({
      estimates: () => [],
      leads: () => [unquotedCall],
      call_log: () => [{ twilio_call_sid: 'CA-call-1', duration_seconds: 130, disposition: 'callback_task_created', answered_by: 'human', source: 'twilio' }],
      scheduled_services: () => [],
      notifications: () => [],
    });
    raiseAdminAlert.mockResolvedValueOnce({ id: 'notif-calls-only', suppressed: false });
    const runRes = await runUnsentDraftQuotesAlarm({ now, conn: connRun, calendar: OPEN_CAL });
    expect(runRes).toEqual({
      skipped: false,
      count: 1,
      drafts: 0,
      unquotedCalls: 1,
      total: 0,
      alerted: true,
    });
    expect(raiseAdminAlert).toHaveBeenCalledWith(
      'alert',
      expect.objectContaining({ area: 'Estimates', link: '/admin/leads?lead=lead-call-1' }),
      expect.objectContaining({
        dedupeKey: `${UNSENT_DRAFTS_KEY_PREFIX}:2026-12-03`,
        metadata: { unsent_draft_ids: [], total_dollars: 0, unquoted_call_lead_ids: ['lead-call-1'] },
      }),
    );

    // Settle while ONLY an unsent draft or suppressed send exists -> MUST stay open!
    const openUpdates = [];
    const connStillOpen = makeFakeConn({
      notifications: (op, state, patch) => {
        if (op === 'select') {
          return [{ id: 'n-call', metadata: { dedupeKey: `${UNSENT_DRAFTS_KEY_PREFIX}:2026-12-03`, unsent_draft_ids: [], unquoted_call_lead_ids: ['lead-call-1'] } }];
        }
        if (op === 'update') { openUpdates.push(patch); return 1; }
        return [];
      },
      leads: () => [unquotedCall],
      call_log: () => [{ twilio_call_sid: 'CA-call-1', duration_seconds: 130, disposition: 'callback_task_created', answered_by: 'human', source: 'twilio' }],
      estimates: () => [
        // Unsent draft + suppressed send (no handed_off_at) -> neither settles the bell!
        { id: 'est-unsent', status: 'draft', customer_id: 'c-call-1', created_at: '2026-12-03T23:00:00Z' },
        { id: 'est-suppressed', status: 'sent', customer_id: 'c-call-1', sent_at: '2026-12-03T23:05:00Z', created_at: '2026-12-03T23:04:00Z' },
      ],
      scheduled_services: () => [],
    });
    const stayOpen = await settleUnsentDraftQuotesAlarm({ now: new Date('2026-12-03T23:15:00Z'), conn: connStillOpen });
    expect(stayOpen).toEqual({ checked: 1, closed: 0 });
    expect(openUpdates).toHaveLength(0);

    // Settle once a genuinely delivered quote reaches the caller — including an older quote created days before the call!
    const closedUpdates = [];
    let settleEstimateState = null;
    const connDelivered = makeFakeConn({
      notifications: (op, state, patch) => {
        if (op === 'select') {
          return [{ id: 'n-call', metadata: { dedupeKey: `${UNSENT_DRAFTS_KEY_PREFIX}:2026-12-03`, unsent_draft_ids: [], unquoted_call_lead_ids: ['lead-call-1'] } }];
        }
        if (op === 'update') { closedUpdates.push(patch); return 1; }
        return [];
      },
      leads: () => [unquotedCall],
      call_log: () => [{ twilio_call_sid: 'CA-call-1', duration_seconds: 130, disposition: 'callback_task_created', answered_by: 'human', source: 'twilio' }],
      estimates: (op, state) => {
        settleEstimateState = state;
        return [
          // Quote created 10 days BEFORE the call, delivered AFTER the call -> must settle!
          { id: 'est-older-delivered', status: 'sent', customer_id: 'c-call-1', sent_at: '2026-12-03T23:20:00Z', handed_off_at: '2026-12-03T23:20:00Z', created_at: '2026-11-23T14:00:00Z' },
        ];
      },
      scheduled_services: () => [],
    });
    const settled = await settleUnsentDraftQuotesAlarm({ now: new Date('2026-12-03T23:30:00Z'), conn: connDelivered });
    const { parseDisplayAddress, samePremiseDisplay } = require('../services/lead-address-unverified');
    expect(parseDisplayAddress('123 Main St, Florida, NY 10921')).toMatchObject({ city: 'Florida', state: 'NY', zip: '10921' });
    expect(parseDisplayAddress('123 Main St, New York, NY 10001')).toMatchObject({ city: 'New York', state: 'NY', zip: '10001' });
    expect(parseDisplayAddress('1260 Example St, Parrish, Florida 34219')).toMatchObject({ city: 'Parrish', state: 'FL', zip: '34219' });
    expect(parseDisplayAddress('1260 Example St, Parrish, FL 34219, U.S.A.')).toMatchObject({ city: 'Parrish', state: 'FL', zip: '34219' });
    expect(samePremiseDisplay('1260 Example St, Parrish, Florida 34219, U.S.A.', '1260 Example St, Parrish, FL 34219', { requireLocality: true })).toBe(true);
    expect(settled).toEqual({ checked: 1, closed: 1 });
    expect(settleEstimateState.created_at).toBeUndefined();
    expect(closedUpdates[0].resolution.binds[0]).toBe('All listed unquoted calls were quoted or closed');
  });

  test('settleUnsentDraftQuotesAlarm quietly refreshes surviving drafts and dollar totals without re-ringing or touching dismissed rows', async () => {
    const now = new Date('2026-12-15T15:00:00Z');
    const updates = [];
    const rungAt = '2026-12-14T22:30:00.000Z';
    let estimateCall = 0;
    const conn = makeFakeConn({
      notifications: (op, state, patch) => {
        if (op === 'select') {
          return [{
            id: 'n-eod-partial',
            title: '2 draft quotes unsent — $1,200 total',
            body: '2 drafts still unsent from yesterday.',
            detail: 'Alex Sample ($700) · Jordan Example ($500)',
            link: '/admin/estimates?editEstimateId=est-sent',
            metadata: {
              dedupeKey: `${UNSENT_DRAFTS_KEY_PREFIX}:2026-12-14`,
              unsent_draft_ids: ['est-sent', 'est-open'],
              total_dollars: 1200,
              rungAt,
            },
          }];
        }
        if (op === 'update') { updates.push({ state: { ...state }, patch }); return 1; }
        return [];
      },
      estimates: () => {
        estimateCall += 1;
        return estimateCall === 1
          ? [
            { id: 'est-sent', status: 'sent', customer_id: 'c-1', customer_name: 'Alex Sample', annual_total: 700, sent_at: '2026-12-15T13:00:00Z', created_at: '2026-12-14T18:00:00Z' },
            { id: 'est-open', status: 'draft', customer_id: 'c-2', customer_name: 'Jordan Example', service_interest: 'Lawn Care', annual_total: 868, sent_at: null, archived_at: null, created_at: '2026-12-14T19:00:00Z' },
          ]
          : [];
      },
      scheduled_services: () => [],
    });

    const res = await settleUnsentDraftQuotesAlarm({ now, conn });
    expect(res).toEqual({ checked: 1, closed: 0, refreshed: 1 });
    expect(updates).toHaveLength(1);
    const { patch } = updates[0];
    expect(patch.read_at).toBeUndefined();
    expect(patch.done_at).toBeUndefined();
    expect(patch.created_at).toBeUndefined();
    expect(patch.title).toContain('$868');
    expect(patch.title).not.toContain('Alex');
    expect(patch.link).toBe('/admin/estimates?editEstimateId=est-open');
    expect(patch.metadata.sql).toContain("COALESCE(metadata, '{}'::jsonb)");
    const metaPatch = JSON.parse(patch.metadata.binds[0]);
    expect(metaPatch).toEqual({
      unsent_draft_ids: ['est-open'],
      tracked_unsent_draft_ids: ['est-sent', 'est-open'],
      total_dollars: 868,
    });
    const nextMeta = { dedupeKey: `${UNSENT_DRAFTS_KEY_PREFIX}:2026-12-14`, rungAt, ...metaPatch };

    // If a previously booked draft's booking is later cancelled, tracked_unsent_draft_ids rediscovers it on the next sweep
    // and forbidden tokens in a customer name fall back safely without throwing ADMIN_ALERT_RULE.
    const rediscoveredUpdates = [];
    let estCallRe = 0;
    const connRediscovered = makeFakeConn({
      notifications: (op, _state, patchRe) => {
        if (op === 'select') return [{ id: 'n-eod-partial', ...patch, metadata: nextMeta }];
        if (op === 'update') { rediscoveredUpdates.push(patchRe); return 1; }
        return [];
      },
      estimates: () => {
        estCallRe += 1;
        return estCallRe === 1
          ? [
            { id: 'est-sent', status: 'draft', customer_id: 'c-1', customer_name: 'Alex bad_snake_name', annual_total: 700, sent_at: null, archived_at: null, created_at: '2026-12-14T18:00:00Z' },
            { id: 'est-open', status: 'draft', customer_id: 'c-2', customer_name: 'Jordan Example', service_interest: 'Lawn Care', annual_total: 868, sent_at: null, archived_at: null, created_at: '2026-12-14T19:00:00Z' },
          ]
          : [];
      },
      scheduled_services: () => [],
    });
    const resRediscovered = await settleUnsentDraftQuotesAlarm({ now, conn: connRediscovered });
    expect(resRediscovered).toEqual({ checked: 1, closed: 0, refreshed: 1 });
    expect(JSON.parse(rediscoveredUpdates[0].metadata.binds[0]).unsent_draft_ids).toEqual(['est-open', 'est-sent']);
    expect(JSON.parse(rediscoveredUpdates[0].metadata.binds[0]).total_dollars).toBe(1568);

    // Same-count dollar edit refreshes text + total quietly too.
    const sameCountUpdates = [];
    let estCall2 = 0;
    const connSameCount = makeFakeConn({
      notifications: (op, state, patch2) => {
        if (op === 'select') {
          return [{
            id: 'n-eod-edit',
            title: '1 draft quote unsent — $500',
            body: 'Jordan Example draft quote unsent.',
            detail: 'Jordan Example — $500',
            link: '/admin/estimates?editEstimateId=est-open',
            metadata: {
              dedupeKey: `${UNSENT_DRAFTS_KEY_PREFIX}:2026-12-14`,
              unsent_draft_ids: ['est-open'],
              total_dollars: 500,
              rungAt,
            },
          }];
        }
        if (op === 'update') { sameCountUpdates.push(patch2); return 1; }
        return [];
      },
      estimates: () => {
        estCall2 += 1;
        return estCall2 === 1
          ? [{ id: 'est-open', status: 'draft', customer_id: 'c-2', customer_name: 'Jordan Example', service_interest: 'Lawn Care', annual_total: 868, sent_at: null, archived_at: null, created_at: '2026-12-14T19:00:00Z' }]
          : [];
      },
      scheduled_services: () => [],
    });
    const resSameCount = await settleUnsentDraftQuotesAlarm({ now, conn: connSameCount });
    expect(resSameCount).toEqual({ checked: 1, closed: 0, refreshed: 1 });
    expect(JSON.parse(sameCountUpdates[0].metadata.binds[0]).total_dollars).toBe(868);

    // Concurrent dismissal between select and update affects 0 rows and never creates a replacement bell.
    let estCall3 = 0;
    const connDismissed = makeFakeConn({
      notifications: (op) => {
        if (op === 'select') {
          return [{
            id: 'n-eod-dismissed',
            title: '1 draft quote unsent — $500',
            body: 'Jordan Example',
            metadata: { dedupeKey: `${UNSENT_DRAFTS_KEY_PREFIX}:2026-12-14`, unsent_draft_ids: ['est-open'], total_dollars: 500 },
          }];
        }
        if (op === 'update') return 0;
        return [];
      },
      estimates: () => {
        estCall3 += 1;
        return estCall3 === 1
          ? [{ id: 'est-open', status: 'draft', customer_id: 'c-2', customer_name: 'Jordan Example', annual_total: 868, sent_at: null, archived_at: null, created_at: '2026-12-14T19:00:00Z' }]
          : [];
      },
      scheduled_services: () => [],
    });
    const resDismissed = await settleUnsentDraftQuotesAlarm({ now, conn: connDismissed });
    expect(resDismissed).toEqual({ checked: 1, closed: 0 });
    expect(raiseAdminAlert).not.toHaveBeenCalled();
  });

  test('resolveRingOnRefresh treats explicit boolean false as quiet while preserving default true when omitted', async () => {
    const NotificationService = require('../services/notification-service');
    const { resolveRingOnRefresh } = NotificationService._private;
    await expect(resolveRingOnRefresh(false, {}, {})).resolves.toBe(false);
    await expect(resolveRingOnRefresh(() => false, {}, {})).resolves.toBe(false);
    await expect(resolveRingOnRefresh(() => true, {}, {})).resolves.toBe(true);
    await expect(resolveRingOnRefresh(undefined, {}, {})).resolves.toBe(true);
    await expect(resolveRingOnRefresh(null, {}, {})).resolves.toBe(true);
  });
});
