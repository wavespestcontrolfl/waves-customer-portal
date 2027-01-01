// What the Truck page says, worked out from the day's visits, their readiness checks (the ones Schedule shows) and the
// truck read. Pure. Nothing is guessed: a stop is Ready only when every check on it answered.
import { TERMINAL_STATUSES, groupServicesIntoStops } from '../../tech/routeStops';

const unique = (list) => [...new Set(list)];

function mergeProducts(checks) {
  const byId = new Map();
  for (const product of checks.flatMap((check) => check?.products || [])) {
    byId.set(product.productId, [...(byId.get(product.productId) || []), product]);
  }
  return [...byId.values()].map(addAmounts);
}

// One total only when every visit states an amount in the same unit.
function addAmounts(uses) {
  const [{ productId, name, unit }] = uses;
  const summed = uses.every((use) => use.need > 0 && use.unit === unit);
  return { productId, name, unit, need: summed ? uses.reduce((sum, use) => sum + use.need, 0) : null };
}

export function amountText({ need, unit }) {
  if (need == null) return '';
  return [need.toLocaleString('en-US', need > 0 && need < 0.01 ? { maximumSignificantDigits: 1 } : { maximumFractionDigits: 2 }), unit === 'each' ? '' : unit].filter(Boolean).join(' ');
}

// The big lawn tank: full, and worked down over the day (owner 2026-12-26).
export const LAWN_TANK_GAL = 110;

// One tank for the lawns that take the same products at the same strength, with the water those lawns take. Any others need their own.
function tanksOf(checks) {
  const byMix = new Map();
  for (const { products, gallons } of checks.flatMap((check) => check?.tanks || [])) {
    const key = products.map(({ productId, perGallon, unit }) => `${productId} ${perGallon.toFixed(4)} ${unit}`).join('|');
    byMix.set(key, { key, products, gallons: (byMix.get(key)?.gallons || 0) + gallons });
  }
  return [...byMix.values()];
}

// What goes in with this much water. A gallon or more says both ways to measure it.
export function tankAmount({ perGallon, unit }, water) {
  const need = perGallon * water;
  if (!(need > 0)) return '';
  const exact = amountText({ need, unit });
  return unit === 'fl oz' && need >= 128 ? `${amountText({ need: need / 128, unit: 'gal' })} (${exact})` : exact;
}

// Each product with a stock problem once, its worst first, carrying when its order state was read.
function stockOf(checks) {
  const byId = new Map();
  for (const check of checks) {
    for (const item of check?.stock || []) {
      const had = byId.get(item.productId);
      if (!had || (item.status === 'hold' && had.status !== 'hold')) byId.set(item.productId, { ...item, ordersReadAt: check.ordersReadAt });
    }
  }
  return [...byId.values()].sort((a, b) => (b.status === 'hold') - (a.status === 'hold'));
}

// Each tool once. A note ("Optional", "For Taurus SC") stays only when every visit that brings the tool has the same one.
function toolsOnce(items) {
  const byKey = new Map();
  for (const { note, ...item } of items) {
    const said = byKey.get(item.key);
    byKey.set(item.key, note && (!said || said.note === note) ? { ...item, note } : item);
  }
  return [...byKey.values()];
}

// The equipment its visits call for, once each. A tool the truck is known to lack is under Missing, so it is not said again.
function gearOf(checks, tools) {
  return toolsOnce(checks.flatMap((check) => check?.gear || [])).filter((item) => !tools.includes(item.checklist));
}

const answered = (check) => Boolean(check) && !check.pending && Boolean(check.checkedAt);
const hasGap = (check) => !check.products?.length || check.issues.some((issue) => issue.kind === 'stock' && issue.status === 'unknown');

function stopState({ checks, short, toolsListed }) {
  if (short) return 'short';
  if (checks.some((check) => check?.pending)) return 'checking';
  if (!checks.every(answered) || checks.some(hasGap) || !toolsListed) return 'open';
  return 'ready';
}

function buildStop(stop, number, { visits, truck, missingGateCodes }) {
  const live = stop.services.filter((service) => !TERMINAL_STATUSES.has(service.status));
  const ids = new Set(live.map((service) => service.id));
  const checks = live.map((service) => visits?.[service.id]);
  const stock = stockOf(checks);
  const tools = unique((truck?.missingTools || []).filter((gap) => ids.has(gap.serviceId)).flatMap((gap) => gap.tools));
  const gateCode = (missingGateCodes || []).some((id) => ids.has(id));
  const short = stock.filter((item) => item.status === 'hold').length + tools.length + Number(gateCode);
  return {
    key: stop.key, number, customer: stop.primary, gear: gearOf(checks, tools), stock, tools, gateCode, short, checks,
    state: stopState({ checks, short, toolsListed: truck?.toolsListed === true }),
  };
}

function rowState(stops, short) {
  if (short) return 'short';
  if (stops.some((stop) => stop.state === 'checking')) return 'checking';
  return stops.length > 0 && stops.every((stop) => stop.state === 'ready') ? 'ready' : 'open';
}

export const CHARGED = new Set(['flowzone_battery', 'milwaukee_batteries']);

// At a quarter tank or less, gas comes first.
const LOW_GAS_PERCENT = 25;

