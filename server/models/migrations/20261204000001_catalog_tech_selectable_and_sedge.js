const { activeProtocolProducts } = require('../../services/lawn-protocol-retired');

const QUARANTINED_PRODUCTS = [
  'Harris 30% Vinegar Concentrate',
  'Verdana Organic Cold-Pressed Neem Oil',
  'Peppermint Essential Oil (Mentha piperita)',
  'Elector PSP',
];

const SEDGE_75_CATALOG = 'Sedgehammer Halosulfuron-methyl 75% Post Emergent Soluble Herbicide';
const SEDGE_75_ALIAS = 'Sedgehammer 75%';
const MANICURE_WARNING = 'ORNAMENTALS ONLY — PROHIBITED ON HOME LAWNS (chlorothalonil label restriction).';
const SPECTATOR_WARNING = '41.8% propiconazole (3.6 lb ai/gal) runs at ONE-THIRD the fl-oz rate of 14.3% formulations — do NOT triple-dose St. Augustine.';
const TNEX_NOTE = 'Approved generic for Primo Maxx (12.0% trinexapac-ethyl MEC, 1.0 lb ai/gal, EPA 53883-353). Always log the exact product applied.';

const AUDIT_ENTITY_TYPE = 'migration';
const AUDIT_ENTITY_ID = '20261204-0000-4000-8000-000000000001';
const AUDIT_ACTION = 'mig_20261204000001_sedge75';

const SEDGE_75_GATES = { trigger: 'nutsedge_present', maxLabelRate: 0.9, annualMaxApps: 4, minIntervalDays: 14, requiresSurfactant: true };
const SEDGE_75_MIXING = { note: 'Use 0.9 g bottle scoop + stocked 90/10 NIS per 1,000 sq ft, mixed same day. Keep 1 case Sedgehammer Plus for Tech #2 first 60 days.' };

function parseJsonObj(val) {
  if (!val) return {};
  if (typeof val === 'string') {
    try { const p = JSON.parse(val); return p && typeof p === 'object' && !Array.isArray(p) ? p : {}; } catch { return {}; }
  }
  return typeof val === 'object' && !Array.isArray(val) ? { ...val } : {};
}

async function editTextNote(knex, name, col, note, remove = false) {
  if (!(await knex.schema.hasColumn('products_catalog', col))) return;
  const rows = await knex('products_catalog').where({ name }).select('id', col);
  for (const row of rows) {
    const cur = String(row[col] || '').trim();
    if ((!remove && cur.includes(note)) || (remove && !cur.includes(note))) continue;
    const next = remove ? (cur.replace(note, '').replace(/\s{2,}/g, ' ').trim() || null) : (cur ? `${cur} ${note}` : note);
    await knex('products_catalog').where({ id: row.id }).update({ [col]: next });
  }
}

async function editUseConditionsSummary(knex, name, note, remove = false) {
  if (!(await knex.schema.hasColumn('products_catalog', 'use_conditions'))) return;
  const rows = await knex('products_catalog').where({ name }).select('id', 'use_conditions');
  for (const row of rows) {
    const obj = parseJsonObj(row.use_conditions);
    const cur = String(obj.publicSummary || '').trim();
    if ((!remove && cur.includes(note)) || (remove && !cur.includes(note))) continue;
    const next = { ...obj };
    if (remove) {
      const cleaned = cur.replace(note, '').replace(/\s{2,}/g, ' ').trim();
      if (cleaned) next.publicSummary = cleaned; else delete next.publicSummary;
    } else {
      next.publicSummary = cur ? `${cur} ${note}` : note;
    }
    const serialized = Object.keys(next).length ? JSON.stringify(next) : null;
    await knex('products_catalog').where({ id: row.id }).update({ use_conditions: serialized });
  }
}

async function activeSwflWindows(knex) {
  if (!(await knex.schema.hasTable('lawn_protocols')) || !(await knex.schema.hasTable('lawn_protocol_windows'))) return [];
  return knex('lawn_protocol_windows as w')
    .join('lawn_protocols as lp', 'lp.id', 'w.lawn_protocol_id')
    .where('lp.status', 'active')
    .where('lp.region', 'swfl')
    .select('w.id', 'w.month', 'lp.protocol_key');
}

