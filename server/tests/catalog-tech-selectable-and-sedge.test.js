const migration = require('../models/migrations/20261204000001_catalog_tech_selectable_and_sedge');
const protocols = require('../config/protocols.json');
const { PRODUCT_CLASS, normalizeProductName, FAMILY } = require('../config/lawn-expectations');
const { classifyLawnProductStatus } = require('../services/service-report/lawn-expectations');
const { matchCatalogProduct } = require('../services/waveguard-plan-engine');
const { resolveRecapCatalogRow } = require('../services/pest-recap');
const { productStatusInventoryBlock, assertSelectableProductForCompletion } = require('../services/complete-scheduled-service');
const inventoryRouter = require('../routes/admin-inventory');

function makeFakeKnex(seed = {}) {
  const cols = new Set(seed.columns || ['id', 'name', 'active', 'mixing_instructions', 'use_conditions', 'active_ingredient', 'epa_reg_number', 'formulation', 'container_size', 'unit_size_oz', 'default_rate_per_1000', 'rate_unit', 'needs_pricing']);
  const tables = {
    products_catalog: seed.products_catalog || [
      { id: 'p-vin', name: 'Harris 30% Vinegar Concentrate', active: true, tech_selectable: true },
      { id: 'p-neem', name: 'Verdana Organic Cold-Pressed Neem Oil', active: true, tech_selectable: true },
      { id: 'p-pep', name: 'Peppermint Essential Oil (Mentha piperita)', active: true, tech_selectable: true },
      { id: 'p-elec', name: 'Elector PSP', active: true, tech_selectable: true },
      { id: 'p-man', name: 'LESCO Manicure 6FL Contact Fungicide', active: true, tech_selectable: true, mixing_instructions: null, use_conditions: { siteScope: 'ornamentals' } },
      { id: 'p-spec', name: 'LESCO Spectator T&O', active: true, tech_selectable: true, mixing_instructions: 'Existing note.' },
      { id: 'p-tnex', name: 'Quali-Pro T-Nex Plant Growth Regulator', active: true, tech_selectable: true, mixing_instructions: null },
      { id: 'p-s75', name: 'Sedgehammer Halosulfuron-methyl 75% Post Emergent Soluble Herbicide', active: true, tech_selectable: true },
      { id: 'p-sp', name: 'Sedgehammer Plus Halosulfuron-Methyl 5% Post Emergent Soluble Herbicide', active: true, tech_selectable: true },
    ],
    product_aliases: seed.product_aliases || [],
    product_inventory_movements: seed.product_inventory_movements || [],
    service_products: seed.service_products || [],
    vendor_pricing: seed.vendor_pricing || [],
    lawn_protocol_audit_log: seed.lawn_protocol_audit_log || [],
    lawn_protocol_product_actuals: seed.lawn_protocol_product_actuals || [],
    lawn_protocols: seed.lawn_protocols || [
      { id: 'lp-staug', protocol_key: 'swfl_st_augustine_10_10', status: 'active', region: 'swfl' },
      { id: 'lp-bermuda', protocol_key: 'swfl_bermuda_10_10', status: 'active', region: 'swfl' },
      { id: 'lp-zoysia', protocol_key: 'swfl_zoysia_10_10', status: 'active', region: 'swfl' },
      { id: 'lp-other', protocol_key: 'area_addon', status: 'active', region: 'other' },
    ],
    lawn_protocol_windows: seed.lawn_protocol_windows || [
      { id: 'w-staug-jan', lawn_protocol_id: 'lp-staug', month: 1 },
      { id: 'w-bermuda-jan', lawn_protocol_id: 'lp-bermuda', month: 1 },
      { id: 'w-zoysia-jan', lawn_protocol_id: 'lp-zoysia', month: 1 },
      { id: 'w-other', lawn_protocol_id: 'lp-other', month: 0 },
    ],
    lawn_protocol_products: seed.lawn_protocol_products || [
      {
        id: 'lpp-1',
        lawn_protocol_window_id: 'w-zoysia-jan',
        product_id: 'p-sp',
        product_name: 'SedgeHammer Plus',
        role: 'post_emergent_spot',
        application_mode: 'spot',
        rate_per_1000: 0.5,
        rate_unit: 'oz',
        carrier_gal_per_1000: 1,
        default_in_plan: false,
        gates: JSON.stringify({ trigger: 'nutsedge_present', maxLabelRate: 0.5, customGate: true }),
        mixing: JSON.stringify({ customMix: 'orig' }),
      },
      {
        id: 'lpp-berm-dup-plus',
        lawn_protocol_window_id: 'w-bermuda-jan',
        product_id: 'p-sp',
        product_name: 'SedgeHammer Plus',
        role: 'post_emergent_spot',
        application_mode: 'spot',
        rate_per_1000: 0.5,
        rate_unit: 'oz',
        carrier_gal_per_1000: 1,
        default_in_plan: false,
        gates: JSON.stringify({ trigger: 'nutsedge_present', maxLabelRate: 0.5 }),
        mixing: JSON.stringify({}),
      },
      {
        id: 'lpp-preexisting-75',
        lawn_protocol_window_id: 'w-bermuda-jan',
        product_id: 'p-s75',
        product_name: 'Sedgehammer 75%',
        role: 'post_emergent_spot',
        application_mode: 'spot',
        rate_per_1000: 0.9,
        rate_unit: 'g',
        carrier_gal_per_1000: 1,
        default_in_plan: false,
        gates: JSON.stringify({ customPreexisting: true }),
        mixing: JSON.stringify({}),
      },
      {
        id: 'lpp-other',
        lawn_protocol_window_id: 'w-other',
        product_id: 'p-sp',
        product_name: 'SedgeHammer Plus',
        rate_per_1000: 0.5,
        rate_unit: 'oz',
        gates: JSON.stringify({}),
        mixing: JSON.stringify({}),
      },
    ],
  };

  let nextId = 1;
  const knex = (rawTable) => {
    const tableName = rawTable.split(/\s+as\s+/i)[0];
    const preds = [];
    let joinedProto = false;
    const filterRows = () => {
      let rows = tables[tableName] || [];
      if (joinedProto && tableName === 'lawn_protocol_windows') {
        rows = rows.map((w) => {
          const lp = tables.lawn_protocols.find((p) => p.id === w.lawn_protocol_id) || {};
          return { ...w, protocol_key: lp.protocol_key, _lp: lp };
        });
      }
      return rows.filter((r) => preds.every((fn) => fn(r)));
    };
    const q = {
      join(target) { if (target.startsWith('lawn_protocols')) joinedProto = true; return q; },
      where(a, b) {
        if (typeof a === 'object') preds.push((r) => Object.entries(a).every(([k, v]) => r[k] === v));
        else if (a.startsWith('lp.')) preds.push((r) => r._lp && r._lp[a.slice(3)] === b);
        else preds.push((r) => r[a] === b);
        return q;
      },
      whereRaw(sql) {
        if (String(sql).includes("gates->>'retired'")) {
          preds.push((r) => {
            const g = typeof r.gates === 'string' ? JSON.parse(r.gates || '{}') : (r.gates || {});
            return g.retired !== true;
          });
        }
        return q;
      },
      whereIn(col, vals) { preds.push((r) => vals.includes(r[col])); return q; },
      select() { return Promise.resolve(filterRows().map((r) => ({ ...r }))); },
      first() { const hit = filterRows()[0]; return Promise.resolve(hit ? { ...hit } : null); },
      insert(row) {
        const created = { id: `ins-${nextId++}`, ...row };
        tables[tableName].push(created);
        return {
          returning: () => Promise.resolve([{ id: created.id }]),
          then: (res, rej) => Promise.resolve([1]).then(res, rej),
        };
      },
      del() {
        const hits = filterRows();
        for (const row of hits) {
          const idx = tables[tableName].indexOf(row);
          if (idx >= 0) tables[tableName].splice(idx, 1);
        }
        return Promise.resolve(hits.length);
      },
      update(patch) {
        const hits = filterRows();
        for (const row of hits) {
          if ('use_conditions' in patch && patch.use_conditions !== null) {
            const parsed = JSON.parse(patch.use_conditions);
            if (!parsed || typeof parsed !== 'object') throw new Error('invalid jsonb');
            Object.assign(row, { ...patch, use_conditions: parsed });
          } else {
            Object.assign(row, patch);
          }
        }
        return Promise.resolve(hits.length);
      },
    };
    return q;
  };

  knex.schema = {
    hasTable: async (t) => !!tables[t],
    hasColumn: async (t, c) => t === 'products_catalog' && cols.has(c),
    alterTable: async (t, fn) => {
      if (t !== 'products_catalog') return;
      fn({
        boolean: (c) => {
          cols.add(c);
          return { notNullable: () => ({ defaultTo: (v) => { tables.products_catalog.forEach((r) => { if (r[c] === undefined) r[c] = v; }); } }) };
        },
        dropColumn: (c) => {
          cols.delete(c);
          tables.products_catalog.forEach((r) => { delete r[c]; });
        },
      });
    },
  };
  knex.tables = tables;
  knex.cols = cols;
  return knex;
}

