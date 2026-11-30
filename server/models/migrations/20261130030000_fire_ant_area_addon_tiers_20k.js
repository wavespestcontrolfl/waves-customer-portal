/**
 * Fire Ant Yard Treatment (`area_addon_fire_ant_yard`): extend live area tiers up to 20,000 sq ft
 * so standalone Fire Ant and same-trip/add-on Fire Ant share the exact same DB-backed pricing
 * tiers ($99 @ 3k, $129 @ 5k, $169 @ 8k, scaling cleanly up to 20k sq ft; custom quote > 20k).
 *
 * Moves in live data (`pricing_config.area_addon_pricing`):
 *   - items.fire_ant_yard.tiers: [3000, 5000, 8000] -> [3000, 5000, 8000, 12000, 16000, 20000]
 *   - pricing_config_audit entry under MIGRATION_TAG
 *   - pricing_changelog entry (category 'rule')
 *
 * Only runs when `fire_ant_yard.tiers` still equals the seeded [3000, 5000, 8000]; any custom
 * admin edit is left untouched. `down()` reverses only when tiers still equal NEW_TIERS and the
 * latest audit entry changing `fire_ant_yard.tiers` was written by this migration.
 */
const MIGRATION_TAG = 'migration:20261130030000';
const DOWN_TAG = `${MIGRATION_TAG}:down`;
const CONFIG_KEY = 'area_addon_pricing';
const ITEM_KEY = 'fire_ant_yard';
const OLD_TIERS = [3000, 5000, 8000];
const NEW_TIERS = [3000, 5000, 8000, 12000, 16000, 20000];

const CHANGELOG_IDENTITY = {
  version_from: 'v4.9',
  version_to: 'v4.9',
  changed_by: 'claude-2026-11-30',
  category: 'rule',
  summary: 'Fire Ant Yard Treatment: extend area_addon_pricing tiers up to 20,000 sq ft ($99/$129/$169/$219/$269/$319 own visit).',
};

function parseData(row) {
  try { return typeof row.data === 'string' ? JSON.parse(row.data) : (row.data || {}); } catch { return null; }
}

function parseJson(text) {
  if (text == null) return null;
  if (typeof text === 'object') return text;
  try { return JSON.parse(text); } catch { return null; }
}

function sameTiers(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length
    && a.every((v, idx) => Number.isInteger(Number(v)) && Number(v) === Number(b[idx]));
}

const isPlain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const tiersOf = (data) => (isPlain(data?.items) && isPlain(data.items[ITEM_KEY]) ? data.items[ITEM_KEY].tiers : undefined);
const withTiers = (data, tiers) => ({
  ...data,
  items: { ...data.items, [ITEM_KEY]: { ...data.items[ITEM_KEY], tiers: [...tiers] } },
});

async function hasAuditTable(knex) {
  return knex.schema.hasTable('pricing_config_audit');
}

async function lastTiersChange(knex) {
  const entries = await knex('pricing_config_audit')
    .where({ config_key: CONFIG_KEY })
    .orderBy('id', 'desc')
    .select('id', 'changed_by', 'old_value', 'new_value');
  return entries.find((entry) => {
    const prev = tiersOf(parseJson(entry.old_value));
    const next = tiersOf(parseJson(entry.new_value));
    return !sameTiers(prev, next);
  }) || null;
}

async function auditInsert(knex, oldValue, newValue, changedBy, reason) {
  if (!(await hasAuditTable(knex))) return;
  await knex('pricing_config_audit').insert({
    config_key: CONFIG_KEY,
    old_value: oldValue == null ? null : JSON.stringify(oldValue),
    new_value: newValue == null ? null : JSON.stringify(newValue),
    changed_by: changedBy,
    reason,
  });
}

async function lockedRow(knex) {
  const row = await knex('pricing_config').where({ config_key: CONFIG_KEY }).forUpdate().first();
  const data = row ? parseData(row) : null;
  return isPlain(data) ? data : null;
}

async function writeRow(knex, next) {
  await knex('pricing_config')
    .where({ config_key: CONFIG_KEY })
    .update({ data: JSON.stringify(next), updated_at: knex.fn.now() });
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('pricing_config'))) return;
  const data = await lockedRow(knex);
  if (!data || !sameTiers(tiersOf(data), OLD_TIERS)) return;

  const next = withTiers(data, NEW_TIERS);
  await writeRow(knex, next);
  await auditInsert(knex, data, next, MIGRATION_TAG,
    'Owner 2026-11-29 ruling (keep 129 fire ant): extend area_addon_pricing fire_ant_yard tiers [3000, 5000, 8000] -> [3000, 5000, 8000, 12000, 16000, 20000].');

  if (!(await knex.schema.hasTable('pricing_changelog'))) return;
  const existing = await knex('pricing_changelog').where(CHANGELOG_IDENTITY).first('id');
  if (existing) return;
  await knex('pricing_changelog').insert({
    ...CHANGELOG_IDENTITY,
    affected_services: JSON.stringify(['area_addon', 'area_addon_fire_ant_yard']),
    before_value: JSON.stringify({ [CONFIG_KEY]: { items: { [ITEM_KEY]: { tiers: OLD_TIERS } } } }),
    after_value: JSON.stringify({ [CONFIG_KEY]: { items: { [ITEM_KEY]: { tiers: NEW_TIERS } } } }),
    rationale: 'Owner 2026-11-29: unify standalone Fire Ant Yard Treatment onto the live $99/$129/$169 Area Add-Ons table and extend fire_ant_yard tiers cleanly through 20,000 sq ft.',
  });
};

exports.down = async function down(knex) {
  if (await knex.schema.hasTable('pricing_changelog')) {
    await knex('pricing_changelog').where(CHANGELOG_IDENTITY).del();
  }
  if (!(await hasAuditTable(knex)) || !(await knex.schema.hasTable('pricing_config'))) return;
  const data = await lockedRow(knex);
  if (!data || !sameTiers(tiersOf(data), NEW_TIERS)) return;
  const own = await lastTiersChange(knex);
  if (!own || own.changed_by !== MIGRATION_TAG) return;
  const before = tiersOf(parseJson(own.old_value));
  if (!sameTiers(before, OLD_TIERS)) return;

  const next = withTiers(data, before);
  await writeRow(knex, next);
  await auditInsert(knex, data, next, DOWN_TAG,
    'Rollback of 2026-11-30 fire_ant_yard tier expansion back to [3000, 5000, 8000].');
};

module.exports.MIGRATION_TAG = MIGRATION_TAG;
module.exports.OLD_TIERS = OLD_TIERS;
module.exports.NEW_TIERS = NEW_TIERS;
module.exports.CHANGELOG_IDENTITY = CHANGELOG_IDENTITY;
