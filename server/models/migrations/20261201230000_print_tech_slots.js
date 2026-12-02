'use strict';

/**
 * Reusable print technician slots for commission attribution (owner 2026-12-01, "build slots").
 *
 * 1. Seeds `door_hanger` and `tech_badge` offline rows in `lead_sources` (insert-if-absent by
 *    source_type, matching 20261124150000_print_lead_sources.js without editing that frozen file).
 * 2. Extends `estimates.sold_by_source` CHECK constraints with `'print'` (requires a seller,
 *    links the lead via `sold_by_lead_id`). Replaces the constraints of 20261109130100_sold_by_creator.js.
 * 3. Creates `print_tech_slots` (seeded with `tech2` / W2 and `tech3` / W3) and
 *    `print_tech_slot_assignments` (date-scoped effective_from history per slot; NULL technician_id
 *    vacates a seat from that date forward, eliminating overlapping date ranges by construction).
 *
 * down() refuses when any estimate uses sold_by_source = 'print' or any slot assignment exists
 * so a rollback can never silently drop owner-recorded commission or seat history.
 */
const STAMP = '20261201230000_print_tech_slots';

const SEED_LEAD_SOURCES = [
  {
    name: 'Door hanger',
    source_type: 'door_hanger',
    channel: 'offline',
    landing_page_url: 'https://www.wavespestcontrol.com/quote/?utm_source=door_hanger',
    notes: 'QR code on the Waves door hanger (or per-slot hanger sticker). Link tag utm_source=door_hanger.',
  },
  {
    name: 'Tech badge',
    source_type: 'tech_badge',
    channel: 'offline',
    landing_page_url: 'https://www.wavespestcontrol.com/quote/?utm_source=tech_badge',
    notes: 'Quote QR code on a technician lanyard badge. Link tag utm_source=tech_badge.',
  },
];

const SEED_SLOTS = [
  { slot_code: 'tech2', label: 'Tech 2', mention_code: 'W2' },
  { slot_code: 'tech3', label: 'Tech 3', mention_code: 'W3' },
];

const OLD_SOURCE = "sold_by_source IS NULL OR sold_by_source IN ('flag', 'office', 'cleared', 'creator')";
const NEW_SOURCE = "sold_by_source IS NULL OR sold_by_source IN ('flag', 'office', 'cleared', 'creator', 'print')";

const SHAPE = (withPrint) => `CASE sold_by_source
      WHEN 'flag' THEN sold_by_technician_id IS NOT NULL
      WHEN 'office' THEN sold_by_technician_id IS NOT NULL
      WHEN 'creator' THEN sold_by_technician_id IS NOT NULL${withPrint ? `
      WHEN 'print' THEN sold_by_technician_id IS NOT NULL` : ''}
      WHEN 'cleared' THEN sold_by_technician_id IS NULL
      ELSE sold_by_technician_id IS NULL AND sold_by_lead_id IS NULL
    END`;

const swapSoldByChecks = (knex, source, shape) => knex.raw(`ALTER TABLE estimates
    DROP CONSTRAINT IF EXISTS estimates_sold_by_shape_check,
    DROP CONSTRAINT IF EXISTS estimates_sold_by_source_check,
    ADD CONSTRAINT estimates_sold_by_source_check CHECK (${source}),
    ADD CONSTRAINT estimates_sold_by_shape_check CHECK (${shape})`);

exports.up = async function up(knex) {
  const hasAudit = await knex.schema.hasTable('audit_log');

  if (await knex.schema.hasTable('lead_sources')) {
    for (const row of SEED_LEAD_SOURCES) {
      const existing = await knex('lead_sources').where({ source_type: row.source_type }).first();
      if (existing) continue;
      const [inserted] = await knex('lead_sources').insert({
        ...row,
        cost_type: 'free',
        monthly_cost: 0,
        is_active: true,
      }).returning(['id', 'name']);
      if (hasAudit && inserted && inserted.id) {
        await require('../../services/audit-log').recordAuditEvent({
          actor_type: 'system',
          action: 'lead_sources.seeded',
          resource_type: 'lead_sources',
          resource_id: inserted.id,
          metadata: {
            source_type: row.source_type,
            name: inserted.name || row.name,
            migration: STAMP,
            reason: 'Reusable tech-slot print pieces (owner 2026-12-01): door hanger, tech badge',
          },
          trx: knex,
          critical: true,
        });
      }
    }
  }

  if (await knex.schema.hasTable('estimates') && await knex.schema.hasColumn('estimates', 'sold_by_source')) {
    await swapSoldByChecks(knex, NEW_SOURCE, SHAPE(true));
  }

  if (!(await knex.schema.hasTable('print_tech_slots'))) {
    await knex.schema.createTable('print_tech_slots', (t) => {
      t.string('slot_code', 32).primary();
      t.string('label', 64).notNullable();
      t.string('mention_code', 16).notNullable().unique();
      t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    });
    await knex.raw("ALTER TABLE print_tech_slots ADD CONSTRAINT print_tech_slots_code_check CHECK (slot_code ~ '^[a-z][a-z0-9_-]{1,30}$')");
  }

  for (const slot of SEED_SLOTS) {
    await knex('print_tech_slots').insert(slot).onConflict('slot_code').ignore();
  }

  if (!(await knex.schema.hasTable('print_tech_slot_assignments'))) {
    const hasTechnicians = await knex.schema.hasTable('technicians');
    await knex.schema.createTable('print_tech_slot_assignments', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.string('slot_code', 32).notNullable().references('slot_code').inTable('print_tech_slots').onDelete('RESTRICT');
      t.date('effective_from').notNullable();
      if (hasTechnicians) {
        t.uuid('technician_id').nullable().references('id').inTable('technicians').onDelete('RESTRICT');
        t.uuid('assigned_by').nullable().references('id').inTable('technicians').onDelete('SET NULL');
      } else {
        t.uuid('technician_id').nullable();
        t.uuid('assigned_by').nullable();
      }
      t.string('note', 200).nullable();
      t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      t.unique(['slot_code', 'effective_from'], { indexName: 'uq_print_tech_slot_assignments_slot_date' });
    });
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasTable('estimates') && await knex.schema.hasColumn('estimates', 'sold_by_source')) {
    const { rows } = await knex.raw("SELECT count(*)::int AS n FROM estimates WHERE sold_by_source = 'print'");
    if (rows[0].n > 0) {
      throw new Error(`Cannot roll back: ${rows[0].n} estimate(s) have Sold by = print. Clear or reassign them first.`);
    }
  }
  if (await knex.schema.hasTable('print_tech_slot_assignments')) {
    const { rows } = await knex.raw('SELECT count(*)::int AS n FROM print_tech_slot_assignments');
    if (rows[0].n > 0) {
      throw new Error(`Cannot roll back: ${rows[0].n} print tech slot assignment(s) exist. Remove them first.`);
    }
  }

  await knex.schema.dropTableIfExists('print_tech_slot_assignments');
  await knex.schema.dropTableIfExists('print_tech_slots');

  if (await knex.schema.hasTable('estimates') && await knex.schema.hasColumn('estimates', 'sold_by_source')) {
    await swapSoldByChecks(knex, OLD_SOURCE, SHAPE(false));
  }
  // Seeded lead_sources rows stay intact (same non-destructive rule as 20261124150000_print_lead_sources.js).
};
