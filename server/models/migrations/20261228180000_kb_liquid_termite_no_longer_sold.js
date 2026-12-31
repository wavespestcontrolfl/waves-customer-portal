/**
 * Termite Liquid Treatment is no longer sold (owner 2026-12-28), so the technician article "Termite & WDO, Field Judgment Rules"
 * (20261203052500) stops naming it as the main fix for active termites. Replaces that one line only while it holds the exact old
 * text: a person's edit, a missing article and a second run change nothing. down() puts the line back under the same check.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261228180000_kb_liquid_termite_no_longer_sold';
const SLUG = 'termite-wdo-field-judgment-rules';
const MIX = 'Termidor SC or work-order Taurus SC at 0.06%, never weaker than 0.8 fl oz per gal, 4 gal per 10 linear ft per foot of depth';
const OLD = `- **Active subterranean infestation:** Liquid perimeter trench-and-rod (${MIX}) is primary for active structural infestations.`;
const NEXT = `- **Active subterranean infestation:** Liquid trench-and-rod is no longer sold. The office quotes bait stations, foam or spot treatment. A liquid job already booked still runs on its work order (${MIX}).`;

async function replaceLine(knex, from, to) {
  if (!(await knex.schema.hasTable('knowledge_base'))) return;
  const article = await knex('knowledge_base').where({ slug: SLUG }).forUpdate().first();
  if (!article?.content?.includes(from)) return;
  await knex('knowledge_base').where({ id: article.id }).update({
    content: article.content.replace(from, () => to), last_verified_at: new Date(), verified_by: 'owner-approved', updated_at: new Date(),
  });
  if (await knex.schema.hasTable('knowledge_embeddings')) await knex('knowledge_embeddings').where({ source: 'kb', source_id: article.slug }).del();
  if (await knex.schema.hasTable('audit_log')) {
    await recordAuditEvent({
      actor_type: 'system', action: 'knowledge_base.liquid_termite_no_longer_sold', resource_type: 'knowledge_base', resource_id: String(article.id),
      metadata: { migration: MIGRATION, slug: article.slug, before: from, after: to }, critical: true, trx: knex,
    });
  }
}

exports.up = (knex) => replaceLine(knex, OLD, NEXT);
exports.down = (knex) => replaceLine(knex, NEXT, OLD);
exports._OLD = OLD;
exports._NEXT = NEXT;
