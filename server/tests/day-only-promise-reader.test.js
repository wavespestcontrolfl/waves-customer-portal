// GATE_DAY_ONLY_PROMISE part A (owner 2026-11-05 "D2 a"): the no-show detector's promise reader learns an explicit
// day-only marker (metadata.promise_level 'day'), and auto-dispatch/told-visits.js turns it into a promise LEVEL:
// 'none' / 'day' / 'hour' (unknown window = 'hour', fail closed) plus an anyPromise "told anything" set.
// The detector runs for real over a fake knex; only the rows are fed in. Synthetic ids only.
const detector = require('../services/no-show-detector');
const { loadToldVisitIds, loadPromiseLevels, loadPromiseFacts } = require('../services/auto-dispatch/told-visits');

const NOW = new Date('2026-11-10T09:00:00Z');
const SLOT = Date.parse('2026-11-12T14:00:00Z');

/** A knex-shaped fake: messaging rows, email interaction rows and scheduled_services members; every other read is empty. */
function fakeConn({ messages = [], emails = [], directEmails = [], groupedEmails = [], members = [], failOn = null } = {}) {
  const wheres = [];
  const conn = (table) => {
    const filters = [];
    const chain = {};
    for (const m of ['join', 'leftJoin', 'whereRaw', 'whereBetween', 'whereNull', 'whereNotNull', 'where', 'distinct', 'orWhere']) {
      chain[m] = (...args) => { if (table === 'messaging_audit_log as a' && m === 'whereRaw') wheres.push(args); return chain; };
    }
    chain.whereIn = (col, values) => { filters.push([col, (Array.isArray(values) ? values : []).map(String)]); return chain; };
    chain.select = async () => {
      if (failOn === table) throw new Error(`read failed: ${table}`);
      if (table === 'messaging_audit_log as a') return messages;
      if (table === 'customer_interactions as ci') return emails;
      if (table === 'email_messages') return directEmails;
      if (table === 'email_messages as em') return groupedEmails;
      if (table === 'scheduled_services') return members.filter((r) => filters.every(([col, vals]) => r[col] != null && vals.includes(String(r[col]))));
      return [];
    };
    return chain;
  };
  conn.raw = (sql, bindings) => ({ sql, bindings });
  conn.isTransaction = true;
  conn.wheres = wheres;
  return conn;
}

const msg = (visit, over = {}) => ({
  id: over.id || 1, appointment_id: visit, purpose: 'appointment_confirmation', sent_at: '2026-11-09T14:00:00Z',
  metadata: { rendered_slot_ms: SLOT, ...(over.metadata || {}) }, ...(over.row || {}),
});
const dayMsg = (visit, over = {}) => msg(visit, { id: 2, ...over, metadata: { promise_level: 'day', rendered_slot_ms: undefined, ...(over.metadata || {}) } });
const stop = (id) => ({ id, visit_id: 'v1', status: 'pending' });

describe('the promise reader', () => {
  test('a day-marked row yields level day and a null start_at', async () => {
    const events = await detector.loadPromiseEvents(fakeConn({ messages: [dayMsg('s1')] }), ['s1'], { now: NOW });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ visit_id: 's1', start_at: null, level: 'day', source: 'message' });
  });

  test('a day-marked email interaction row yields level day too', async () => {
    const emails = [{ id: 7, metadata: { scheduled_service_id: 's1', event_type: 'appointment.confirmation', promise_level: 'day' }, created_at: '2026-11-09T15:00:00Z' }];
    const events = await detector.loadPromiseEvents(fakeConn({ emails }), ['s1'], { now: NOW });
    expect(events[0]).toMatchObject({ visit_id: 's1', start_at: null, level: 'day', source: 'email' });
  });

  test('an unmarked row keeps its exact event shape: no level key', async () => {
    const events = await detector.loadPromiseEvents(fakeConn({ messages: [msg('s1')] }), ['s1'], { now: NOW });
    expect(events[0]).not.toHaveProperty('level');
    expect(events[0].start_at).toBe(new Date(SLOT).toISOString());
    const legacy = await detector.loadPromiseEvents(fakeConn({ messages: [msg('s1', { metadata: { rendered_slot_ms: undefined } })] }), ['s1'], { now: NOW });
    expect(legacy[0]).not.toHaveProperty('level');
    expect(legacy[0].start_at).toBeNull();
  });

  test('the messaging read fetches a purpose appointment row that carries only the day marker', async () => {
    const conn = fakeConn();
    await detector.loadPromiseEvents(conn, ['s1'], { now: NOW });
    const [sql] = conn.wheres.find(([text]) => String(text).includes("a.purpose = 'appointment'"));
    expect(sql).toContain("a.metadata->>'promise_level' = 'day'");
    // The existing predicates stay.
    expect(sql).toContain("a.metadata->>'rendered_slot_ms' IS NOT NULL");
    expect(sql).toContain("LIKE 'rain_out_moved%'");
  });

  test('a day promise newer than a known window is the latest promise (it supersedes the older window)', () => {
    const known = { visit_id: 's1', start_at: new Date(SLOT).toISOString(), communicated_at: '2026-11-08T12:00:00Z', source: 'message' };
    const day = { visit_id: 's1', start_at: null, level: 'day', communicated_at: '2026-11-09T12:00:00Z', source: 'message' };
    expect(detector.latestPromises([known, day], NOW).get('s1')).toBe(day);
    expect(detector.latestPromises([day, known], NOW).get('s1')).toBe(day);
  });

  test('a tie between a known window and a day promise keeps the known window', () => {
    const at = '2026-11-09T12:00:00Z';
    const known = { visit_id: 's1', start_at: new Date(SLOT).toISOString(), communicated_at: at, source: 'message' };
    const day = { visit_id: 's1', start_at: null, level: 'day', communicated_at: at, source: 'email' };
    expect(detector.latestPromises([day, known], NOW).get('s1')).toBe(known);
    expect(detector.latestPromises([known, day], NOW).get('s1')).toBe(known);
  });

  test('stopPromise with a day promise newest returns it', () => {
    const members = [{ id: 's1', status: 'pending' }, { id: 's2', status: 'pending' }];
    const known = { visit_id: 's1', start_at: new Date(SLOT).toISOString(), communicated_at: '2026-11-08T12:00:00Z', source: 'message' };
    const day = { visit_id: 's2', start_at: null, level: 'day', communicated_at: '2026-11-09T12:00:00Z', source: 'message' };
    expect(detector.stopPromise(members, detector.byVisit([known, day]), NOW)).toBe(day);
  });
});

