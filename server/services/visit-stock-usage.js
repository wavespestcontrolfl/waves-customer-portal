/**
 * visit-stock-usage.js: what a finished visit takes off stock with no product line on it (owner 2026-12-28, "fix the stock gaps").
 *
 *   Traps      trap-stock-usage.js.
 *   Materials  what the boxes on its sheet say it used (`materialsUsed`). MATERIALS says which boxes a visit has; the sheet's context
 *              carries them (pest-recap.js) and client/src/components/tech/VisitMaterials.jsx draws them.
 *   Stations   the bait stations an install put out: one Trelona (termite) or EVO Express (rodent) for each station new to the map
 *              since the visit's day.
 *
 * None of it is a pesticide, so none of it is a product line on the customer's report. Everything goes through the completion's own
 * deductProductInventory (`deduct`), the one writer of a visit's stock, so an item never counted lands on Inventory's Missed list.
 */
const logger = require('./logger');
const { moveVisitTraps, trapLine } = require('./trap-stock-usage');

// A Trelona arrives with its cartridges in it. A station logged as a product (a HexPro) is that line's to take off.
const STATION_NAME = /\bstations?\b|\bhexpro\b/i;
// The services an install is booked as (station-plan.js), and the station it puts out. Every other bait visit checks stations already there.
const TERMITE = { program: 'termite', type: 'termite_bait_station', station: 'Trelona ATBS Bait Station' };
const RODENT = { program: 'rodent', type: 'rodent_bait_station', station: 'EVO Express Rodent Bait Station' };
const INSTALLS = { termite_bait: TERMITE, termite_installation_setup: TERMITE, rodent_bait_setup: RODENT, rodent_bait_quarterly: RODENT };

