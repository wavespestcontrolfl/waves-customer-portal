/**
 * Lawn protocol v13 soil-temp disease triggers & 2026 SWFL pest defenses (owner 2026-12-07):
 *   5. Attach UF FAWN / GreenCast soil-temp trigger metadata (80-86F TARR) onto v13 Apr/Oct
 *      Headway Fungicide Take-All rows while keeping Headway (EPA 100-1216, 3 fl oz in 5 gal)
 *      for backpack spot work (AzProp Select EPA 89442-41 2025-11-10 label limits handheld
 *      foliar landscaping turf to 0.6 fl oz/acre, so backpack use is blocked under FIFRA).
 *   6. Add Suprado Insecticide (novaluron 10%, IRAC 15, EPA 53883-480) to products_catalog
 *      (unpriced draft, 4 gal/1k thatch carrier per label p.6 dilution chart matching Arena
 *      chinch spots; 4-hour same-day 0.25-0.5 in irrigation rule — low-volume 2 gal/1k requires
 *      immediate irrigation per label p.5), product_limits (6.76 fl oz/1k/yr, 30-day interval),
 *      and Apr-Oct conditional hot-spot chinch-nymph rows; restore Dismiss 64 oz (pure Group 14)
 *      across Mar-Nov spot windows for 2026 ALS-resistant kyllinga (manual reorder only).
 */
const crypto = require('crypto');
const { isDeepStrictEqual } = require('node:util');
const staged = require('./20261005120000_lawn_protocol_v13_staged');
const { anyV13ProtocolReferenced } = require('../../services/lawn-v13-rollback-guard');
const { validateRule } = require('../../services/service-report/lawn-watering-rule');

const { V13_VERSION } = staged;
const MIGRATION = '20261208130000_lawn_v13_fungicide_and_2026_pests';
const ACTION = 'v13_fung_2026_pests';
const CATALOG_ACTION = 'v13_fung_2026_pests_cat';
const ACTOR = 'migration 20261208130000';

const NAMES = Object.freeze({
  HEADWAY: 'Headway Fungicide',
  SUPRADO: 'Suprado Insecticide',
  DISMISS: 'Dismiss 64 oz',
});

const TAKE_ALL_WINDOWS = Object.freeze(['apr_v13_spreader_feeding', 'oct_v13_spreader_fall']);
const SUPRADO_WINDOWS = Object.freeze([
  'apr_v13_spreader_feeding', 'may_v13_tetrino_hose', 'jun_v13_hose_blackout',
  'jul_v13_inspect_spot', 'aug_v13_hose_blackout', 'sep_v13_hose_blackout', 'oct_v13_spreader_fall',
]);
const DISMISS_WINDOWS = Object.freeze([
  'mar_v13_pre_m_hose', 'apr_v13_spreader_feeding', 'may_v13_tetrino_hose',
  'jun_v13_hose_blackout', 'jul_v13_inspect_spot', 'aug_v13_hose_blackout',
  'sep_v13_hose_blackout', 'oct_v13_spreader_fall', 'nov_v13_spreader_feeding',
]);

// Staged at 4 gal/1,000 sq ft thatch volume (Suprado_Insecticide_Label_2022.pdf p.6 dilution chart,
// matching Waves' 4 gal/1k chinch carrier; low-volume 2 gal/1k requires immediate irrigation per p.5).
// Uses an owner/program 4-hour window (not label-directed same-day) so standalone visits prompt prompt
// irrigation ("by 2 PM today" after 10 AM) while never discarding Advion bait's 72-hour hold on Jun/Jul mixes.
const SUPRADO_WATERING = Object.freeze({
  mode: 'water_in', water_in_inches: 0.25, water_in_by_hours: 4, source: 'owner',
});

