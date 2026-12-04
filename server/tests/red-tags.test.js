const redTags = require('../services/procurement/red-tags');

const TECH_A = '11111111-1111-4111-8111-111111111111';
const TECH_B = '22222222-2222-4222-8222-222222222222';
const PROD_1 = '33333333-3333-4333-8333-333333333333';
const VEND_1 = '44444444-4444-4444-8444-444444444444';
const TAG_ID = '55555555-5555-4555-8555-555555555555';
const REQ_ID = '66666666-6666-4666-8666-666666666666';

function createFakeKnex(seed = {}) {
  const tables = {
    red_tags: (seed.red_tags || []).map((r) => ({ ...r })),
    product_restock_requests: (seed.product_restock_requests || []).map((r) => ({ ...r })),
    products_catalog: (seed.products_catalog || [{ id: PROD_1, name: 'LESCO Crosscheck Plus', active: true, inventory_on_hand: 2, inventory_unit: 'gal' }]).map((r) => ({ ...r })),
    technicians: (seed.technicians || [
      { id: TECH_A, name: 'Tech One', supply_store: 'SiteOne Sarasota #9' },
      { id: TECH_B, name: 'Tech Two', supply_store: 'SiteOne Lakewood Ranch #238' },
    ]).map((r) => ({ ...r })),
    vendors: (seed.vendors || [{ id: VEND_1, name: 'SiteOne', active: true }]).map((r) => ({ ...r })),
  };

  function matchWhere(row, wheres) {
    return wheres.every((w) => {
      if (w.type === 'in') return w.values.includes(row[w.col]);
      const val = row[w.col];
      return val === w.val;
    });
  }

  function joinRows(tableName) {
    if (tableName !== 'red_tags as rt') return tables[tableName] || [];
    return tables.red_tags.map((rt) => {
      const pc = tables.products_catalog.find((p) => p.id === rt.product_id);
      const t = tables.technicians.find((x) => x.id === rt.technician_id);
      const v = tables.vendors.find((x) => x.id === rt.vendor_id);
      const live = tables.product_restock_requests.find((r) => r.red_tag_id === rt.id && ['open', 'ordered'].includes(r.status));
      return {
        ...rt,
        product_name: pc?.name || null,
        technician_name: t?.name || null,
        vendor_name: v?.name || null,
        active_request_id: live?.id || null,
        active_request_status: live?.status || null,
      };
    });
  }

  const stripAlias = (col) => String(col).replace(/^[a-z]+\./, '');

  function builder(tableName) {
    const wheres = [];
    const baseName = tableName.split(' ')[0];
    const q = {
      leftJoin() { return q; },
      select() { return q; },
      orderBy() { return q; },
      forUpdate() { return q; },
      where(a, b) {
        if (typeof a === 'object' && a !== null) {
          for (const [k, v] of Object.entries(a)) wheres.push({ type: 'eq', col: stripAlias(k), val: v });
        } else {
          wheres.push({ type: 'eq', col: stripAlias(a), val: b });
        }
        return q;
      },
      whereIn(col, values) { wheres.push({ type: 'in', col: stripAlias(col), values }); return q; },
      orderByRaw() { return q; },
      first() {
        const rows = joinRows(tableName).filter((r) => matchWhere(r, wheres));
        return Promise.resolve(rows[0] ? { ...rows[0] } : undefined);
      },
      then(resolve, reject) {
        const rows = joinRows(tableName).filter((r) => matchWhere(r, wheres)).map((r) => ({ ...r }));
        return Promise.resolve(rows).then(resolve, reject);
      },
      update(patch) {
        let count = 0;
        for (const r of tables[baseName]) {
          if (matchWhere(r, wheres)) { Object.assign(r, patch); count += 1; }
        }
        return Promise.resolve(count);
      },
      insert(payload) {
        let conflictIgnored = false;
        const api = {
          onConflict() { return api; },
          ignore() { conflictIgnored = true; return api; },
          returning() {
            if (baseName === 'red_tags') {
              if (tables.red_tags.some((r) => r.tag_code === payload.tag_code)) {
                const e = new Error('dup');
                e.code = '23505';
                return Promise.reject(e);
              }
              const row = { id: TAG_ID, state: 'on_bottle', active: true, ...payload };
              tables.red_tags.push(row);
              return Promise.resolve([{ ...row }]);
            }
            if (baseName === 'product_restock_requests') {
              const dup = tables.product_restock_requests.find((r) => r.red_tag_id === payload.red_tag_id && ['open', 'ordered'].includes(r.status));
              if (dup && conflictIgnored) return Promise.resolve([]);
              const row = { id: REQ_ID, ...payload };
              tables.product_restock_requests.push(row);
              return Promise.resolve([{ ...row }]);
            }
            return Promise.resolve([]);
          },
        };
        return api;
      },
    };
    return q;
  }

  const knex = (t) => builder(t);
  knex.raw = (sql) => sql;
  knex.schema = { hasTable: async () => true };
  knex.transaction = async (fn) => fn(knex);
  knex._tables = tables;
  return knex;
}

