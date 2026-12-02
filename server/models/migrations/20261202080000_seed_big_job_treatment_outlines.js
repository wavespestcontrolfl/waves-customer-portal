'use strict';

// Seeds the six missing big-job Treatment Outlines into the existing document
// template library (tables created in 20260601000009_document_template_library):
//   1. Drywood Termite Spot / Foam Treatment Outline
//   2. Subterranean Termite Trench & Rod Treatment Outline
//   3. Termite Bait Station System Outline
//   4. New Construction Pre-Slab Termite Treatment Outline
//   5. Rodent Trapping & Exclusion Outline
//   6. Bed Bug Treatment Outline
//
// Previously only Bora-Care carried a treatment_outline row
// (treatment_outline.bora_care). Adding these six gives staff a view-only,
// no-signature treatment process outline for every big job alongside existing
// signable agreements and prep forms.
//
// Rules enforced here:
// - View-only outlines: category='treatment_outline', document_type='treatment_outline',
//   requires_signature=false, reminder_schedule_days=[].
// - Only customer.name and customer.address merge fields so outlines can ship cleanly
//   with quotes before a service date is scheduled.
// - Termite outlines match owner rulings 2026-09-27 and 2026-11-25: retreatment
//   coverage applies ONLY when a separate written warranty/bond/agreement is
//   purchased and kept active, and coverage is retreatment only (no repair of
//   termite or structural damage).
// - Rodent trapping matches owner ruling 2026-11-23: up to 8 attic snap traps,
//   checked on customer activity reports (not a fixed check schedule).
// - Idempotent up(): never overwrites an existing template_key or admin-edited text;
//   writes one audit_log event per newly seeded template.
// - down(): documented no-op per owner ruling 2026-08-09 / 2026-10-01 (admin-editable
//   template library rows are never deleted on rollback).

const MIGRATION_NAME = '20261202080000_seed_big_job_treatment_outlines';
const AUDIT_ACTION = 'migration.seed_big_job_treatment_outlines';
const SHARED_VARIABLES = ['customer.name', 'customer.address'];

