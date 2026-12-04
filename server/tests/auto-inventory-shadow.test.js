const shadow = require('../services/procurement/auto-inventory-shadow');

const TECH_1 = '11111111-1111-4111-8111-111111111111';
const TECH_2 = '22222222-2222-4222-8222-222222222222';
const TAURUS_ID = '33333333-3333-4333-8333-333333333333';
const CROSSCHECK_ID = '44444444-4444-4444-8444-444444444444';

function createFakeKnex(seed = {}) {
  const tables = {
    technicians: (seed.technicians || []).map((r) => ({ ...r })),
    products_catalog: (seed.products_catalog || []).map((r) => ({ ...r })),
    scheduled_services: (seed.scheduled_services || []).map((r) => ({ ...r })),
    product_inventory_movements: (seed.product_inventory_movements || []).map((r) => ({ ...r })),
    product_restock_requests: (seed.product_restock_requests || []).map((r) => ({ ...r })),
    auto_inventory_truck_sku_state: (seed.auto_inventory_truck_sku_state || []).map((r) => ({ ...r })),
    auto_inventory_shadow_runs: (seed.auto_inventory_shadow_runs || []).map((r) => ({ ...r })),
  };
  const mutations = [];

  function matchRow(row, filters) {
    return filters.every((f) => {
      const val = row[f.col];
      if (f.val instanceof Date) {
        const ms = val ? new Date(val).getTime() : NaN;
        if (f.op === '>=') return ms >= f.val.getTime();
        if (f.op === '<=') return ms <= f.val.getTime();
      }
      if (f.op === '=') return val === f.val;
      if (f.op === '>=') return val >= f.val;
      if (f.op === '<=') return val <= f.val;
      if (f.op === 'notIn') return !f.val.includes(val);
      if (f.op === 'notNull') return val != null;
      return true;
    });
  }

  function query(table) {
    const filters = [];
    const q = {
      where(a, b, c) {
        if (typeof a === 'object' && a !== null) {
          for (const [k, v] of Object.entries(a)) filters.push({ col: k, op: '=', val: v });
        } else if (c !== undefined) {
          filters.push({ col: a, op: b, val: c });
        } else {
          filters.push({ col: a, op: '=', val: b });
        }
        return q;
      },
      whereNotIn(col, vals) { filters.push({ col, op: 'notIn', val: vals }); return q; },
      whereNotNull(col) { filters.push({ col, op: 'notNull' }); return q; },
      orderBy() { return q; },
      select() { return q; },
      then(resolve, reject) {
        const rows = (tables[table] || []).filter((r) => matchRow(r, filters)).map((r) => ({ ...r }));
        return Promise.resolve(rows).then(resolve, reject);
      },
      insert(payload) {
        mutations.push({ table, op: 'insert' });
        let conflictCols = null;
        const api = {
          onConflict(cols) { conflictCols = Array.isArray(cols) ? cols : [cols]; return api; },
          merge() {
            const list = tables[table];
            const idx = conflictCols
              ? list.findIndex((r) => conflictCols.every((col) => String(r[col]) === String(payload[col])))
              : -1;
            if (idx >= 0) list[idx] = { ...list[idx], ...payload };
            else list.push({ ...payload });
            return Promise.resolve([payload]);
          },
        };
        return api;
      },
    };
    return q;
  }

  const knex = (t) => query(t);
  knex.schema = { hasTable: async () => true };
  knex.transaction = async (fn) => fn(knex);
  knex._tables = tables;
  knex._mutations = mutations;
  return knex;
}

