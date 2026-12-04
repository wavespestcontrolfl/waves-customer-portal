/**
 * Full service-lane audit PR 1 (owner 2026-12-03 `build both`):
 * 1. Materialize explicit closeout requirements on services rows that category/regex
 *    inference previously misclassified:
 *      - rodent_bait_quarterly, rodent_bait_setup, tick_control:
 *        requires_application_log = true, requires_customer_notice = true
 *      - rodent_general_one_time, rodent_guarantee, dethatching, plugging, top_dressing:
 *        requires_application_log = false, requires_customer_notice = false
 *    Uses normalizeRequirements(row) for inferred rows so existing photo/report/signature
 *    defaults stay intact while pinning closeout_requirements_source = 'audit_closeout_truth_v1'.
 * 2. Hide wildlife_trapping from public self-quote and online booking
 *    (public_quote_selectable = false, booking_enabled = false) to match Waves'
 *    "Refer Out — Do Not Trap" policy (0 live visits / 0 projects ever).
 */
const { normalizeRequirements } = require('../../services/service-closeout-requirements');
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261203230000_audit_closeout_truth_and_wildlife';
const SOURCE_MARKER = 'audit_closeout_truth_v1';
const AUDIT_ACTION = 'migration:20261203230000:audit_closeout_truth';
const BACKUP_KEY = 'migration.20261203230000.audit_closeout_truth_backup';
const INFERRED_SOURCES = new Set(['default', 'inferred_v1', 'fallback_inference']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CLOSEOUT_TRUTH_TARGETS = Object.freeze({
  rodent_bait_quarterly: { requiresApplicationLog: true, requiresCustomerNotice: true },
  rodent_bait_setup: { requiresApplicationLog: true, requiresCustomerNotice: true },
  tick_control: { requiresApplicationLog: true, requiresCustomerNotice: true },
  rodent_general_one_time: { requiresApplicationLog: false, requiresCustomerNotice: false },
  rodent_guarantee: { requiresApplicationLog: false, requiresCustomerNotice: false },
  dethatching: { requiresApplicationLog: false, requiresCustomerNotice: false },
  plugging: { requiresApplicationLog: false, requiresCustomerNotice: false },
  top_dressing: { requiresApplicationLog: false, requiresCustomerNotice: false },
});

const isInferredSource = (row) => {
  const source = String(row?.closeout_requirements_source || '').trim();
  return !source || INFERRED_SOURCES.has(source);
};

async function auditIfAvailable(trx, resourceId, serviceKey, before, after) {
  if (!(await trx.schema.hasTable('audit_log'))) return;
  const normalizedId = resourceId && UUID_RE.test(String(resourceId)) ? String(resourceId) : null;
  await recordAuditEvent({
    actor_type: 'system',
    action: AUDIT_ACTION,
    resource_type: 'services',
    resource_id: normalizedId,
    metadata: { migration: MIGRATION, service_key: serviceKey, before, after },
    critical: true,
    trx,
  });
}

async function syncCloseoutTruth(trx, backup) {
  if (!(await trx.schema.hasTable('services'))) return;
  const cols = await trx('services').columnInfo();
  if (!cols.requires_application_log) return;

  const keys = Object.keys(CLOSEOUT_TRUTH_TARGETS);
  const rows = await trx('services').whereIn('service_key', keys).forUpdate().select('*');

  for (const row of rows) {
    const target = CLOSEOUT_TRUTH_TARGETS[row.service_key];
    if (!target) continue;
    const before = {
      requires_service_report: row.requires_service_report,
      requires_application_log: row.requires_application_log,
      required_photo_count: row.required_photo_count,
      requires_customer_signature: row.requires_customer_signature,
      requires_customer_notice: row.requires_customer_notice,
      closeout_requirements_source: row.closeout_requirements_source,
    };

    const patch = {};
    if (isInferredSource(row) && cols.closeout_requirements_source) {
      const effective = normalizeRequirements(row);
      if (cols.requires_service_report) patch.requires_service_report = effective.requiresServiceReport;
      patch.requires_application_log = target.requiresApplicationLog;
      if (cols.required_photo_count) patch.required_photo_count = effective.requiredPhotoCount;
      if (cols.requires_customer_signature) patch.requires_customer_signature = effective.requiresCustomerSignature;
      if (cols.requires_customer_notice) patch.requires_customer_notice = target.requiresCustomerNotice;
      patch.closeout_requirements_source = SOURCE_MARKER;
    } else {
      if (row.requires_application_log !== target.requiresApplicationLog) {
        patch.requires_application_log = target.requiresApplicationLog;
      }
      if (cols.requires_customer_notice && row.requires_customer_notice !== target.requiresCustomerNotice) {
        patch.requires_customer_notice = target.requiresCustomerNotice;
      }
    }

    if (!Object.keys(patch).length) continue;
    await trx('services').where({ id: row.id }).update({ ...patch, updated_at: trx.fn.now() });
    backup.closeout[row.service_key] = { before, after: patch };
    await auditIfAvailable(trx, row.id, row.service_key, before, patch);
  }
}

async function disableWildlifePublicQuote(trx, backup) {
  if (!(await trx.schema.hasTable('services'))) return;
  const cols = await trx('services').columnInfo();
  const row = await trx('services').where({ service_key: 'wildlife_trapping' }).forUpdate().first();
  if (!row) return;

  const before = {};
  const patch = {};
  if (cols.public_quote_selectable && row.public_quote_selectable !== false) {
    before.public_quote_selectable = row.public_quote_selectable;
    patch.public_quote_selectable = false;
  }
  if (cols.booking_enabled && row.booking_enabled !== false) {
    before.booking_enabled = row.booking_enabled;
    patch.booking_enabled = false;
  }
  if (!Object.keys(patch).length) return;

  await trx('services').where({ id: row.id }).update({ ...patch, updated_at: trx.fn.now() });
  backup.wildlife_trapping = { before, after: patch };
  await auditIfAvailable(trx, row.id, 'wildlife_trapping', before, patch);
}

async function saveBackup(trx, backup) {
  if (!(await trx.schema.hasTable('system_settings'))) return;
  const existing = await trx('system_settings').where({ key: BACKUP_KEY }).first();
  if (existing) return;
  await trx('system_settings').insert({
    key: BACKUP_KEY,
    value: JSON.stringify(backup),
    updated_at: trx.fn.now(),
  });
}

exports.up = async function up(knex) {
  await knex.transaction(async (trx) => {
    const backup = { migration: MIGRATION, closeout: {}, wildlife_trapping: null };
    await syncCloseoutTruth(trx, backup);
    await disableWildlifePublicQuote(trx, backup);
    if (Object.keys(backup.closeout).length || backup.wildlife_trapping) {
      await saveBackup(trx, backup);
    }
  });
};

async function restoreServiceDiff(trx, cols, serviceKey, diff) {
  if (!diff) return;
  const current = await trx('services').where({ service_key: serviceKey }).forUpdate().first();
  if (!current) return;
  const restore = {};
  for (const [col, expected] of Object.entries(diff.after || {})) {
    if (cols[col] && current[col] === expected) restore[col] = diff.before[col];
  }
  if (Object.keys(restore).length) {
    await trx('services').where({ id: current.id }).update({ ...restore, updated_at: trx.fn.now() });
  }
}

exports.down = async function down(knex) {
  await knex.transaction(async (trx) => {
    if (!(await trx.schema.hasTable('system_settings')) || !(await trx.schema.hasTable('services'))) return;
    const row = await trx('system_settings').where({ key: BACKUP_KEY }).first();
    if (!row?.value) return;
    let backup;
    try { backup = JSON.parse(row.value); } catch { return; }
    const cols = await trx('services').columnInfo();
    for (const [serviceKey, diff] of Object.entries(backup.closeout || {})) {
      await restoreServiceDiff(trx, cols, serviceKey, diff);
    }
    await restoreServiceDiff(trx, cols, 'wildlife_trapping', backup.wildlife_trapping);
    await trx('system_settings').where({ key: BACKUP_KEY }).del();
  });
};

exports._internals = { MIGRATION, SOURCE_MARKER, AUDIT_ACTION, BACKUP_KEY, CLOSEOUT_TRUTH_TARGETS };
