/**
 * Regular pest visits may use Gentrol IGR inside (owner 2026-12-29), so the technician article "General Pest & Cockroach, Field
 * Judgment Rules" (20261203052500) names it after Antapex. Adds that one line only while the lines around it hold their exact old
 * text: a person's edit, a missing article and a second run change nothing. down() takes the line out under the same check.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261230020000_kb_gentrol_on_general_pest';
const SLUG = 'pest-cockroach-field-judgment-rules';
const BEFORE = 'never as an exterior perimeter spray; overhead yellowjacket voids follow the Bee & Wasp Control Protocol).\n';
const AFTER = '- **Granules:** Skip broadcast granules';
const LINE = '- **Gentrol IGR:** Inside only: cracks, crevices and spots. 1 fl oz per gallon, in the Antapex tank. Do not keep the mix overnight.\n';
const OLD = BEFORE + AFTER;
const NEXT = BEFORE + LINE + AFTER;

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
      actor_type: 'system', action: 'knowledge_base.gentrol_on_general_pest', resource_type: 'knowledge_base', resource_id: String(article.id),
      metadata: { migration: MIGRATION, slug: article.slug, before: from, after: to }, critical: true, trx: knex,
    });
  }
}

exports.up = (knex) => replaceText(knex, OLD, NEXT);
exports.down = (knex) => replaceText(knex, NEXT, OLD);
exports._OLD = OLD;
exports._NEXT = NEXT;
