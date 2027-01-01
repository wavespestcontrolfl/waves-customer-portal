/**
 * procurement/weekly-buy-list.js — what to buy for one Monday-to-Saturday week.
 *
 * Owner 2026-11-27: "once a week look at upcoming appts, and buy for the entire
 * week, based on current inventory ... we are hiring a 2nd tech, this tech's
 * SiteOne location is the Sarasota branch, so ideally all purchases for him
 * would be based on this branch". The list is per technician, each with their
 * own supply store (technicians.supply_store). READ ONLY: it orders nothing and
 * writes nothing; weekly-buy-alert.js turns the result into admin alerts.
 *
 * Demand per booked visit (scheduled_services in the week that are not done,
 * cancelled, skipped, moved or no-show), grouped by technician_id:
 *   - lawn: the WaveGuard planner's own products, through
 *     buildWaveGuardInventoryForecast over the week's explicit date range. Each
 *     forecast appointment is mapped to its visit's technician.
 *   - pest house mix: the three-product tank mix every general-pest visit records
 *     (pest-house-mix.js, a tested copy of the client's mix). Navigator SC stays on a
 *     visit only where the home's yearly label limit leaves room, judged as the
 *     close-out judges it (taurus-yearly-count.js, one batched read, visits in date
 *     order); an unknown count leaves it off.
 *   - per-completion supplies (yard signs, stickers, stakes): one per booked visit
 *     of a line the product names, by the close-out's own rule (supplies-consumption
 *     noKitReason, fed by the visit's completion profile: an internal-only
 *     consultation leaves none, the WDO inspection project still leaves its notice).
 * Estimate-slot holds (customer_id NULL with a reservation stamp) are not bookings.
 *   - every other service (roach, flea, bed bug, mosquito, rodent, termite, tree and
 *     shrub ...) and every add-on: the products and amounts of its own job card
 *     (job-card.js plannedVisitUse; owner 2026-12-24, "we should be doing all
 *     services"). A product with no set amount is never guessed: each technician's
 *     list says how many visits have one.
 *
 * Two trucks in use: each list has its own truck's stock (truck-shares.js). Until then:
 * supply is products_catalog.inventory_on_hand plus what is already ordered and not
 * received (a request marked ordered, or an automatic order placing or placed and not
 * revoked; an open request with no order is not supply), one company-wide figure. With
 * two technicians drawing on it, stock goes to assigned technicians first (earliest
 * first visit, then id), then to visits with no technician. Short = need minus the stock
 * given to that technician. Packs are whole vendor packs, read the way the dispatcher
 * reads them (reorder-limit-suggestions: eligible price row, packFor, packReorder); each
 * line names the vendor that row is from, which may not be the technician's store.
 * Spare floor (a volume, not a container count: stock is one number, and nothing here can show
 * that a container is unopened): after the week's booked need, at least one full container's
 * worth of each everyday pest liquid (CrossCheck, Navigator) should remain. Remaining = on hand +
 * on order + the volume bought - the week's need; under one pack size, one more pack is bought.
 * N/P fertilizer is held June 1 - Sept 30 (fertilizer-blackout.js): listed, not bought.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { savepointRead } = require('../../utils/savepoint-read');
const { manualCostsEnabled, manualTotal, vendorTotal } = require('../inventory-manual-price');
const { etParts, etWeekStart, etDateString, addETDays } = require('../../utils/datetime-et');
const { dateOnlyString } = require('../../utils/date-only');
const { parsePackCount } = require('../product-costing');
const { convertInventoryQuantity, normalizeInventoryUnit } = require('../inventory-units');
const { eligibleVendorPricing } = require('../vendor-pricing-eligibility');
const { packFor, packReorder, pickPriceRow } = require('./reorder-limit-suggestions');
const { fertilizerBlackoutHold, FERTILIZER_COLUMNS } = require('./fertilizer-blackout');
const { appliesToLine, noKitReason, serviceLinesInvalid, INSPECTION_SERVICE_RE } = require('../supplies-consumption');
const { detectServiceLine } = require('../service-report/service-line-configs');
const { isPestHouseMixVisit, resolveHouseMix, PEST_HOUSE_MIX } = require('./pest-house-mix');
const { projectTaurusEligibility } = require('../taurus-yearly-count');
const { splitOf } = require('../truck-split');
const { shareCompany, shareTrucks } = require('./truck-shares');
const { RECEIVED_SETTLES_SQL, liveOrderSql } = require('./order-dispatch');

// The forecast reads at most this many lawn visits (its own cap).
const FORECAST_VISIT_LIMIT = 300;
// A visit in one of these states needs nothing bought (technician-visit-scope's dead list, plus done and void).
const FINISHED_STATUSES = ['completed', 'cancelled', 'canceled', 'void', 'rescheduled', 'skipped', 'no_show'];
const UNASSIGNED = 'unassigned';

const exact = (n) => Number(Number(n).toPrecision(12));
// Float noise only, never a real amount: two quantities within this fraction of a pack (or of the need, with no
// pack size) are the same quantity. Full precision everywhere else; rounding is for display (the alert's num()).
const NOISE = 1e-9;
const plural = (n, one, many) => (n === 1 ? one : many);

function addYmd(ymd, days) {
  const [y, m, d] = ymd.split('-').map(Number);
  return etDateString(addETDays(new Date(Date.UTC(y, m - 1, d, 12)), days));
}

/**
 * The Monday-to-Saturday ET week for `now`, and the day this run's demand starts
 * (today, never before Monday). A Sunday run looks ahead to the coming week.
 */
function weekBounds(now = new Date()) {
  const anchor = etParts(now).dayOfWeek === 0 ? addETDays(now, 1) : now;
  const weekStart = etWeekStart(anchor);
  const today = etDateString(now);
  return { weekStart, weekEnd: addYmd(weekStart, 5), fromDate: today > weekStart ? today : weekStart };
}

// ---- demand ----------------------------------------------------------------

// A visit's start as a sortable key: its day, then its window start; no start time sorts after every time that day.
const visitStart = (v) => `${dateOnlyString(v.scheduled_date)}T${v.window_start ? String(v.window_start).slice(0, 8) : '99'}`;

function newGroup() {
  return { demand: new Map(), firstAt: null, lawnNoPlan: 0, lawnNoUsable: 0, unplanned: 0, unitProblems: new Set(), mixMissing: new Set(), taurusLeft: 0, hasLawn: false, mixVisit: false, extra: new Set(), lawnMismatch: new Set(), lawnPartial: 0 };
}

// Sum demand for one product, kept in the unit of its first entry.
function addDemand(group, productId, qty, unit, reason) {
  const amount = Number(qty);
  if (!(amount > 0)) return;
  const key = String(productId);
  const held = group.demand.get(key);
  if (!held) { group.demand.set(key, { qty: amount, unit, reasons: new Set([reason]) }); return; }
  const converted = held.unit === unit ? amount : convertInventoryQuantity(amount, unit, held.unit);
  if (converted == null) { group.unitProblems.add(key); return; }
  held.qty = exact(held.qty + converted);
  held.reasons.add(reason);
}

