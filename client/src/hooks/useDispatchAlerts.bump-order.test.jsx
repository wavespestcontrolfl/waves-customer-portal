// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  DECISION_ONLY_ALERT_TYPES,
  alertPriorityRank,
  bumpOrderTieBreak,
  compareAlerts,
  mergeAlertBroadcast,
  mergeHydration,
} from './useDispatchAlerts';
import serverDispatchAlerts from '../../../server/services/dispatch-alerts';

describe('bumpOrderTieBreak (tech-out batch ordering)', () => {
  const at = (bump) => ({ created_at: '2026-09-24T12:00:00Z', payload: bump == null ? {} : { bump_order: bump } });

  it('orders a same-timestamp batch by bump_order ascending (#1 first)', () => {
    const rows = [at(3), at(1), at(2)];
    const sorted = [...rows].sort((a, b) => (new Date(b.created_at) - new Date(a.created_at)) || bumpOrderTieBreak(a, b));
    expect(sorted.map((r) => r.payload.bump_order)).toEqual([1, 2, 3]);
  });

  it('puts rows with a bump_order before same-timestamp rows without one and leaves plain rows equal', () => {
    expect(bumpOrderTieBreak(at(2), at(null))).toBeLessThan(0);
    expect(bumpOrderTieBreak(at(null), at(2))).toBeGreaterThan(0);
    expect(bumpOrderTieBreak(at(null), at(null))).toBe(0);
  });

  it('never outranks recency: a newer plain alert still sorts above an older batch', () => {
    const older = { created_at: '2026-09-24T11:00:00Z', payload: { bump_order: 1 } };
    const newer = { created_at: '2026-09-24T12:00:00Z', payload: {} };
    const sorted = [older, newer].sort((a, b) => (new Date(b.created_at) - new Date(a.created_at)) || bumpOrderTieBreak(a, b));
    expect(sorted[0]).toBe(newer);
  });
});

describe('mergeAlertBroadcast', () => {
  it('prepends an alert it has not seen', () => {
    const prev = [{ id: 'a' }];
    expect(mergeAlertBroadcast(prev, { id: 'b' }).map((a) => a.id)).toEqual(['b', 'a']);
  });

  it('merges an update over a known card, keeping hydrated join fields', () => {
    const prev = [{ id: 'a', customer_name: 'Pat', payload: { bump_order: 1 } }];
    const next = mergeAlertBroadcast(prev, { id: 'a', payload: { bump_order: 1, auto_attempt: { reason: 'window_occupied' } } });
    expect(next).toHaveLength(1);
    expect(next[0].customer_name).toBe('Pat');
    expect(next[0].payload.auto_attempt.reason).toBe('window_occupied');
  });

  it('never resurrects a card this board saw resolve, nor adds a resolved row', () => {
    const prev = [{ id: 'b' }];
    expect(mergeAlertBroadcast(prev, { id: 'a', payload: {} }, new Set(['a']))).toBe(prev);
    expect(mergeAlertBroadcast(prev, { id: 'c', resolved_at: '2026-09-24T12:00:00Z' })).toBe(prev);
  });
});

describe('mergeHydration', () => {
  it('keeps a live update that raced the initial GET, layered over the enriched snapshot', () => {
    const live = [{ id: 'a', created_at: '2026-09-24T12:00:00Z', payload: { auto_attempt: { reason: 'window_occupied' } } }];
    const fetched = [{ id: 'a', created_at: '2026-09-24T12:00:00Z', tech_name: 'Tech One', payload: {} }];
    // the live update arrived after the read began
    const [row] = mergeHydration(live, fetched, null, () => true);
    expect(row.tech_name).toBe('Tech One');
    expect(row.payload.auto_attempt.reason).toBe('window_occupied');
  });

  it('does not resurrect a card that resolved while the GET was in flight', () => {
    expect(mergeHydration([], [{ id: 'a', created_at: '2026-09-24T12:00:00Z' }], new Set(['a']), () => false)).toEqual([]);
  });

  it('sorts critical before visit_not_closed_out before warn before info, regardless of recency', () => {
    const fetched = [
      { id: 'info-new', type: 'follow_up_needed', severity: 'info', created_at: '2026-12-20T10:00:00Z' },
      { id: 'warn-new', type: 'schedule_route_quality', severity: 'warn', created_at: '2026-12-20T09:11:00Z' },
      { id: 'decision-mid', type: 'visit_not_closed_out', severity: 'warn', created_at: '2026-12-19T23:00:00Z' },
      { id: 'crit-old', type: 'tech_late', severity: 'critical', created_at: '2026-12-19T23:30:00Z' },
      { id: 'crit-older', type: 'tech_late', severity: 'critical', created_at: '2026-12-18T20:00:00Z' },
    ];
    const out = mergeHydration([], fetched, null, () => false);
    expect(out.map((a) => a.id)).toEqual(['crit-old', 'crit-older', 'decision-mid', 'warn-new', 'info-new']);
  });

  it('keeps a newer warn broadcast below an older critical card and preserves rank on partial updates', () => {
    const crit = { id: 'c1', type: 'tech_late', severity: 'critical', created_at: '2026-12-19T23:30:00Z', payload: {} };
    const warn = { id: 'w1', type: 'schedule_route_quality', severity: 'warn', created_at: '2026-12-20T09:11:00Z', payload: {} };
    const afterWarn = mergeAlertBroadcast([crit], warn);
    expect(afterWarn.map((a) => a.id)).toEqual(['c1', 'w1']);

    // Partial update without severity must merge before sorting so c1 stays above w1.
    const afterPartial = mergeAlertBroadcast(afterWarn, { id: 'c1', payload: { noted: true } });
    expect(afterPartial.map((a) => a.id)).toEqual(['c1', 'w1']);
    expect(afterPartial[0].payload.noted).toBe(true);
  });

  it('handles invalid or missing created_at without breaking sort stability and matches server DECISION_ONLY_ALERT_TYPES', () => {
    const bad = { id: 'bad', severity: 'warn', created_at: 'not-a-date' };
    const good = { id: 'good', severity: 'warn', created_at: '2026-12-20T01:00:00Z' };
    expect([bad, good].sort(compareAlerts).map((a) => a.id)).toEqual(['good', 'bad']);
    expect(alertPriorityRank({ severity: 'critical' })).toBe(0);
    expect(DECISION_ONLY_ALERT_TYPES).toEqual(serverDispatchAlerts.DECISION_ONLY_ALERT_TYPES);
  });
});