const SUPRADO_SAFETY_FIELDS = Object.freeze({
  category: 'insecticide', product_type: 'pesticide', formulation: 'liquid',
  active_ingredient: 'Novaluron 10%', moa_group: 'IRAC 15', irac_group: '15',
  epa_reg_number: '53883-480', container_size: '1 gal', unit_size_oz: 128,
  default_rate_per_1000: 2.2, min_label_rate_per_1000: 2.2, max_label_rate_per_1000: 3.0,
  max_annual_per_1000: 6.76, rate_unit: 'fl oz', approved_for_service_report: true,
  public_summary: 'An insect growth regulator applied to chinch bug hotspots to stop young nymphs from maturing.',
  service_report_summary: 'An insect growth regulator applied to targeted chinch bug spots.',
  customer_precaution_summary: 'Keep people and pets off treated spots until watered in and dry. Water in within 4 hours with 0.25 to 0.5 in of irrigation (immediately if applied at 2 gal/1k low-volume) and delay mowing until watered in.',
  post_application_watering: SUPRADO_WATERING,
  label_source_note: 'EPA Reg. No. 53883-480 (Quali-Pro Suprado, novaluron 10%, IRAC 15, Suprado_Insecticide_Label_2022.pdf p.5-6). Chinch bugs: 2.2-3.0 fl oz/1k (3-4 qt/ac) in 4 gal/1k into thatch (program 4h water-in; low-volume 2 gal/1k requires immediate 0.25-0.5 in irrigation per label p.5), 30-day interval, max 9.2 qt/ac/yr (6.76 fl oz/1k/yr).',
});

const SUPRADO_SPEC = Object.freeze({
  name: NAMES.SUPRADO, display_name: 'Suprado Insecticide', ...SUPRADO_SAFETY_FIELDS,
  active: true, needs_pricing: true, content_status: 'draft', customer_visibility: 'internal_only',
});

const SUPRADO_LIMITS = Object.freeze([
  {
    match_type: 'product', match_value: null, limit_type: 'annual_max_rate', limit_value: 6.76,
    limit_unit: 'fl oz/1000sf/year', severity: 'hard_block',
    description: 'Suprado Insecticide: max 6.76 fl oz per 1,000 sq ft (9.2 qt/ac) per year (EPA 53883-480).',
  },
  {
    match_type: 'product', match_value: null, limit_type: 'min_interval_days', limit_value: 30,
    limit_unit: 'days', severity: 'hard_block',
    description: 'Suprado Insecticide: minimum 30 days between applications (EPA 53883-480).',
  },
]);

const TABLES = ['products_catalog', 'lawn_protocols', 'lawn_protocol_windows', 'lawn_protocol_products', 'lawn_protocol_audit_log'];
const REF_TABLES = [
  'lawn_protocol_products', 'property_application_history', 'product_inventory_movements',
  'service_products', 'inventory_transactions', 'product_restock_requests',
  'purchase_receipt_lines', 'lawn_protocol_product_actuals',
];

const parseJson = (v) => {
  if (typeof v === 'string') { try { return JSON.parse(v) || {}; } catch { return {}; } }
  return v && typeof v === 'object' ? { ...v } : {};
};
const stripAuditMeta = (row) => {
  const out = {};
  for (const [k, v] of Object.entries(row || {})) {
    if (k === 'id' || k === 'created_at' || k === 'updated_at') continue;
    out[k] = v instanceof Date ? v.toISOString() : v;
  }
  return out;
};
const normCell = (v) => (v instanceof Date ? v.toISOString() : v);
const isNumericPair = (a, b) => (typeof a === 'number' || (typeof a === 'string' && a.trim() !== '' && Number.isFinite(Number(a))))
  && (typeof b === 'number' || (typeof b === 'string' && b.trim() !== '' && Number.isFinite(Number(b))));
