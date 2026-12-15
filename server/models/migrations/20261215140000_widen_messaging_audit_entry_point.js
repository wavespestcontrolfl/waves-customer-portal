/**
 * Widen messaging_audit_log.entry_point from varchar(32) to varchar(80).
 *
 * Production Postgres logs (2026-12-15 13:00:02 UTC) caught rejected inserts
 * with `value too long for type character varying(32)`. Fifteen live callers
 * pass 33-42 character entry points (e.g.
 * `appointment_notice_contact_deferred`,
 * `call_booking_contact_confirmation_deferred`,
 * `admin_customer_intel_retention_approve`), causing those send attempts to
 * drop their audit trail rows while the outbound messages still sent.
 *
 * Additive and metadata-only in Postgres (no table rewrite); idempotent on
 * re-run.
 */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('messaging_audit_log'))) return;
  if (!(await knex.schema.hasColumn('messaging_audit_log', 'entry_point'))) return;
  await knex.raw('ALTER TABLE messaging_audit_log ALTER COLUMN entry_point TYPE varchar(80)');
};

exports.down = async function down() {
  // Intentionally non-mutating: shrinking entry_point back to varchar(32)
  // would either fail once 33-80 char rows exist or silently truncate audit
  // forensics.
};
