const shadow = require('../services/procurement/auto-inventory-shadow');

const TECH_1 = '11111111-1111-4111-8111-111111111111';
const TECH_2 = '22222222-2222-4222-8222-222222222222';
const TECH_3 = '55555555-5555-4555-8555-555555555555';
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
      if (f.op === '<') return ms < f.val.getTime();
    }
    if (f.op === '=') return val === f.val;
    if (f.op === '>=') return val >= f.val;
    if (f.op === '<=') return val <= f.val;
    if (f.op === '<') return val < f.val;
    if (f.op === 'in') return f.val.includes(val);
    if (f.op === 'notIn') return val != null && !f.val.includes(val);
    if (f.op === 'notNull') return val != null;
    if (f.op === 'isNull') return val == null;
    return true;
  }

  function makeSubBuilder(filters) {
    const pushOr = (cond) => {
      const prev = filters.length ? [filters.pop()] : [];
      filters.push({ op: 'or', branches: [prev, Array.isArray(cond) ? cond : [cond]] });
    };
    const b = {
      where(a, op, c) {
        if (typeof a === 'function') { const sub = []; a.call(makeSubBuilder(sub), makeSubBuilder(sub)); filters.push({ op: 'or', branches: [sub] }); }
        else if (typeof a === 'object' && a !== null) for (const [k, v] of Object.entries(a)) filters.push({ col: k, op: '=', val: v });
        else if (c !== undefined) filters.push({ col: a, op, val: c });
        else filters.push({ col: a, op: '=', val: op });
        return b;
      },
      orWhere(a, op, c) {
        const right = [];
        makeSubBuilder(right).where(a, op, c);
        pushOr(right);
        return b;
      },
      whereNull(col) { filters.push({ col, op: 'isNull' }); return b; },
      orWhereNull(col) { pushOr({ col, op: 'isNull' }); return b; },
      whereNotNull(col) { filters.push({ col, op: 'notNull' }); return b; },
      whereNotIn(col, vals) { filters.push({ col, op: 'notIn', val: vals }); return b; },
      orWhereNotIn(col, vals) { pushOr({ col, op: 'notIn', val: vals }); return b; },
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
      leftJoin(joinTarget) { if (baseTable(joinTarget) === 'vendor_orders') joinVendorOrders = true; return q; },
      where(a, b, c) {
        if (typeof a === 'function') { const group = []; a.call(makeSubBuilder(group), makeSubBuilder(group)); filters.push(...group); }
        else if (typeof a === 'object' && a !== null) for (const [k, v] of Object.entries(a)) filters.push({ col: k, op: '=', val: v });
        else if (c !== undefined) filters.push({ col: a, op: b, val: c });
        else filters.push({ col: a, op: '=', val: b });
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
  knex.raw = (sql, bindings) => {
    if (bindings && typeof bindings === 'object' && 'pairs' in bindings) {
      const rows = (seed.taurus_ledger_rows || []).filter((r) => (
        (!bindings.yearStart || r.application_date >= bindings.yearStart)
        && (!bindings.nextYearStart || r.application_date < bindings.nextYearStart)
      ));
      return Promise.resolve({ rows });
    }
    return sql;
  };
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

  test('scoreShadowAgainstReceipts allocates recommended quantities once, counts distinct invoices, and withholds verdict without historical spend', () => {
    // 1 recommended bottle CANNOT satisfy 4 separate 1-bottle purchases within 7d
    const reuseAttempt = shadow.scoreShadowAgainstReceipts({
      shadowRows: [{ technician_id: TECH_1, product_id: TAURUS_ID, run_date: '2026-11-13', recommended_containers: 1, estimated_spend_cents: 8663 }],
      actualReceipts: [14, 15, 16, 17].map((d) => ({
        technicianId: TECH_1, productId: TAURUS_ID, date: `2026-11-${d}`, containers: 1, actualLineCents: 8663, purchaseKey: `siteone:INV-${d}`, isTermiteJob: false,
      })),
    });
    expect(reuseAttempt.actualBaseBuys).toBe(4);
    expect(reuseAttempt.precededCount).toBe(1);
    expect(reuseAttempt.precededPct).toBe(25);
    expect(reuseAttempt.readyForLive).toBe(false);

    // 4 off-schedule runs in the SAME ET week -> still only 1 observed week -> readyForLive false!
    const sameWeekRuns = shadow.scoreShadowAgainstReceipts({
      shadowRows: ['2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12'].map((d) => ({
        technician_id: TECH_1, product_id: TAURUS_ID, run_date: d, recommended_containers: 4, estimated_spend_cents: 4 * 8663,
      })),
      actualReceipts: [14, 15, 16, 17].map((d) => ({
        technicianId: TECH_1, productId: TAURUS_ID, date: `2026-11-${d}`, containers: 1, actualLineCents: 8663, purchaseKey: `siteone:W1-${d}`, isTermiteJob: false,
      })),
    });
    expect(sameWeekRuns.observedWeeks).toBe(1);
    expect(sameWeekRuns.readyForLive).toBe(false);

    // One invoice with lines attributed to different/null techs = 1 purchase, never split!
    const splitTechInv = shadow.scoreShadowAgainstReceipts({
      shadowRows: [{ technician_id: TECH_1, product_id: TAURUS_ID, run_date: '2026-11-13', recommended_containers: 2, estimated_spend_cents: 2 * 8663 }],
      actualReceipts: [
        { technicianId: TECH_1, productId: TAURUS_ID, date: '2026-11-15', containers: 1, actualLineCents: 8663, purchaseKey: 'siteone:SHARED', isTermiteJob: false },
        { technicianId: null, productId: CROSSCHECK_ID, date: '2026-11-15', containers: 1, actualLineCents: 3090, purchaseKey: 'siteone:SHARED', isTermiteJob: false },
      ],
    });
    expect(splitTechInv.actualBaseBuys).toBe(1);
    expect(splitTechInv.precededCount).toBe(0);

    // 2 invoices with BOTH products = 2 buys (never 4); 4 distinct buys with 4 matching weekly recs = readyForLive true
    const shadowRows = ['2026-11-13', '2026-11-20', '2026-11-27', '2026-12-03'].map((d) => ({
      technician_id: TECH_1, product_id: TAURUS_ID, run_date: d, recommended_containers: 1, estimated_spend_cents: 8663,
    }));
    const full = shadow.scoreShadowAgainstReceipts({
      shadowRows,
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

    // Invoice line ordering MUST NOT leak Taurus allocation when another SKU on the same invoice is uncovered
    const orderA = shadow.scoreShadowAgainstReceipts({
      shadowRows: [{ technician_id: TECH_1, product_id: TAURUS_ID, run_date: '2026-11-13', recommended_containers: 1, estimated_spend_cents: 8663 }],
      actualReceipts: [
        { technicianId: TECH_1, productId: TAURUS_ID, date: '2026-11-15', containers: 1, actualLineCents: 8663, purchaseKey: 'siteone:MIXED', isTermiteJob: false },
        { technicianId: TECH_1, productId: CROSSCHECK_ID, date: '2026-11-15', containers: 1, actualLineCents: 3090, purchaseKey: 'siteone:MIXED', isTermiteJob: false },
        { technicianId: TECH_1, productId: TAURUS_ID, date: '2026-11-16', containers: 1, actualLineCents: 8663, purchaseKey: 'siteone:SOLO', isTermiteJob: false },
      ],
    });
    const orderB = shadow.scoreShadowAgainstReceipts({
      shadowRows: [{ technician_id: TECH_1, product_id: TAURUS_ID, run_date: '2026-11-13', recommended_containers: 1, estimated_spend_cents: 8663 }],
      actualReceipts: [
        { technicianId: TECH_1, productId: CROSSCHECK_ID, date: '2026-11-15', containers: 1, actualLineCents: 3090, purchaseKey: 'siteone:MIXED', isTermiteJob: false },
        { technicianId: TECH_1, productId: TAURUS_ID, date: '2026-11-15', containers: 1, actualLineCents: 8663, purchaseKey: 'siteone:MIXED', isTermiteJob: false },
        { technicianId: TECH_1, productId: TAURUS_ID, date: '2026-11-16', containers: 1, actualLineCents: 8663, purchaseKey: 'siteone:SOLO', isTermiteJob: false },
      ],
    });
    expect(orderA.precededCount).toBe(1);
    expect(orderB.precededCount).toBe(1);

    // Missing historical spend -> withholds spendRatio and readyForLive
    const missingSpend = shadow.scoreShadowAgainstReceipts({
      shadowRows,
      actualReceipts: [{ technicianId: TECH_1, productId: TAURUS_ID, date: '2026-11-16', containers: 1, actualLineCents: null, purchaseKey: 'siteone:1', isTermiteJob: false }],
    });
    expect(missingSpend.actualSpendCents).toBeNull();
    expect(missingSpend.readyForLive).toBe(false);
  });

  test('runAutoInventoryShadowSweep never writes to legal/catalog tables, avoids sole-tech garage double-credit, and self-heals reassignments and late termite jobs', async () => {
    const now = new Date('2026-12-04T12:17:00Z');
    const completedVisits = Array.from({ length: 24 }, (_, idx) => ({
      id: `v-${idx}`, technician_id: TECH_1, scheduled_date: `2026-11-${String(10 + (idx % 20)).padStart(2, '0')}`,
      status: 'completed', service_type: 'Quarterly Pest Control Service', is_callback: false, service_key_snapshot: 'pest_general_quarterly',
    }));
    const upcomingVisits = Array.from({ length: 20 }, (_, idx) => ({
      id: `u-${idx}`, technician_id: TECH_1, customer_id: `c-${idx}`, scheduled_date: `2026-12-${String(5 + (idx % 7)).padStart(2, '0')}`,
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
        { id: 'm-gt', product_id: TAURUS_ID, technician_id: TECH_1, movement_type: 'tech_transfer', quantity: 78, unit: 'fl_oz', created_at: '2026-11-13T14:00:00Z', metadata: { source: 'garage_transfer', fromTechnicianId: null } },
        { id: 'm-2', product_id: TAURUS_ID, technician_id: TECH_1, movement_type: 'restock', quantity: 156, unit: 'fl_oz', created_at: '2026-12-03T14:00:00Z' }, // Thursday 2-bottle buy before Saturday termite job
      ],
    });
    const alerts = [];
    const notify = async (cat, title, body, opts) => { alerts.push({ cat, title, body, opts }); return { id: 'a-1' }; };

    const first = await shadow.runAutoInventoryShadowSweep({ conn, now, notify });
    expect(first.evaluated).toBe(2);
    expect(conn._mutations.every((m) => ['auto_inventory_truck_sku_state', 'auto_inventory_shadow_runs'].includes(m.table))).toBe(true);
    const taurusBeforeTermite = first.recommendations.find((r) => r.productId === TAURUS_ID).estimatedContainers;

    // Saturday Dec 5 termite treatment completes -> next Friday replay automatically removes Thursday's 2-bottle termite purchase from base stock!
    conn._tables.scheduled_services.push({
      id: 'v-sat-termite', technician_id: TECH_1, scheduled_date: '2026-12-05', completed_at: '2026-12-05T16:00:00Z',
      status: 'completed', service_type: 'Termite Pre-Treat Slab',
    });
    const nextFriday = await shadow.runAutoInventoryShadowSweep({ conn, now: new Date('2026-12-11T12:17:00Z'), notify });
    const taurusAfterTermite = nextFriday.recommendations.find((r) => r.productId === TAURUS_ID).estimatedContainers;
    expect(taurusBeforeTermite - taurusAfterTermite).toBeCloseTo(2.0, 1);
  });

  test('resolves linked restockRequestId tech, reconciles in-place attribution edits, scores inactive/unassigned purchases, and enforces exclusive 10d booking window', async () => {
    const conn = createFakeKnex({
      technicians: [
        { id: TECH_1, name: 'Adam', active: true, supply_store: 'SiteOne #238' },
        { id: TECH_2, name: 'Tech 2', active: true, supply_store: 'SiteOne #9' },
        { id: TECH_3, name: 'Former Tech', active: false, supply_store: 'SiteOne #9' },
      ],
      products_catalog: [
        { id: CROSSCHECK_ID, name: 'LESCO Crosscheck Plus', active: true, inventory_unit: 'fl_oz', best_price: 30.00, unit_size_oz: 96 },
      ],
      services: [{ id: 'svc-typed', service_key: 'rodent_followup', name: 'Callback', category: 'pest' }],
      service_completion_profiles: [{ service_key: 'rodent_followup', completion_mode: 'service_report', findings_type: 'rodent_inspection', active: true }],
      scheduled_services: [
        // Valid booking with null status & null customer_id (no reservation_expires_at) -> MUST count!
        { id: 'v-null', technician_id: TECH_1, scheduled_date: '2026-12-05', customer_id: null, reservation_expires_at: null, status: null, service_type: 'Quarterly Pest Control Service', service_key_snapshot: 'pest_general_quarterly' },
        // Estimate-slot hold (null customer_id + reservation_expires_at) -> MUST NOT count!
        { id: 'v-hold', technician_id: TECH_1, scheduled_date: '2026-12-06', customer_id: null, reservation_expires_at: '2026-12-06T12:00:00Z', status: 'pending', service_type: 'Quarterly Pest Control Service', service_key_snapshot: 'pest_general_quarterly' },
        // 11th calendar day (today 12-04 + 10d = 12-14, exclusive!) -> MUST NOT count!
        { id: 'v-day11', technician_id: TECH_1, scheduled_date: '2026-12-14', customer_id: 'c-11', status: 'confirmed', service_type: 'Quarterly Pest Control Service', service_key_snapshot: 'pest_general_quarterly' },
        { id: 'v-2', technician_id: TECH_2, scheduled_date: '2026-12-05', customer_id: 'c-2', status: 'confirmed', service_type: 'Quarterly Pest Control Service', service_key_snapshot: 'pest_general_quarterly' },
        { id: 'v-typed', technician_id: TECH_2, scheduled_date: '2026-12-06', customer_id: 'c-3', status: 'confirmed', service_type: 'Callback', service_id: 'svc-typed', is_callback: true },
      ],
      product_restock_requests: [
        // Received request with technicianId in metadata -> linked restock movement inherits TECH_2!
        { id: 'req-rec', product_id: CROSSCHECK_ID, status: 'received', requested_quantity: 128, unit: 'fl_oz', metadata: { technicianId: TECH_2 } },
        // Cancelled request with live unrevoked vendor order (2 jugs) -> STILL counts as inbound supply for TECH_2!
        { id: 'req-live', product_id: CROSSCHECK_ID, status: 'cancelled', requested_quantity: 130, unit: 'fl_oz', metadata: { technicianId: TECH_2 } },
      ],
      vendor_orders: [
        { id: 'vo-rec', restock_request_id: 'req-rec', status: 'placed', placed_at: '2026-12-01T15:00:00Z', request_payload: { orderedQuantity: 128 }, evidence: {} },
        { id: 'vo-1', restock_request_id: 'req-live', status: 'placed', placed_at: '2026-12-03T12:00:00Z', request_payload: { orderedQuantity: 256 }, evidence: {} },
      ],
      product_inventory_movements: [
        // Received restock movement has technician_id: null but restockRequestId: req-rec -> resolves to TECH_2!
        { id: 'm-rec', product_id: CROSSCHECK_ID, technician_id: null, movement_type: 'restock', quantity: 128, unit: 'fl_oz', cost_used: 30.90, created_at: '2026-12-02T14:00:00Z', metadata: { restockRequestId: 'req-rec', orderNumber: 'INV-REC' } },
        // Restock initially on TECH_1 (will be reassigned in place to TECH_2 below!)
        { id: 'm-move', product_id: CROSSCHECK_ID, technician_id: TECH_1, movement_type: 'restock', quantity: 128, unit: 'fl_oz', cost_used: 30.90, created_at: '2026-12-01T14:00:00Z', metadata: { orderNumber: 'INV-MOVE' } },
        // Inactive TECH_3 purchase -> still scored independently of active roster!
        { id: 'm-oldtech', product_id: CROSSCHECK_ID, technician_id: TECH_3, movement_type: 'restock', quantity: 128, unit: 'fl_oz', cost_used: 30.90, created_at: '2026-11-28T14:00:00Z', metadata: { orderNumber: 'INV-OLDTECH' } },
        // Unassigned purchase with 2 active techs -> retained explicitly in scorecard!
        { id: 'm-unassigned', product_id: CROSSCHECK_ID, technician_id: null, movement_type: 'restock', quantity: 128, unit: 'fl_oz', cost_used: 30.90, created_at: '2026-11-29T14:00:00Z', metadata: { orderNumber: 'INV-UNASS' } },
      ],
    });
    const res1 = await shadow.runAutoInventoryShadowSweep({ conn, now: new Date('2026-12-04T12:17:00Z'), notify: async () => ({ id: 'a-2' }) });
    const c1 = res1.recommendations.find((r) => r.technicianId === TECH_1);
    const c2 = res1.recommendations.find((r) => r.technicianId === TECH_2);
    // TECH_1: only v-null counts (hold and day-11 excluded); balance = 1.0 base + 1.0 (m-move) = 2.0
    expect(c1.projectedDemandContainers).toBe(Math.round(((1 * 0.7 * 2.5) / 128) * 10000) / 10000);
    expect(c1.estimatedContainers).toBe(2.0);
    // TECH_2: balance = 1.0 base + 1.0 (m-rec resolved via req-rec!) = 2.0; typed callback excluded; live vendor order keeps recommendation 0
    expect(c2.estimatedContainers).toBe(2.0);
    expect(c2.projectedDemandContainers).toBe(Math.round(((1 * 0.7 * 2.5) / 128) * 10000) / 10000);
    expect(c2.recommendedContainers).toBe(0);
    // All 4 purchases scored (including inactive TECH_3 and unassigned m-unassigned!)
    expect(res1.scorecard.actualBaseBuys).toBe(4);
    expect(res1.scorecard.actualSpendCents).toBe(4 * 3090);

    // Simulate attributeMovementTechnician reassigning m-move in place from TECH_1 -> TECH_2
    conn._tables.scheduled_services.push({ id: 'v-2-next', technician_id: TECH_2, scheduled_date: '2026-12-15', customer_id: 'c-2n', status: 'confirmed', service_type: 'Quarterly Pest Control Service', service_key_snapshot: 'pest_general_quarterly' });
    // Seed 60 completed visits on TECH_3 so company physics clamp allows normal ordering while TECH_1's balance stays unaffected
    for (let i = 0; i < 60; i += 1) {
      conn._tables.scheduled_services.push({ id: `v-hist-${i}`, technician_id: TECH_3, scheduled_date: '2026-11-20', status: 'completed', service_type: 'Quarterly Pest Control Service', service_key_snapshot: 'pest_general_quarterly' });
    }
    conn._tables.product_inventory_movements.find((m) => m.id === 'm-move').technician_id = TECH_2;
    const res2 = await shadow.runAutoInventoryShadowSweep({ conn, now: new Date('2026-12-11T12:17:00Z'), notify: async () => ({ id: 'a-3' }) });
    expect(res2.recommendations.find((r) => r.technicianId === TECH_1).estimatedContainers).toBe(1.0);
    expect(res2.recommendations.find((r) => r.technicianId === TECH_2).estimatedContainers).toBe(3.0);
    // Verify unit_size_oz scaling: $30.00 for 96 oz -> $40.00 (4000 cents) per recommended 128 oz jug!
    expect(res2.recommendations.find((r) => r.technicianId === TECH_1).estimatedSpendCents).toBe(4000);
  });

  test('carries aging stock past 56d via fixed baseline, splits Crosscheck termite buys, and rejects mismatched invoice line totals', async () => {
    const conn = createFakeKnex({
      technicians: [{ id: TECH_1, name: 'Adam', active: true, supply_store: 'SiteOne #238' }],
      products_catalog: [{ id: CROSSCHECK_ID, name: 'LESCO Crosscheck Plus', active: true, inventory_unit: 'fl_oz', best_price: 30.90, unit_size_oz: 128 }],
      scheduled_services: [
        // Canonical Waves termite labels ("Pre-Slab Termiticide Treatment", "Termidor Trench") must trigger termite split!
        { id: 'v-termite', technician_id: TECH_1, scheduled_date: '2026-12-01', status: 'completed', service_type: 'Pre-Slab Termiticide Treatment' },
        { id: 'v-up', technician_id: TECH_1, scheduled_date: '2026-12-06', customer_id: 'c-1', status: 'confirmed', service_type: 'Quarterly Pest Control Service', service_key_snapshot: 'pest_general_quarterly' },
      ],
      // State row created Oct 20 -> immutable baselineStart = Aug 25 (keeps Oct 1 bottle alive even on Dec 4!)
      auto_inventory_truck_sku_state: [
        { technician_id: TECH_1, product_id: CROSSCHECK_ID, stream: 'base_pest', calibrated_rate_per_unit: 2.5, estimated_containers: 2.0, created_at: '2026-10-20T12:17:00Z', last_evaluated_at: '2026-11-27T12:17:00Z' },
      ],
      product_inventory_movements: [
        // 64-day-old unused bottle (Oct 1, >56d ago!) stays on truck because Oct 1 >= fixed baselineStart (Aug 25)
        { id: 'm-aged', product_id: CROSSCHECK_ID, technician_id: TECH_1, movement_type: 'restock', quantity: 128, unit: 'fl_oz', created_at: '2026-10-01T14:00:00Z' },
        // 2-gal Crosscheck bought for termite pre-treat within +-2d -> excluded from base stock!
        { id: 'm-cc-termite', product_id: CROSSCHECK_ID, technician_id: TECH_1, movement_type: 'restock', quantity: 256, unit: 'fl_oz', created_at: '2026-12-01T14:00:00Z', metadata: { orderNumber: 'INV-CC-T' } },
        // Receipt whose re-extracted PDF line changed title -> must reject mismatched spend (actualSpendCents = null)
        { id: 'm-mismatch', product_id: CROSSCHECK_ID, technician_id: TECH_1, movement_type: 'restock', quantity: 128, unit: 'fl_oz', created_at: '2026-11-25T14:00:00Z', metadata: { emailId: 'e-mis' } },
      ],
      purchase_receipt_lines: [
        { id: 'prl-m', movement_id: 'm-mismatch', email_id: 'e-mis', vendor: 'siteone', order_number: 'INV-MIS', shipment_key: 's-m', line_no: 1, raw_title: 'LESCO Crosscheck Plus 1 Gal', quantity: 1 },
      ],
      emails: [{ id: 'e-mis', received_at: '2026-11-25T14:00:00Z' }],
      email_attachments: [
        // Wrong invoice attachment first (different invoice_number), plus tampered math on matching invoice -> both must be rejected!
        { email_id: 'e-mis', is_invoice: true, extracted_data: { invoice_number: 'OTHER-999', invoice_date: '2026-10-01', subtotal: 99, total: 99, line_items: [{ description: 'LESCO Crosscheck Plus 1 Gal', quantity: 1, unit_price: 99, total: 99 }] } },
        { email_id: 'e-mis', is_invoice: true, extracted_data: { invoice_number: 'INV-MIS', invoice_date: '2026-11-25', subtotal: 30.90, total: 30.90, line_items: [{ description: 'LESCO Crosscheck Plus 1 Gal', quantity: 1, unit_price: 30.90, total: 999.00 }] } },
      ],
    });
    const res = await shadow.runAutoInventoryShadowSweep({ conn, now: new Date('2026-12-04T12:17:00Z'), notify: async () => ({ id: 'a-4' }) });
    // Balance: 1.0 base + 1.0 (aged Oct 1 bottle preserved!) + 1.0 (m-mismatch) = 3.0; 2-gal termite Crosscheck excluded!
    expect(res.recommendations[0].estimatedContainers).toBe(3.0);
    // Tampered line math ($999 != 1 * $30.90) rejected -> actualSpendCents is null!
    expect(res.scorecard.actualSpendCents).toBeNull();
  });

  test.each([['one invoice', (own) => own], ['several invoices in one PDF', (own, other) => ({ invoices: [other, own] })]])('reads a receipt line\'s cost from a stored extraction of %s', async (_label, store) => {
    const line = (price) => ({ description: 'LESCO Crosscheck Plus 1 Gal', quantity: 1, unit_price: price, total: price });
    const own = { invoice_number: 'INV-OWN', invoice_date: '2026-11-25', subtotal: 30, total: 30, line_items: [line(30)] };
    const other = { invoice_number: 'INV-OTHER', invoice_date: '2026-11-25', subtotal: 99, total: 99, line_items: [line(99)] };
    const conn = createFakeKnex({
      technicians: [{ id: TECH_1, name: 'Adam', active: true, supply_store: 'SiteOne #238' }],
      products_catalog: [{ id: CROSSCHECK_ID, name: 'LESCO Crosscheck Plus', active: true, inventory_unit: 'fl_oz', best_price: 30.90, unit_size_oz: 128 }],
      scheduled_services: [{ id: 'v-up', technician_id: TECH_1, scheduled_date: '2026-12-06', customer_id: 'c-1', status: 'confirmed', service_type: 'Quarterly Pest Control Service', service_key_snapshot: 'pest_general_quarterly' }],
      product_inventory_movements: [{ id: 'm-own', product_id: CROSSCHECK_ID, technician_id: TECH_1, movement_type: 'restock', quantity: 128, unit: 'fl_oz', created_at: '2026-11-25T14:00:00Z', metadata: { emailId: 'e-own' } }],
      purchase_receipt_lines: [{ id: 'prl-own', movement_id: 'm-own', email_id: 'e-own', vendor: 'siteone', order_number: 'INV-OWN', shipment_key: 'INV-OWN', line_no: 1, raw_title: 'LESCO Crosscheck Plus 1 Gal', quantity: 1 }],
      emails: [{ id: 'e-own', received_at: '2026-11-25T14:00:00Z' }],
      email_attachments: [{ email_id: 'e-own', is_invoice: true, extracted_data: store(own, other) }],
    });
    const res = await shadow.runAutoInventoryShadowSweep({ conn, now: new Date('2026-12-04T12:17:00Z'), notify: async () => ({ id: 'a-own' }) });
    expect(res.scorecard.actualSpendCents).toBe(3000);
  });

  test('credits sole-tech pre-baseline garage transfer and keeps historical unassigned attribution when tech 2 joins', async () => {
    const conn = createFakeKnex({
      technicians: [
        { id: TECH_1, name: 'Adam', active: true, supply_store: 'SiteOne #238' },
        { id: TECH_2, name: 'Tech 2', active: true, supply_store: 'SiteOne #9' },
      ],
      products_catalog: [{ id: TAURUS_ID, name: 'Taurus SC', active: true, inventory_unit: 'fl_oz', best_price: 86.63, unit_size_oz: 78 }],
      scheduled_services: [
        // Nov 10: ONLY TECH_1 was active in the 30 days up to Nov 10!
        { id: 'v-solo', technician_id: TECH_1, scheduled_date: '2026-11-05', status: 'completed', service_type: 'Quarterly Pest Control Service', service_key_snapshot: 'pest_general_quarterly' },
        // Dec 1: TECH_2 joins later!
        { id: 'v-t2', technician_id: TECH_2, scheduled_date: '2026-12-05', customer_id: 'c-2', status: 'confirmed', service_type: 'Quarterly Pest Control Service', service_key_snapshot: 'pest_general_quarterly' },
        { id: 'v-t1', technician_id: TECH_1, scheduled_date: '2026-12-05', customer_id: 'c-1', status: 'confirmed', service_type: 'Quarterly Pest Control Service', service_key_snapshot: 'pest_general_quarterly' },
      ],
      product_inventory_movements: [
        // Pre-baseline garage bottle transferred onto TECH_1 on Nov 8 (no unassigned restock in replay yet -> MUST credit +1.0!)
        { id: 'm-pre-xfer', product_id: TAURUS_ID, technician_id: TECH_1, movement_type: 'tech_transfer', quantity: 78, unit: 'fl_oz', created_at: '2026-11-08T14:00:00Z', metadata: { source: 'garage_transfer', fromTechnicianId: null } },
        // Nov 10 unassigned restock when ONLY TECH_1 was active -> inferred to TECH_1
        { id: 'm-nov10', product_id: TAURUS_ID, technician_id: null, movement_type: 'restock', quantity: 78, unit: 'fl_oz', created_at: '2026-11-10T14:00:00Z' },
        // Nov 11 garage transfer (fromTechnicianId: null -> TECH_2) reconciles across trucks: TECH_1 yields inferred bottle to TECH_2 (ZERO double-credit!)
        { id: 'm-nov11-xfer', product_id: TAURUS_ID, technician_id: TECH_2, movement_type: 'tech_transfer', quantity: 78, unit: 'fl_oz', created_at: '2026-11-11T14:00:00Z', metadata: { source: 'garage_transfer', fromTechnicianId: null } },
        // Damaged/lost write-off on TECH_2 (-0.5 bottle) + undone write-off (ignored)
        { id: 'm-loss', product_id: TAURUS_ID, technician_id: TECH_2, movement_type: 'damaged_lost', quantity: -39, unit: 'fl_oz', created_at: '2026-11-12T14:00:00Z' },
        // Amazon delivery email without order_date -> credits stock on TECH_2 (+1.0) but withholds scorecard timing credit!
        { id: 'm-amz', product_id: TAURUS_ID, technician_id: TECH_2, movement_type: 'restock', quantity: 78, unit: 'fl_oz', created_at: '2026-12-01T14:00:00Z', metadata: { emailId: 'e-amz' } },
      ],
      purchase_receipt_lines: [{ id: 'prl-amz', movement_id: 'm-amz', email_id: 'e-amz', vendor: 'amazon', order_number: 'AMZ-1', shipment_key: 'sh-1', line_no: 1 }],
      emails: [{ id: 'e-amz', received_at: '2026-12-01T14:00:00Z' }],
    });
    const res = await shadow.runAutoInventoryShadowSweep({ conn, now: new Date('2026-12-04T12:17:00Z'), notify: async () => ({ id: 'a-5' }) });
    const t1 = res.recommendations.find((r) => r.technicianId === TECH_1);
    const t2 = res.recommendations.find((r) => r.technicianId === TECH_2);
    // TECH_1: 1.0 base - 0.0205 (v-solo) + 1.0 (pre-baseline transfer) + 1.0 (Nov 10 inferred) - 1.0 (rebalanced to TECH_2) = 1.9795
    expect(t1.estimatedContainers).toBeCloseTo(1.9795, 3);
    // TECH_2: 1.0 base + 1.0 (received from garage transfer) - 0.5 (damaged_lost) + 1.0 (m-amz) = 2.5
    expect(t2.estimatedContainers).toBe(2.5);
    // Amazon delivery email without order_date is excluded from prediction scoring AND counted as unresolved timing (withholding readyForLive)
    expect(res.scorecard.actualBaseBuys).toBe(1);
    expect(res.scorecard.unresolvedTimingCount).toBe(1);
    expect(res.scorecard.readyForLive).toBe(false);
  });

  test('reconciles explicit receipts and termite purchases across garage transfers, and excludes Taurus-ineligible homes from Taurus demand', async () => {
    const conn = createFakeKnex({
      technicians: [{ id: TECH_1, name: 'Adam', active: true, supply_store: 'SiteOne #238' }],
      products_catalog: [
        { id: TAURUS_ID, name: 'Taurus SC', active: true, inventory_unit: 'fl_oz', best_price: 86.63, unit_size_oz: 78 },
        { id: CROSSCHECK_ID, name: 'LESCO Crosscheck Plus', active: true, inventory_unit: 'fl_oz', best_price: 30.90, unit_size_oz: 128 },
      ],
      scheduled_services: [
        // Completed termite job on Dec 1 explaining the 2-bottle termite purchase below
        { id: 'v-termite', technician_id: TECH_1, scheduled_date: '2026-12-01', status: 'completed', service_type: 'Pre-Slab Termiticide Treatment' },
        // Upcoming pest visit for customer c-maxed who already used 4 Taurus applications this year (Taurus-ineligible, Crosscheck-eligible!)
        { id: 'v-maxed', technician_id: TECH_1, scheduled_date: '2026-12-06', customer_id: 'c-maxed', property_id: 'p-maxed', status: 'confirmed', service_type: 'Quarterly Pest Control Service', service_key_snapshot: 'pest_general_quarterly' },
      ],
      // 4 prior low-rate Taurus applications in 2026 at c-maxed / p-maxed -> yearly label cap exhausted!
      taurus_ledger_rows: [1, 2, 3, 4].map((i) => ({
        id: `pah-${i}`, service_record_id: `sr-${i}`, q_customer_id: 'c-maxed', q_property_id: 'p-maxed',
        application_date: `2026-0${i}-15`, quantity_applied: 1.6, quantity_unit: 'fl_oz',
      })),
      product_inventory_movements: [
        // Explicit Crosscheck receipt on TECH_1 (+1 jug) followed by garage transfer to TECH_1 -> MUST stay 1 jug (NOT 2!)
        { id: 'm-exp', product_id: CROSSCHECK_ID, technician_id: TECH_1, movement_type: 'restock', quantity: 128, unit: 'fl_oz', created_at: '2026-11-20T14:00:00Z' },
        { id: 'm-exp-gt', product_id: CROSSCHECK_ID, technician_id: TECH_1, movement_type: 'tech_transfer', quantity: 128, unit: 'fl_oz', created_at: '2026-11-21T14:00:00Z', metadata: { source: 'garage_transfer', fromTechnicianId: null } },
        // 2-bottle termite Taurus purchase followed by 2-bottle garage transfer to TECH_1 -> termite stream preserved, base stock stays 1.0!
        { id: 'm-t-buy', product_id: TAURUS_ID, technician_id: TECH_1, movement_type: 'restock', quantity: 156, unit: 'fl_oz', created_at: '2026-12-01T10:00:00Z', metadata: { orderNumber: 'INV-T-9' } },
        { id: 'm-t-gt', product_id: TAURUS_ID, technician_id: TECH_1, movement_type: 'tech_transfer', quantity: 156, unit: 'fl_oz', created_at: '2026-12-01T12:00:00Z', metadata: { source: 'garage_transfer', fromTechnicianId: null } },
      ],
    });
    const res = await shadow.runAutoInventoryShadowSweep({ conn, now: new Date('2026-12-04T12:17:00Z'), notify: async () => ({ id: 'a-p2' }) });
    const taurus = res.recommendations.find((r) => r.productId === TAURUS_ID);
    const cross = res.recommendations.find((r) => r.productId === CROSSCHECK_ID);
    // Explicit Crosscheck receipt + garage transfer = 1.0 base + 1.0 (NOT +2.0!) = 2.0
    expect(cross.estimatedContainers).toBe(2.0);
    expect(cross.projectedDemandContainers).toBeGreaterThan(0);
    // Termite Taurus purchase + garage transfer stays out of base stock (1.0 spare only), AND Taurus-ineligible visit projects 0 demand -> 0 recommended!
    expect(taurus.estimatedContainers).toBe(1.0);
    expect(taurus.projectedDemandContainers).toBe(0);
    expect(taurus.recommendedContainers).toBe(0);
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
