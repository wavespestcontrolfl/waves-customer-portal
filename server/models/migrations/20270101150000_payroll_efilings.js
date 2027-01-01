/**
 * Payroll tax returns the portal files itself (owner 2027-01-01: "I want it fully autonomous", "Keep in the portal"), dark
 * behind GATE_PAYROLL_EFILE; additive. One row per form, period and mode ('test' goes to the e-file service's test site and
 * never touches the tax calendar). `summary` holds the totals of the notice in cents; no name, tax ID, PIN or bank number.
 *   notice: shown to the owner (noticed_on), or waiting to be. held: the owner stopped it. sending: claimed; what the
 *   service holds is asked before anything is sent again. transmitted, accepted, rejected: as the service reports.
 */
exports.up = async function up(knex) {
  await knex.raw(`CREATE TABLE payroll_efilings (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    form text NOT NULL CHECK (form IN ('941')),
    period text NOT NULL CHECK (period ~ '^[0-9]{4}-Q[1-4]$'),
    mode text NOT NULL CHECK (mode IN ('test', 'live')),
    status text NOT NULL DEFAULT 'notice' CHECK (status IN ('notice', 'held', 'sending', 'transmitted', 'accepted', 'rejected')),
    digest text NOT NULL,
    summary jsonb NOT NULL,
    noticed_on date NULL,
    submission_id text NULL,
    record_id text NULL,
    error_codes text NULL,
    transmitted_on date NULL,
    settled_at timestamptz NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (form, period, mode),
    CHECK ((submission_id IS NULL) = (record_id IS NULL)),
    CHECK (status NOT IN ('transmitted', 'accepted') OR (record_id IS NOT NULL AND transmitted_on IS NOT NULL)))`);
};

exports.down = async function down(knex) {
  // A return sent to the IRS is tax evidence: preserve it and roll forward.
  if (await knex('payroll_efilings').where({ mode: 'live' }).whereIn('status', ['sending', 'transmitted', 'accepted']).first('id')) {
    throw new Error('payroll_efilings holds returns sent to the IRS. Preserve the table and roll forward.');
  }
  await knex.schema.dropTableIfExists('payroll_efilings');
};
