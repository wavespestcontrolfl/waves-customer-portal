/**
 * Give the five Lawn Care and two Mosquito catalog rows distinct short_names
 * matching the Pest cadence convention (`Pest Quarterly`, `Pest Monthly`, etc.).
 *
 * Atomic & concurrent-safe per legacy alias (`Lawn Care`, `Mosquito`):
 * - Acquires table locks (`services` SHARE ROW EXCLUSIVE; `scheduled_services`
 *   and `scheduled_service_addons` SHARE) inside a per-group savepoint so no
 *   concurrent admin edit or name-only booking can race collision checks.
 * - Normalizes whitespace with ECMAScript `.trim()` whitespace characters in
 *   Postgres (`btrim(coalesce(col, ''), ?)`) to match runtime resolver trimming.
 * - Does not persist inferred `service_key_snapshot` values on visits; legacy
 *   recurring monthly `'Mosquito'` visits keep resolving via the cadence-aware
 *   runtime fallback in `service-completion-profiles.js`.
 */
'use strict';

const TARGETS = [
  { service_key: 'lawn_care_6week', from: 'Lawn Care', to: 'Lawn 6-Wk', billing_type: 'recurring' },
  { service_key: 'lawn_care_monthly', from: 'Lawn Care', to: 'Lawn Monthly', billing_type: 'recurring' },
  { service_key: 'lawn_care_one_time', from: 'Lawn Care', to: 'Lawn One-Time', billing_type: 'one_time' },
  { service_key: 'lawn_care_quarterly', from: 'Lawn Care', to: 'Lawn Quarterly', billing_type: 'recurring' },
  { service_key: 'lawn_care_recurring', from: 'Lawn Care', to: 'Lawn Bi-Monthly', billing_type: 'recurring' },
  { service_key: 'mosquito_monthly', from: 'Mosquito', to: 'Mosquito Monthly', billing_type: 'recurring' },
  { service_key: 'mosquito_one_time', from: 'Mosquito', to: 'Mosquito One-Time', billing_type: 'one_time' },
];

const STATE_KEY = 'migration.20261215235500.state';
// Matches JavaScript String.prototype.trim() (ASCII + Unicode whitespace).
const JS_TRIM_CHARS = ' \t\n\r\f\v\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';

class GroupAbortError extends Error {
  constructor(message) {
    super(message);
    this.isGroupAbort = true;
  }
}

function groupByFrom(entries) {
  const groups = new Map();
  for (const entry of entries) {
    if (!groups.has(entry.from)) groups.set(entry.from, []);
    groups.get(entry.from).push(entry);
  }
  return groups;
}

function whereNormalizedEquals(query, col, value) {
  return query.whereRaw(`lower(btrim(coalesce(${col}, ''), ?)) = lower(?)`, [JS_TRIM_CHARS, String(value || '').trim()]);
}

function withForUpdate(query) {
  return typeof query.forUpdate === 'function' ? query.forUpdate() : query;
}

async function lockTablesForGroup(trx) {
  if (typeof trx.raw !== 'function') return;
  await trx.raw('LOCK TABLE services IN SHARE ROW EXCLUSIVE MODE');
  if (await trx.schema.hasTable('scheduled_services')) {
    await trx.raw('LOCK TABLE scheduled_services IN SHARE MODE');
  }
  if (await trx.schema.hasTable('scheduled_service_addons')) {
    await trx.raw('LOCK TABLE scheduled_service_addons IN SHARE MODE');
  }
}

async function runGroupAtomic(knex, fn) {
  try {
    if (typeof knex.transaction === 'function') return await knex.transaction(fn);
    return await fn(knex);
  } catch (err) {
    if (err && err.isGroupAbort) {
      console.warn(`[distinct-short-names] ${err.message}`);
      return null;
    }
    throw err;
  }
}

async function readState(knex) {
  if (!(await knex.schema.hasTable('system_settings'))) return [];
  const row = await knex('system_settings').where({ key: STATE_KEY }).first();
  if (!row) return [];
  try {
    const parsed = JSON.parse(row.value);
    return Array.isArray(parsed?.changed) ? parsed.changed : [];
  } catch {
    return [];
  }
}

async function writeState(knex, changed) {
  if (!(await knex.schema.hasTable('system_settings'))) return;
  if (!changed.length) {
    await knex('system_settings').where({ key: STATE_KEY }).del();
    return;
  }
  const existing = await knex('system_settings').where({ key: STATE_KEY }).first();
  const value = JSON.stringify({ changed });
  if (existing) await knex('system_settings').where({ key: STATE_KEY }).update({ value });
  else await knex('system_settings').insert({ key: STATE_KEY, value });
}

async function hasTargetCollision(knex, rowId, targetShortName) {
  const existingShort = await whereNormalizedEquals(knex('services'), 'short_name', targetShortName).first('id');
  if (existingShort && existingShort.id !== rowId) return true;
  const existingName = await whereNormalizedEquals(knex('services'), 'name', targetShortName).first('id');
  return Boolean(existingName && existingName.id !== rowId);
}

