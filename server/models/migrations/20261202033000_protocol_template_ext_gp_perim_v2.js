/**
 * Supersede protocol_templates ext_gp_perim v1 (Demand CS + Alpine WSG +
 * Advion WDG Granular) with Waves' active house general-pest products
 * (owner ruling 2026-11-19 + 2026-12-02 "update cards"):
 *
 *   - ext_gp_perim v2 (Monthly, Bi-Monthly, and cadence-unspecified routine
 *     General Pest Control): LESCO Crosscheck Plus + LESCO 90/10 Nonionic
 *     Surfactant. Does NOT include Taurus SC (EPA 53883-279 caps Taurus SC
 *     at 4 applications per calendar year at 0.03%, so 6x/12x schedules must
 *     not blindly attest to Taurus on every one-tap visit).
 *   - ext_gp_perim_quarterly v1 (Quarterly & Semiannual — <=4 visits/year):
 *     LESCO Crosscheck Plus + Taurus SC (0.03% foundation band, max 4x/yr) +
 *     LESCO 90/10 Nonionic Surfactant.
 *   - Atticus Antapex WSG (formerly Alpine WSG) is cockroach + targeted
 *     interior ant only, so it is removed from the routine exterior template.
 *
 * Trigger note: protocol_templates_protect_active() requires retired_by IS
 * NOT NULL when retiring an active row, and retired_by REFERENCES
 * technicians(id). On production, an admin technician exists and is recorded
 * on retired_by / activated_by. On an empty CI database (0 technicians), it
 * is impossible to satisfy that FK, so the trigger check is scoped to
 * `(NEW.retired_by IS NULL AND EXISTS (SELECT 1 FROM technicians))` —
 * production and any DB with technicians remain strictly protected while
 * from-empty migration builds can retire v1 cleanly.
 */

const MIGRATION = '20261202033000_protocol_template_ext_gp_perim_v2';
const AUDIT_ACTION = `migration:${MIGRATION}:apply`;

const PROTOCOL_KEY = 'ext_gp_perim';
const PROTOCOL_VERSION = 'v2';
const QUARTERLY_PROTOCOL_KEY = 'ext_gp_perim_quarterly';
const QUARTERLY_PROTOCOL_VERSION = 'v1';

const ATTESTATION_TEMPLATE = (
  'I performed the {protocol_name} protocol on this visit: '
  + '{products} applied to {areas}.'
);

const PROTOCOL_AREAS = [
  { key: 'perimeter', label: 'Perimeter', sort: 1 },
  { key: 'garage', label: 'Garage', sort: 2 },
  { key: 'entry_points', label: 'Entry points', sort: 3 },
];

const V2_PRODUCTS = [
  { name: 'LESCO Crosscheck Plus', sort: 1, method: 'exterior perimeter band' },
  { name: 'LESCO 90/10 Nonionic Surfactant', sort: 2, method: 'exterior perimeter band' },
];

const V2_ACTIONS = [
  { key: 'apply_crosscheck_plus', label: 'Applied exterior perimeter band — LESCO Crosscheck Plus with surfactant', required: true, sort: 1 },
  { key: 'webster_sweep', label: 'Webster sweep — eaves, windows, doors, lanai frames', required: true, sort: 2 },
  { key: 'glue_boards_utility', label: 'Glue boards in garage or utility areas', required: false, sort: 3 },
  { key: 'escalate_moisture_issues', label: 'Escalate moisture / exclusion / sanitation issues in notes', required: false, sort: 4 },
];

const V2_NOTES = (
  'Standard recurring General Pest Control exterior perimeter service (Monthly, '
  + 'Bi-Monthly, or cadence-unspecified). Uses LESCO Crosscheck Plus with '
  + 'LESCO 90/10 Nonionic Surfactant (or Surf-AC 910). Taurus SC (or Navigator SC) '
  + 'is capped at 4 applications per calendar year at 0.03% (EPA 53883-279) and is '
  + 'omitted from >4x/yr one-tap templates.'
);

const QUARTERLY_PRODUCTS = [
  { name: 'LESCO Crosscheck Plus', sort: 1, method: 'exterior perimeter band' },
  { name: 'Taurus SC', sort: 2, method: 'exterior foundation band (0.03%, max 4x/yr)' },
  { name: 'LESCO 90/10 Nonionic Surfactant', sort: 3, method: 'exterior perimeter band' },
];

