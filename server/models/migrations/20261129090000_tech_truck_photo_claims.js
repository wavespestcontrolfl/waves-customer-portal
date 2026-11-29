'use strict';

/**
 * Scorecard v2 PR 4 follow-up (Codex r3 P2 on #8917): one short-lived claim row per
 * payday submission (`submit:<techId>:<payday>`) or retake (`retake:<checkId>`), taken
 * BEFORE photo uploads and the paid vision call so double taps or overlapping retries
 * can never spend two vision calls for one saved result. The service deletes the claim
 * when the attempt ends (success or failure, so a retry works); a claim older than
 * 10 minutes counts as abandoned and can be taken over. Dark with
 * GATE_TECH_TRUCK_PHOTO_CHECK (no rows while the gate is off).
 */

exports.up = async function up(knex) {
  if (await knex.schema.hasTable('tech_truck_photo_claims')) return;
  await knex.schema.createTable('tech_truck_photo_claims', (t) => {
    t.string('claim_key', 120).primary();
    t.timestamp('claimed_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('tech_truck_photo_claims');
};
