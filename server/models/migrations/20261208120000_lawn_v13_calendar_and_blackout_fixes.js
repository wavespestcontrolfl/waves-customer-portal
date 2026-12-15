/**
 * Lawn protocol v13 calendar & blackout bug fixes (owner 2026-12-07):
 *   1. Move LESCO 44-0-0 OPTI120 (1.0 lb N) to May (9x Round 4 + 12x May bridge);
 *      swap 12x April to LESCO 24-0-11 (0.75 lb N); keep May Tetrino conditional.
 *   2. Zero N in Nov & Dec (retire Nov 24-0-11, Dec 10-0-22 & Black Out 0-0-24;
 *      add Nutra-TECH 6 fl oz hose); lower Feb 24-0-11 to 0.5 lb N (9x R3 = 0.75).
 *   3. Drop Jan Stonewall 4FL and Jun Dimension 2EW (2x/yr Group 3 pre-em only).
 *   4. Lower Nutra-TECH catalog default/max to 6/9 fl oz (SiteOne 511665 max = 9),
 *      lower Jun/Aug/Sep staged Nutra-TECH to 6 fl oz, remove paleTurfRate &
 *      northPortProductWindow (legal under Ord. 2023-14), retire Aug/Sep K-Acetate.
 */
const crypto = require('crypto');
const staged = require('./20261005120000_lawn_protocol_v13_staged');
const aprilPolymer = require('./20261022195000_lawn_v13_april_polymer_n_v3');
const decPotash = require('./20261008130000_lawn_v13_december_potash');
const summerK = require('./20261029170000_lawn_v13_summer_potassium');
const { anyV13ProtocolReferenced } = require('../../services/lawn-v13-rollback-guard');

const { V13_VERSION } = staged;
const MIGRATION = '20261208120000_lawn_v13_calendar_and_blackout_fixes';
const ACTION = 'v13_cal_blackout_fixes';
const CATALOG_ACTION = 'v13_cal_blackout_cat';
const ACTOR = 'migration 20261208120000';
const NAMES = Object.freeze({
  NT: staged.NAMES.NT, STW4: staged.NAMES.STW, DIM2: staged.NAMES.DIM, F24: staged.NAMES.F24,
  POLY44: aprilPolymer.NEW_NAME, TET: staged.NAMES.TET, K20: summerK.NAME, DEC1022: decPotash.NEW_NAME,
  BLACKOUT: 'LESCO Black Out 0-0-24 AM Spar-TECH',
});
const WINDOW_GOALS = Object.freeze({
  jan_v13_pre_m_hose: { goal: 'Winter micronutrients in one hose pass; spot treatment for active large patch and weeds.' },
  may_v13_tetrino_hose: {
    goal: 'Pre-blackout slow-release feeding (44-0-0 OPTI120); optional scouted Tetrino, chinch bug, weed and dry spots.',
    production_mode: 'spreader_plus_spot_backpack',
  },
  jun_v13_hose_blackout: { goal: 'Label-rate micronutrients with no N or P (legal in North Port); gray leaf spot, mole cricket and chinch bug spots.' },
  aug_v13_hose_blackout: { goal: 'Label-rate micronutrients with no N or P (legal in North Port); gray leaf spot and caterpillar spots.' },
  sep_v13_hose_blackout: { goal: 'Label-rate micronutrients with no N or P (legal in North Port); fall take-all and caterpillar spots; sweep after any storm.' },
  nov_v13_spreader_feeding: {
    goal: 'Zero-nitrogen micronutrients in one hose pass; mapped large patch and weed spots.',
    production_mode: 'main_reel_plus_spot_backpack', default_carrier_gal_per_1000: 1,
  },
  dec_v13_spreader_feeding: {
    goal: 'Zero-nitrogen micronutrients in one hose pass; active large patch and weed spots.',
    production_mode: 'main_reel_plus_spot_backpack', default_carrier_gal_per_1000: 1,
  },
});
const RETIRE_ROWS = Object.freeze([
  ['jan_v13_pre_m_hose', NAMES.STW4], ['jun_v13_hose_blackout', NAMES.DIM2],
  ['aug_v13_hose_blackout', NAMES.K20], ['sep_v13_hose_blackout', NAMES.K20],
  ['nov_v13_spreader_feeding', NAMES.F24], ['dec_v13_spreader_feeding', NAMES.DEC1022],
  ['dec_v13_spreader_feeding', NAMES.BLACKOUT],
]);
const SUMMER_NT_WINDOWS = Object.freeze(['jun_v13_hose_blackout', 'aug_v13_hose_blackout', 'sep_v13_hose_blackout']);
const TABLES = ['products_catalog', 'lawn_protocols', 'lawn_protocol_windows', 'lawn_protocol_products', 'lawn_protocol_audit_log'];

