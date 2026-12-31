/**
 * Catalog row for "Powderpost Beetle Treatment Service" (owner 2026-12-28): heat for finished trim and raised wood floors
 * ($1,295 to $1,695 by size, up to 600 sq ft) and furniture sent to an outside chamber (cost x 1.25).
 *
 *  - No pricing_config row: the numbers are code constants (BED_BUG.newPrices, POWDERPOST_BEETLE), so an edit never moves a sent quote.
 *  - Bare wood is not this service: it is sold as Bora-Care.
 *  - Staff-sold only: booking_enabled and public_quote_selectable are off (a heat job is 10 hours on site).
 *  - License category is termite: Florida counts these beetles as wood-destroying organisms (s. 482.021(30)).
 *  - Completion form copies the Bora-Care row. Tax copies the other pest control rows.
 *
 * An existing row (same service_key) is left untouched. down() switches off only the service this migration added and
 * removes nothing, so a visit, estimate or invoice that already names it keeps its report form and its tax rule. Running
 * up() again switches back on only what down() switched off. The markers in internal_notes say which row that is.
 */
const KEY = 'powderpost_beetle';
const NAME = 'Powderpost Beetle Treatment Service';
const ADDED = '[powderpost_beetle=added]';
const ROLLED_BACK = '[powderpost_beetle=rolled_back]';

const SERVICE = Object.freeze({
  service_key: KEY,
  name: NAME,
  short_name: 'Powderpost Beetle',
  description: 'Heat treatment of finished trim, built-ins or a raised wood floor, or furniture treated at an outside chamber. Bare wood is sold as Bora-Care.',
  category: 'termite',
  billing_type: 'one_time',
  default_duration_minutes: 600,
  min_duration_minutes: 60,
  max_duration_minutes: 600,
  pricing_type: 'variable',
  base_price: 1295,
  price_range_min: 1295,
  price_range_max: 1695,
  is_waveguard: false,
  is_taxable: false,
  tax_service_key: 'pest_control',
  requires_license: true,
  license_category: 'Termite/WDO',
  min_tech_skill_level: 2,
  customer_visible: true,
  booking_enabled: false,
  public_quote_selectable: false,
  is_active: true,
  is_archived: false,
  icon: '🪵',
  color: '#78716c',
  sort_order: 43,
  engine_keys: JSON.stringify([KEY]),
  requires_service_report: true,
  requires_application_log: false,
  required_photo_count: 2,
  requires_customer_signature: false,
  requires_customer_notice: false,
  internal_notes: `${ADDED} Priced by pricePowderpostBeetle. Heat prices are held until the owner reviews them. Staff-sold only.`,
});

const PROFILE = Object.freeze({
  service_key: KEY,
  service_name_snapshot: NAME,
  category: 'termite',
  billing_type: 'one_time',
  completion_mode: 'service_report',
  project_type: null,
  creates_service_record: true,
  delivery_mode: 'auto_send',
  portal_visibility: 'token_only',
  portal_attach_policy: 'recurring_customer',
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
  notes: 'Pest control family: residential not taxed, commercial taxed. Same rule as termite work.',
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