// A visit that applies nothing: an inspection or an internal-only consultation (the close-out leaves no treatment for it).
const isIdleVisit = (v) => v.internal_only === true || INSPECTION_SERVICE_RE.test(String(v.service_type || ''));

// The forecast finds lawn visits by their service name (lawn, fertiliz, turf), so it can plan a visit this list does
// not call a lawn visit ("Tree & Shrub Fertilization"). Lawn demand counts only for visits the close-out reads as lawn
// (detectServiceLine); a visit the forecast planned that is not one is warned about on its list, not counted, so it
// cannot double with the pest mix or another line.
function addLawnDemand(groups, visitById, forecast) {
  const groupOf = (serviceId) => {
    const visit = visitById.get(String(serviceId));
    // An inspection matched into the forecast by its name leaves no treatment: it adds no demand and no warning.
    if (!visit || isIdleVisit(visit)) return null;
    const g = groups.get(visit.groupKey);
    if (visit.line === 'lawn') return g;
    g.lawnMismatch.add(String(visit.id));
    return null;
  };
  for (const row of forecast?.products || []) {
    for (const a of row.appointments || []) {
      const g = groupOf(a.serviceId);
      if (g) addDemand(g, row.productId, a.inventoryAmount ?? a.amount, row.inventoryUnit || a.unit, 'lawn_plan');
    }
    for (const a of row.mismatchAppointments || []) {
      const g = groupOf(a.serviceId);
      if (g) g.unitProblems.add(String(row.productId));
    }
  }
  countLawnGaps(groupOf, forecast);
}

// Lawn visits the forecast could not plan (an error entry), could not use or only part-planned (ids), or left out as not on a program.
function countLawnGaps(groupOf, forecast) {
  const counted = [[forecast?.errors, 'lawnNoPlan'], [forecast?.noUsablePlan, 'lawnNoUsable'], [forecast?.partialPlan, 'lawnPartial'], [forecast?.skippedNonProgram, 'unplanned']];
  for (const [entries, field] of counted) {
    for (const entry of entries || []) {
      const g = groupOf(entry?.serviceId ?? entry);
      if (g) g[field] += 1;
    }
  }
}

/**
 * Pure: demand per technician group from the week's visits, the lawn forecast,
 * the resolved pest house mix and the per-completion supplies.
 * visits: scheduled_services rows { id, technician_id, service_type, scheduled_date, is_callback, service_key_snapshot }
 * kit: products_catalog rows { id, per_completion_usage, per_completion_service_lines, inventory_unit }
 */
function deriveDemand({ visits, forecast, mix, kit }) {
  const groups = new Map();
  const visitById = new Map();
  for (const v of visits) {
    const groupKey = v.technician_id ? String(v.technician_id) : UNASSIGNED;
    if (!groups.has(groupKey)) groups.set(groupKey, newGroup());
    visitById.set(String(v.id), { ...v, groupKey, line: detectServiceLine(v.service_type) });
  }
  addLawnDemand(groups, visitById, forecast);
  const forecastIds = new Set((forecast?.serviceIds || []).map(String));
  for (const v of visitById.values()) {
    const g = groups.get(v.groupKey);
    const at = visitStart(v);
    if (at < (g.firstAt || '9999')) g.firstAt = at;
    const { line } = v;
    addPlannedDemand(g, v, { line, mix, planned: forecastIds.has(String(v.id)) });
    // The close-out's own rule for the kit: an inspection or an internal-only visit leaves none (noKitReason).
    const left = !noKitReason({ isInternalOnlyCompletion: v.internal_only, serviceType: v.service_type, projectType: v.project_type });
    for (const p of left ? kit : []) {
      if (appliesToLine(p.per_completion_service_lines, line)) addDemand(g, p.id, p.per_completion_usage, p.inventory_unit, 'visit_supply');
    }
  }
  return groups;
}

// What a booked visit needs: the lawn forecast's own rows, the pest house mix, and what its job card plans for any other
// service and for its add-ons (`use`). One with something unplanned is counted, so the list never reads complete. A visit that applies nothing (an inspection, an
// internal-only consultation) is not a gap.
function addPlannedDemand(g, v, { line, mix, planned }) {
  const idle = isIdleVisit(v);
  if (line === 'lawn') {
    g.hasLawn = true;
    if (!planned && !idle) g.unplanned += 1;
  } else if (!idle && isPestHouseMixVisit(v)) {
    g.mixVisit = true;
    for (const m of mix.matched) {
      // The close-out drops it where the home's label limit is reached or its history is unknown.
      if (m.entry.key === 'navigator_sc' && v.taurus_ok === false) g.taurusLeft += 1;
      else if (m.perVisit == null) g.unitProblems.add(String(m.product.id));
      else addDemand(g, m.product.id, m.perVisit, m.product.inventory_unit, 'pest_mix');
    }
    // A mix product missing from the catalog is a warning on every list whose visits need it, never a silent skip.
    for (const entry of mix.missing) g.mixMissing.add(entry.key.replace(/_/g, ' '));
  } else if (!idle && !v.use) {
    g.unplanned += 1;
  }
  if (!idle && v.use) addCardUse(g, v.use);
}

function addCardUse(g, { items, open }) {
  for (const { productId, need, unit } of items) addDemand(g, productId, need, unit, 'visit_protocol');
  if (open) g.unplanned += 1;
}

// ---- planning --------------------------------------------------------------

// Assigned technicians first, always; then the earlier first visit (day, then start time, an unset time last); then the lower id.
const compareGroups = (groups) => (a, b) => {
  if ((a === UNASSIGNED) !== (b === UNASSIGNED)) return a === UNASSIGNED ? 1 : -1;
  const da = groups.get(a).firstAt || '9999';
  const db2 = groups.get(b).firstAt || '9999';
  if (da !== db2) return da < db2 ? -1 : 1;
  return a < b ? -1 : 1;
};

// Whole packs to buy for `short`, or why not. Held fertilizer buys nothing.
function packsFor(product, short) {
  if (product.hold) return { packs: 0, label: null };
  if (product.countOrder) return { packs: Math.max(1, Math.ceil(short - 1e-9)), label: 'each' };
  const packed = packReorder({ packSize: product.pack?.pack, reorderRaw: short, packMessage: product.pack?.message });
  return { packs: packed.packs, label: product.packLabel || null };
}

function lineNotes(product, line) {
  const out = [];
  if (product.onHand == null) out.push(`${product.name}: stock not counted, treated as none on hand.`);
  if (product.hold && line.short > 0) out.push(`${product.name}: N/P fertilizer is held June 1 to Sept 30, so it is not bought.`);
  else if (line.short > 0 && line.packs == null) {
    out.push(`${product.name}: ${product.picked?.row ? (product.pack?.message || 'no pack size on the price row') : 'no price on file'}.`);
  } else if (line.packs > 0 && product.price > 0 && product.packCents == null && !product.countOrder) {
    out.push(`${product.name}: the price row's delivery cost cannot be worked out, so the line has no price.`);
  }
  return out;
}