const parseJson = (v) => {
  if (typeof v === 'string') { try { return JSON.parse(v) || {}; } catch { return {}; } }
  return v && typeof v === 'object' ? { ...v } : {};
};
async function hasAll(knex) {
  for (const t of TABLES) if (!(await knex.schema.hasTable(t))) return false;
  return true;
}
async function findCatalogId(knex, name) {
  const exact = await knex('products_catalog').where({ name }).first('id');
  if (exact) return exact.id;
  if (!(await knex.schema.hasTable('product_aliases'))) return null;
  const alias = await knex('product_aliases').where({ alias_name: name }).first('product_id');
  return alias?.product_id ?? null;
}
async function fixNutraTechCatalog(knex) {
  const productId = await findCatalogId(knex, NAMES.NT);
  if (!productId) return;
  const row = await knex('products_catalog').where({ id: productId }).forUpdate()
    .first('id', 'default_rate_per_1000', 'max_label_rate_per_1000');
  if (!row) return;
  const beforeDefault = row.default_rate_per_1000 == null ? null : Number(row.default_rate_per_1000);
  const beforeMax = row.max_label_rate_per_1000 == null ? null : Number(row.max_label_rate_per_1000);
  const patch = {};
  if (beforeDefault == null || beforeDefault > 6) patch.default_rate_per_1000 = 6;
  if (beforeMax == null || beforeMax > 9) patch.max_label_rate_per_1000 = 9;
  if (!Object.keys(patch).length) return;
  await knex('products_catalog').where({ id: row.id }).update({ ...patch, updated_at: knex.fn.now() });
  await knex('lawn_protocol_audit_log').insert({
    lawn_protocol_id: null, actor_name: ACTOR, entity_type: 'catalog', entity_id: crypto.randomUUID(),
    action: CATALOG_ACTION, changed_fields: JSON.stringify(Object.keys(patch)),
    before_snapshot: JSON.stringify({ productId: row.id, default_rate_per_1000: beforeDefault, max_label_rate_per_1000: beforeMax }),
    after_snapshot: JSON.stringify({ productId: row.id, ...patch }),
    metadata: JSON.stringify({ migration: MIGRATION }),
  });
}
async function updateRow(knex, row, patch, log) {
  const before = {};
  const dbPatch = { updated_at: knex.fn.now() };
  for (const [col, val] of Object.entries(patch)) {
    before[col] = col === 'gates' ? parseJson(row[col]) : row[col];
    dbPatch[col] = col === 'gates' ? JSON.stringify(val) : val;
  }
  await knex('lawn_protocol_products').where({ id: row.id }).update(dbPatch);
  log.push({ rowId: row.id, before, after: patch });
}
async function ensureBroadcastRow(knex, winId, spec, existing, log) {
  if (existing.some((r) => r.product_name === spec.product_name && parseJson(r.gates).retired !== true)) return;
  const [made] = await knex('lawn_protocol_products').insert({
    lawn_protocol_window_id: winId, product_id: spec.product_id, product_name: spec.product_name,
    role: spec.role, application_mode: 'broadcast', rate_per_1000: spec.rate_per_1000, rate_unit: spec.rate_unit,
    carrier_gal_per_1000: spec.carrier_gal_per_1000, default_in_plan: true, gates: JSON.stringify(spec.gates),
    annual_counter: JSON.stringify({}), mixing: JSON.stringify({}), report_copy: JSON.stringify({ role: spec.role }),
    sort_order: spec.sort_order,
  }).returning('id');
  log.push({ rowId: made && typeof made === 'object' ? made.id : made, windowId: winId, productName: spec.product_name });
}
async function syncWindowGoals(knex, winByKey, log) {
  for (const [key, changes] of Object.entries(WINDOW_GOALS)) {
    const win = winByKey.get(key);
    if (!win) continue;
    const before = {};
    const diff = {};
    for (const [col, val] of Object.entries(changes)) {
      if (String(win[col] ?? '') !== String(val)) { before[col] = win[col]; diff[col] = val; }
    }
    if (!Object.keys(diff).length) continue;
    await knex('lawn_protocol_windows').where({ id: win.id }).update({ ...diff, updated_at: knex.fn.now() });
    log.push({ windowId: win.id, windowKey: key, before, after: diff });
  }
}
async function retireOldRows(knex, rowsOf, updated) {
  for (const [key, productName] of RETIRE_ROWS) {
    for (const row of (await rowsOf(key)).filter((r) => r.product_name === productName)) {
      const gates = parseJson(row.gates);
      if (gates.retired === true && row.default_in_plan === false) continue;
      await updateRow(knex, row, { default_in_plan: false, gates: { ...gates, retired: true } }, updated);
    }
  }
}
async function updateSpringAndSummerRows(knex, rowsOf, ids, updated) {
  for (const row of (await rowsOf('feb_v13_spreader_green_up')).filter((r) => r.product_name === NAMES.F24)) {
    const gates = parseJson(row.gates);
    if (gates.targetN !== '0.5 lb N/1000' || gates.roundsTargetN !== '0.75 lb N/1000') {
      await updateRow(knex, row, { gates: { ...gates, targetN: '0.5 lb N/1000', roundsTargetN: '0.75 lb N/1000' } }, updated);
    }
  }
  for (const row of (await rowsOf('apr_v13_spreader_feeding')).filter((r) => r.product_name === NAMES.POLY44)) {
    const gates = parseJson(row.gates);
    if (gates.planVisitsPerYear !== 12) continue;
    await updateRow(knex, row, { product_name: NAMES.F24, product_id: ids.f24 ?? row.product_id, gates: { ...gates, targetN: '0.75 lb N/1000' } }, updated);
  }
  for (const key of SUMMER_NT_WINDOWS) {
    for (const row of (await rowsOf(key)).filter((r) => r.product_name === NAMES.NT)) {
      const gates = parseJson(row.gates);
      const next = { ...gates };
      delete next.paleTurfRate;
      delete next.northPortProductWindow;
      if (Number(row.rate_per_1000) !== 6 || 'paleTurfRate' in gates || 'northPortProductWindow' in gates) {
        await updateRow(knex, row, { rate_per_1000: 6, gates: next }, updated);
      }
    }
  }
}
async function updateMayAndWinterRows(knex, winByKey, rowsOf, ids, updated, inserted) {
  const mayWin = winByKey.get('may_v13_tetrino_hose');
  if (mayWin) {
    const mayRows = await rowsOf('may_v13_tetrino_hose');
    for (const row of mayRows.filter((r) => r.product_name === NAMES.TET && r.default_in_plan === true)) {
      await updateRow(knex, row, { default_in_plan: false }, updated);
    }
    await ensureBroadcastRow(knex, mayWin.id, {
      product_id: ids.poly44, product_name: NAMES.POLY44, role: 'nutrition', rate_per_1000: null,
      rate_unit: 'lb_n', carrier_gal_per_1000: null, sort_order: 23,
      gates: { targetN: '1.0 lb N/1000', fertilizerSafety: true, northPortBlocked: true, blackoutSensitive: true },
    }, mayRows, inserted);
  }
  for (const [key, sortOrder] of [['nov_v13_spreader_feeding', 49], ['dec_v13_spreader_feeding', 52]]) {
    const win = winByKey.get(key);
    if (!win) continue;
    await ensureBroadcastRow(knex, win.id, {
      product_id: ids.nt, product_name: NAMES.NT, role: 'micronutrients', rate_per_1000: 6,
      rate_unit: 'fl oz', carrier_gal_per_1000: 1, gates: {}, sort_order: sortOrder,
    }, await rowsOf(key), inserted);
  }
}
async function patchProtocol(knex, protocol, ids) {
  const windows = await knex('lawn_protocol_windows').where({ lawn_protocol_id: protocol.id })
    .select('id', 'window_key', 'goal', 'production_mode', 'default_carrier_gal_per_1000').forUpdate();
  const winByKey = new Map(windows.map((w) => [w.window_key, w]));
  const rowsOf = async (key) => {
    const win = winByKey.get(key);
    return win ? knex('lawn_protocol_products').where({ lawn_protocol_window_id: win.id }).forUpdate().select('*') : [];
  };
  const updated = [];
  const inserted = [];
  const winChanges = [];
  await syncWindowGoals(knex, winByKey, winChanges);
  await retireOldRows(knex, rowsOf, updated);
  await updateSpringAndSummerRows(knex, rowsOf, ids, updated);
  await updateMayAndWinterRows(knex, winByKey, rowsOf, ids, updated, inserted);
  if (!updated.length && !inserted.length && !winChanges.length) return;
  await knex('lawn_protocol_audit_log').insert({
    lawn_protocol_id: protocol.id, actor_name: ACTOR, entity_type: 'protocol', entity_id: protocol.id,
    action: ACTION, changed_fields: JSON.stringify(['products', 'windows']),
    before_snapshot: JSON.stringify({ updated, windows: winChanges }), after_snapshot: JSON.stringify({ inserted }),
    metadata: JSON.stringify({ migration: MIGRATION, gate: 'GATE_LAWN_V13' }),
  });
}

