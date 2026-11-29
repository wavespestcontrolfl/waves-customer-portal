/**
 * Clean up stale Estimator dropdown presets and add Neighbor / Same-Street preset
 * (owner ruling 2026-11-29).
 *
 * 1. Hide `prepayment` (5% — Year-1 new estimates waive $99 instead of 5%; 5% starts Year 2)
 *    and `referral` ($25 fixed — live friend referral is $50 account credit via quote code)
 *    from the Estimator dropdown by setting `show_in_estimates = false`, while keeping
 *    `is_active = true` and `show_in_invoices = true` for invoice/renewal use.
 * 2. Seed `neighbor_same_street` (Neighbor / Same-Street Discount, 5% route-density preset)
 *    so staff can offer a street-packing discount on estimates, invoices, and schedule.
 */
const MIGRATION_TAG = 'migration:20261129210000';
const AUDIT_KEY_PREFIX = 'discounts.estimator_presets:';
const HIDE_KEYS = ['prepayment', 'referral'];
const NEIGHBOR_KEY = 'neighbor_same_street';
const UP_HIDE_REASON = 'Hide stale Year-1 prepayment/referral presets from Estimator dropdown (owner 2026-11-29)';
const UP_NEIGHBOR_REASON = 'Seed Neighbor / Same-Street Discount preset (owner 2026-11-29)';
const DOWN_REASON = 'Rollback: restore estimator discount presets (20261129210000)';

const NEIGHBOR_ROW = {
  discount_key: NEIGHBOR_KEY,
  name: 'Neighbor / Same-Street Discount',
  description: 'Route-density discount for neighbors on an existing Waves street',
  discount_type: 'percentage',
  amount: 5.00,
  applies_to: 'all',
  is_stackable: true,
  stack_group: null,
  priority: 60,
  is_active: true,
  is_auto_apply: false,
  show_in_estimates: true,
  show_in_invoices: true,
  show_in_scheduling: true,
  sort_order: 18,
  color: '#0ea5e9',
};

async function audit(knex, key, oldValue, newValue, reason) {
  if (!(await knex.schema.hasTable('pricing_config_audit'))) return;
  await knex('pricing_config_audit').insert({
    config_key: `${AUDIT_KEY_PREFIX}${key}`,
    old_value: oldValue == null ? null : JSON.stringify(oldValue),
    new_value: newValue == null ? null : JSON.stringify(newValue),
    changed_by: MIGRATION_TAG,
    reason,
  });
}

async function neighborHasReferences(knex, discountId) {
  const checks = [
    ['invoice_discounts', 'discount_id'],
    ['customer_discounts', 'discount_id'],
    ['estimate_promo_codes', 'discount_id'],
    ['invoice_promo_codes', 'discount_id'],
    ['scheduled_services', 'discount_id'],
    ['scheduled_services', 'line_discount_id'],
    ['scheduled_service_addons', 'discount_id'],
  ];
  for (const [table, col] of checks) {
    if (!(await knex.schema.hasTable(table))) continue;
    if (!(await knex.schema.hasColumn(table, col))) continue;
    const ref = await knex(table).where(col, discountId).first(col);
    if (ref) return true;
  }
  return false;
}

exports.MIGRATION_TAG = MIGRATION_TAG;
exports.HIDE_KEYS = HIDE_KEYS;
exports.NEIGHBOR_KEY = NEIGHBOR_KEY;
exports.NEIGHBOR_ROW = NEIGHBOR_ROW;

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('discounts'))) return;
  const hasShowInEstimates = await knex.schema.hasColumn('discounts', 'show_in_estimates');

  if (hasShowInEstimates) {
    for (const key of HIDE_KEYS) {
      const existing = await knex('discounts').where({ discount_key: key }).forUpdate().first();
      if (!existing || existing.show_in_estimates === false) continue;
      await audit(
        knex,
        key,
        { show_in_estimates: existing.show_in_estimates },
        { show_in_estimates: false },
        UP_HIDE_REASON,
      );
      await knex('discounts')
        .where({ discount_key: key })
        .update({ show_in_estimates: false, updated_at: knex.fn.now() });
    }
  }

  const neighbor = await knex('discounts').where({ discount_key: NEIGHBOR_KEY }).first('id');
  if (!neighbor) {
    const [inserted] = await knex('discounts')
      .insert({ ...NEIGHBOR_ROW, created_at: knex.fn.now(), updated_at: knex.fn.now() })
      .onConflict('discount_key')
      .ignore()
      .returning(['id']);
    if (inserted) {
      await audit(
        knex,
        NEIGHBOR_KEY,
        { inserted: true },
        { discount_key: NEIGHBOR_KEY, name: NEIGHBOR_ROW.name, amount: NEIGHBOR_ROW.amount },
        UP_NEIGHBOR_REASON,
      );
    }
  }
};

function parseAuditJson(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return null; }
}

async function restoreHiddenPresets(knex) {
  if (!(await knex.schema.hasColumn('discounts', 'show_in_estimates'))) return;
  for (const key of HIDE_KEYS) {
    const latest = await knex('pricing_config_audit')
      .where({ config_key: `${AUDIT_KEY_PREFIX}${key}` })
      .orderBy('id', 'desc')
      .first('changed_by', 'reason', 'old_value');
    if (!latest || latest.changed_by !== MIGRATION_TAG || latest.reason !== UP_HIDE_REASON) continue;
    const oldVal = parseAuditJson(latest.old_value);
    if (!oldVal || typeof oldVal.show_in_estimates !== 'boolean') continue;
    const row = await knex('discounts').where({ discount_key: key }).forUpdate().first();
    if (!row || row.show_in_estimates !== false) continue;
    await knex('discounts')
      .where({ discount_key: key })
      .update({ show_in_estimates: oldVal.show_in_estimates, updated_at: knex.fn.now() });
    await audit(knex, key, { show_in_estimates: false }, oldVal, DOWN_REASON);
  }
}

async function removeSeededNeighborPreset(knex) {
  const neighborAudit = await knex('pricing_config_audit')
    .where({ config_key: `${AUDIT_KEY_PREFIX}${NEIGHBOR_KEY}` })
    .orderBy('id', 'desc')
    .first('changed_by', 'reason');
  if (!neighborAudit || neighborAudit.changed_by !== MIGRATION_TAG || neighborAudit.reason !== UP_NEIGHBOR_REASON) {
    return;
  }
  const row = await knex('discounts').where({ discount_key: NEIGHBOR_KEY }).forUpdate().first();
  if (!row || Number(row.times_applied || 0) !== 0) return;
  if (Number(row.amount) !== NEIGHBOR_ROW.amount || row.name !== NEIGHBOR_ROW.name) return;
  if (await neighborHasReferences(knex, row.id)) return;
  await knex('discounts').where({ id: row.id }).del();
  await audit(knex, NEIGHBOR_KEY, { discount_key: NEIGHBOR_KEY }, null, DOWN_REASON);
}

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('discounts'))) return;
  if (!(await knex.schema.hasTable('pricing_config_audit'))) return;
  await restoreHiddenPresets(knex);
  await removeSeededNeighborPreset(knex);
};
