'use strict';

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const {
  manualSmsPromisesTimeForDate,
  loadManualSmsTimePromiseIds,
  EXCLUDED_SMS_STATUSES,
} = require('../services/auto-dispatch/manual-sms-lock');
const { loadSentReminder24hIds } = require('../services/auto-dispatch/route-tiers');
const { _internals: applyInternals } = require('../services/day-replan/apply');

describe('1. Manual staff SMS time-promise guard ($0 deterministic)', () => {
  test('matches explicit dates, bare appointment ranges, and independent relative dates', () => {
    const msg = 'Hi Alex, we moved your pest visit to Thursday, December 10, between 12:00 PM and 2:00 PM.';
    expect(manualSmsPromisesTimeForDate(msg, '2026-12-10', '2026-12-02T13:00:00Z')).toBe(true);
    expect(manualSmsPromisesTimeForDate(msg, '2026-12-11', '2026-12-02T13:00:00Z')).toBe(false);

    // Same-date weekday ("Thursday, Dec 17") must NOT bleed onto another Thursday (Dec 10)
    const abbr = 'We can treat inside and out on Thursday, Dec 17, between 2 and 4 PM.';
    expect(manualSmsPromisesTimeForDate(abbr, '2026-12-17', '2026-11-17T22:25:00Z')).toBe(true);
    expect(manualSmsPromisesTimeForDate(abbr, '2026-12-10', '2026-11-17T22:25:00Z')).toBe(false);
    expect(manualSmsPromisesTimeForDate(abbr, '2026-12-08', '2026-11-17T22:25:00Z')).toBe(false);

    // Independent weekday move ("Dec 10 moving to Friday at 2 PM") protects BOTH Dec 10 and Fri Dec 11
    const moveToFri = 'Your Dec 10 visit is moving to Friday at 2 PM.';
    expect(manualSmsPromisesTimeForDate(moveToFri, '2026-12-10', '2026-12-08T15:00:00Z')).toBe(true);
    expect(manualSmsPromisesTimeForDate(moveToFri, '2026-12-11', '2026-12-08T15:00:00Z')).toBe(true);
    expect(manualSmsPromisesTimeForDate(moveToFri, '2026-12-12', '2026-12-08T15:00:00Z')).toBe(false);

    // Same-weekday move ("Moving your Dec 10 visit to next Thursday at 2 PM") protects Dec 10 AND Thu Dec 17
    const moveNextThu = 'Moving your Dec 10 visit to next Thursday at 2 PM.';
    expect(manualSmsPromisesTimeForDate(moveNextThu, '2026-12-10', '2026-12-07T15:00:00Z')).toBe(true);
    expect(manualSmsPromisesTimeForDate(moveNextThu, '2026-12-17', '2026-12-07T15:00:00Z')).toBe(true);
    expect(manualSmsPromisesTimeForDate(moveNextThu, '2026-12-11', '2026-12-07T15:00:00Z')).toBe(false);

    // "this Thursday at 2 PM" sent Mon Dec 7 locks ONLY Thu Dec 10, NOT Thu Dec 17
    expect(manualSmsPromisesTimeForDate('We can come this Thursday at 2 PM.', '2026-12-10', '2026-12-07T15:00:00Z')).toBe(true);
    expect(manualSmsPromisesTimeForDate('We can come this Thursday at 2 PM.', '2026-12-17', '2026-12-07T15:00:00Z')).toBe(false);
    // "next Thursday at 2 PM" sent Fri Dec 4 wraps into next week (Thu Dec 10, NOT Dec 17)
    expect(manualSmsPromisesTimeForDate('We can come next Thursday at 2 PM.', '2026-12-10', '2026-12-04T15:00:00Z')).toBe(true);
    expect(manualSmsPromisesTimeForDate('We can come next Thursday at 2 PM.', '2026-12-17', '2026-12-04T15:00:00Z')).toBe(false);
    // Same-day bare weekday ("Thursday at 2 PM" sent Thu Dec 10 morning) locks Dec 10, not Dec 17
    expect(manualSmsPromisesTimeForDate('See you Thursday at 2 PM.', '2026-12-10', '2026-12-10T13:00:00Z')).toBe(true);
    expect(manualSmsPromisesTimeForDate('See you Thursday at 2 PM.', '2026-12-17', '2026-12-10T13:00:00Z')).toBe(false);

    // Bare appointment range without AM/PM ("Thursday 9-11"), "in the morning", arrival+slash ("See you 12/10 from 9 to 11"), and standalone H:MM ("Thursday 9:30") all lock Thu Dec 10
    expect(manualSmsPromisesTimeForDate('Your appointment is Thursday 9-11.', '2026-12-10', '2026-12-07T15:00:00Z')).toBe(true);
    expect(manualSmsPromisesTimeForDate('Your appointment is Thursday 9-11.', '2026-12-09', '2026-12-07T15:00:00Z')).toBe(false);
    expect(manualSmsPromisesTimeForDate('Your appointment is Dec 10 from 9-11 in the morning.', '2026-12-10', '2026-12-07T15:00:00Z')).toBe(true);
    expect(manualSmsPromisesTimeForDate('See you 12/10 from 9 to 11.', '2026-12-10', '2026-12-07T15:00:00Z')).toBe(true);
    expect(manualSmsPromisesTimeForDate('Your appointment is Thursday 9:30.', '2026-12-10', '2026-12-07T15:00:00Z')).toBe(true);
    expect(manualSmsPromisesTimeForDate('Your appointment is Thursday 9:30.', '2026-12-09', '2026-12-07T15:00:00Z')).toBe(false);
    expect(manualSmsPromisesTimeForDate('See you Thursday noon.', '2026-12-10', '2026-12-07T15:00:00Z')).toBe(true);
    expect(manualSmsPromisesTimeForDate('See you Thursday noon.', '2026-12-09', '2026-12-07T15:00:00Z')).toBe(false);

    // Weekday + ordinal ("Thursday the 17th") resolves as one date: locks Dec 17, NOT Dec 10
    expect(manualSmsPromisesTimeForDate('See you Thursday the 17th at 9 AM.', '2026-12-17', '2026-12-07T15:00:00Z')).toBe(true);
    expect(manualSmsPromisesTimeForDate('See you Thursday the 17th at 9 AM.', '2026-12-10', '2026-12-07T15:00:00Z')).toBe(false);

    const slash = 'We moved the property to Mon 12/7 (4-6 PM arrival).';
    expect(manualSmsPromisesTimeForDate(slash, '2026-12-07', '2026-12-05T14:00:00Z')).toBe(true);
    expect(manualSmsPromisesTimeForDate(slash, '2026-12-11', '2026-12-05T14:00:00Z')).toBe(false);

    const ordinal = 'Hey Jordan, does 9 AM work for you on the 17th?';
    expect(manualSmsPromisesTimeForDate(ordinal, '2026-12-17', '2026-12-03T21:13:00Z')).toBe(true);
    expect(manualSmsPromisesTimeForDate(ordinal, '2026-12-18', '2026-12-03T21:13:00Z')).toBe(false);
    // Prior-month ordinal ("on the 17th" sent Nov 10) must NOT match Dec 17
    expect(manualSmsPromisesTimeForDate(ordinal, '2026-12-17', '2026-11-10T15:00:00Z')).toBe(false);
  });

  test('resolves today/tomorrow in America/New_York and evaluates every date cue in the message', () => {
    const lateEveningUtc = '2026-12-09T03:00:00Z'; // 2026-12-08 22:00 ET
    expect(manualSmsPromisesTimeForDate('See you tomorrow between 9 and 11 AM.', '2026-12-09', lateEveningUtc)).toBe(true);
    expect(manualSmsPromisesTimeForDate('See you tomorrow between 9 and 11 AM.', '2026-12-10', lateEveningUtc)).toBe(false);

    // "the day after tomorrow" resolves to +2 ET days without falsely matching "tomorrow" (+1)
    expect(manualSmsPromisesTimeForDate("We'll arrive the day after tomorrow at 2 PM.", '2026-12-09', '2026-12-07T15:00:00Z')).toBe(true);
    expect(manualSmsPromisesTimeForDate("We'll arrive the day after tomorrow at 2 PM.", '2026-12-08', '2026-12-07T15:00:00Z')).toBe(false);

    // Greeting "today" must not mask a weekday promise later in the sentence
    expect(manualSmsPromisesTimeForDate("Thanks for calling today. We'll arrive Thursday at 2 PM.", '2026-12-10', '2026-12-07T15:00:00Z')).toBe(true);
    expect(manualSmsPromisesTimeForDate("Thanks for calling today. We'll arrive Thursday at 2 PM.", '2026-12-09', '2026-12-07T15:00:00Z')).toBe(false);
    expect(manualSmsPromisesTimeForDate('We can come Thursday around 2.', '2026-12-24', '2026-12-07T15:00:00Z')).toBe(false);
  });

  test('unit guard and callback filter ignore distances, durations, callbacks, and non-time chat', () => {
    const cases = [
      'Hold off on watering after 2 days if possible.',
      'Wait between 2 and 4 days before watering.',
      'Hit the turf with herbicide, lay off the water for 48 hrs.',
      'Spreader broadcast variation of 8 to 12 feet and 5 to 6 foot intervals.',
      'Mow to 3 to 4 inches before we treat.',
      'That still gives it 2 to 3 days before your Friday watering.',
      'I will call you back at 2 PM.',
      'I will give you a call around 3 PM to go over billing.',
      'We will call you at 2 PM about your Thursday appointment.',
      'Our office closes at 5 PM.',
      'Our office closes Thursday at 5 PM.',
      'Please start watering Thursday at 2 PM.',
      'I can email the estimate Thursday at 2 PM.',
      'Good morning! Sending that estimate later this afternoon.',
      'Great, thank you!',
      '👍',
    ];
    for (const body of cases) {
      expect(manualSmsPromisesTimeForDate(body, '2026-12-10', '2026-12-07T14:00:00Z')).toBe(false);
    }
    // Call-ahead tied to an arrival or separate arrival promise still protects the visit
    expect(manualSmsPromisesTimeForDate("We'll call you before arrival Thursday between 1 and 3 PM.", '2026-12-10', '2026-12-07T14:00:00Z')).toBe(true);
    expect(manualSmsPromisesTimeForDate("We'll be at your house Thursday at 2 PM. I'll call you when I'm outside.", '2026-12-10', '2026-12-07T14:00:00Z')).toBe(true);
    expect(manualSmsPromisesTimeForDate("I'll call you when I'm outside your house Thursday at 2 PM.", '2026-12-10', '2026-12-07T14:00:00Z')).toBe(true);
    expect(manualSmsPromisesTimeForDate("I will call you at 2 PM when I arrive on Thursday.", '2026-12-10', '2026-12-07T14:00:00Z')).toBe(true);
    expect(manualSmsPromisesTimeForDate("Our office closes at 5 but we'll be there Thursday at 2 PM.", '2026-12-10', '2026-12-07T14:00:00Z')).toBe(true);
    expect(manualSmsPromisesTimeForDate('Our office closes at 5 PM and your technician will arrive Thursday at 2 PM.', '2026-12-10', '2026-12-07T14:00:00Z')).toBe(true);
    expect(manualSmsPromisesTimeForDate("We'll arrive Thursday at 2 PM and call you at noon.", '2026-12-10', '2026-12-07T14:00:00Z')).toBe(true);
    // Immediate arrival ("on my way") locks the send date ONLY, not next week's visit
    expect(manualSmsPromisesTimeForDate("I'm on my way and will be there at 2 PM.", '2026-12-07', '2026-12-07T17:00:00Z')).toBe(true);
    expect(manualSmsPromisesTimeForDate("I'm on my way and will be there at 2 PM.", '2026-12-14', '2026-12-07T17:00:00Z')).toBe(false);
    expect(manualSmsPromisesTimeForDate("Your visit is Thursday; I'll call you back at 2 PM.", '2026-12-10', '2026-12-07T14:00:00Z')).toBe(false);
    expect(EXCLUDED_SMS_STATUSES).toEqual(expect.arrayContaining(['canceled', 'cancelled']));
  });

  test('loadManualSmsTimePromiseIds uses scheduled_for for pending rows and created_at for delivered rows, and fails CLOSED on DB error', async () => {
    const captured = { whereNotIn: [], whereRaw: [], selectCount: 0 };
    const makeConn = (rows, fail = false) => () => {
      const q = {
        whereIn: () => q,
        where: () => q,
        whereNotIn: (col, vals) => { captured.whereNotIn.push([col, vals]); return q; },
        whereNotNull: () => q,
        whereRaw: (sql) => { captured.whereRaw.push(sql); return q; },
        select: async () => {
          captured.selectCount += 1;
          if (fail) throw new Error('sms_log unavailable');
          return rows;
        },
      };
      return q;
    };

    const visits = [
      { id: 'v1', customer_id: 'c1' },
      { id: 'v2', customer_id: 'c2' },
      { id: 'v3', customer_id: 'c3' },
      { id: 'v4', customer_id: 'c4' },
      { id: 'v5', customer_id: 'c5' },
    ];
    const locked = await loadManualSmsTimePromiseIds(
      makeConn([
        { customer_id: 'c1', status: 'delivered', message_body: 'We moved your visit to Thursday, December 10, between 12:00 PM and 2:00 PM.', created_at: '2026-12-02T13:00:00Z', scheduled_for: null },
        { customer_id: 'c2', status: 'delivered', message_body: 'Thanks!', created_at: '2026-12-05T13:00:00Z', scheduled_for: null },
        { customer_id: 'c3', status: 'scheduled', message_body: 'See you tomorrow between 9 and 11 AM.', created_at: '2026-12-07T20:00:00Z', scheduled_for: '2026-12-09T13:00:00Z' },
        { customer_id: 'c4', status: 'sending', message_body: 'See you tomorrow between 9 and 11 AM.', created_at: '2026-12-07T20:00:00Z', scheduled_for: '2026-12-09T13:00:00Z' },
        // Completed scheduled SMS: markScheduledSmsSent updated created_at to actual delivery (Dec 9), while scheduled_for remained Dec 8
        { customer_id: 'c5', status: 'sent', message_body: 'See you tomorrow between 9 and 11 AM.', created_at: '2026-12-09T14:00:00Z', scheduled_for: '2026-12-08T14:00:00Z' },
      ]),
      visits,
      '2026-12-10',
      new Date('2026-12-08T09:40:00Z'),
    );
    expect([...locked].sort()).toEqual(['v1', 'v3', 'v4', 'v5']);
    expect(captured.selectCount).toBe(1);
    expect(captured.whereNotIn).toContainEqual(['status', EXCLUDED_SMS_STATUSES]);
    expect(EXCLUDED_SMS_STATUSES).not.toContain('scheduled');
    expect(captured.whereRaw.some((s) => s.includes("rain_out_pick%"))).toBe(true);
    expect(captured.whereRaw.some((s) => s.includes('human_authored'))).toBe(true);

    const closed = await loadManualSmsTimePromiseIds(makeConn([], true), visits, '2026-12-10', new Date('2026-12-08T09:40:00Z'));
    expect([...closed].sort()).toEqual(['v1', 'v2', 'v3', 'v4', 'v5']);
  });
});