exports.up = async function up(knex) {
  if (!(await hasAll(knex))) return;
  const protocols = await knex('lawn_protocols').where({ version: V13_VERSION }).select('id', 'protocol_key');
  if (!protocols.length) return;
  await fixNutraTechCatalog(knex);
  const ids = { nt: await findCatalogId(knex, NAMES.NT), f24: await findCatalogId(knex, NAMES.F24), poly44: await findCatalogId(knex, NAMES.POLY44) };
  for (const protocol of protocols) await patchProtocol(knex, protocol, ids);
};

async function revertCatalogLog(knex, log) {
  const before = parseJson(log.before_snapshot);
  const after = parseJson(log.after_snapshot);
  if (before.productId) {
    const cur = await knex('products_catalog').where({ id: before.productId }).forUpdate()
      .first('default_rate_per_1000', 'max_label_rate_per_1000');
    const revert = {};
    if (cur && 'default_rate_per_1000' in after && Number(cur.default_rate_per_1000) === Number(after.default_rate_per_1000)) {
      revert.default_rate_per_1000 = before.default_rate_per_1000;
    }
    if (cur && 'max_label_rate_per_1000' in after && Number(cur.max_label_rate_per_1000) === Number(after.max_label_rate_per_1000)) {
      revert.max_label_rate_per_1000 = before.max_label_rate_per_1000;
    }
    if (Object.keys(revert).length) {
      await knex('products_catalog').where({ id: before.productId }).update({ ...revert, updated_at: knex.fn.now() });
    }
  }
  await knex('lawn_protocol_audit_log').where({ id: log.id }).del();
}

