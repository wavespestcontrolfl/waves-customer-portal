/**
 * Catalog row for "Dead Rodent Removal & Sanitation" (owner 2026-12-24: "$594 easy reach, $694 attic"; in a wall or
 * ceiling = custom quote). It is Dead Rodent Removal plus a light sanitation, up to 300 sq ft, in one visit.
 *
 *  - No pricing_config row: priceDeadAnimalRemoval adds the two prices staff already edit (rodent_dead_animal_removal
 *    and rodent_sanitation light), so the parts and the total cannot drift apart.
 *  - Staff-sold only: booking_enabled and public_quote_selectable are off (165 to 210 minutes, over the online limit).
 *  - Closeout, completion form and tax copy the plain removal's live rows. The tax label equals the name because
 *    TaxCalculator looks for the visit's name inside it.
 *
 * An existing row (same service_key) is left untouched. down() switches off only the service this migration added and
 * removes nothing, so a visit, estimate or invoice that already names it keeps its report form and its tax rule. Running
 * up() again switches back on only what down() switched off. The markers in internal_notes say which row that is.
 */
const KEY = 'rodent_dead_animal_sanitation';
const NAME = 'Dead Rodent Removal & Sanitation';
const ADDED = '[dead_rodent_sanitation=added]';
const ROLLED_BACK = '[dead_rodent_sanitation=rolled_back]';

const SERVICE = Object.freeze({
  service_key: KEY,
  name: NAME,
  short_name: 'Dead Rodent & Sanitation',
  description: 'Find and remove a dead rodent, clean up the droppings and nesting around it (up to 300 sq ft), disinfect, and treat the odor at its source. Priced by how hard it is to reach: easy reach, attic search, or a custom quote when it is inside a wall or ceiling.',
  category: 'rodent',
  billing_type: 'one_time',
  default_duration_minutes: 165,
  min_duration_minutes: 165,
  max_duration_minutes: 210,
  pricing_type: 'variable',
  base_price: 594,
  price_range_min: 594,
  price_range_max: 694,
  is_waveguard: false,
  is_taxable: false,
  tax_service_key: 'pest_control',
  requires_license: true,
  license_category: 'GHP',
  min_tech_skill_level: 1,
  customer_visible: true,
  booking_enabled: false,
  public_quote_selectable: false,
  is_active: true,
  is_archived: false,
  icon: '🐀',
  color: '#78716c',
  sort_order: 42,
  engine_keys: JSON.stringify([KEY]),
  requires_service_report: true,
  requires_application_log: false,
  required_photo_count: 2,
  requires_customer_signature: false,
  requires_customer_notice: false,
  closeout_requirements_source: 'dead_animal_no_application_v1',
  internal_notes: `${ADDED} Priced by priceDeadAnimalRemoval with sanitation light: removal ($199 easy reach, $299 attic) + light sanitation $395, no bundle discount; in a wall or ceiling = custom quote. Light scope only, up to 300 sq ft: for more, sell the plain removal and Rodent Sanitation separately. Staff-sold only.`,
});

const PROFILE = Object.freeze({
  service_key: KEY,
  service_name_snapshot: NAME,
  category: 'rodent',
  billing_type: 'one_time',
  completion_mode: 'service_report',
  project_type: 'rodent_sanitation',
  creates_service_record: true,
  delivery_mode: 'auto_send',
  portal_visibility: 'customer_portal',
  portal_attach_policy: 'active_portal_customer',
  followup_policy: 'none',
  active: true,
});

const TAXABILITY = Object.freeze({
  service_key: KEY,
  service_label: NAME,
  is_taxable: true,
  tax_category: 'pest_control',
  fl_statute_ref: 'FL §212.05(1)(i)1',
  residential_taxable: false,
  notes: 'Pest control family: residential not taxed, commercial taxed. Same rule as Dead Rodent Removal.',
});

async function insertMissing(knex, table, row) {
  if (!(await knex.schema.hasTable(table))) return;
  if (await knex(table).where({ service_key: KEY }).first()) return;
  const columns = await knex(table).columnInfo();
  await knex(table).insert(Object.fromEntries(Object.entries(row).filter(([column]) => column in columns)));
}

exports.ROWS = Object.freeze({ services: SERVICE, service_completion_profiles: PROFILE, service_taxability: TAXABILITY });

// Swaps one marker for the other on the row that carries it, together with the on/off switch.
async function switchOwnRow(knex, from, to, isActive) {
  if (!(await knex.schema.hasTable('services'))) return;
  const row = await knex('services').where({ service_key: KEY }).first();
  if (!String(row?.internal_notes || '').includes(from)) return;
  await knex('services').where({ service_key: KEY })
    .update({ is_active: isActive, internal_notes: row.internal_notes.replace(from, to), updated_at: knex.fn.now() });
}

exports.up = async function up(knex) {
  // Table names written out: lead-writer-registry.test.js reads them.
  await insertMissing(knex, 'services', SERVICE);
  await insertMissing(knex, 'service_completion_profiles', PROFILE);
  await insertMissing(knex, 'service_taxability', TAXABILITY);
  await switchOwnRow(knex, ROLLED_BACK, ADDED, true);
};

exports.down = (knex) => switchOwnRow(knex, ADDED, ROLLED_BACK, false);
