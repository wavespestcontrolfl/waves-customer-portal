/**
 * Server-side single-device revocation list for staff access and refresh JWTs.
 *
 * `POST /api/admin/auth/logout-all` (and password / MFA changes) revoke every
 * session by bumping `technicians.auth_token_version`. Ordinary single-device
 * `POST /api/admin/auth/logout` needs to invalidate only the signing-out
 * device's tokens without kicking out the staff member's other devices.
 *
 * Each staff access/refresh token carries a `jti` UUID; logout inserts it here
 * until its natural `expires_at`, and auth middlewares reject any token whose
 * `jti` appears in this table. Expired rows are pruned opportunistically.
 */

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('staff_revoked_tokens'))) {
    await knex.schema.createTable('staff_revoked_tokens', (t) => {
      t.string('jti', 64).primary();
      t.uuid('technician_id').notNullable().references('id').inTable('technicians').onDelete('CASCADE');
      t.timestamp('revoked_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      t.timestamp('expires_at', { useTz: true }).notNullable();
      t.index(['expires_at'], 'idx_staff_revoked_tokens_expires_at');
      t.index(['technician_id'], 'idx_staff_revoked_tokens_technician_id');
    });
  }
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('staff_revoked_tokens');
};
