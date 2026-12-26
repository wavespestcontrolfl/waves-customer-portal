'use strict';

/**
 * Owner 2026-12-26: one termite bond, and no open price in the pest agreement.
 *
 *  1. The retreatment bond gains the one exclusion only the former repair bond had ("damage existing as of the
 *     bond effective date or noted on the initial inspection").
 *  2. The former repair bond has covered retreatment only since 20261125210000, so it is archived. Its versions and
 *     every signed or open copy stay: a send froze its own text. It is archived only while its live text is still
 *     retreatment only and the bond that replaces it is active with the exclusion.
 *  3. The residential pest agreement no longer says pricing should be confirmed: the customer has accepted a price.
 *
 * Each wording change is an exact swap inside the live body, published as a new version, so office edits elsewhere in
 * the text stay. A body without the exact sentence is left alone and logged.
 *
 * down(): documented no-op (owner rule 2026-08-09): version rows are history and the active pointer and status are
 * admin-editable values. Publish the earlier version, or set the bond active, from the document library.
 */

const TAG = '20261226040000';
const BOND_KEY = 'service_agreement.termite_bond_retreatment';
const FORMER_REPAIR_BOND_KEY = 'service_agreement.termite_bond_repair';
const PEST_KEY = 'service_agreement.residential_pest';

const EXISTING_DAMAGE = 'damage existing as of the bond effective date or noted on the initial inspection';
const EXCLUSIONS = [
  'drywood termites or pests other than the covered termite species, unless separately listed',
  'moisture or water intrusion that is not corrected',
  'structural alterations, additions, or new construction at the property after the original treatment',
  'conducive conditions (wood-to-ground contact, debris, mulch against the structure, leaks) that are not corrected',
  'changes to soil grade, landscaping, or the treated zone that disturb the treatment',
  'any treatment or chemical application to the structure by anyone other than Waves',
  'failure to pay the quarterly charges or to renew the bond at the end of its term',
];
const lettered = (items) => items.map((text, i) => `(${String.fromCharCode(97 + i)}) ${text}`).join('; ');

const SWAPS = [
  { key: BOND_KEY, from: lettered(EXCLUSIONS), to: lettered([EXISTING_DAMAGE, ...EXCLUSIONS]) },
  {
    key: PEST_KEY,
    from: 'Service frequency, target pests, access notes, and pricing should be confirmed before work begins.',
    to: 'Service frequency, target pests, and access notes should be confirmed before work begins.',
  },
];

const json = (value, fallback) => (typeof value === 'string' ? value : JSON.stringify(value ?? fallback));

async function lockedTemplate(knex, key) {
  const template = await knex('document_templates').where({ template_key: key }).forUpdate().first();
  if (!template?.active_version_id) return null;
  const version = await knex('document_template_versions').where({ id: template.active_version_id }).first();
  return version ? { template, version } : null;
}

async function swapWording(knex, { key, from, to }) {
  const live = await lockedTemplate(knex, key);
  if (!live || live.version.body.includes(to)) return;
  if (!live.version.body.includes(from)) {
    console.warn(`[${TAG}] ${key} was edited; its wording was left alone`);
    return;
  }
  const { template, version } = live;
  const { max } = await knex('document_template_versions').where({ template_id: template.id }).max('version_number as max').first();
  const [next] = await knex('document_template_versions').insert({
    template_id: template.id,
    version_number: Number(max) + 1,
    title: version.title,
    body: version.body.replace(from, () => to),
    signer_disclosure: version.signer_disclosure,
    variables: json(version.variables, []),
    required_fields: json(version.required_fields, ['initials', 'signedName']),
    created_by: null,
    published_at: knex.fn.now(),
  }).returning('*');
  await knex('document_templates').where({ id: template.id }).update({ active_version_id: next.id, updated_at: knex.fn.now() });
}

async function archiveFormerRepairBond(knex) {
  const kept = await lockedTemplate(knex, BOND_KEY);
  const former = await lockedTemplate(knex, FORMER_REPAIR_BOND_KEY);
  if (!former || former.template.status !== 'active') return;
  const covered = kept?.template.status === 'active' && kept.version.body.includes(EXISTING_DAMAGE);
  if (!covered || !former.version.body.includes('Coverage — retreatment only:')) {
    console.warn(`[${TAG}] ${FORMER_REPAIR_BOND_KEY} was left active; the two bonds no longer match`);
    return;
  }
  await knex('document_templates').where({ id: former.template.id }).update({ status: 'archived', updated_at: knex.fn.now() });
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('document_templates')) || !(await knex.schema.hasTable('document_template_versions'))) return;
  for (const swap of SWAPS) await swapWording(knex, swap);
  await archiveFormerRepairBond(knex);
};

exports.down = async function down() {
  // Documented no-op: see the header.
};

exports._copy = { BOND_KEY, FORMER_REPAIR_BOND_KEY, PEST_KEY, EXISTING_DAMAGE, SWAPS };
