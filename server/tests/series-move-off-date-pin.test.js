/**
 * Stale off-date series_move promise tombstones (owner 2026-12-21):
 * - seriesSupersessions attaches `series_after_date` strictly from `occurrence.after.scheduled_date`
 *   when valid YYYY-MM-DD and start_at is null (never slicing ISO timestamps, never array-index fallback).
 * - told-visits onVisitDate / loadPromiseFacts / loadPromiseLevels drop off-date series_move tombstones
 *   AFTER supersession (so pre-move reminders never resurrect on bounce-back), while keeping same-date
 *   and malformed/missing dates fail-closed.
 * - appointment-reminders delayedSendIsStale (`sameDateOnly: false`) stays unchanged (fail-closed).
 * - time-promise loadOfficeToldFields hides off-date series_move tombstones so office view matches
 *   dispatch, while preserving real off-date told hours.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const detector = require('../services/no-show-detector');
const {
  onVisitDate,
  loadPromiseFacts,
  loadPromiseLevels,
} = require('../services/auto-dispatch/told-visits');
const { loadOfficeToldFields } = require('../services/time-promise');

const NOW = new Date('2026-12-21T14:00:00Z');

function readerConn({
  auditMoves = [],
  fallbackMoves = [],
  messages = [],
  members = [],
  stored = [],
} = {}) {
  const seriesCalls = { n: 0 };
  const conn = (table) => {
    const filters = [];
    const chain = {};
    for (const m of ['join', 'leftJoin', 'whereRaw', 'whereBetween', 'whereNull', 'whereNotNull', 'where', 'distinct', 'orWhere']) {
      chain[m] = () => chain;
    }
    chain.whereIn = (col, values) => {
      filters.push([col, (Array.isArray(values) ? values : []).map(String)]);
      return chain;
    };
    if (table === 'series_moves as sm') seriesCalls.n += 1;
    const which = table === 'series_moves as sm' ? seriesCalls.n : 0;
    chain.select = async () => {
      if (table === 'series_moves as sm') return which === 1 ? fallbackMoves : auditMoves;
      if (table === 'messaging_audit_log as a') return messages;
      if (table === 'scheduled_services') {
        if (stored.length && !members.length) return stored;
        return members.filter((r) => filters.every(([col, vals]) => r[col] != null && vals.includes(String(r[col]))));
      }
      return [];
    };
    return chain;
  };
  conn.raw = (sql, bindings) => ({ sql, bindings });
  conn.isTransaction = true;
  return conn;
}

const makeMove = (over = {}) => ({
  id: 'm1',
  anchor_service_id: 'anchor',
  sent_at: '2026-09-18T18:30:03.631Z',
  rows: [
    { id: 'anchor', anchor: true, after: { scheduled_date: '2026-09-28' } },
    { id: 'chris', after: { scheduled_date: '2026-12-21' } },
  ],
  result: { rescheduledOccurrences: [{ id: 'anchor', date: '2026-09-28', visitWindowStart: '10:00' }] },
  ...over,
});

describe('seriesSupersessions series_after_date extraction', () => {
  test('attaches strict YYYY-MM-DD series_after_date from occurrence.after.scheduled_date when start_at is null', () => {
    const move = makeMove();
    const events = detector.seriesSupersessions([move], new Set(['chris']));
    expect(events).toEqual([{
      visit_id: 'chris',
      start_at: null,
      series_after_date: '2026-12-21',
      communicated_at: move.sent_at,
      source: 'series_move',
      source_id: 'm1',
    }]);
    expect(events[0]).not.toHaveProperty('promised_date');
  });

  test('omits series_after_date when absent, malformed, non-calendar, ISO timestamp, or non-string (never slices)', () => {
    const move = makeMove({
      rows: [
        { id: 'anchor', anchor: true },
        { id: 'missing' },
        { id: 'iso', after: { scheduled_date: '2026-12-21T05:00:00.000Z' } },
        { id: 'badcal', after: { scheduled_date: '2026-02-31' } },
        { id: 'dateobj', after: { scheduled_date: new Date('2026-12-21T05:00:00.000Z') } },
      ],
      result: {
        rescheduledOccurrences: [
          { id: 'anchor', date: '2026-09-28', visitWindowStart: '10:00' },
          { id: 'missing', date: '2026-12-21' },
        ],
      },
    });
    const events = detector.seriesSupersessions([move], new Set(['missing', 'iso', 'badcal', 'dateobj']));
    expect(events).toHaveLength(4);
    for (const ev of events) {
      expect(ev).not.toHaveProperty('series_after_date');
      expect(ev.start_at).toBeNull();
    }
  });

  test('anchor-stop partner with known start_at omits series_after_date; day-only partner attaches it', () => {
    const plain = makeMove({
      rows: [
        { id: 'anchor', anchor: true },
        { id: 'p1', partner: true, forOccurrenceId: 'anchor', after: { scheduled_date: '2026-09-28' } },
      ],
    });
    const plainEvents = detector.seriesSupersessions([plain], new Set(['p1']));
    expect(plainEvents[0].start_at).toBe('2026-09-28T14:00:00.000Z');
    expect(plainEvents[0]).not.toHaveProperty('series_after_date');

    const dayOnly = makeMove({
      promise_level: 'day',
      rows: [
        { id: 'anchor', anchor: true },
        { id: 'p1', partner: true, forOccurrenceId: 'anchor', after: { scheduled_date: '2026-09-28' } },
      ],
    });
    const dayEvents = detector.seriesSupersessions([dayOnly], new Set(['p1']));
    expect(dayEvents[0]).toMatchObject({ start_at: null, level: 'day', series_after_date: '2026-09-28' });
  });
});

describe('onVisitDate + loadPromiseFacts/loadPromiseLevels off-date series_move pins', () => {
  test('onVisitDate fails closed on non-string, Date, ISO, missing, or malformed dates', () => {
    const pin = { source: 'series_move', start_at: null, series_after_date: '2026-12-21' };
    expect(onVisitDate(pin, '2026-12-30')).toBe(false);
    expect(onVisitDate(pin, '2026-12-21')).toBe(true);
    expect(onVisitDate(pin, new Date('2026-12-30T05:00:00Z'))).toBe(true);
    expect(onVisitDate(pin, '2026-12-30T05:00:00Z')).toBe(true);
    expect(onVisitDate(pin, null)).toBe(true);
    expect(onVisitDate({ source: 'series_move', start_at: null }, '2026-12-30')).toBe(true);
    expect(onVisitDate({ source: 'series_move', start_at: null, series_after_date: '2026-02-31' }, '2026-12-30')).toBe(true);
    expect(onVisitDate({ source: 'series_move', start_at: null, series_after_date: '2026-12-21T05:00:00Z' }, '2026-12-30')).toBe(true);
  });

  test('off-date series_move tombstone drops for moved visit (Chris Schneider case); same-date keeps pin', async () => {
    const offDateConn = readerConn({
      auditMoves: [makeMove()],
      members: [{ id: 'chris', visit_id: null, status: 'pending', scheduled_date: '2026-12-30' }],
    });
    const offFacts = await loadPromiseFacts(offDateConn, ['chris'], NOW);
    expect(offFacts.get('chris')).toEqual({ level: 'none', start: null });

    const sameDateConn = readerConn({
      auditMoves: [makeMove()],
      members: [{ id: 'chris', visit_id: null, status: 'pending', scheduled_date: '2026-12-21' }],
    });
    const sameFacts = await loadPromiseFacts(sameDateConn, ['chris'], NOW);
    expect(sameFacts.get('chris')).toEqual({ level: 'hour', start: null });
  });

  test('delayedSendIsStale (sameDateOnly: false) stays fail-closed and keeps off-date series_move pin as hour', async () => {
    const conn = readerConn({
      auditMoves: [makeMove()],
      members: [{ id: 'chris', visit_id: null, status: 'pending', scheduled_date: '2026-12-30' }],
    });
    const levels = await loadPromiseLevels(conn, ['chris'], NOW, { sameDateOnly: false });
    expect(levels.get('chris')).toBe('hour');
  });

  test('bounce-back stays dead: old reminder on X -> series move to Y -> auto-dispatch back to X yields none (standalone & grouped)', async () => {
    const preMoveReminder = {
      id: 'msg-1',
      visit_id: 'v1',
      sent_at: '2026-09-10T14:00:00.000Z',
      created_at: '2026-09-10T14:00:00.000Z',
      status: 'delivered',
      message_type: 'appointment_reminder_24h',
      metadata: {
        scheduled_service_id: 'v1',
        rendered_slot_ms: Date.parse('2026-12-21T15:00:00.000Z'),
      },
    };
    const seriesShiftToY = makeMove({
      id: 'm-y',
      sent_at: '2026-09-18T18:30:00.000Z',
      rows: [
        { id: 'anchor', anchor: true },
        { id: 'v1', after: { scheduled_date: '2026-12-28' } },
      ],
    });

    // Standalone visit bounced back to 2026-12-21: T2 series_move supersedes T1 reminder, then drops as off-date.
    const soloConn = readerConn({
      auditMoves: [seriesShiftToY],
      messages: [preMoveReminder],
      members: [{ id: 'v1', visit_id: null, status: 'pending', scheduled_date: '2026-12-21' }],
    });
    expect((await loadPromiseFacts(soloConn, ['v1'], NOW)).get('v1')).toEqual({ level: 'none', start: null });

    // Grouped stop bounced back to 2026-12-21: stopPromise runs latestPromises before `keep`, so T1 never revives.
    const groupedConn = readerConn({
      auditMoves: [seriesShiftToY],
      messages: [preMoveReminder],
      members: [
        { id: 'v1', visit_id: 'grp-1', status: 'pending', scheduled_date: '2026-12-21' },
        { id: 'v2', visit_id: 'grp-1', status: 'pending', scheduled_date: '2026-12-21' },
      ],
    });
    expect((await loadPromiseFacts(groupedConn, ['v1'], NOW)).get('v1')).toEqual({ level: 'none', start: null });
  });

  test('two series moves on one visit: newest wins before the date check', async () => {
    const olderMatchesCurrent = makeMove({
      id: 'm-old',
      sent_at: '2026-09-16T18:00:00.000Z',
      rows: [{ id: 'anchor', anchor: true }, { id: 'chris', after: { scheduled_date: '2026-12-30' } }],
    });
    const newerOffDate = makeMove({
      id: 'm-new',
      sent_at: '2026-09-18T18:00:00.000Z',
      rows: [{ id: 'anchor', anchor: true }, { id: 'chris', after: { scheduled_date: '2026-12-21' } }],
    });
    const connOff = readerConn({
      auditMoves: [olderMatchesCurrent, newerOffDate],
      members: [{ id: 'chris', visit_id: null, status: 'pending', scheduled_date: '2026-12-30' }],
    });
    expect((await loadPromiseFacts(connOff, ['chris'], NOW)).get('chris')).toEqual({ level: 'none', start: null });

    const newerMatchesCurrent = makeMove({
      id: 'm-new2',
      sent_at: '2026-09-20T18:00:00.000Z',
      rows: [{ id: 'anchor', anchor: true }, { id: 'chris', after: { scheduled_date: '2026-12-30' } }],
    });
    const connSame = readerConn({
      auditMoves: [newerOffDate, newerMatchesCurrent],
      members: [{ id: 'chris', visit_id: null, status: 'pending', scheduled_date: '2026-12-30' }],
    });
    expect((await loadPromiseFacts(connSame, ['chris'], NOW)).get('chris')).toEqual({ level: 'hour', start: null });
  });

  test('loadOfficeToldFields clears off-date series_move tombstones while preserving same-date pins and real off-date told hours', async () => {
    const conn = readerConn({
      auditMoves: [
        makeMove({
          id: 'm-chris',
          rows: [{ id: 'anchor', anchor: true }, { id: 'chris', after: { scheduled_date: '2026-12-21' } }],
        }),
        makeMove({
          id: 'm-same',
          rows: [{ id: 'anchor', anchor: true }, { id: 'same', after: { scheduled_date: '2026-12-30' } }],
        }),
      ],
      messages: [{
        id: 'msg-courtney',
        visit_id: 'courtney',
        sent_at: '2026-12-16T15:00:00.000Z',
        created_at: '2026-12-16T15:00:00.000Z',
        status: 'delivered',
        message_type: 'appointment_recurring_placement_confirmed',
        metadata: {
          scheduled_service_id: 'courtney',
          rendered_slot_ms: Date.parse('2026-12-28T14:00:00.000Z'), // real told hour on Dec 28 while visit is Dec 30
        },
      }],
      members: [
        { id: 'chris', visit_id: null, status: 'pending', scheduled_date: '2026-12-30' },
        { id: 'same', visit_id: null, status: 'pending', scheduled_date: '2026-12-30' },
        { id: 'courtney', visit_id: null, status: 'confirmed', scheduled_date: '2026-12-30' },
      ],
    });
    const out = await loadOfficeToldFields(conn, [
      { id: 'chris', scheduled_date: '2026-12-30', status: 'pending' },
      { id: 'same', scheduled_date: '2026-12-30', status: 'pending' },
      { id: 'courtney', scheduled_date: '2026-12-30', status: 'confirmed' },
    ], NOW);
    expect(out.get('chris').told).toEqual({ level: 'none', dayOnly: false, date: null, window: null });
    expect(out.get('same').told).toEqual({ level: 'hour', dayOnly: false, date: null, window: null });
    expect(out.get('courtney').told).toMatchObject({ level: 'hour', date: '2026-12-28', window: '9:00 AM - 11:00 AM' });
  });
});