describe('2. Shared suppressed_by_sibling 24h-reminder helper (same-bucket deliverable owner)', () => {
  const slot = '2026-12-10T13:00:00.000Z';
  const placeholder = {
    scheduled_service_id: 'svc-sub', customer_id: 'cust-co', appointment_time: slot,
    reminder_24h_sent: true, suppressed_by_sibling: true,
  };
  const targetSvc = {
    id: 'svc-sub', status: 'pending', technician_id: 'tech-1', property_id: 'prop-A',
    service_address_line1: '100 Main St', service_address_line2: null, service_address_zip: '34219',
  };

  const makeConn = ({ firstRows = [placeholder], owners = [], services = [targetSvc], log = null }) => {
    let arCalls = 0;
    return (table) => {
      const whereIns = [];
      const q = {
        whereIn: (col, vals) => { whereIns.push([col, vals]); return q; },
        where: () => q,
        select: async () => {
          if (table === 'scheduled_services') {
            if (log) log.svcWhereIn.push(...whereIns);
            return services;
          }
          arCalls += 1;
          if (arCalls > 1 && log) log.ownerWhereIn.push(...whereIns);
          return arCalls === 1 ? firstRows : owners;
        },
      };
      return q;
    };
  };

  test('unfreezes when active same-bucket owner has not sent, freezes when owner sent, and scopes owner+service queries to the requested slot', async () => {
    const ownerSvc = { ...targetSvc, id: 'svc-owner', status: 'confirmed' };
    const unsentOwner = {
      scheduled_service_id: 'svc-owner', customer_id: 'cust-co', appointment_time: slot,
      reminder_24h_sent: false, cancelled: false, windows_preclosed: false,
    };
    const historicalOwner = {
      scheduled_service_id: 'svc-old', customer_id: 'cust-co', appointment_time: '2026-01-10T13:00:00.000Z',
      reminder_24h_sent: true, cancelled: false, windows_preclosed: false,
    };
    const log = { ownerWhereIn: [], svcWhereIn: [] };
    const unsent = await loadSentReminder24hIds(
      makeConn({ owners: [unsentOwner, historicalOwner], services: [targetSvc, ownerSvc], log }),
      ['svc-sub'],
    );
    expect(unsent.has('svc-sub')).toBe(false);
    expect(log.ownerWhereIn).toContainEqual(['appointment_time', [slot]]);
    expect(log.svcWhereIn[0][1]).not.toContain('svc-old');

    const sent = await loadSentReminder24hIds(
      makeConn({ owners: [{ ...unsentOwner, reminder_24h_sent: true }], services: [targetSvc, ownerSvc] }),
      ['svc-sub'],
    );
    expect(sent.has('svc-sub')).toBe(true);
  });

  test('fails closed on orphan, cancelled owner, different property, different tech, or terminal owner service', async () => {
    const baseOwner = {
      scheduled_service_id: 'svc-owner', customer_id: 'cust-co', appointment_time: slot,
      reminder_24h_sent: false, cancelled: false, windows_preclosed: false,
    };
    const sameSvc = { ...targetSvc, id: 'svc-owner', status: 'confirmed' };

    // Orphan (no owner row) on timed sibling fails closed
    expect((await loadSentReminder24hIds(makeConn({ owners: [] }), ['svc-sub'])).has('svc-sub')).toBe(true);
    // Windowless pre-closed placeholder (windows_preclosed=true, suppressed_by_sibling=true, reminder_24h_sent=true, no owner) stays eligible (NOT frozen)
    expect((await loadSentReminder24hIds(
      makeConn({ firstRows: [{ ...placeholder, windows_preclosed: true }], owners: [] }),
      ['svc-sub'],
    )).has('svc-sub')).toBe(false);
    // Cancelled reminder owner
    expect((await loadSentReminder24hIds(
      makeConn({ owners: [{ ...baseOwner, cancelled: true }], services: [targetSvc, sameSvc] }),
      ['svc-sub'],
    )).has('svc-sub')).toBe(true);
    // Different property_id at same customer + time
    expect((await loadSentReminder24hIds(
      makeConn({ owners: [baseOwner], services: [targetSvc, { ...sameSvc, property_id: 'prop-B' }] }),
      ['svc-sub'],
    )).has('svc-sub')).toBe(true);
    // Different technician_id at same customer + time
    expect((await loadSentReminder24hIds(
      makeConn({ owners: [baseOwner], services: [targetSvc, { ...sameSvc, technician_id: 'tech-2' }] }),
      ['svc-sub'],
    )).has('svc-sub')).toBe(true);
    // Owner linked to a terminal/cancelled service
    expect((await loadSentReminder24hIds(
      makeConn({ owners: [baseOwner], services: [targetSvc, { ...sameSvc, status: 'cancelled' }] }),
      ['svc-sub'],
    )).has('svc-sub')).toBe(true);
    // Owner visit currently on visit-hold cannot deliver reminders -> fails closed (frozen)
    const prevHoldGate = process.env.GATE_VISIT_HOLD;
    process.env.GATE_VISIT_HOLD = 'true';
    try {
      expect((await loadSentReminder24hIds(
        makeConn({ owners: [baseOwner], services: [targetSvc, { ...sameSvc, held_at: '2026-12-08T00:00:00Z' }] }),
        ['svc-sub'],
      )).has('svc-sub')).toBe(true);
    } finally {
      if (prevHoldGate === undefined) delete process.env.GATE_VISIT_HOLD;
      else process.env.GATE_VISIT_HOLD = prevHoldGate;
    }
  });

  test('preloadRecheckSets batches reminder + manual-SMS + proofreader-hold reads once per apply transaction', async () => {
    const loadReminder24hSent = jest.fn(async () => new Set());
    const loadManualSmsTimePromiseIds = jest.fn(async () => new Set(['m2']));
    const loadProofreaderHoldIds = jest.fn(async () => new Set(['m3']));
    const trx = (table) => ({
      whereIn: () => ({
        select: async () => (table === 'scheduled_services'
          ? [{ id: 'm1', customer_id: 'c1', window_start: '09:00:00' }, { id: 'm2', customer_id: 'c2', window_start: '10:00:00' }, { id: 'm3', customer_id: 'c3', window_start: '11:00:00' }]
          : []),
      }),
    });
    const pre = await applyInternals.preloadRecheckSets(
      trx,
      { loadReminder24hSent, loadManualSmsTimePromiseIds, loadProofreaderHoldIds, now: () => new Date('2026-12-08T09:40:00Z') },
      { moveIds: ['m1', 'm2', 'm3'], dateStr: '2026-12-10' },
    );
    expect(loadReminder24hSent).toHaveBeenCalledTimes(1);
    expect(loadManualSmsTimePromiseIds).toHaveBeenCalledTimes(1);
    expect(loadProofreaderHoldIds).toHaveBeenCalledTimes(1);
    expect(loadProofreaderHoldIds).toHaveBeenCalledWith(trx, expect.arrayContaining([expect.objectContaining({ id: 'm3', window_start: '11:00:00' })]), '2026-12-10', { throwOnError: true });
    expect(pre.manualSmsLocked.has('m2')).toBe(true);
    expect(pre.proofreaderHeld.has('m3')).toBe(true);
  });
});