describe('20261204000001 catalog tech_selectable quarantine & Sedgehammer 75% migration', () => {
  test('up() quarantines 4 rows, writes valid JSONB use_conditions, seeds alias, switches slots, and down() restores ONLY migration-owned rows & original gates/mixing', async () => {
    const knex = makeFakeKnex({
      product_aliases: [{ id: 'alias-pre', product_id: 'p-s75', alias_name: 'Sedgehammer 75% Preexisting' }],
    });
    await migration.up(knex);

    const byName = Object.fromEntries(knex.tables.products_catalog.map((r) => [r.name, r]));
    for (const name of migration.QUARANTINED_PRODUCTS) {
      expect(byName[name].tech_selectable).toBe(false);
      expect(byName[name].active).toBe(true);
    }
    expect(byName['LESCO Manicure 6FL Contact Fungicide'].use_conditions).toEqual({
      siteScope: 'ornamentals',
      publicSummary: migration.MANICURE_WARNING,
    });
    // Switched slot preserves independent customGate & customMix restrictions during normal operation!
    const switched = knex.tables.lawn_protocol_products.find((r) => r.id === 'lpp-1');
    expect(switched).toMatchObject({
      product_name: 'Sedgehammer 75%',
      product_id: 'p-s75',
      rate_per_1000: 0.9,
      rate_unit: 'g',
    });
    expect(JSON.parse(switched.gates)).toMatchObject({ customGate: true, maxLabelRate: 0.9, requiresSurfactant: true });
    expect(JSON.parse(switched.mixing)).toMatchObject({ customMix: 'orig' });
    // Bermuda window already had an active Sedgehammer 75% slot -> redundant Plus slot RETIRED (not deleted, preserving actuals links)!
    const bermudaAll = knex.tables.lawn_protocol_products.filter((r) => r.lawn_protocol_window_id === 'w-bermuda-jan');
    const bermudaActive = bermudaAll.filter((r) => JSON.parse(r.gates || '{}').retired !== true);
    expect(bermudaActive).toHaveLength(1);
    expect(bermudaActive[0].id).toBe('lpp-preexisting-75');
    expect(JSON.parse(bermudaAll.find((r) => r.id === 'lpp-berm-dup-plus').gates).retired).toBe(true);
    // Missing St. Augustine January window receives the optional Sedgehammer 75% slot!
    const stAugSlot = knex.tables.lawn_protocol_products.find((r) => r.lawn_protocol_window_id === 'w-staug-jan');
    expect(stAugSlot).toMatchObject({
      product_name: 'Sedgehammer 75%',
      product_id: 'p-s75',
      role: 'post_emergent_spot',
      application_mode: 'spot',
      rate_per_1000: 0.9,
      rate_unit: 'g',
      default_in_plan: false,
    });
    // Idempotent second run does not duplicate aliases, St. Augustine slot, or overwrite original snapshot.
    await migration.up(knex);
    expect(knex.tables.product_aliases.filter((a) => a.alias_name === 'Sedgehammer 75%')).toHaveLength(1);
    expect(knex.tables.lawn_protocol_products.filter((r) => r.lawn_protocol_window_id === 'w-staug-jan')).toHaveLength(1);

    await migration.down(knex);
    expect(knex.cols.has('tech_selectable')).toBe(false);
    // Owned slot restored with its EXACT original custom gates and mixing!
    const restored = knex.tables.lawn_protocol_products.find((r) => r.id === 'lpp-1');
    expect(restored).toMatchObject({ product_name: 'SedgeHammer Plus', product_id: 'p-sp', rate_per_1000: 0.5, rate_unit: 'oz' });
    expect(JSON.parse(restored.gates)).toMatchObject({ customGate: true, maxLabelRate: 0.5 });
    expect(JSON.parse(restored.mixing)).toEqual({ customMix: 'orig' });
    // Retired duplicate Bermuda Plus slot un-retired cleanly alongside pre-existing 75% slot!
    const unretiredDup = knex.tables.lawn_protocol_products.find((r) => r.id === 'lpp-berm-dup-plus');
    expect(unretiredDup).toMatchObject({ product_name: 'SedgeHammer Plus' });
    expect(JSON.parse(unretiredDup.gates).retired).toBeUndefined();
    // Unreferenced migration-inserted St. Augustine Jan slot removed cleanly on rollback!
    expect(knex.tables.lawn_protocol_products.find((r) => r.lawn_protocol_window_id === 'w-staug-jan')).toBeUndefined();
    // Pre-existing 75% slot and pre-existing alias were NOT touched by rollback!
    const pre75 = knex.tables.lawn_protocol_products.find((r) => r.id === 'lpp-preexisting-75');
    expect(pre75.product_name).toBe('Sedgehammer 75%');
    expect(JSON.parse(pre75.gates)).toEqual({ customPreexisting: true });
    expect(knex.tables.product_aliases.map((a) => a.id)).toEqual(['alias-pre']);
  });

  test('retired 75% slot does not block active Plus switch, and rollback retires instead of deleting a used inserted slot', async () => {
    const knex = makeFakeKnex({
      lawn_protocol_products: [
        { id: 'lpp-ret-75', lawn_protocol_window_id: 'w-bermuda-jan', product_id: 'p-s75', product_name: 'Sedgehammer 75%', role: 'post_emergent_spot', default_in_plan: false, gates: JSON.stringify({ retired: true }), mixing: '{}' },
        { id: 'lpp-act-plus', lawn_protocol_window_id: 'w-bermuda-jan', product_id: 'p-sp', product_name: 'SedgeHammer Plus', role: 'post_emergent_spot', rate_per_1000: 0.5, rate_unit: 'oz', default_in_plan: false, gates: '{}', mixing: '{}' },
      ],
    });
    await migration.up(knex);
    expect(knex.tables.lawn_protocol_products.find((r) => r.id === 'lpp-act-plus')).toMatchObject({ product_name: 'Sedgehammer 75%', rate_per_1000: 0.9, rate_unit: 'g' });
    const stAug = knex.tables.lawn_protocol_products.find((r) => r.lawn_protocol_window_id === 'w-staug-jan');
    expect(stAug).toBeDefined();
    // Technician logs an actual against the inserted St. Augustine slot -> rollback retires it instead of deleting!
    knex.tables.lawn_protocol_product_actuals.push({ id: 'act-1', protocol_product_id: stAug.id });
    await migration.down(knex);
    const stAugAfter = knex.tables.lawn_protocol_products.find((r) => r.id === stAug.id);
    expect(stAugAfter).toBeDefined();
    expect(JSON.parse(stAugAfter.gates).retired).toBe(true);
  });

  test('migration-only DB provisions lowercase herbicide row and RETAINS catalog row on rollback so no cascade FK loses data', async () => {
    const knex = makeFakeKnex({
      products_catalog: [
        { id: 'p-sp', name: 'Sedgehammer Plus Halosulfuron-Methyl 5% Post Emergent Soluble Herbicide', active: true, tech_selectable: true },
      ],
      lawn_protocol_products: [
        { id: 'lpp-only', lawn_protocol_window_id: 'w-bermuda-jan', product_id: 'p-sp', product_name: 'SedgeHammer Plus', rate_per_1000: 0.5, rate_unit: 'oz', gates: '{}', mixing: '{}' },
      ],
    });
    await migration.up(knex);
    const seeded75 = knex.tables.products_catalog.find((p) => p.name.includes('75%'));
    expect(seeded75).toMatchObject({ category: 'herbicide', epa_reg_number: '81880-1-10163', needs_pricing: true });
    expect(knex.tables.lawn_protocol_products[0]).toMatchObject({ product_name: 'Sedgehammer 75%', product_id: seeded75.id });

    await migration.down(knex);
    // Catalog row retained on rollback to protect any inbound ON DELETE CASCADE FK (movements, restock requests, etc.)!
    expect(knex.tables.products_catalog.find((p) => p.id === seeded75.id)).toBeDefined();
    expect(knex.tables.lawn_protocol_products[0]).toMatchObject({ product_name: 'SedgeHammer Plus', product_id: 'p-sp' });
  });
});

