/**
 * Certainty goes in the Celsius tank only where sedge, kyllinga or crowfootgrass is seen (owner 2027-01-01), so the article "Celsius WG,
 * Application Limits" no longer says it goes with every Celsius spray. Two statements, each replaced only while it holds its exact old
 * text: a person's edit, a missing article and a second run change nothing. down() puts the old text back under the same check.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20270101081000_kb_certainty_only_for_sedge';
const SLUG = 'celsius-wg-application-limits';
const LINES = [
  ['Certainty goes with Celsius and shares the same 2 per lawn per year, so it is not the switch',
    'Certainty goes in the Celsius tank only where you see sedge, kyllinga or crowfootgrass, at most 2 per lawn per year, so it is not the switch'],
  ['under v13 it is capped at 2 applications per lawn per year and goes with Celsius, so it does not replace a capped Celsius pass',
    'under v13 it is capped at 2 applications per lawn per year and goes on only where you see sedge, kyllinga or crowfootgrass, so it does not replace a capped Celsius pass'],
];

async function replaceLines(knex, lines) {
  if (!(await knex.schema.hasTable('knowledge_base'))) return;
  const article = await knex('knowledge_base').where({ slug: SLUG }).forUpdate().first();
  const found = lines.filter(([from]) => article?.content?.includes(from));
  if (!found.length) return;
  await knex('knowledge_base').where({ id: article.id }).update({
    content: found.reduce((text, [from, to]) => text.replace(from, () => to), article.content), last_verified_at: new Date(), verified_by: 'owner-approved', updated_at: new Date(),
  });
  if (await knex.schema.hasTable('knowledge_embeddings')) await knex('knowledge_embeddings').where({ source: 'kb', source_id: SLUG }).del();
  if (await knex.schema.hasTable('audit_log')) {
    await recordAuditEvent({
      actor_type: 'system', action: 'knowledge_base.certainty_only_for_sedge', resource_type: 'knowledge_base', resource_id: String(article.id),
      metadata: { migration: MIGRATION, slug: SLUG, lines: found }, critical: true, trx: knex,
    });
  }
}

exports.up = (knex) => replaceLines(knex, LINES);
exports.down = (knex) => replaceLines(knex, LINES.map(([from, to]) => [to, from]));
exports.SLUG = SLUG;
exports.LINES = LINES;
