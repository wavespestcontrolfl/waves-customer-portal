/**
 * Lawn protocol v13: set carrier_gal_per_1000 = 2 on the active Celsius + Certainty + NIS
 * backpack weed-mix rows (owner 2026-12-01, PR #9021 Codex P1).
 *
 * The Certainty Turf Herbicide (EPA 59639-226) backpack label rate is 2 gal spray solution per
 * 1,000 sq ft (0.028 oz / 1,000 = 0.014 oz per gal = 0.056 oz per 4-gal FlowZone). Because
 * Celsius WG and LESCO 90/10 Nonionic Surfactant are tank-mixed in the same backpack in every
 * v13 window that carries an active Certainty row (Jan, Mar, May, Oct, Nov, Dec), all three
 * active weed-mix rows in those windows move from carrier_gal_per_1000 = 1 to 2 together so
 * waveguard-plan-engine.js, job-card.js, and lawn-tank-reference.js compute matching doses.
 *
 * Out of scope, left unchanged at carrier_gal_per_1000 = 1:
 *   - Celsius-alone windows (Feb, Jun, Jul, Aug, Sep — no active Certainty row);
 *   - Retired rows (gates.retired === true);
 *   - Blindside Herbicide (standalone after Celsius cap, never mixed with Certainty);
 *   - Bermuda-removal surfactant rows (gates.tankMixWith is Recognition/Fusilade, not Celsius WG);
 *   - Any row whose carrier_gal_per_1000 is no longer 1 (manual office edit preserved).
 *
 * Idempotent: a second up() finds carrier_gal_per_1000 = 2 and writes nothing.
 * down(): exact-equality guarded (restores 2 -> 1 only for rows still holding 2 and only for
 * protocols not referenced by scheduled_services or lawn_protocol_service_completions).
 */

const staged = require('./20261005120000_lawn_protocol_v13_staged');

const V13_VERSION = staged.V13_VERSION;
const ACTION = 'v13_weed_mix_carrier_2gal';
const ACTOR = 'migration 20261201180000';
const MIGRATION = '20261201180000_lawn_v13_weed_mix_carrier_2gal';
const N = staged.NAMES;
const OLD_CARRIER = 1;
const NEW_CARRIER = 2;
const REQUIRED_TABLES = ['lawn_protocols', 'lawn_protocol_windows', 'lawn_protocol_products', 'lawn_protocol_audit_log'];

function asObject(value) {
  if (typeof value === 'string') {
    try { return JSON.parse(value) || {}; } catch { return {}; }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

const isRetired = (row) => asObject(row.gates).retired === true;

function isMixedWeedRow(row) {
  if (isRetired(row) || row.application_mode !== 'spot') return false;
  if (row.product_name === N.CEL || row.product_name === N.CER) return true;
  if (row.product_name === N.NIS) {
    return asObject(row.gates).tankMixWith === N.CEL;
  }
  return false;
}

async function hasAllTables(knex) {
  for (const table of REQUIRED_TABLES) {
    if (!(await knex.schema.hasTable(table))) return false;
  }
  return true;
}

async function isReferenced(knex, protocol) {
  if ((await knex.schema.hasTable('scheduled_services'))
    && await knex('scheduled_services').where({ lawn_protocol_key: protocol.protocol_key, lawn_protocol_version: V13_VERSION }).first('id')) {
    return true;
  }
  if (await knex.schema.hasTable('lawn_protocol_service_completions')) {
    return Boolean(await knex('lawn_protocol_service_completions')
      .where({ lawn_protocol_id: protocol.id })
      .orWhere({ protocol_key: protocol.protocol_key, protocol_version: V13_VERSION })
      .first('id'));
  }
  return false;
}

exports.up = async function up(knex) {
  if (!(await hasAllTables(knex))) return;
  const protocols = await knex('lawn_protocols').where({ version: V13_VERSION }).select('id', 'protocol_key');
  if (!protocols.length) return;

  for (const protocol of protocols) {
    const rows = await knex('lawn_protocol_products as p')
      .join('lawn_protocol_windows as w', 'p.lawn_protocol_window_id', 'w.id')
      .where('w.lawn_protocol_id', protocol.id)
      .orderBy(['w.month', 'p.sort_order', 'p.id'])
      .select('p.*', 'w.window_key');

    const activeCertaintyWindows = new Set(
      rows
        .filter((row) => !isRetired(row) && row.application_mode === 'spot' && row.product_name === N.CER)
        .map((row) => row.lawn_protocol_window_id),
    );
    if (!activeCertaintyWindows.size) continue;

    const updated = [];
    for (const row of rows) {
      if (!activeCertaintyWindows.has(row.lawn_protocol_window_id)) continue;
      if (!isMixedWeedRow(row)) continue;
      if (Number(row.carrier_gal_per_1000) !== OLD_CARRIER) continue;

      const count = await knex('lawn_protocol_products')
        .where({ id: row.id })
        .where('carrier_gal_per_1000', OLD_CARRIER)
        .update({ carrier_gal_per_1000: NEW_CARRIER, updated_at: knex.fn.now() });
      if (!count) continue;
      updated.push({
        rowId: row.id,
        windowKey: row.window_key,
        productName: row.product_name,
        before: OLD_CARRIER,
        after: NEW_CARRIER,
      });
    }

    if (!updated.length) continue;
    await knex('lawn_protocol_audit_log').insert({
      lawn_protocol_id: protocol.id,
      actor_name: ACTOR,
      entity_type: 'protocol',
      entity_id: protocol.id,
      action: ACTION,
      changed_fields: JSON.stringify(['products']),
      before_snapshot: JSON.stringify({ updated: updated.map(({ rowId, windowKey, productName, before }) => ({ rowId, windowKey, productName, carrier_gal_per_1000: before })) }),
      after_snapshot: JSON.stringify({ updated: updated.map(({ rowId, windowKey, productName, after }) => ({ rowId, windowKey, productName, carrier_gal_per_1000: after })) }),
      metadata: JSON.stringify({ migration: MIGRATION, gate: 'GATE_LAWN_V13' }),
    });
  }
};

exports.down = async function down(knex) {
  if (!(await hasAllTables(knex))) return;
  const protocols = await knex('lawn_protocols').where({ version: V13_VERSION }).select('id', 'protocol_key');

  for (const protocol of protocols) {
    if (await isReferenced(knex, protocol)) continue;
    const logs = await knex('lawn_protocol_audit_log')
      .where({ lawn_protocol_id: protocol.id, action: ACTION })
      .orderBy('id', 'desc')
      .select('id', 'after_snapshot');

    for (const log of logs) {
      const entries = asObject(log.after_snapshot).updated || [];
      let allRestored = true;
      for (const entry of entries) {
        const current = await knex('lawn_protocol_products').where({ id: entry.rowId }).first('id', 'carrier_gal_per_1000');
        if (!current) continue;
        if (Number(current.carrier_gal_per_1000) !== NEW_CARRIER) {
          allRestored = false;
          continue;
        }
        await knex('lawn_protocol_products')
          .where({ id: entry.rowId })
          .where('carrier_gal_per_1000', NEW_CARRIER)
          .update({ carrier_gal_per_1000: OLD_CARRIER, updated_at: knex.fn.now() });
      }
      if (allRestored) {
        await knex('lawn_protocol_audit_log').where({ id: log.id }).del();
      }
    }
  }
};

exports.ACTION = ACTION;
exports.MIGRATION = MIGRATION;
exports.OLD_CARRIER = OLD_CARRIER;
exports.NEW_CARRIER = NEW_CARRIER;