// Cost of the packs: the delivered cost of ONE pack, times packs. The delivered cost is resolved the way the Inventory price
// comparison resolves a row (admin-inventory scoreVendorRows: stated shipping and tax, the price-sync worker's landed unit
// price, a shipping estimate, a vendor shipping rule), so the list and the comparison never disagree. A row that carries
// delivery in a form that gives no pack cost has NO cost here (the line is unpriced: the sticker price is never shown as the
// full cost). A stated shipping + tax row is costed by vendorTotal, as the comparison does for it; one that also has a
// delivery or hazmat estimate on top reads "plus shipping".
// A delivery charge the landed cost does NOT already hold: a hazmat fee, or a shipping estimate that is not the same figure
// as the shipping_cost already in it (a manual quote stores one entered shipping in BOTH columns; the price-sync worker stores
// only the estimate).
function extraDelivery(row) {
  const estimate = Number(row.shipping_estimate);
  const inCost = row.shipping_cost != null && Number(row.shipping_cost) === estimate;
  return Number(row.hazmat_fee_estimate) > 0 || (estimate > 0 && !inCost);
}

function packCents(row, price) {
  return price > 0 && price < 0.01 && manualCostsEnabled(row.source_type) ? price * 100 : Math.round(price * 100);
}

// Add shipping to the pack directly, without a trip through the per-ounce price.
function manualPackWithShipping(row, price, shipping) {
  if (!shipping || !manualCostsEnabled(row.source_type)) return null;
  return { cents: packCents(row, manualTotal(price, shipping.amount, 0)), plusShipping: false };
}

function vendorPackPrice(row) {
  return Number(row?.price_amount ?? row?.price);
}

function packCostCents(row) {
  const price = vendorPackPrice(row);
  if (!(price > 0)) return { cents: null, plusShipping: false };
  const { scoreVendorRows, quantityToOz } = require('../../routes/admin-inventory');
  const oz = quantityToOz(row.quantity);
  // A pack sold by item count ("25 ea"): the comparison ranks it per item. The catalog's own container is this pack, so one
  // pack is the row's count of items; the delivered pack cost is the delivered per-item figure times that count.
  // Only the manual zero-tax check needs this field. A pack total alone cannot resolve a fee.
  const { landed_cost: manual_pack_total, ...offer } = row;
  const scored = scoreVendorRows([{ ...offer, manual_pack_total, price_amount: price }], oz > 0 ? {} : { container_size: row.quantity }).ranked[0];
  // An exempt price with unknown shipping can still have a vendor shipping
  // rule. Use the same decision as Inventory before accepting the stated total.
  const stated = [row.shipping_cost, row.tax_rate].some((value) => value != null);
  if (stated && !scored.shipping) {
    return {
      cents: packCents(row, vendorTotal(row, price, { ship: row.shipping_cost, tax: row.tax_rate })),
      plusShipping: extraDelivery(row),
    };
  }
  // A landed price needs its unit stated: a blank unit is neither "each" nor "oz" here (the comparison's own default of oz for a
  // blank unit is not trusted), so such a row has no delivered cost.
  const unit = String(row.unit_normalized ?? '').trim();
  if (row.landed_unit_price != null && !unit) return { cents: null, plusShipping: false };
  const manual = manualPackWithShipping(row, price, scored.shipping);
  if (manual) return manual;
  const carriesDelivery = ['landed_unit_price', 'shipping_estimate', 'hazmat_fee_estimate', 'rebate_estimate'].some((c) => row[c] != null);
  // A count row is resolved when a shipping rule or estimate was added, or it states a landed price per item (valid when its unit
  // is a count unit; equal to the sticker is valid: free delivery). Otherwise the per-item figure is only the sticker.
  const landedPerItem = Number(row.landed_unit_price) > 0 && parsePackCount(`1 ${unit}`) != null;
  const delivered = oz > 0 ? scored.deliveredPerOz * oz : (scored.shipping != null || landedPerItem) && scored.rankPerUnit * (price / scored.perUnit);
  if (delivered > 0) return { cents: packCents(row, delivered), plusShipping: false };
  return { cents: carriesDelivery ? null : packCents(row, price), plusShipping: false };
}

function costCents(product, packs) {
  if (!(packs > 0) || product.packCents == null || product.countOrder) return null;
  const total = product.packCents * packs;
  return Number.isInteger(product.packCents) ? total : Math.round(Number(total.toPrecision(15)));
}

/**
 * Pure: the stock split, whole packs, spare floor and cost for every group.
 * groups: from deriveDemand. products: Map(String(id) -> plan product).
 * techs: Map(id -> { name, supplyStore }). Returns Map(groupKey -> list entry).
 */
const storeProduct = (products, pid, techs, key) => products.has(pid) && productForStore(products.get(pid), techs.get(key)?.supplyStore);

function needsOf({ order, groups, products, techs }) {
  const needs = [];
  for (const key of order) {
    for (const [pid, d] of groups.get(key).demand) {
      const product = storeProduct(products, pid, techs, key);
      if (!product) continue;
      const need = d.unit === product.unit ? d.qty : convertInventoryQuantity(d.qty, d.unit, product.unit);
      if (need == null) { groups.get(key).unitProblems.add(pid); continue; }
      needs.push({ key, pid, product, need, reasons: [...d.reasons] });
    }
  }
  return needs;
}

// `trucks`: what each truck holds (truck-split.js splitOf), empty with one truck.
function planGroups({ groups, products, techs, trucks = new Map() }) {
  const order = [...groups.keys()].sort(compareGroups(groups));
  const lines = new Map(order.map((key) => [key, []]));
  const notes = new Map(order.map((key) => [key, []]));
  const sharing = new Map();
  const needs = needsOf({ order, groups, products, techs });
  if (trucks.size) shareTrucks(needs, trucks);
  else shareCompany(needs);
  for (const { take, ...share } of needs) {
    const { key, pid, product, need } = share;
    if (!trucks.size) sharing.set(pid, (sharing.get(pid) || 0) + 1);
    const gap = exact(need - take);
    const short = gap > (product.pack?.pack > 0 ? product.pack.pack : need) * NOISE ? gap : 0;
    const line = { ...share, short, least: 0, packs: null, label: null };
    if (line.short > 0) Object.assign(line, packsFor(product, line.short));
    lines.get(key).push(line);
    notes.get(key).push(...lineNotes(product, line));
  }
  for (const key of order) {
    if (groups.get(key).taurusLeft) notes.get(key).push(`Navigator SC is left out of ${groups.get(key).taurusLeft} ${plural(groups.get(key).taurusLeft, 'visit', 'visits')}: the home reached the label's yearly limit, or its count is unavailable.`);
  }
  applySpareFloor({ order, lines, groups });
  // Short on one truck and not on this one: said, so nobody buys it for both.
  const shortOnATruck = new Set([...lines.values()].flat().filter((line) => line.truck && line.short > 0).map((line) => line.pid));
  const coveredBy = (key) => lines.get(key).filter((line) => line.truck && !(line.short > 0) && !line.packs && shortOnATruck.has(line.pid))
    .map((line) => ({ name: line.product.name, truck: line.truck, needQty: line.need, onHand: line.onHand, noTruck: line.noTruck, onOrder: line.onOrder, unit: line.product.unit }));
  const out = new Map();
  for (const key of order) out.set(key, groupEntry({ key, group: groups.get(key), lines: lines.get(key), notes: notes.get(key), sharing, techs, covered: coveredBy(key) }));
  return out;
}