const DEFAULT_TEMPLATES = [
  {
    template_key: 'treatment_outline.drywood_termite_foam',
    name: 'Drywood Termite Spot / Foam Treatment Outline',
    category: 'treatment_outline',
    document_type: 'treatment_outline',
    description: 'View-only process outline for localized drywood termite spot and foam treatment.',
    tags: ['treatment_outline', 'termite', 'drywood', 'foam'],
    requires_signature: false,
    default_delivery_channel: 'email',
    reminder_schedule_days: [],
    expire_after_days: 14,
    title: 'Drywood Termite Spot / Foam Treatment — Treatment Outline',
    body: [
      'Drywood Termite Spot / Foam Treatment — Treatment Outline',
      '',
      'Prepared for: {{customer.name}}',
      'Property: {{customer.address}}',
      '',
      'What this treatment is: Localized spot and foam treatment targets accessible drywood termite galleries and exposed wood framing where activity is found. Waves Pest Control does not perform tent fumigation.',
      '',
      'How the treatment works:',
      '- Inspect the target work area for live drywood termite activity, kickout holes, pellets, and accessible wood voids.',
      '- Drill small access holes only where needed and inject expanding termiticide foam into accessible galleries and wall or framing voids.',
      '- Apply localized wood treatment to accessible bare framing where scoped on your estimate.',
      '- Photograph treated areas and document findings and product application in your service report.',
      '',
      'Scope limits and coverage: Foam reaches only the accessible galleries and exposed wood treated during service. Concealed activity inside walls, sealed framing, or unreachable voids cannot be treated without opening framing or structural fumigation. This one-time localized treatment carries no warranty or retreatment promise unless a separate written agreement states otherwise. It does not cover repair of termite or structural damage.',
      '',
      'Preparation and re-entry: Clear stored items for unobstructed access to the target work area, and keep people and pets away from treated surfaces until dry — your technician confirms re-entry timing on site.',
    ].join('\n'),
    variables: [...SHARED_VARIABLES],
  },
  {
    template_key: 'treatment_outline.termite_trenching',
    name: 'Subterranean Termite Trench & Rod Treatment Outline',
    category: 'treatment_outline',
    document_type: 'treatment_outline',
    description: 'View-only process outline for subterranean termite liquid trenching and slab rodding.',
    tags: ['treatment_outline', 'termite', 'subterranean', 'trenching'],
    requires_signature: false,
    default_delivery_channel: 'email',
    reminder_schedule_days: [],
    expire_after_days: 14,
    title: 'Subterranean Termite Trench & Rod Treatment — Treatment Outline',
    body: [
      'Subterranean Termite Trench & Rod Treatment — Treatment Outline',
      '',
      'Prepared for: {{customer.name}}',
      'Property: {{customer.address}}',
      '',
      'What this treatment is: A continuous liquid soil barrier applied around the foundation perimeter using a label-matched non-repellent termiticide (such as Termidor or equivalent) to control subterranean termites contacting the treated zone.',
      '',
      'How the treatment works:',
      '- Excavate a narrow trench along the accessible exterior soil perimeter against the foundation, apply termiticide per label rate, and backfill the treated soil.',
      '- Rod or treat beneath adjacent concrete slabs, expansion joints, slab penetrations, and accessible bath-trap or plumbing access points where scoped.',
      '- Seal any exterior drill holes through concrete flatwork when drilling is required to maintain perimeter continuity.',
      '- Document linear measurements, treated zones, and applied product volumes in your service report.',
      '',
      'Scope limits and coverage: Retreatment coverage applies ONLY when a separate written termite retreatment bond or warranty is purchased and kept active. When a separate written bond applies, coverage is retreatment only — no repair of termite or structural damage. A one-time liquid treatment without a separate written agreement carries no warranty or retreatment promise.',
      '',
      'Preparation and soil care: Remove hoses, planters, and stored items along the foundation wall, and disclose buried utility, irrigation, or pool lines before service. Keep people and pets away from treated soil until dry — your technician confirms re-entry timing on site. Contact Waves before digging, trenching, adding fill, or disturbing soil along the treated perimeter.',
    ].join('\n'),
    variables: [...SHARED_VARIABLES],
  },
  {
    template_key: 'treatment_outline.termite_bait',
    name: 'Termite Bait Station System Outline',
    category: 'treatment_outline',
    document_type: 'treatment_outline',
    description: 'View-only process outline for in-ground perimeter termite bait station installation and monitoring.',
    tags: ['treatment_outline', 'termite', 'subterranean', 'bait'],
    requires_signature: false,
    default_delivery_channel: 'email',
    reminder_schedule_days: [],
    expire_after_days: 14,
    title: 'Termite Bait Station System — Treatment Outline',
    body: [
      'Termite Bait Station System — Treatment Outline',
      '',
      'Prepared for: {{customer.name}}',
      'Property: {{customer.address}}',
      '',
      'What this treatment is: An in-ground perimeter bait station system designed for continuous subterranean termite interception and colony control around the structure.',
      '',
      'How the treatment works:',
      '- Install tamper-resistant in-ground stations around the building perimeter at label-specified spacing, with concrete core drilling only where soil access is blocked and scoped.',
      '- Place active bait cartridges inside stations at installation so foraging subterranean termites encounter bait immediately.',
      '- Map installed station locations and record station activity during scheduled inspections.',
      '- Inspect stations on the program schedule and replace cartridges whenever consumption or station condition meets label criteria.',
      '',
      'Coverage and renewal: Station installation, scheduled inspections, baiting, and renewal terms are governed by your signed Termite Bait Program Agreement, which covers monitoring and baiting only. Retreatment coverage applies ONLY when a separate written termite retreatment bond is purchased and kept active. Even with an active retreatment bond, coverage is retreatment only — no repair of existing or future termite or structural damage.',
      '',
      'Property care: Keep perimeter landscape beds accessible around station caps, notify Waves before landscaping, mulching, trenching, or grading near stations, and do not open, move, or disturb installed stations.',
    ].join('\n'),
    variables: [...SHARED_VARIABLES],
  },
  {
    template_key: 'treatment_outline.pre_slab_termite',
    name: 'New Construction Pre-Slab Termite Treatment Outline',
    category: 'treatment_outline',
    document_type: 'treatment_outline',
    description: 'View-only process outline for new-construction pre-slab subterranean termite pretreatment in Florida.',
    tags: ['treatment_outline', 'termite', 'pre_slab', 'new_construction'],
    requires_signature: false,
    default_delivery_channel: 'email',
    reminder_schedule_days: [],
    expire_after_days: 14,
    title: 'New Construction Pre-Slab Termite Treatment — Treatment Outline',
    body: [
      'New Construction Pre-Slab Termite Treatment — Treatment Outline',
      '',
      'Prepared for: {{customer.name}}',
      'Property: {{customer.address}}',
      '',
      'What this treatment is: Preventive soil termiticide pretreatment applied during new construction for subterranean termites in accordance with Florida Rule 5E-14.106 and product label directions.',
      '',
      'How the treatment works:',
      '- Apply measured termiticide solution uniformly to the compacted building pad prior to vapor barrier placement and slab pour.',
      '- Complete vertical perimeter, stem-wall, footer, and plumbing or utility penetration treatments where scoped by the construction stage.',
      '- Return after final grading and before building occupancy to complete the final exterior perimeter treatment.',
      '- Issue the Florida pre-construction treatment record and post the statutory F.S. 482.226(5) treatment notice on site.',
      '',
      'Coverage and warranty: New-construction warranty terms under Florida Rule 5E-14.105 — retreatment only with no damage repair, covering subterranean termites including Formosan and Asian subterranean termites, and excluding drywood termites — are governed solely by the signed New Construction Termite Warranty and FDACS-13692 Consumer Notice.',
      '',
      'Site readiness: Ensure the building pad is compacted, leveled, and dry without standing water, with plumbing and electrical stubs in place and no vapor barrier laid over soil to be treated. Provide unobstructed truck and hose access, and schedule the final exterior treatment after final grade and prior to occupancy.',
    ].join('\n'),
    variables: [...SHARED_VARIABLES],
  },
  {
    template_key: 'treatment_outline.rodent_exclusion',
    name: 'Rodent Trapping & Exclusion Outline',
    category: 'treatment_outline',
    document_type: 'treatment_outline',
    description: 'View-only process outline for attic rodent trapping, entry-point exclusion sealing, and sanitation.',
    tags: ['treatment_outline', 'rodent', 'exclusion', 'trapping'],
    requires_signature: false,
    default_delivery_channel: 'email',
    reminder_schedule_days: [],
    expire_after_days: 14,
    title: 'Rodent Trapping & Exclusion — Treatment Outline',
    body: [
      'Rodent Trapping & Exclusion — Treatment Outline',
      '',
      'Prepared for: {{customer.name}}',
      'Property: {{customer.address}}',
      '',
      'What this treatment is: A structured two-part process combining targeted interior trapping to remove active rodents with structural exclusion sealing to reduce entry pathways.',
      '',
      'How the treatment works:',
      '- Interior trapping (when scoped): Set up to 8 attic snap traps along active travel routes and map placement, then return for follow-up checks when you report a catch, sound, or odor.',
      '- Exterior exclusion (when scoped): Inspect rooflines, soffits, gable and attic vents, dryer vents, utility chases, and garage thresholds, sealing accessible openings with material matched to the opening — galvanized steel mesh, sheet metal, mortar, or hardware cloth (never spray foam alone).',
      '- Sanitation (when scoped): Perform PPE-protected removal of accessible droppings and nesting debris and apply an EPA-registered antimicrobial to affected areas.',
      '- Photo documentation: Every sealed entry point and service finding is photographed and recorded in your service report.',
      '',
      'Scope limits and coverage: Optional annual re-entry coverage under our separate renewable rodent exclusion agreement is available only to customers who complete both trapping and exclusion with Waves and covers up to 4 callback visits within 12 months to re-seal original exclusion points. Spot sealing and standalone trapping carry no ongoing warranty or re-entry coverage. Waves Pest Control does not open walls or ceilings without separate written authorization.',
      '',
      'Preparation: Provide unobstructed access to the attic hatch and exterior perimeter, trim tree branches touching the roofline where accessible, and keep pets indoors or away from active work areas during service.',
    ].join('\n'),
    variables: [...SHARED_VARIABLES],
  },
  {
    template_key: 'treatment_outline.bed_bug',
    name: 'Bed Bug Treatment Outline',
    category: 'treatment_outline',
    document_type: 'treatment_outline',
    description: 'View-only process outline for bed bug inspection, treatment cycle, and egg-hatch follow-up.',
    tags: ['treatment_outline', 'bed_bug'],
    requires_signature: false,
    default_delivery_channel: 'email',
    reminder_schedule_days: [],
    expire_after_days: 14,
    title: 'Bed Bug Treatment — Treatment Outline',
    body: [
      'Bed Bug Treatment — Treatment Outline',
      '',
      'Prepared for: {{customer.name}}',
      'Property: {{customer.address}}',
      '',
      'What this treatment is: A targeted treatment cycle sized to the rooms showing bed bug activity, paired with a first follow-up at the 10–14 day egg-hatch window and additional follow-up visits according to your purchased package and activity severity.',
      '',
      'How the treatment works:',
      '- Inspect beds, seams, box springs, baseboards, furniture joints, and adjacent rooms on site to confirm bed bug activity and harborage zones.',
      '- Treat targeted harborage zones using the method stated on your estimate (liquid and dust, heat, or hybrid treatment), fitting purchased mattress and box-spring encasements.',
      '- Place interceptor monitors under bed legs for ongoing post-treatment tracking.',
      '- Return for the first follow-up inspection and targeted spot treatment at the 10–14 day egg-hatch window, with any additional follow-up or clearance checks tied to your purchased treatment package and activity severity.',
      '',
      'Scope limits and coverage: Written 30-day callback coverage on the treated rooms applies only when all customer preparation steps are completed prior to treatment and stated on your approved estimate or written agreement.',
      '',
      'Preparation and re-entry: For liquid and dust treatments, complete the Bed Bug Prep Guide before arrival; for heat or hybrid treatments, follow the separate Bed Bug Heat Prep Guide to launder fabrics and remove heat-sensitive items so every sleeping surface and harborage zone is reachable. Follow your technician’s on-site clearance before re-entering treated rooms (keep people and pets out of treated rooms until sprays are dry or throughout heat operation).',
    ].join('\n'),
    variables: [...SHARED_VARIABLES],
  },
];

