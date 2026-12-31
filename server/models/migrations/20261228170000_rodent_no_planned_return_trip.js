/**
 * Words that follow two owner rulings of 2026-12-28:
 *
 * - No trip is planned after sealing. The customer chooses whether traps stay in, and we pick them up only when asked.
 *   Changes the two rodent guides and the prep.rodent email (as a new version, so copies already sent keep their words).
 * - Pest block foam goes behind mesh or flashing, never alone. Replaces the "never use foam" sentences 20261227230000 wrote.
 *
 * Each edit replaces an exact phrase, so office edits stay. A guide line or an email that still promises the check is logged.
 * down() is a no-op: the office may have edited since.
 */
const MIGRATION = '20261228170000_rodent_no_planned_return_trip';
const FOAM_RULE = 'Pest block foam only behind mesh or flashing, never alone.';
const GUIDES = ['protocols/rodent-guarantee-sop.md', 'protocols/rodent-service-phases.md'];
const GUIDE_EDITS = [
  ['- **Foam** is never used. Rodents chew through it in hours.', `- ${FOAM_RULE} Rodents chew through bare foam in hours.`],
  ['Never use foam.', FOAM_RULE],
  ['- Trapping came first: the traps stay in after sealing. Never pull them the day you seal; a rat still inside would have no trap.',
    '- Trapping came first: the customer chooses whether the traps stay in after sealing.'],
  ['- Final check about a week after sealing: 7 days in a row with no catches and no fresh signs, count out and remove every trap. Otherwise rebait and leave them in.',
    '- No trip is planned after sealing. We pick up the traps only when the customer asks: count out and remove every trap.'],
];
const EMAIL_EDITS = [
  ['We come back about a week later for a final check and take the traps out once it is quiet.',
    'The traps stay in until you ask us to pick them up. Call us if you hear one snap or notice a smell.'],
  ['When sealing comes later, the traps stay in until a final check about a week after it.',
    'When sealing comes later, you choose whether the traps stay in or come out that day.'],
];
const STILL_PLANNED = /final (trap )?check|a week (after|later)/i;

const applyAll = (text, edits) => edits.reduce((out, [from, to]) => out.replaceAll(from, to), text);

async function updateGuide(knex, row) {
  const before = String(row.content || '');
  const content = applyAll(before, GUIDE_EDITS);
  for (const line of content.split('\n').filter((text) => STILL_PLANNED.test(text))) console.warn(`[${MIGRATION}] ${row.path}: still names the check: ${line.slice(0, 300)}`);
  if (content === before) return;
  await knex('knowledge_base').where({ id: row.id }).update({
    content, word_count: content.split(/\s+/).filter(Boolean).length, version: (Number(row.version) || 1) + 1, updated_at: knex.fn.now(),
  });
}

async function updateEmail(knex) {
  const template = await knex('email_templates').where({ template_key: 'prep.rodent' }).forUpdate().first();
  if (!template?.active_version_id) return;
  const prior = await knex('email_template_versions').where({ id: template.active_version_id }).first();
  const before = typeof prior.blocks === 'string' ? prior.blocks : JSON.stringify(prior.blocks);
  const blocks = applyAll(before, EMAIL_EDITS);
  const textBody = prior.text_body == null ? null : applyAll(prior.text_body, EMAIL_EDITS);
  if (STILL_PLANNED.test(`${blocks}\n${textBody || ''}`)) console.warn(`[${MIGRATION}] prep.rodent still promises a check: the office wording was left alone`);
  if (blocks === before && textBody === prior.text_body) return;
  const { max } = await knex('email_template_versions').where({ template_id: template.id }).max('version_number as max').first();
  const now = new Date();
  const [version] = await knex('email_template_versions').insert({
    template_id: template.id, version_number: Number(max) + 1, status: 'active', subject: prior.subject, preview_text: prior.preview_text,
    blocks, text_body: textBody, published_at: now,
    validation_snapshot: JSON.stringify({
      ok: true, source: `migration:${MIGRATION}`, prior_version_id: prior.id, referenced_variables: [], disallowed_variables: [], missing_required_in_template: [],
    }),
  }).returning('id');
  await knex('email_template_versions').where({ id: prior.id }).update({ status: 'archived', updated_at: now });
  await knex('email_templates').where({ id: template.id }).update({ active_version_id: version.id, last_published_at: now, updated_at: now });
}

exports.up = async function up(knex) {
  if (await knex.schema.hasTable('knowledge_base')) {
    const rows = await knex('knowledge_base').whereIn('path', GUIDES).orderBy('path').forUpdate();
    for (const row of rows) await updateGuide(knex, row);
  }
  if (await knex.schema.hasTable('email_template_versions')) await updateEmail(knex);
};

exports.down = async function down() {};
