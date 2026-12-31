'use strict';

/**
 * Follows 20261231151000 (owner 2026-12-30: the termite bond includes repair).
 *
 * 1. Stops the deploy if the office paused the bond agreement (nothing could be signed), or if the live bait-station outline
 *    was edited and still says a bond never repairs.
 * 2. The technicians' termite script said "We do not repair termite damage". It now says which coverage repairs and which
 *    does not. Each column is changed only while it holds the text of 20261125220000; an edited one that still denies repair
 *    is logged for the office.
 *
 * down(): documented no-op (owner rule 2026-08-09), as in 20261231150000.
 */

const { _copy: { BOND_KEY } } = require('./20261231150000_termite_bond_covers_repair');
const { _copy: { OUTLINE_KEY } } = require('./20261231151000_termite_bond_repair_outline');
const { SCENARIO, NEW_SCRIPT: OLD_SCRIPT, NEW_TONE: OLD_TONE } = require('./20261125220000_upsell_termite_script_retreatment_only');

const TAG = '20261231152000';
const DENIES_REPAIR = /\b(?:no|not|never)\b[^.]*\brepair|retreatment only/i;
const SCRIPT = OLD_SCRIPT.replace(
  'We do not repair termite damage. The coverage transfers with a home sale after a re-inspection.',
  () => 'With the 1, 5 or 10 year termite bond we also repair new termite damage to the home, up to the limit in the agreement. Our other termite plans cover re-treatment only. The bond transfers with a home sale after we inspect again.',
);
const TONE = 'Educational, not alarmist. Only the termite bond includes repair, and only for new damage: never promise it for damage already there or with another plan. For the limit and conditions, follow the signed agreement.';

async function live(knex, key) {
  return knex('document_templates as t').join('document_template_versions as v', 'v.id', 't.active_version_id')
    .where('t.template_key', key).first('t.status', 'v.body');
}

exports.up = async function up(knex) {
  const bond = await live(knex, BOND_KEY);
  if (bond?.status !== 'active') throw new Error(`[${TAG}] ${BOND_KEY} is not active, so the bond the estimate offers could not be signed. Turn it on first.`);
  const outline = await live(knex, OUTLINE_KEY);
  if (DENIES_REPAIR.test(outline?.body || '')) throw new Error(`[${TAG}] the live ${OUTLINE_KEY} still says termite damage is not repaired. Correct it first.`);
  await knex('communication_scripts').where({ scenario: SCENARIO, script: OLD_SCRIPT }).update({ script: SCRIPT });
  await knex('communication_scripts').where({ scenario: SCENARIO, tone_notes: OLD_TONE }).update({ tone_notes: TONE });
  const rows = await knex('communication_scripts').where({ scenario: SCENARIO }).select('id', 'script', 'tone_notes');
  for (const row of rows) {
    if (/\b(?:not|never)\b[^.]*\brepair/i.test(row.script) || /retreatment only/i.test(row.tone_notes)) {
      console.warn(`[${TAG}] termite script ${row.id} was edited and still says no repair. Correct it on the Tech Protocols page.`);
    }
  }
};

exports.down = async function down() {
  // Documented no-op: see the header.
};

exports._copy = { SCRIPT, TONE, OLD_SCRIPT, OLD_TONE, DENIES_REPAIR };
