'use strict';

// Waves never uses foam on rodent exclusion: small gaps take copper mesh or steel wool, then sealant
// (owner 2026-12-27). Takes foam out of the Rodent Exclusion Guarantee for new customers, as a new
// version, and out of the two rodent guides. Signed copies and older versions keep their words.
// Each edit replaces one exact phrase, so office edits stay; a phrase that is not there is logged.
// down() is a documented no-op: it would erase office edits made since.

const TEMPLATE_KEY = 'service_agreement.rodent_exclusion_guarantee';
const AGREEMENT_EDITS = [['(copper mesh, expanding foam, caulk, minor hardware cloth patches)', '(copper mesh, caulk, minor hardware cloth patches)']];

const GUIDE_EDITS = {
  'protocols/rodent-guarantee-sop.md': [
    ['(copper mesh, expanding foam, caulk, minor hardware cloth patches)', '(copper mesh, steel wool, sealant, minor hardware cloth patches)'],
    ['copper mesh, pest-block expanding foam, caulk/sealant,', 'copper mesh, steel wool, sealant,'],
    ['Has foam been chewed through?', 'Has sealant cracked or pulled away?'],
    ['Foam around line sets degrades in UV and moisture.', 'Old foam around line sets degrades in UV and moisture.'],
    ['- Expanding foam chewed through at an A/C penetration', '- Sealant failed at an A/C penetration'],
    ['Use copper mesh + pest-block foam as the standard repair.', 'Use copper mesh or steel wool, then sealant, as the standard repair. Never use foam.'],
    ['The material cost of copper mesh and foam is', 'The material cost of copper mesh and sealant is'],
    ['foam sealant degrades in UV/moisture', 'old foam degrades in UV/moisture'],
  ],
  'protocols/rodent-service-phases.md': [
    ['| Copper mesh (Stuf-Fit) + pest-block expanding foam | Stuff copper mesh into gap first, then seal over with foam. Foam alone is NOT sufficient — rodents chew through foam. |', '| Copper mesh (Stuf-Fit) or steel wool + sealant | Stuff the mesh or steel wool into the gap first, then seal over it. Never use foam. |'],
    ['| Copper mesh + expanding foam + exterior caulk finish | Copper mesh for structure, foam for fill, caulk for weather seal and aesthetics |', '| Copper mesh or steel wool + exterior sealant | Fill the gap with mesh or steel wool, then sealant for the weather seal and looks |'],
    ['| Copper mesh + pest-block foam | Pack tightly', '| Copper mesh or steel wool + sealant | Pack tightly'],
    ['- **Expanding foam** alone is NOT a seal. Rodents chew through foam in hours. Always back foam with copper mesh or hardware cloth.', '- **Foam** is never used. Rodents chew through it in hours.'],
    ['- **Pest-block foam** contains a bittering agent that discourages chewing. Use this instead of standard expanding foam.\n', ''],
  ],
};

function applyEdits(text, edits, where) {
  let next = String(text || '');
  for (const [from, to] of edits) {
    if (next.includes(from)) next = next.replace(from, () => to);
    else console.warn(`[never-foam] ${where}: left alone, phrase not found: ${from.slice(0, 60)}`);
  }
  return next;
}

const jsonColumn = (value, fallback) => (typeof value === 'string' ? value : JSON.stringify(value ?? fallback));

async function updateAgreement(knex) {
  const template = await knex('document_templates').where({ template_key: TEMPLATE_KEY }).forUpdate().first();
  if (!template?.active_version_id) return;
  const active = await knex('document_template_versions').where({ id: template.active_version_id }).first();
  const body = applyEdits(active?.body, AGREEMENT_EDITS, TEMPLATE_KEY);
  if (!active || body === active.body) return;
  const { max } = await knex('document_template_versions').where({ template_id: template.id }).max('version_number as max').first();
  const [version] = await knex('document_template_versions').insert({
    template_id: template.id,
    version_number: Number(max) + 1,
    title: active.title,
    body,
    signer_disclosure: active.signer_disclosure,
    variables: jsonColumn(active.variables, []),
    required_fields: jsonColumn(active.required_fields, ['initials', 'signedName']),
    created_by: null,
    published_at: knex.fn.now(),
  }).returning('*');
  await knex('document_templates').where({ id: template.id }).update({ active_version_id: version.id, updated_at: knex.fn.now() });
}

async function updateGuide(knex, path, edits) {
  const row = await knex('knowledge_base').where({ path }).forUpdate().first();
  if (!row) return;
  const content = applyEdits(row.content, edits, path);
  if (content === row.content) return;
  await knex('knowledge_base').where({ id: row.id }).update({
    content,
    word_count: content.split(/\s+/).filter(Boolean).length,
    version: (Number(row.version) || 1) + 1,
    updated_at: knex.fn.now(),
  });
}

exports.up = async function up(knex) {
  if (await knex.schema.hasTable('document_template_versions')) await updateAgreement(knex);
  if (!(await knex.schema.hasTable('knowledge_base'))) return;
  for (const [path, edits] of Object.entries(GUIDE_EDITS)) await updateGuide(knex, path, edits);
};

exports.down = async function down() {};