describe('procurement/red-tags', () => {
  const noLiveOrder = async () => {};

  test('technician list and code lookup enforce own-truck scoping and strip owner supplier/pricing fields', async () => {
    const conn = createFakeKnex({
      red_tags: [
        { id: TAG_ID, tag_code: 'T2-CROSSCHECK-1', technician_id: TECH_A, product_id: PROD_1, vendor_id: VEND_1, branch_store_id: '9', branch_label: 'SiteOne Sarasota #9', pack_quantity: 1, pack_unit: 'gal', pack_label: '1 gal jug', max_unit_price_cents: 3500, auto_order_eligible: true, state: 'on_bottle', active: true },
        { id: '77777777-7777-4777-8777-777777777777', tag_code: 'T1-CROSSCHECK-1', technician_id: TECH_B, product_id: PROD_1, vendor_id: VEND_1, branch_store_id: '238', branch_label: 'SiteOne Lakewood Ranch #238', pack_quantity: 1, pack_unit: 'gal', max_unit_price_cents: 3500, auto_order_eligible: true, state: 'on_bottle', active: true },
      ],
    });

    const techList = await redTags.listRedTags({ conn, actor: { techRole: 'technician', technicianId: TECH_A } });
    expect(techList).toHaveLength(1);
    expect(techList[0].tagCode).toBe('T2-CROSSCHECK-1');
    for (const field of ['vendorId', 'vendorName', 'branchStoreId', 'branchLabel', 'maxUnitPriceCents', 'autoOrderEligible']) {
      expect(techList[0][field]).toBeUndefined();
    }

    const techSingle = await redTags.getRedTagByCode({ conn, tagCode: 'T2-CROSSCHECK-1', actor: { techRole: 'technician', technicianId: TECH_A } });
    for (const field of ['vendorId', 'vendorName', 'branchStoreId', 'branchLabel', 'maxUnitPriceCents', 'autoOrderEligible']) {
      expect(techSingle.tag[field]).toBeUndefined();
    }

    const adminList = await redTags.listRedTags({ conn, actor: { techRole: 'admin', technicianId: TECH_B } });
    expect(adminList).toHaveLength(2);
    expect(adminList[0].maxUnitPriceCents).toBe(3500);
    expect(adminList[0].vendorName).toBe('SiteOne');
    expect(adminList[0].branchLabel).toBe('SiteOne Sarasota #9');

    await expect(redTags.getRedTagByCode({ conn, tagCode: 'T1-CROSSCHECK-1', actor: { techRole: 'technician', technicianId: TECH_A } }))
      .rejects.toMatchObject({ statusCode: 403, code: 'forbidden' });
  });

  test('pullRedTag creates one red_tag restock request, rings one deduped bell, and retries missing alerts on repeat scan', async () => {
    const conn = createFakeKnex({
      red_tags: [
        { id: TAG_ID, tag_code: 'T2-CROSSCHECK-1', technician_id: TECH_A, product_id: PROD_1, vendor_id: VEND_1, branch_store_id: '9', branch_label: 'SiteOne Sarasota #9', pack_quantity: 1, pack_unit: 'gal', pack_label: '1 gal jug', max_unit_price_cents: 3500, auto_order_eligible: true, state: 'on_bottle', active: true },
      ],
    });
    const delivered = new Map();
    const seenKeys = [];
    let failFirst = true;
    const notify = async (_category, _title, _message, opts) => {
      if (failFirst) { failFirst = false; throw new Error('bell store down'); }
      seenKeys.push(opts?.dedupeKey);
      if (!delivered.has(opts?.dedupeKey)) delivered.set(opts?.dedupeKey, opts);
      return { id: 'notif-1' };
    };

    const first = await redTags.pullRedTag({
      conn,
      tagCode: 't2-crosscheck-1',
      actor: { techRole: 'technician', technicianId: TECH_A, name: 'Tech One' },
      notify,
      checkLiveAutoOrder: noLiveOrder,
      now: new Date('2026-12-03T15:00:00Z'),
    });
    expect(first.status).toBe('pulled');
    expect(first.alreadyQueued).toBe(false);
    expect(first.tag.state).toBe('pulled');
    expect(conn._tables.product_restock_requests).toHaveLength(1);
    expect(conn._tables.product_restock_requests[0]).toMatchObject({
      source: 'red_tag',
      red_tag_id: TAG_ID,
      product_id: PROD_1,
      requested_quantity: 1,
      unit: 'gal',
      reason: 'Red-tag spare container opened — restock queued',
    });
    expect(conn._tables.product_restock_requests[0].reason).not.toContain('T2-CROSSCHECK-1');
    expect(conn._tables.product_restock_requests[0].reason).not.toContain('Tech One');
    expect(delivered.size).toBe(0);

    const retry = await redTags.pullRedTag({
      conn,
      tagCode: 'T2-CROSSCHECK-1',
      actor: { techRole: 'technician', technicianId: TECH_A, name: 'Tech One' },
      notify,
      checkLiveAutoOrder: noLiveOrder,
      now: new Date('2026-12-03T15:05:00Z'),
    });
    expect(retry.status).toBe('already_queued');
    expect(retry.alreadyQueued).toBe(true);
    expect(conn._tables.product_restock_requests).toHaveLength(1);
    expect(delivered.size).toBe(1);
    expect(seenKeys).toEqual([`red-tag-pull:${REQ_ID}`]);

    await redTags.pullRedTag({
      conn,
      tagCode: 'T2-CROSSCHECK-1',
      actor: { techRole: 'technician', technicianId: TECH_A, name: 'Tech One' },
      notify,
      checkLiveAutoOrder: noLiveOrder,
      now: new Date('2026-12-03T15:10:00Z'),
    });
    expect(delivered.size).toBe(1);
    expect(seenKeys).toEqual([`red-tag-pull:${REQ_ID}`, `red-tag-pull:${REQ_ID}`]);
  });

  test('pullRedTag blocks duplicate purchase when a live automatic order or sibling restock request exists', async () => {
    const connAuto = createFakeKnex({
      red_tags: [
        { id: TAG_ID, tag_code: 'T2-CROSSCHECK-1', technician_id: TECH_A, product_id: PROD_1, vendor_id: VEND_1, pack_quantity: 1, pack_unit: 'gal', state: 'on_bottle', active: true },
      ],
    });
    const bells = [];
    const notify = async (opts) => { bells.push(opts); return { id: 'notif-x' }; };
    const liveOrderError = async () => {
      throw Object.assign(new Error('An automatic SiteOne order is already out'), { statusCode: 409, code: 'auto_order_live' });
    };

    await expect(redTags.pullRedTag({
      conn: connAuto,
      tagCode: 'T2-CROSSCHECK-1',
      actor: { techRole: 'technician', technicianId: TECH_A, name: 'Tech One' },
      notify,
      checkLiveAutoOrder: liveOrderError,
    })).rejects.toMatchObject({ status: 409, statusCode: 409, code: 'auto_order_live', isOperational: true });
    expect(connAuto._tables.product_restock_requests).toHaveLength(0);
    expect(bells).toHaveLength(0);

    const connSibling = createFakeKnex({
      red_tags: [
        { id: TAG_ID, tag_code: 'T2-CROSSCHECK-1', technician_id: TECH_A, product_id: PROD_1, vendor_id: VEND_1, pack_quantity: 1, pack_unit: 'gal', state: 'on_bottle', active: true },
      ],
      product_restock_requests: [
        { id: REQ_ID, product_id: PROD_1, red_tag_id: null, status: 'open', source: 'auto_reorder' },
      ],
    });
    await expect(redTags.pullRedTag({
      conn: connSibling,
      tagCode: 'T2-CROSSCHECK-1',
      actor: { techRole: 'technician', technicianId: TECH_A, name: 'Tech One' },
      notify,
      checkLiveAutoOrder: noLiveOrder,
    })).rejects.toMatchObject({ statusCode: 409, code: 'live_request_exists' });
    expect(connSibling._tables.product_restock_requests).toHaveLength(1);
    expect(bells).toHaveLength(0);
  });

  test('createRedTag and updateRedTag enforce strict booleans and convertible inventory units', async () => {
    const conn = createFakeKnex();
    await expect(redTags.createRedTag({
      conn,
      input: { tagCode: 'T2-BAD-BOOL', technicianId: TECH_A, productId: PROD_1, packQuantity: 1, packUnit: 'gal', autoOrderEligible: 'false' },
    })).rejects.toMatchObject({ statusCode: 400, code: 'invalid_autoOrderEligible' });

    await expect(redTags.createRedTag({
      conn,
      input: { tagCode: 'T2-BAD-UNIT', technicianId: TECH_A, productId: PROD_1, packQuantity: 1, packUnit: 'buckets' },
    })).rejects.toMatchObject({ statusCode: 400, code: 'invalid_pack_unit' });

    await expect(redTags.createRedTag({
      conn,
      input: { tagCode: 'T2-TINY-QTY', technicianId: TECH_A, productId: PROD_1, packQuantity: 0.00001, packUnit: 'gal' },
    })).rejects.toMatchObject({ statusCode: 400, code: 'invalid_packQuantity' });

    await expect(redTags.createRedTag({
      conn,
      input: { tagCode: 'T2-INCOMPAT-UNIT', technicianId: TECH_A, productId: PROD_1, packQuantity: 5, packUnit: 'lb' },
    })).rejects.toMatchObject({ statusCode: 400, code: 'invalid_pack_unit' });

    const created = await redTags.createRedTag({
      conn,
      input: { tagCode: 'T2-GOOD-1', technicianId: TECH_A, productId: PROD_1, packQuantity: 128, packUnit: 'fl_oz', autoOrderEligible: false },
    });
    expect(created.autoOrderEligible).toBe(false);

    await expect(redTags.updateRedTag({
      conn,
      id: created.id,
      input: { active: 'false' },
    })).rejects.toMatchObject({ statusCode: 400, code: 'invalid_active' });

    await expect(redTags.updateRedTag({
      conn,
      id: created.id,
      input: { packUnit: 'lb' },
    })).rejects.toMatchObject({ statusCode: 400, code: 'invalid_pack_unit' });
  });

  test('5-day cooldown prompts before creating a new request and allows explicit confirmCooldown override', async () => {
    const conn = createFakeKnex({
      red_tags: [
        { id: TAG_ID, tag_code: 'T2-TAURUS-1', technician_id: TECH_A, product_id: PROD_1, vendor_id: VEND_1, pack_quantity: 78, pack_unit: 'fl_oz', state: 'on_bottle', active: true, last_rearmed_at: '2026-12-01T12:00:00Z' },
      ],
    });
    const bells = [];
    const notify = async (...args) => { bells.push(args); return { id: 'notif-2' }; };

    const blocked = await redTags.pullRedTag({
      conn,
      tagCode: 'T2-TAURUS-1',
      actor: { techRole: 'technician', technicianId: TECH_A, name: 'Tech One' },
      notify,
      checkLiveAutoOrder: noLiveOrder,
      now: new Date('2026-12-03T12:00:00Z'),
    });
    expect(blocked.needsCooldownConfirm).toBe(true);
    expect(conn._tables.product_restock_requests).toHaveLength(0);
    expect(bells).toHaveLength(0);

    const confirmed = await redTags.pullRedTag({
      conn,
      tagCode: 'T2-TAURUS-1',
      actor: { techRole: 'technician', technicianId: TECH_A, name: 'Tech One' },
      confirmCooldown: true,
      notify,
      checkLiveAutoOrder: noLiveOrder,
      now: new Date('2026-12-03T12:00:00Z'),
    });
    expect(confirmed.status).toBe('pulled');
    expect(conn._tables.product_restock_requests).toHaveLength(1);
    expect(bells).toHaveLength(1);
  });

  test('updateRedTag refuses manual rearm while a live restock request is open and succeeds once closed', async () => {
    const conn = createFakeKnex({
      red_tags: [{ id: TAG_ID, tag_code: 'T2-TAURUS-1', technician_id: TECH_A, product_id: PROD_1, pack_quantity: 78, pack_unit: 'fl_oz', state: 'pulled', active: true }],
      product_restock_requests: [{ id: REQ_ID, red_tag_id: TAG_ID, product_id: PROD_1, status: 'open', source: 'red_tag' }],
    });

    await expect(redTags.updateRedTag({ conn, id: TAG_ID, input: { rearm: true } }))
      .rejects.toMatchObject({ statusCode: 409, code: 'live_request_open' });

    conn._tables.product_restock_requests[0].status = 'received';
    const rearmed = await redTags.updateRedTag({ conn, id: TAG_ID, input: { rearm: true }, now: new Date('2026-12-07T12:00:00Z') });
    expect(rearmed.state).toBe('on_bottle');
    expect(rearmed.lastRearmedAt).toBeTruthy();
  });

  test('cooldown compares both last_rearmed_at and latest received restock closed_at', async () => {
    const conn = createFakeKnex({
      red_tags: [
        { id: TAG_ID, tag_code: 'T2-TAURUS-1', technician_id: TECH_A, product_id: PROD_1, vendor_id: VEND_1, pack_quantity: 78, pack_unit: 'fl_oz', state: 'on_bottle', active: true, last_rearmed_at: '2026-11-01T12:00:00Z' },
      ],
      product_restock_requests: [
        { id: REQ_ID, red_tag_id: TAG_ID, product_id: PROD_1, status: 'received', source: 'red_tag', closed_at: '2026-12-01T12:00:00Z' },
      ],
    });
    const blocked = await redTags.pullRedTag({
      conn,
      tagCode: 'T2-TAURUS-1',
      actor: { techRole: 'technician', technicianId: TECH_A, name: 'Tech One' },
      checkLiveAutoOrder: noLiveOrder,
      now: new Date('2026-12-03T12:00:00Z'),
    });
    expect(blocked.needsCooldownConfirm).toBe(true);
    expect(blocked.lastPickedUpAt).toBe('2026-12-01T12:00:00.000Z');

    const concurrentRearm = await redTags.pullRedTag({
      conn,
      tagCode: 'T2-TAURUS-1',
      actor: { techRole: 'technician', technicianId: TECH_A, name: 'Tech One' },
      checkLiveAutoOrder: noLiveOrder,
      now: new Date('2026-12-01T11:59:59Z'),
    });
    expect(concurrentRearm.needsCooldownConfirm).toBe(true);
  });

  test('retryOpenRedTagBells builds alerts from the saved restock request and skips closed rows', async () => {
    const conn = createFakeKnex({
      red_tags: [
        { id: TAG_ID, tag_code: 'T2-CROSSCHECK-1', technician_id: TECH_A, product_id: PROD_1, branch_label: 'Edited Branch #999', pack_quantity: 5, pack_unit: 'gal', pack_label: '5 gal drum', state: 'pulled', active: true },
      ],
      product_restock_requests: [
        { id: REQ_ID, red_tag_id: TAG_ID, product_id: PROD_1, status: 'open', source: 'red_tag', requested_quantity: 1, unit: 'gal', vendor: 'SiteOne', metadata: { redTagId: TAG_ID, tagCode: 'T2-CROSSCHECK-1', technicianId: TECH_A, technicianName: 'Tech One', branchLabel: 'SiteOne Sarasota #9', packLabel: '1 gal jug' } },
        { id: '88888888-8888-4888-8888-888888888888', red_tag_id: TAG_ID, product_id: PROD_1, status: 'ordered', source: 'red_tag', requested_quantity: 1, unit: 'gal', vendor: 'SiteOne', metadata: { tagCode: 'T2-CROSSCHECK-1' } },
      ],
    });
    const sent = [];
    const notify = async (_cat, _title, body, opts) => { sent.push({ body, opts }); return { id: 'notif-retry' }; };

    const res = await redTags.retryOpenRedTagBells({ conn, notify });
    expect(res).toEqual({ retried: 1, errors: [] });
    expect(sent).toHaveLength(1);
    expect(sent[0].opts.dedupeKey).toBe(`red-tag-pull:${REQ_ID}`);
    expect(sent[0].body).toContain('1 gal jug');
    expect(sent[0].body).toContain('SiteOne Sarasota #9');
    expect(sent[0].body).not.toContain('Edited Branch #999');

    // Pack label with alert-disallowed brackets falls back cleanly instead of throwing
    conn._tables.product_restock_requests[0].metadata.packLabel = '1 gal [jug]';
    const bracketRes = await redTags.retryOpenRedTagBells({ conn, notify });
    expect(bracketRes).toEqual({ retried: 1, errors: [] });
    expect(sent[1].body).toBe('Spare container opened on truck; check the Restock tab to order.');
    expect(sent[1].opts.detail).toContain('1 gal [jug]');

    // Delivery failures are propagated so scheduled reconciliation goes red
    const failing = await redTags.retryOpenRedTagBells({ conn, notify: async () => { throw new Error('db timeout'); } });
    expect(failing.retried).toBe(0);
    expect(failing.errors).toEqual([`red-tag-pull:${REQ_ID}: db timeout`]);
  });
});