function buildTemplateInsertRow(seed, columns) {
  const row = {
    template_key: seed.template_key,
    name: seed.name,
    category: seed.category,
    document_type: seed.document_type,
    status: 'active',
    description: seed.description,
    requires_signature: seed.requires_signature,
    variables: JSON.stringify(seed.variables),
    tags: JSON.stringify(seed.tags),
  };
  if (columns.audience) row.audience = 'customer';
  if (columns.default_delivery_channel) row.default_delivery_channel = seed.default_delivery_channel;
  if (columns.reminder_schedule_days && Array.isArray(seed.reminder_schedule_days)) {
    row.reminder_schedule_days = JSON.stringify(seed.reminder_schedule_days);
  }
  if (columns.expire_after_days != null && seed.expire_after_days != null) {
    row.expire_after_days = seed.expire_after_days;
  }
  return row;
}

async function ensureVersionOne(knex, templateId, seed) {
  const existing = await knex('document_template_versions')
    .where({ template_id: templateId, version_number: 1 })
    .first();
  if (existing) return { version: existing, inserted: false };
  const [created] = await knex('document_template_versions')
    .insert({
      template_id: templateId,
      version_number: 1,
      title: seed.title,
      body: seed.body,
      signer_disclosure: null,
      variables: JSON.stringify(seed.variables),
      required_fields: JSON.stringify([]),
      published_at: knex.fn.now(),
    })
    .returning('*');
  return { version: created, inserted: true };
}

