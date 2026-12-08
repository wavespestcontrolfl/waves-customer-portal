/**
 * Adds nullable inbox-triage columns to `conversations` for the SMS Inbox
 * "Needs reply" pinned pile (owner ruling 2026-12-07 "build it"):
 *   - inbox_handled_at / inbox_handled_by: 1-tap Done timestamp + actor (never
 *     overloads `conversations.status`, which retired unknown-contact merges use).
 *   - inbox_pinned_at: 1-tap "Keep on top" pin timestamp (no customer SMS/push).
 */
exports.up = async function up(knex) {
  const hasHandledAt = await knex.schema.hasColumn('conversations', 'inbox_handled_at');
  const hasHandledBy = await knex.schema.hasColumn('conversations', 'inbox_handled_by');
  const hasPinnedAt = await knex.schema.hasColumn('conversations', 'inbox_pinned_at');

  await knex.schema.alterTable('conversations', (t) => {
    if (!hasHandledAt) t.timestamp('inbox_handled_at', { useTz: true }).nullable();
    if (!hasHandledBy) t.uuid('inbox_handled_by').nullable();
    if (!hasPinnedAt) t.timestamp('inbox_pinned_at', { useTz: true }).nullable();
  });

  await knex.raw(`
    CREATE INDEX IF NOT EXISTS idx_conversations_inbox_pinned_at
    ON conversations (inbox_pinned_at)
    WHERE inbox_pinned_at IS NOT NULL
  `);
};

exports.down = async function down(knex) {
  await knex.raw('DROP INDEX IF EXISTS idx_conversations_inbox_pinned_at');
  const hasHandledAt = await knex.schema.hasColumn('conversations', 'inbox_handled_at');
  const hasHandledBy = await knex.schema.hasColumn('conversations', 'inbox_handled_by');
  const hasPinnedAt = await knex.schema.hasColumn('conversations', 'inbox_pinned_at');

  await knex.schema.alterTable('conversations', (t) => {
    if (hasPinnedAt) t.dropColumn('inbox_pinned_at');
    if (hasHandledBy) t.dropColumn('inbox_handled_by');
    if (hasHandledAt) t.dropColumn('inbox_handled_at');
  });
};
