/**
 * The "Weed spots" entry of the lawn Fast Complete sheet (GATE_LAWN_SPOT_RULES, owner 2026-10-08).
 * The protocol rows already say how the weed products belong together, so the group is read from
 * that data and never from product names:
 *
 *   lead         the add-on the other add-ons name in gates.tankMixWith (Celsius WG)
 *   members      the add-ons that name it (Certainty, the nonionic surfactant)
 *   replacement  the add-on whose gates.trigger is celsius_annual_cap_reached (Blindside)
 *
 * One tap adds the lead and its members. Once the lead is at its yearly cap the tap adds the
 * replacement in their place, and once the replacement is capped too there is nothing to add. A
 * product is "at its cap" when the plan's own limit reader (v13VisitLimits, the call the plan makes
 * for a selected product) returns a hard block for it; nothing is counted again here, and a limit
 * read that failed reads as capped, as it does in the plan.
 *
 * The Celsius WG label allows no adjuvant above SURFACTANT_MAX_TEMP_F, so the surfactant member is
 * left out at that air temperature or hotter. The temperature is read once, only when a surfactant
 * would be added, and any failure (no coordinates, no station, a slow answer, an old reading) is
 * "unknown": the surfactant is then added with a reminder, never silently dropped.
 *
 * Reads only. The result rides the tech context (plannedProducts.weedMix); no customer payload.
 */
const logger = require('./logger');
const { isValidRateUnit } = require('./inventory-units');

// Celsius WG label: no adjuvant at 90 F air temperature or above (lawn-program-scope label checks,
// 2026-10-01).
const SURFACTANT_MAX_TEMP_F = 90;
// The sheet must never wait on a weather station: past this the temperature is unknown.
const TEMP_TIMEOUT_MS = 2500;
// A cached station reading older than this is not "current".
const TEMP_MAX_AGE_MS = 90 * 60 * 1000;

const REPLACEMENT_TRIGGER = 'celsius_annual_cap_reached';

const SURFACTANT_LEFT_OUT = `Surfactant left out: it is ${SURFACTANT_MAX_TEMP_F}°F or hotter.`;
const SURFACTANT_CHECK_NOTE = `Leave the surfactant out if it is ${SURFACTANT_MAX_TEMP_F}°F or hotter.`;
const WEED_LIMIT_REACHED = 'The yearly weed-spray limit is reached for this lawn.';

const norm = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const shortName = (name) => String(name || '').trim().split(/\s+/)[0] || String(name || '');
const idOf = (item) => String(item.product.id);

/**
 * The weed group in a list of plan add-on items (each with `product` and the staged row's
 * `gates`): `{ lead, members, replacement }`, or null when no add-on is named as a tank-mix lead.
 * Pure.
 */
function weedMixGroup(items) {
  const list = (Array.isArray(items) ? items : []).filter((item) => item?.product?.id);
  const byName = new Map();
  for (const item of list) {
    byName.set(norm(item.product.name), item);
    if (item.substitution?.originalProductName) byName.set(norm(item.substitution.originalProductName), item);
  }
  const tied = list.map((item) => ({ item, lead: byName.get(norm(item.gates?.tankMixWith)) }))
    .filter(({ item, lead }) => lead && lead !== item);
  if (!tied.length) return null;
  const lead = tied[0].lead;
  const members = tied.filter((entry) => entry.lead === lead).map((entry) => entry.item);
  const replacement = list.find((item) => item !== lead && !members.includes(item) && item.gates?.trigger === REPLACEMENT_TRIGGER) || null;
  return { lead, members, replacement };
}

const LIMITS_UNREAD = 'The weed-spray limits could not be checked. Use Other product for what you sprayed.';
// application-limits' type for the yearly application count (checkLimits).
const YEARLY_CAP = 'annual_max_apps';