// The spare floor, as a VOLUME rule (owner 2026-11-27: keep one unopened container of the everyday liquids; the portal
// counts volume, not containers, so it keeps one container's worth). Per product, company-wide, once, after every
// technician's purchase: remaining = on hand + on order + volume bought - the week's whole need. Under one pack size
// remaining: one more pack, on the first technician with demand for it. At least one pack size: nothing, no note.
// A liquid with no pack size on file cannot be worked out: a warning on every list that uses it.
function applySpareFloor({ order, lines, groups }) {
  const floorKeys = new Set(PEST_HOUSE_MIX.filter((e) => e.floor).map((e) => e.key));
  const byProduct = new Map();
  for (const key of order) for (const line of lines.get(key)) {
    if (!line.product.floorKey || !floorKeys.has(line.product.floorKey)) continue;
    if (!byProduct.has(line.pid)) byProduct.set(line.pid, []);
    byProduct.get(line.pid).push(line);
  }
  for (const entries of byProduct.values()) {
    const { product } = entries[0];
    if (product.hold || product.countOrder) continue;
    // Each line's packs are in ITS OWN pack size (a branch row can carry another size); the spare is one pack of the
    // technician who gets it.
    const sizeOf = (l) => l.product.pack?.pack;
    const unsized = entries.filter((l) => !(sizeOf(l) > 0));
    if (unsized.length) {
      for (const l of entries) groups.get(l.key).extra.add(`No pack size on file for ${product.name}, so the spare cannot be worked out.`);
      continue;
    }
    const bought = entries.reduce((sum, l) => sum + (l.packs || 0) * sizeOf(l), 0);
    const need = entries.reduce((sum, l) => sum + l.need, 0);
    const remaining = Math.max(0, product.onHand ?? 0) + product.onOrder + bought - need;
    // Moving instead of buying would use the spare up: the other truck only helps out until the order comes.
    const untilOrder = exact((remaining - bought) / sizeOf(entries[0])) < 1 - NOISE;
    entries.forEach((l) => Object.assign(l.move || {}, { untilOrder }));
    const first = entries[0];
    if (exact(remaining / sizeOf(first)) >= 1 - NOISE) continue;
    first.packs = (first.packs || 0) + 1;
    first.label = first.product.packLabel || null;
    first.reasons = [...first.reasons, 'spare_floor'];
  }
}

// [value read off a group (falsy = no warning), the sentence for it]
const WARNING_TEXT = [
  [(g) => g.lawnNoPlan, (n) => `${n} lawn ${plural(n, 'visit has', 'visits have')} no lawn plan`],
  [(g) => g.lawnPartial, (n) => `${n} lawn ${plural(n, 'visit has', 'visits have')} a product with no amount, so that product is missing from its need`],
  [(g) => g.lawnMismatch.size, (n) => `${n} ${plural(n, 'visit', 'visits')} the lawn forecast planned ${plural(n, 'is', 'are')} not read as lawn here, so ${plural(n, 'its', 'their')} lawn products are left out`],
  [(g) => g.lawnNoUsable, (n) => `${n} lawn ${plural(n, 'visit has', 'visits have')} no usable plan, so its need is unknown`],
  [(g) => g.unplanned, (n) => `${n} ${plural(n, 'visit needs', 'visits need')} products with no set amount, so check those by hand`],
  [(g) => g.unitProblems.size, (n) => `${n} ${plural(n, 'product has', 'products have')} units that do not convert, so its need is left out`],
  [(g) => [...g.mixMissing].sort().join(', '), (names) => `The pest house mix is missing from the catalog (${names}), so it is left out`],
];

function itemOf(l, cents) {
  return {
    productId: l.pid, name: l.product.name, needQty: l.need, unit: l.product.unit,
    onHand: l.onHand, companyOnHand: Math.max(0, l.product.onHand ?? 0), companyNeed: l.companyNeed, truck: l.truck, move: l.move, noTruck: l.noTruck, onOrder: l.onOrder, shortQty: l.short,
    packs: l.packs, packLabel: l.label,
    // What those packs hold, in the stock unit: a spare container, or `least` of a thing counted by the piece, is bought
    // with nothing short.
    buyQty: Math.max(l.short, l.least, (l.packs || 0) * (l.packSize || l.product.pack?.pack || 0)),
    estCostCents: cents, plusShipping: Boolean(cents != null && l.product.plusShipping), otherBranch: Boolean(l.product.picked?.row && l.product.otherBranch),
    vendorName: l.product.picked?.row?.vendor_name || l.product.picked?.vendorName || null, reasons: l.reasons,
    activeDeal: l.product.activeDeal || null,
  };
}

function totalsOf(items) {
  return {
    estTotalCents: items.some((i) => i.estCostCents != null) ? items.reduce((sum, i) => sum + (i.estCostCents || 0), 0) : null,
    // Lines to buy with no price (no price row, no readable pack, or bought by count): the total leaves them out.
    unpricedLines: items.filter((i) => i.packs !== 0 && i.estCostCents == null).length,
    // Priced lines whose row also carries a delivery or hazmat charge the estimate does not include.
    shippingLines: items.filter((i) => i.plusShipping).length,
  };
}

// One line of the low-stock part (low-stock-list.js), by the same packs and prices as the week's lines. A product with no
// pack on its price row is bought in its catalog container, priced only when the row's own size reads as that container.
function lowItem({ product, need, short, size }) {
  const least = product.countOrder || size?.unit === 'each' ? 1 : 0;
  const line = { pid: product.id, product, need, short, least, onHand: Math.max(0, product.onHand ?? 0), onOrder: product.onOrder, reasons: ['low_stock'], ...packsFor(product, short) };
  if (line.packs != null || !size?.isPack) return itemOf(line, costCents(product, line.packs));
  const packs = Math.max(1, Math.ceil(short / size.amountPerUnit - NOISE));
  const { parsePackIntoUnit } = require('../inventory-order-sizes');
  const samePack = parsePackIntoUnit(product.packLabel, product.unit)?.amount === size.amountPerUnit;
  return itemOf({ ...line, packs, packSize: size.amountPerUnit, label: size.label }, samePack ? costCents(product, packs) : null);
}

function groupEntry({ key, group, lines, notes, sharing, techs, covered }) {
  const tech = key === UNASSIGNED ? null : techs.get(key);
  const items = [];
  for (const l of lines.sort((a, b) => a.product.name.localeCompare(b.product.name))) {
    if (sharing.get(l.pid) > 1) notes.push(`${l.product.name}: one company count is shared by ${sharing.get(l.pid)} lists, given out by first visit.`);
    if (!(l.packs > 0 || (l.short > 0 && (l.product.hold || l.packs == null)))) continue;
    items.push(itemOf(l, costCents(l.product, l.packs)));
  }
  return {
    technicianId: key === UNASSIGNED ? null : key,
    technicianName: tech?.name || (key === UNASSIGNED ? null : 'Technician'),
    supplyStore: tech?.supplyStore || null,
    items,
    covered,
    ...totalsOf(items),
    notes: [...new Set(notes)],
    warnings: [...WARNING_TEXT.filter(([read]) => read(group)).map(([read, text]) => text(read(group))), ...[...group.extra].sort()],
  };
}

