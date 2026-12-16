/**
 * Give the five Lawn Care and two Mosquito catalog rows distinct short_names
 * matching the Pest cadence convention (`Pest Quarterly`, `Pest Monthly`, etc.).
 *
 * Atomic & concurrent-safe per legacy alias (`Lawn Care`, `Mosquito`):
 * - Locks candidate catalog rows (`FOR UPDATE`) inside a per-group savepoint,
 *   verifies the exact expected ownership + billing_type set, checks catalog
 *   and name-only visit/add-on collisions, and applies conditional updates.
 * - Backfills `service_key_snapshot = 'mosquito_monthly'` only on unlinked
 *   monthly/unspecified recurring `'Mosquito'` visits (never `seasonal_feb_oct`).
 * - Persists applied rows and backfilled IDs in `system_settings` for safe
 *   conditional rollback in `down()`.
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

const STATE_KEY = 'migration.20261215235000.state';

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

function withForUpdate(query) {
  return typeof query.forUpdate === 'function' ? query.forUpdate() : query;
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
  if (!(await knex.schema.hasTable('system_settings'))) {
    return { changed: [], backfilledMosquitoIds: [] };
  }
  const row = await knex('system_settings').where({ key: STATE_KEY }).first();
  if (!row) return { changed: [], backfilledMosquitoIds: [] };
  try {
    const parsed = JSON.parse(row.value);
    return {
      changed: Array.isArray(parsed?.changed) ? parsed.changed : [],
      backfilledMosquitoIds: Array.isArray(parsed?.backfilledMosquitoIds) ? parsed.backfilledMosquitoIds : [],
    };
  } catch {
    return { changed: [], backfilledMosquitoIds: [] };
  }
}

async function writeState(knex, { changed, backfilledMosquitoIds }) {
  if (!(await knex.schema.hasTable('system_settings'))) return;
  if (!changed.length && !backfilledMosquitoIds.length) {
    await knex('system_settings').where({ key: STATE_KEY }).del();
    return;
  }
  const existing = await knex('system_settings').where({ key: STATE_KEY }).first();
  const value = JSON.stringify({ changed, backfilledMosquitoIds });
  if (existing) await knex('system_settings').where({ key: STATE_KEY }).update({ value });
  else await knex('system_settings').insert({ key: STATE_KEY, value });
}

async function hasTargetCollision(knex, rowId, targetShortName) {
  const existingShort = await knex('services')
    .whereRaw('lower(btrim(short_name)) = lower(btrim(?))', [targetShortName])
    .first('id');
  if (existingShort && existingShort.id !== rowId) return true;
  const existingName = await knex('services')
    .whereRaw('lower(btrim(name)) = lower(btrim(?))', [targetShortName])
    .first('id');
  return Boolean(existingName && existingName.id !== rowId);
}

async function countNameOnlyReferences(knex, label) {
  let count = 0;
  if (await knex.schema.hasTable('scheduled_services')) {
    const ids = await knex('scheduled_services')
      .whereNull('service_id')
      .whereRaw('lower(btrim(service_type)) = lower(btrim(?))', [label])
      .pluck('id');
    count += ids.length;
  }
  if (await knex.schema.hasTable('scheduled_service_addons')) {
    const ids = await knex('scheduled_service_addons')
      .whereNull('service_id')
      .whereRaw('lower(btrim(service_name)) = lower(btrim(?))', [label])
      .pluck('id');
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
  const owners = await withForUpdate(
    knex('services').whereRaw('lower(btrim(short_name)) = lower(btrim(?))', [legacyAlias]),
  ).select('id', 'service_key', 'short_name', 'billing_type');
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

async function hasColumnSafe(knex, table, column) {
  if (!knex.schema || typeof knex.schema.hasColumn !== 'function') return true;
  return knex.schema.hasColumn(table, column);
}

async function backfillRecurringMosquitoSnapshots(knex) {
  if (!(await knex.schema.hasTable('scheduled_services'))) return [];
  if (!(await hasColumnSafe(knex, 'scheduled_services', 'service_key_snapshot'))) return [];
  const q = knex('scheduled_services')
    .whereNull('service_id')
    .where({ is_recurring: true })
    .whereRaw("coalesce(btrim(service_key_snapshot), '') = ''")
    .whereRaw('lower(btrim(service_type)) = lower(?)', ['Mosquito']);
  if (await hasColumnSafe(knex, 'scheduled_services', 'recurring_pattern')) {
    q.whereRaw("coalesce(lower(btrim(recurring_pattern)), '') in ('', 'monthly')");
  }
  const updated = await q.update({ service_key_snapshot: 'mosquito_monthly' }, ['id']);
  if (!Array.isArray(updated)) return [];
  return updated
    .map((row) => (row && typeof row === 'object' ? row.id : row))
    .filter((id) => id != null);
}

async function revertMosquitoSnapshots(knex, ids) {
  if (!ids.length || !(await knex.schema.hasTable('scheduled_services'))) return [];
  const q = knex('scheduled_services')
    .whereIn('id', ids)
    .whereNull('service_id')
    .where({ is_recurring: true, service_key_snapshot: 'mosquito_monthly' })
    .whereRaw('lower(btrim(service_type)) = lower(?)', ['Mosquito']);
  if (await hasColumnSafe(knex, 'scheduled_services', 'recurring_pattern')) {
    q.whereRaw("coalesce(lower(btrim(recurring_pattern)), '') in ('', 'monthly')");
  }
  await q.update({ service_key_snapshot: null });
  return [];
}

async function canRevertGroup(knex, legacyAlias, entries) {
  const existingLegacy = await withForUpdate(
    knex('services').whereRaw('lower(btrim(short_name)) = lower(btrim(?))', [legacyAlias]),
  ).select('id');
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
    const plan = await collectGroupPlan(trx, legacyAlias, targets);
    if (!plan.length) return null;
    for (const item of plan) {
      const updated = await trx('services')
        .where({ id: item.id, service_key: item.key, billing_type: item.billing_type })
        .whereRaw('lower(btrim(short_name)) = lower(btrim(?))', [item.from])
        .update({ short_name: item.to });
      if (updated !== 1) throw new GroupAbortError(`${legacyAlias} group aborted: concurrent catalog edit on ${item.key}`);
    }
    const backfilled = legacyAlias === 'Mosquito' ? await backfillRecurringMosquitoSnapshots(trx) : [];
    return { plan, backfilled };
  });
}

async function applyGroupDown(knex, legacyAlias, entries, backfilledMosquitoIds) {
  return runGroupAtomic(knex, async (trx) => {
    const { ok, live } = await canRevertGroup(trx, legacyAlias, entries);
    if (!ok) return null;
    for (const { entry } of live) {
      const q = trx('services')
        .where({ id: entry.id })
        .whereRaw('lower(btrim(short_name)) = lower(btrim(?))', [entry.to]);
      if (entry.billing_type) q.where({ billing_type: entry.billing_type });
      const updated = await q.update({ short_name: entry.from });
      if (updated !== 1) throw new GroupAbortError(`${legacyAlias} rollback aborted: concurrent catalog edit on ${entry.key}`);
    }
    if (legacyAlias === 'Mosquito' && live.length) {
      await revertMosquitoSnapshots(trx, backfilledMosquitoIds);
    }
    return { reverted: true };
  });
}

exports.TARGETS = TARGETS;
exports.STATE_KEY = STATE_KEY;

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('services'))) {
    console.warn('[distinct-short-names] services table absent — skipping');
    return;
  }
  const prior = await readState(knex);
  const byId = new Map(prior.changed.map((entry) => [entry.id, entry]));
  const backfilledSet = new Set(prior.backfilledMosquitoIds);

  for (const [legacyAlias, targets] of groupByFrom(TARGETS)) {
    const res = await applyGroupUp(knex, legacyAlias, targets);
    if (!res) continue;
    res.plan.forEach((item) => byId.set(item.id, item));
    res.backfilled.forEach((id) => backfilledSet.add(id));
  }

  await writeState(knex, {
    changed: [...byId.values()],
    backfilledMosquitoIds: [...backfilledSet],
  });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('services'))) return;
  const state = await readState(knex);
  if (!state.changed.length && !state.backfilledMosquitoIds.length) return;

  const retained = [];
  let remainingBackfilled = state.backfilledMosquitoIds;

  for (const [legacyAlias, entries] of groupByFrom(state.changed)) {
    const res = await applyGroupDown(knex, legacyAlias, entries, remainingBackfilled);
    if (!res) {
      retained.push(...entries);
      continue;
    }
    if (legacyAlias === 'Mosquito') remainingBackfilled = [];
  }

  await writeState(knex, { changed: retained, backfilledMosquitoIds: remainingBackfilled });
};