// One line of the sheet: what it is called, the item or items in Inventory it takes from, and how it is entered. A count goes up by `step`;
// `slide` is part of a tube. `choices` are sizes to
// tap. `perUnit` is how many the technician counts in one of Inventory's:
// 12 pads to a bag of steel wool (owner 2026-12-28). Inventory counts wire mesh in 6 × 9 pieces, and
// steel in 12 × 16 ones, what an 8 × 12 bird box takes with its folds (owner 2027-01-01).
const count = (label, names, step = 1) => ({ label, names, step });
const slide = (label, name) => ({ label, names: [name], slide: true });
// Two lines (owner 2026-12-29): a screw does not always take a washer.
const FASTENERS = [count('Screws', [/^self-tapping screw/i], 10), count('Rubber-backed washers', [/sealing washers/i], 10)];
// Owner 2026-12-28: steel wool, no copper mesh, and nothing typed.
const SEALING = [
  { ...count('Steel wool pads', [/steel wool, grade #2$/i]), perUnit: 12 }, // the go-to grade
  { label: 'Wire mesh', names: [/hardware cloth/i], choices: [{ label: '6 × 9', amount: 1 }, { label: '12 × 9', amount: 2 }] },
  count('Steel, 12 × 16', [/galvanized steel, 24 gauge, 12 x 16/i]),
  slide('Concrete sealant', /^dap concrete sealant/i),
  slide('Silicone, on metal', /^asi 502/i),
  count('Fender washers', [/fender.*washer/i], 10), // on mesh (owner 2027-01-01)
  ...FASTENERS, // no zip ties: we do not use them (owner 2026-12-29)
];
const GLUE_BOARDS = [count('Glue boards', [/glue board/i])];
const BED_BUG_COVERS = [
  count('Interceptor cups', [/bed bug interceptor/i]),
  count('King encasements', [/encasement, king/i]),
  count('Queen encasements', [/encasement, queen/i]),
];
const REGULAR_PEST = ['pest_general_monthly', 'pest_general_bimonthly', 'pest_general_quarterly', 'pest_general_semiannual', 'one_time_pest_control', 'pest_initial_cleanout', 'pest_re_service'];
// By the visit's service key, else its form (project-types.js). No glue boards on rodent work (owner 2026-12-28).
const MATERIALS = {
  rodent_exclusion: SEALING,
  rodent_trapping: FASTENERS, // they hold a trap in place, on a visit with no sealing (owner 2026-12-29)
  rodent_trapping_exclusion: SEALING,
  rodent_trapping_exclusion_sanitation: SEALING,
  german_roach_knockdown: GLUE_BOARDS,
  palmetto_roach_knockdown: GLUE_BOARDS,
  cockroach: GLUE_BOARDS,
  ...Object.fromEntries(REGULAR_PEST.map((key) => [key, GLUE_BOARDS])), // boards in a garage (owner 2026-12-29)
  bed_bug_treatment: BED_BUG_COVERS,
  bed_bug_heat_treatment: BED_BUG_COVERS,
};
const MOST_USED = 999;


/** What the sheet sent, as a Map of product id to amount. Anything that is not a plain positive number is left out. */
function materialAmounts(materialsUsed) {
  const lines = (Array.isArray(materialsUsed) ? materialsUsed : [])
    .filter((line) => typeof line?.productId === 'string' && Number.isFinite(line.amount) && line.amount > 0 && line.amount <= MOST_USED);
  return new Map(lines.map((line) => [line.productId.toLowerCase(), line.amount]));
}

/**
 * The materials a visit can count, in the order above, each with its Inventory `products`. They are read by name, not from the
 * technicians' product list, which leaves supplies out. An item Inventory lists twice is left out: the wrong one could come off.
 */
async function visitMaterials(conn, { serviceKey, findingsType }) {
  const listed = MATERIALS[serviceKey] || MATERIALS[findingsType] || [];
  if (!listed.length) return [];
  const stocked = await conn('products_catalog').where({ active: true })
    .whereRaw('name ~* ?', [listed.flatMap(({ names }) => names).map(({ source }) => source).join('|')]).select('*');
  const only = (name) => {
    const matches = stocked.filter((product) => name.test(product.name));
    return matches.length === 1 ? matches : [];
  };
  return listed.map(({ names, ...line }) => ({ ...line, products: names.flatMap(only) })).filter(({ products }) => products.length);
}

/** The same list as the sheet draws it. */
const sheetMaterials = async (conn, profile) => (await visitMaterials(conn, profile))
  .map(({ products, perUnit, ...line }) => ({ ...line, productIds: products.map(({ id }) => id) }));

/** The same list for the full form, which opens from the visit alone. The lines are optional, so a failed read leaves them out.
 *  The trap line is on every visit's list: the form shows it only on a trap check. */
async function materialsForVisit(conn, visitId) {
  try {
    const visit = await conn('scheduled_services').where({ id: visitId }).first();
    if (!visit) return [];
    const profile = await require('./service-completion-profiles').resolveCompletionProfileForScheduledService(visit, conn);
    return [...await trapLine(conn), ...await sheetMaterials(conn, profile)];
  } catch (err) {
    logger.warn(`[visit-stock] materials not read for visit ${visitId}: ${err.message}`);
    return [];
  }
}

async function materialLines(trx, { sections, completionProfile, materialsUsed, loggedProducts }) {
  const amounts = materialAmounts(materialsUsed);
  if (!amounts.size) return [];
  const logged = new Set(loggedProducts.map((product) => String(product.id)));
  const materials = await visitMaterials(trx, { serviceKey: completionProfile?.serviceKey, findingsType: sections[0]?.type });
  return materials.flatMap(({ products, perUnit = 1 }) => products.map((product) => ({ product, quantity: (amounts.get(String(product.id)) || 0) / perUnit })))
    .filter(({ product, quantity }) => quantity > 0 && !logged.has(String(product.id)));
}

/** Whether this home had its stations before the map did: an earlier bait visit is on record and no pin is older than today's. */
async function firstMapping(trx, visit, { program, type }) {
  const older = await trx('termite_stations').where({ customer_id: visit.customer_id, program })
    .whereRaw("(created_at AT TIME ZONE 'America/New_York')::date < ?::date", [visit.day]).first('id');
  if (older) return false;
  return !!await trx('scheduled_services as ss').join('services as s', 's.id', 'ss.service_id')
    .join('service_completion_profiles as p', 'p.service_key', 's.service_key')
    .where({ 'ss.customer_id': visit.customer_id, 'ss.status': 'completed' }).whereNot('ss.id', visit.id)
    .whereRaw('ss.scheduled_date < ?::date', [visit.day])
    .whereRaw("(p.project_type = ? OR p.companion_types::text LIKE ?)", [type, `%${type}%`]).first('ss.id');
}

/**
 * Pins another visit already took off stock: on the map when that visit's stock moved, or saved by it after its commit (its check
 * is on the pin). Two installs at one home on one day take each station once.
 */
const takenByAnotherVisit = (visit, { station }) => (taken) => taken.select(1).from('product_inventory_movements as m')
  .join('products_catalog as p', 'p.id', 'm.product_id')
  .where({ 'm.customer_id': visit.customer_id, 'm.movement_type': 'usage', 'p.name': station }).whereNot('m.scheduled_service_id', visit.id)
  .whereRaw(`(m.created_at >= termite_stations.created_at OR EXISTS (
    SELECT 1 FROM termite_station_checks c WHERE c.station_id = termite_stations.id AND c.service_record_id = m.service_record_id))`);

async function stationLines(trx, { completionProfile, visitOutcome, stationEntries, stationRosterSeen, loggedProducts, scheduledService }) {
  const install = INSTALLS[completionProfile?.serviceKey];
  if (visitOutcome !== 'completed' || !install) return [];
  if (loggedProducts.some((product) => STATION_NAME.test(product.name || ''))) return [];
  const visit = await trx('scheduled_services').where({ id: scheduledService.id })
    .first('id', 'customer_id', trx.raw("to_char(scheduled_date, 'YYYY-MM-DD') as day"));
  if (!visit?.customer_id || await firstMapping(trx, visit, install)) return [];
  // Pins saved from the sheet's map, or by the visit's own plan, are on record. The full form's are written after the commit, so what that write will add and retire is read ahead.
  const later = require('./station-plan').syncsAfterCommit({ visitOutcome, entries: stationEntries, stationRosterSeen })
    ? await require('./termite-stations').stationChanges(trx, visit.customer_id, stationEntries, install.program) : null;
  const onMap = await trx('termite_stations').where({ customer_id: visit.customer_id, program: install.program, is_active: true })
    .whereRaw("(created_at AT TIME ZONE 'America/New_York')::date >= ?::date", [visit.day]).whereNotIn('id', later?.retiredIds || [])
    .whereNotExists(takenByAnotherVisit(visit, install)).count('id as n').first();
  const quantity = Number(onMap.n) + (later?.created || 0);
  const product = quantity > 0 && await trx('products_catalog').where({ name: install.station, active: true }).first();
  return product ? [{ product, quantity }] : [];
}

/** Moves all of it inside the completion's transaction. Returns the deductions made, for the visit's record. */
async function moveUnlistedStock(trx, visit) {
  const moved = await moveVisitTraps(trx, visit);
  if (visit.isIncompleteVisit || !visit.visitPerformed) return moved;
  for (const { product, quantity } of [...await materialLines(trx, visit), ...await stationLines(trx, visit)]) {
    moved.push(await visit.deduct(trx, {
      product, productInput: { totalAmount: quantity, amountUnit: 'each' }, serviceProduct: { id: null },
      serviceRecord: visit.serviceRecord, scheduledService: visit.scheduledService,
    }));
  }
  return moved;
}

module.exports = { moveUnlistedStock, sheetMaterials, materialsForVisit };