const sameValue = (cur, expected) => {
  const a = normCell(cur);
  const b = normCell(expected);
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  if (typeof b === 'object') {
    const parsedA = typeof a === 'string' ? (() => { try { return JSON.parse(a); } catch { return a; } })() : a;
    return isDeepStrictEqual(parsedA, b);
  }
  if (isNumericPair(a, b) && (typeof a === 'number' || typeof b === 'number' || /^\d+(?:\.\d+)?$/.test(String(a).trim()) && /^\d+(?:\.\d+)?$/.test(String(b).trim()))) {
    return Number(a) === Number(b);
  }
  return a === b;
};
const rowMatchesSnapshot = (cur, snap) => Boolean(cur) && Object.entries(snap || {}).every(([col, val]) => sameValue(cur[col], val));
function hasCompleteSupradoWatering(raw) {
  if (raw == null) return false;
  const orig = parseJson(raw);
  const parsed = validateRule(raw);
  if (!parsed.valid || !parsed.rule) return false;
  const r = parsed.rule;
  return r.mode === 'water_in'
    && orig.water_in_by_hours != null
    && Number.isFinite(Number(r.water_in_by_hours))
    && Number(r.water_in_by_hours) > 0
    && Number(r.water_in_by_hours) <= 4
    && orig.water_in_inches != null
    && Number(r.water_in_inches) >= 0.25
    && r.water_in_same_day !== true
    && r.label_window == null
    && r.source === SUPRADO_WATERING.source;
}
async function hasAll(knex) {
  for (const t of TABLES) if (!(await knex.schema.hasTable(t))) return false;
  return true;
}
async function findCatalogRow(knex, name) {
  const exact = await knex('products_catalog').where({ name }).first('*');
  if (exact) return exact;
  if (!(await knex.schema.hasTable('product_aliases'))) return null;
  const alias = await knex('product_aliases').where({ alias_name: name }).first('product_id');
  return alias ? knex('products_catalog').where({ id: alias.product_id }).first('*') : null;
}
async function logCatalog(knex, before, after, fields) {
  await knex('lawn_protocol_audit_log').insert({
    lawn_protocol_id: null, actor_name: ACTOR, entity_type: 'catalog', entity_id: crypto.randomUUID(),
    action: CATALOG_ACTION, changed_fields: JSON.stringify(fields),
    before_snapshot: JSON.stringify(before), after_snapshot: JSON.stringify(after),
    metadata: JSON.stringify({ migration: MIGRATION }),
  });
}
async function reconcileExistingSuprado(knex, existing) {
  const row = await knex('products_catalog').where({ id: existing.id }).forUpdate().first('*');
  if (row.epa_reg_number && String(row.epa_reg_number).trim() !== '53883-480') {
    throw new Error(`[${MIGRATION}] Existing ${row.name} row has unexpected EPA Reg. No. ${row.epa_reg_number}; expected 53883-480`);
  }
  const beforeFields = {};
  const afterFields = {};
  const dbPatch = {};
  for (const [col, val] of Object.entries(SUPRADO_SAFETY_FIELDS)) {
    if (col === 'post_application_watering') {
      if (!hasCompleteSupradoWatering(row[col])) {
        beforeFields[col] = row[col] ?? null;
        afterFields[col] = val;
        dbPatch[col] = JSON.stringify(val);
      }
      continue;
    }
    if (row[col] == null || row[col] === '') {
      beforeFields[col] = row[col] ?? null;
      afterFields[col] = val;
      dbPatch[col] = val;
    }
  }
  if (Object.keys(dbPatch).length) {
    await knex('products_catalog').where({ id: row.id }).update({ ...dbPatch, updated_at: knex.fn.now() });
  }
  return { row, beforeFields, afterFields };
}
async function ensureSupradoLimits(knex, productId) {
  const insertedLimits = [];
  if (!(await knex.schema.hasTable('product_limits'))) return insertedLimits;
  for (const lim of SUPRADO_LIMITS) {
    const exists = await knex('product_limits').where({ product_id: productId, limit_type: lim.limit_type }).first('id');
    if (exists) continue;
    const [made] = await knex('product_limits').insert({ product_id: productId, ...lim }).returning('*');
    const full = made && typeof made === 'object' ? made : await knex('product_limits').where({ id: made }).first('*');
    insertedLimits.push({ id: full.id, written: stripAuditMeta(full) });
  }
  return insertedLimits;
}

