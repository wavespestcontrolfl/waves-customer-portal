/**
 * Specialty household pests FDACS compliance & Crossfire inventory fill (owner 2026-12-02 `all rec`):
 * 1. Enable services.requires_application_log = true for bed_bug_treatment and bee_wasp_removal
 *    and materialize effective inferred defaults with an explicit closeout_requirements_source so
 *    normalizeRequirements preserves all existing requirements while enforcing requiresApplicationLog=true.
 * 2. Backfill products_catalog.unit_size_oz = 13.00 for MGK Crossfire Bed Bug Concentrate
 *    (EPA Reg. No. 1021-2776) when NULL so per-oz costing matches the 13 oz concentrate bottle.
 * 3. Atomically replace only the matching Distance IGR note in pricing_config.onetime_bed_bug via
 *    jsonb_set inside a FOR UPDATE lock, preserving concurrent edits and unrelated notes.
 */
const { normalizeRequirements } = require('../../services/service-closeout-requirements');

const MIGRATION = '20261203020000_specialty_fdacs_logs_and_crossfire_oz';
const SOURCE_MARKER = 'specialty_fdacs_log_v1';
const INFERRED_SOURCES = new Set(['default', 'inferred_v1', 'fallback_inference']);
const SEEDED_DISTANCE_IGR_NOTE = 'Do not assume Distance IGR is valid for indoor bed bug use unless internal label verification confirms it.';
const CLEAN_IGR_NOTE = 'Use only an EPA-labeled indoor bed bug IGR (e.g., Gentrol/NyGuard); verify label before application.';

const isInferredSource = (row) => {
  const source = String(row?.closeout_requirements_source || '').trim();
  return !source || INFERRED_SOURCES.has(source);
};

async function syncSpecialtyApplicationLogs(trx) {
  if (!(await trx.schema.hasTable('services'))) return;
  const svcCols = await trx('services').columnInfo();
  if (!svcCols.requires_application_log) return;

  const rows = await trx('services')
    .whereIn('service_key', ['bed_bug_treatment', 'bee_wasp_removal'])
    .forUpdate()
    .select('*');

  for (const row of rows) {
    if (isInferredSource(row) && svcCols.closeout_requirements_source) {
      const effective = normalizeRequirements(row);
      await trx('services')
        .where({ id: row.id })
        .update({
          requires_service_report: effective.requiresServiceReport,
          requires_application_log: true,
          required_photo_count: effective.requiredPhotoCount,
          requires_customer_signature: effective.requiresCustomerSignature,
          requires_customer_notice: effective.requiresCustomerNotice,
          closeout_requirements_source: SOURCE_MARKER,
          updated_at: trx.fn.now(),
        });
    } else if (row.requires_application_log !== true) {
      await trx('services')
        .where({ id: row.id })
        .update({
          requires_application_log: true,
          updated_at: trx.fn.now(),
        });
    }
  }
}

async function backfillCrossfireUnitSize(trx) {
  if (!(await trx.schema.hasTable('products_catalog'))) return;
  const prodCols = await trx('products_catalog').columnInfo();
  if (!prodCols.unit_size_oz || !prodCols.epa_reg_number) return;

  await trx('products_catalog')
    .where({ epa_reg_number: '1021-2776' })
    .whereNull('unit_size_oz')
    .update({
      unit_size_oz: 13.00,
      updated_at: trx.fn.now(),
    });
}

async function cleanBedBugIgrNote(trx) {
  if (!(await trx.schema.hasTable('pricing_config'))) return;
  const row = await trx('pricing_config')
    .where({ config_key: 'onetime_bed_bug' })
    .forUpdate()
    .first();
  const data = row?.data ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) : null;
  const notes = data?.chemical?.productBasis?.igr?.notes;
  if (!Array.isArray(notes) || !notes.some((entry) => typeof entry === 'string' && entry.trim() === SEEDED_DISTANCE_IGR_NOTE)) {
    return;
  }
  const nextNotes = notes.map((entry) => (
    typeof entry === 'string' && entry.trim() === SEEDED_DISTANCE_IGR_NOTE ? CLEAN_IGR_NOTE : entry
  ));
  await trx('pricing_config')
    .where({ config_key: 'onetime_bed_bug' })
    .update({
      data: trx.raw("jsonb_set(data::jsonb, '{chemical,productBasis,igr,notes}', ?::jsonb, false)", [
        JSON.stringify(nextNotes),
      ]),
      updated_at: trx.fn.now(),
    });
}

exports.up = async function up(knex) {
  await knex.transaction(async (trx) => {
    await syncSpecialtyApplicationLogs(trx);
    await backfillCrossfireUnitSize(trx);
    await cleanBedBugIgrNote(trx);
  });
};

exports.down = async function down() {
  // Data-integrity & compliance sync; prior ambiguous/null states are documented in migration header.
};

exports._internals = { MIGRATION, SOURCE_MARKER, SEEDED_DISTANCE_IGR_NOTE, CLEAN_IGR_NOTE };
