// Palm Injections & Trunk Treatments compliance + config cleanup (2026-12-02 owner "all rec"):
//   1. Hold services.palm_injection off instant public self-booking (public_quote_selectable = false).
//   2. Enable closeout compliance gates on services.palm_injection_semiannual
//      (requires_application_log = true, required_photo_count = 2, requires_customer_notice = true)
//      and remove retired combo/blend wording from its description.
//   3. Mark ArborJet Tree-Age R10 Insecticide (EPA 74578-12) restricted_use = true in products_catalog.
//   4. Strip retired combo_small / combo_medium / combo_large keys from pricing_config.palm_pricing
//      and seed missing V2 minimums & UF lab pass-through keys so Admin Pricing Settings & db-bridge govern them.
//   5. Remove dead pricing_config.palm_rules row.
// Does NOT touch service_taxability (held for CPA).

const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261202210000_palm_injection_compliance_cleanup';
const AUDIT_ACTION = 'migration:20261202210000:palm_compliance_cleanup';
const BACKUP_KEY = 'migration.20261202210000.palm_compliance_backup';
const SEMIANNUAL_DESCRIPTION = 'Recurring twice-yearly preventive trunk injection program for healthy Florida palms. Priced per palm with site assessment.';
const RETIRED_COMBO_KEYS = ['combo_small', 'combo_medium', 'combo_large'];
const V2_PALM_PRICING_DEFAULTS = Object.freeze({
  v2_min_per_visit_standalone: 150,
  v2_min_per_visit_stacked: 95,
  lab_test_pool_fee: 100,
  lab_test_per_palm_fee: 60,
});
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseJsonData(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return { ...raw };
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function auditIfAvailable(knex, resourceType, resourceId, resourceKey, before, after) {
  if (!(await knex.schema.hasTable('audit_log'))) return;
  const normalizedId = resourceId && UUID_RE.test(String(resourceId)) ? String(resourceId) : null;
  await recordAuditEvent({
    actor_type: 'system',
    action: AUDIT_ACTION,
    resource_type: resourceType,
    resource_id: normalizedId,
    metadata: { migration: MIGRATION, key: resourceKey, before, after },
    critical: true,
    trx: knex,
  });
}

async function applySelectiveRowPatch(knex, tableName, row, entries) {
  const before = {};
  const patch = {};
  for (const [col, nextVal, predicate] of entries) {
    if (predicate && await knex.schema.hasColumn(tableName, col)) {
      before[col] = row[col];
      patch[col] = nextVal;
    }
  }
  if (!Object.keys(patch).length) return null;
  await knex(tableName).where({ id: row.id }).update(patch);
  return { before, after: patch };
}

async function restoreSelectiveRowPatch(knex, tableName, whereClause, changeRecord) {
  if (!changeRecord || !changeRecord.before || !changeRecord.after) return;
  const current = await knex(tableName).where(whereClause).first();
  if (!current) return;
  const restorePatch = {};
  for (const [col, expectedAfter] of Object.entries(changeRecord.after)) {
    if (await knex.schema.hasColumn(tableName, col) && current[col] === expectedAfter) {
      restorePatch[col] = changeRecord.before[col];
    }
  }
  if (Object.keys(restorePatch).length) {
    await knex(tableName).where(whereClause).update(restorePatch);
  }
}

async function cleanServicesRows(knex, backup) {
  if (!(await knex.schema.hasTable('services'))) return;

  const palmRow = await knex('services').where({ service_key: 'palm_injection' }).first();
  if (palmRow) {
    const diff = await applySelectiveRowPatch(knex, 'services', palmRow, [
      ['public_quote_selectable', false, palmRow.public_quote_selectable !== false],
    ]);
    if (diff) {
      backup.palm_injection = diff;
      await auditIfAvailable(knex, 'services', palmRow.id, palmRow.service_key, diff.before, diff.after);
    }
  }

  const semiRow = await knex('services').where({ service_key: 'palm_injection_semiannual' }).first();
  if (!semiRow) return;
  const diff = await applySelectiveRowPatch(knex, 'services', semiRow, [
    ['requires_application_log', true, semiRow.requires_application_log !== true],
    ['required_photo_count', 2, Number(semiRow.required_photo_count) !== 2],
    ['requires_customer_notice', true, semiRow.requires_customer_notice !== true],
    ['description', SEMIANNUAL_DESCRIPTION, /combo|blend/i.test(String(semiRow.description || ''))],
  ]);
  if (diff) {
    backup.palm_injection_semiannual = diff;
    await auditIfAvailable(knex, 'services', semiRow.id, semiRow.service_key, diff.before, diff.after);
  }
}

async function markTreeAgeRestricted(knex, backup) {
  if (!(await knex.schema.hasTable('products_catalog'))) return;
  if (!(await knex.schema.hasColumn('products_catalog', 'restricted_use'))) return;
  const rows = await knex('products_catalog')
    .where('epa_reg_number', '74578-12')
    .orWhere('name', 'ArborJet Tree-Age R10 Insecticide')
    .select('id', 'name', 'epa_reg_number', 'restricted_use');
  const changed = [];
  for (const row of rows) {
    const diff = await applySelectiveRowPatch(knex, 'products_catalog', row, [
      ['restricted_use', true, row.restricted_use !== true],
    ]);
    if (diff) {
      changed.push({ id: row.id, ...diff });
      await auditIfAvailable(knex, 'products_catalog', row.id, row.epa_reg_number || row.name, diff.before, diff.after);
    }
  }
  if (changed.length) backup.tree_age_rows = changed;
}

function transformPalmPricingData(currentData) {
  const nextData = { ...currentData };
  const removed = {};
  const added = {};
  for (const k of RETIRED_COMBO_KEYS) {
    if (k in nextData) {
      removed[k] = nextData[k];
      delete nextData[k];
    }
  }
  for (const [k, val] of Object.entries(V2_PALM_PRICING_DEFAULTS)) {
    if (!(k in nextData)) {
      nextData[k] = val;
      added[k] = val;
    }
  }
  return { nextData, removed, added };
}

async function cleanPricingConfig(knex, backup) {
  if (!(await knex.schema.hasTable('pricing_config'))) return;
  const palmPricingRow = await knex('pricing_config').where({ config_key: 'palm_pricing' }).first();
  if (palmPricingRow) {
    const { nextData, removed, added } = transformPalmPricingData(parseJsonData(palmPricingRow.data));
    backup.palm_pricing_removed = removed;
    backup.palm_pricing_added = added;
    if (Object.keys(removed).length > 0 || Object.keys(added).length > 0) {
      await knex('pricing_config')
        .where({ config_key: 'palm_pricing' })
        .update({ data: JSON.stringify(nextData), updated_at: knex.fn.now() });
      await auditIfAvailable(knex, 'pricing_config', palmPricingRow.id, 'palm_pricing', { removed }, { strippedKeys: Object.keys(removed), seededKeys: added });
    }
  }

  const palmRulesRow = await knex('pricing_config').where({ config_key: 'palm_rules' }).first();
  if (palmRulesRow) {
    backup.palm_rules = {
      config_key: palmRulesRow.config_key,
      name: palmRulesRow.name,
      category: palmRulesRow.category,
      sort_order: palmRulesRow.sort_order,
      data: typeof palmRulesRow.data === 'string' ? palmRulesRow.data : JSON.stringify(palmRulesRow.data || {}),
    };
    await knex('pricing_config').where({ config_key: 'palm_rules' }).del();
    await auditIfAvailable(knex, 'pricing_config', palmRulesRow.id, 'palm_rules', { exists: true }, { deleted: true });
  }
}

async function restorePricingConfig(knex, backup) {
  if (!(await knex.schema.hasTable('pricing_config'))) return;
  const hasRemoved = backup.palm_pricing_removed && Object.keys(backup.palm_pricing_removed).length > 0;
  const hasAdded = backup.palm_pricing_added && Object.keys(backup.palm_pricing_added).length > 0;
  if (hasRemoved || hasAdded) {
    const currentRow = await knex('pricing_config').where({ config_key: 'palm_pricing' }).first();
    if (currentRow) {
      const merged = { ...(backup.palm_pricing_removed || {}), ...parseJsonData(currentRow.data) };
      for (const [k, seededVal] of Object.entries(backup.palm_pricing_added || {})) {
        if (k in merged && merged[k] === seededVal) delete merged[k];
      }
      await knex('pricing_config')
        .where({ config_key: 'palm_pricing' })
        .update({ data: JSON.stringify(merged), updated_at: knex.fn.now() });
    }
  }
  if (backup.palm_rules) {
    const exists = await knex('pricing_config').where({ config_key: 'palm_rules' }).first();
    if (!exists) await knex('pricing_config').insert(backup.palm_rules);
  }
}

exports.up = async function up(knex) {
  const backup = {};
  await cleanServicesRows(knex, backup);
  await markTreeAgeRestricted(knex, backup);
  await cleanPricingConfig(knex, backup);
  if (await knex.schema.hasTable('system_settings')) {
    const existingBackup = await knex('system_settings').where({ key: BACKUP_KEY }).first();
    if (!existingBackup) {
      await knex('system_settings').insert({
        key: BACKUP_KEY,
        value: JSON.stringify(backup),
        category: 'migrations',
        description: 'Rollback backup for 20261202210000_palm_injection_compliance_cleanup',
      });
    }
  }
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('system_settings'))) return;
  const backupRow = await knex('system_settings').where({ key: BACKUP_KEY }).first();
  if (!backupRow) return;
  const backup = parseJsonData(backupRow.value);
  if (await knex.schema.hasTable('services')) {
    await restoreSelectiveRowPatch(knex, 'services', { service_key: 'palm_injection' }, backup.palm_injection);
    await restoreSelectiveRowPatch(knex, 'services', { service_key: 'palm_injection_semiannual' }, backup.palm_injection_semiannual);
  }
  if (Array.isArray(backup.tree_age_rows) && await knex.schema.hasTable('products_catalog')) {
    for (const row of backup.tree_age_rows) {
      await restoreSelectiveRowPatch(knex, 'products_catalog', { id: row.id }, row);
    }
  }
  await restorePricingConfig(knex, backup);
  await knex('system_settings').where({ key: BACKUP_KEY }).del();
};

exports.MIGRATION = MIGRATION;
exports.AUDIT_ACTION = AUDIT_ACTION;
exports.BACKUP_KEY = BACKUP_KEY;
exports.RETIRED_COMBO_KEYS = RETIRED_COMBO_KEYS;
exports.V2_PALM_PRICING_DEFAULTS = V2_PALM_PRICING_DEFAULTS;