async function ensureSedge75CatalogRow(knex) {
  const existing = await knex('products_catalog').where({ name: SEDGE_75_CATALOG }).first('id');
  if (existing) return { id: existing.id, created: false };
  const row = { name: SEDGE_75_CATALOG, category: 'herbicide', active: true, tech_selectable: true };
  for (const [col, val] of [
    ['active_ingredient', 'Halosulfuron-methyl 75%'],
    ['epa_reg_number', '81880-1-10163'],
    ['formulation', 'WDG'],
    ['container_size', '37.7 g'],
    ['unit_size_oz', 1.33],
    ['default_rate_per_1000', 0.9],
    ['rate_unit', 'g'],
    ['needs_pricing', true],
  ]) {
    if (await knex.schema.hasColumn('products_catalog', col)) row[col] = val;
  }
  const [ins] = await knex('products_catalog').insert(row).returning('id');
  return { id: ins?.id ?? ins, created: true };
}

async function resolveOrSeedSedge75(knex, currentId) {
  if (currentId || !(await knex.schema.hasTable('products_catalog'))) return currentId;
  const seeded = await ensureSedge75CatalogRow(knex);
  return seeded.id;
}

async function readOwnershipAudit(knex) {
  if (!(await knex.schema.hasTable('lawn_protocol_audit_log'))) return null;
  return knex('lawn_protocol_audit_log')
    .where({ entity_type: AUDIT_ENTITY_TYPE, entity_id: AUDIT_ENTITY_ID, action: AUDIT_ACTION })
    .first();
}

async function saveOwnershipAudit(knex, ownership) {
  if (!(await knex.schema.hasTable('lawn_protocol_audit_log'))) return;
  const existing = await readOwnershipAudit(knex);
  const serialized = JSON.stringify(ownership);
  if (existing) {
    await knex('lawn_protocol_audit_log').where({ id: existing.id }).update({ before_snapshot: serialized });
    return;
  }
  await knex('lawn_protocol_audit_log').insert({
    entity_type: AUDIT_ENTITY_TYPE,
    entity_id: AUDIT_ENTITY_ID,
    action: AUDIT_ACTION,
    actor_name: 'migration:20261204000001',
    changed_fields: JSON.stringify(['lawn_protocol_products', 'product_aliases', 'products_catalog']),
    before_snapshot: serialized,
    after_snapshot: JSON.stringify({ product_name: SEDGE_75_ALIAS, rate_per_1000: 0.9, rate_unit: 'g' }),
    metadata: JSON.stringify({ migration: '20261204000001_catalog_tech_selectable_and_sedge' }),
  });
}

function jsonText(val) { return typeof val === 'string' ? val : JSON.stringify(val || {}); }

async function applySwflPlusSlot(knex, slot, sedge75Id, existing75Windows, ownership) {
  if (existing75Windows.has(slot.lawn_protocol_window_id)) {
    if (!ownership.retiredDuplicatePlusSlots.some((s) => s.id === slot.id)) {
      ownership.retiredDuplicatePlusSlots.push({
        id: slot.id, default_in_plan: slot.default_in_plan, gates: slot.gates,
      });
    }
    await knex('lawn_protocol_products').where({ id: slot.id }).update({
      default_in_plan: false,
      gates: JSON.stringify({ ...parseJsonObj(slot.gates), retired: true }),
    });
    return;
  }
  existing75Windows.add(slot.lawn_protocol_window_id);
  if (!ownership.switchedSlots.some((s) => s.id === slot.id)) {
    const { id, product_id, product_name, rate_per_1000, rate_unit, gates, mixing } = slot;
    ownership.switchedSlots.push({ id, product_id, product_name, rate_per_1000, rate_unit, gates, mixing });
  }
  await knex('lawn_protocol_products').where({ id: slot.id }).update({
    product_name: SEDGE_75_ALIAS,
    product_id: sedge75Id,
    rate_per_1000: 0.9,
    rate_unit: 'g',
    gates: JSON.stringify({ ...parseJsonObj(slot.gates), ...SEDGE_75_GATES }),
    mixing: JSON.stringify({ ...parseJsonObj(slot.mixing), ...SEDGE_75_MIXING }),
  });
}

