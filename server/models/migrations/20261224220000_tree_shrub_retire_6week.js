// Tree & Shrub, 9 visits a year: off new sales.
//
// Owner, 2026-12-24: "shoudl we remove the 9 times for tree and shurb?", then
// "sure" to "Should I take the 9-visit shrub plan off new quotes and anywhere
// else we offer it?". Replaces his 2026-07-23 upsell order. New shrub quotes are
// 6 visits; the office can also quote 4. Lawn's 9-visit plan is a different row
// (lawn_care_6week) and stays sold.
//
// Turns off phone, staff and website booking for tree_shrub_6week. The row stays
// active so saved data still resolves, and customer_visible is left alone: tracking
// and report pages join on it (20260924020000 turned it off for the quarterly row
// and a later migration had to turn it back on). The AI and MCP catalogs skip the
// row by RETIRED_SALE_SERVICE_KEYS instead. No visit or estimate is touched.

const SERVICE_KEY = 'tree_shrub_6week';
const FLAGS = ['booking_enabled', 'public_quote_selectable'];

async function setFlags(knex, value) {
  if (!(await knex.schema.hasTable('services'))) return;
  const patch = {};
  for (const flag of FLAGS) {
    if (await knex.schema.hasColumn('services', flag)) patch[flag] = value;
  }
  if (!Object.keys(patch).length) return;
  await knex('services').where({ service_key: SERVICE_KEY }).update({ ...patch, updated_at: knex.fn.now() });
}

exports.up = (knex) => setFlags(knex, false);
exports.SERVICE_KEY = SERVICE_KEY;
exports.down = (knex) => setFlags(knex, true);
