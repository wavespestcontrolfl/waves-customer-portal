'use strict';

/**
 * Follows 20261231150000 (owner 2026-12-30: the termite bond includes repair).
 *
 * 1. The estimate page, the guide and the assistant promise repair as soon as this deploys, so a live bond that does not
 *    say it (the office edited it, and the last migration left it alone) stops the deploy.
 * 2. The bait-station outline said a bond never repairs. It gets the matching sentence in a new version; outlines already
 *    sent keep theirs.
 *
 * down(): documented no-op (owner rule 2026-08-09), as in 20261231150000.
 */

const { _copy: { BOND_KEY, BODY } } = require('./20261231150000_termite_bond_covers_repair');

const TAG = '20261231151000';
const OUTLINE_KEY = 'treatment_outline.termite_bait';
const OUTLINE_FROM = 'Retreatment coverage applies ONLY when a separate written termite retreatment bond is purchased and kept active. Even with an active retreatment bond, coverage is retreatment only — no repair of existing or future termite or structural damage.';
const OUTLINE_TO = 'Retreatment and repair coverage apply ONLY when a separate written termite bond is purchased and kept active. A new bond covers retreatment and repair of new subterranean termite damage, up to $1,000,000 in total, with the limits and conditions in the signed bond agreement. It does not cover damage that was there before the bond. A bond signed earlier follows its own terms.';

async function liveVersion(knex, key) {
  const template = await knex('document_templates').where({ template_key: key }).forUpdate().first();
  return knex('document_template_versions').where({ id: template?.active_version_id ?? null }).first();
}

exports.up = async function up(knex) {
  const bond = await liveVersion(knex, BOND_KEY);
  if (bond?.body !== BODY) throw new Error(`[${TAG}] the live ${BOND_KEY} does not say it covers repair. Merge the office's edit into the repair wording first.`);
  const live = await liveVersion(knex, OUTLINE_KEY);
  if (!live?.body.includes(OUTLINE_FROM)) return;
  const { max } = await knex('document_template_versions').where({ template_id: live.template_id }).max('version_number as max').first();
  const [next] = await knex('document_template_versions').insert({
    template_id: live.template_id,
    version_number: Number(max) + 1,
    title: live.title,
    body: live.body.replace(OUTLINE_FROM, () => OUTLINE_TO),
    signer_disclosure: live.signer_disclosure,
    variables: JSON.stringify(live.variables),
    required_fields: JSON.stringify(live.required_fields),
    published_at: knex.fn.now(),
  }).returning('id');
  await knex('document_templates').where({ id: live.template_id }).update({ active_version_id: next.id, updated_at: knex.fn.now() });
};

exports.down = async function down() {
  // Documented no-op: see the header.
};

exports._copy = { OUTLINE_KEY, OUTLINE_FROM, OUTLINE_TO };
