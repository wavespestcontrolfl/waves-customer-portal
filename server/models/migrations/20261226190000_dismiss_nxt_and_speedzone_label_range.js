/**
 * Two label ranges on file were narrower than the label (owner's rate sheet, 2026-12-26), so a rate the technician may use would be
 * flagged at the close-out:
 *  - Dismiss NXT (EPA 101563-315, 2026-04-01): St. Augustine, Bermuda and Zoysia take up to 0.344 fl oz per 1,000 sq ft (15 fl oz an
 *    acre). On file: 0.275.
 *  - SpeedZone Southern (EPA 2217-1031, 2024-08-09): from 0.7 fl oz per 1,000 sq ft. On file: 0.75.
 * Each moves only while it still holds the old value. The everyday rates stay. Recorded applications are not touched.
 *
 * down() is a documented no-op (a data correction's rollback is never destructive).
 */
const RANGES = [
  { name: 'Dismiss NXT', column: 'max_label_rate_per_1000', from: 0.275, to: 0.344 },
  { name: 'SpeedZone Southern', column: 'min_label_rate_per_1000', from: 0.75, to: 0.7 },
];

exports.up = async function up(knex) {
  for (const { name, column, from, to } of RANGES) {
    await knex('products_catalog').where({ name, [column]: from }).update({ [column]: to, updated_at: knex.fn.now() });
  }
};

// Documented no-op: see the header.
exports.down = async function down() {};

exports.RANGES = RANGES;
