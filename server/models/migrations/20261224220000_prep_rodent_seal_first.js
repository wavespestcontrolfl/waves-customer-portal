'use strict';

/**
 * prep.rodent copy: seal first, traps the same day, a final check about a week later (owner 2026-12-24, "yes, everywhere").
 * The guide said "Trap-first, then seal" and that sealing too early traps animals inside; technicians now do the reverse.
 *
 * Same mechanics as 20260927000002: the active version is cloned into a new active version and the prior one archived.
 * All or nothing: a guide that no longer carries every old line is left alone.
 */
const MIGRATION_MARKER = 'migration:20261224220000';
const TEMPLATE_KEY = 'prep.rodent';

const PREVIEW = 'How sealing and trapping work, what to do before we arrive, and what the next few weeks look like.';
const REPLACEMENTS = [
  ['it is a process with a trapping phase and then a sealing phase, not a one-visit fix.', 'it is a process, not a one-visit fix.'],
  ['Trapping comes first at Waves: snap traps in the attic, not loose poison indoors.', 'We use snap traps in the attic, not loose poison indoors.'],
  ['Then trap placement in the attic, up to 8 traps spread apart, so they show which side the rats use and lead us to the entry points.',
    'If your service includes sealing, we seal the entry points first so no new rats get in, then set traps the same day for any still inside. We come back about a week later for a final check and take the traps out once it is quiet. Traps go in the attic, as many as your attic needs, spread apart so they show which side the rats use.'],
  ['Exclusion, meaning sealing the entry points with steel wool, hardware cloth, copper mesh or sheet metal, comes after the trapping phase has knocked the population down, because sealing too early traps animals inside the structure.',
    'Sealing, also called exclusion, means closing the entry points with hardware cloth, copper mesh or sheet metal.'],
  ['It is rare with trap-first work, which is exactly why we lead with traps, and we will help find it and remove it where it can be reached.',
    'Traps in the attic make that less likely, and we will help find it and remove it where it can be reached.'],
  ['Once trapping is quiet, exclusion seals the entry points your technician found.',
    'If you booked trapping on its own, ask us about sealing the entry points your technician found, because open ones let the next rats in. When sealing comes later, the traps stay in until a final check about a week after it.'],
];

const parse = (value) => { try { return typeof value === 'string' ? JSON.parse(value) : value; } catch { return null; } };
const hasTables = async (knex) => (await knex.schema.hasTable('email_templates')) && (await knex.schema.hasTable('email_template_versions'));
// Locked: a publish at the same moment cannot repoint the template between the read and the swap.
const lockTemplate = (knex) => knex('email_templates').where({ template_key: TEMPLATE_KEY }).forUpdate().first();

/** The guide's blocks with every old line replaced, or null when any of them is missing. */
function sealFirstBlocks(blocks) {
  let json = JSON.stringify(blocks);
  for (const [from, to] of REPLACEMENTS) {
    if (json.split(from).length !== 2) return null;
    json = json.replace(from, () => to);
  }
  return json;
}

exports.MIGRATION_MARKER = MIGRATION_MARKER;
exports.REPLACEMENTS = REPLACEMENTS;
exports.PREVIEW = PREVIEW;

exports.up = async function up(knex) {
  if (!(await hasTables(knex))) return;
  const template = await lockTemplate(knex);
  if (!template?.active_version_id) return;
  const prior = await knex('email_template_versions').where({ id: template.active_version_id }).first();
  const blocks = prior && sealFirstBlocks(parse(prior.blocks));
  if (!blocks) {
    console.warn(`[${MIGRATION_MARKER}] prep.rodent was rewritten; its wording was left alone`);
    return;
  }
  const latest = await knex('email_template_versions').where({ template_id: template.id }).orderBy('version_number', 'desc').first();
  const now = new Date();
  const [version] = await knex('email_template_versions').insert({
    template_id: template.id,
    version_number: (latest?.version_number || 0) + 1,
    status: 'active',
    subject: prior.subject,
    preview_text: PREVIEW,
    blocks,
    text_body: prior.text_body ?? null,
    validation_snapshot: JSON.stringify({
      ok: true, source: MIGRATION_MARKER, prior_version_id: prior.id, referenced_variables: [], disallowed_variables: [], missing_required_in_template: [],
    }),
    published_at: now,
  }).returning('*');
  await knex('email_template_versions').where({ id: prior.id }).update({ status: 'archived', updated_at: now });
  await knex('email_templates').where({ id: template.id }).update({ active_version_id: version.id, last_published_at: now, updated_at: now });
};

exports.down = async function down(knex) {
  if (!(await hasTables(knex))) return;
  const template = await lockTemplate(knex);
  if (!template?.active_version_id) return;
  const current = await knex('email_template_versions').where({ id: template.active_version_id }).first();
  const snapshot = parse(current?.validation_snapshot);
  if (snapshot?.source !== MIGRATION_MARKER || !snapshot.prior_version_id) return;
  const now = new Date();
  await knex('email_template_versions').where({ id: snapshot.prior_version_id }).update({ status: 'active', updated_at: now });
  await knex('email_template_versions').where({ id: current.id }).update({ status: 'archived', updated_at: now });
  await knex('email_templates').where({ id: template.id }).update({ active_version_id: snapshot.prior_version_id, updated_at: now });
};