async function countNameOnlyReferences(knex, label) {
  let count = 0;
  if (await knex.schema.hasTable('scheduled_services')) {
    const ids = await whereNormalizedEquals(knex('scheduled_services').whereNull('service_id'), 'service_type', label).pluck('id');
    count += ids.length;
  }
  if (await knex.schema.hasTable('scheduled_service_addons')) {
    const ids = await whereNormalizedEquals(knex('scheduled_service_addons').whereNull('service_id'), 'service_name', label).pluck('id');
    count += ids.length;
  }
  return count;
}

function matchExpectedOwners(owners, targets) {
  if (owners.length !== targets.length) return null;
  const byKey = new Map(owners.map((row) => [row.service_key, row]));
  const matched = [];
  for (const target of targets) {
    const row = byKey.get(target.service_key);
    if (!row || row.billing_type !== target.billing_type) return null;
    matched.push({ row, target });
  }
  return matched;
}

async function collectGroupPlan(knex, legacyAlias, targets) {
  const owners = await withForUpdate(whereNormalizedEquals(knex('services'), 'short_name', legacyAlias))
    .select('id', 'service_key', 'short_name', 'billing_type');
  if (!owners.length) return [];
  const matched = matchExpectedOwners(owners, targets);
  if (!matched) {
    console.warn(`[distinct-short-names] ${legacyAlias} group skipped: unexpected legacy ownership or billing_type set`);
    return [];
  }
  const plan = [];
  for (const { row, target } of matched) {
    if (await hasTargetCollision(knex, row.id, target.to)) {
      console.warn(`[distinct-short-names] ${legacyAlias} group skipped: "${target.to}" already in use`);
      return [];
    }
    if ((await countNameOnlyReferences(knex, target.to)) > 0) {
      console.warn(`[distinct-short-names] ${legacyAlias} group skipped: "${target.to}" already referenced by name-only visit or add-on`);
      return [];
    }
    plan.push({
      id: row.id,
      key: target.service_key,
      from: target.from,
      to: target.to,
      billing_type: target.billing_type,
    });
  }
  return plan;
}

async function canRevertGroup(knex, legacyAlias, entries) {
  const existingLegacy = await withForUpdate(whereNormalizedEquals(knex('services'), 'short_name', legacyAlias)).select('id');
  if (existingLegacy.length > 0) return { ok: false, live: [] };
  const live = [];
  for (const entry of entries) {
    const current = await withForUpdate(knex('services').where({ id: entry.id }))
      .first('id', 'short_name', 'billing_type');
    if (!current || String(current.short_name || '').trim() !== entry.to) return { ok: false, live: [] };
    if (entry.billing_type && current.billing_type !== entry.billing_type) return { ok: false, live: [] };
    if ((await countNameOnlyReferences(knex, entry.to)) > 0) return { ok: false, live: [] };
    live.push({ entry, billingType: current.billing_type });
  }
  if (live.length === 1 && live[0].billingType === 'one_time') return { ok: false, live: [] };
  return { ok: true, live };
}

async function applyGroupUp(knex, legacyAlias, targets) {
  return runGroupAtomic(knex, async (trx) => {
    await lockTablesForGroup(trx);
    const plan = await collectGroupPlan(trx, legacyAlias, targets);
    if (!plan.length) return null;
    for (const item of plan) {
      const updated = await whereNormalizedEquals(
        trx('services').where({ id: item.id, service_key: item.key, billing_type: item.billing_type }),
        'short_name',
        item.from,
      ).update({ short_name: item.to });
      if (updated !== 1) throw new GroupAbortError(`${legacyAlias} group aborted: concurrent catalog edit on ${item.key}`);
    }
    return plan;
  });
}

async function applyGroupDown(knex, legacyAlias, entries) {
  return runGroupAtomic(knex, async (trx) => {
    await lockTablesForGroup(trx);
    const { ok, live } = await canRevertGroup(trx, legacyAlias, entries);
    if (!ok) return null;
    for (const { entry } of live) {
      const q = whereNormalizedEquals(trx('services').where({ id: entry.id }), 'short_name', entry.to);
      if (entry.billing_type) q.where({ billing_type: entry.billing_type });
      const updated = await q.update({ short_name: entry.from });
      if (updated !== 1) throw new GroupAbortError(`${legacyAlias} rollback aborted: concurrent catalog edit on ${entry.key}`);
    }
    return true;
  });
}

exports.TARGETS = TARGETS;
exports.STATE_KEY = STATE_KEY;

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('services'))) {
    console.warn('[distinct-short-names] services table absent — skipping');
    return;
  }
  const byId = new Map((await readState(knex)).map((entry) => [entry.id, entry]));

  for (const [legacyAlias, targets] of groupByFrom(TARGETS)) {
    const plan = await applyGroupUp(knex, legacyAlias, targets);
    if (!plan) continue;
    plan.forEach((item) => byId.set(item.id, item));
  }

  await writeState(knex, [...byId.values()]);
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('services'))) return;
  const changed = await readState(knex);
  if (!changed.length) return;

  const retained = [];
  for (const [legacyAlias, entries] of groupByFrom(changed)) {
    const reverted = await applyGroupDown(knex, legacyAlias, entries);
    if (!reverted) retained.push(...entries);
  }

  await writeState(knex, retained);
};