async function seedOutlineTemplate(knex, seed, { columns, hasAuditLog, recordAuditEvent }) {
  const existing = await knex('document_templates')
    .where({ template_key: seed.template_key })
    .first();

  // Preserve admin-edited active templates cleanly; only fill in missing rows.
  if (existing && existing.active_version_id) return;

  let template = existing;
  const isNewTemplate = !template;
  if (isNewTemplate) {
    const insertRow = buildTemplateInsertRow(seed, columns);
    [template] = await knex('document_templates').insert(insertRow).returning('*');
  }

  const { version, inserted: insertedVersion } = await ensureVersionOne(knex, template.id, seed);
  let updatedActive = false;
  if (!template.active_version_id && version?.id) {
    await knex('document_templates')
      .where({ id: template.id })
      .update({
        active_version_id: version.id,
        updated_at: knex.fn.now(),
      });
    updatedActive = true;
  }

  if ((isNewTemplate || insertedVersion || updatedActive) && hasAuditLog) {
    await recordAuditEvent({
      actor_type: 'system',
      action: AUDIT_ACTION,
      resource_type: 'document_template',
      resource_id: String(template.id),
      metadata: {
        migration: MIGRATION_NAME,
        template_key: seed.template_key,
        before: existing
          ? { template_id: existing.id, active_version_id: existing.active_version_id || null }
          : null,
        after: {
          template_id: template.id,
          version_id: version?.id || null,
          version_number: version?.version_number || 1,
        },
      },
      critical: true,
      trx: knex,
    });
  }
}