// The air temperature (F) at the property right now, or null for anything but a fresh number.
async function currentTempF(svc) {
  let timer;
  try {
    const { resolvePropertyCoordinates } = require('./property-coordinates');
    const coordinates = await resolvePropertyCoordinates(svc.customer_id, svc.property_id ?? null);
    if (!coordinates) return null;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), TEMP_TIMEOUT_MS); });
    const current = await Promise.race([require('./fawn-weather').getCurrent(coordinates), timeout]);
    if (!current || current.station === 'unavailable' || current.temp_f == null) return null;
    const temp = Number(current.temp_f);
    // The reading's own time: `timestamp` is when the response was normalized, so a stale station
    // reading would pass on it. No observation time reads as unknown.
    const at = Date.parse(current.observation_time);
    if (!Number.isFinite(temp) || !Number.isFinite(at) || Date.now() - at > TEMP_MAX_AGE_MS) return null;
    return temp;
  } catch (err) {
    logger.warn(`[lawn-weed-mix] air temperature unavailable for ${svc.id}: ${err?.code || err?.name || 'Error'}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// The surfactant is the member that states a concentration (a percent of the tank), not a rate.
const isSurfactant = (item) => !!item.gates?.concentration;

/** The add-ons a one-time weed visit's one tap is built from: the lead and the surfactant. What else the program mixes in (Certainty) stays its own add-on. */
function goToAddOns(items) {
  const group = weedMixGroup(items);
  const extra = (group?.members || []).filter((item) => !isSurfactant(item));
  return items.filter((item) => !extra.includes(item));
}

// Lead mode: the lead and its open members, with the surfactant judged by the air temperature.
async function leadMix({ base, lead, members, isCapped, svc, readTemp = () => currentTempF(svc) }) {
  // A member at its own yearly cap stays off the tap, as the lead does.
  const open = members.filter((item) => !isCapped(item));
  const surfactant = open.find(isSurfactant) || null;
  let tempF = null;
  let surfactantNote = null;
  let included = !!surfactant;
  if (surfactant) {
    tempF = await readTemp();
    if (tempF == null) surfactantNote = SURFACTANT_CHECK_NOTE;
    else if (tempF >= SURFACTANT_MAX_TEMP_F) { included = false; surfactantNote = SURFACTANT_LEFT_OUT; }
  }
  const leftOut = members.filter(isCapped).map((item) => `${shortName(item.product.name)} yearly limit reached; left out.`);
  return {
    ...base,
    mode: 'lead',
    productIds: [lead, ...open.filter((item) => item !== surfactant || included)].map(idOf),
    note: [surfactantNote, ...leftOut].filter(Boolean).join(' ') || null,
    surfactant: surfactant ? { productId: idOf(surfactant), included, note: surfactantNote } : null,
    tempF,
  };
}

/**
 * The context's `plannedProducts.weedMix`, or null when the add-ons hold no weed group.
 *   mode            'lead' (the tap adds productIds: the lead and its members), 'replacement' (the
 *                   replacement alone), 'none' (the yearly limit is reached, nothing to add) or
 *                   'unavailable' (the limits could not be read: nothing is offered)
 *   productIds      what the tap adds, in order
 *   blockedIds      the group's products a limit that was READ forbids (every mode)
 *   groupProductIds every product the entry stands for; the add-ons list shows none of them on its own
 *                   (the search lists the ones no read limit forbids)
 *   replacementProductId  the replacement's id, or null
 *   note            the one line under the entry, or null
 *   surfactant      { productId, included, note } in lead mode, else null
 *   noAreaProductIds members whose rate is not per area (a concentration): they figure no amount
 *                   and need no area
 *   tempF           the air temperature used, or null when unknown / not read
 *   byPlace         (`places: true`, GATE_LAWN_TROUBLE_AREAS) the same decision for each place of the lawn,
 *                   `{ [placeId]: { mode, productIds, note, surfactant, tempF } }`: the yearly limits are
 *                   judged per place for a spot application, so one place can be at the cap while another
 *                   still takes the lead. The top-level fields then follow the first place that can take the
 *                   lead, else the first that can take the replacement, else the lawn-wide decision.
 * `addOns` are the plan's raw add-on items; `svc` the visit row (customer_id, property_id, id,
 * scheduled_date); `structured` the plan's structured protocol.
 */
async function buildWeedMix({ addOns, svc, structured, knex, places = null }) {
  const group = weedMixGroup(addOns);
  if (!group) return null;
  const { lead, members, replacement } = group;
  const all = [lead, ...members, ...(replacement ? [replacement] : [])];
  const groupProductIds = all.map(idOf);
  const base = {
    mode: 'none', productIds: [], groupProductIds, replacementProductId: replacement ? idOf(replacement) : null,
    note: null, surfactant: null, noAreaProductIds: members.filter(isSurfactant).map(idOf), tempF: null,
  };
  const readLimits = async (place) => {
    const engine = require('./waveguard-plan-engine');
    const rows = engine.v13ProtocolRows(structured);
    const selected = all.map((item) => ({ selected: true, product: item.product }));
    return (await engine.v13VisitLimits(knex, svc, selected, rows, {}, ...(place ? [{ place }] : []))).capped;
  };
  let capped;
  try {
    capped = await readLimits(null);
  } catch (err) {
    logger.warn(`[lawn-weed-mix] limits unavailable for ${svc.id}: ${err?.code || err?.name || 'Error'}`);
    return { ...base, mode: 'unavailable', note: LIMITS_UNREAD, blockedIds: [] };
  }
  // The air temperature is read once, however many places are judged.
  let tempRead = null;
  const readTemp = () => (tempRead = tempRead || currentTempF(svc));
  const wide = await decideMix({ base, lead, members, replacement, all, capped, svc, readTemp });
  if (!places || !places.length) return wide;
  // A place judged on its own can only be more open than the lawn: with nothing capped lawn-wide, every place
  // takes the lawn-wide decision as it is.
  const byPlace = {};
  for (const place of places) {
    byPlace[place] = capped.size
      ? await decideAtPlace({ place, base, lead, members, replacement, all, svc, readTemp, readLimits })
      : wide;
  }
  const best = places.find((place) => byPlace[place].mode === 'lead') || places.find((place) => byPlace[place].mode === 'replacement');
  // A member whose limit could not be read at ANY place stays reachable by the search and is never dropped by reconciliation
  // (`unreadableIds`, additive, places only): at a place whose read failed, the members not read as forbidding there.
  const unreadableIds = [...new Set(places.filter((place) => byPlace[place].mode === 'unavailable')
    .flatMap((place) => groupProductIds.filter((id) => !(byPlace[place].blockedIds || []).includes(id))))];
  return { ...(best ? byPlace[best] : wide), ...(unreadableIds.length ? { unreadableIds } : {}), byPlace };
}

// One place's decision: its own limit read, failing closed (unavailable) when the read throws.
async function decideAtPlace({ place, base, lead, members, replacement, all, svc, readTemp, readLimits }) {
  let here;
  try {
    here = await readLimits(place);
  } catch (err) {
    logger.warn(`[lawn-weed-mix] limits unavailable at ${place} for ${svc.id}: ${err?.code || err?.name || 'Error'}`);
    return { ...base, mode: 'unavailable', note: LIMITS_UNREAD, blockedIds: [] };
  }
  const decision = await decideMix({ base, lead, members, replacement, all, capped: here, svc, readTemp });
  // `amountBlocked`: a yearly AMOUNT limit shaped this place's answer. It was judged at the program dose, so the sheet drops it
  // when the tech changes a weed row's dose (/complete judges the entered dose and stays authoritative).
  return all.some((item) => (here.get(idOf(item)) || []).some((block) => block.type === 'annual_max_rate')) ? { ...decision, amountBlocked: true } : decision;
}

// One decision from one limit read (see buildWeedMix): the mode, what the tap adds and the line under the entry.
async function decideMix({ base, lead, members, replacement, all, capped, svc, readTemp }) {
  // v13VisitLimits fails closed per product: a read that failed comes back as a block with no limit type (a real limit
  // always names one). That is not a reached cap, so nothing is offered.
  const blocksOf = (item) => capped.get(idOf(item)) || [];
  // `blockedIds` (additive, read by the treatment guide only): the members whose limit WAS read as a named
  // limit, so a sibling's failed read never releases them. The mix is withheld as a whole either way.
  // `limitMessages` (additive, only when a limit was read): each limited member's own words, for the sheet's warning
  // (a limit is a warning, never a block: owner 2026-10-30).
  const messagesOf = (items) => Object.fromEntries(items.map((item) => [idOf(item), blocksOf(item).find((block) => block.type)?.message]).filter(([, message]) => message));
  const withMessages = (decision, items) => (Object.keys(messagesOf(items)).length ? { ...decision, limitMessages: messagesOf(items) } : decision);
  if (all.some((item) => blocksOf(item).some((block) => !block.type))) {
    const typed = all.filter((item) => blocksOf(item).some((block) => block.type));
    return withMessages({ ...base, mode: 'unavailable', note: LIMITS_UNREAD, blockedIds: typed.map(idOf) }, typed);
  }
  const isCapped = (item) => blocksOf(item).length > 0;
  // Every decision names the products a limit that was READ forbids (`blockedIds`): the sheet's search lists every
  // lawn product but these, so a member at its own yearly cap while the lead stays open is named too.
  base = { ...base, blockedIds: all.filter(isCapped).map(idOf) };
  base = withMessages(base, all.filter(isCapped));
  // Only the yearly count hands the visit to the replacement; any other limit on the lead (a
  // minimum interval, a blackout) just holds the weed mix, with the limit's own words.
  const yearlyCapped = (item) => blocksOf(item).some((block) => block.type === YEARLY_CAP);
  if (isCapped(lead) && !yearlyCapped(lead)) return { ...base, note: blocksOf(lead)[0].message || WEED_LIMIT_REACHED };
  if (isCapped(lead)) {
    if (replacement && !isCapped(replacement)) {
      return {
        ...base,
        mode: 'replacement',
        productIds: [idOf(replacement)],
        note: `${shortName(lead.product.name)} yearly limit reached; ${shortName(replacement.product.name)} is used in its place.`,
      };
    }
    return { ...base, note: WEED_LIMIT_REACHED };
  }
  return leadMix({ base, lead, members, isCapped, svc, readTemp });
}

// The mixes a sheet that records what was already sprayed offers for one decision: the decision's own, and the lead's whenever the
// decision does not offer it (at a limit, or the limits unread), with the reason as its note.
function reserviceMixes(mix) {
  // What the sheet left out of the first mix (a surfactant in the heat) is not said: the program settles it (owner 2026-12-26).
  if (mix.mode === 'lead') return [{ ids: mix.productIds, note: null }];
  const own = mix.productIds.length ? [{ ids: mix.productIds, note: mix.note }] : [];
  const ids = mix.groupProductIds.filter((id) => id !== mix.replacementProductId);
  const note = mix.mode === 'unavailable' ? 'The weed-spray limits could not be checked.' : mix.limitMessages?.[ids[0]] || mix.note;
  return [...own, { ids, note }];
}

/**
 * The month's weed mix for the lawn re-service sheet, which has no plan: the visit month's staged v13 rows for the lawn's grass, through
 * the same decision as the Complete sheet. `{ mixes: [{ items, note }], sprays }` (`items` shaped like the plan's add-ons: rate, unit, carrier): the
 * mix to use, and the first mix too when its replacement is due (it can still go on a side that is not at the limit). A limit is the mix's
 * note, never a missing mix (this records what was sprayed). Null: a gate off, a grass not on file or with no program, no staged rows, or a failed read (the sheet then keeps its product boxes).
 */
async function reserviceWeedMix(svc, knex) {
  const gates = require('../config/feature-gates');
  if (!gates.lawnSpotRulesLive() || !gates.lawnV13Live()) return null;
  try {
    const { grassType } = await require('./lawn-product-grass-warnings').loadVisitGrassProfile(svc, knex);
    if (!grassType) return null;
    const protocols = require('./lawn-protocol-operating-layer');
    const { v13ProtocolRows } = require('./waveguard-plan-engine');
    const { etCalendarDayOf, parseETDateTime } = require('../utils/datetime-et');
    const structured = protocols.summarizeProtocolContext(await protocols.getProtocolWindowContext(knex, {
      serviceDate: parseETDateTime(`${etCalendarDayOf(svc.scheduled_date)}T12:00`), grassTrack: grassType, planning: true, strict: true,
    }));
    const rows = v13ProtocolRows(structured);
    const addOns = (structured?.products || []).filter((row) => row.productId && row.applicationMode === 'spot')
      .map((row) => ({ product: { id: row.productId, name: row.productName }, gates: row.gates }));
    const mix = await buildWeedMix({ addOns, svc, structured, knex });
    // The month's other spot sprays, each with its water, and its rate when the program names one: the sheet enters them in gallons (owner 2026-12-26).
    const inMix = new Set(mix ? mix.groupProductIds : []);
    const { programRateFor } = require('./lawn-fast-complete');
    const itemsOf = (ids) => ids.map((id) => addOns.find((item) => idOf(item) === id))
      .map((item) => ({ productId: item.product.id, name: item.product.name, ...programRateFor(item, rows) }));
    const sprays = itemsOf([...new Set(addOns.map(idOf))].filter((id) => !inMix.has(id))).filter((item) => item.carrierGalPer1000);
    if (!mix && !sprays.length) return null;
    return { mixes: mix ? reserviceMixes(mix).map(({ ids, note }) => ({ items: itemsOf(ids), note })) : [], sprays };
  } catch (err) {
    logger.warn(`[lawn-weed-mix] re-service weed mix unavailable for ${svc.id}: ${err?.code || err?.name || 'Error'}`);
    return null;
  }
}

// Ten fills of the 4 gallon backpack: anything above is a typing slip.
const MAX_SPRAYED_GALLONS = 40;
// The application record's rate column holds nothing above this (decimal(8,4)): a larger one would fail the whole completion.
const MAX_RECORDED_RATE = 9999;

/** Gallons as sent, a number or its text, else null: anything else (true, a list) is no measurement. */
function measuredGallons(value) {
  const gallons = ['number', 'string'].includes(typeof value) ? Number(value) : NaN;
  return gallons > 0 && gallons <= MAX_SPRAYED_GALLONS ? gallons : null;
}

/**
 * What the technician measured on a weed spot: `{ lawnSprayedGallons: { v: 1, rows: [{ productId, gallons }] } }` to spread into
 * structured_notes, or `{}`. Only the gallons: no area is worked out from them. An unusable number is dropped and logged, never a refusal.
 */
function sprayedGallonsFreeze(products) {
  const rows = new Map();
  for (const row of Array.isArray(products) ? products : []) {
    if (!row?.productId || row.sprayedGallons == null || row.sprayedGallons === '') continue;
    const gallons = measuredGallons(row.sprayedGallons);
    if (gallons) rows.set(String(row.productId).toLowerCase(), gallons);
    else logger.warn('[lawn-weed-mix] sprayed gallons dropped: not a number from 0 to 40');
  }
  return rows.size ? { lawnSprayedGallons: { v: 1, rows: [...rows].map(([productId, gallons]) => ({ productId, gallons })) } } : {};
}

/** The gallons saved for one product of a visit, or null. */
function sprayedGallonsOf(structuredNotes, productId) {
  const rows = parsedNotes(structuredNotes)?.lawnSprayedGallons?.rows;
  const row = Array.isArray(rows) ? rows.find((entry) => String(entry?.productId).toLowerCase() === String(productId).toLowerCase()) : null;
  return Number(row?.gallons) > 0 ? Number(row.gallons) : null;
}

// More than any lawn takes (lawn-sheet-rows.js MOST_LAWN_GALLONS, MAX_SQFT): anything above is a slip.
const MOST_ENTRY_GALLONS = 1000;
const MOST_ENTRY_SQFT = 500000;
const numberTo = (value, most) => (Number(value) > 0 && Number(value) <= most ? Number(value) : null);

/**
 * What the technician entered for each lawn product, and what the sheet worked out from it (owner 2026-12-30):
 * `{ lawnSprayEntries: { v: 1, rows: [{ productId, entered, typed, gallons, estimatedSqft }] } }` to spread into structured_notes, or `{}`.
 * `entered` 'amount', 'gallons', 'sqft' or 'mix'; `typed` the numbers typed for this product. `estimatedSqft` nobody measured: it is
 * kept here for a spot spray, and is never printed for a customer (estimatedAreaIds).
 */
function sprayEntriesFreeze(products) {
  const rows = new Map();
  for (const { productId, sprayEntry: entry } of (Array.isArray(products) ? products : []).filter((row) => row?.productId && row.sprayEntry)) {
    if (!['amount', 'gallons', 'sqft', 'mix'].includes(entry.entered)) continue;
    const typed = ['amount', 'gallons', 'sqft'].filter((kind) => Array.isArray(entry.typed) && entry.typed.includes(kind));
    rows.set(String(productId).toLowerCase(), {
      entered: entry.entered, typed, gallons: numberTo(entry.gallons, MOST_ENTRY_GALLONS), estimatedSqft: numberTo(entry.estimatedSqft, MOST_ENTRY_SQFT),
    });
  }
  return rows.size ? { lawnSprayEntries: { v: 1, rows: [...rows].map(([productId, row]) => ({ productId, ...row })) } } : {};
}

function parsedNotes(structuredNotes) {
  if (typeof structuredNotes !== 'string') return structuredNotes;
  try { return JSON.parse(structuredNotes); } catch { return null; }
}

function entryRows(structuredNotes) {
  const rows = parsedNotes(structuredNotes)?.lawnSprayEntries?.rows;
  return Array.isArray(rows) ? rows.filter(Boolean) : [];
}

// Ids are lower case.
const idsOf = (rows) => new Set(rows.map((row) => String(row.productId).toLowerCase()));

/** What was entered for one product of a visit, as the sheet sends it, or null. */
function sprayEntryOf(structuredNotes, productId) {
  const row = entryRows(structuredNotes).find((entry) => String(entry.productId).toLowerCase() === String(productId).toLowerCase());
  return row ? { entered: row.entered, typed: row.typed, gallons: row.gallons, estimatedSqft: row.estimatedSqft } : null;
}

/** The products of a visit whose square feet were worked out, not measured. */
const estimatedAreaIds = (structuredNotes) => idsOf(entryRows(structuredNotes).filter((row) => row.estimatedSqft > 0));

/** The products something was entered for: with no area on the record, theirs is not known, and is not the whole lawn. */
const enteredIds = (structuredNotes) => idsOf(entryRows(structuredNotes));

/** Saved product rows as a customer may read them: worked-out square feet are left out. A row whose product has left the catalog has no id to tell by. */
function withoutEstimatedAreas(rows, structuredNotes) {
  const estimated = estimatedAreaIds(structuredNotes);
  return estimated.size ? rows.map((row) => (!row.product_id || estimated.has(String(row.product_id).toLowerCase()) ? { ...row, area_value: null, area_unit: null } : row)) : rows;
}

/**
 * The products added to a visit after its report existed: they are on the visit's record, never on the report the customer already has
 * (owner 2026-12-30). By product, so a recap that rewrites the lines keeps them off; an add-on's own line of the same product stays on.
 * `rows` carry product_id and area_addon_key.
 */
function withoutLateLines(rows, notes) {
  const late = new Set(parsedNotes(notes)?.lateProductIds || []);
  return late.size && Array.isArray(rows) ? rows.filter((row) => row?.area_addon_key || !late.has(row?.product_id)) : rows;
}

/** The visit's notes as they are once its products were read: a product added in between is named in them. */
async function notesNow(conn, service) {
  try {
    return (await conn('service_records').where({ id: service.id }).first('structured_notes'))?.structured_notes || service.structured_notes;
  } catch {
    return service.structured_notes;
  }
}

/** For a report's product read: `.then(lateLinesOut(conn, record))` leaves the late ones off, by the notes as they are then. */
const lateLinesOut = (conn, record) => async (rows) => (rows?.length ? withoutLateLines(rows, await notesNow(conn, record)) : rows);

/**
 * The rate columns of a product line. The rate that was sent stands. With none, the amount over the gallons it went in is its strength
 * (0.602 g in half a gallon = 1.204 g/gal). A line with a treated area, no gallons or an amount over its limit gets none: never a guess.
 */
function recordedStrength(line, { amount, unit, overCeiling = false }) {
  const rate = line.rate ? parseFloat(line.rate) : null;
  // One the column cannot hold is left off: the amount and the area still say it.
  const sent = Math.abs(rate) > MAX_RECORDED_RATE ? { application_rate: null, rate_unit: null } : { application_rate: rate, rate_unit: line.rateUnit || null };
  const gallons = measuredGallons(line.sprayedGallons);
  if (sent.application_rate || overCeiling || Number(line.areaValue) > 0 || !gallons) return sent;
  // The column keeps three decimals.
  const strength = Math.round((Number(amount) / gallons) * 1000) / 1000;
  return strength > 0 && strength <= MAX_RECORDED_RATE && isValidRateUnit(`${unit}/gal`) ? { application_rate: strength, rate_unit: `${unit}/gal` } : sent;
}

module.exports = {
  SURFACTANT_MAX_TEMP_F, SURFACTANT_CHECK_NOTE, weedMixGroup, goToAddOns, buildWeedMix, currentTempF, reserviceWeedMix, sprayedGallonsFreeze, sprayedGallonsOf, recordedStrength,
  sprayEntriesFreeze, sprayEntryOf, estimatedAreaIds, enteredIds, withoutEstimatedAreas, withoutLateLines, lateLinesOut, notesNow,
};
