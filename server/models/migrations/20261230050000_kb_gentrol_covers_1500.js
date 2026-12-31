/**
 * A gallon with Gentrol IGR in it covers at least 1,500 sq ft, its label's area (owner 2026-12-30). The technician article "General Pest &
 * Cockroach, Field Judgment Rules" got its Gentrol line in 20261230020000; this adds the coverage to that line only while it holds its
 * exact old text. An edited or missing article and a second run change nothing. down() takes it out under the same check.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261230050000_kb_gentrol_covers_1500';
const SLUG = 'pest-cockroach-field-judgment-rules';
const OLD = '1 fl oz per gallon, in the Antapex tank. Do not keep the mix overnight.';
const NEXT = '1 fl oz per gallon, in the Antapex tank. With Gentrol in it, a gallon covers at least 1,500 sq ft. Do not keep the mix overnight.';

async function replaceText(knex, from, to) {
  if (!(await knex.schema.hasTable('knowledge_base'))) return;
  const article = await knex('knowledge_base').where({ slug: SLUG }).forUpdate().first();
  if (!article?.content?.includes(from)) return;
  await knex('knowledge_base').where({ id: article.id }).update({
    content: article.content.replace(from, () => to), last_verified_at: new Date(), verified_by: 'owner-approved', updated_at: new Date(),
  });
  if (await knex.schema.hasTable('knowledge_embeddings')) await knex('knowledge_embeddings').where({ source: 'kb', source_id: article.slug }).del();
  if (await knex.schema.hasTable('audit_log')) {
    await recordAuditEvent({
      actor_type: 'system', action: 'knowledge_base.gentrol_covers_1500', resource_type: 'knowledge_base', resource_id: String(article.id),
      metadata: { migration: MIGRATION, slug: article.slug, before: from, after: to }, critical: true, trx: knex,
    });
  }
}

exports.up = (knex) => replaceText(knex, OLD, NEXT);
exports.down = (knex) => replaceText(knex, NEXT, OLD);
exports._OLD = OLD;
exports._NEXT = NEXT;