const SEEDED_BORACARE_BODY = [
  'Bora-Care Wood Treatment — Treatment Outline',
  '',
  'Customer: {{customer.name}}',
  'Service address: {{customer.address}}',
  'Treatment date: {{service.date}}',
  '',
  'What Bora-Care is: Bora-Care is a borate-based wood treatment applied to bare, accessible wood. It protects treated wood against subterranean and drywood termites, wood-boring beetles, and wood-decay fungi.',
  '',
  'Where it is applied: Waves Pest Control applies Bora-Care to the measured attic framing and accessible bare-wood surface areas (such as exposed framing and block) identified during the attic remediation. Only bare wood that is accessible at the time of service can be treated.',
  '',
  'What this treatment does not include: This is a one-time treatment. It does not include retreatment, repair of existing or future wood or structural damage, or any ongoing service plan or warranty. These terms are confirmed in the separate Bora-Care Treatment Agreement.',
  '',
  'Customer preparation: Provide safe access to the attic and any surface areas to be treated, clear stored items where needed, and follow technician instructions for re-entry after application.',
].join('\n');

const UPDATED_BORACARE_BODY = SEEDED_BORACARE_BODY.replace(
  'Customer preparation: Provide safe access',
  'Customer preparation: Provide unobstructed access',
);

async function upgradeSeededBoraCareOutline(knex, { hasAuditLog, recordAuditEvent }) {
  const query = knex('document_templates').where({ template_key: 'treatment_outline.bora_care' });
  const template = typeof query.forUpdate === 'function'
    ? await query.forUpdate().first()
    : await query.first();
  if (!template || !template.active_version_id) return;

  const active = await knex('document_template_versions')
    .where({ id: template.active_version_id })
    .first();
  if (!active || active.body !== SEEDED_BORACARE_BODY) return;

  const versions = await knex('document_template_versions')
    .where({ template_id: template.id })
    .select('version_number');
  const nextNumber = Math.max(0, ...versions.map((v) => Number(v.version_number) || 0)) + 1;
  const [next] = await knex('document_template_versions')
    .insert({
      template_id: template.id,
      version_number: nextNumber,
      title: active.title,
      body: UPDATED_BORACARE_BODY,
      signer_disclosure: active.signer_disclosure,
      variables: typeof active.variables === 'string'
        ? active.variables
        : JSON.stringify(active.variables ?? ['customer.name', 'customer.address', 'service.date']),
      required_fields: typeof active.required_fields === 'string'
        ? active.required_fields
        : JSON.stringify(active.required_fields ?? []),
      published_at: knex.fn.now(),
    })
    .returning('*');

  await knex('document_templates')
    .where({ id: template.id })
    .update({
      active_version_id: next.id,
      updated_at: knex.fn.now(),
    });

  if (hasAuditLog) {
    await recordAuditEvent({
      actor_type: 'system',
      action: AUDIT_ACTION,
      resource_type: 'document_template',
      resource_id: String(template.id),
      metadata: {
        migration: MIGRATION_NAME,
        template_key: 'treatment_outline.bora_care',
        before: { template_id: template.id, version_id: active.id, version_number: active.version_number },
        after: { template_id: template.id, version_id: next.id, version_number: next.version_number },
      },
      critical: true,
      trx: knex,
    });
  }
}

exports.up = async function up(knex) {
  const hasTemplates = await knex.schema.hasTable('document_templates');
  const hasVersions = await knex.schema.hasTable('document_template_versions');
  if (!hasTemplates || !hasVersions) return;

  const columns = await knex('document_templates').columnInfo().catch(() => ({}));
  const hasAuditLog = await knex.schema.hasTable('audit_log').catch(() => false);
  const { recordAuditEvent } = require('../../services/audit-log');

  for (const seed of DEFAULT_TEMPLATES) {
    await seedOutlineTemplate(knex, seed, { columns, hasAuditLog, recordAuditEvent });
  }
  await upgradeSeededBoraCareOutline(knex, { hasAuditLog, recordAuditEvent });
};

exports.down = async function down() {
  // Documented no-op (owner ruling 2026-08-09 / 2026-10-01): document_templates
  // rows are admin-editable and must not be deleted on rollback. Deactivate or
  // archive individual templates from the document library if needed.
};

exports.DEFAULT_TEMPLATES = DEFAULT_TEMPLATES;
exports.SEEDED_BORACARE_BODY = SEEDED_BORACARE_BODY;
exports.UPDATED_BORACARE_BODY = UPDATED_BORACARE_BODY;
exports.MIGRATION_NAME = MIGRATION_NAME;
exports.AUDIT_ACTION = AUDIT_ACTION;
