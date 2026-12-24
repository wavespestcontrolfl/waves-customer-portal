/**
 * Guard tests for PR 2: live Friday SiteOne Will Call auto-ordering for
 * Taurus SC + LESCO Crosscheck Plus only (owner 2026-12-04 "build live now").
 * Verifies every Fable guardrail: SiteOne source filter, same-day ET expiry,
 * $200/order & $450/month isolated caps, 2-bottle Taurus clamp, SKU allowlist,
 * Branch #238 guard, server never-claim, and Mac live kill-switch stop.
 */
const shadow = require('../services/procurement/auto-inventory-shadow');
const dispatch = require('../services/procurement/order-dispatch');
const { liveStopReason } = require('../scripts/siteone-mac-order-run');
const { fullAutoInventoryLive } = require('../config/feature-gates');
const siteoneClose = require('../services/purchase-receipts/siteone-request-close');

function makeDb(initial = {}) {
  const tables = {
    products_catalog: [],
    vendors: [],
    vendor_pricing: [],
    product_restock_requests: [],
    vendor_orders: [],
    notifications: [],
    audit_log: [],
    ...initial,
  };
  let seq = 1;

  function applyWhere(rows, conds) {
    return rows.filter((row) => conds.every((fn) => fn(row)));
  }

  function query(rawTable) {
    const [tableName] = String(rawTable).split(/\s+as\s+/i).map((s) => s.trim());
    const conds = [];
    const joins = [];
    let sumSpec = null;

    const matchCol = (row, col) => {
      const k = String(col).includes('.') ? String(col).split('.').pop() : col;
      if (k in row) return row[k];
      for (const j of joins) {
        if (String(col).startsWith(`${j.alias}.`)) {
          const jk = String(col).slice(j.alias.length + 1);
          return row.__joined?.[j.alias]?.[jk];
        }
      }
      return undefined;
    };

    const q = {
      leftJoin(target, a, b) {
        const [tName, tAlias] = String(target).split(/\s+as\s+/i).map((s) => s.trim());
        joins.push({ table: tName, alias: tAlias || tName, a, b });
        return q;
      },
      join(target, a, b) { return q.leftJoin(target, a, b); },
      where(a, b, c) {
        if (typeof a === 'function') {
          const sub = {
            orConds: [],
            where(k, v) { sub.orConds.push((r) => matchCol(r, k) === v); return sub; },
            whereNull(k) { sub.orConds.push((r) => matchCol(r, k) == null); return sub; },
            orWhereNot(k, v) { sub.orConds.push((r) => matchCol(r, k) !== v); return sub; },
            orWhereRaw() { sub.orConds.push(() => true); return sub; },
          };
          a.call(sub, sub);
          conds.push((r) => sub.orConds.some((fn) => fn(r)));
        } else if (typeof a === 'object' && a !== null) {
          for (const [k, v] of Object.entries(a)) conds.push((r) => matchCol(r, k) === v);
        } else if (c !== undefined) {
          conds.push((r) => {
            const val = matchCol(r, a);
            if (b === '>=') return val >= c;
            if (b === '<') return val < c;
            if (b === '<=') return val <= c;
            return val === c;
          });
        } else {
          conds.push((r) => matchCol(r, a) === b);
        }
        return q;
      },
      whereNot(a, b) { conds.push((r) => matchCol(r, a) !== b); return q; },
      whereIn(a, vals) { conds.push((r) => vals.includes(matchCol(r, a))); return q; },
      whereNotIn(a, vals) { conds.push((r) => !vals.includes(matchCol(r, a))); return q; },
      whereNotNull(a) { conds.push((r) => matchCol(r, a) != null); return q; },
      whereNull(a) { conds.push((r) => matchCol(r, a) == null); return q; },
      whereRaw(sql, bindings = []) {
        if (sql.includes("shadowRunDate")) {
          conds.push((r) => String((r.metadata || {}).shadowRunDate || '') < bindings[0]);
        } else if (sql.includes("revokedAt")) {
          conds.push((r) => !(r.evidence && r.evidence.revokedAt));
        } else if (sql.includes('NOT EXISTS (SELECT 1 FROM vendor_orders')) {
          conds.push((r) => !tables.vendor_orders.some((vo) => vo.restock_request_id === r.id
            && !(vo.status === 'needs_review' && String(vo.error || '').startsWith('dry_run:') && vo.placed_at == null)));
        } else if (sql.includes('NOT EXISTS (SELECT 1 FROM product_restock_requests')) {
          conds.push((r) => !tables.product_restock_requests.some((p) => p.id === r.restock_request_id && p.source === bindings[0]));
        } else if (sql.includes('EXISTS (SELECT 1 FROM product_restock_requests')) {
          conds.push((r) => tables.product_restock_requests.some((p) => p.id === r.restock_request_id && p.source === bindings[0]));
        }
        return q;
      },
      whereNotExists(fn) {
        if (String(fn).includes('vendor_orders')) {
          const skipDryRun = String(fn).includes("dry_run:%");
          conds.push((r) => !tables.vendor_orders.some((vo) => vo.restock_request_id === r.id
            && (!skipDryRun || !(vo.status === 'needs_review' && String(vo.error || '').startsWith('dry_run:') && vo.placed_at == null))));
        }
        return q;
      },
      orderBy() { return q; },
      forUpdate() { return q; },
      forShare() { return q; },
      select() { return q; },
      sum(spec) { sumSpec = spec; return q; },
      _resolve() {
        let rows = (tables[tableName] || []).map((r) => ({ ...r }));
        if (joins.length) {
          rows = rows.map((r) => {
            const joined = {};
            for (const j of joins) {
              const lk = j.b.split('.').pop();
              const rk = j.a.split('.').pop();
              joined[j.alias] = (tables[j.table] || []).find((jr) => jr[rk] === r[lk]) || null;
            }
            return { ...r, __joined: joined };
          });
        }
        rows = applyWhere(rows, conds);
        if (sumSpec) {
          const [[outKey, col]] = Object.entries(sumSpec);
          const total = rows.reduce((s, r) => s + Number(matchCol(r, col) || 0), 0);
          return [{ [outKey]: total }];
        }
        return rows;
      },
      first() { return Promise.resolve(q._resolve()[0] || null); },
      then(res, rej) { return Promise.resolve(q._resolve()).then(res, rej); },
      insert(row) {
        const saved = { id: row.id || `id-${seq++}`, ...row };
        tables[tableName] = tables[tableName] || [];
        tables[tableName].push(saved);
        return {
          onConflict() { return this; },
          merge() { return { whereRaw() { return { returning: () => Promise.resolve([saved]) }; }, returning: () => Promise.resolve([saved]) }; },
          ignore() { return { returning: () => Promise.resolve([saved]) }; },
          returning() { return Promise.resolve([saved]); },
        };
      },
      update(patch) {
        const matched = q._resolve();
        let count = 0;
        for (const m of matched) {
          const orig = (tables[tableName] || []).find((r) => r.id === m.id);
          if (orig) { Object.assign(orig, patch); count += 1; }
        }
        return Promise.resolve(count);
      },
      delete() {
        const matchedIds = new Set(q._resolve().map((m) => m.id));
        const before = (tables[tableName] || []).length;
        tables[tableName] = (tables[tableName] || []).filter((r) => !matchedIds.has(r.id));
        return Promise.resolve(before - tables[tableName].length);
      },
    };
    return q;
  }

  const conn = (t) => query(t);
  conn.raw = (sql) => sql;
  conn.schema = { hasTable: async () => true };
  conn.transaction = async (fn) => fn(conn);
  conn._tables = tables;
  return conn;
}

