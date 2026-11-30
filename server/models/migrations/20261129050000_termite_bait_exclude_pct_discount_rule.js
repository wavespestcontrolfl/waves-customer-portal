/**
 * Exclude termite_bait from percentage discounts in service_discount_rules
 * (owner ruling 2026-11-28).
 *
 * termite_bait stays in WAVEGUARD.qualifyingServices (tier_qualifier = true)
 * so bundling with Termite Bait still unlocks Silver/Gold/Platinum on the
 * other qualifying recurring services, while WAVEGUARD.excludedFromPercentDiscount
 * and service_discount_rules keep Termite Bait itself at 0% on new quotes.
 * Existing customers and saved pre-change quotes stay frozen on replay.
 */
const MIGRATION_TAG = 'migration:20261129050000';
const AUDIT_KEY = 'service_discount_rules.termite_bait';
const ADMIN_AUDIT_KEY = 'discount_rules:termite_bait';
const UP_REASON = 'Exclude termite_bait from % discounts while keeping tier qualification (owner 2026-11-28)';
const DOWN_REASON = 'Rollback: restore prior termite_bait discount rule (20261129050000)';
const UP_RULE_NOTES = 'Owner ruling 2026-11-28: counts toward WaveGuard tier (tier_qualifier = true) but excluded from percentage discounts on new quotes.';

async function audit(knex, oldValue, newValue, reason) {
  if (!(await knex.schema.hasTable('pricing_config_audit'))) return;
  await knex('pricing_config_audit').insert({
    config_key: AUDIT_KEY,
    old_value: oldValue == null ? null : JSON.stringify(oldValue),
    new_value: newValue == null ? null : JSON.stringify(newValue),
    changed_by: MIGRATION_TAG,
    reason,
  });
}

exports.MIGRATION_TAG = MIGRATION_TAG;
exports.UP_RULE_NOTES = UP_RULE_NOTES;

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('service_discount_rules'))) return;
  const rule = await knex('service_discount_rules')
    .where({ service_key: 'termite_bait' })
    .forUpdate()
    .first();

  if (rule) {
    if (rule.tier_qualifier === true && rule.exclude_from_pct_discount === true) return;
    await audit(
      knex,
      {
        inserted: false,
        tier_qualifier: rule.tier_qualifier,
        exclude_from_pct_discount: rule.exclude_from_pct_discount,
        notes: rule.notes,
      },
      { tier_qualifier: true, exclude_from_pct_discount: true },
      UP_REASON,
    );
    await knex('service_discount_rules')
      .where({ service_key: 'termite_bait' })
      .update({
        tier_qualifier: true,
        exclude_from_pct_discount: true,
        notes: UP_RULE_NOTES,
        updated_at: knex.fn.now(),
      });
    return;
  }

  await knex('service_discount_rules').insert({
    service_key: 'termite_bait',
    tier_qualifier: true,
    max_discount_pct: null,
    flat_credit: null,
    flat_credit_min_tier: null,
    exclude_from_pct_discount: true,
    notes: UP_RULE_NOTES,
    updated_at: knex.fn.now(),
  }).onConflict('service_key').ignore();
  await audit(
    knex,
    { inserted: true },
    { tier_qualifier: true, exclude_from_pct_discount: true },
    UP_REASON,
  );
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('service_discount_rules'))) return;
  if (!(await knex.schema.hasTable('pricing_config_audit'))) return;

  const ruleAudit = await knex('pricing_config_audit')
    .where({ config_key: AUDIT_KEY, changed_by: MIGRATION_TAG, reason: UP_REASON })
    .orderBy('id', 'desc')
    .first();
  const latestAudit = await knex('pricing_config_audit')
    .whereIn('config_key', [AUDIT_KEY, ADMIN_AUDIT_KEY])
    .orderBy('id', 'desc')
    .first('id', 'changed_by', 'reason');

  const migrationOwnsCycle = latestAudit
    && latestAudit.changed_by === MIGRATION_TAG
    && latestAudit.reason === UP_REASON;
  if (!migrationOwnsCycle || !ruleAudit?.old_value) return;

  let snapshot = null;
  try {
    snapshot = typeof ruleAudit.old_value === 'string' ? JSON.parse(ruleAudit.old_value) : ruleAudit.old_value;
  } catch { snapshot = null; }
  if (!snapshot || typeof snapshot !== 'object') return;

  const rule = await knex('service_discount_rules')
    .where({ service_key: 'termite_bait' })
    .forUpdate()
    .first();
  if (!rule || rule.tier_qualifier !== true || rule.exclude_from_pct_discount !== true) return;

  if (snapshot.inserted === true) {
    if (rule.notes !== UP_RULE_NOTES) return;
    await knex('service_discount_rules').where({ service_key: 'termite_bait' }).del();
    await audit(knex, { tier_qualifier: true, exclude_from_pct_discount: true }, null, DOWN_REASON);
    return;
  }

  await knex('service_discount_rules')
    .where({ service_key: 'termite_bait' })
    .update({
      tier_qualifier: snapshot.tier_qualifier === true,
      exclude_from_pct_discount: snapshot.exclude_from_pct_discount === true,
      ...(snapshot.notes !== undefined && rule.notes === UP_RULE_NOTES ? { notes: snapshot.notes } : {}),
      updated_at: knex.fn.now(),
    });
  await audit(knex, { tier_qualifier: true, exclude_from_pct_discount: true }, snapshot, DOWN_REASON);
};