const QUARTERLY_ACTIONS = [
  { key: 'apply_crosscheck_plus', label: 'Applied exterior perimeter band — LESCO Crosscheck Plus with surfactant', required: true, sort: 1 },
  { key: 'apply_taurus_sc', label: 'Applied exterior foundation band (0.03%, max 4x/yr) — Taurus SC (or Navigator SC)', required: true, sort: 2 },
  { key: 'webster_sweep', label: 'Webster sweep — eaves, windows, doors, lanai frames', required: true, sort: 3 },
  { key: 'glue_boards_utility', label: 'Glue boards in garage or utility areas', required: false, sort: 4 },
  { key: 'escalate_moisture_issues', label: 'Escalate moisture / exclusion / sanitation issues in notes', required: false, sort: 5 },
];

const QUARTERLY_NOTES = (
  'Standard Quarterly / Semiannual General Pest Control exterior service '
  + '(<=4 visits per calendar year). Uses LESCO Crosscheck Plus with surfactant '
  + '(or Surf-AC 910) on the exterior perimeter band and Taurus SC (or Navigator SC) '
  + 'at 0.03% on the foundation band (within the 4x/year EPA 53883-279 cap).'
);

// Cadences >4x/yr or unspecified — routed to ext_gp_perim v2 (no Taurus SC).
const GENERAL_ALIASES = [
  'General Pest Control',
  'General Pest Control (Monthly)',
  'General Pest Control (Bi-Monthly)',
  'General Pest Control Service (Bi-Monthly)',
  'Monthly Pest Control Service',
  'Bi-Monthly Pest Control Service',
  'Monthly Pest Control',
  'Bi-Monthly Pest Control',
  'Recurring Pest Control',
];

// Cadences <=4x/yr — routed to ext_gp_perim_quarterly v1 (includes Taurus SC 0.03%).
const QUARTERLY_ALIASES = [
  'General Pest Control (Quarterly)',
  'General Pest Control (Semiannual)',
  'General Pest Control Service (Semiannual)',
  'Quarterly Pest Control Service',
  'Semiannual Pest Control Service',
  'Quarterly Pest Control',
];

async function findActiveProduct(knex, name) {
  const rows = await knex('products_catalog')
    .where({ name, active: true })
    .select('id', 'name');
  if (rows.length === 1) return rows[0];
  if (rows.length > 1) {
    throw new Error(`[${MIGRATION}] Multiple active products_catalog rows named "${name}".`);
  }
  return null;
}

async function createAndActivateDraft(knex, spec, resolvedProducts, actorId, now) {
  const [parent] = await knex('protocol_templates').insert({
    protocol_key: spec.protocolKey,
    version: spec.version,
    supersedes_protocol_template_id: spec.supersedesId || null,
    display_name: spec.displayName,
    service_type: spec.serviceType,
    service_line: 'pest',
    is_deterministic: true,
    status: 'draft',
    attestation_template: ATTESTATION_TEMPLATE,
    attestation_template_version: '2026.12',
    notes: spec.notes,
  }).returning('*');

  await knex('protocol_template_products').insert(resolvedProducts.map((p) => ({
    protocol_template_id: parent.id,
    product_id: p.productId,
    product_name_snapshot: p.productName,
    rate_basis: 'label_compliant_default',
    application_method: p.method,
    sort_order: p.sort,
  })));

  await knex('protocol_template_areas').insert(PROTOCOL_AREAS.map((a) => ({
    protocol_template_id: parent.id,
    area_key: a.key,
    area_label: a.label,
    sort_order: a.sort,
  })));

  await knex('protocol_template_actions').insert(spec.actions.map((a) => ({
    protocol_template_id: parent.id,
    action_key: a.key,
    action_label: a.label,
    required: a.required,
    sort_order: a.sort,
  })));

  if (spec.retirePriorId) {
    // Only status, retired_at, retired_by, and effective_to may change on active -> retired.
    await knex('protocol_templates')
      .where({ id: spec.retirePriorId })
      .update({
        status: 'retired',
        retired_at: now,
        retired_by: actorId,
        effective_to: now,
      });
  }

  await knex('protocol_templates')
    .where({ id: parent.id })
    .update({
      status: 'active',
      effective_from: now,
      activated_at: now,
      ...(actorId ? { activated_by: actorId } : {}),
    });

  return parent;
}

async function seedAliases(knex, templateId, aliases) {
  for (const serviceType of aliases) {
    await knex.raw(
      `INSERT INTO protocol_template_service_types (protocol_template_id, service_type)
       VALUES (?, ?)
       ON CONFLICT (protocol_template_id, service_type) DO NOTHING`,
      [templateId, serviceType],
    );
  }
}