// Where to stop on the way: gas when it is low, then each store with an order waiting. `added`: this technician's stop for it, once
// they chose one, which stays until it is done or removed, visits left or not. `takenBy`: someone else already has that store. One that is done is not said again.
// An order the store said is ready is there until it is picked up, visits left or not.
function errandsOf({ stops, pickups, gas, addedStops = [], technicianId }) {
  const mine = addedStops.filter((stop) => stop.technicianId === technicianId);
  const theirs = addedStops.filter((stop) => stop.technicianId !== technicianId && stop.stopKey !== 'gas');
  const due = [...(stops.length && gas?.percent <= LOW_GAS_PERCENT ? [{ key: 'gas', stopKey: 'gas', gas: gas.percent }] : []),
    ...(pickups || []).filter((store) => stops.length || store.ready).map((store) => ({ key: (store.ready || store.order)?.number || store.stopKey || store.name, stopKey: store.stopKey || null, store }))];
  const more = mine.filter((stop) => !due.some((errand) => errand.stopKey === stop.stopKey)).map((stop) => ({ key: stop.stopKey, stopKey: stop.stopKey, title: stop.title }));
  const find = (list, errand, status) => list.find((stop) => stop.stopKey === errand.stopKey && stop.status === status);
  return [...due, ...more]
    .map((errand) => ({ ...errand, added: find(mine, errand, 'active') || null, takenBy: find(theirs, errand, 'active')?.technicianName || null }))
    .filter((errand) => errand.added || errand.store?.ready || !(find(mine, errand, 'completed') || find(theirs, errand, 'completed')));
}

// What still has to go on the truck. One that has enough for the day is left out, one that has some says the rest. A product
// never counted on this truck, or with no set amount, stays as it is. What is low is under Low.
function loadOf(products, stock, onTruck) {
  const low = new Set(stock.map((item) => item.productId));
  const had = new Map((onTruck || []).map((item) => [item.productId, item]));
  return products.filter((product) => !low.has(product.productId)).map((product) => {
    const item = had.get(product.productId);
    if (!item || product.need == null || item.unit !== product.unit) return product;
    return { ...product, need: Number((product.need - item.amount).toFixed(6)) };
  }).filter((product) => product.need == null || product.need > 0);
}

// One technician's truck: their stops still to do, numbered as the day started, and what those need.
function buildRow({ technicianId, name, services, truck, gas, water, onTruck }, { gearPhotos, pickups, addedStops, ...day }) {
  const stops = groupServicesIntoStops(services).map((stop, index) => (stop.liveCount ? buildStop(stop, index + 1, { ...day, truck }) : null)).filter(Boolean);
  const checks = stops.flatMap((stop) => stop.checks);
  const stock = stockOf(checks);
  const tools = unique(stops.flatMap((stop) => stop.tools));
  const gates = stops.filter((stop) => stop.gateCode);
  const short = stock.filter((item) => item.status === 'hold').length + tools.length + gates.length;
  const products = mergeProducts(checks);
  const tanks = tanksOf(checks);
  // A sprayer carries the water its visits take, the lawn tank's under Tank. A lawn nobody measured is in neither, so those are counted beside them.
  const bring = toolsOnce(stops.flatMap((stop) => stop.gear))
    .map(({ key, name: gearName, note, flow }) => ({ key, name: gearName, note, flow, photo: gearPhotos?.[key] || null, gallons: key === 'lawn_gun_tip' && tanks.length ? undefined : water?.gallons?.[key], lawnsNotMeasured: key === 'lawn_gun_tip' && !tanks.length ? water?.lawnsNotMeasured : undefined }));
  // Batteries first: they have to be charged before anything is loaded.
  bring.sort((a, b) => CHARGED.has(b.key) - CHARGED.has(a.key));
  return { technicianId, name, truck, stops, stock, tools, gates, products, onTruck, load: loadOf(products, stock, onTruck), tanks, lawnsNotMeasured: water?.lawnsNotMeasured, bring, errands: errandsOf({ stops, pickups, gas, addedStops, technicianId }), short, state: rowState(stops, short) };
}

/** One row per technician with a visit today or a truck. `visits`: readiness by visit id. `truckDay`: GET /tech/truck-day. */
export function buildTruckRows({ services, visits, truckDay }) {
  const people = new Map();
  const add = (technicianId, name) => {
    if (technicianId && !people.has(technicianId)) people.set(technicianId, { technicianId, name: name || 'Technician', services: [], truck: null });
    return people.get(technicianId);
  };
  for (const service of services || []) add(service.technicianId, service.technicianName)?.services.push(service);
  for (const truck of truckDay?.trucks || []) {
    const person = add(truck.technicianId, truck.technicianName);
    if (person && !person.truck) person.truck = truck;
  }
  return [...people.values()]
    .map((person) => buildRow({ ...person, gas: truckDay?.gas?.[person.technicianId] || null, water: truckDay?.water?.[person.technicianId],
      onTruck: person.truck && truckDay?.stock ? truckDay.stock[person.technicianId] || [] : null }, { visits, missingGateCodes: truckDay?.missingGateCodes, gearPhotos: truckDay?.gearPhotos, pickups: truckDay?.pickups, addedStops: truckDay?.addedStops }))
    .sort((a, b) => b.short - a.short || a.name.localeCompare(b.name));
}
