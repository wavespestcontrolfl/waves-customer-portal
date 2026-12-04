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
    services: (seed.services || []).map((r) => ({ ...r })),
    service_completion_profiles: (seed.service_completion_profiles || []).map((r) => ({ ...r })),
    product_inventory_movements: (seed.product_inventory_movements || []).map((r) => ({ ...r })),
    purchase_receipt_lines: (seed.purchase_receipt_lines || []).map((r) => ({ ...r })),
    emails: (seed.emails || []).map((r) => ({ ...r })),
    email_attachments: (seed.email_attachments || []).map((r) => ({ ...r })),
    product_restock_requests: (seed.product_restock_requests || []).map((r) => ({ ...r })),
    vendor_orders: (seed.vendor_orders || []).map((r) => ({ ...r })),
    auto_inventory_truck_sku_state: (seed.auto_inventory_truck_sku_state || []).map((r) => ({ ...r })),
    auto_inventory_shadow_runs: (seed.auto_inventory_shadow_runs || []).map((r) => ({ ...r })),
  };
  const mutations = [];
  const stripAlias = (col) => (typeof col === 'string' && col.includes('.') ? col.split('.').pop() : col);
  const baseTable = (t) => String(t).split(/\s+as\s+/i)[0].trim();

  function matchSingle(row, f) {
    if (f.op === 'or') return f.branches.some((branch) => branch.every((sub) => matchSingle(row, sub)));
    if (f.op === 'raw') {
      if (f.sql.includes("vo.status = 'placing'") && f.sql.includes("prr.status <> 'received'")) {
        return row.order_status === 'placing' || row.status !== 'received' || Boolean(row._vo?.evidence?.landedAfterReceive);
      }
      return true;
    }
    const col = stripAlias(f.col);
    const val = f.col === 'vo.id' ? row._vo?.id : row[col];
    if (f.val instanceof Date) {
      const ms = val ? new Date(val).getTime() : NaN;
      if (f.op === '>=') return ms >= f.val.getTime();
      if (f.op === '<=') return ms <= f.val.getTime();
    }
    if (f.op === '=') return val === f.val;
    if (f.op === '>=') return val >= f.val;
    if (f.op === '<=') return val <= f.val;
    if (f.op === 'in') return f.val.includes(val);
    if (f.op === 'notIn') return !f.val.includes(val);
    if (f.op === 'notNull') return val != null;
    return true;
  }

  function makeSubBuilder(filters) {
    const b = {
      where(a, op, c) {
        if (typeof a === 'function') { const sub = []; a.call(makeSubBuilder(sub), makeSubBuilder(sub)); filters.push({ op: 'or', branches: [sub] }); }
        else if (typeof a === 'object' && a !== null) for (const [k, v] of Object.entries(a)) filters.push({ col: k, op: '=', val: v });
        else if (c !== undefined) filters.push({ col: a, op, val: c });
        else filters.push({ col: a, op: '=', val: op });
        return b;
      },
      orWhere(a, op, c) {
        const prev = filters.length ? [filters.pop()] : [];
        const right = [];
        makeSubBuilder(right).where(a, op, c);
        filters.push({ op: 'or', branches: [prev, right] });
        return b;
      },
      whereNotNull(col) { filters.push({ col, op: 'notNull' }); return b; },
      whereRaw(sql) { filters.push({ op: 'raw', sql: String(sql || '') }); return b; },
    };
    return b;
  }

  function query(rawTable) {
    const table = baseTable(rawTable);
    const filters = [];
    let wantFirst = false;
    let joinVendorOrders = false;
    const q = {
      leftJoin(joinTarget) {
        if (baseTable(joinTarget) === 'vendor_orders') joinVendorOrders = true;
        return q;
      },
      where(a, b, c) {
        if (typeof a === 'function') {
          const group = [];
          a.call(makeSubBuilder(group), makeSubBuilder(group));
          filters.push(...group);
        } else if (typeof a === 'object' && a !== null) {
          for (const [k, v] of Object.entries(a)) filters.push({ col: k, op: '=', val: v });
        } else if (c !== undefined) {
          filters.push({ col: a, op: b, val: c });
        } else {
          filters.push({ col: a, op: '=', val: b });
        }
        return q;
      },
      whereIn(col, vals) { filters.push({ col, op: 'in', val: vals }); return q; },
      whereNotIn(col, vals) { filters.push({ col, op: 'notIn', val: vals }); return q; },
      whereNotNull(col) { filters.push({ col, op: 'notNull' }); return q; },
      whereRaw(sql) { filters.push({ op: 'raw', sql: String(sql || '') }); return q; },
      orderBy() { return q; },
      limit() { return q; },
      select() { return q; },
      first() { wantFirst = true; return q; },
      then(resolve, reject) {
        let rows = (tables[table] || []).map((r) => ({ ...r }));
        if (joinVendorOrders) {
          rows = rows.map((r) => {
            const vo = (tables.vendor_orders || []).find((v) => v.restock_request_id === r.id && !(v.evidence && v.evidence.revokedAt) && (v.status === 'placing' || Boolean(v.placed_at)));
            return { ...r, _vo: vo || null, request_payload: vo?.request_payload || null, order_status: vo?.status || null };
          });
        }
        rows = rows.filter((r) => filters.every((f) => matchSingle(r, f)));
        return Promise.resolve(wantFirst ? (rows[0] || undefined) : rows).then(resolve, reject);
      },
      insert(payload) {
        mutations.push({ table, op: 'insert' });
        let conflictCols = null;
        const api = {
          onConflict(cols) { conflictCols = Array.isArray(cols) ? cols : [cols]; return api; },
          merge(cols) {
            const list = tables[table];
            const idx = conflictCols ? list.findIndex((r) => conflictCols.every((col) => String(r[col]) === String(payload[col]))) : -1;
            if (idx >= 0) {
              const patch = Array.isArray(cols) ? Object.fromEntries(cols.filter((c) => c in payload).map((c) => [c, payload[c]])) : payload;
              list[idx] = { ...list[idx], ...patch };
            } else list.push({ ...payload });
            return Promise.resolve([payload]);
          },
        };
        return api;
      },
    };
    return q;
  }

  const knex = (t) => query(t);
  knex.raw = (sql) => sql;
  knex.schema = { hasTable: async (name) => Object.prototype.hasOwnProperty.call(tables, name) };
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
    expect(capped.recommendedContainers).toBe(1);
    expect(capped.ceilingCapped).toBe(true);
    expect(capped.suggestedWeeklyCapCents).toBe(13000);
  });

  test('scoreShadowAgainstReceipts counts distinct purchases across products and withholds verdict without historical spend', () => {
    const shadowRows = [
      { technician_id: TECH_1, product_id: TAURUS_ID, run_date: '2026-11-13', recommended_containers: 1, estimated_spend_cents: 8663 },
      { technician_id: TECH_1, product_id: CROSSCHECK_ID, run_date: '2026-11-13', recommended_containers: 1, estimated_spend_cents: 3090 },
      { technician_id: TECH_1, product_id: TAURUS_ID, run_date: '2026-11-20', recommended_containers: 1, estimated_spend_cents: 8663 },
      { technician_id: TECH_1, product_id: CROSSCHECK_ID, run_date: '2026-11-20', recommended_containers: 1, estimated_spend_cents: 3090 },
      { technician_id: TECH_1, product_id: TAURUS_ID, run_date: '2026-11-27', recommended_containers: 1, estimated_spend_cents: 8663 },
      { technician_id: TECH_1, product_id: TAURUS_ID, run_date: '2026-12-04', recommended_containers: 1, estimated_spend_cents: 8663 },
    ];
    // 2 invoices containing BOTH Taurus + Crosscheck = 2 distinct purchases (NEVER 4!)
    const twoInvoices = shadow.scoreShadowAgainstReceipts({
      shadowRows,
      actualReceipts: [
        { technicianId: TECH_1, productId: TAURUS_ID, date: '2026-11-16', containers: 1, actualLineCents: 8663, purchaseKey: 'siteone:INV-1', isTermiteJob: false },
        { technicianId: TECH_1, productId: CROSSCHECK_ID, date: '2026-11-16', containers: 1, actualLineCents: 3090, purchaseKey: 'siteone:INV-1', isTermiteJob: false },
        { technicianId: TECH_1, productId: TAURUS_ID, date: '2026-11-23', containers: 1, actualLineCents: 8663, purchaseKey: 'siteone:INV-2', isTermiteJob: false },
        { technicianId: TECH_1, productId: CROSSCHECK_ID, date: '2026-11-23', containers: 1, actualLineCents: 3090, purchaseKey: 'siteone:INV-2', isTermiteJob: false },
      ],
    });
    expect(twoInvoices.actualBaseBuys).toBe(2);
    expect(twoInvoices.readyForLive).toBe(false);

    // 4 distinct purchases WITH historical spend -> readyForLive true
    const full = shadow.scoreShadowAgainstReceipts({
      shadowRows: shadowRows.filter((r) => r.product_id === TAURUS_ID),
      actualReceipts: [
        { technicianId: TECH_1, productId: TAURUS_ID, date: '2026-11-16', containers: 1, actualLineCents: 8663, purchaseKey: 'siteone:1', isTermiteJob: false },
        { technicianId: TECH_1, productId: TAURUS_ID, date: '2026-11-23', containers: 1, actualLineCents: 8663, purchaseKey: 'siteone:2', isTermiteJob: false },
        { technicianId: TECH_1, productId: TAURUS_ID, date: '2026-11-30', containers: 1, actualLineCents: 8663, purchaseKey: 'siteone:3', isTermiteJob: false },
        { technicianId: TECH_1, productId: TAURUS_ID, date: '2026-12-04', containers: 1, actualLineCents: 8663, purchaseKey: 'siteone:4', isTermiteJob: false },
      ],
    });
    expect(full.actualBaseBuys).toBe(4);
    expect(full.precededPct).toBe(100);
    expect(full.spendRatio).toBe(1);
    expect(full.readyForLive).toBe(true);

    // Missing historical spend -> withholds spendRatio and readyForLive
    const missingSpend = shadow.scoreShadowAgainstReceipts({
      shadowRows: shadowRows.filter((r) => r.product_id === TAURUS_ID),
      actualReceipts: [
        { technicianId: TECH_1, productId: TAURUS_ID, date: '2026-11-16', containers: 1, actualLineCents: null, purchaseKey: 'siteone:1', isTermiteJob: false },
      ],
    });
    expect(missingSpend.actualSpendCents).toBeNull();
    expect(missingSpend.readyForLive).toBe(false);
  });

  test('runAutoInventoryShadowSweep never writes to legal/catalog tables, avoids sole-tech garage double-credit, and stays idempotent', async () => {
    const now = new Date('2026-12-04T12:17:00Z');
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
        { id: 'm-1', product_id: TAURUS_ID, technician_id: null, movement_type: 'restock', quantity: 78, unit: 'fl_oz', created_at: '2026-11-12T14:00:00Z' },
        // Garage transfer (fromTechnicianId: null -> sole tech) MUST NOT double-credit m-1!
        { id: 'm-gt', product_id: TAURUS_ID, technician_id: TECH_1, movement_type: 'tech_transfer', quantity: 78, unit: 'fl_oz', created_at: '2026-11-13T14:00:00Z', metadata: { source: 'garage_transfer', fromTechnicianId: null } },
        { id: 'm-2', product_id: TAURUS_ID, technician_id: TECH_1, movement_type: 'restock', quantity: 78, unit: 'fl_oz', created_at: '2026-11-26T14:00:00Z' },
      ],
    });
    const alerts = [];
    const notify = async (cat, title, body, opts) => { alerts.push({ cat, title, body, opts }); return { id: 'a-1' }; };

    const first = await shadow.runAutoInventoryShadowSweep({ conn, now, notify });
    expect(first.evaluated).toBe(2);
    expect(first.recommendations.every((r) => r.technicianId === TECH_1 && r.branchStoreId === '238')).toBe(true);
    expect(conn._mutations.every((m) => ['auto_inventory_truck_sku_state', 'auto_inventory_shadow_runs'].includes(m.table))).toBe(true);
    expect(alerts).toHaveLength(1);
    const taurusFirst = first.recommendations.find((r) => r.productId === TAURUS_ID);
    // Cold start: 1.0 + 2.0 (m-1 + m-2, NOT m-gt!) - burned (~0.5) < 2.6 (would be 3.0 capped if double-counted)
    expect(taurusFirst.estimatedContainers).toBeLessThan(2.7);

    const firstState = conn._tables.auto_inventory_truck_sku_state.map((r) => ({ ...r }));
    const second = await shadow.runAutoInventoryShadowSweep({ conn, now: new Date('2026-12-04T12:25:00Z'), notify });
    expect(second.evaluated).toBe(2);
    expect(conn._tables.auto_inventory_truck_sku_state.map((r) => r.last_evaluated_at)).toEqual(firstState.map((r) => r.last_evaluated_at));

    // Friday 10 AM receipt + afternoon visit captured next Friday; created_at preserved on merge
    conn._tables.product_inventory_movements.push({
      id: 'm-3', product_id: TAURUS_ID, technician_id: TECH_1, movement_type: 'restock', quantity: 78, unit: 'fl_oz', created_at: '2026-12-04T15:00:00Z',
    });
    conn._tables.scheduled_services.push({
      id: 'v-fri-pm', technician_id: TECH_1, scheduled_date: '2026-12-04', completed_at: '2026-12-04T19:00:00Z',
      status: 'completed', service_type: 'Quarterly Pest Control Service', is_callback: false, service_key_snapshot: 'pest_general_quarterly',
    });
    const nextFriday = await shadow.runAutoInventoryShadowSweep({ conn, now: new Date('2026-12-11T12:17:00Z'), notify });
    expect(nextFriday.recommendations.find((r) => r.productId === TAURUS_ID).estimatedContainers).toBeGreaterThan(taurusFirst.estimatedContainers + 0.9);
    expect(conn._tables.auto_inventory_truck_sku_state.find((r) => r.product_id === TAURUS_ID).created_at).toEqual(now);
  });

  test('handles cancelled request with live vendor order, baseline-guarded undos, UNKNOWN_ORDER keys, split termite lines, old-invoice stock credit, and typed profiles', async () => {
    const conn = createFakeKnex({
      technicians: [
        { id: TECH_1, name: 'Adam', active: true, supply_store: 'SiteOne #238' },
        { id: TECH_2, name: 'Tech 2', active: true, supply_store: 'SiteOne #9' },
      ],
      products_catalog: [
        { id: TAURUS_ID, name: 'Taurus SC', active: true, inventory_unit: 'fl_oz', best_price: 86.63 },
        { id: CROSSCHECK_ID, name: 'LESCO Crosscheck Plus', active: true, inventory_unit: 'fl_oz', best_price: 99.99 },
      ],
      services: [{ id: 'svc-typed', service_key: 'rodent_followup', name: 'Callback', category: 'pest' }],
      service_completion_profiles: [{ service_key: 'rodent_followup', completion_mode: 'service_report', findings_type: 'rodent_inspection', active: true }],
      scheduled_services: [
        { id: 'v-1', technician_id: TECH_1, scheduled_date: '2026-12-05', customer_id: 'c-1', status: 'confirmed', service_type: 'Quarterly Pest Control Service', service_key_snapshot: 'pest_general_quarterly' },
        { id: 'v-2', technician_id: TECH_2, scheduled_date: '2026-12-05', customer_id: 'c-2', status: 'confirmed', service_type: 'Quarterly Pest Control Service', service_key_snapshot: 'pest_general_quarterly' },
        { id: 'v-typed', technician_id: TECH_2, scheduled_date: '2026-12-06', customer_id: 'c-3', status: 'confirmed', service_type: 'Callback', service_id: 'svc-typed', is_callback: true },
        { id: 'v-termite', technician_id: TECH_1, scheduled_date: '2026-11-29', status: 'completed', service_type: 'Termite Pre-Treat Slab' },
      ],
      auto_inventory_truck_sku_state: [
        { technician_id: TECH_1, product_id: TAURUS_ID, stream: 'base_pest', calibrated_rate_per_unit: 1.6, estimated_containers: 1.0, created_at: '2026-11-27T12:17:00Z', last_evaluated_at: '2026-11-27T12:17:00Z' },
        { technician_id: TECH_1, product_id: CROSSCHECK_ID, stream: 'base_pest', calibrated_rate_per_unit: 2.5, estimated_containers: 2.0, created_at: '2026-11-27T12:17:00Z', last_evaluated_at: '2026-11-27T12:17:00Z' },
        { technician_id: TECH_2, product_id: CROSSCHECK_ID, stream: 'base_pest', calibrated_rate_per_unit: 2.5, estimated_containers: 0.2, created_at: '2026-11-27T12:17:00Z', last_evaluated_at: '2026-11-27T12:17:00Z' },
      ],
      auto_inventory_shadow_runs: [
        { run_date: '2026-11-27', technician_id: TECH_1, product_id: CROSSCHECK_ID, stream: 'base_pest', recommended_containers: 1, estimated_spend_cents: 3090 },
      ],
      product_inventory_movements: [
        // 40-day-old restock (before baselineStart Oct 28!) undone Dec 1 -> MUST NOT subtract from Tech 1!
        { id: 'm-ancient', product_id: CROSSCHECK_ID, technician_id: TECH_1, movement_type: 'restock', quantity: 128, unit: 'fl_oz', created_at: '2026-10-15T14:00:00Z' },
        { id: 'm-undo-ancient', product_id: CROSSCHECK_ID, technician_id: TECH_1, movement_type: 'correction', quantity: -128, unit: 'fl_oz', created_at: '2026-12-01T10:00:00Z', metadata: { undoOfMovementId: 'm-ancient' } },
        // In-baseline restock (Nov 20) undone Dec 1 -> MUST subtract 1.0 from Tech 1!
        { id: 'm-old', product_id: CROSSCHECK_ID, technician_id: TECH_1, movement_type: 'restock', quantity: 128, unit: 'fl_oz', created_at: '2026-11-20T14:00:00Z' },
        { id: 'm-undo', product_id: CROSSCHECK_ID, technician_id: TECH_1, movement_type: 'correction', quantity: -128, unit: 'fl_oz', created_at: '2026-12-01T14:00:00Z', metadata: { undoOfMovementId: 'm-old' } },
        // Garage transfer: Tech 1 -> Tech 2 (0.5 jug)
        { id: 'm-xfer', product_id: CROSSCHECK_ID, technician_id: TECH_2, movement_type: 'tech_transfer', quantity: 64, unit: 'fl_oz', created_at: '2026-12-02T14:00:00Z', metadata: { source: 'garage_transfer', fromTechnicianId: TECH_1 } },
        // Old-invoice restock (invoice_date >56d ago, posted Dec 2) -> STILL updates Tech 1 stock (+1.0), excluded from 56d scoring!
        { id: 'm-old-inv', product_id: CROSSCHECK_ID, technician_id: TECH_1, movement_type: 'restock', quantity: 128, unit: 'fl_oz', created_at: '2026-12-02T15:00:00Z', metadata: { emailId: 'e-old' } },
        // Two unrelated UNKNOWN_ORDER receipts with different shipment_keys -> MUST stay 2 distinct buys!
        { id: 'm-u1', product_id: CROSSCHECK_ID, technician_id: TECH_1, movement_type: 'restock', quantity: 128, unit: 'fl_oz', created_at: '2026-11-28T16:00:00Z', metadata: { emailId: 'e-u1' } },
        { id: 'm-u2', product_id: CROSSCHECK_ID, technician_id: TECH_1, movement_type: 'restock', quantity: 128, unit: 'fl_oz', created_at: '2026-12-03T16:00:00Z', metadata: { emailId: 'e-u2' } },
        // Split 2-bottle Taurus termite purchase (two 1-bottle lines sharing INV-TERMITE within +-2d of v-termite) -> BOTH excluded from base Taurus!
        { id: 'm-t1', product_id: TAURUS_ID, technician_id: TECH_1, movement_type: 'restock', quantity: 78, unit: 'fl_oz', created_at: '2026-11-29T14:00:00Z', metadata: { orderNumber: 'INV-TERMITE' } },
        { id: 'm-t2', product_id: TAURUS_ID, technician_id: TECH_1, movement_type: 'restock', quantity: 78, unit: 'fl_oz', created_at: '2026-11-29T14:01:00Z', metadata: { orderNumber: 'INV-TERMITE' } },
      ],
      purchase_receipt_lines: [
        { id: 'prl-old', movement_id: 'm-old-inv', email_id: 'e-old', vendor: 'siteone', order_number: 'INV-OLD', shipment_key: 's-old', line_no: 1 },
        { id: 'prl-u1', movement_id: 'm-u1', email_id: 'e-u1', vendor: 'amazon', order_number: 'unknown', shipment_key: 'ship-1', line_no: 1 },
        { id: 'prl-u2', movement_id: 'm-u2', email_id: 'e-u2', vendor: 'amazon', order_number: 'unknown', shipment_key: 'ship-2', line_no: 1 },
      ],
      emails: [
        { id: 'e-old', received_at: '2026-09-15T15:00:00Z' },
        { id: 'e-u1', received_at: '2026-11-28T15:00:00Z' },
        { id: 'e-u2', received_at: '2026-12-03T15:00:00Z' },
      ],
      email_attachments: [
        { email_id: 'e-old', is_invoice: true, extracted_data: { invoice_date: '2026-09-15', line_items: [{ total: 30.90 }] } },
        { email_id: 'e-u1', is_invoice: true, extracted_data: { invoice_date: '2026-11-28', line_items: [{ total: 30.90 }] } },
        { email_id: 'e-u2', is_invoice: true, extracted_data: { invoice_date: '2026-12-03', line_items: [{ total: 30.90 }] } },
      ],
      // Cancelled request with an UNREVOKED live vendor order (2 jugs) -> STILL counts as inbound supply for Tech 2!
      product_restock_requests: [
        { id: 'req-1', product_id: CROSSCHECK_ID, status: 'cancelled', requested_quantity: 130, unit: 'fl_oz', metadata: { technicianId: TECH_2 } },
      ],
      vendor_orders: [
        { id: 'vo-1', restock_request_id: 'req-1', status: 'placed', placed_at: '2026-12-03T12:00:00Z', request_payload: { orderedQuantity: 256 }, evidence: {} },
      ],
    });
    const res = await shadow.runAutoInventoryShadowSweep({ conn, now: new Date('2026-12-04T12:17:00Z'), notify: async () => ({ id: 'a-2' }) });
    const taurus1 = res.recommendations.find((r) => r.technicianId === TECH_1 && r.productId === TAURUS_ID);
    const cross1 = res.recommendations.find((r) => r.technicianId === TECH_1 && r.productId === CROSSCHECK_ID);
    const cross2 = res.recommendations.find((r) => r.technicianId === TECH_2 && r.productId === CROSSCHECK_ID);
    // Split 2x1-bottle termite purchase excluded from base Taurus balance (stays 1.0, not 3.0)
    expect(taurus1.estimatedContainers).toBe(1.0);
    // Tech 1 Crosscheck: start 2.0 - 1.0 (in-baseline undo; ancient undo ignored!) - 0.5 (transfer) + 1.0 (old-inv posted Dec 2) + 2.0 (u1 + u2) = 3.5
    expect(cross1.estimatedContainers).toBe(3.5);
    // Tech 2 Crosscheck: 0.2 + 0.5 = 0.7; typed callback excluded; cancelled request's live vendor order (2.0 jugs) prevents duplicate buy -> 0 recommended
    expect(cross2.estimatedContainers).toBe(0.7);
    expect(cross2.projectedDemandContainers).toBe(Math.round(((1 * 0.7 * 2.5) / 128) * 10000) / 10000);
    expect(cross2.recommendedContainers).toBe(0);
    // Two UNKNOWN_ORDER receipts kept distinct (old-inv outside 56d excluded from scorecard) -> 2 buys, $61.80 invoice spend
    expect(res.scorecard.actualBaseBuys).toBe(2);
    expect(res.scorecard.actualSpendCents).toBe(6180);
  });

  test('buildObservedIntervalRates merges split same-day receipts and clamp alert passes admin alert rules', async () => {
    const taurus = shadow.TRACKED_BASE_SKUS[0];
    const rates = shadow.buildObservedIntervalRates(
      [{ date: '2026-11-01', containers: 1 }, { date: '2026-11-01', containers: 1 }, { date: '2026-11-15', containers: 1 }],
      Array.from({ length: 20 }, (_, i) => ({ d: `2026-11-${String(2 + (i % 13)).padStart(2, '0')}` })),
      taurus,
    );
    expect(rates).toEqual([(2 * 78) / 20]);

    const conn = createFakeKnex({
      technicians: [{ id: TECH_1, name: 'Adam', active: true, supply_store: 'SiteOne Lakewood Ranch #238' }],
      products_catalog: [{ id: TAURUS_ID, name: 'Taurus SC', active: true, inventory_unit: 'fl_oz', best_price: 86.63 }],
      scheduled_services: Array.from({ length: 5 }, (_, i) => ({
        id: `c-${i}`, technician_id: TECH_1, scheduled_date: `2026-11-${String(10 + i).padStart(2, '0')}`,
        status: 'completed', service_type: 'Quarterly Pest Control Service', is_callback: false, service_key_snapshot: 'pest_general_quarterly',
      })),
      product_inventory_movements: Array.from({ length: 7 }, (_, i) => ({
        id: `m-c-${i}`, product_id: TAURUS_ID, technician_id: TECH_1, movement_type: 'restock', quantity: 78, unit: 'fl_oz',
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