describe('loadPromiseLevels', () => {
  const levels = async (conn, ids = ['s1']) => Object.fromEntries(await loadPromiseLevels(conn, ids, NOW));

  test('no promise at all: none', async () => {
    expect(await levels(fakeConn())).toEqual({ s1: 'none' });
  });

  test('a known slot: hour', async () => {
    expect(await levels(fakeConn({ messages: [msg('s1')] }))).toEqual({ s1: 'hour' });
  });

  test('an explicit day marker with no slot: day', async () => {
    expect(await levels(fakeConn({ messages: [dayMsg('s1')] }))).toEqual({ s1: 'day' });
  });

  test('an unknown window WITHOUT the day marker counts as hour (fail closed)', async () => {
    const legacy = msg('s1', { purpose: 'appointment', metadata: { rendered_slot_ms: undefined, original_message_type: 'reschedule_series_confirmation' } });
    expect(await levels(fakeConn({ messages: [legacy] }))).toEqual({ s1: 'hour' });
  });

  test('the latest promise decides: a later day notice beats an older hour; a later hour beats an older day', async () => {
    const olderHour = msg('s1', { id: 1, row: { sent_at: '2026-11-08T12:00:00Z' } });
    const newerDay = dayMsg('s1', { row: { sent_at: '2026-11-09T12:00:00Z' } });
    expect(await levels(fakeConn({ messages: [olderHour, newerDay] }))).toEqual({ s1: 'day' });
    const olderDay = dayMsg('s1', { row: { sent_at: '2026-11-08T12:00:00Z' } });
    const newerHour = msg('s1', { id: 3, row: { sent_at: '2026-11-09T12:00:00Z' } });
    expect(await levels(fakeConn({ messages: [olderDay, newerHour] }))).toEqual({ s1: 'hour' });
  });

  test('stop-wide: a grouped day promise recorded on a sibling is the level of every live member', async () => {
    const conn = fakeConn({
      members: [stop('live'), { id: 'owner', visit_id: 'v1', status: 'cancelled' }],
      messages: [dayMsg('owner', { metadata: { notificationEventKey: 'k1' } })],
    });
    expect(await levels(conn, ['live'])).toEqual({ live: 'day' });
  });

  test('one stop-members read and one promise read for any number of ids', async () => {
    const spy = jest.spyOn(detector, 'loadPromiseEvents');
    await levels(fakeConn({ messages: [msg('s1')] }), ['s1', 's2', 's3']);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  test('no ids: an empty map, nothing read', async () => {
    const spy = jest.spyOn(detector, 'loadPromiseEvents');
    expect((await loadPromiseLevels(fakeConn(), [], NOW)).size).toBe(0);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  test('a failed read throws, so callers fail closed', async () => {
    await expect(loadPromiseLevels(fakeConn({ failOn: 'messaging_audit_log as a' }), ['s1'], NOW)).rejects.toThrow('read failed');
    await expect(loadPromiseLevels(fakeConn({ failOn: 'scheduled_services' }), ['s1'], NOW)).rejects.toThrow('read failed');
  });
});

describe('loadToldVisitIds anyPromise', () => {
  const fixtures = () => fakeConn({
    messages: [msg('hour1'), dayMsg('day1', { id: 5 }),
      msg('unk1', { id: 6, purpose: 'appointment', metadata: { rendered_slot_ms: undefined, original_message_type: 'confirmation' } })],
  });
  const ids = ['hour1', 'day1', 'unk1', 'none1'];

  test('default (false) is today: only a known slot is told', async () => {
    expect([...await loadToldVisitIds(fixtures(), ids, NOW)]).toEqual(['hour1']);
    expect([...await loadToldVisitIds(fixtures(), ids, NOW, { anyPromise: false })]).toEqual(['hour1']);
  });

  test('anyPromise true: a day promise and an unknown window are told too; no promise is not', async () => {
    expect([...await loadToldVisitIds(fixtures(), ids, NOW, { anyPromise: true })].sort()).toEqual(['day1', 'hour1', 'unk1']);
  });

  test('a failed read throws with anyPromise too', async () => {
    await expect(loadToldVisitIds(fakeConn({ failOn: 'messaging_audit_log as a' }), ['s1'], NOW, { anyPromise: true })).rejects.toThrow('read failed');
  });
});

// The day re-plan's 2-hour told shift (owner 2026-11-24) reads the level and the told slot's start from ONE read.
describe('loadPromiseFacts', () => {
  const facts = async (conn, ids = ['s1']) => Object.fromEntries(await loadPromiseFacts(conn, ids, NOW));

  test('a known slot: hour with its start; a day promise, an unknown window and no promise: no start', async () => {
    const out = await facts(fakeConn({ messages: [msg('s1')] }));
    expect(out.s1.level).toBe('hour');
    expect(out.s1.start).toBeInstanceOf(Date);
    expect(await facts(fakeConn({ messages: [dayMsg('s1')] }))).toEqual({ s1: { level: 'day', start: null } });
    const legacy = msg('s1', { purpose: 'appointment', metadata: { rendered_slot_ms: undefined, original_message_type: 'reschedule_series_confirmation' } });
    expect(await facts(fakeConn({ messages: [legacy] }))).toEqual({ s1: { level: 'hour', start: null } });
    expect(await facts(fakeConn())).toEqual({ s1: { level: 'none', start: null } });
  });

  test('loadPromiseLevels is its level, from the same single read', async () => {
    const spy = jest.spyOn(detector, 'loadPromiseEvents');
    const conn = fakeConn({ messages: [msg('s1')] });
    expect(Object.fromEntries(await loadPromiseLevels(conn, ['s1'], NOW))).toEqual({ s1: 'hour' });
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
  // Owner 2026-11-24 "fix": an hour told for ANOTHER date (a no-show, then an office move with no text) is not an hour
  // for the visit's new date. SLOT is 2026-11-12 09:00 ET.
  describe('an hour told for another date', () => {
    const row = (date, over = {}) => ({ id: 's1', visit_id: null, status: 'pending', scheduled_date: date, ...over });

    test('a slot on the visit date stays hour with its start', async () => {
      const out = await facts(fakeConn({ messages: [msg('s1')], members: [row('2026-11-12')] }));
      expect(out.s1.level).toBe('hour');
      expect(out.s1.start).toEqual(new Date(SLOT));
    });

    test('a slot on an older date reads as none, with no start', async () => {
      expect(await facts(fakeConn({ messages: [msg('s1')], members: [row('2026-11-23')] }))).toEqual({ s1: { level: 'none', start: null } });
      expect(Object.fromEntries(await loadPromiseLevels(fakeConn({ messages: [msg('s1')], members: [row('2026-11-23')] }), ['s1'], NOW))).toEqual({ s1: 'none' });
    });

    test('a pg Date value for the visit date is read as its calendar day', async () => {
      const out = await facts(fakeConn({ messages: [msg('s1')], members: [row(new Date('2026-11-12T00:00:00Z'))] }));
      expect(out.s1.level).toBe('hour');
    });

    test('an unknown visit date, or an unknown window, keeps hour (fail closed)', async () => {
      expect((await facts(fakeConn({ messages: [msg('s1')] }))).s1.level).toBe('hour');
      expect((await facts(fakeConn({ messages: [msg('s1')], members: [row(null)] }))).s1.level).toBe('hour');
      expect((await facts(fakeConn({ messages: [msg('s1')], members: [row('not a date')] }))).s1.level).toBe('hour');
      expect((await facts(fakeConn({ messages: [msg('s1')], members: [row(new Date('invalid'))] }))).s1.level).toBe('hour');
      const legacy = msg('s1', { purpose: 'appointment', metadata: { rendered_slot_ms: undefined, original_message_type: 'reschedule_series_confirmation' } });
      expect(await facts(fakeConn({ messages: [legacy], members: [row('2026-11-23')] }))).toEqual({ s1: { level: 'hour', start: null } });
    });

    test('a day promise is untouched by the date check', async () => {
      expect(await facts(fakeConn({ messages: [dayMsg('s1')], members: [row('2026-11-23')] }))).toEqual({ s1: { level: 'day', start: null } });
    });

    test('a grouped stop: a sibling\'s current-date hour still stands over a member\'s old-date one (codex P1)', async () => {
      const NEW_SLOT = Date.parse('2026-11-23T14:00:00Z');
      const members = [
        { id: 's1', visit_id: 'v1', status: 'pending', scheduled_date: '2026-11-23' },
        { id: 's2', visit_id: 'v1', status: 'pending', scheduled_date: '2026-11-23' },
      ];
      const messages = [msg('s1'), msg('s2', { id: 3, metadata: { rendered_slot_ms: NEW_SLOT } })];
      const out = await facts(fakeConn({ messages, members }), ['s1', 's2']);
      expect(out.s1).toEqual({ level: 'hour', start: new Date(NEW_SLOT), firstStart: new Date(NEW_SLOT) });
      expect(out.s2).toEqual({ level: 'hour', start: new Date(NEW_SLOT), firstStart: new Date(NEW_SLOT) });
      const onlyOld = await facts(fakeConn({ messages: [msg('s1')], members }), ['s1', 's2']);
      expect(onlyOld).toEqual({ s1: { level: 'none', start: null }, s2: { level: 'none', start: null } });
    });

    test('a newer off-date notice still replaces an older on-date one: nothing revives (codex P1)', async () => {
      // Told Nov 12 at 9 on Nov 9, then Nov 13 at 11 on Nov 9 later; the visit was then moved back to Nov 12 with no text.
      const later = msg('s1', { id: 4, metadata: { rendered_slot_ms: Date.parse('2026-11-13T16:00:00Z') }, row: { sent_at: '2026-11-09T18:00:00Z' } });
      const out = await facts(fakeConn({ messages: [msg('s1'), later], members: [row('2026-11-12')] }));
      expect(out.s1).toEqual({ level: 'none', start: null });
    });

    test('a grouped reminder on a cancelled member is judged by the live member\'s date (codex P1)', async () => {
      const members = [
        { id: 's1', visit_id: 'v1', status: 'cancelled', scheduled_date: '2026-11-12' },
        { id: 's2', visit_id: 'v1', status: 'pending', scheduled_date: '2026-11-20' },
      ];
      const grouped = msg('s1', { metadata: { notificationEventKey: 'appointment_reminder_24h:visit:v1' } });
      const out = await facts(fakeConn({ messages: [grouped], members }), ['s2']);
      expect(out.s2).toEqual({ level: 'none', start: null });
      const sameDay = members.map((m) => ({ ...m, scheduled_date: '2026-11-12' }));
      expect((await facts(fakeConn({ messages: [grouped], members: sameDay }), ['s2'])).s2).toEqual({ level: 'hour', start: new Date(SLOT), firstStart: new Date(SLOT) });
    });

    test('a pick hand-off still stands when its sibling holds only an old-date hour (codex P1)', async () => {
      const members = [
        { id: 's1', visit_id: 'v1', status: 'pending', scheduled_date: '2026-11-20' },
        { id: 's2', visit_id: 'v1', status: 'pending', scheduled_date: '2026-11-20' },
      ];
      const handoff = msg('s1', { id: 5, purpose: 'appointment', metadata: { rendered_slot_ms: undefined, original_message_type: 'rain_out_customer_pick_v1' }, row: { sent_at: '2026-11-09T18:00:00Z' } });
      const out = await facts(fakeConn({ messages: [handoff, msg('s2')], members }), ['s2']);
      expect(out.s2).toEqual({ level: 'hour', start: null });
    });

    test('the raw rule (sameDateOnly false, delayed sends): an old-date hour still reads hour', async () => {
      const levels = await loadPromiseLevels(fakeConn({ messages: [msg('s1')], members: [row('2026-11-23')] }), ['s1'], NOW, { sameDateOnly: false });
      expect(Object.fromEntries(levels)).toEqual({ s1: 'hour' });
    });

    test('an expected date (a delayed body): filters by it, and a visit seen on another date reads hour (codex P1)', async () => {
      const levels = (date, members) => loadPromiseLevels(fakeConn({ messages: [msg('s1')], members }), ['s1'], NOW, { sameDateOnly: date });
      expect(Object.fromEntries(await levels('2026-11-23', [row('2026-11-23')]))).toEqual({ s1: 'none' });
      expect(Object.fromEntries(await levels('2026-11-23', [row('2026-11-24')]))).toEqual({ s1: 'hour' });
      expect(Object.fromEntries(await levels('2026-11-23', [row(null)]))).toEqual({ s1: 'hour' });
    });

    test('loadToldVisitIds drops an old-date hour reminder so a rebooked visit is not falsely frozen', async () => {
      const told = await loadToldVisitIds(fakeConn({ messages: [msg('s1')], members: [row('2026-11-23')] }), ['s1'], NOW);
      expect([...told]).toEqual([]);
      const raw = await loadToldVisitIds(fakeConn({ messages: [msg('s1')], members: [row('2026-11-23')] }), ['s1'], NOW, { sameDateOnly: false });
      expect([...raw]).toEqual(['s1']);
    });
  });

  describe('loadToldVisitIds stale dates and 72h day-only lock', () => {
    const decNow = new Date('2026-12-02T09:10:00Z');
    const row = (date, over = {}) => ({ id: 's1', visit_id: null, status: 'confirmed', scheduled_date: date, ...over });

    test('stale off-date 24h reminder does not freeze a rebooked visit; same-date does', async () => {
      const m = msg('s1', {
        row: { purpose: 'appointment_reminder_24h', sent_at: '2026-11-19T18:45:00Z' },
        metadata: { rendered_slot_ms: Date.parse('2026-11-20T19:00:00Z') },
      });
      expect([...await loadToldVisitIds(fakeConn({ messages: [m], members: [row('2026-12-06')] }), ['s1'], decNow)]).toEqual([]);
      expect([...await loadToldVisitIds(fakeConn({ messages: [m], members: [row('2026-11-20')] }), ['s1'], decNow)]).toEqual(['s1']);
    });

    test('delivered 72h day-only reminder for current date freezes even with anyPromise false', async () => {
      const m = dayMsg('s1', {
        row: { purpose: 'appointment_reminder_72h', sent_at: '2026-11-30T13:45:00Z' },
      });
      expect([...await loadToldVisitIds(fakeConn({ messages: [m], members: [row('2026-12-03')] }), ['s1'], decNow, { anyPromise: false })]).toEqual(['s1']);
    });

    test('stale 72h day-only reminder (>4 days before new rebooked date) does not freeze', async () => {
      const m = dayMsg('s1', {
        row: { purpose: 'appointment_reminder_72h', sent_at: '2026-11-17T13:45:00Z' },
      });
      expect([...await loadToldVisitIds(fakeConn({ messages: [m], members: [row('2026-12-06')] }), ['s1'], decNow)]).toEqual([]);
      expect([...await loadToldVisitIds(fakeConn({ messages: [m], members: [row('2026-12-06')] }), ['s1'], decNow, { anyPromise: true })]).toEqual([]);
    });

    test('pre-72h day-only confirmation still stays movable when anyPromise is false (W20)', async () => {
      const m = dayMsg('s1', {
        row: { purpose: 'appointment_confirmation', sent_at: '2026-11-30T13:45:00Z' },
      });
      expect([...await loadToldVisitIds(fakeConn({ messages: [m], members: [row('2026-12-03')] }), ['s1'], decNow, { anyPromise: false })]).toEqual([]);
    });

    test('72h day-only reminder with missing or unreadable scheduled_date fails closed', async () => {
      const m = dayMsg('s1', {
        row: { purpose: 'appointment_reminder_72h', sent_at: '2026-11-30T13:45:00Z' },
      });
      expect([...await loadToldVisitIds(fakeConn({ messages: [m], members: [row(null)] }), ['s1'], decNow)]).toEqual(['s1']);
      expect([...await loadToldVisitIds(fakeConn({ messages: [m], members: [row('invalid')] }), ['s1'], decNow)]).toEqual(['s1']);
    });

    test('withdrawn 72h promise (pick handoff) does not freeze', async () => {
      const handoff = msg('s1', {
        row: { purpose: 'appointment', sent_at: '2026-12-01T13:45:00Z' },
        metadata: { rendered_slot_ms: undefined, original_message_type: 'rain_out_customer_pick_v1' },
      });
      expect([...await loadToldVisitIds(fakeConn({ messages: [handoff], members: [row('2026-12-03')] }), ['s1'], decNow)]).toEqual([]);
    });

    test('grouped stop: stale off-date member promise ignored while sibling current-date 72h day-only freezes whole stop', async () => {
      const members = [
        { id: 's1', visit_id: 'v1', status: 'pending', scheduled_date: '2026-12-03' },
        { id: 's2', visit_id: 'v1', status: 'pending', scheduled_date: '2026-12-03' },
      ];
      const stale = msg('s1', {
        id: 10,
        row: { purpose: 'appointment_reminder_24h', sent_at: '2026-11-19T18:45:00Z' },
        metadata: { rendered_slot_ms: Date.parse('2026-11-20T19:00:00Z') },
      });
      const current72h = dayMsg('s2', {
        id: 11,
        row: { purpose: 'appointment_reminder_72h', sent_at: '2026-11-30T13:45:00Z' },
      });
      const told = await loadToldVisitIds(fakeConn({ messages: [stale, current72h], members }), ['s1', 's2'], decNow, { anyPromise: false });
      expect([...told].sort()).toEqual(['s1', 's2']);
    });

    test('72h day-only reminder with promised_date freezes exact date and does not freeze a 1-day rebook', async () => {
      const m = dayMsg('s1', {
        row: { purpose: 'appointment_reminder_72h', sent_at: '2026-11-30T13:45:00Z' },
        metadata: { promised_date: '2026-12-03' },
      });
      expect([...await loadToldVisitIds(fakeConn({ messages: [m], members: [row('2026-12-03')] }), ['s1'], decNow)]).toEqual(['s1']);
      expect([...await loadToldVisitIds(fakeConn({ messages: [m], members: [row('2026-12-04')] }), ['s1'], decNow)]).toEqual([]);
    });

    test('72h day-only reminder with guard_slot_ms only freezes exact ET date and does not freeze a 1-day rebook', async () => {
      const m = dayMsg('s1', {
        row: { purpose: 'appointment_reminder_72h', sent_at: '2026-11-30T13:45:00Z' },
        metadata: { guard_slot_ms: Date.parse('2026-12-03T14:00:00Z') },
      });
      expect([...await loadToldVisitIds(fakeConn({ messages: [m], members: [row('2026-12-03')] }), ['s1'], decNow)]).toEqual(['s1']);
      expect([...await loadToldVisitIds(fakeConn({ messages: [m], members: [row('2026-12-04')] }), ['s1'], decNow)]).toEqual([]);
    });

    test('unmarked legacy slotless 72h reminder (no promise_level day) stays governed by anyPromise', async () => {
      const legacy = msg('s1', {
        row: { purpose: 'appointment_reminder_72h', sent_at: '2026-11-30T13:45:00Z' },
        metadata: { rendered_slot_ms: undefined },
      });
      expect([...await loadToldVisitIds(fakeConn({ messages: [legacy], members: [row('2026-12-03')] }), ['s1'], decNow, { anyPromise: false })]).toEqual([]);
      expect([...await loadToldVisitIds(fakeConn({ messages: [legacy], members: [row('2026-12-03')] }), ['s1'], decNow, { anyPromise: true })]).toEqual(['s1']);
    });

    test('grouped stop keeps 72h lock when another member later receives an individual day-only confirmation', async () => {
      const members = [
        { id: 's1', visit_id: 'v1', status: 'pending', scheduled_date: '2026-12-03' },
        { id: 's2', visit_id: 'v1', status: 'pending', scheduled_date: '2026-12-03' },
      ];
      const rem72 = dayMsg('s1', {
        id: 20,
        row: { purpose: 'appointment_reminder_72h', sent_at: '2026-11-30T13:45:00Z' },
        metadata: { promised_date: '2026-12-03' },
      });
      const laterConf = dayMsg('s2', {
        id: 21,
        row: { purpose: 'appointment_confirmation', sent_at: '2026-12-01T14:00:00Z' },
      });
      const told = await loadToldVisitIds(fakeConn({ messages: [rem72, laterConf], members }), ['s1', 's2'], decNow, { anyPromise: false });
      expect([...told].sort()).toEqual(['s1', 's2']);
    });

    test('direct and grouped email fallbacks (missing interaction row) preserve 72h tier and promised_date', async () => {
      const directRow = { id: 'em1', sent_at: '2026-11-30T13:45:00Z', visit_id: 's1', slot_ms: 'day-2026-12-03', tier: 'appointment_reminder_72h', stop_wide: false };
      expect([...await loadToldVisitIds(fakeConn({ directEmails: [directRow], members: [row('2026-12-03')] }), ['s1'], decNow, { anyPromise: false })]).toEqual(['s1']);
      expect([...await loadToldVisitIds(fakeConn({ directEmails: [directRow], members: [row('2026-12-04')] }), ['s1'], decNow, { anyPromise: false })]).toEqual([]);

      const groupedMembers = [
        { id: 's1', visit_id: 'v1', status: 'pending', scheduled_date: '2026-12-03' },
        { id: 's2', visit_id: 'v1', status: 'pending', scheduled_date: '2026-12-03' },
      ];
      const groupedRow = { id: 'em2', sent_at: '2026-11-30T13:45:00Z', visit_id: 's1', stop_id: 'v1', tier: 'appointment.reminder_72h', occurrence: '2026-12-03', day_only: true };
      const told = await loadToldVisitIds(fakeConn({ groupedEmails: [groupedRow], members: groupedMembers }), ['s1', 's2'], decNow, { anyPromise: false });
      expect([...told].sort()).toEqual(['s1', 's2']);
      const rebooked = groupedMembers.map((m) => ({ ...m, scheduled_date: '2026-12-04' }));
      expect([...await loadToldVisitIds(fakeConn({ groupedEmails: [groupedRow], members: rebooked }), ['s1', 's2'], decNow, { anyPromise: false })]).toEqual([]);
    });

    test('email interaction lacking promised_date or promise_level merges day level and exact date from matching email key', async () => {
      const sentAt = '2026-11-30T13:45:00Z';
      const ciWithLevel = { id: 30, metadata: { scheduled_service_id: 's1', event_type: 'appointment.reminder_72h', promise_level: 'day', guard_slot_ms: '' }, created_at: sentAt };
      const ciNoLevel = { id: 31, metadata: { scheduled_service_id: 's1', event_type: 'appointment.reminder_72h' }, created_at: sentAt };
      const emRow = { id: 'em3', sent_at: sentAt, visit_id: 's1', slot_ms: 'day-2026-12-03', tier: 'appointment_reminder_72h', stop_wide: false };
      for (const ciRow of [ciWithLevel, ciNoLevel]) {
        expect([...await loadToldVisitIds(fakeConn({ emails: [ciRow], directEmails: [emRow], members: [row('2026-12-03')] }), ['s1'], decNow)]).toEqual(['s1']);
        expect([...await loadToldVisitIds(fakeConn({ emails: [ciRow], directEmails: [emRow], members: [row('2026-12-04')] }), ['s1'], decNow)]).toEqual([]);
      }
    });

    test('invalid calendar promised_date fails closed and two linked emails at same send time match by email_message_id', async () => {
      const badDate = dayMsg('s1', {
        row: { purpose: 'appointment_reminder_72h', sent_at: '2026-11-30T13:45:00Z' },
        metadata: { promised_date: '2026-11-31' },
      });
      expect([...await loadToldVisitIds(fakeConn({ messages: [badDate], members: [row('2026-12-10')] }), ['s1'], decNow)]).toEqual(['s1']);

      const sentAt = '2026-11-30T13:45:00Z';
      const ci = { id: 32, metadata: { scheduled_service_id: 's1', event_type: 'appointment.reminder_72h', promise_level: 'day', email_message_id: 'em-a' }, created_at: sentAt };
      const emA = { id: 'em-a', sent_at: sentAt, visit_id: 's1', slot_ms: 'day-2026-12-03', tier: 'appointment_reminder_72h', stop_wide: false };
      const emB = { id: 'em-b', sent_at: sentAt, visit_id: 's1', slot_ms: 'day-2026-12-04', tier: 'appointment_reminder_72h', stop_wide: false };
      expect([...await loadToldVisitIds(fakeConn({ emails: [ci], directEmails: [emA, emB], members: [row('2026-12-03')] }), ['s1'], decNow)]).toEqual(['s1']);
      expect([...await loadToldVisitIds(fakeConn({ emails: [ci], directEmails: [emA, emB], members: [row('2026-12-04')] }), ['s1'], decNow)]).toEqual([]);
    });

    test('malformed email date fails closed and same-timestamp confirmation does not mask 72h lock', async () => {
      const badEmail = { id: 'em-bad', sent_at: '2026-11-30T13:45:00Z', visit_id: 's1', slot_ms: 'day-2026-11-31', tier: 'appointment_reminder_72h', stop_wide: false };
      expect([...await loadToldVisitIds(fakeConn({ directEmails: [badEmail], members: [row('2026-12-10')] }), ['s1'], decNow)]).toEqual(['s1']);

      const sentAt = '2026-11-30T13:45:00Z';
      const confCi = { id: 33, metadata: { scheduled_service_id: 's1', event_type: 'appointment.confirmation' }, created_at: sentAt };
      const rem72Em = { id: 'em-72', sent_at: sentAt, visit_id: 's1', slot_ms: 'day-2026-12-03', tier: 'appointment_reminder_72h', stop_wide: false };
      expect([...await loadToldVisitIds(fakeConn({ emails: [confCi], directEmails: [rem72Em], members: [row('2026-12-03')] }), ['s1'], decNow, { anyPromise: false })]).toEqual(['s1']);
      expect([...await loadToldVisitIds(fakeConn({ emails: [confCi], directEmails: [rem72Em], members: [row('2026-12-04')] }), ['s1'], decNow, { anyPromise: false })]).toEqual([]);
    });

    test('grouped 72h SMS reads promised_date from metadata.notificationEventKey when promised_date and guard_slot_ms are absent', async () => {
      const groupedMembers = [
        { id: 's1', visit_id: 'v1', status: 'pending', scheduled_date: '2026-12-04' },
        { id: 's2', visit_id: 'v1', status: 'pending', scheduled_date: '2026-12-04' },
      ];
      const rem72Sms = dayMsg('s1', {
        id: 34,
        row: { purpose: 'appointment_reminder_72h', sent_at: '2026-11-30T13:45:00Z' },
        metadata: { notificationEventKey: 'v1:reminder_72h:2026-12-03' },
      });
      expect([...await loadToldVisitIds(fakeConn({ messages: [rem72Sms], members: groupedMembers }), ['s1', 's2'], decNow, { anyPromise: false })]).toEqual([]);
      const onDate = groupedMembers.map((m) => ({ ...m, scheduled_date: '2026-12-03' }));
      expect([...await loadToldVisitIds(fakeConn({ messages: [rem72Sms], members: onDate }), ['s1', 's2'], decNow, { anyPromise: false })]).toEqual(['s1', 's2']);
    });
  });
});

describe('readSnapshot: one read-only REPEATABLE READ snapshot per decision (owner 2026-11-24 *snapshot*)', () => {
  const { readSnapshot } = require('../services/auto-dispatch/told-visits');
  const timePromise = require('../services/time-promise');

  test('a base connection opens one read-only repeatable-read transaction and runs every read on it', async () => {
    const trx = { isTransaction: true };
    const base = { transaction: jest.fn(async (fn) => fn(trx)) };
    expect(await readSnapshot(base, async (c) => (c === trx ? 'on-snapshot' : 'elsewhere'))).toBe('on-snapshot');
    expect(base.transaction).toHaveBeenCalledTimes(1);
    expect(base.transaction.mock.calls[0][1]).toEqual({ isolationLevel: 'repeatable read', readOnly: true });
  });

  test('resolvePromises on a base connection opens the snapshot itself', async () => {
    const { resolvePromises } = require('../services/auto-dispatch/told-visits');
    const base = { transaction: jest.fn(async () => { throw new Error('no pool'); }) };
    await expect(resolvePromises(base, ['s1'], NOW)).rejects.toThrow('no pool');
    expect(base.transaction.mock.calls[0][1]).toEqual({ isolationLevel: 'repeatable read', readOnly: true });
  });

  test("a caller's own transaction is used as is (no nested snapshot)", async () => {
    const trx = { isTransaction: true, transaction: jest.fn() };
    expect(await readSnapshot(trx, async (c) => c)).toBe(trx);
    expect(trx.transaction).not.toHaveBeenCalled();
  });

  test('the eligibility decision runs inside the snapshot; a snapshot that cannot open is a failed read', async () => {
    const base = { transaction: jest.fn(async () => { throw new Error('pool exhausted'); }) };
    expect(Object.fromEntries(await timePromise.dayOnlyEligibility(base, ['s1'], NOW))).toEqual({ s1: { eligible: false, level: 'hour', failed: true } });
    expect(base.transaction.mock.calls[0][1]).toEqual({ isolationLevel: 'repeatable read', readOnly: true });
  });

  test('the replay decision runs inside one snapshot; a snapshot that cannot open sends no day-only copy', async () => {
    const base = { transaction: jest.fn(async () => { throw new Error('pool exhausted'); }) };
    const far = new Date(NOW.getTime() + 5 * 24 * 3600 * 1000);
    expect(await timePromise.dayOnlyReplayDecision(base, { id: 's1', startAt: far, now: NOW, reminder24hEnabled: true })).toBe(false);
    expect(base.transaction).toHaveBeenCalledTimes(1);
  });
});

// Owner 2026-11-25 *cap 2* (row 62): the day re-plan caps a told stop at 2 hours after the EARLIEST hour told for the
// date, in the current run of hour notices (earliestToldOnDate).
describe('earliestToldOnDate (cap 2)', () => {
  const { earliestToldOnDate } = require('../services/auto-dispatch/told-visits');
  const at = (iso) => new Date(iso);
  const told = (startIso, sentIso, over = {}) => ({ visit_id: 's1', start_at: startIso ? at(startIso) : null, communicated_at: at(sentIso), ...over });
  const now = at('2026-11-10T12:00:00Z');
  const DAY = '2026-11-12';

  test('told 9 then 11 on the same date: the first is 9', () => {
    const events = [told('2026-11-12T14:00:00Z', '2026-11-05T15:00:00Z'), told('2026-11-12T16:00:00Z', '2026-11-09T15:00:00Z')];
    expect(earliestToldOnDate(events, DAY, now)).toEqual(at('2026-11-12T14:00:00Z'));
  });

  test('an hour told for another date ends the run: only the hours after it count', () => {
    const events = [
      told('2026-11-12T13:00:00Z', '2026-10-01T15:00:00Z'), // 8 AM, an older run
      told('2026-11-14T14:00:00Z', '2026-10-20T15:00:00Z'), // moved to another date
      told('2026-11-12T16:00:00Z', '2026-11-09T15:00:00Z'), // back on the 12th at 11
    ];
    expect(earliestToldOnDate(events, DAY, now)).toEqual(at('2026-11-12T16:00:00Z'));
  });

  test('a day-only notice or a withdrawn time ends the run; an unknown window is skipped', () => {
    const base = told('2026-11-12T14:00:00Z', '2026-11-01T15:00:00Z');
    const last = told('2026-11-12T16:00:00Z', '2026-11-09T15:00:00Z');
    expect(earliestToldOnDate([base, told(null, '2026-11-05T15:00:00Z', { level: 'day' }), last], DAY, now)).toEqual(last.start_at);
    expect(earliestToldOnDate([base, told(null, '2026-11-05T15:00:00Z', { withdrawn: true }), last], DAY, now)).toEqual(last.start_at);
    expect(earliestToldOnDate([base, told(null, '2026-11-05T15:00:00Z'), last], DAY, now)).toEqual(base.start_at);
  });

  test('a notice after `now` does not count; no known slot gives null', () => {
    expect(earliestToldOnDate([told('2026-11-12T13:00:00Z', '2026-11-11T15:00:00Z')], DAY, now)).toBeNull();
    expect(earliestToldOnDate([told(null, '2026-11-05T15:00:00Z')], DAY, now)).toBeNull();
    expect(earliestToldOnDate([], DAY, now)).toBeNull();
  });
});
