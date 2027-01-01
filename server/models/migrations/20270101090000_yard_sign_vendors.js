/**
 * Three yard sign printers in Inventory (owner 2027-01-01: "just use Great Lakes", with A.G.E. Graphics and RND Signs as a
 * reference point). Names and websites only: their quotes and contacts stay out of the code.
 *
 * A vendor already there, in any letter case, keeps every value it has. Codes are in .claude/vendor-codes.md. Production also has
 * vendors added by hand, so a code another vendor already holds is left off and logged, never a reason to stop a deploy.
 * down() is a no-op: saved prices can point at the rows by then.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20270101090000_yard_sign_vendors';
const NOTES = 'Yard signs with stakes, printed to order. No price scan.';
const VENDORS = [
  { name: 'Great Lakes Marking Products', code: 33, website: 'https://www.greatlakesmarkingproducts.com' },
  { name: 'A.G.E. Graphics', code: 34, website: 'https://www.agegraphics.com' },
  { name: 'RND Signs', code: 35, website: 'https://www.rndsigns.com' },
];

async function addVendor(knex, { name, code, website }) {
  if (await knex('vendors').whereRaw('LOWER(name) = LOWER(?)', [name]).first('id')) return;
  const holder = await knex('vendors').where({ code }).first('name');
  if (holder) console.warn(`[${MIGRATION}] code ${code} is held by "${holder.name}": ${name} is added without a code`);
  const given = holder ? null : code;
  const [row] = await knex('vendors').insert({
    name, code: given, website, notes: NOTES, type: 'online', active: true, price_scraping_enabled: false, scraping_priority: 'skip',
  }).returning('id');
  await recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}:vendor_added`, resource_type: 'vendor', resource_id: String(row.id),
    metadata: { migration: MIGRATION, name, code: given }, critical: true, trx: knex,
  });
}

exports.up = async function up(knex) {
  for (const table of ['vendors', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  for (const vendor of VENDORS) await addVendor(knex, vendor);
};

exports.down = async function down() {};
