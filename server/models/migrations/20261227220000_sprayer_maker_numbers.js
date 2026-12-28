/**
 * Maker and dealer numbers for the sprayers, pumps, guns and tips we have (owner 2026-12-27: "sprayer metrics need to be uploaded within the portal").
 * Reference only: no mix, carrier rate or calibration reads `equipment.specs`.
 *
 * Sources: B&G sprayer manual rev 5/10 (flow at 20 psi); FlowZone Typhoon 2.5 and 3 data sheets; Airofog ULV manual; Udor KAPPA-55 data
 * sheets; Honda GX160 spec page; TeeJet Catalog 52 page 173 (25670-1.5, pressure at the nozzle); Green Garde JD9 sheet. Dealers only: Udor
 * KAPPA-18 HP (Dultmeier), LESCO guns and tips (Sprayer Depot, Sprinkler Supply Store), JD9 pressure (Dultmeier), Pulmic wand (Mallow Tools).
 * Left out because no source gave them: Mister Duster and MAG1 flow, each FlowZone nozzle, the B&G crack-and-crevice straw.
 *
 * A number someone already entered stays. Anything not listed is logged and skipped. down() is a no-op: the audit rows hold the old values.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261227220000_sprayer_maker_numbers';
const FLOWZONE = { tank_capacity_gal: 4, max_psi: 115, max_flow: '1.12 gal/min with no nozzle', battery_run_time: 'Over 2 hours on high' };
const LESCO_GUN = 'LESCO Lawn Spray Gun';

const SPECS = [
  { like: 'B&G 1 gal sprayer N124-S', specs: {
    tank_capacity_gal: 1, max_psi: 50, coarse_fan: '14.1 oz/min, 9 min a tank', large_pin_stream: '8.9 oz/min, 14 min a tank',
    fine_fan: '6.4 oz/min, 20 min a tank', small_pin_stream: '4.5 oz/min, 28 min a tank', flow_measured_at_psi: 20,
  } },
  { like: 'FlowZone Typhoon 2.5%', specs: { ...FLOWZONE, nozzles: ['cone', 'pin stream', '25 degree fan'] } },
  { like: 'FlowZone Typhoon 3%', specs: { ...FLOWZONE, nozzles: ['cone', 'pin stream', '45 degree fan'] } },
  { like: 'Airofog ULV 120 Flex%', specs: { tank_capacity_gal: 1, flow: '1.4 to 13.5 oz/min', power: '120 V, 700 W' } },
  { like: 'Udor KAPPA-55/GR5%', specs: { max_flow: '15 gal/min', engine_oil: '0.61 qt', gas_tank: '3.3 qt' } },
  { like: 'Udor KAPPA-18/12%', specs: { max_flow: '4.2 gal/min', max_psi: 150 } },
  { like: LESCO_GUN, specs: { max_psi: 200 } },
  { like: 'LESCO MAG1%', specs: { max_psi: 800 } },
  { like: 'Green Garde JD9%', specs: { max_psi: 1000, flow: '3 to 8 gal/min with the large tip' } },
  { like: 'Pulmic 16.4 ft%', specs: { max_psi: 72 } },
  { like: 'LESCO yellow 2 gpm lawn gun tip', specs: { rated_flow: '2 gal/min', tested_on_our_rig: false, fits: LESCO_GUN } },
  { like: 'LESCO green 3 gpm lawn gun tip', specs: { rated_flow: '3 gal/min', tested_on_our_rig: false, fits: LESCO_GUN } },
  { like: 'TeeJet gray lawn gun tip', specs: {
    flow_at_2_psi: '1.4 gal/min', flow_at_4_psi: '1.9 gal/min', flow_at_10_psi: '2.9 gal/min', flow_at_20_psi: '4 gal/min', tested_on_our_rig: false, fits: LESCO_GUN,
  } },
];
// The same fact under another key: a row that has one does not get the other.
const SAME_FACT = { tank_capacity_gal: 'tank', max_psi: 'pressure_rating_psi' };

// The owner read the part number stamped on the gray tip: TeeJet's, not LESCO's.
const GRAY = { before: 'LESCO gray lawn gun tip', after: { name: 'TeeJet gray lawn gun tip', make: 'TeeJet', model: '25670-1.5' } };
const PUMP_NOTE = { before: '7 GPM @ 580 PSI max.', after: '15 GPM max. The PSI limit is 350 or 560, by which regulator is fitted.' };
const BG_TIP = {
  name: 'B&G four-way tip', make: 'B&G', model: '5800', category: 'tool', status: 'active', current_hours: null, condition_rating: null, depreciation_method: null,
  notes: 'The brass tip on the B&G 1 gal sprayer.', specs: JSON.stringify({ fits: 'B&G 1 gal sprayer N124-S' }),
};

const audit = (knex, step, id, metadata) => recordAuditEvent({
  actor_type: 'system', action: `migration:${MIGRATION}:${step}`, resource_type: 'equipment', resource_id: String(id), metadata, critical: true, trx: knex,
});

async function change(knex, step, row, patch) {
  await knex('equipment').where({ id: row.id }).update({ ...patch, updated_at: knex.fn.now() });
  await audit(knex, step, row.id, { before: Object.fromEntries(Object.keys(patch).map((key) => [key, row[key]])), after: patch });
}

/** Pure: a row's specs with what it lacks added, or null when nothing is missing or the value is not an object. */
function withMissing(current, specs) {
  const own = current ?? {};
  if (typeof own !== 'object' || Array.isArray(own)) return null;
  const missing = Object.entries(specs).filter(([key]) => own[key] == null && own[SAME_FACT[key]] == null);
  return missing.length ? { ...own, ...Object.fromEntries(missing) } : null;
}

async function fillSpecs(knex, { like, specs }) {
  const rows = await knex('equipment').whereILike('name', like).forUpdate().select('id', 'specs');
  if (!rows.length) console.warn(`[${MIGRATION}] ${like}: not listed, no numbers added`);
  for (const row of rows) {
    const next = withMissing(row.specs, specs);
    if (next) await change(knex, 'specs', row, { specs: JSON.stringify(next) });
  }
}

async function correct(knex) {
  const gray = await knex('equipment').where({ name: GRAY.before }).forUpdate().select('id', 'name', 'make', 'model');
  for (const row of gray) await change(knex, 'gray_tip', row, GRAY.after);
  const pumps = await knex('equipment').whereILike('notes', `%${PUMP_NOTE.before}%`).forUpdate().select('id', 'notes');
  for (const row of pumps) await change(knex, 'pump_note', row, { notes: row.notes.replace(PUMP_NOTE.before, PUMP_NOTE.after) });
}

exports.up = async function up(knex) {
  for (const table of ['equipment', 'audit_log']) if (!(await knex.schema.hasTable(table))) return;
  await correct(knex);
  for (const item of SPECS) await fillSpecs(knex, item);
  if (await knex('equipment').whereILike('name', '%B&G%tip%').first('id')) return;
  const [added] = await knex('equipment').insert(BG_TIP).returning('id');
  await audit(knex, 'added', added.id, { name: BG_TIP.name });
};

exports.down = async function down() {};
