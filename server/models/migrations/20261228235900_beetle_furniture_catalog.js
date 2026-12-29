/**
 * Catalog row for "Powderpost Beetle Furniture Treatment Service": furniture sent to an outside chamber (cost x 1.25).
 * It was booked on the `powderpost_beetle` row, so a booked visit could not say whether it was a heat job at the home. That
 * row is now heat only, and heat prep, paperwork and the technician card can key on it.
 *
 *  - No engine_keys: the engine line names this row by its catalogServiceKey, and the engine key stays on the heat row alone.
 *  - The visit is a one hour stop (POWDERPOST_BEETLE.furnitureOnSiteMinutes), not the 10 hour heat default.
 *  - Everything else copies the heat row (20261228235500): staff-sold only, same license, completion form and tax rule.
 *
 * An existing row (same service_key) is left untouched. down() switches off only the service this migration added and removes
 * nothing. Running up() again switches back on only what down() switched off. The markers in internal_notes say which.
 */
const KEY = 'powderpost_beetle_furniture';
const NAME = 'Powderpost Beetle Furniture Treatment Service';
const ADDED = '[powderpost_beetle_furniture=added]';
const ROLLED_BACK = '[powderpost_beetle_furniture=rolled_back]';

const SERVICE = Object.freeze({
  service_key: KEY,
  name: NAME,
  short_name: 'Beetle Furniture',
  description: 'Furniture with powderpost beetles, treated at an outside chamber. Heat treatment at the home is the Powderpost Beetle Treatment Service.',
  category: 'termite',
  billing_type: 'one_time',
  default_duration_minutes: 60,
  min_duration_minutes: 60,
  max_duration_minutes: 60,
  pricing_type: 'variable',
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
  requires_service_report: true,
  requires_application_log: false,
  required_photo_count: 2,
  requires_customer_signature: false,
  requires_customer_notice: false,
  internal_notes: `${ADDED} Priced by pricePowderpostBeetle from the outside chamber's cost. Staff-sold only.`,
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
  notes: 'Pest control family: residential not taxed, commercial taxed. Same rule as powderpost_beetle.',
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
