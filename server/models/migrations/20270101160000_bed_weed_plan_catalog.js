/**
 * Bed Weed Control, the plan: its service list row (owner 2027-01-01, his own service: 6 visits a year, one every two months).
 *
 * Tax, license, routing group, icon and color are copied from the one-time bed job's row, so the two can never disagree.
 * Online booking and the public quote leave it off: it is sold on an estimate, and GATE_BED_WEEDS decides whether one can be
 * made. It is not a WaveGuard tier service. Each visit gets the standard recurring Service Report.
 *
 * An existing row with the key is left alone. down() removes only what up() marked, and keeps the row, switched off, once a
 * visit points at it.
 */
const KEY = 'bed_weed_control';
const ONE_TIME_KEY = 'area_addon_bed_pre_emergent';
const MARKER = '[20270101160000: added]';

const PLAN = {
  service_key: KEY,
  name: 'Bed Weed Control',
  short_name: 'Bed Weeds',
  description: 'Weed control for landscape beds, 6 visits a year: spray the weeds that are up, and granules on 3 visits that stop new ones. Priced by bed size.',
  billing_type: 'recurring',
  frequency: 'bimonthly',
  visits_per_year: 6,
  default_duration_minutes: 30,
  min_duration_minutes: 15,
  max_duration_minutes: 60,
  base_price: 79,
  price_range_min: 79,
  price_range_max: 119,
  is_waveguard: false,
  customer_visible: true,
  booking_enabled: false,
  public_quote_selectable: false,
  is_active: true,
  is_archived: false,
  sort_order: 55,
  internal_notes: `${MARKER} Sold on an estimate only. Prices live in pricing_config (area_addon_pricing).`,
};

const PROFILE = {
  service_key: KEY,
  service_name_snapshot: PLAN.name,
  billing_type: 'recurring',
  completion_mode: 'service_report',
  project_type: null,
  creates_service_record: true,
  delivery_mode: 'auto_send',
  portal_visibility: 'customer_portal',
  portal_attach_policy: 'active_portal_customer',
  followup_policy: 'none',
  default_followup_days: null,
  active: true,
  notes: MARKER,
};

const withoutIdentity = ({ id, created_at, updated_at, ...row }) => row;

async function insertOnce(knex, table, row) {
  if (!(await knex.schema.hasTable(table))) return;
  if (await knex(table).where({ service_key: KEY }).first()) return;
  await knex(table).insert(row);
}

exports.up = async function up(knex) {
  const oneTime = await knex('services').where({ service_key: ONE_TIME_KEY }).first();
  if (!oneTime) {
    console.warn(`[bed-weed-plan-catalog] no ${ONE_TIME_KEY} row to copy - skipping`);
    return;
  }
  await insertOnce(knex, 'services', { ...withoutIdentity(oneTime), ...PLAN, engine_keys: JSON.stringify([KEY]) });
  await insertOnce(knex, 'service_completion_profiles', { ...PROFILE, category: oneTime.category });
  const tax = await knex('service_taxability').where({ service_key: ONE_TIME_KEY }).first();
  if (tax) await insertOnce(knex, 'service_taxability', { ...withoutIdentity(tax), service_key: KEY, service_label: PLAN.name, notes: `${MARKER} Same as the one-time bed job.` });
  await insertOnce(knex, 'service_discount_rules', {
    service_key: KEY,
    tier_qualifier: false,
    exclude_from_pct_discount: true,
    notes: `${MARKER} Its WaveGuard tier discount is already in its price, never below $79 a visit. It does not count toward a tier.`,
  });
};

exports.down = async function down(knex) {
  const row = await knex('services').where({ service_key: KEY }).where('internal_notes', 'like', `${MARKER}%`).first();
  if (!row) return;
  const used = await knex('scheduled_services').where({ service_id: row.id }).first('id');
  if (used) {
    await knex('services').where({ id: row.id }).update({ is_active: false });
    return;
  }
  for (const table of ['service_completion_profiles', 'service_taxability', 'service_discount_rules']) {
    await knex(table).where({ service_key: KEY }).where('notes', 'like', `${MARKER}%`).del();
  }
  await knex('services').where({ id: row.id }).del();
};