async function switchSwflSedgeSlots(knex, currentSedge75Id, ownership) {
  if (!(await knex.schema.hasTable('lawn_protocol_products'))) return currentSedge75Id;
  const windows = await activeSwflWindows(knex);
  const windowIds = windows.map((w) => w.id);
  if (!windowIds.length) return currentSedge75Id;
  if (!Array.isArray(ownership.retiredDuplicatePlusSlots)) ownership.retiredDuplicatePlusSlots = [];
  const existing75Rows = await activeProtocolProducts(knex('lawn_protocol_products'))
    .whereIn('lawn_protocol_window_id', windowIds).where({ product_name: SEDGE_75_ALIAS }).select('lawn_protocol_window_id');
  const existing75Windows = new Set(existing75Rows.map((r) => r.lawn_protocol_window_id));
  const matching = await activeProtocolProducts(knex('lawn_protocol_products'))
    .whereIn('lawn_protocol_window_id', windowIds).where({ product_name: 'SedgeHammer Plus' }).select('*');
  let sedge75Id = currentSedge75Id;
  if (matching.length) {
    sedge75Id = await resolveOrSeedSedge75(knex, sedge75Id);
    if (sedge75Id) for (const slot of matching) await applySwflPlusSlot(knex, slot, sedge75Id, existing75Windows, ownership);
  }
  return ensureStAugJanSedgeSlot(knex, windows, sedge75Id, ownership);
}

async function ensureStAugJanSedgeSlot(knex, windows, currentSedge75Id, ownership) {
  const stAugJanIds = windows.filter((w) => w.protocol_key === 'swfl_st_augustine_10_10' && Number(w.month) === 1).map((w) => w.id);
  if (!stAugJanIds.length) return currentSedge75Id;
  if (!Array.isArray(ownership.insertedSlotIds)) ownership.insertedSlotIds = [];
  let sedge75Id = currentSedge75Id;
  for (const wid of stAugJanIds) {
    const existing = await activeProtocolProducts(knex('lawn_protocol_products'))
      .where({ lawn_protocol_window_id: wid }).whereIn('product_name', [SEDGE_75_ALIAS, 'SedgeHammer Plus']).first('id');
    if (existing) continue;
    sedge75Id = await resolveOrSeedSedge75(knex, sedge75Id);
    if (!sedge75Id) continue;
    const [ins] = await knex('lawn_protocol_products').insert({
      lawn_protocol_window_id: wid, product_id: sedge75Id, product_name: SEDGE_75_ALIAS,
      role: 'post_emergent_spot', application_mode: 'spot', rate_per_1000: 0.9, rate_unit: 'g',
      carrier_gal_per_1000: 1, default_in_plan: false, gates: JSON.stringify(SEDGE_75_GATES),
      annual_counter: JSON.stringify({}), mixing: JSON.stringify(SEDGE_75_MIXING), report_copy: JSON.stringify({ role: 'post_emergent_spot' }),
    }).returning('id');
    const slotId = ins?.id ?? ins;
    if (slotId && !ownership.insertedSlotIds.includes(slotId)) ownership.insertedSlotIds.push(slotId);
  }
  return sedge75Id;
}

async function rollbackInsertedSlot(knex, slotId, hasActuals) {
  const row = await knex('lawn_protocol_products').where({ id: slotId, product_name: SEDGE_75_ALIAS }).first('id', 'gates');
  if (!row) return;
  const used = hasActuals
    ? await knex('lawn_protocol_product_actuals').where({ protocol_product_id: slotId }).first('id')
    : null;
  if (used) {
    await knex('lawn_protocol_products').where({ id: slotId }).update({
      default_in_plan: false,
      gates: JSON.stringify({ ...parseJsonObj(row.gates), retired: true }),
    });
    return;
  }
  await knex('lawn_protocol_products').where({ id: slotId, product_name: SEDGE_75_ALIAS }).del();
}

async function ensureSedgeAlias(knex, sedge75Id, ownership) {
  if (!sedge75Id || !(await knex.schema.hasTable('product_aliases'))) return;
  const exists = await knex('product_aliases').where({ product_id: sedge75Id, alias_name: SEDGE_75_ALIAS }).first('id');
  if (exists) return;
  const [ins] = await knex('product_aliases').insert({ product_id: sedge75Id, alias_name: SEDGE_75_ALIAS }).returning('id');
  const aliasId = ins?.id ?? ins;
  if (aliasId && !ownership.insertedAliasIds.includes(aliasId)) ownership.insertedAliasIds.push(aliasId);
}

