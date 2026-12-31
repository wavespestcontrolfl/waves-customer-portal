'use strict';

/**
 * Follows 20261231152000: its termite script said the other termite plans cover re-treatment, but the bait plan covers
 * monitoring and baiting only. Changes the script only while it holds that migration's text.
 *
 * down(): documented no-op (owner rule 2026-08-09), as in 20261231150000.
 */

const { SCENARIO } = require('./20261125220000_upsell_termite_script_retreatment_only');
const { _copy: { SCRIPT: OLD_SCRIPT } } = require('./20261231152000_termite_bond_repair_script');

const SCRIPT = OLD_SCRIPT.replace(
  'Our other termite plans cover re-treatment only.',
  () => 'Our other termite plans do not repair damage, and each signed agreement says whether it covers re-treatment.',
);

exports.up = async function up(knex) {
  await knex('communication_scripts').where({ scenario: SCENARIO, script: OLD_SCRIPT }).update({ script: SCRIPT });
};

exports.down = async function down() {
  // Documented no-op: see the header.
};

exports._copy = { SCRIPT };