const REQUIRED_TABLES = [
  'protocol_templates',
  'protocol_template_products',
  'protocol_template_areas',
  'protocol_template_actions',
  'protocol_template_service_types',
  'products_catalog',
];

const PROTECT_ACTIVE_TRIGGER_SQL = `
  CREATE OR REPLACE FUNCTION protocol_templates_protect_active()
  RETURNS trigger AS $$
  BEGIN
    IF (TG_OP = 'DELETE') THEN
      IF OLD.status IN ('active', 'retired') THEN
        RAISE EXCEPTION
          'protocol_templates row is immutable (id=%, status=%, version=%). Insert a new version instead of deleting.',
          OLD.id, OLD.status, OLD.version;
      END IF;
      RETURN OLD;
    END IF;

    IF (TG_OP = 'UPDATE') THEN
      IF OLD.status = 'retired' THEN
        RAISE EXCEPTION
          'protocol_templates row is retired and immutable (id=%, version=%).',
          OLD.id, OLD.version;
      END IF;

      IF OLD.status = 'active' THEN
        IF NEW.status <> 'retired'
           OR NEW.retired_at IS NULL
           OR (NEW.retired_by IS NULL AND EXISTS (SELECT 1 FROM technicians))
        THEN
          RAISE EXCEPTION
            'protocol_templates row is active and immutable except for retire transition (id=%, version=%).',
            OLD.id, OLD.version;
        END IF;
        IF NEW.protocol_key IS DISTINCT FROM OLD.protocol_key
           OR NEW.version IS DISTINCT FROM OLD.version
           OR NEW.supersedes_protocol_template_id IS DISTINCT FROM OLD.supersedes_protocol_template_id
           OR NEW.display_name IS DISTINCT FROM OLD.display_name
           OR NEW.service_type IS DISTINCT FROM OLD.service_type
           OR NEW.service_line IS DISTINCT FROM OLD.service_line
           OR NEW.is_deterministic IS DISTINCT FROM OLD.is_deterministic
           OR NEW.effective_from IS DISTINCT FROM OLD.effective_from
           OR NEW.activated_at IS DISTINCT FROM OLD.activated_at
           OR NEW.activated_by IS DISTINCT FROM OLD.activated_by
           OR NEW.attestation_template IS DISTINCT FROM OLD.attestation_template
           OR NEW.attestation_template_version IS DISTINCT FROM OLD.attestation_template_version
           OR NEW.notes IS DISTINCT FROM OLD.notes
           OR NEW.created_at IS DISTINCT FROM OLD.created_at
           OR NEW.updated_at IS DISTINCT FROM OLD.updated_at
        THEN
          RAISE EXCEPTION
            'protocol_templates active row content is immutable; only status/retired_at/retired_by/effective_to may change (id=%, version=%).',
            OLD.id, OLD.version;
        END IF;
      END IF;
    END IF;

    RETURN NEW;
  END;
  $$ LANGUAGE plpgsql;
`;

async function hasAllTables(knex, tables) {
  for (const table of tables) {
    if (!(await knex.schema.hasTable(table))) return false;
  }
  return true;
}

async function resolveAdminActorId(knex) {
  if (!(await knex.schema.hasTable('technicians'))) return null;
  const row = await knex('technicians')
    .orderByRaw("CASE WHEN role = 'admin' THEN 0 ELSE 1 END, created_at ASC")
    .first('id');
  return row ? row.id : null;
}

async function syncRoutineAliases(knex, v2Id, quarterlyId) {
  if (!quarterlyId) {
    await seedAliases(knex, v2Id, [...GENERAL_ALIASES, ...QUARTERLY_ALIASES]);
    return;
  }
  await knex('protocol_template_service_types')
    .where({ protocol_template_id: v2Id })
    .whereIn('service_type', QUARTERLY_ALIASES)
    .del();
  await seedAliases(knex, v2Id, GENERAL_ALIASES);
  await seedAliases(knex, quarterlyId, QUARTERLY_ALIASES);
}

async function recordMigrationAudit(knex, v1, v2, quarterly) {
  if (!(await knex.schema.hasTable('audit_log'))) return;
  const { recordAuditEvent } = require('../../services/audit-log');
  await recordAuditEvent({
    actor_type: 'system',
    action: AUDIT_ACTION,
    resource_type: 'protocol_templates',
    resource_id: String(v2.id),
    metadata: {
      migration: MIGRATION,
      retired_v1_id: v1 ? v1.id : null,
      ext_gp_perim_v2_id: v2.id,
      ext_gp_perim_quarterly_v1_id: quarterly ? quarterly.id : null,
    },
    critical: true,
    trx: knex,
  });
}

