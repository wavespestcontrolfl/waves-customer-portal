/**
 * Catalog unit/rate fixes, Surf-AC 910 service-report approval, rodent bait
 * block unit_weight_oz, and FDACS visit-time snapshot columns.
 *
 * Schema additions (dropped cleanly on down()):
 *   - products_catalog.unit_weight_oz (numeric(10,4), nullable, CHECK > 0)
 *   - property_application_history.{product_name_snapshot, site_address_snapshot}
 *
 * Data fixes are guarded on exact single-row match + prior values, audited to
 * audit_log (action <= 96 chars), and left intact on down() per waves-db.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261219093000_catalog_units_surfac910_fdacs';
const WEIGHT_CHECK = 'chk_products_catalog_unit_weight_oz_pos';

const SURF_AC_COPY = Object.freeze({
  manufacturer: 'Drexel Chemical',
  public_summary: 'Surf-AC 910 Nonionic Surfactant (90% Nonionic Surfactant) is a professional spray adjuvant mixed with treatment solutions to improve coverage on waxy leaves and stems.',
  service_report_summary: 'A nonionic spray adjuvant mixed with treatment products to improve spray coverage and adhesion on waxy leaves and stems. It is an additive, not a pesticide.',
  customer_precaution_summary: 'Used only as part of a spray mix — the precautions of the products it is mixed with apply.',
  reentry_summary: 'Stay off treated areas until the application has dried.',
  reentry_text: 'Follow the technician service report; keep people and pets off treated areas until liquid applications dry.',
  pet_kid_guidance_text: 'Keep people and pets off treated lawn and landscape surfaces until dry, and follow any watering instructions on your service report.',
});

const norm = (v) => String(v || '').trim().toLowerCase();
const nullInvUnit = (unit, normalizeFlOz = false) => (r) => ({
  ...(r.inventory_unit == null ? { inventory_unit: unit } : {}),
  ...(normalizeFlOz && norm(r.rate_unit) === 'fl oz' ? { rate_unit: 'fl_oz' } : {}),
});

const CATALOG_FIXES = [
  ...['Quali-Pro Strobe Pro SC', 'Suprado Insecticide'].map((name) => ({ tag: 'inv_unit', name, patch: nullInvUnit('fl_oz', true) })),
  ...['Quali-Pro Dithiopyr 2EW', 'Alligare Diquat Herbicide', 'Ranger Pro Herbicide'].map((name) => ({ tag: 'inv_unit', name, patch: nullInvUnit('fl_oz') })),
  { tag: 'inv_unit', name: 'In2Care In2Mix Refill Sachets', patch: nullInvUnit('each') },
  { tag: 'surfac910', name: 'Surf-AC 910 Nonionic Surfactant', patch: (r) => ({
    ...(r.inventory_unit == null ? { inventory_unit: 'fl_oz' } : {}),
    ...(r.default_rate == null ? { default_rate: '0.32' } : {}),
    ...(r.default_unit == null ? { default_unit: 'fl_oz/gal' } : {}),
    ...(r.service_lines == null ? { service_lines: JSON.stringify(['lawn']) } : {}),
    ...(r.approved_for_service_report === false ? { approved_for_service_report: true } : {}),
    ...(r.customer_visibility == null || r.customer_visibility === 'internal_only' ? { customer_visibility: 'portal_only' } : {}),
    ...Object.fromEntries(Object.entries(SURF_AC_COPY).filter(([k]) => r[k] == null)),
  }) },
  { tag: 'nis_rate', name: 'LESCO 90/10 Nonionic Surfactant', patch: (r) => (norm(r.default_rate) === '0.2' && norm(r.default_unit) === 'fl_oz/gal' ? { default_rate: '0.32' } : {}) },
  { tag: 'sedge_plus', name: 'Sedgehammer Plus Halosulfuron-Methyl 5% Post Emergent Soluble Herbicide', patch: (r) => ({
    ...(Number(r.default_rate_per_1000) === 0.5 && norm(r.rate_unit) === 'oz' ? { default_rate_per_1000: 13.5, rate_unit: 'g', default_rate: '13.5', default_unit: 'g' } : {}),
    ...(r.allows_surfactant == null ? { allows_surfactant: false } : {}),
    ...(r.compatibility_notes == null ? { compatibility_notes: 'Surfactant is already included in the packet. Do not add extra nonionic surfactant.' } : {}),
  }) },
  { tag: 'certainty', name: 'Certainty Turf Herbicide', patch: (r) => (r.default_rate_per_1000 == null
    ? {
      default_rate_per_1000: 0.8,
      rate_unit: 'g',
      ...(r.default_unit == null || norm(r.default_unit) === 'oz/acre' ? { default_rate: '0.8', default_unit: 'g' } : {}),
    } : {}) },
  { tag: 'blindside', name: 'Blindside Herbicide', patch: (r) => ({
    ...(r.excluded_turf_species == null ? { excluded_turf_species: JSON.stringify(['bahia']) } : {}),
    ...(r.compatibility_notes == null ? { compatibility_notes: 'Not labeled for bahiagrass. Avoid applications over ornamental shrub and tree root zones.' } : {}),
  }) },
  ...['Contrac Blox', 'Tomcat Bait Chunx with Bromethalin'].map((name) => ({ tag: 'bait_wt', name, patch: (r) => (r.unit_weight_oz == null ? { unit_weight_oz: 1.0 } : {}) })),
  { tag: 'liq_unit', name: 'Gentrol Complete EC3', patch: (r) => (norm(r.default_unit) === 'oz/gal' ? { default_unit: 'fl_oz/gal' } : {}) },
  ...['Acelepryn Insecticide', 'LESCO Spar-TECH 13-0-0', 'LESCO Spar-TECH Micro Mix',
    'Biokleen Bac-Out Carpet Stain + Odor Remover', 'Peppermint Essential Oil (Mentha piperita)',
    'Verdana Organic Cold-Pressed Neem Oil'].map((name) => ({ tag: 'liq_unit', name, patch: (r) => (norm(r.default_unit) === 'oz' ? { default_unit: 'fl_oz' } : {}) })),
  { tag: 'cost_unit', name: 'Scion Insecticide', patch: (r) => (norm(r.cost_unit) === 'oz' ? { cost_unit: 'fl_oz' } : {}) },
  { tag: 'stk_unit', name: 'Termite protection notice sticker 5.5x4', patch: (r) => (norm(r.default_unit) === 'oz' ? { default_unit: 'each' } : {}) },
];

async function addSchemaColumns(knex) {
  if (await knex.schema.hasTable('products_catalog')) {
    if (!(await knex.schema.hasColumn('products_catalog', 'unit_weight_oz'))) {
      await knex.schema.alterTable('products_catalog', (t) => { t.decimal('unit_weight_oz', 10, 4).nullable(); });
    }
    await knex.raw(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = '${WEIGHT_CHECK}') THEN
        ALTER TABLE products_catalog ADD CONSTRAINT ${WEIGHT_CHECK} CHECK (unit_weight_oz IS NULL OR unit_weight_oz > 0);
      END IF;
    END $$;`);
  }
  if (await knex.schema.hasTable('property_application_history')) {
    const hasName = await knex.schema.hasColumn('property_application_history', 'product_name_snapshot');
    const hasAddr = await knex.schema.hasColumn('property_application_history', 'site_address_snapshot');
    if (!hasName || !hasAddr) {
      await knex.schema.alterTable('property_application_history', (t) => {
        if (!hasName) t.text('product_name_snapshot').nullable();
        if (!hasAddr) t.text('site_address_snapshot').nullable();
      });
    }
  }
}

exports.up = async function up(knex) {
  await addSchemaColumns(knex);
  if (!(await knex.schema.hasTable('products_catalog')) || !(await knex.schema.hasTable('audit_log'))) return;
  const colInfo = await knex('products_catalog').columnInfo();
  const hasCol = (col) => Object.prototype.hasOwnProperty.call(colInfo, col);

  for (const fix of CATALOG_FIXES) {
    const rows = await knex('products_catalog').whereRaw('LOWER(name) = LOWER(?)', [fix.name]).select('*');
    if (rows.length !== 1) continue;
    const row = rows[0];
    const patch = Object.fromEntries(Object.entries(fix.patch(row)).filter(([k]) => hasCol(k)));
    const changedKeys = Object.keys(patch);
    if (!changedKeys.length) continue;

    const before = Object.fromEntries(changedKeys.map((k) => [k, row[k]]));
    const written = await knex('products_catalog')
      .where({ id: row.id })
      .update(hasCol('updated_at') ? { ...patch, updated_at: knex.fn.now() } : patch);
    if (!written) continue;

    await recordAuditEvent({
      actor_type: 'system',
      action: `migration:${MIGRATION}:${fix.tag}`,
      resource_type: 'products_catalog',
      resource_id: String(row.id),
      metadata: { migration: MIGRATION, product: row.name, before, after: patch },
      critical: true,
      trx: knex,
    });
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasTable('property_application_history')) {
    const drop = [
      (await knex.schema.hasColumn('property_application_history', 'product_name_snapshot')) && 'product_name_snapshot',
      (await knex.schema.hasColumn('property_application_history', 'site_address_snapshot')) && 'site_address_snapshot',
    ].filter(Boolean);
    if (drop.length) {
      const populated = await knex('property_application_history')
        .where(function hasSnapshot() { drop.forEach((c) => this.orWhereNotNull(c)); })
        .first('id');
      if (populated) {
        throw new Error(`${MIGRATION}: cannot drop FDACS snapshot columns while recorded applications hold snapshot values`);
      }
      await knex.schema.alterTable('property_application_history', (t) => drop.forEach((c) => t.dropColumn(c)));
    }
  }
  if (await knex.schema.hasTable('products_catalog')) {
    await knex.raw(`ALTER TABLE products_catalog DROP CONSTRAINT IF EXISTS ${WEIGHT_CHECK}`);
    if (await knex.schema.hasColumn('products_catalog', 'unit_weight_oz')) {
      await knex.schema.alterTable('products_catalog', (t) => t.dropColumn('unit_weight_oz'));
    }
  }
};

exports.MIGRATION = MIGRATION;
exports.CATALOG_FIXES = CATALOG_FIXES;
exports.SURF_AC_COPY = SURF_AC_COPY;
