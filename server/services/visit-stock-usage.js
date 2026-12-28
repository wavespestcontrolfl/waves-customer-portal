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
const { moveVisitTraps } = require('./trap-stock-usage');

// A Trelona arrives with its cartridges in it. A station logged as a product (a HexPro) is that line's to take off.
const STATION_NAME = /\bstations?\b|\bhexpro\b/i;
// The services an install is booked as (station-plan.js), and the station it puts out. Every other bait visit checks stations already there.
const TERMITE = { program: 'termite', type: 'termite_bait_station', station: 'Trelona ATBS Bait Station' };
const RODENT = { program: 'rodent', type: 'rodent_bait_station', station: 'EVO Express Rodent Bait Station' };
const INSTALLS = { termite_bait: TERMITE, termite_installation_setup: TERMITE, rodent_bait_setup: RODENT, rodent_bait_quarterly: RODENT };

const SCREWS = { label: 'Self-tapping screws', name: /^self-tapping screw/i };
const ZIP_TIES = { label: 'Zip ties', name: /zip ties with screw hole/i };
const GLUE_BOARDS = [{ label: 'Glue boards', name: /glue board/i }];
// Steel wool first, copper mesh as the backup (owner 2026-12-28).
const SEALING = [
  { label: 'Steel wool, bags', name: /steel wool/i },
  { label: 'Copper mesh, rolls', name: /copper mesh/i },
  { label: 'Wire mesh, rolls', name: /hardware cloth/i },
  { label: 'Concrete sealant, tubes', name: /^dap concrete sealant/i },
  { label: 'Metal sealant, tubes', name: /^asi 502/i },
  SCREWS,
  { label: 'Washers', name: /sealing washers/i },
];
// By the visit's service key, else its form (project-types.js). No glue boards on rodent work (owner 2026-12-28).
const MATERIALS = {
  rodent_exclusion: SEALING,
  rodent_trapping: [SCREWS, ZIP_TIES],
  rodent_trapping_exclusion: [...SEALING, ZIP_TIES],
  rodent_trapping_exclusion_sanitation: [...SEALING, ZIP_TIES],
  german_roach_knockdown: GLUE_BOARDS,
  palmetto_roach_knockdown: GLUE_BOARDS,
  cockroach: GLUE_BOARDS,
  bed_bug_treatment: [
    { label: 'Interceptor cups', name: /bed bug interceptor/i },
    { label: 'King encasements', name: /encasement, king/i },
    { label: 'Queen encasements', name: /encasement, queen/i },
  ],
};
const MOST_USED = 999;

const isNewPin = (entry) => entry?.id == null && entry?.shape != null && entry.retire !== true;

/** What the sheet sent, as a Map of product id to amount. Anything that is not a plain positive number is left out. */
function materialAmounts(materialsUsed) {
  const lines = (Array.isArray(materialsUsed) ? materialsUsed : [])
    .filter((line) => typeof line?.productId === 'string' && Number.isFinite(line.amount) && line.amount > 0 && line.amount <= MOST_USED);
  return new Map(lines.map((line) => [line.productId.toLowerCase(), line.amount]));
}

/**
 * The materials a visit can count, in the order above: [{ label, product }]. They are read by name, not from the technicians' product
 * list, which leaves supplies out. One Inventory lists twice is left out: the wrong one could come off.
 */
async function visitMaterials(conn, { serviceKey, findingsType }) {
  const listed = MATERIALS[serviceKey] || MATERIALS[findingsType] || [];
  if (!listed.length) return [];
  const products = await conn('products_catalog').where({ active: true })
    .whereRaw('name ~* ?', [listed.map(({ name }) => name.source).join('|')]).select('*');
  return listed.flatMap(({ label, name }) => {
    const matches = products.filter((product) => name.test(product.name));
    return matches.length === 1 ? [{ label, product: matches[0] }] : [];
  });
}

async function materialLines(trx, { sections, completionProfile, materialsUsed, loggedProducts }) {
  const amounts = materialAmounts(materialsUsed);
  if (!amounts.size) return [];
  const logged = new Set(loggedProducts.map((product) => String(product.id)));
  const materials = await visitMaterials(trx, { serviceKey: completionProfile?.serviceKey, findingsType: sections[0]?.type });
  return materials.map(({ product }) => ({ product, quantity: amounts.get(String(product.id)) }))
    .filter(({ product, quantity }) => quantity && !logged.has(String(product.id)));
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

async function stationLines(trx, { completionProfile, visitOutcome, stationEntries, stationRosterSeen, loggedProducts, scheduledService }) {
  const install = INSTALLS[completionProfile?.serviceKey];
  if (visitOutcome !== 'completed' || !install) return [];
  if (loggedProducts.some((product) => STATION_NAME.test(product.name || ''))) return [];
  const visit = await trx('scheduled_services').where({ id: scheduledService.id })
    .first('id', 'customer_id', trx.raw("to_char(scheduled_date, 'YYYY-MM-DD') as day"));
  if (!visit?.customer_id || await firstMapping(trx, visit, install)) return [];
  // Pins saved from the sheet's map, or by the visit's own plan, are on record. The full form's are written after the commit.
  const onMap = await trx('termite_stations').where({ customer_id: visit.customer_id, program: install.program, is_active: true })
    .whereRaw("(created_at AT TIME ZONE 'America/New_York')::date >= ?::date", [visit.day]).count('id as n').first();
  const entries = Array.isArray(stationEntries) ? stationEntries : [];
  const toCome = require('./station-plan').syncsAfterCommit({ visitOutcome, entries, stationRosterSeen }) ? entries.filter(isNewPin).length : 0;
  const quantity = Number(onMap.n) + toCome;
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

module.exports = { moveUnlistedStock, visitMaterials };
