/**
 * Allow same-day self-serve booking across all customer picker lanes (owner
 * ruling 2026-11-29). Self-serve notice enforcement (`SELF_SERVE_NOTICE_HOURS`,
 * live at 1 hour) already protects same-day routes against short-notice or
 * elapsed hours on both offer and commit paths.
 *
 * Updates the singleton `booking_config` row only when `advance_days_min` still
 * equals the prior default (1) and updates the column default to 0.
 */
const TABLE = 'booking_config';
const OLD_MIN_DAYS = 1;
const NEW_MIN_DAYS = 0;

exports.up = async function up(knex) {
  await knex(TABLE).where('advance_days_min', OLD_MIN_DAYS).update({ advance_days_min: NEW_MIN_DAYS });
  await knex.raw(`ALTER TABLE ${TABLE} ALTER COLUMN advance_days_min SET DEFAULT ${NEW_MIN_DAYS}`);
};

exports.down = async function down(knex) {
  await knex(TABLE).where('advance_days_min', NEW_MIN_DAYS).update({ advance_days_min: OLD_MIN_DAYS });
  await knex.raw(`ALTER TABLE ${TABLE} ALTER COLUMN advance_days_min SET DEFAULT ${OLD_MIN_DAYS}`);
};