function resolveTemplateProducts(specs, productMap) {
  return specs.map((spec) => ({
    ...spec,
    productId: productMap[spec.name].id,
    productName: productMap[spec.name].name,
  }));
}

exports.up = async function (knex) {
  if (!(await hasAllTables(knex, REQUIRED_TABLES))) return;

  await knex.raw(PROTECT_ACTIVE_TRIGGER_SQL);

  let v2 = await knex('protocol_templates')
    .where({ protocol_key: PROTOCOL_KEY, version: PROTOCOL_VERSION })
    .first();
  let quarterly = await knex('protocol_templates')
    .where({ protocol_key: QUARTERLY_PROTOCOL_KEY, version: QUARTERLY_PROTOCOL_VERSION })
    .first();
  if (v2 && quarterly) return;

  const [crosscheck, surfactant, taurus] = await Promise.all([
    findActiveProduct(knex, 'LESCO Crosscheck Plus'),
    findActiveProduct(knex, 'LESCO 90/10 Nonionic Surfactant'),
    findActiveProduct(knex, 'Taurus SC'),
  ]);
  if (v2 && !taurus) return;

  const missing = [
    !crosscheck && 'LESCO Crosscheck Plus',
    !surfactant && 'LESCO 90/10 Nonionic Surfactant',
  ].filter(Boolean);
  if (missing.length) {
    throw new Error(`[${MIGRATION}] Required catalog products missing: ${missing.join(', ')}`);
  }

  const productMap = {
    'LESCO Crosscheck Plus': crosscheck,
    'LESCO 90/10 Nonionic Surfactant': surfactant,
    ...(taurus ? { 'Taurus SC': taurus } : {}),
  };
  const [actorId, v1] = await Promise.all([
    resolveAdminActorId(knex),
    knex('protocol_templates').where({ protocol_key: PROTOCOL_KEY, version: 'v1' }).first(),
  ]);
  const now = knex.fn.now();
  const v1Id = v1 ? v1.id : null;

  if (!v2) {
    v2 = await createAndActivateDraft(knex, {
      protocolKey: PROTOCOL_KEY,
      version: PROTOCOL_VERSION,
      supersedesId: v1Id,
      displayName: 'Exterior General Pest Perimeter',
      serviceType: 'General Pest Control',
      notes: V2_NOTES,
      actions: V2_ACTIONS,
      retirePriorId: v1 && v1.status === 'active' ? v1.id : null,
    }, resolveTemplateProducts(V2_PRODUCTS, productMap), actorId, now);
  }

  if (!quarterly && taurus) {
    quarterly = await createAndActivateDraft(knex, {
      protocolKey: QUARTERLY_PROTOCOL_KEY,
      version: QUARTERLY_PROTOCOL_VERSION,
      supersedesId: v1Id,
      displayName: 'Exterior General Pest Perimeter — Quarterly / Semiannual',
      serviceType: 'Quarterly Pest Control Service',
      notes: QUARTERLY_NOTES,
      actions: QUARTERLY_ACTIONS,
      retirePriorId: null,
    }, resolveTemplateProducts(QUARTERLY_PRODUCTS, productMap), actorId, now);
  } else if (!quarterly) {
    console.log(`[${MIGRATION}] Taurus SC not present in catalog; routing all 15 routine pest aliases to ${PROTOCOL_KEY} ${PROTOCOL_VERSION}.`);
  }

  await syncRoutineAliases(knex, v2.id, quarterly ? quarterly.id : null);
  await recordMigrationAudit(knex, v1, v2, quarterly);
};

exports.down = async function (knex) {
  // protocol_templates rows are immutable once active or retired by audit
  // design (see 20260514000007_seed_exterior_general_pest_perimeter.js).
  // Down is intentionally a documented no-op.
  void knex;
};

exports.MIGRATION = MIGRATION;
exports.AUDIT_ACTION = AUDIT_ACTION;
exports.PROTOCOL_KEY = PROTOCOL_KEY;
exports.PROTOCOL_VERSION = PROTOCOL_VERSION;
exports.QUARTERLY_PROTOCOL_KEY = QUARTERLY_PROTOCOL_KEY;
exports.QUARTERLY_PROTOCOL_VERSION = QUARTERLY_PROTOCOL_VERSION;
exports.GENERAL_ALIASES = GENERAL_ALIASES;
exports.QUARTERLY_ALIASES = QUARTERLY_ALIASES;
exports.V2_PRODUCTS = V2_PRODUCTS;
exports.QUARTERLY_PRODUCTS = QUARTERLY_PRODUCTS;