describe('PR 2 full-auto SiteOne ordering guards', () => {
  test('fullAutoInventoryLive is dark by default and strict === "true"', () => {
    expect(fullAutoInventoryLive({})).toBe(false);
    expect(fullAutoInventoryLive({ GATE_FULL_AUTO_INVENTORY: '1' })).toBe(false);
    expect(fullAutoInventoryLive({ GATE_FULL_AUTO_INVENTORY: 'false' })).toBe(false);
    expect(fullAutoInventoryLive({ GATE_FULL_AUTO_INVENTORY: 'true' })).toBe(true);
  });

  test('SKU allowlist admits only Taurus SC and LESCO Crosscheck Plus', () => {
    expect(shadow.isTrackedBaseSku('Taurus SC')).toBe(true);
    expect(shadow.isTrackedBaseSku('LESCO Crosscheck Plus')).toBe(true);
    expect(shadow.isTrackedBaseSku('LESCO Cross-Check Plus')).toBe(true);
    expect(shadow.isTrackedBaseSku('Atticus Antapex WSG')).toBe(false);
    expect(shadow.isTrackedBaseSku('LESCO 10-0-22 Fertilizer')).toBe(false);
  });

  test('maxContainersUnderPerOrderCap clamps Taurus SC to 2 bottles under $200 cap (never silently failing on 3)', () => {
    expect(shadow.maxContainersUnderPerOrderCap(8663, 20000)).toBe(2);
    expect(shadow.maxContainersUnderPerOrderCap(3090, 20000)).toBe(3);
    expect(shadow.maxContainersUnderPerOrderCap(25000, 20000)).toBe(0);
  });

  test('enqueueAutoInventoryOrder refuses non-#238 and missing branches', async () => {
    const conn = makeDb();
    for (const branchStoreId of ['9', null, '']) {
      const res = await shadow.enqueueAutoInventoryOrder(conn, {
        spec: shadow.TRACKED_BASE_SKUS[0],
        product: { id: 'p-1', name: 'Taurus SC', inventory_unit: 'fl_oz' },
        tech: { id: 't-2', name: 'Tech 2' },
        branchStoreId,
        containers: 1,
        unitPriceCents: 8663,
        today: '2026-12-04',
        now: new Date('2026-12-04T11:15:00Z'),
      });
      expect(res).toEqual({ skipped: 'unapproved_branch' });
    }
    expect(conn._tables.product_restock_requests).toHaveLength(0);
  });

  test('expireStaleAutoInventoryRequests cancels stale open and dry-run rows, never ordered or live-claim rows', async () => {
    const conn = makeDb({
      product_restock_requests: [
        { id: 'r-old-open', status: 'open', source: 'auto_inventory', metadata: { shadowRunDate: '2026-11-27' } },
        { id: 'r-old-dry', status: 'open', source: 'auto_inventory', metadata: { shadowRunDate: '2026-11-27' } },
        { id: 'r-old-live-claim', status: 'open', source: 'auto_inventory', metadata: { shadowRunDate: '2026-11-27' } },
        { id: 'r-today-open', status: 'open', source: 'auto_inventory', metadata: { shadowRunDate: '2026-12-04' } },
        { id: 'r-old-ordered', status: 'ordered', source: 'auto_inventory', metadata: { shadowRunDate: '2026-11-27' } },
      ],
      vendor_orders: [
        { id: 'vo-dry', restock_request_id: 'r-old-dry', status: 'needs_review', error: 'dry_run:ok', placed_at: null },
        { id: 'vo-live', restock_request_id: 'r-old-live-claim', status: 'needs_review', error: 'ambiguous_after_submit', placed_at: new Date() },
      ],
    });
    const cancelled = await shadow.expireStaleAutoInventoryRequests(conn, '2026-12-04');
    expect(cancelled).toBe(2);
    expect(conn._tables.product_restock_requests.find((r) => r.id === 'r-old-open').status).toBe('cancelled');
    expect(conn._tables.product_restock_requests.find((r) => r.id === 'r-old-dry').status).toBe('cancelled');
    expect(conn._tables.product_restock_requests.find((r) => r.id === 'r-old-live-claim').status).toBe('open');
    expect(conn._tables.product_restock_requests.find((r) => r.id === 'r-today-open').status).toBe('open');
    expect(conn._tables.product_restock_requests.find((r) => r.id === 'r-old-ordered').status).toBe('ordered');
  });

  test('siteone-request-close recognizes auto_inventory ordered requests', () => {
    expect(siteoneClose.isRobotOrderedRequest({ status: 'ordered', source: 'auto_inventory' })).toBe(true);
    expect(siteoneClose.isRobotOrderedRequest({ status: 'ordered', source: 'auto_reorder' })).toBe(true);
    expect(siteoneClose.isRobotOrderedRequest({ status: 'ordered', source: 'manual' })).toBe(false);
  });

  test('autoInventoryPackMismatch blocks oversized vendor pack volume even when container count matches', () => {
    const req = { metadata: { containers: 1, packSizeUnits: 78, packUnit: 'fl_oz' } };
    expect(dispatch._internals.autoInventoryPackMismatch(req, { quantity: 1, packSize: '78 fl_oz' })).toBeNull();
    expect(dispatch._internals.autoInventoryPackMismatch(req, { quantity: 1, packSize: '156 fl_oz' })).toMatchObject({ reason: 'pack_volume_mismatch' });
    const reqCc = { metadata: { containers: 1, packSizeUnits: 128, packUnit: 'fl_oz' } };
    expect(dispatch._internals.autoInventoryPackMismatch(reqCc, { quantity: 1, packSize: '1 gal' })).toBeNull();
  });

  test('order-dispatch skips stale-date, gated-off, server-runner, and legacy SiteOne requests when full-auto is on', async () => {
    const siteoneVendor = { id: 'v-so', name: 'SiteOne', code: 'siteone', active: true, updated_at: new Date() };
    const taurus = { id: 'p-taurus', name: 'Taurus SC', active: true, auto_reorder_enabled: true, inventory_on_hand: 0, low_stock_threshold: 82, auto_reorder_vendor_id: 'v-so', reorder_quantity: 78, inventory_unit: 'fl_oz' };
    const otherProd = { id: 'p-other', name: 'LESCO 10-0-22', active: true, auto_reorder_enabled: true, inventory_on_hand: 0, low_stock_threshold: 5, auto_reorder_vendor_id: 'v-so', reorder_quantity: 5, inventory_unit: 'each' };
    const conn = makeDb({
      vendors: [siteoneVendor],
      products_catalog: [taurus, otherProd],
      product_restock_requests: [
        { id: 'r-stale', product_id: 'p-taurus', status: 'open', source: 'auto_inventory', requested_quantity: 78, unit: 'fl_oz', metadata: { vendorId: 'v-so', branchStoreId: '238', shadowRunDate: '2026-11-27', containers: 1, packSizeUnits: 78, packUnit: 'fl_oz' } },
        { id: 'r-today', product_id: 'p-taurus', status: 'open', source: 'auto_inventory', requested_quantity: 78, unit: 'fl_oz', metadata: { vendorId: 'v-so', branchStoreId: '238', shadowRunDate: '2026-12-04', containers: 1, packSizeUnits: 78, packUnit: 'fl_oz' } },
        { id: 'r-legacy-so', product_id: 'p-other', status: 'open', source: 'auto_reorder', requested_quantity: 5, unit: 'each', metadata: { vendorId: 'v-so' } },
      ],
    });
    const now = new Date('2026-12-04T11:30:00Z'); // 2026-12-04 ET
    const prevGate = process.env.GATE_AUTO_ORDER;
    const prevSoGate = process.env.GATE_AUTO_ORDER_SITEONE;
    process.env.GATE_AUTO_ORDER = 'true';
    process.env.GATE_AUTO_ORDER_SITEONE = 'true';
    try {
      const macAdapter = { siteone: { key: 'siteone-cdp', quotesAtPlace: true, packagedQuantity: true, loginRequired: false, configured: () => true } };
      const remoteAdapter = { siteone: { remoteRunner: true } };
      const envOn = { GATE_AUTO_ORDER: 'true', GATE_AUTO_ORDER_SITEONE: 'true', GATE_FULL_AUTO_INVENTORY: 'true', SITEONE_ORDER_RUNNER: 'mac', SITEONE_APPROVED_STORE_ID: '238' };
      const envWrongBranch = { ...envOn, SITEONE_APPROVED_STORE_ID: '9' };
      const envOff = { GATE_AUTO_ORDER: 'true', GATE_AUTO_ORDER_SITEONE: 'true', GATE_FULL_AUTO_INVENTORY: 'false', SITEONE_ORDER_RUNNER: 'mac', SITEONE_APPROVED_STORE_ID: '238' };
      const envServer = { GATE_AUTO_ORDER: 'true', GATE_AUTO_ORDER_SITEONE: 'true', GATE_FULL_AUTO_INVENTORY: 'true', SITEONE_APPROVED_STORE_ID: '238' };

      const alerts = [];
      const notify = async (cat, title, body, opts) => { alerts.push({ cat, title, body, opts }); return { id: `n-${alerts.length}` }; };

      // 1. Stale date refused without cancelling or ordering, and alerts once via request-id dedupeKey
      const stale = await dispatch.dispatchRestockOrder('r-stale', { conn, notify, adapters: macAdapter, now, env: envOn, onlyAdapters: ['siteone'] });
      expect(stale.skipped).toBe('auto_inventory_stale_date');
      expect(stale.missedAlerted).toBe(true);
      expect(alerts[0].opts.dedupeKey).toBe('auto-reorder:r-stale');

      // 2. Gate off refused without cancelling or manual bell
      const gated = await dispatch.dispatchRestockOrder('r-today', { conn, notify, adapters: macAdapter, now, env: envOff, onlyAdapters: ['siteone'] });
      expect(gated.skipped).toBe('auto_inventory_gated');
      expect(conn._tables.product_restock_requests.find((r) => r.id === 'r-today').status).toBe('open');

      // 3. Server runner NEVER claims auto_inventory
      const srv = await dispatch.dispatchRestockOrder('r-today', { conn, notify, adapters: remoteAdapter, now, env: envServer });
      expect(srv.skipped).toBe('auto_inventory_mac_only');

      // 4. Non-#238 Mac store binding refused before checkout
      const wrongStore = await dispatch.dispatchRestockOrder('r-today', { conn, notify, adapters: macAdapter, now, env: envWrongBranch, onlyAdapters: ['siteone'] });
      expect(wrongStore.skipped).toBe('auto_inventory_branch_mismatch');

      // 5. Legacy auto_reorder on SiteOne is blocked when full-auto is active (prevents buying unapproved SiteOne SKUs)
      const legacy = await dispatch.dispatchRestockOrder('r-legacy-so', { conn, notify, adapters: macAdapter, now, env: envOn, onlyAdapters: ['siteone'] });
      expect(legacy.skipped).toBe('siteone_full_auto_only');
    } finally {
      if (prevGate === undefined) delete process.env.GATE_AUTO_ORDER; else process.env.GATE_AUTO_ORDER = prevGate;
      if (prevSoGate === undefined) delete process.env.GATE_AUTO_ORDER_SITEONE; else process.env.GATE_AUTO_ORDER_SITEONE = prevSoGate;
    }
  });

  test('reserveUnderCaps enforces $200/order and $450/month isolated from Sticker Mule monthly spend', async () => {
    const now = new Date();
    const conn = makeDb({
      product_restock_requests: [
        { id: 'r-sm', source: 'auto_reorder' },
        { id: 'r-ai-1', source: 'auto_inventory' },
        { id: 'r-ai-2', source: 'auto_inventory' },
      ],
      vendor_orders: [
        // $350 Sticker Mule spend this month must NOT starve auto_inventory's $450/mo cap
        { id: 'vo-sm', restock_request_id: 'r-sm', status: 'placed', amount_cents: 35000, placed_at: now, created_at: now, evidence: {} },
        // $300 prior auto_inventory spend this month
        { id: 'vo-ai-1', restock_request_id: 'r-ai-1', status: 'placed', amount_cents: 30000, placed_at: now, created_at: now, evidence: {} },
        { id: 'vo-ai-2', restock_request_id: 'r-ai-2', status: 'placing', amount_cents: null, created_at: now, evidence: {} },
      ],
    });
    // Over $200 per-order cap refused
    const overOrder = await dispatch.reserveUnderCaps(conn, 'vo-ai-2', 20001, { capsOverride: shadow.AUTO_INVENTORY_CAPS });
    expect(overOrder.ok).toBe(false);
    expect(overOrder.reason).toBe('over_per_order_cap');

    // $150 fits ($300 + $150 = $450 <= $450), ignoring Sticker Mule's $350
    const fits = await dispatch.reserveUnderCaps(conn, 'vo-ai-2', 15000, { capsOverride: shadow.AUTO_INVENTORY_CAPS });
    expect(fits.ok).toBe(true);

    // $151 exceeds auto_inventory's $450 monthly cap ($300 + $151 = $451 > $450)
    const overMonth = await dispatch.reserveUnderCaps(conn, 'vo-ai-2', 15100, { capsOverride: shadow.AUTO_INVENTORY_CAPS });
    expect(overMonth.ok).toBe(false);
    expect(overMonth.reason).toBe('over_monthly_cap');
  });

  test('splitAllocatedRestock distributes shared Branch #238 receipt containers and spend across allocated techs', () => {
    const entry = { productId: 'p-1', technicianId: null, containers: 2, actualLineCents: 17326, purchaseKey: 'siteone:INV-1' };
    const split = shadow.splitAllocatedRestock(entry, [
      { technicianId: 'tech-1', containers: 1 },
      { technicianId: 'tech-2', containers: 1 },
    ]);
    expect(split).toHaveLength(2);
    expect(split[0]).toMatchObject({ technicianId: 'tech-1', containers: 1, actualLineCents: 8663, purchaseKey: 'siteone:INV-1' });
    expect(split[1]).toMatchObject({ technicianId: 'tech-2', containers: 1, actualLineCents: 8663, purchaseKey: 'siteone:INV-1' });
  });

  test('Mac runner liveStopReason aborts checkout if GATE_FULL_AUTO_INVENTORY flips off mid-run', () => {
    const launch = { SITEONE_BOT_DRY_RUN: 'false', GATE_FULL_AUTO_INVENTORY: 'true' };
    const on = { GATE_AUTO_ORDER: 'true', GATE_AUTO_ORDER_SITEONE: 'true', SITEONE_ORDER_RUNNER: 'mac', SITEONE_BOT_DRY_RUN: 'false', GATE_FULL_AUTO_INVENTORY: 'true' };
    expect(liveStopReason(on, launch)).toBeNull();
    expect(liveStopReason({ ...on, GATE_FULL_AUTO_INVENTORY: 'false' }, launch)).toMatch(/GATE_FULL_AUTO_INVENTORY changed/);
    expect(liveStopReason({ ...on, GATE_FULL_AUTO_INVENTORY: '' }, launch)).toMatch(/GATE_FULL_AUTO_INVENTORY changed/);
  });
});
