'use strict';

/**
 * PR 1B — Technician Employment Periods & Post-Exit Commission Cutoff (Offer Letter v6/v7, owner 2026-12-18 "ok do your picks"):
 * Payments collected after a technician's last day of employment (or during an inactive separation gap
 * between employment periods) do not earn origination commission.
 *
 *   technicians.employment_ended_on     Nullable ET separation date mirrored from the latest closed period.
 *   technician_employment_periods       Authoritative active/closed [started_on, ended_on] intervals per technician,
 *                                       preserving historical separation gaps across rehires and allowing at most
 *                                       one open period per technician.
 *
 * Additive only; pushed migrations are frozen.
 */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('technicians', 'employment_ended_on'))) {
    await knex.schema.alterTable('technicians', (t) => {
      t.date('employment_ended_on').nullable();
    });
  }

  if (!(await knex.schema.hasTable('technician_employment_periods'))) {
    await knex.schema.createTable('technician_employment_periods', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('technician_id').notNullable().references('id').inTable('technicians').onDelete('CASCADE');
      t.date('started_on').notNullable();
      t.date('ended_on').nullable();
      t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      t.index(['technician_id', 'started_on'], 'tech_employment_periods_tech_start_idx');
    });
    await knex.raw(`ALTER TABLE technician_employment_periods
      ADD CONSTRAINT tech_employment_periods_range_check CHECK (ended_on IS NULL OR ended_on >= started_on)`);
    await knex.raw(`CREATE UNIQUE INDEX tech_employment_periods_one_open_uq
      ON technician_employment_periods (technician_id) WHERE ended_on IS NULL`);

    // Backfill active staff with one open period starting at hire_date (or created_at ET).
    await knex.raw(`
      INSERT INTO technician_employment_periods (technician_id, started_on, ended_on)
      SELECT id,
             COALESCE(hire_date, (created_at AT TIME ZONE 'America/New_York')::date),
             NULL
        FROM technicians
       WHERE COALESCE(employment_status, CASE WHEN active THEN 'active' ELSE 'inactive' END) = 'active'
    `);

    // Backfill inactive staff ONLY from verified owner-recorded separation dates (paid_week_minimum_last_day).
    // Never synthesize separation dates from updated_at (profile edits can happen months after exit); inactive
    // staff without a verified separation date stay fail-closed ($0 commission) until an admin sets employmentEndedOn.
    await knex.raw(`
      WITH closed AS (
        SELECT id,
               LEAST(
                 COALESCE(hire_date, (created_at AT TIME ZONE 'America/New_York')::date, paid_week_minimum_last_day),
                 paid_week_minimum_last_day
               ) AS start_d,
               paid_week_minimum_last_day AS end_d
          FROM technicians
         WHERE COALESCE(employment_status, CASE WHEN active THEN 'active' ELSE 'inactive' END) = 'inactive'
           AND paid_week_minimum_last_day IS NOT NULL
      ),
      ins AS (
        INSERT INTO technician_employment_periods (technician_id, started_on, ended_on)
        SELECT id, start_d, end_d FROM closed
        RETURNING technician_id, ended_on
      )
      UPDATE technicians t
         SET employment_ended_on = ins.ended_on
        FROM ins
       WHERE t.id = ins.technician_id
         AND t.employment_ended_on IS NULL
    `);
  }

  if (!(await knex.schema.hasTable('estimate_deposit_allocations'))) {
    await knex.schema.createTable('estimate_deposit_allocations', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('deposit_id').notNullable().references('id').inTable('estimate_deposits').onDelete('CASCADE');
      t.uuid('estimate_id').notNullable();
      t.uuid('invoice_id').notNullable().references('id').inTable('invoices').onDelete('CASCADE');
      t.integer('allocated_cents').notNullable();
      t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      t.index(['estimate_id', 'invoice_id'], 'est_dep_alloc_est_inv_idx');
      t.index(['invoice_id'], 'est_dep_alloc_inv_idx');
      t.index(['deposit_id'], 'est_dep_alloc_dep_idx');
    });
    await knex.raw(`ALTER TABLE estimate_deposit_allocations
      ADD CONSTRAINT est_dep_alloc_positive_check CHECK (allocated_cents > 0)`);
  }
};

exports.down = async function down(knex) {
  const hasAlloc = await knex.schema.hasTable('estimate_deposit_allocations');
  if (hasAlloc && await knex('estimate_deposit_allocations').first('id')) {
    throw new Error('estimate_deposit_allocations holds deposit-to-invoice history. Roll forward; do not drop it.');
  }
  const hasPeriods = await knex.schema.hasTable('technician_employment_periods');
  if (hasPeriods && await knex('technician_employment_periods').first('id')) {
    throw new Error('technician_employment_periods holds employment interval history. Roll forward; do not drop it.');
  }
  const hasCol = await knex.schema.hasColumn('technicians', 'employment_ended_on');
  if (hasCol && await knex('technicians').whereNotNull('employment_ended_on').first('id')) {
    throw new Error('technicians.employment_ended_on holds separation dates. Roll forward; do not drop it.');
  }
  if (hasAlloc) await knex.schema.dropTableIfExists('estimate_deposit_allocations');
  if (hasPeriods) await knex.schema.dropTableIfExists('technician_employment_periods');
  if (hasCol) {
    await knex.schema.alterTable('technicians', (t) => {
      t.dropColumn('employment_ended_on');
    });
  }
};
