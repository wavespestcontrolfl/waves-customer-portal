/**
 * Three fixes to 20270101090000, which is pushed and frozen.
 *
 * 1. Fire ant mounds: the label's drench is 1 fl oz of LESCO Crosscheck Plus on each mound, in 1 gal up to 12 in across and in 2 gal
 *    above. The ounces go by the mound, never by the gallon: each live v13 Crosscheck row gets flOzPerMound in place of flOzPerGal.
 * 2. Dylox 420 SL: a database where 20270101090000 had to add the catalog row has no report words, so its same-day watering rule
 *    would not reach the customer. Such a row takes production's own words and approval (read 2027-01-01). Production already holds
 *    them: a row with any report words, or approved, is left as it is.
 * 3. The May visit's report title still named Tetrino. The owner's words replace it (2027-01-01), only where it reads exactly so.
 *
 * down() puts the gates and the title back and leaves the catalog.
 */
const { V13_VERSION } = require('./20261005120000_lawn_protocol_v13_staged');
const { DYLOX, CROSSCHECK, MOUNDS_TRIGGER, CRICKETS_TRIGGER } = require('./20270101090000_lawn_v13_liquid_bug_list');

const TABLES = ['products_catalog', 'lawn_protocols', 'lawn_protocol_windows', 'lawn_protocol_products'];
const MAY_TITLE = ['May Tetrino on Sunny Turf (hose)', 'May feeding and spot care'];
const REPORT_WORDS = {
  service_report_summary: 'An insecticide applied per its label to control the documented insect activity while minimizing impact on surrounding areas.',
  customer_precaution_summary: 'Per the product label: keep people and pets off treated areas until sprays have dried.',
  reentry_summary: 'Stay off treated areas until the application has dried.',
};

async function hasAll(knex) {
  for (const table of TABLES) if (!(await knex.schema.hasTable(table))) return false;
  return true;
}

async function rewriteGates(knex, change) {
  const rows = await knex('lawn_protocol_products as p').join('lawn_protocol_windows as w', 'w.id', 'p.lawn_protocol_window_id').join('lawn_protocols as l', 'l.id', 'w.lawn_protocol_id')
    .where({ 'l.version': V13_VERSION, 'p.product_name': CROSSCHECK }).whereRaw("p.gates->>'trigger' in (?, ?)", [MOUNDS_TRIGGER, CRICKETS_TRIGGER]).select('p.id', 'p.gates');
  for (const { id, gates } of rows) {
    await knex('lawn_protocol_products').where({ id }).update({ gates: JSON.stringify(change(gates)), updated_at: knex.fn.now() });
  }
}

async function retitleMay(knex, from, to) {
  await knex('lawn_protocol_windows').where({ month: 5 }).whereIn('lawn_protocol_id', knex('lawn_protocols').where({ version: V13_VERSION }).select('id'))
    .whereRaw("service_report_context->>'title' = ?", [from])
    .update({ service_report_context: knex.raw("jsonb_set(service_report_context, '{title}', to_jsonb(?::text))", [to]), updated_at: knex.fn.now() });
}

exports.up = async function up(knex) {
  if (!(await hasAll(knex))) return;
  await rewriteGates(knex, ({ flOzPerGal: _perGallon, ...gates }) => ({ ...gates, flOzPerMound: 1 }));
  await retitleMay(knex, ...MAY_TITLE);
  await knex('products_catalog').where({ name: DYLOX, approved_for_service_report: false }).whereNull('service_report_summary').whereNull('customer_precaution_summary').whereNull('reentry_summary')
    .update({ ...REPORT_WORDS, approved_for_service_report: true, updated_at: knex.fn.now() });
};

exports.down = async function down(knex) {
  if (!(await hasAll(knex))) return;
  await rewriteGates(knex, ({ flOzPerMound: _perMound, ...gates }) => (gates.trigger === MOUNDS_TRIGGER ? { ...gates, flOzPerGal: 1 } : gates));
  await retitleMay(knex, MAY_TITLE[1], MAY_TITLE[0]);
};