// ---- read ------------------------------------------------------------------

// ---- deal-only live promo / sale / rebate callouts ------------------------
// Strictly obeys the deal-only bulk-buy ruling: only an active, unexpired promo
// price row (rebate_estimate > 0 or promo/rebate/deal/sale/EOP source_type) or
// an unexpired deal email surfaces here; normal lowest prices never set a deal.
const PROMO_SOURCE_RE = /(?:^|[^a-z0-9])(promo(?:tion)?s?|rebates?|deals?|sales?|eop|early[_ -]?order|specials?)(?:$|[^a-z0-9])/i;

function isPromoPricingRow(row) {
  if (!row) return false;
  return Number(row.rebate_estimate) > 0 || PROMO_SOURCE_RE.test(String(row.source_type || ''));
}

function storedLandedPerUnit(row, inventoryUnit) {
  const rawLanded = Number(row.landed_unit_price) || Number(row.normalized_unit_price);
  if (!(rawLanded > 0)) return null;
  const fromUnit = normalizeInventoryUnit(row.unit_normalized || '');
  const toUnit = normalizeInventoryUnit(inventoryUnit || '');
  if (!fromUnit || !toUnit) return null;
  if (fromUnit === toUnit) return Number(rawLanded.toFixed(4));
  const factor = convertInventoryQuantity(1, toUnit, fromUnit);
  return factor != null && factor > 0 ? Number((rawLanded * factor).toFixed(4)) : null;
}

function deliveredPerUnitOf(row, unit) {
  const rawPrice = vendorPackPrice(row);
  const packSize = packFor({ row }, unit).pack?.pack;
  if (rawPrice > 0) {
    const cost = packCostCents(row);
    if (cost.cents > 0 && packSize > 0) {
      return { perUnit: Number((cost.cents / 100 / packSize).toFixed(4)), plusShipping: Boolean(cost.plusShipping) };
    }
    const landed = storedLandedPerUnit(row, unit);
    if (landed > 0) return { perUnit: landed, plusShipping: Boolean(extraDelivery(row)) };
    if (packSize > 0) {
      const net = Math.max(0.01, rawPrice + Number(row.shipping_estimate || 0) - Number(row.rebate_estimate || 0));
      return { perUnit: Number((net / packSize).toFixed(4)), plusShipping: Number(row.hazmat_fee_estimate) > 0 };
    }
  }
  const landed = storedLandedPerUnit(row, unit);
  return { perUnit: landed, plusShipping: Boolean(extraDelivery(row)) };
}

function findActiveDeal({ pricing = [], unit = null, dealEmail = null } = {}) {
  const promos = (pricing || []).filter(isPromoPricingRow);
  if (promos.length) {
    const ranked = promos
      .map((row) => ({ row, ...deliveredPerUnitOf(row, unit) }))
      .sort((a, b) => (Number(a.plusShipping) - Number(b.plusShipping)) || ((a.perUnit ?? Infinity) - (b.perUnit ?? Infinity)));
    const best = ranked[0];
    const exp = best.row.expires_at ? new Date(best.row.expires_at) : null;
    const endsAt = exp && !Number.isNaN(exp.getTime()) ? etDateString(exp) : null;
    return {
      kind: 'promo_price',
      vendorName: best.row.vendor_name || null,
      deliveredPerUnit: best.perUnit,
      plusShipping: Boolean(best.plusShipping),
      unit,
      endsAt,
    };
  }
  if (dealEmail) {
    return {
      kind: 'deal_email',
      vendorName: dealEmail.vendorName || null,
      subject: dealEmail.subject || null,
      deliveredPerUnit: null,
      plusShipping: false,
      unit,
      endsAt: dealEmail.endsAt || null,
    };
  }
  return null;
}

// The live deal email to show beside each product, Map(product id -> deal): the shared reader's (siteone-deals-digest.js), one that
// names the product before a store's offer on any order. In a savepoint, so a failed read never costs the list.
async function readRecentDealEmails(knex, items, now) {
  if (!items.length) return new Map();
  try {
    const { readLiveDeals, dealsOn } = require('./siteone-deals-digest');
    const { live, catalog } = await savepointRead(knex, async (conn) => {
      const found = await readLiveDeals({ conn, now });
      return { live: found, catalog: found.length ? (await conn('products_catalog').where('active', true).select('name')).map((r) => r.name) : [] };
    });
    const best = (item) => {
      const deals = dealsOn(live, { names: [item.name], stores: item.stores, catalog });
      return deals.find((deal) => deal.namesItem) || deals[0];
    };
    return new Map(items.map((item) => [String(item.id), best(item)]).filter(([, deal]) => deal)
      .map(([id, deal]) => [id, { vendorName: deal.store, subject: deal.subject || null, endsAt: deal.endsOn }]));
  } catch (err) {
    logger.warn(`[weekly-buy] deal emails not read, the list has none: ${err.message}`);
    return new Map();
  }
}

// One catalog row, its eligible price rows and the clock, as the planner reads it.
function toPlanProduct({ row, pricing, now, floorKey = null, onOrder = 0, dealEmail = null }) {
  return {
    id: row.id, name: row.name, unit: row.inventory_unit,
    onHand: row.inventory_on_hand == null || row.inventory_on_hand === '' ? null : Number(row.inventory_on_hand),
    onOrder,
    hold: fertilizerBlackoutHold(row, now),
    floorKey,
    catalogRow: row, pricingRows: pricing,
    activeDeal: findActiveDeal({ pricing, unit: row.inventory_unit, dealEmail }),
    ...priceView(pickPriceRow(pricing, row), row.inventory_unit),
  };
}

// The pack and the price of ONE picked price row: the pack in stock units, its label, its delivered cost.
function priceView(picked, unit) {
  const { pack, countOrder } = packFor(picked, unit);
  const price = vendorPackPrice(picked.row);
  const cost = countOrder ? { cents: null, plusShipping: false } : packCostCents(picked.row);
  return {
    picked, pack, countOrder,
    packLabel: String(picked.row?.quantity || '').trim() || null,
    price: Number.isFinite(price) ? price : null,
    packCents: cost.cents, plusShipping: cost.plusShipping,
  };
}

