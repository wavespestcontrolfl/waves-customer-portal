/**
 * estimates.sold_by_source gets the value 'scan' (owner 2026-12-21, "build all"): a new neighbor scanned a
 * technician's Quote QR code and the estimate was made from that lead (services/walkup-scan-credit.js). Same shape
 * rule as the other technician sources. No row changes.
 *
 * down restores the two CHECKs and refuses while a 'scan' row exists.
 */
const withScan = (on) => (on ? ", 'scan'" : '');
const SOURCE = (on) => `sold_by_source IS NULL OR sold_by_source IN ('flag', 'office', 'cleared', 'creator', 'print'${withScan(on)})`;
const SHAPE = (on) => `CASE
      WHEN sold_by_source IN ('flag', 'office', 'creator', 'print'${withScan(on)}) THEN sold_by_technician_id IS NOT NULL
      WHEN sold_by_source = 'cleared' THEN sold_by_technician_id IS NULL
      ELSE sold_by_technician_id IS NULL AND sold_by_lead_id IS NULL
    END`;

const swap = (knex, on) => knex.raw(`ALTER TABLE estimates
    DROP CONSTRAINT IF EXISTS estimates_sold_by_shape_check,
    DROP CONSTRAINT IF EXISTS estimates_sold_by_source_check,
    ADD CONSTRAINT estimates_sold_by_source_check CHECK (${SOURCE(on)}),
    ADD CONSTRAINT estimates_sold_by_shape_check CHECK (${SHAPE(on)})`);

const ready = async (knex) => (await knex.schema.hasTable('estimates')) && knex.schema.hasColumn('estimates', 'sold_by_source');

exports.up = async function up(knex) {
  if (await ready(knex)) await swap(knex, true);
};

exports.down = async function down(knex) {
  if (!(await ready(knex))) return;
  const { rows } = await knex.raw("SELECT count(*)::int AS n FROM estimates WHERE sold_by_source = 'scan'");
  if (rows[0].n > 0) throw new Error(`Cannot roll back: ${rows[0].n} estimate(s) have Sold by = scan. Clear or reassign them first.`);
  await swap(knex, false);
};
