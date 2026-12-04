/**
 * Remove retired ads-rain-mode job_health row and shadow system_settings keys
 * after retiring the 2-hour rain-day ad tracker (owner 2026-12-04: "ok drop ads, pause roach").
 */
'use strict';

const RETIRED_JOB = 'ads-rain-mode';
const RETIRED_SETTINGS_KEYS = [
  'ads.rain_mode.last',
  'ads.rain_mode.history',
  'ads.rain_mode.days',
];

exports.RETIRED_JOB = RETIRED_JOB;
exports.RETIRED_SETTINGS_KEYS = RETIRED_SETTINGS_KEYS;

exports.up = async function up(knex) {
  if (await knex.schema.hasTable('job_health')) {
    await knex('job_health').where({ job_name: RETIRED_JOB }).del();
  }
  if (await knex.schema.hasTable('system_settings')) {
    await knex('system_settings').whereIn('key', RETIRED_SETTINGS_KEYS).del();
  }
};

exports.down = async function down() {
  // Retired shadow job_health and system_settings rows are not reconstructed on rollback.
};