// ---- the technician's branch -------------------------------------------------------------------------------------
// A price row can be for one branch of a supplier (vendor_pricing.branch_name, e.g. "Sarasota"). A technician's supply
// store is free text ("SiteOne Sarasota"). A row matches the store when its branch name, as whole words, is a run of
// the store's words. Case, spacing and punctuation are ignored; nothing else is: no spelling or abbreviation matching.
const wordsOf = (text) => String(text || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
function hasWordRun(haystack, run) {
  return run.length > 0 && haystack.some((_, i) => run.every((w, j) => haystack[i + j] === w));
}

// The product as this store sees it: the price row of its branch when one exists (the catalog's vendor choice still
// holds; the supplier the store names wins among several; then the lower price), else the product as picked, marked
// `otherBranch` so the line says the price is not from the store's branch. No store: the product, unmarked.
function productForStore(product, store) {
  const storeWords = wordsOf(store);
  if (!storeWords.length) return product;
  const vendorId = product.catalogRow.auto_reorder_vendor_id;
  // Store words beyond the branch name name a supplier ("SiteOne" in "SiteOne Sarasota"): such a store needs the row's vendor
  // AND branch to match, so another vendor's "Sarasota" row never clears the note. A store of the branch name alone needs the branch.
  const supplierNamed = (r) => hasWordRun(storeWords, wordsOf(r.vendor_name));
  const namesSupplier = (r) => storeWords.length > wordsOf(r.branch_name).length;
  const branchRows = product.pricingRows.filter((r) => (!vendorId || r.vendor_id === vendorId) && hasWordRun(storeWords, wordsOf(r.branch_name)) && (!namesSupplier(r) || supplierNamed(r)));
  if (!branchRows.length) return { ...product, otherBranch: true };
  const supplierHit = (r) => (supplierNamed(r) ? 0 : 1);
  const price = (r) => Number(r.price_amount ?? r.price) || Infinity;
  const row = [...branchRows].sort((a, b) => supplierHit(a) - supplierHit(b) || price(a) - price(b))[0];
  const picked = { row, vendorName: row.vendor_name, vendor: { code: row.vendor_code, name: row.vendor_name } };
  return { ...product, ...priceView(picked, product.unit), otherBranch: false };
}

function weekVisits(knex, { fromDate, weekEnd }) {
  return knex('scheduled_services as ss')
    .whereBetween('ss.scheduled_date', [fromDate, weekEnd])
    .where((q) => q.whereNull('ss.status').orWhereNotIn('ss.status', FINISHED_STATUSES))
    // An estimate-slot hold (customer_id NULL with a reservation stamp, live or awaiting cleanup) is not a booking;
    // a pending booking has a customer or no stamp. Same rule as scheduling/occupancy.js (includeHolds: false).
    .where((q) => q.whereNotNull('ss.customer_id').orWhereNull('ss.reservation_expires_at'))
    .select('ss.id', 'ss.technician_id', 'ss.service_type', 'ss.scheduled_date', 'ss.is_callback', 'ss.service_key_snapshot', 'ss.service_id', 'ss.is_recurring', 'ss.customer_id', 'ss.property_id', 'ss.window_start',
      'ss.followup_source_service_id', 'ss.recurring_parent_id', 'ss.recurring_ongoing', 'ss.service_category_snapshot', 'ss.customer_request', 'ss.customer_request_pests', 'ss.notes', 'ss.roach_kind');
}

// What each visit's close-out will be, read the way the close-out reads it (its completion profile): an
// internal-only consultation (a Waves Assessment) and a project-backed completion (the WDO inspection) change
// which per-completion supplies it consumes. One profile read per distinct service identity.
async function withCompletionKind(visits, knex) {
  const { resolveCompletionProfileForScheduledService, resolveCompletionDeliveryPosture } = require('../service-completion-profiles');
  const kinds = new Map();
  const out = [];
  for (const v of visits) {
    const key = [v.service_id, v.service_key_snapshot, v.service_type, v.is_recurring].join('|');
    if (!kinds.has(key)) {
      const profile = await resolveCompletionProfileForScheduledService(v, knex);
      const { isInternalOnly } = resolveCompletionDeliveryPosture({ typedFindingsType: profile.findingsType || null, completionMode: profile.completionMode });
      kinds.set(key, {
        internal_only: isInternalOnly, project_type: profile.projectType || null,
        profile_service_key: profile.serviceKey || null, typed_findings: Boolean(profile.findingsType),
      });
    }
    out.push({ ...v, ...kinds.get(key) });
  }
  return out;
}

async function addonsByVisit(ids, conn) {
  const rows = await conn('scheduled_service_addons as a').leftJoin('services as s', 'a.service_id', 's.id').whereIn('a.scheduled_service_id', ids).orderBy(['a.created_at', 'a.id'])
    .select('a.scheduled_service_id', 'a.service_name as name', conn.raw('COALESCE(a.service_category_snapshot, s.category) as category'), conn.raw('COALESCE(a.service_key_snapshot, s.service_key) as "serviceKey"'));
  const found = new Map();
  for (const row of rows) found.set(row.scheduled_service_id, [...(found.get(row.scheduled_service_id) || []), row]);
  return found;
}

const identityOf = (v, service) => ({ serviceKey: v.service_key_snapshot || service?.service_key || null, serviceCategory: v.service_category_snapshot || service?.category || null });

// What each visit's own job card takes, beside what the lawn forecast and the pest house mix already plan (those visits are read
// for their add-ons alone). The identity is the card's: the booking's snapshot, else the live service row.
async function withCardUse(visits, conn) {
  if (!visits.length) return visits;
  const { plannedVisitUse, loadCatalog } = require('../job-card');
  const { isLaterPackageVisit } = require('../protocol-package-stage');
  const { cardKeyFor } = require('../reservice-pest-card');
  const { bookedCardKey } = require('../mosquito-rotation');
  const services = new Map((await conn('services').whereIn('id', [...new Set(visits.map((v) => v.service_id).filter(Boolean))]).select('id', 'service_key', 'category')).map((s) => [s.id, s]));
  const addons = await addonsByVisit(visits.map((v) => v.id), conn);
  // Read without stock counts, so a product that is out is still planned and bought, not replaced by its card's backup.
  const catalog = (await loadCatalog(conn)).map((product) => ({ ...product, inventory_on_hand: null }));
  const out = [];
  for (const v of visits) {
    const identity = identityOf(v, services.get(v.service_id));
    // A re-service booked for a named pest takes that card's products, not the house mix.
    const cardKey = cardKeyFor(v, identity.serviceKey);
    const pest_card = cardKey !== identity.serviceKey;
    const hostPlanned = detectServiceLine(v.service_type) === 'lawn' || isPestHouseMixVisit({ ...v, pest_card });
    const own = addons.get(v.id) || [];
    if (hostPlanned && !own.length) { out.push(v); continue; }
    out.push({ ...v, pest_card, use: plannedVisitUse({
      serviceType: v.service_type, scheduledDate: dateOnlyString(v.scheduled_date), addons: own,
      ...identity, cardKey: await bookedCardKey(conn, v, identity.serviceKey),
      isFollowup: v.followup_source_service_id != null || await isLaterPackageVisit(conn, v),
    }, { catalog, hostPlanned }) });
  }
  return out;
}

// What is already bought and not yet in stock, per product, in the product's stock unit: a request marked
// ordered, and an automatic order that is placing or was placed and is not revoked (the live-order rule of
// order-dispatch findLiveAutoOrder). An open request with no order is not supply. The quantity is what the
// order actually holds (orderedQuantityFor: packages round up), else the request's own figure.
async function readOnOrder(knex, ids) {
  if (!ids.length) return [];
  return knex('product_restock_requests as prr')
    .leftJoin('vendor_orders as vo', function liveOrder() {
      this.on('vo.restock_request_id', 'prr.id')
        .andOn(knex.raw(liveOrderSql('vo')));
    })
    .whereIn('prr.product_id', ids)
    .where((q) => q.where('prr.status', 'ordered').orWhere((live) => live.whereNotNull('vo.id').whereRaw(RECEIVED_SETTLES_SQL)))
    .select('prr.id', 'prr.product_id', 'prr.requested_quantity', 'prr.unit', 'vo.request_payload', 'vo.status as order_status');
}

const asObject = (value) => (typeof value === 'string' ? (() => { try { return JSON.parse(value) || {}; } catch { return {}; } })() : (value || {}));

// Sum the on-order rows per product in its stock unit; a row that does not convert is reported, not guessed.
function onOrderByProduct(orderRows, units, problems, unsettled) {
  const total = new Map();
  for (const row of orderRows) {
    // Counted as on order (no duplicate buy), but a claim still being placed, or parked for review after submit, is not
    // confirmed yet: the list says so until it settles as placed.
    if (['placing', 'needs_review'].includes(row.order_status)) unsettled.add(String(row.product_id));
    const held = Number(asObject(row.request_payload).orderedQuantity);
    const qty = held > 0 ? held : Number(row.requested_quantity);
    const unit = units.get(String(row.product_id));
    // Receive reads a request with no unit in the product's stock unit (inventory-operations restockActionPlan: request.unit || inventory_unit).
    const rowUnit = row.unit || unit;
    const same = normalizeInventoryUnit(rowUnit) === normalizeInventoryUnit(unit);
    const converted = same ? qty : convertInventoryQuantity(qty, rowUnit, unit);
    if (converted == null || !(converted > 0)) {
      problems.add(String(row.product_id));
      continue;
    }
    total.set(String(row.product_id), exact((total.get(String(row.product_id)) || 0) + converted));
  }
  return total;
}

// Returns { products, onOrderProblems, onOrderUnsettled }. Callers read it inside ONE snapshot (inSnapshot): stock and what is on order
// must be the same moment, or a receive between the two reads is counted twice (or missed).
async function readCatalog(knex, { ids, mixRows, now, deals = true }) {
  const rows = ids.length
    ? await knex('products_catalog as pc')
      .leftJoin('vendors as v', 'v.id', 'pc.auto_reorder_vendor_id')
      .whereIn('pc.id', ids)
      .select('pc.id', 'pc.name', 'pc.inventory_on_hand', 'pc.inventory_unit', 'pc.auto_reorder_vendor_id',
        ...FERTILIZER_COLUMNS.map((c) => `pc.${c}`), 'v.name as vendor_name', 'v.code as vendor_code')
    : [];
  const pricing = ids.length
    ? await eligibleVendorPricing(
      knex('vendor_pricing').leftJoin('vendors as pv', 'pv.id', 'vendor_pricing.vendor_id').whereIn('vendor_pricing.product_id', ids),
    ).select('vendor_pricing.product_id', 'vendor_pricing.vendor_id', 'vendor_pricing.quantity', 'vendor_pricing.is_best_price',
      'vendor_pricing.vendor_sku', 'vendor_pricing.branch_name', 'vendor_pricing.price', 'vendor_pricing.price_amount', 'vendor_pricing.tax_rate',
      'vendor_pricing.shipping_cost', 'vendor_pricing.shipping_estimate', 'vendor_pricing.hazmat_fee_estimate', 'vendor_pricing.rebate_estimate',
      'vendor_pricing.landed_cost', 'vendor_pricing.landed_unit_price', 'vendor_pricing.unit_normalized', 'vendor_pricing.normalized_unit_price', 'vendor_pricing.price_per_oz',
      'vendor_pricing.source_type', 'vendor_pricing.vendor_product_url', 'vendor_pricing.expires_at',
      'pv.name as vendor_name', 'pv.code as vendor_code')
    : [];
  const pricingOf = (id) => pricing.filter((p) => String(p.product_id) === String(id));
  const dealEmails = await readRecentDealEmails(knex, (deals ? rows : []).map(({ id, name }) => ({ id, name, stores: pricingOf(id).map((p) => p.vendor_name).filter(Boolean) })), now);
  const onOrderProblems = new Set();
  const onOrderUnsettled = new Set();
  const onOrder = onOrderByProduct(await readOnOrder(knex, ids), new Map(rows.map((r) => [String(r.id), r.inventory_unit])), onOrderProblems, onOrderUnsettled);
  const floorKeyOf = new Map(mixRows.matched.map((m) => [String(m.product.id), m.entry.key]));
  const products = new Map(rows.map((row) => [String(row.id), toPlanProduct({
    row, now, floorKey: floorKeyOf.get(String(row.id)) || null, onOrder: onOrder.get(String(row.id)) || 0,
    pricing: pricingOf(row.id), dealEmail: dealEmails.get(String(row.id)) || null,
  })]));
  return { products, onOrderProblems, onOrderUnsettled };
}

// `deals: false` for a reader that shows no sale note: finding one reads and parses a month of store sale emails.
async function readPlanProducts({ knex = db, ids, now, deals = true }) {
  return (await inSnapshot(knex, (conn) => readCatalog(conn, { ids, mixRows: { matched: [] }, now, deals }))).products;
}

// One consistent read: a read-only REPEATABLE READ transaction, so every statement sees the same moment. A caller
// that already holds a transaction (the dry-run script, tests) keeps it; its own isolation applies.
function inSnapshot(knex, read) {
  return knex.isTransaction ? read(knex) : knex.transaction(read, { isolationLevel: 'repeatable read', readOnly: true });
}

// A warning about the whole list belongs on every list it affects, or a list with nothing short would be closed
// as "nothing to buy" while the list is incomplete.
function warnGroups(groups, affected, text) {
  for (const g of groups.values()) if (affected(g)) g.extra.add(text);
}

// Navigator SC stays on a visit's mix only where the home's yearly label limit leaves room (one batched ledger
// read for every home this week, judged in visit order); an unknown count leaves it off, as the close-outs do.
async function withTaurusAnswer(visits, { knex, now, mix }) {
  if (!mix.matched.some((m) => m.entry.key === 'navigator_sc')) return { visits, failed: false };
  const mixVisits = visits.filter((v) => isPestHouseMixVisit(v));
  const { fits, failed } = await projectTaurusEligibility(mixVisits, { knex, now });
  return { visits: visits.map((v) => (fits.has(v.id) ? { ...v, taurus_ok: fits.get(v.id) } : v)), failed };
}

const TAURUS_FAILED = 'Navigator SC yearly counts could not be read, so Navigator is left out of every pest visit this week.';
const LAWN_CAPPED = `The lawn forecast stopped at ${FORECAST_VISIT_LIMIT} visits, so lawn needs may read low.`;

/**
 * The buy list for the ET week containing `now` (Monday to Saturday), from
 * `fromDate` (default: today, not before Monday) forward.
 */
async function buildWeeklyBuyList({ knex = db, now = new Date() } = {}) {
  const { weekStart, weekEnd, fromDate } = weekBounds(now);
  // EVERYTHING the list reads, in one snapshot: a close-out between the visit read and the stock read would otherwise
  // count the visit and its stock use twice. Nothing is written here.
  const read = await inSnapshot(knex, (conn) => readWeek(conn, { now, fromDate, weekEnd }));
  const { groups, products, techs, kit, onOrderProblems, onOrderUnsettled, taurusFailed, lawnCapped } = read;
  for (const pid of read.demandIds) {
    if (!products.has(pid)) warnGroups(groups, (g) => g.demand.has(pid), 'A product with scheduled need is no longer in the catalog, so its need is left out.');
  }
  for (const pid of onOrderProblems) warnGroups(groups, (g) => g.demand.has(pid), 'An order already placed is in a unit that does not convert to its stock unit, so it is not counted as on order.');
  for (const pid of onOrderUnsettled) warnGroups(groups, (g) => g.demand.has(pid), 'An order is being placed or waiting for review and is not confirmed yet: it is counted as on order for now.');
  if (kit.some((p) => serviceLinesInvalid(p.per_completion_service_lines))) warnGroups(groups, () => true, 'A per-visit supply has service lines that are not a list, so its need is left out.');
  if (taurusFailed) warnGroups(groups, (g) => g.mixVisit, TAURUS_FAILED);
  if (lawnCapped) warnGroups(groups, (g) => g.hasLawn, LAWN_CAPPED);
  const listWarnings = [taurusFailed && TAURUS_FAILED, lawnCapped && LAWN_CAPPED].filter(Boolean);
  const planned = planGroups({ groups, products, techs, trucks: read.trucks });
  const unassigned = planned.get(UNASSIGNED) || groupEntry({ key: UNASSIGNED, group: newGroup(), lines: [], notes: [], sharing: new Map(), techs });
  planned.delete(UNASSIGNED);
  return {
    weekStart, weekEnd, fromDate,
    technicians: [...planned.values()],
    unassigned,
    warnings: [...new Set([...listWarnings, ...[...groups.values()].flatMap((g) => [...g.extra])])],
  };
}

// Every read of the week, on one connection (the caller's snapshot): visits and their close-out kinds, technicians, the
// lawn forecast, the catalog (house mix, kit, stock), prices, what is on order, and Navigator's yearly ledger. Returns what
// the pure planning needs.
async function readWeek(conn, { now, fromDate, weekEnd }) {
  const visits = await withCardUse(await withCompletionKind(await weekVisits(conn, { fromDate, weekEnd }), conn), conn);
  const techIds = [...new Set(visits.map((v) => v.technician_id).filter(Boolean))];
  const techRows = techIds.length ? await conn('technicians').whereIn('id', techIds).select('id', 'name', 'supply_store') : [];
  const techs = new Map(techRows.map((t) => [String(t.id), { name: t.name, supplyStore: t.supply_store }]));

  const { buildWaveGuardInventoryForecast } = require('../waveguard-inventory-forecast');
  const forecast = await buildWaveGuardInventoryForecast({ knex: conn, startDate: fromDate, endDate: weekEnd, limit: FORECAST_VISIT_LIMIT, narrow: { excludeStatuses: FINISHED_STATUSES, bookedOnly: true } });

  // In the close-out's own catalog order (category, then name: admin-dispatch products/catalog, pest-recap): where several rows match a mix
  // identity, the first one wins, the same row the close-out picks (id only breaks a tie).
  const mixCandidates = await conn('products_catalog').where('active', true).orderBy('category').orderBy('name').orderBy('id').select('id', 'name', 'inventory_unit');
  const mix = resolveHouseMix(mixCandidates);
  const kit = await conn('products_catalog').where('active', true).where('per_completion_usage', '>', 0)
    .select('id', 'per_completion_usage', 'per_completion_service_lines', 'inventory_unit');

  const { visits: withTaurus, failed: taurusFailed } = await withTaurusAnswer(visits, { knex: conn, now, mix });
  const groups = deriveDemand({ visits: withTaurus, forecast, mix, kit });
  const demandIds = new Set([...groups.values()].flatMap((g) => [...g.demand.keys()]));
  const catalog = await readCatalog(conn, { ids: [...demandIds], mixRows: mix, now });
  const trucks = await splitOf([...catalog.products.values()].map(({ catalogRow }) => catalogRow), conn);
  return { trucks, groups, techs, kit, demandIds, taurusFailed, lawnCapped: (forecast.serviceCount || 0) >= FORECAST_VISIT_LIMIT, ...catalog };
}

const readDays = ({ knex, now, fromDate, toDate }) => inSnapshot(knex, (conn) => readWeek(conn, { now, fromDate, weekEnd: toDate }));

function demandOf({ groups, products, trucks = new Map() }) {
  const out = new Map();
  for (const [key, { demand }] of groups) {
    for (const [id, { qty, unit }] of demand) {
      const product = products.get(id);
      const amount = product && convertInventoryQuantity(qty, unit, product.unit);
      if (!(amount > 0)) continue;
      const had = out.get(id);
      const truck = trucks.get(id)?.trucks.find(({ technicianId }) => technicianId === key);
      const byTechnician = truck ? { ...had?.byTechnician, [key]: { need: amount, held: truck.amount } } : had?.byTechnician;
      out.set(id, { demand: exact((had?.demand || 0) + amount), onHand: product.onHand, onOrder: product.onOrder || 0, ...(byTechnician && { byTechnician }) });
    }
  }
  return out;
}

/**
 * What the visits booked from `fromDate` to `toDate` take, company-wide: Map(product id -> { demand, onHand, onOrder }) in the
 * product's stock unit (stock-outlook.js), with each truck's part once there are two ({ byTechnician: { id: { need, held } } }), all from one database snapshot. A demand that does not convert to it is left out, never guessed.
 */
async function readUpcomingDemand({ knex = db, now = new Date(), fromDate, toDate }) {
  return demandOf(await readDays({ knex, now, fromDate, toDate }));
}

/**
 * The same amounts for telling staff they need not buy: Map(product id -> amount). Throws when a booked lawn visit's need is not fully
 * known; a product with an amount that does not convert counts as needed without limit. A visit with no set amounts is not
 * caught here: only recent use speaks for it.
 */
async function readFullDemand({ knex = db, now = new Date(), fromDate, toDate }) {
  const week = await readDays({ knex, now, fromDate, toDate });
  const groups = [...week.groups.values()];
  const partial = groups.some((g) => g.lawnNoPlan || g.lawnNoUsable || g.lawnPartial || g.lawnMismatch.size);
  if (partial || week.lawnCapped || week.taurusFailed) throw new Error('booked needs are not fully known');
  const converts = (id, { qty, unit }) => convertInventoryQuantity(qty, unit, week.products.get(id)?.unit) != null;
  const unknown = groups.flatMap((g) => [...g.unitProblems, ...[...g.demand].filter(([id, need]) => !converts(id, need)).map(([id]) => id)]);
  return new Map([...[...demandOf(week)].map(([id, { demand }]) => [id, demand]), ...unknown.map((id) => [id, Infinity])]);
}

module.exports = {
  buildWeeklyBuyList, readUpcomingDemand, readFullDemand, readPlanProducts, lowItem, totalsOf, weekBounds, deriveDemand, planGroups, toPlanProduct, findActiveDeal, readRecentDealEmails, withCompletionKind, UNASSIGNED, FORECAST_VISIT_LIMIT,
};
