/**
 * Persist webhook verification provenance on raw Bouncie events so automatic
 * payroll writers (GATE_TRUCK_CLOCK_OUT) only trust events that passed secret
 * verification under BOUNCIE_WEBHOOK_VERIFICATION=enforce at receipt time.
 * Historical and unverified rows default to FALSE (fail closed).
 */
exports.up = async function up(knex) {
  await knex.raw(
    'ALTER TABLE bouncie_webhook_log ADD COLUMN IF NOT EXISTS webhook_verified BOOLEAN NOT NULL DEFAULT FALSE',
  );
};

exports.down = async function down(knex) {
  await knex.raw(
    'ALTER TABLE bouncie_webhook_log DROP COLUMN IF EXISTS webhook_verified',
  );
};
