'use strict';

const { autoExpireCleanAreas } = require('../services/lawn-trouble-areas');

function makeFakeTrx({ activeAreas = [], priorLawnDates = [] }) {
  const updates = [];
  const trx = (table) => {
    if (table === 'lawn_trouble_areas') {
      const state = { whereInIds: null, whereObj: null };
      const q = {
        where(obj) {
          state.whereObj = { ...(state.whereObj || {}), ...obj };
          return q;
        },
        whereIn(_col, ids) {
          state.whereInIds = ids;
          return q;
        },
        select() {
          return Promise.resolve(activeAreas);
        },
        update(patch) {
          updates.push({ ids: state.whereInIds, where: state.whereObj, patch });
          return Promise.resolve(state.whereInIds ? state.whereInIds.length : 0);
        },
      };
      return q;
    }
    if (table === 'service_records as sr') {
      const q = {
        join() { return q; },
        where() { return q; },
        whereRaw() { return q; },
        select() {
          return Promise.resolve(priorLawnDates.map((d) => ({ service_date: d })));
        },
      };
      return q;
    }
    throw new Error(`Unexpected table ${table}`);
  };
  trx.fn = { now: () => 'NOW()' };
  return { trx, updates };
}

describe('lawn-trouble-areas autoExpireCleanAreas', () => {
  const propId = '11111111-1111-4111-8111-111111111111';
  const regularSvc = { id: 'svc-3', service_type: 'Every 6 Weeks Lawn Care Service', is_callback: false, scheduled_date: '2026-12-14' };
  const record = { id: 'rec-3', service_date: '2026-12-14' };

  test('keeps an untouched spot active after only 1 clean lawn visit', async () => {
    const { trx, updates } = makeFakeTrx({
      activeAreas: [{ id: 'a1', place: 'front', type: 'fungus', first_seen_on: '2026-10-26', last_seen_on: '2026-10-26', last_treated_on: '2026-10-26' }],
      priorLawnDates: ['2026-10-26'],
    });
    const count = await autoExpireCleanAreas(trx, { svc: regularSvc, record, propertyId: propId, treatedRows: [] });
    expect(count).toBe(0);
    expect(updates).toEqual([]);
  });

  test('auto-clears an untouched spot after 2 consecutive clean regular lawn visits', async () => {
    const { trx, updates } = makeFakeTrx({
      activeAreas: [
        { id: 'a1', place: 'front', type: 'fungus', first_seen_on: '2026-09-11', last_seen_on: '2026-09-11', last_treated_on: '2026-09-11' },
        { id: 'a2', place: 'back', type: 'weeds', first_seen_on: '2026-10-26', last_seen_on: '2026-10-26', last_treated_on: '2026-10-26' },
      ],
      priorLawnDates: ['2026-09-11', '2026-10-26'],
    });
    const count = await autoExpireCleanAreas(trx, { svc: regularSvc, record, propertyId: propId, treatedRows: [] });
    expect(count).toBe(1);
    expect(updates).toHaveLength(1);
    expect(updates[0].ids).toEqual(['a1']);
    expect(updates[0].patch.status).toBe('cleared');
  });

  test('does NOT auto-clear a spot that was treated on today\'s visit', async () => {
    const { trx, updates } = makeFakeTrx({
      activeAreas: [{ id: 'a1', place: 'front', type: 'fungus', first_seen_on: '2026-09-11', last_seen_on: '2026-09-11', last_treated_on: '2026-09-11' }],
      priorLawnDates: ['2026-09-11', '2026-10-26'],
    });
    const count = await autoExpireCleanAreas(trx, {
      svc: regularSvc,
      record,
      propertyId: propId,
      treatedRows: [{ place: 'front', type: 'fungus' }],
    });
    expect(count).toBe(0);
    expect(updates).toEqual([]);
  });

  test('never auto-clears during a Lawn Care Re-Service visit', async () => {
    const { trx, updates } = makeFakeTrx({
      activeAreas: [{ id: 'a1', place: 'front', type: 'fungus', first_seen_on: '2026-09-11', last_seen_on: '2026-09-11', last_treated_on: '2026-09-11' }],
      priorLawnDates: ['2026-09-11', '2026-10-26'],
    });
    const count = await autoExpireCleanAreas(trx, {
      svc: { id: 'svc-rs', service_type: 'Lawn Care Re-Service', is_callback: true, scheduled_date: '2026-12-14' },
      record,
      propertyId: propId,
      treatedRows: [],
    });
    expect(count).toBe(0);
    expect(updates).toEqual([]);
  });
});
