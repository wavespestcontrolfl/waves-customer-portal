/**
 * prep.flea: the guide no longer says we treat mattress edges (owner 2026-12-28: "Okay, this works"). The Antapex label does not allow
 * the spray on mattresses. One exact sentence, as a new version, so emails already sent keep their words and office edits stay. A guide
 * that still says it in other words is logged and left alone. down() is a no-op: the office may have edited since.
 */
const MIGRATION = '20261228181500_flea_prep_no_mattress_spray';
const FROM = 'Strip beds and pet beds so we can treat mattress edges and bed frames if needed.';
const TO = 'Wash all bedding and pet beds on hot. We do not spray mattresses.';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('email_template_versions'))) return;
  const template = await knex('email_templates').where({ template_key: 'prep.flea' }).forUpdate().first();
  if (!template?.active_version_id) return;
  const prior = await knex('email_template_versions').where({ id: template.active_version_id }).first();
  const before = JSON.stringify(prior.blocks);
  const blocks = before.replaceAll(FROM, TO);
  const textBody = prior.text_body && prior.text_body.replaceAll(FROM, TO);
  if (/mattress edges/i.test(`${blocks}\n${textBody || ''}`)) console.warn(`[${MIGRATION}] prep.flea still says we treat mattresses: the office wording was left alone`);
  if (blocks === before && textBody === prior.text_body) return;
  const { max } = await knex('email_template_versions').where({ template_id: template.id }).max('version_number as max').first();
  const now = new Date();
  const [version] = await knex('email_template_versions').insert({
    template_id: template.id, version_number: Number(max) + 1, status: 'active', subject: prior.subject, preview_text: prior.preview_text,
    blocks, text_body: textBody, published_at: now,
    validation_snapshot: JSON.stringify({ ...prior.validation_snapshot, source: `migration:${MIGRATION}`, prior_version_id: prior.id }),
  }).returning('id');
  await knex('email_template_versions').where({ id: prior.id }).update({ status: 'archived', updated_at: now });
  await knex('email_templates').where({ id: template.id }).update({ active_version_id: version.id, last_published_at: now, updated_at: now });
};

exports.down = async function down() {};