async function restoreOwnedSedgeChanges(knex, auditRow) {
  const ownership = auditRow ? parseJsonObj(auditRow.before_snapshot) : null;
  if (!ownership) return;
  if (await knex.schema.hasTable('lawn_protocol_products')) {
    for (const slot of ownership.switchedSlots || []) {
      await knex('lawn_protocol_products').where({ id: slot.id, product_name: SEDGE_75_ALIAS }).update({
        product_name: slot.product_name, product_id: slot.product_id,
        rate_per_1000: slot.rate_per_1000, rate_unit: slot.rate_unit,
        gates: jsonText(slot.gates), mixing: jsonText(slot.mixing),
      });
    }
    for (const dup of ownership.retiredDuplicatePlusSlots || []) {
      await knex('lawn_protocol_products').where({ id: dup.id }).update({
        default_in_plan: dup.default_in_plan, gates: jsonText(dup.gates),
      });
    }
    const hasActuals = await knex.schema.hasTable('lawn_protocol_product_actuals');
    for (const slotId of ownership.insertedSlotIds || []) await rollbackInsertedSlot(knex, slotId, hasActuals);
  }
  if (ownership.insertedAliasIds?.length && (await knex.schema.hasTable('product_aliases'))) {
    await knex('product_aliases').whereIn('id', ownership.insertedAliasIds).del();
  }
  await knex('lawn_protocol_audit_log').where({ id: auditRow.id }).del();
}

exports.up = async function up(knex) {
  const prevAudit = await readOwnershipAudit(knex);
  const ownership = prevAudit
    ? parseJsonObj(prevAudit.before_snapshot)
    : { switchedSlots: [], retiredDuplicatePlusSlots: [], insertedSlotIds: [], insertedAliasIds: [] };
  let sedge75Id = null;

  if (await knex.schema.hasTable('products_catalog')) {
    if (!(await knex.schema.hasColumn('products_catalog', 'tech_selectable'))) {
      await knex.schema.alterTable('products_catalog', (t) => { t.boolean('tech_selectable').notNullable().defaultTo(true); });
    }
    await knex('products_catalog').whereIn('name', QUARANTINED_PRODUCTS).update({ tech_selectable: false });
    await editTextNote(knex, 'LESCO Manicure 6FL Contact Fungicide', 'mixing_instructions', MANICURE_WARNING);
    await editUseConditionsSummary(knex, 'LESCO Manicure 6FL Contact Fungicide', MANICURE_WARNING);
    await editTextNote(knex, 'LESCO Spectator T&O', 'mixing_instructions', SPECTATOR_WARNING);
    await editTextNote(knex, 'Quali-Pro T-Nex Plant Growth Regulator', 'mixing_instructions', TNEX_NOTE);
    const existing75 = await knex('products_catalog').where({ name: SEDGE_75_CATALOG }).first('id');
    sedge75Id = existing75 ? existing75.id : null;
  }

  sedge75Id = await switchSwflSedgeSlots(knex, sedge75Id, ownership);
  await ensureSedgeAlias(knex, sedge75Id, ownership);
  if (
    ownership.switchedSlots.length
    || ownership.retiredDuplicatePlusSlots?.length
    || ownership.insertedSlotIds?.length
    || ownership.insertedAliasIds.length
  ) {
    await saveOwnershipAudit(knex, ownership);
  }
};

exports.down = async function down(knex) {
  const auditRow = await readOwnershipAudit(knex);
  await restoreOwnedSedgeChanges(knex, auditRow);
  if (await knex.schema.hasTable('products_catalog')) {
    await editTextNote(knex, 'LESCO Manicure 6FL Contact Fungicide', 'mixing_instructions', MANICURE_WARNING, true);
    await editUseConditionsSummary(knex, 'LESCO Manicure 6FL Contact Fungicide', MANICURE_WARNING, true);
    await editTextNote(knex, 'LESCO Spectator T&O', 'mixing_instructions', SPECTATOR_WARNING, true);
    await editTextNote(knex, 'Quali-Pro T-Nex Plant Growth Regulator', 'mixing_instructions', TNEX_NOTE, true);
    if (await knex.schema.hasColumn('products_catalog', 'tech_selectable')) {
      await knex.schema.alterTable('products_catalog', (t) => { t.dropColumn('tech_selectable'); });
    }
  }
};

exports.QUARANTINED_PRODUCTS = QUARANTINED_PRODUCTS;
exports.MANICURE_WARNING = MANICURE_WARNING;
exports.SPECTATOR_WARNING = SPECTATOR_WARNING;
exports.TNEX_NOTE = TNEX_NOTE;
exports.SEDGE_75_ALIAS = SEDGE_75_ALIAS;
