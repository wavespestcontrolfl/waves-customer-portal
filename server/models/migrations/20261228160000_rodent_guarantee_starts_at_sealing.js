/**
 * The owner's answers on 2026-12-28, on the two rodent guides 20261228150000 edited:
 *
 * - The guarantee starts when the sealing is finished, as the signed agreement already says, and comes only with exclusion and trapping.
 * - No extra trap check is added.
 *
 * Replaces exact phrases, so office edits stay; one that is not there is logged. down() is a no-op: the office may have edited since.
 */
const MIGRATION = '20261228160000_rodent_guarantee_starts_at_sealing';

const EDITS = [
  ['protocols/rodent-guarantee-sop.md',
    'Coverage activates when trapping and exclusion are complete and the final trap check shows 7 days in a row with no catches and no fresh signs.',
    'Coverage starts when the sealing is finished. The guarantee comes only with exclusion and trapping together.'],
  ['protocols/rodent-service-phases.md', 'Otherwise rebait, leave them in and check again 7 days later.', 'Otherwise rebait and leave them in.'],
];

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('knowledge_base'))) return;
  for (const [path, from, to] of EDITS) {
    const row = await knex('knowledge_base').where({ path }).forUpdate().first();
    if (!row?.content?.includes(from)) {
      console.warn(`[${MIGRATION}] ${path}: left alone, phrase not found: ${from.slice(0, 60)}`);
      continue;
    }
    const content = row.content.replace(from, () => to);
    await knex('knowledge_base').where({ id: row.id }).update({
      content, word_count: content.split(/\s+/).filter(Boolean).length, version: (Number(row.version) || 1) + 1, updated_at: knex.fn.now(),
    });
  }
};

exports.down = async function down() {};
