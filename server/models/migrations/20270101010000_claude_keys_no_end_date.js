'use strict';

/**
 * The owner's Claude keys have no end date (services/claude-access.js, owner "Yes. Let's do a no end date." 2026-12-31).
 * A key that works today loses its end; one that already ran out keeps it and stays dead. 'infinity' and not null: the
 * server still running while this deploys asks for an end later than now, and would refuse a null.
 */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('claude_access_keys'))) return;
  await knex('claude_access_keys').where('key_expires_at', '>', knex.fn.now()).update({ key_expires_at: 'infinity' });
};

// The dates are gone, and the version before this runs on 'infinity' too.
exports.down = async function down() {};