async function revertProtocolLog(knex, log) {
  const before = parseJson(log.before_snapshot);
  const after = parseJson(log.after_snapshot);
  for (const ins of after.inserted || []) await knex('lawn_protocol_products').where({ id: ins.rowId }).del();
  for (const upd of before.updated || []) {
    const revert = { updated_at: knex.fn.now() };
    for (const [col, val] of Object.entries(upd.before || {})) revert[col] = col === 'gates' ? JSON.stringify(val) : val;
    await knex('lawn_protocol_products').where({ id: upd.rowId }).update(revert);
  }
  for (const w of before.windows || []) await knex('lawn_protocol_windows').where({ id: w.windowId }).update({ ...w.before, updated_at: knex.fn.now() });
  await knex('lawn_protocol_audit_log').where({ id: log.id }).del();
}

exports.down = async function down(knex) {
  if (!(await hasAll(knex))) return;
  const logs = await knex('lawn_protocol_audit_log').where({ action: ACTION }).select('id', 'before_snapshot', 'after_snapshot');
  const catLogs = await knex('lawn_protocol_audit_log').where({ action: CATALOG_ACTION }).select('id', 'before_snapshot', 'after_snapshot');
  if ((logs.length || catLogs.length) && await anyV13ProtocolReferenced(knex)) {
    console.log(`[${MIGRATION}] rollback skipped: a scheduled visit or completion references ${V13_VERSION}`);
    return;
  }
  for (const log of logs) await revertProtocolLog(knex, log);
  for (const log of catLogs) await revertCatalogLog(knex, log);
};

Object.assign(exports, { V13_VERSION, MIGRATION, ACTION, CATALOG_ACTION, NAMES, RETIRE_ROWS, SUMMER_NT_WINDOWS, WINDOW_GOALS });