async function ensureSupradoCatalogAndLimits(knex) {
  let row = await findCatalogRow(knex, NAMES.SUPRADO);
  let insertedRow = null;
  let beforeFields = null;
  let afterFields = null;
  if (!row) {
    const [made] = await knex('products_catalog').insert({
      ...SUPRADO_SPEC, post_application_watering: JSON.stringify(SUPRADO_WATERING),
    }).returning('*');
    row = made && typeof made === 'object' ? made : await knex('products_catalog').where({ id: made }).first('*');
    insertedRow = stripAuditMeta(row);
  } else {
    const res = await reconcileExistingSuprado(knex, row);
    row = res.row;
    if (Object.keys(res.afterFields).length) {
      beforeFields = res.beforeFields;
      afterFields = res.afterFields;
    }
  }
  const insertedLimits = await ensureSupradoLimits(knex, row.id);
  const limitIds = insertedLimits.map((l) => l.id);
  if (insertedRow || limitIds.length || afterFields) {
    await logCatalog(
      knex,
      { productId: row.id, inserted: Boolean(insertedRow), ...(beforeFields ? { fields: beforeFields } : {}) },
      {
        productId: row.id, inserted: Boolean(insertedRow), limitIds, limits: insertedLimits,
        ...(insertedRow ? { insertedRow } : {}),
        ...(afterFields ? { fields: afterFields } : {}),
      },
      ['suprado_seed']
    );
  }
  return row.id;
}
async function ensureSpotRow(knex, winId, spec, existing, updated, inserted) {
  const active = existing.find((r) => r.product_name === spec.product_name && parseJson(r.gates).retired !== true);
  if (active) return;
  const retired = existing.find((r) => r.product_name === spec.product_name && parseJson(r.gates).retired === true);
  if (retired) {
    const prevGates = parseJson(retired.gates);
    const nextGates = { ...prevGates, ...spec.gates };
    delete nextGates.retired;
    const patch = { product_id: spec.product_id ?? retired.product_id, rate_per_1000: spec.rate_per_1000, rate_unit: spec.rate_unit, carrier_gal_per_1000: spec.carrier_gal_per_1000, gates: nextGates };
    await knex('lawn_protocol_products').where({ id: retired.id }).update({ ...patch, gates: JSON.stringify(nextGates), updated_at: knex.fn.now() });
    updated.push({ rowId: retired.id, before: { product_id: retired.product_id, rate_per_1000: retired.rate_per_1000, rate_unit: retired.rate_unit, carrier_gal_per_1000: retired.carrier_gal_per_1000, gates: prevGates }, after: patch });
    return;
  }
  const [made] = await knex('lawn_protocol_products').insert({
    lawn_protocol_window_id: winId, product_id: spec.product_id, product_name: spec.product_name,
    role: spec.role, application_mode: 'spot', rate_per_1000: spec.rate_per_1000, rate_unit: spec.rate_unit,
    carrier_gal_per_1000: spec.carrier_gal_per_1000, default_in_plan: false, gates: JSON.stringify(spec.gates),
    annual_counter: JSON.stringify({}), mixing: JSON.stringify({}), report_copy: JSON.stringify({ role: spec.role }),
    sort_order: spec.sort_order,
  }).returning('*');
  const full = made && typeof made === 'object' ? made : await knex('lawn_protocol_products').where({ id: made }).first('*');
  inserted.push({ rowId: full.id, windowId: winId, productName: spec.product_name, written: stripAuditMeta(full) });
}
async function patchProtocol(knex, protocol, ids) {
  const windows = await knex('lawn_protocol_windows').where({ lawn_protocol_id: protocol.id }).select('id', 'window_key').forUpdate();
  const winByKey = new Map(windows.map((w) => [w.window_key, w]));
  const rowsOf = async (key) => {
    const win = winByKey.get(key);
    return win ? knex('lawn_protocol_products').where({ lawn_protocol_window_id: win.id }).forUpdate().select('*') : [];
  };
  const updated = [];
  const inserted = [];
  for (const key of TAKE_ALL_WINDOWS) {
    for (const row of (await rowsOf(key)).filter((r) => r.product_name === NAMES.HEADWAY && parseJson(r.gates).retired !== true)) {
      const prevGates = parseJson(row.gates);
      if (prevGates.soilTempF === '80-86F_TARR') continue;
      const nextGates = { ...prevGates, soilTempF: '80-86F_TARR' };
      await knex('lawn_protocol_products').where({ id: row.id }).update({ gates: JSON.stringify(nextGates), updated_at: knex.fn.now() });
      updated.push({ rowId: row.id, before: { gates: prevGates }, after: { gates: nextGates } });
    }
  }
  for (const key of SUPRADO_WINDOWS) {
    const win = winByKey.get(key);
    if (!win) continue;
    await ensureSpotRow(knex, win.id, {
      product_id: ids.suprado, product_name: NAMES.SUPRADO, role: 'insecticide_spot',
      rate_per_1000: 2.2, rate_unit: 'fl oz', carrier_gal_per_1000: 4, sort_order: 62,
      gates: { trigger: 'chinch_nymph_hot_spot', minIntervalDays: 30, annualMaxFlOzPer1000: 6.76, waterInProgramHours: 4 },
    }, await rowsOf(key), updated, inserted);
  }
  for (const key of DISMISS_WINDOWS) {
    const win = winByKey.get(key);
    if (!win) continue;
    await ensureSpotRow(knex, win.id, {
      product_id: ids.dismiss, product_name: NAMES.DISMISS, role: 'post_emergent_spot',
      rate_per_1000: 0.18, rate_unit: 'fl oz', carrier_gal_per_1000: 2, sort_order: 64,
      gates: { trigger: 'kyllinga_sedge_als_rotation', maxTempF: 85, delayWateringHours: 24 },
    }, await rowsOf(key), updated, inserted);
  }
  if (!updated.length && !inserted.length) return;
  await knex('lawn_protocol_audit_log').insert({
    lawn_protocol_id: protocol.id, actor_name: ACTOR, entity_type: 'protocol', entity_id: protocol.id,
    action: ACTION, changed_fields: JSON.stringify(['products']),
    before_snapshot: JSON.stringify({ updated }), after_snapshot: JSON.stringify({ inserted }),
    metadata: JSON.stringify({ migration: MIGRATION, gate: 'GATE_LAWN_V13' }),
  });
}