describe('protocols.json, matchCatalogProduct, readiness, and lawn-expectations', () => {
  test('all four January lawn lines match Sedgehammer 75% (not Plus) and readiness hits sedgehammer_75 only', () => {
    const catalog = [
      { id: 'p-plus', name: 'Sedgehammer Plus Halosulfuron-Methyl 5% Post Emergent Soluble Herbicide', aliases: ['SedgeHammer Plus'], best_price: 10 },
      { id: 'p-75', name: 'Sedgehammer Halosulfuron-methyl 75% Post Emergent Soluble Herbicide', aliases: ['Sedgehammer 75%'], best_price: 64.48 },
    ];
    for (const track of ['st_augustine', 'bermuda', 'zoysia', 'bahia']) {
      const jan = protocols.lawn[track].visits.find((v) => v.month === 'Jan');
      expect(matchCatalogProduct({ raw: jan.secondary.split('\n')[0] }, catalog)?.id).toBe('p-75');
      expect(protocols.lawn[track].notes.join('\n')).toContain('Tech #2');
    }
    const { LAWN_PROTOCOL_PRODUCT_DEFINITIONS, protocolProductReferences } = inventoryRouter._test;
    const def75 = LAWN_PROTOCOL_PRODUCT_DEFINITIONS.find((d) => d.key === 'sedgehammer_75');
    const defPlus = LAWN_PROTOCOL_PRODUCT_DEFINITIONS.find((d) => d.key === 'sedgehammer_plus');
    expect(protocolProductReferences(def75).map((r) => r.turf).sort()).toEqual(['bahia', 'bermuda', 'st_augustine', 'zoysia']);
    expect(protocolProductReferences(defPlus)).toEqual([]);
  });

  test('PGR/label warnings and lawn-expectations classifications are present', () => {
    expect(protocols.lawn.st_augustine.notes.join('\n')).toContain('Quali-Pro T-Nex (EPA 53883-353');
    expect(protocols.lawn.st_augustine.notes.join('\n')).toContain('ONE-THIRD');
    expect(protocols.lawn.st_augustine.notes.join('\n')).toContain('ORNAMENTALS ONLY');
    expect(PRODUCT_CLASS.get(normalizeProductName('Sedgehammer 75%')).family).toBe(FAMILY.SEDGE);
    expect(classifyLawnProductStatus('Sedgehammer 75%')).toBe('mapped');
    expect(classifyLawnProductStatus('Quali-Pro T-Nex Plant Growth Regulator')).toBe('explicit_null');
  });
});

