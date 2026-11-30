/**
 * Explicit fail-closed technician visibility toggle on knowledge_base
 * (Phase 2A of Waves Knowledge Base unification, owner 2026-11-29).
 *
 * Replaces category-name guessing with an explicit boolean opt-in that
 * defaults to false (internal-only) for every existing and future article.
 */

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('knowledge_base'))) return;
  if (!(await knex.schema.hasColumn('knowledge_base', 'visible_to_techs'))) {
    await knex.schema.alterTable('knowledge_base', (t) => {
      t.boolean('visible_to_techs').notNullable().defaultTo(false);
    });
  }
  await knex.raw(
    'CREATE INDEX IF NOT EXISTS idx_knowledge_base_visible_to_techs ON knowledge_base (category) WHERE visible_to_techs = true AND active IS NOT FALSE',
  );
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('knowledge_base'))) return;
  await knex.raw('DROP INDEX IF EXISTS idx_knowledge_base_visible_to_techs');
  if (await knex.schema.hasColumn('knowledge_base', 'visible_to_techs')) {
    await knex.schema.alterTable('knowledge_base', (t) => {
      t.dropColumn('visible_to_techs');
    });
  }
};