exports.up = async function up(knex) {
  if (!(await hasAll(knex))) return;
  const protocols = await knex('lawn_protocols').where({ version: V13_VERSION }).select('id', 'protocol_key');
  if (!protocols.length) return;
  const suprado = await ensureSupradoCatalogAndLimits(knex);
  const dismiss = (await findCatalogRow(knex, NAMES.DISMISS))?.id ?? null;
  for (const protocol of protocols) await patchProtocol(knex, protocol, { suprado, dismiss });
};

async function fkHasReference(knex, table, col, productId, ownLimitSet) {
  if (table === 'product_limits') {
    const rows = await knex(table).where(col, productId).select('id');
    return rows.some((r) => !ownLimitSet.has(String(r.id)));
  }
  return Boolean(await knex(table).where(col, productId).first(knex.raw('1')));
}

async function productHasReferences(knex, productId, ownLimitIds = []) {
  const ownLimitSet = new Set((ownLimitIds || []).map(String));
  const fks = await knex.raw(`
    SELECT c.conrelid::regclass::text AS tbl, a.attname AS col
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
    JOIN pg_class p ON p.oid = c.confrelid
    JOIN pg_namespace n ON n.oid = p.relnamespace
    WHERE c.contype = 'f' AND p.relname = 'products_catalog' AND n.nspname = current_schema()
  `).then((r) => r.rows || []).catch(() => []);
  for (const { tbl, col } of fks) {
    const table = String(tbl).replace(/^[^.]+\./, '').replace(/"/g, '');
    if (await fkHasReference(knex, table, col, productId, ownLimitSet)) return true;
  }
  for (const table of REF_TABLES) {
    if (!(await knex.schema.hasTable(table)) || !(await knex.schema.hasColumn(table, 'product_id'))) continue;
    if (await knex(table).where({ product_id: productId }).first(knex.raw('1'))) return true;
  }
  return false;
}

async function restoreReconciledFields(knex, productId, beforeFields, afterFields) {
  const cur = await knex('products_catalog').where({ id: productId }).forUpdate().first('*');
  if (!cur) return;
  const revert = {};
  for (const [col, prevVal] of Object.entries(beforeFields)) {
    if (!sameValue(cur[col], afterFields[col])) continue;
    revert[col] = col === 'post_application_watering' && prevVal != null ? JSON.stringify(prevVal) : prevVal;
  }
  if (Object.keys(revert).length) {
    await knex('products_catalog').where({ id: productId }).update({ ...revert, updated_at: knex.fn.now() });
  }
}

async function limitsMatchWritten(knex, limits) {
  if (!Array.isArray(limits) || !limits.length || !(await knex.schema.hasTable('product_limits'))) return true;
  for (const lim of limits) {
    const cur = await knex('product_limits').where({ id: lim.id }).forUpdate().first('*');
    if (cur && !rowMatchesSnapshot(cur, lim.written)) return false;
  }
  return true;
}

async function deleteUnchangedLimits(knex, after) {
  if (!(await knex.schema.hasTable('product_limits'))) return;
  if (Array.isArray(after.limits) && after.limits.length) {
    for (const lim of after.limits) {
      const cur = await knex('product_limits').where({ id: lim.id }).forUpdate().first('*');
      if (cur && rowMatchesSnapshot(cur, lim.written)) await knex('product_limits').where({ id: lim.id }).del();
    }
  } else if (Array.isArray(after.limitIds) && after.limitIds.length) {
    await knex('product_limits').whereIn('id', after.limitIds).del();
  }
}

async function revertCatalogLog(knex, log) {
  const before = parseJson(log.before_snapshot);
  const after = parseJson(log.after_snapshot);
  const referenced = after.productId ? await productHasReferences(knex, after.productId, after.limitIds) : false;
  if (!referenced && after.productId) {
    if (after.inserted) {
      const cur = await knex('products_catalog').where({ id: after.productId }).forUpdate().first('*');
      const canDelete = cur && rowMatchesSnapshot(cur, after.insertedRow) && await limitsMatchWritten(knex, after.limits);
      if (canDelete) {
        await deleteUnchangedLimits(knex, after);
        await knex('products_catalog').where({ id: after.productId }).del();
      }
    } else {
      await deleteUnchangedLimits(knex, after);
      if (before.fields && after.fields) await restoreReconciledFields(knex, after.productId, before.fields, after.fields);
    }
  }
  await knex('lawn_protocol_audit_log').where({ id: log.id }).del();
}

async function revertInsertedProductRow(knex, ins) {
  const cur = await knex('lawn_protocol_products').where({ id: ins.rowId }).forUpdate().first('*');
  if (!cur) return;
  if (ins.written && !rowMatchesSnapshot(cur, ins.written)) return;
  await knex('lawn_protocol_products').where({ id: ins.rowId }).del();
}

async function revertUpdatedProductRow(knex, upd) {
  const cur = await knex('lawn_protocol_products').where({ id: upd.rowId }).forUpdate().first('*');
  if (!cur) return;
  const revert = {};
  for (const [col, prevVal] of Object.entries(upd.before || {})) {
    if (upd.after && !sameValue(cur[col], upd.after[col])) continue;
    revert[col] = col === 'gates' ? JSON.stringify(prevVal) : prevVal;
  }
  if (Object.keys(revert).length) {
    await knex('lawn_protocol_products').where({ id: upd.rowId }).update({ ...revert, updated_at: knex.fn.now() });
  }
}

exports.down = async function down(knex) {
  if (!(await hasAll(knex))) return;
  const logs = await knex('lawn_protocol_audit_log').where({ action: ACTION }).select('id', 'before_snapshot', 'after_snapshot');
  const catLogs = await knex('lawn_protocol_audit_log').where({ action: CATALOG_ACTION }).select('id', 'before_snapshot', 'after_snapshot');
  if ((logs.length || catLogs.length) && await anyV13ProtocolReferenced(knex)) {
    console.log(`[${MIGRATION}] rollback skipped: a scheduled visit or completion references ${V13_VERSION}`);
    return;
  }
  for (const log of logs) {
    const before = parseJson(log.before_snapshot);
    const after = parseJson(log.after_snapshot);
    for (const ins of after.inserted || []) await revertInsertedProductRow(knex, ins);
    for (const upd of before.updated || []) await revertUpdatedProductRow(knex, upd);
    await knex('lawn_protocol_audit_log').where({ id: log.id }).del();
  }
  for (const log of catLogs) await revertCatalogLog(knex, log);
};

Object.assign(exports, {
  V13_VERSION, MIGRATION, ACTION, CATALOG_ACTION, NAMES,
  TAKE_ALL_WINDOWS, SUPRADO_WINDOWS, DISMISS_WINDOWS, SUPRADO_WATERING, SUPRADO_SAFETY_FIELDS, SUPRADO_SPEC, SUPRADO_LIMITS,
});