describe('procurement/auto-inventory-shadow', () => {
  test('isTermiteJobReceipt separates multi-bottle termite buys within +-2 days from base pest stream', () => {
    const taurus = shadow.TRACKED_BASE_SKUS[0];
    const termiteDates = ['2026-10-12'];
    expect(shadow.isTermiteJobReceipt({ quantity: 156, unit: 'fl_oz', created_at: '2026-10-11T15:00:00Z' }, taurus, termiteDates)).toBe(true);
    expect(shadow.isTermiteJobReceipt({ quantity: 78, unit: 'fl_oz', created_at: '2026-10-11T15:00:00Z' }, taurus, termiteDates)).toBe(false);
    expect(shadow.isTermiteJobReceipt({ quantity: 156, unit: 'fl_oz', created_at: '2026-10-20T15:00:00Z' }, taurus, termiteDates)).toBe(false);
  });

  test('calibrateRate uses median, steps at most 10% per event, and clamps within [0.5x, 2.0x] prior', () => {
    expect(shadow.calibrateRate({ priorRate: 1.6, currentRate: 1.6, observedRates: [5.0] })).toBe(1.6);
    expect(shadow.calibrateRate({ priorRate: 1.6, currentRate: 1.6, observedRates: [4.0, 4.2, 12.0] })).toBe(1.76);
    expect(shadow.calibrateRate({ priorRate: 1.6, currentRate: 3.1, observedRates: [6.0, 6.0] })).toBe(3.2);
    expect(shadow.calibrateRate({ priorRate: 1.6, currentRate: 0.82, observedRates: [0.2, 0.2] })).toBe(0.8);
  });

  test('evaluatePhysicsClamp trips when 56d receipts exceed 1.3x label-max + 1 spare container', () => {
    const ok = shadow.evaluatePhysicsClamp({ trailing56dReceiptContainers: 3, trailing56dCompletedUnits: 30, labelMaxDose: 6.4, packSize: 78 });
    expect(ok.tripped).toBe(false);
    const tripped = shadow.evaluatePhysicsClamp({ trailing56dReceiptContainers: 6, trailing56dCompletedUnits: 30, labelMaxDose: 6.4, packSize: 78 });
    expect(tripped.tripped).toBe(true);
    expect(tripped.reason).toContain('physics clamp');
  });

  test('recommendShadowOrder enforces physics clamp pause, 10d*0.7+1 spare reorder point, and hard 3-container ceiling', () => {
    const paused = shadow.recommendShadowOrder({
      estimatedContainers: 0.1, upcoming10dWeightedVisits: 40, calibratedRate: 2.0, packSize: 78,
      clampTripped: true, clampReason: 'pileup', unitPriceCents: 8663,
    });
    expect(paused.recommendedContainers).toBe(0);
    expect(paused.clampTripped).toBe(true);

    const capped = shadow.recommendShadowOrder({
      estimatedContainers: 0.5, openOrderContainers: 1.0, upcoming10dWeightedVisits: 200, calibratedRate: 3.0, packSize: 78,
      clampTripped: false, trailing8wReceiptCents: 80000, unitPriceCents: 8663,
    });
    // position = 1.5 -> maxByCeiling = floor(3 - 1.5) = 1
    expect(capped.recommendedContainers).toBe(1);
    expect(capped.ceilingCapped).toBe(true);
    expect(capped.suggestedWeeklyCapCents).toBe(13000);
  });

  test('scoreShadowAgainstReceipts counts only strictly prior shadow recommendations within 7d', () => {
    const score = shadow.scoreShadowAgainstReceipts({
      shadowRows: [
        { technician_id: TECH_1, product_id: TAURUS_ID, run_date: '2026-11-13', recommended_containers: 1, estimated_spend_cents: 8663 },
        { technician_id: TECH_1, product_id: TAURUS_ID, run_date: '2026-11-20', recommended_containers: 1, estimated_spend_cents: 8663 },
        { technician_id: TECH_1, product_id: TAURUS_ID, run_date: '2026-11-27', recommended_containers: 1, estimated_spend_cents: 8663 },
        { technician_id: TECH_1, product_id: TAURUS_ID, run_date: '2026-12-04', recommended_containers: 1, estimated_spend_cents: 8663 },
      ],
      actualReceipts: [
        { technicianId: TECH_1, productId: TAURUS_ID, date: '2026-11-16', containers: 1, unitPriceCents: 8663, isTermiteJob: false },
        { technicianId: TECH_1, productId: TAURUS_ID, date: '2026-11-23', containers: 1, unitPriceCents: 8663, isTermiteJob: false },
        { technicianId: TECH_1, productId: TAURUS_ID, date: '2026-11-30', containers: 1, unitPriceCents: 8663, isTermiteJob: false },
        { technicianId: TECH_1, productId: TAURUS_ID, date: '2026-12-04', containers: 1, unitPriceCents: 8663, isTermiteJob: false }, // same-day does not count for 12-04 row, but 11-27 row is 7d prior!
      ],
    });
    expect(score.actualBaseBuys).toBe(4);
    expect(score.precededPct).toBe(100);
    expect(score.spendRatio).toBe(1);
    expect(score.readyForLive).toBe(true);
  });

  test('runAutoInventoryShadowSweep never writes to legal/catalog tables, skips ride-along techs, and stays idempotent on same-day rerun', async () => {
    const now = new Date('2026-12-04T12:17:00Z'); // Friday 7:17 AM ET
    const completedVisits = Array.from({ length: 24 }, (_, idx) => ({
      id: `v-${idx}`, technician_id: TECH_1,
      scheduled_date: `2026-11-${String(10 + (idx % 20)).padStart(2, '0')}`,
      status: 'completed', service_type: 'Quarterly Pest Control Service', is_callback: false, service_key_snapshot: 'pest_general_quarterly',
    }));
    const upcomingVisits = Array.from({ length: 20 }, (_, idx) => ({
      id: `u-${idx}`, technician_id: TECH_1, customer_id: `c-${idx}`,
      scheduled_date: `2026-12-${String(5 + (idx % 7)).padStart(2, '0')}`,
      status: 'confirmed', service_type: 'Quarterly Pest Control Service', is_callback: false, service_key_snapshot: 'pest_general_quarterly',
    }));

    const conn = createFakeKnex({
      technicians: [
        { id: TECH_1, name: 'Adam', active: true, supply_store: 'SiteOne Lakewood Ranch #238' },
        { id: TECH_2, name: 'Ride Along Tech', active: true, supply_store: 'SiteOne Sarasota #9' },
      ],
      products_catalog: [
        { id: TAURUS_ID, name: 'Taurus SC', active: true, inventory_unit: 'fl_oz', best_price: 86.63 },
        { id: CROSSCHECK_ID, name: 'LESCO Crosscheck Plus', active: true, inventory_unit: 'gal', best_price: 30.90 },
      ],
      scheduled_services: [...completedVisits, ...upcomingVisits],
      product_inventory_movements: [
        { product_id: TAURUS_ID, technician_id: null, movement_type: 'restock', quantity: 78, unit: 'fl_oz', created_at: '2026-11-12T14:00:00Z' },
        { product_id: TAURUS_ID, technician_id: TECH_1, movement_type: 'restock', quantity: 78, unit: 'fl_oz', created_at: '2026-11-26T14:00:00Z' },
      ],
    });
    const alerts = [];
    const notify = async (cat, title, body, opts) => { alerts.push({ cat, title, body, opts }); return { id: 'a-1' }; };

    const first = await shadow.runAutoInventoryShadowSweep({ conn, now, notify });
    expect(first.evaluated).toBe(2); // Tech #2 skipped (0 completed, 0 upcoming)
    expect(first.recommendations.every((r) => r.technicianId === TECH_1 && r.branchStoreId === '238')).toBe(true);
    expect(conn._mutations.every((m) => ['auto_inventory_truck_sku_state', 'auto_inventory_shadow_runs'].includes(m.table))).toBe(true);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].opts.dedupeKey).toBe('auto-inv-shadow:2026-12-04');

    const firstState = conn._tables.auto_inventory_truck_sku_state.map((r) => ({ ...r }));
    const second = await shadow.runAutoInventoryShadowSweep({ conn, now: new Date('2026-12-04T12:25:00Z'), notify });
    expect(second.evaluated).toBe(2);
    expect(conn._tables.auto_inventory_shadow_runs).toHaveLength(2); // upserted, no dupes
    expect(conn._tables.auto_inventory_truck_sku_state.map((r) => r.calibrated_rate_per_unit)).toEqual(
      firstState.map((r) => r.calibrated_rate_per_unit),
    );
    expect(conn._tables.auto_inventory_truck_sku_state.map((r) => r.last_evaluated_at)).toEqual(
      firstState.map((r) => r.last_evaluated_at),
    );

    // Friday 10 AM ET receipt + Friday afternoon visits AFTER 7:17 AM are captured on next Friday's sweep (no dropped Fridays!)
    conn._tables.product_inventory_movements.push({
      product_id: TAURUS_ID, technician_id: TECH_1, movement_type: 'restock', quantity: 78, unit: 'fl_oz', created_at: '2026-12-04T15:00:00Z',
    });
    conn._tables.scheduled_services.push({
      id: 'v-fri-pm', technician_id: TECH_1, scheduled_date: '2026-12-04', completed_at: '2026-12-04T19:00:00Z',
      status: 'completed', service_type: 'Quarterly Pest Control Service', is_callback: false, service_key_snapshot: 'pest_general_quarterly',
    });
    const nextFriday = await shadow.runAutoInventoryShadowSweep({ conn, now: new Date('2026-12-11T12:17:00Z'), notify });
    const prevTaurusEst = firstState.find((r) => r.product_id === TAURUS_ID).estimated_containers;
    const nextTaurus = nextFriday.recommendations.find((r) => r.productId === TAURUS_ID);
    expect(nextTaurus.estimatedContainers).toBeGreaterThan(prevTaurusEst + 0.9);
  });

  test('buildObservedIntervalRates merges split same-day receipts and clamp alert passes admin alert rules', async () => {
    const taurus = shadow.TRACKED_BASE_SKUS[0];
    const rates = shadow.buildObservedIntervalRates(
      [
        { date: '2026-11-01', containers: 1 },
        { date: '2026-11-01', containers: 1 }, // split line on same invoice day -> 2 containers total
        { date: '2026-11-15', containers: 1 },
      ],
      Array.from({ length: 20 }, (_, i) => ({ d: `2026-11-${String(2 + (i % 13)).padStart(2, '0')}` })),
      taurus,
    );
    expect(rates).toEqual([(2 * 78) / 20]);

    // Trigger physics clamp (7 bottles in 56d on only 5 visits) and verify needs-you bell alert composes cleanly
    const conn = createFakeKnex({
      technicians: [{ id: TECH_1, name: 'Adam', active: true, supply_store: 'SiteOne Lakewood Ranch #238' }],
      products_catalog: [{ id: TAURUS_ID, name: 'Taurus SC', active: true, inventory_unit: 'fl_oz', best_price: 86.63 }],
      scheduled_services: Array.from({ length: 5 }, (_, i) => ({
        id: `c-${i}`, technician_id: TECH_1, scheduled_date: `2026-11-${String(10 + i).padStart(2, '0')}`,
        status: 'completed', service_type: 'Quarterly Pest Control Service', is_callback: false, service_key_snapshot: 'pest_general_quarterly',
      })),
      product_inventory_movements: Array.from({ length: 7 }, (_, i) => ({
        product_id: TAURUS_ID, technician_id: TECH_1, movement_type: 'restock', quantity: 78, unit: 'fl_oz',
        created_at: `2026-11-${String(10 + i * 2).padStart(2, '0')}T14:00:00Z`,
      })),
    });
    const alerts = [];
    const notify = async (cat, title, body, opts) => { alerts.push({ cat, title, body, opts }); return { id: 'a-clamp' }; };
    const res = await shadow.runAutoInventoryShadowSweep({ conn, now: new Date('2026-12-04T12:17:00Z'), notify });
    expect(res.clampedCount).toBe(1);
    expect(res.recommendations[0].recommendedContainers).toBe(0);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].opts.bell).toBe(true);
    expect(alerts[0].title.length).toBeLessThanOrEqual(60);
    expect(alerts[0].body.length).toBeLessThanOrEqual(110);
  });
});