describe('recap and completion quarantine guards', () => {
  test('rejects newly submitted ID and shortened name-only quarantined products while preserving already-recorded rows and reusing resolved ledger ID', async () => {
    const row = { id: 'p-vinegar', name: 'Harris 30% Vinegar Concentrate', active: true, tech_selectable: false };
    const locked = new Map([['p-vinegar', row]]);
    await expect(
      resolveRecapCatalogRow(null, { submittedProductId: 'p-vinegar' }, { snapshotCatalogById: locked, priorProductIdSet: new Set() }),
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      resolveRecapCatalogRow(null, { submittedProductId: 'p-vinegar' }, { snapshotCatalogById: locked, priorProductIdSet: new Set(['p-vinegar']) }),
    ).resolves.toEqual(row);

    // Shortened legacy name misses exact/alias and hits unique substring fallback -> rejected, and resolves exact ID for ledger reuse!
    const makeNameTrx = ({ catalog = [], aliases = [] }) => (table) => ({
      whereRaw: (_sql, [val]) => ({
        first: async () => (table === 'products_catalog' ? catalog.find((c) => c.name.trim().toLowerCase() === val) || null : null),
        select: async () => {
          if (table === 'product_aliases') return aliases.filter((a) => a.alias_name.trim().toLowerCase() === val);
          if (table === 'products_catalog') return catalog.filter((c) => c.name.trim().toLowerCase() === val);
          return [];
        },
      }),
      where: (arg1, _op, arg3) => ({
        first: async () => (table === 'products_catalog' && typeof arg1 === 'object' ? catalog.find((c) => c.id === arg1.id) || null : null),
        select: async () => {
          if (table !== 'products_catalog') return [];
          const needle = String(arg3 || '').replace(/^%|%$/g, '').toLowerCase();
          return catalog.filter((c) => c.name.toLowerCase().includes(needle));
        },
      }),
    });

    const subTrx = makeNameTrx({ catalog: [row] });
    const entry = { submittedProductId: null, row: { product_name: 'Harris 30% Vinegar' } };
    await expect(resolveRecapCatalogRow(subTrx, entry, { priorProductNameSet: new Set(), priorProductIdSet: new Set() })).rejects.toMatchObject({ statusCode: 400 });
    expect(entry.resolvedLedgerCatalogId).toBe('p-vinegar');
    expect(entry.resolvedLedgerChecked).toBe(true);

    // Already recorded by ID on prior visit -> allowed and returns matched catalog row for ID persistence!
    await expect(resolveRecapCatalogRow(subTrx, entry, { priorProductNameSet: new Set(), priorProductIdSet: new Set(['p-vinegar']) })).resolves.toMatchObject({ id: 'p-vinegar' });

    // Ambiguous substring (2 formulations) -> rejected without guessing a ledger ID; exact alias -> returns catalog row for ID persistence!
    const ambigTrx = makeNameTrx({
      catalog: [
        { id: 'p-75', name: 'Sedgehammer Halosulfuron-methyl 75%', active: true, tech_selectable: true },
        { id: 'p-plus', name: 'Sedgehammer Plus Halosulfuron-Methyl 5%', active: true, tech_selectable: true },
        { id: 'p-old', name: 'Old Discontinued Spray', active: false, tech_selectable: true },
      ],
      aliases: [{ product_id: 'p-75', alias_name: 'Sedgehammer 75%' }],
    });
    const ambigEntry = { submittedProductId: null, row: { product_name: 'Sedgehammer' } };
    await expect(resolveRecapCatalogRow(ambigTrx, ambigEntry, { priorProductNameSet: new Set(), priorProductIdSet: new Set() })).rejects.toMatchObject({ statusCode: 400 });
    expect(ambigEntry.resolvedLedgerCatalogId).toBeNull();

    const aliasEntry = { submittedProductId: null, row: { product_name: 'Sedgehammer 75%' } };
    await expect(resolveRecapCatalogRow(ambigTrx, aliasEntry, { priorProductNameSet: new Set(), priorProductIdSet: new Set() })).resolves.toMatchObject({ id: 'p-75', name: 'Sedgehammer Halosulfuron-methyl 75%' });
    expect(aliasEntry.resolvedLedgerCatalogId).toBe('p-75');

    // Inactive catalog product submitted by name-only -> rejected!
    const inactiveEntry = { submittedProductId: null, row: { product_name: 'Old Discontinued Spray' } };
    await expect(resolveRecapCatalogRow(ambigTrx, inactiveEntry, { priorProductNameSet: new Set(), priorProductIdSet: new Set() })).rejects.toMatchObject({ statusCode: 400 });

    // Duplicate exact names (e.g. two Tekko Pro IGR rows with distinct EPA numbers) -> rejected as ambiguous!
    const dupExactTrx = makeNameTrx({
      catalog: [
        { id: 'p-tekko-1', name: 'Tekko Pro IGR', active: true, tech_selectable: true },
        { id: 'p-tekko-2', name: 'Tekko Pro IGR', active: true, tech_selectable: true },
      ],
    });
    const dupEntry = { submittedProductId: null, row: { product_name: 'Tekko Pro IGR' } };
    await expect(resolveRecapCatalogRow(dupExactTrx, dupEntry, { priorProductNameSet: new Set(), priorProductIdSet: new Set() })).rejects.toMatchObject({ statusCode: 400 });
    expect(dupEntry.resolvedLedgerCatalogId).toBeNull();
  });

  test('scheduled completion inventory block and write guard both reject tech_selectable=false products', () => {
    const quarantined = { id: 'p-elec', name: 'Elector PSP', active: true, tech_selectable: false };
    expect(productStatusInventoryBlock(quarantined)).toMatchObject({ code: 'actual_inventory_product_quarantined', severity: 'block' });
    expect(() => assertSelectableProductForCompletion(quarantined)).toThrow(/not selectable/i);
    expect(() => assertSelectableProductForCompletion({ id: 'p-ok', name: 'Taurus SC', active: true, tech_selectable: true })).not.toThrow();
  });
});
