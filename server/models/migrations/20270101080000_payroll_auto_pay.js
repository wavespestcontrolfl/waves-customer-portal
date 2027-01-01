/**
 * Automatic paychecks (owner 2027-01-01), dark behind GATE_PAYROLL_AUTO_PAY; additive.
 *
 * payroll_payments.path: 'approval' (a request a second Mercury user approves) or 'direct' (the automatic send).
 * technician_id and week_start are copied from the paycheck by a trigger, so every writer has them. Rules the database keeps:
 *   - one payment with money on the way or sent per employee and pay week, across voids, redrafts and both paths;
 *   - one direct payment per employee and pay week, ever, and none when any other payment exists for that week;
 *   - a direct payment's key, amount, payee, account and paycheck never change, and claimed_at is set once.
 * claimed_at: the moment the sender took the row, before the call to Mercury. A queued direct row without it was never sent.
 *
 * payroll_auto_pay_settings: the owner's limits and the Stop flag (one row). payroll_auto_pay_weeks: the notice, its numbers
 * and the Hold flag of each pay week. payroll_recipient_oks: the owner's OK of an employee's Mercury recipient, with a
 * salted one-way hash of its bank details. No account or routing number is stored.
 */
exports.up = async function up(knex) {
  await knex.raw(`ALTER TABLE payroll_payments
    ADD COLUMN path text NOT NULL DEFAULT 'approval',
    ADD COLUMN technician_id uuid NULL REFERENCES technicians(id),
    ADD COLUMN week_start date NULL,
    ADD COLUMN claimed_at timestamptz NULL,
    ADD CONSTRAINT payroll_payments_path_check CHECK (path IN ('approval', 'direct')),
    ADD CONSTRAINT payroll_payments_direct_check CHECK (path <> 'direct'
      OR (state <> 'paper' AND mercury_request_id IS NULL AND (claimed_at IS NOT NULL OR state = 'queued')))`);
  await knex.raw(`UPDATE payroll_payments p SET technician_id = c.technician_id, week_start = c.week_start
    FROM payroll_checks c WHERE c.id = p.check_id`);
  await knex.raw('ALTER TABLE payroll_payments ALTER COLUMN technician_id SET NOT NULL, ALTER COLUMN week_start SET NOT NULL');
  await knex.raw(`CREATE UNIQUE INDEX payroll_payments_one_open_per_week ON payroll_payments (technician_id, week_start)
    WHERE state IN ('queued', 'requested', 'unknown', 'approved', 'sent')`);
  await knex.raw("CREATE UNIQUE INDEX payroll_payments_one_direct_per_week ON payroll_payments (technician_id, week_start) WHERE path = 'direct'");
  await knex.raw(`CREATE FUNCTION payroll_payments_guard() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP = 'INSERT' THEN
        SELECT technician_id, week_start INTO NEW.technician_id, NEW.week_start FROM payroll_checks WHERE id = NEW.check_id;
        IF NEW.path = 'direct' AND EXISTS (SELECT 1 FROM payroll_payments p
          WHERE p.technician_id = NEW.technician_id AND p.week_start = NEW.week_start) THEN
          RAISE EXCEPTION 'this employee already has a payment for that pay week' USING ERRCODE = '23505';
        END IF;
      ELSIF ROW(NEW.path, NEW.technician_id, NEW.week_start, NEW.check_id) IS DISTINCT FROM ROW(OLD.path, OLD.technician_id, OLD.week_start, OLD.check_id)
        OR (OLD.path = 'direct' AND (ROW(NEW.idempotency_key, NEW.amount_cents, NEW.recipient_id, NEW.account_id)
            IS DISTINCT FROM ROW(OLD.idempotency_key, OLD.amount_cents, OLD.recipient_id, OLD.account_id)
          OR (OLD.claimed_at IS NOT NULL AND NEW.claimed_at IS DISTINCT FROM OLD.claimed_at))) THEN
        RAISE EXCEPTION 'a payroll payment is fixed once it is written';
      END IF;
      RETURN NEW;
    END $$`);
  await knex.raw(`CREATE TRIGGER payroll_payments_guard BEFORE INSERT OR UPDATE ON payroll_payments
    FOR EACH ROW EXECUTE FUNCTION payroll_payments_guard()`);

  await knex.raw(`CREATE TABLE payroll_auto_pay_settings (
    id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    max_check_cents bigint NULL CHECK (max_check_cents > 0),
    max_week_cents bigint NULL CHECK (max_week_cents > 0),
    stopped_at timestamptz NULL,
    updated_by uuid NULL REFERENCES technicians(id),
    updated_at timestamptz NOT NULL DEFAULT now())`);
  await knex('payroll_auto_pay_settings').insert({ id: 1 });
  await knex.raw(`CREATE TABLE payroll_auto_pay_weeks (
    week_start date PRIMARY KEY,
    mode text NOT NULL CHECK (mode IN ('shadow', 'live')),
    run_id uuid NULL REFERENCES payroll_runs(id),
    send_until timestamptz NOT NULL,
    noticed_at timestamptz NULL,
    token text NULL,
    checks jsonb NULL,
    problems jsonb NOT NULL DEFAULT '[]',
    held_at timestamptz NULL,
    held_by uuid NULL REFERENCES technicians(id),
    released_at timestamptz NULL,
    released_by uuid NULL REFERENCES technicians(id),
    shadow_result jsonb NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (noticed_at IS NULL OR (run_id IS NOT NULL AND token IS NOT NULL AND checks IS NOT NULL)))`);
  await knex.raw(`CREATE TABLE payroll_recipient_oks (
    technician_id uuid PRIMARY KEY REFERENCES technicians(id),
    recipient_id text NOT NULL,
    fingerprint text NOT NULL,
    ok_by uuid NULL REFERENCES technicians(id),
    ok_at timestamptz NOT NULL DEFAULT now())`);
};

exports.down = async function down(knex) {
  // A payment the portal sent by itself is payroll evidence: preserve it and roll forward.
  if (await knex.schema.hasColumn('payroll_payments', 'path') && await knex('payroll_payments').where({ path: 'direct' }).first('id')) {
    throw new Error('payroll_payments holds direct payments. Preserve the schema and roll forward; do not delete them.');
  }
  for (const table of ['payroll_recipient_oks', 'payroll_auto_pay_weeks', 'payroll_auto_pay_settings']) await knex.schema.dropTableIfExists(table);
  await knex.raw('DROP TRIGGER IF EXISTS payroll_payments_guard ON payroll_payments');
  await knex.raw('DROP FUNCTION IF EXISTS payroll_payments_guard()');
  await knex.raw(`ALTER TABLE payroll_payments DROP COLUMN IF EXISTS path, DROP COLUMN IF EXISTS technician_id,
    DROP COLUMN IF EXISTS week_start, DROP COLUMN IF EXISTS claimed_at`);
};
