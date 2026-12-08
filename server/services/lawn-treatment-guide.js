/**
 * The "Suggested from this lawn" cards of the lawn Fast Complete sheet (GATE_LAWN_TREATMENT_GUIDE,
 * owner 2026-10-08). After the technician confirms the lawn assessment, one card per photo
 * finding: the finding line, the check to do first (when one applies), the product and one tap.
 * The rules are the fixed table below: no model call, no new AI read. The technician taps every
 * product; nothing is added by itself.
 *
 *   weeds         weed coverage 10% or more AND the Weed spots entry (lawn-weed-mix.js) is offerable
 *   fungus        worst fungal activity minor or worse AND the month's add-ons hold a fungicide row;
 *                 for take-all (mapped areas) the card is the check only, until a trouble area is on file
 *   chinch        insect damage moderate or severe, April through September; one look at the
 *                 sunny edge of the damage, not a count (owner 2026-10-08); Arena 50 WDG, the
 *                 bifenthrin product when Arena is at its yearly cap (also a standing sheet entry
 *                 every month, so a find in any month is treated)
 *   caterpillars  insect damage moderate or severe AND the month's add-ons hold the caterpillar row
 *   dry spots     drought stress minor or worse AND the month's add-ons hold the wetting agent row
 *
 * Products are found by what the v13 program's staged rows say about them (their role and their
 * gates.trigger), never by a name typed here. A product at its yearly cap or otherwise blocked is
 * never suggested; the chinch order is the program's own: Arena, then bifenthrin.
 *
 * Reads only. The cards ride the tech sheet's treatment-guide route; the completion freezes which
 * cards showed and what the technician did (treatmentGuideFreeze). No customer or public payload.
 */
const logger = require('./logger');
const { worstSeverity } = require('./lawn-photo-merge');
const { chinchCardCheck, chinchRecheckClause } = require('../config/lawn-chinch-count');
const { isLimitedProduct } = require('./waveguard-approval-engine');

const KINDS = Object.freeze(['weeds', 'fungus', 'chinch', 'caterpillars', 'dry_spots']);
const SEVERITY_RANK = Object.freeze({ none: 0, minor: 1, moderate: 2, severe: 3 });

const WEED_MIN_PERCENT = 10;
const CHINCH_FIRST_MONTH = 4;
const CHINCH_LAST_MONTH = 9;

// What the v13 staged rows call each add-on (migration 20261005120000): the fungicides carry the
// role, the others the gates.trigger. The chinch order is the program's own text: Arena, then
// bifenthrin.
const FUNGICIDE_ROLE = 'fungicide_spot';
const CATERPILLAR_TRIGGER = 'caterpillars';
const DRY_SPOT_TRIGGER = 'dry_spots';
// One entry per rung, in order. The second rung's staged row was renamed by 20261007180000 (it also
// covered mole cricket nymphs) and put back by 20261023141000 (nymphs are Advion's now); either value is the second rung.
const CHINCH_RUNGS = Object.freeze([
  Object.freeze(['chinch_20_to_25_per_sqft']),
  Object.freeze(['chinch_second_product_caterpillars_or_mole_cricket_nymphs', 'chinch_second_product_or_caterpillars']),
]);
const CHINCH_NYMPH_RUNG = Object.freeze(['chinch_nymph_hot_spot']);
const CHINCH_TRIGGERS = Object.freeze([...CHINCH_RUNGS.flat(), ...CHINCH_NYMPH_RUNG]);
const SUPRADO_FIRST_MONTH = 4;
const SUPRADO_LAST_MONTH = 10;
// application-limits' type for the yearly application count (checkLimits).
const YEARLY_CAP = 'annual_max_apps';
// The label's own prohibition (oxadiazon on a home lawn): a block with this type, not a product_limits row. Stays a block.
const { CODE: PROHIBITED_TYPE } = require('./lawn-prohibited-products');
const LIMIT_WARNING_FALLBACK = 'A yearly limit is reached for this product.';

const CHECKS = Object.freeze({
  fungus: 'Check first: look at the blades and the edge of the patch.',
  chinch: chinchCardCheck(),
  caterpillars: 'Check first: soap flush to bring them to the surface.',
});
// Take-all is treated on known trouble areas only (owner 2026-10-08). The month's take-all fungicide
// row (gates.trigger mapped_take_all_*, or a protocol line about mapped take-all) shows the check
// and no product until a trouble area is on file for the lawn.
const TAKE_ALL_TRIGGER = /^mapped_take_all/;
const TAKE_ALL_LINE = /mapped take-all/i;
const TAKE_ALL_KIND = 'take_all';
const TAKE_ALL_NOTE = 'Take-all is treated on known trouble areas only. None is on file for this lawn.';
// "Blocked" means the read found a limit or hold that forbids the product. When the limit read itself
// failed the product is only UNREADABLE: its entry or card offers nothing (we cannot vouch for it),
// but it is released to the search (and, for a pick, the generic list), because the sheet has no Full
// form control: hiding it would leave no way to record a real application. Completion records the
// visit and flags it to the office ("product limits could not be checked"). One wording, everywhere.
const UNREADABLE_NOTE = 'The limits could not be checked. Use Search products for what you applied; the office will review it.';
const CHINCH_LIMIT_REACHED = 'The yearly limit is reached for the chinch bug products on this lawn.';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const shortName = (name) => String(name || '').trim().split(/\s+/)[0] || String(name || '');
const idOf = (value) => String(value);

// ── what the assessment stored ──────────────────────────────────────────────

function parseJson(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string') return null;
  try { return JSON.parse(value); } catch { return null; }
}
const levelOf = (value) => (typeof value === 'string' && Object.hasOwn(SEVERITY_RANK, value) ? value : null);
const numberOrNull = (value) => (value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value)) ? Number(value) : null);
const atLeast = (level, minimum) => level !== null && SEVERITY_RANK[level] >= SEVERITY_RANK[minimum];

/**
 * The finding signals of a confirmed assessment: `{ weedCoverage, fungus, insect, drought }`
 * (a percent, then none | minor | moderate | severe, each null when unknown). Two stores hold them:
 *   - a run-backed assessment (GATE_LAWN_VISIT_ASSESSMENT): the run's `severities` (one read over
 *     every photo) and its raw weed score;
 *   - a legacy assessment: the per-photo model reads kept in claude_raw / gemini_raw, of which the
 *     WORST level across photos counts, the same worst-stressor rule the photo merge uses for
 *     worst_fungal_activity (a trouble-spot photo must survive).
 * Weed coverage is the confirmed score column (the technician may have edited it): 100 minus the
 * stored weed suppression, else the run's raw coverage. A score-scale-2 row (GATE_LAWN_SCORE_SCALE_V2,
 * owner 2026-10-24) has no coverage: its weed score is a 0-100 rating, so it carries `weedControl`
 * (the confirmed rating) and `weedCoverage` is null. Drought stress is the composite's own
 * field, else the same severities. A level the model could not determine ('unknown') is no signal.
 * `assessment` is the lawn_assessments row, `run` its lawn_assessment_runs row or null. Pure.
 */
function signalsFromAssessment(assessment, run = null) {
  const composite = parseJson(assessment?.composite_scores);
  const severities = parseJson(run?.severities);
  const worstRead = worstReader(assessment);
  return {
    ...(Number(assessment?.score_scale) === 2
      ? { weedCoverage: null, weedControl: numberOrNull(assessment?.weed_suppression) ?? numberOrNull(composite?.weed_suppression) }
      : { weedCoverage: weedCoverageOf(assessment, composite, parseJson(run?.scores_raw)) }),
    fungus: levelOf(severities?.fungal_activity?.level) ?? worstRead('fungal_activity'),
    insect: levelOf(severities?.insect_damage?.level) ?? worstRead('insect_damage'),
    drought: levelOf(composite?.drought_stress) ?? levelOf(severities?.drought_stress?.level) ?? worstRead('drought_stress'),
  };
}

// The weed score the technician confirmed: 100 minus the stored suppression, else the run's raw coverage.
function weedCoverageOf(assessment, composite, rawScores) {
  const suppression = numberOrNull(assessment?.weed_suppression) ?? numberOrNull(composite?.weed_suppression);
  return suppression !== null ? Math.max(0, Math.min(100, 100 - suppression)) : numberOrNull(rawScores?.weed_coverage);
}

// A legacy assessment's worst level of one field across every per-photo model read.
function worstReader(assessment) {
  const perPhoto = ['claude_raw', 'gemini_raw'].flatMap((column) => {
    const reads = parseJson(assessment?.[column]);
    return Array.isArray(reads) ? reads.filter((read) => read && typeof read === 'object') : [];
  });
  return (field) => levelOf(worstSeverity(perPhoto.map((read) => read[field]), null));
}

// ── the month's add-ons ─────────────────────────────────────────────────────

// The staged row an add-on stands on: the protocol's own product (a visit's substitute keeps its
// original's row, as the completion defaults read it).
const stagedRowOf = (rows, raw) => rows.get(idOf(raw?.substitution?.originalProductId || raw?.product?.id)) || null;
const heldByCity = (raw) => raw?.unavailable?.kind === 'city_hold';

/**
 * The add-ons the guide may suggest, from the month's candidates (`{ raw, item }`: the plan's add-on
 * and the sheet-shaped copy of it) and the staged program rows (a Map by product id, in the
 * protocol's own order): `{ fungus, caterpillars, dry_spots }`, each `{ item }` or null. The FIRST
 * fungicide in program order is the suggestion; a product that is at a limit, whose limit could not
 * be read, or that the city holds is never suggested (no card, not a fall-through to the next).
 */
async function addOnOffers({ candidates, rows, svc, knex, places = null, takeAllMapped = false, successiveHeld = [] }) {
  const picks = Object.entries(pickAddOns(candidates, rows, { takeAllMapped, successiveHeld })).filter(([, candidate]) => candidate);
  // A take-all row the pick passed over (October's Headway row follows the large patch row) is governed
  // all the same: its limit is read so a forbidden one stays out of the search, and it has no offer.
  const picked = new Set(picks.map(([, candidate]) => idOf(candidate.raw.product.id)));
  const chosen = [...picks, ...takeAllAddOns(candidates, rows).filter((c) => !picked.has(idOf(c.raw.product.id))).map((c) => [TAKE_ALL_KIND, c])];
  // `blocked`: the picks a limit or a city hold that was READ forbids. `unreadable`: the picks whose
  // limit read failed (nothing is offered for them, and they are not forbidden). A pick that merely
  // has no finding is neither.
  // The passed-over Group 11 rows are blocked outright: no limit read is needed, and no list or search offers them.
  // `limitWarned` (owner 2026-10-30: a yearly limit is a warning, never a block): the picks closed ONLY by a limit that was READ,
  // `{ [productId]: the limit's own words }`. They are offered (card, list, search) and are in neither `blocked` nor `unreadable`.
  // A row whose label limit on applications in a row is reached (a third Velista) is only not suggested: it stays on the list and
  // in the search, and the job card warns (owner 2026-11-26: such alerts never stop the job).
  const offers = { fungus: null, caterpillars: null, dry_spots: null, blocked: group11HeldAddOns(candidates, rows, { takeAllMapped }).map((c) => idOf(c.raw.product.id)), unreadable: [], limitWarned: {} };
  if (!chosen.length) return offers;
  const wide = await readCaps({ products: chosen.map(([, c]) => c.raw.product), rows, svc, knex });
  if (!wide) return { ...offers, unreadable: chosen.map(([, c]) => idOf(c.raw.product.id)) };
  // GATE_LAWN_TROUBLE_AREAS: what this read found closed at each place, `{ [productId]: { [place]: message } }` for every product it
  // read (an empty entry = open at every place), in the shape of the context's troubleAreas.blocked: the sheet prefers it once the
  // answer settles, so a limit that changed since the sheet opened is never judged by the older map.
  const placeBlocked = places?.length ? Object.fromEntries(chosen.map(([, c]) => [idOf(c.raw.product.id), {}])) : null;
  const placeTypes = places?.length ? {} : null;
  const capped = places?.length ? await openSomewhere({ chosen, wide, rows, svc, knex, places, placeBlocked, placeTypes }) : wide;
  for (const [kind, candidate] of chosen) {
    const id = idOf(candidate.raw.product.id);
    if (kind !== TAKE_ALL_KIND) offers[kind] = offerFor(kind, candidate, { capped, rows });
    if (isBlocked(candidate, capped)) offers.blocked.push(id);
    else if (isUnreadable(candidate, capped)) offers.unreadable.push(id);
    else if (limitWarningOf(candidate, capped)) offers.limitWarned[id] = limitWarningOf(candidate, capped);
  }
  if (placeBlocked) { offers.placeBlocked = placeBlocked; offers.placeTypes = placeTypes; }
  return offers;
}

// GATE_LAWN_TROUBLE_AREAS: the limit answer with the picks that SOME place still permits taken out of it. The yearly limits are
// judged per place for a spot treatment, so a pick closed lawn-wide (or at one place) but open at another is still offered (the
// row's place chips then close only the forbidden places, with the limit's words). A pick stays blocked or unreadable only when
// NO place permits it, with the lawn-wide answer's own entry; a place whose read fails permits nothing (fail closed). A place can
// only be more open than the lawn, so only the picks capped lawn-wide are read again, once per place. A city hold is no limit
// and is judged by isBlocked as before.
async function openSomewhere({ chosen, wide, rows, svc, knex, places, placeBlocked, placeTypes }) {
  const closed = chosen.filter(([, c]) => limitBlocks(c, wide).length > 0 && !heldByCity(c.raw));
  if (!closed.length) return wide;
  const open = new Set();
  const unread = new Set();
  for (const place of places) {
    const here = await readCaps({ products: closed.map(([, c]) => c.raw.product), rows, svc, knex, place });
    for (const [, c] of closed) {
      const id = idOf(c.raw.product.id);
      const blocks = here ? here.get(id) || [] : null;
      const typed = blocks?.find(require('./lawn-trouble-areas').refusesAtPlace);
      if (typed) {
        placeBlocked[id][place] = typed.message || 'A yearly limit is reached for this place.';
        (placeTypes[id] = placeTypes[id] || {})[place] = typed.type;
      }
      if (blocks && !blocks.length) open.add(id);
      // A place whose read failed (the whole call, or this product's own typeless block) is UNKNOWN there, not closed: a product
      // unreadable at ANY place stays reachable by the search with the unreadable note, and a place that read as capped stays closed.
      else if (!blocks || blocks.every((block) => !block.type)) unread.add(id);
    }
  }
  const UNREAD = [{ message: 'application limits could not be read.' }];
  return new Map([...wide].filter(([id]) => !open.has(id)).map(([id, blocks]) => [id, unread.has(id) ? UNREAD : blocks]));
}

// A large patch Artavia row (October, December) on a lawn that also has take-all mapped: Artavia already ran in September and
// Headway in October (both Group 11), and the Headway label allows no more than 2 consecutive Group 11 applications, so the
// guide passes over the azoxystrobin row and the next fungicide (Velista) is the suggestion (owner 2026-10-23).
const AZOXYSTROBIN_NAME = /artavia|azoxy/i;
const LARGE_PATCH_TRIGGER = /large_patch/;
const isGroup11LargePatchRow = (row, candidate) => AZOXYSTROBIN_NAME.test(row.productName || row.product_name || candidate.raw?.product?.name || '') && LARGE_PATCH_TRIGGER.test(row.gates?.trigger || '');

// A prevention pass on a mapped area (owner 2026-11-01: the February large patch spring pass, the May gray leaf spot pass) is the
// technician's choice on a lawn whose map and history qualify (the February pass also needs the lawn's last large patch product to
// be Artavia). The fungus card answers a fungus seen today, so it never offers these rows; they stay on the month's add-on list.
const PREVENTION_ONLY_TRIGGERS = Object.freeze(['mapped_large_patch_spring', 'mapped_gray_leaf_spot_prevention']);

// A fungicide row whose label limit on applications in a row is reached on this lawn (waveguard-approval-engine.js
// SUCCESSIVE_USE_LIMITS: Velista, two in a row). `successiveHeld` is the list of limits reached before this visit. The guide
// does not suggest the row, and the next fungicide in program order is the suggestion: in December that is Artavia, on a
// lawn that took Velista in October and November. Unlike the Group 11 row, it is not held: list, search and close-out keep it.
const isSuccessiveHeldRow = (row, candidate, successiveHeld) => (successiveHeld || []).some((limit) => isLimitedProduct(limit, {
  epa: candidate.raw?.product?.epa_reg_number ?? candidate.raw?.product?.epaRegNumber,
  name: row.productName || row.product_name || candidate.raw?.product?.name || '',
}));

// The one add-on each kind may suggest: the FIRST fungicide in program order, the others by trigger.
function pickAddOns(candidates, rows, { takeAllMapped = false, successiveHeld = [] } = {}) {
  const order = [...rows.keys()];
  const rank = (candidate) => order.indexOf(idOf(candidate.raw?.substitution?.originalProductId || candidate.raw?.product?.id));
  const withRole = (test) => (candidates || []).filter((candidate) => {
    const row = stagedRowOf(rows, candidate.raw);
    return row && test(row, candidate);
  });
  return {
    fungus: withRole((row, candidate) => row.role === FUNGICIDE_ROLE && !PREVENTION_ONLY_TRIGGERS.includes(row.gates?.trigger)
      && !(takeAllMapped && isGroup11LargePatchRow(row, candidate))
      && !isSuccessiveHeldRow(row, candidate, successiveHeld)).sort((a, b) => rank(a) - rank(b))[0] || null,
    caterpillars: withRole((row) => row.gates?.trigger === CATERPILLAR_TRIGGER)[0] || null,
    dry_spots: withRole((row) => row.gates?.trigger === DRY_SPOT_TRIGGER)[0] || null,
  };
}

// The large patch Artavia rows pickAddOns passed over for a take-all lawn: governed all the same (never listed with the plain add-ons, never
// reachable by the search), so the tech cannot add a third consecutive Group 11 application by hand. Empty unless `takeAllMapped`.
function group11HeldAddOns(candidates, rows, { takeAllMapped = false } = {}) {
  if (!takeAllMapped) return [];
  return (candidates || []).filter((candidate) => {
    const row = stagedRowOf(rows, candidate.raw);
    return row && row.role === FUNGICIDE_ROLE && isGroup11LargePatchRow(row, candidate);
  });
}

// Every take-all fungicide row of the month, wherever it stands in the program order (owner 2026-10-08:
// take-all is preventive on mapped areas only, never curative on a lawn with none on file). The staged
// role says fungicide; the trigger or the protocol line says take-all. The sheet keeps these out of the
// plain add-on list always, and releases them to the search only (see guideGovernance).
function takeAllAddOns(candidates, rows) {
  return (candidates || []).filter((candidate) => {
    const row = stagedRowOf(rows, candidate.raw);
    return row && row.role === FUNGICIDE_ROLE && isTakeAll(candidate, rows);
  });
}

// The plan's own limit reader over some products as selected lines: the hard blocks by product id,
// or null when the read failed (nothing is then suggested).
async function readCaps({ products, rows, svc, knex, place = null }) {
  try {
    const engine = require('./waveguard-plan-engine');
    return (await engine.v13VisitLimits(knex, svc, products.map((product) => ({ selected: true, product })), rows, {}, ...(place ? [{ place }] : []))).capped;
  } catch (err) {
    logger.warn(`[lawn-guide] limits unavailable for ${svc.id}: ${err?.code || err?.name || 'Error'}`);
    return null;
  }
}

// Take-all fungus is told by the staged trigger or by the add-on's own protocol line.
const isTakeAll = (candidate, rows) => TAKE_ALL_TRIGGER.test(stagedRowOf(rows, candidate.raw)?.gates?.trigger || '') || TAKE_ALL_LINE.test(candidate.item?.line || '');

// One kind's offer, or null. A city hold, or a read that failed (a block with no limit type), keeps the product off the card.
// A yearly limit that was READ (count, interval or amount) does not: it is a WARNING, never a block (owner 2026-10-30; the
// 09-28 ruling for every product_limits row), so the product is offered with the limit's own words in `limitWarning`. A take-all
// card names no product, so it stands, with `blocked` so a later trouble-area card still holds back.
// v13VisitLimits fails closed per product: a read that failed comes back as a block with no limit type
// (a real limit always names one). A city hold, or the label's own prohibition (oxadiazon on a home lawn: not a limit row),
// forbids the product; a typeless block is an unreadable limit.
const limitBlocks = (candidate, capped) => capped.get(idOf(candidate.raw.product.id)) || [];
// A limit row that was read (it names its type) and is not the label prohibition.
const isLimitBlock = (block) => !!block.type && block.type !== PROHIBITED_TYPE;
const isBlocked = (candidate, capped) => heldByCity(candidate.raw) || limitBlocks(candidate, capped).some((block) => block.type && !isLimitBlock(block));
const isUnreadable = (candidate, capped) => !isBlocked(candidate, capped) && limitBlocks(candidate, capped).length > 0 && !limitBlocks(candidate, capped).some(isLimitBlock);
// The limit's own words when a pick is closed only by a limit that was read, else null.
const limitWarningOf = (candidate, capped) => {
  if (isBlocked(candidate, capped) || isUnreadable(candidate, capped)) return null;
  const found = limitBlocks(candidate, capped).find(isLimitBlock);
  return found ? found.message || LIMIT_WARNING_FALLBACK : null;
};

function offerFor(kind, candidate, { capped, rows }) {
  const blocked = isBlocked(candidate, capped) || isUnreadable(candidate, capped);
  const limitWarning = limitWarningOf(candidate, capped);
  if (kind === 'fungus' && isTakeAll(candidate, rows)) return { item: candidate.item, takeAll: true, blocked, ...(limitWarning ? { limitWarning } : {}) };
  return blocked ? null : { item: candidate.item, ...(limitWarning ? { limitWarning } : {}) };
}

/**
 * The Weed spots entry as an offer, or null: only while the spot rules' own decision says there is
 * something to add (the lead and its members, or the replacement at the lead's cap). `items` are the
 * sheet-shaped add-ons; the card carries them (and the names), and the tap adds exactly those rows.
 */
/**
 * The ids of the guide-governed products the fresh read did NOT offer because a limit or a city hold it
 * READ forbids them, across every governed kind: the fungicide, caterpillar and dry-spot picks, the
 * chinch rungs, and the weed group when the tap offers nothing (mode none) or hands the visit to the
 * replacement. The sheet keeps these out of every list; a governed pick that is NOT here and has no card
 * (no finding) returns to the generic list. Pure.
 */
function blockedProductIds({ offers, chinch, weedMix }) {
  // Unavailable (a member's own read failed): only the members whose limit WAS read as forbidding stay blocked.
  // In every mode the decision's own `blockedIds` count: a member at its yearly cap while the lead stays open.
  const weedOut = (weedMix?.mode === 'unavailable' ? weedMix.blockedIds || []
    : [...(weedMix && weedMix.mode !== 'lead' ? (weedMix.groupProductIds || []).filter((id) => !(weedMix.productIds || []).includes(id)) : []), ...(weedMix?.blockedIds || [])])
    // Unreadable at some place (GATE_LAWN_TROUBLE_AREAS): not forbidden.
    .filter((id) => !(weedMix?.unreadableIds || []).includes(id));
  // A product a yearly limit closes is a warning, never a block (owner 2026-10-30): see limitWarnedProducts.
  const warned = new Set(Object.keys(limitWarnedProducts({ offers, chinch, weedMix })).map((id) => id.toLowerCase()));
  return [...new Set([...(offers?.blocked || []), ...(chinch?.blockedIds || []), ...weedOut].map(idOf))].filter((id) => !warned.has(id.toLowerCase()));
}

/**
 * The guide-governed products a yearly limit that was READ closes, `{ [productId]: the limit's own words }` (owner 2026-10-30,
 * and the 09-28 ruling for every product_limits row: a limit is a warning, never a block). The picks (`offers.limitWarned`), the
 * chinch rungs whose own limit was read (`limitedIds`) and the weed group's `blockedIds`. A product whose read FAILED is not here
 * (see unreadableProductIds), and neither is a city hold or the Group 11 take-all hold (see blockedProductIds). Offered, never
 * removed: the sheet shows the words and completes; the closeout tells the office (recordedProductLimitFindings). Pure.
 */
function limitWarnedProducts({ offers, chinch, weedMix }) {
  const words = {};
  const put = (id, message) => { if (id && !words[idOf(id)]) words[idOf(id)] = message || LIMIT_WARNING_FALLBACK; };
  for (const [id, message] of Object.entries(offers?.limitWarned || {})) put(id, message);
  for (const id of chinch?.limitedIds || []) put(id, chinch.limitMessages?.[idOf(id)]);
  const unreadable = (weedMix?.unreadableIds || []).map(idOf);
  for (const id of weedMix?.blockedIds || []) if (!unreadable.includes(idOf(id))) put(id, weedMix.limitMessages?.[idOf(id)]);
  return words;
}

/**
 * The ids of the guide-governed products whose limit read FAILED (so nothing could be offered or read as
 * forbidden): the picks, the chinch rungs, and the weed group in mode 'unavailable'. They are not
 * blocked: the sheet releases them to the search (and a pick to the generic list), see UNREADABLE_NOTE.
 * Pure.
 */
function unreadableProductIds({ offers, chinch, weedMix }) {
  // The mix is withheld as a whole, so the members NOT read as forbidden are released to the search.
  const weedUnread = weedMix?.mode === 'unavailable' ? (weedMix.groupProductIds || []).filter((id) => !(weedMix.blockedIds || []).includes(id)) : [];
  return [...new Set([...(offers?.unreadable || []), ...(chinch?.unreadableIds || []), ...weedUnread, ...(weedMix?.unreadableIds || [])].map(idOf))];
}

function weedOffer(weedMix, items) {
  if (!weedMix || !['lead', 'replacement'].includes(weedMix.mode) || !Array.isArray(weedMix.productIds) || !weedMix.productIds.length) return null;
  const found = weedMix.productIds.map((id) => (items || []).find((item) => idOf(item.productId).toLowerCase() === idOf(id).toLowerCase()));
  if (!found.every(Boolean)) return null;
  const offer = { productIds: weedMix.productIds.map(idOf), names: found.map((item) => item.name), items: found, note: weedMix.note || null };
  if (!weedMix.byPlace) return offer;
  // GATE_LAWN_TROUBLE_AREAS: what each place takes (the card then adds a place's own mix with one tap on the place).
  const byPlace = {};
  for (const [place, decision] of Object.entries(weedMix.byPlace)) {
    if (!['lead', 'replacement'].includes(decision?.mode) || !Array.isArray(decision.productIds) || !decision.productIds.length) continue;
    const here = decision.productIds.map((id) => (items || []).find((item) => idOf(item.productId).toLowerCase() === idOf(id).toLowerCase()));
    if (here.every(Boolean)) byPlace[place] = { productIds: decision.productIds.map(idOf), names: here.map((item) => item.name), items: here, note: decision.note || null };
  }
  return { ...offer, byPlace };
}

// ── chinch bugs ─────────────────────────────────────────────────────────────

/**
 * The chinch bug product for this lawn, in the program's own order (Arena, then bifenthrin), read
 * from the v13 program's staged rows of the visit's protocol (any window: Arena is staged in April
 * to June, bifenthrin in July, and a find in any month is treated). The same cap reader the weed
 * mix uses decides: a product at its yearly count cap hands the tap to the next one; any other limit
 * on a product holds the offer with the limit's own words; a limit read that failed offers nothing.
 *
 *   null                                          the lookup succeeded and no chinch row is staged (no v13 protocol)
 * A thrown staged-row lookup is not an answer: it rejects.
 *   { productId, name, stagedRow, note, rungIds, blockedIds }   the product to add; `note` says why it is not Arena
 *   { productId: null, note, rungIds, blockedIds }               nothing to offer, and why
 * `rungIds` are all the rungs' products (governed by the guide whether offered or not); `blockedIds` the ones
 * a limit that was read kept out; `unreadableIds` all of them when the limit read failed.
 */
function scheduledMonthOf(scheduledDate) {
  if (!scheduledDate) return null;
  try {
    const { etCalendarDayOf } = require('../utils/datetime-et');
    const day = etCalendarDayOf(scheduledDate);
    const match = typeof day === 'string' ? /^\d{4}-(\d{2})-\d{2}$/.exec(day) : null;
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

function allowChinchNymphRung({ svc, month, confirmedChinchNymphs }) {
  if (confirmedChinchNymphs !== true) return false;
  const m = Number.isInteger(month) ? month : scheduledMonthOf(svc?.scheduled_date);
  return m != null && m >= SUPRADO_FIRST_MONTH && m <= SUPRADO_LAST_MONTH;
}

function selectChinchProducts(stagedRows, opts) {
  const allProducts = chinchProducts(stagedRows, { includeNymphHotSpot: true });
  const products = allowChinchNymphRung(opts)
    ? allProducts
    : allProducts.filter((p) => p.rung < CHINCH_RUNGS.length);
  return { allProducts, products };
}

async function resolveChinch(opts) {
  const { svc, structured, knex, places = null } = opts;
  const engine = require('./waveguard-plan-engine');
  const rows = engine.v13ProtocolRows(structured);
  if (!rows || !rows.size || !structured?.id) return null;
  // Three cases, kept apart: (1) the lookup succeeded and no chinch row is staged: a real "nothing to
  // offer" (null); (2) the lookup THREW: the error propagates (the guide request fails, and the
  // context drops the guide for the visit), because an empty answer here would claim a clean "no
  // rungs" the sheet cannot tell from case 1; (3) rows found but the LIMIT read failed: unreadable.
  const { allProducts, products } = selectChinchProducts(await stagedChinchRows({ structured, knex }), opts);
  if (!allProducts.length) return null;
  const lines = products.map((p) => ({ id: p.productId, name: p.name }));
  const capped = await readCaps({ products: lines, rows, svc, knex });
  const wide = withRungs(capped ? chooseChinch(products, capped) : unreadableChinch(), products, allProducts);
  if (!places || !places.length) return wide;
  // GATE_LAWN_TROUBLE_AREAS: which rungs are chinch-only (the sheet types a row of one as chinch without being told). See chinchOnlyIds.
  const chinchOnlyIds = await chinchOnlyIdsOf({ products, structured, knex });
  // GATE_LAWN_TROUBLE_AREAS: the same ladder walked at each place of the lawn (the yearly count, the interval and the
  // yearly amount are judged per place for a spot treatment), `byPlace[place]` shaped like the lawn-wide answer. A place
  // can only be more open than the lawn, so with nothing capped lawn-wide every place takes the lawn-wide answer; a limit
  // read that failed lawn-wide is read again per place, each failing closed on its own. The top-level answer is the first
  // place that has a product to add, else the lawn-wide one.
  const byPlace = {};
  for (const place of places) {
    if (capped && !capped.size) { byPlace[place] = wide; continue; }
    const here = await readCaps({ products: lines, rows, svc, knex, place });
    byPlace[place] = withRungs(here ? chooseChinch(products, here) : unreadableChinch(), products, allProducts);
    // `amountBlocked`: a yearly AMOUNT limit shaped this place's answer (judged at the program dose; the sheet drops it when the row's dose changes).
    if (here && [...here.values()].some((blocks) => blocks.some((block) => block.type === 'annual_max_rate'))) byPlace[place] = { ...byPlace[place], amountBlocked: true };
  }
  const best = places.find((place) => byPlace[place].productId);
  const top = best ? byPlace[best] : wide;
  // The sheet's search and reconciliation read the TOP-LEVEL unreadable ids, which follow one place only. A rung unreadable at ANY
  // place stays unreadable here (released to the search with the note, never dropped by reconciliation) and is not also blocked.
  const unreadableIds = [...new Set(places.flatMap((place) => byPlace[place].unreadableIds || []))];
  return { ...top, unreadableIds, blockedIds: (top.blockedIds || []).filter((id) => !unreadableIds.includes(id)), byPlace, chinchOnlyIds };
}

/**
 * The chinch rungs that are chinch-only in this program, by the staged rows' triggers (never the name): the ladder's first rung, when
 * every row the protocol stages for that product carries a first-rung trigger. A later rung (Talak) is also the caterpillar
 * product, so a row of it is chinch only when the technician says so (the chinch entry or card, or the place's own decision).
 */
async function chinchOnlyIdsOf({ products, structured, knex }) {
  const first = products.filter((product) => product.rung === 0);
  if (!first.length) return [];
  const { activeProtocolProducts } = require('./lawn-protocol-retired');
  const staged = await activeProtocolProducts(knex('lawn_protocol_products as lpp'), 'lpp')
    .join('lawn_protocol_windows as w', 'lpp.lawn_protocol_window_id', 'w.id')
    .where('w.lawn_protocol_id', structured.id)
    .whereRaw('lpp.product_id::text = ANY(?)', [first.map((product) => product.productId)])
    .select('lpp.product_id', 'lpp.gates');
  const only = (id) => staged.filter((row) => idOf(row.product_id) === id).every((row) => CHINCH_RUNGS[0].includes((parseJson(row.gates) || {}).trigger));
  return first.map((product) => product.productId).filter(only);
}

/** Every chinch rung's product id for a protocol (the staged-row rule resolveChinch uses), with no limit read: what the completion confirms a `chinch` hint against. */
async function chinchLadderIds({ structured, knex }) {
  if (!structured?.id) return [];
  return chinchProducts(await stagedChinchRows({ structured, knex }), { includeNymphHotSpot: true }).map((product) => product.productId);
}

/**
 * The ladder and its chinch-only rungs, `{ ladder, only }` (product ids), with no limit read: what the completion classifies a placed row by
 * on its own, whatever the sheet said (a chinch-only first rung is always chinch; a shared rung needs the sheet's word AND the ladder).
 */
async function chinchLadderSets({ structured, knex }) {
  if (!structured?.id) return { ladder: [], only: [] };
  const products = chinchProducts(await stagedChinchRows({ structured, knex }), { includeNymphHotSpot: true });
  return { ladder: products.map((product) => product.productId), only: products.length ? await chinchOnlyIdsOf({ products, structured, knex }) : [] };
}

// Every rung's product id (all of them are governed by the guide, offered or not). The rungs a READ limit
// blocked and the rungs whose own read failed come per rung from chooseChinch; only a read that failed
// as a whole (the limits call itself threw) makes every rung unreadable.
function withRungs(result, products, governedProducts = products) {
  const rungIds = governedProducts.map((product) => product.productId);
  if (result.unreadable) return { ...result, rungIds, blockedIds: [], unreadableIds: products.map((product) => product.productId) };
  return { ...result, rungIds };
}

// Nothing is offered when the limit read failed: the line says so, and the rungs are released to the search.
const unreadableChinch = () => ({ productId: null, name: null, stagedRow: null, note: UNREADABLE_NOTE, unreadable: true });

// The staged chinch rows of the visit's protocol (any window) with their catalog row. A failed read
// THROWS: an empty list means the protocol really stages no chinch rung.
async function stagedChinchRows({ structured, knex }) {
  const { activeProtocolProducts } = require('./lawn-protocol-retired');
  return activeProtocolProducts(knex('lawn_protocol_products as lpp'), 'lpp')
    .join('lawn_protocol_windows as w', 'lpp.lawn_protocol_window_id', 'w.id')
    .leftJoin('products_catalog as pc', 'lpp.product_id', 'pc.id')
    .where('w.lawn_protocol_id', structured.id)
    .whereNotNull('lpp.product_id')
    .whereRaw(`lpp.gates->>'trigger' IN (${CHINCH_TRIGGERS.map(() => '?').join(', ')})`, CHINCH_TRIGGERS)
    .select('lpp.product_id', 'lpp.product_name', 'lpp.gates', 'lpp.rate_per_1000', 'lpp.rate_unit', 'lpp.sort_order', 'w.month', 'pc.id as catalog_id', 'pc.name as catalog_name', 'pc.active as catalog_active');
}

// One product per rung, in the program's order, the earliest window's row first; a product the
// catalog no longer has or has retired cannot be recorded, so it is not offered.
function chinchProducts(staged, { includeNymphHotSpot = false } = {}) {
  const usable = (Array.isArray(staged) ? staged : []).filter((row) => row.catalog_id && row.catalog_active !== false);
  const rungs = includeNymphHotSpot ? [...CHINCH_RUNGS, CHINCH_NYMPH_RUNG] : CHINCH_RUNGS;
  const products = [];
  for (const [rungIndex, rung] of rungs.entries()) {
    const row = usable
      .filter((candidate) => rung.includes((parseJson(candidate.gates) || {}).trigger))
      .sort((a, b) => (Number(a.month) - Number(b.month)) || (Number(a.sort_order) - Number(b.sort_order)))[0];
    if (row && !products.some((product) => product.productId === idOf(row.product_id))) {
      products.push({ productId: idOf(row.product_id), name: row.catalog_name || row.product_name, stagedRow: row, rung: rungIndex });
    }
  }
  return products;
}

// Which product the tap adds, from the limit reader's blocks, PER RUNG. v13VisitLimits fails closed per
// product: a read that failed comes back as a block with no limit type (a real limit always names one).
// A rung is therefore blocked (a typed limit that was read), unreadable (only a typeless block) or clean.
// The ladder is walked in the program's order:
//   clean rung        offered (with the "used in its place" note when an earlier rung is yearly-capped)
//   yearly-capped     skipped, the next rung is judged
//   another limit     (a minimum interval, a blackout) holds the whole offer with the limit's words
//   unreadable rung   nothing is offered (we cannot say it is exhausted, so the next rung is not offered
//                     either) and it is released to the search; later rungs keep their OWN state (a
//                     later blocked rung stays blocked, a later unreadable one is released too, a later
//                     clean one is simply not offered)
// Rungs after an offered rung are not reached: neither blocked nor unreadable, only not offered.
// `limitedIds` (additive, every answer): the rungs whose OWN limit was read as forbidding. `blockedIds` also holds a clean
// rung that a sibling's interval or blackout keeps off the offer; the sheet's search leaves out only the rungs in `limitedIds`.
function chooseChinch(products, capped) {
  const limitedIds = products.filter((product) => (capped.get(product.productId) || []).some((block) => block.type)).map((product) => product.productId);
  // `limitMessages` (additive, only when a limit was read): each limited rung's own words, for the sheet's warning.
  const limitMessages = Object.fromEntries(limitedIds.map((id) => [id, (capped.get(id) || []).find((block) => block.type)?.message]).filter(([, message]) => message));
  return { ...walkChinch(products, capped), limitedIds, ...(Object.keys(limitMessages).length ? { limitMessages } : {}) };
}

function walkChinch(products, capped) {
  const none = (note, blockedIds, unreadableIds = []) => ({ productId: null, name: null, stagedRow: null, note, blockedIds, unreadableIds });
  const typedOf = (product) => (capped.get(product.productId) || []).filter((block) => block.type);
  const stateOf = (product) => {
    if (typedOf(product).length) return 'blocked';
    return (capped.get(product.productId) || []).length ? 'unreadable' : 'clean';
  };
  const idsOf = (list, state) => list.filter((product) => stateOf(product) === state).map((product) => product.productId);
  let skipped = null;
  for (const [index, product] of products.entries()) {
    const state = stateOf(product);
    const earlier = products.slice(0, index).map((p) => p.productId);
    if (state === 'clean') {
      const note = skipped ? `${shortName(skipped.name)} yearly limit reached; ${shortName(product.name)} is used in its place.` : null;
      return { ...product, note, blockedIds: earlier, unreadableIds: [] };
    }
    if (state === 'unreadable') return none(UNREADABLE_NOTE, [...earlier, ...idsOf(products.slice(index + 1), 'blocked')], [product.productId, ...idsOf(products.slice(index + 1), 'unreadable')]);
    // Another limit (an interval, a blackout) holds the whole offer with its own words. A rung whose OWN read failed is still the unknown,
    // not blocked: a sibling's known limit never turns an unreadable rung into a forbidden one.
    if (!typedOf(product).every((block) => block.type === YEARLY_CAP)) {
      return none(typedOf(product)[0].message || CHINCH_LIMIT_REACHED, products.filter((p) => stateOf(p) !== 'unreadable').map((p) => p.productId), idsOf(products, 'unreadable'));
    }
    skipped = skipped || product;
  }
  return none(CHINCH_LIMIT_REACHED, products.map((p) => p.productId));
}

// ── the cards ───────────────────────────────────────────────────────────────

const cardFor = (kind, fields) => ({
  kind, title: '', finding: '', check: null, detail: null, note: null, productIds: [], heldProductIds: [], items: [],
  actionLabel: 'Add it', dismissLabel: null, ...fields,
});
const protocolLine = (item) => item.line || item.name;
// A product offered under a yearly limit (a warning, never a block): the card's line carries the limit's own words and the promise.
const LIMIT_WARNING_TAIL = 'You can still complete. The office gets an alert.';
const limitNoteOf = (limitWarning, before = null) => (limitWarning ? { note: [before, `${limitWarning} ${LIMIT_WARNING_TAIL}`].filter(Boolean).join(' ') } : {});

/**
 * The cards for a confirmed assessment, in screen order. `offers` is `{ fungus, caterpillars,
 * dry_spots, chinch }` (each `{ item }` / `{ item, note }` or null: what the month can offer and
 * what is not blocked), `weeds` the weedOffer. Pure: the rule table is this function and nothing
 * else. `month` is the visit month, 1 to 12.
 */
function buildCards({ signals, month, offers = {}, weeds = null, troubleAreas = [] }) {
  const input = { s: signals || {}, month, offers, weeds, troubleAreas };
  return [weedsCard, fungusCard, chinchCard, caterpillarsCard, dryCard].map((rule) => rule(input)).filter(Boolean);
}

// One rule per card kind: the input is { s: signals, month, offers, weeds, troubleAreas }; the answer
// is the card or null.
function weedsCard({ s, weeds }) {
  const finding = weedFinding(s);
  if (!weeds || !finding) return null;
  return cardFor('weeds', {
    title: 'Weed spots',
    finding,
    detail: weeds.names.join(', '),
    note: weeds.note,
    productIds: weeds.productIds,
    // The fresh offer's own add-ons: the tap adds exactly these, not the context's older weed mix.
    items: weeds.items,
    actionLabel: 'Add weed spots',
    ...(weeds.byPlace ? { byPlace: weeds.byPlace } : {}),
  });
}

// The weed card's finding, or null when weeds are below the card's line. Scale 1: the weed share
// of the lawn, from WEED_MIN_PERCENT. Scale 2 (`weedControl`, a 0-100 rating where 90 is "a few
// scattered weeds"): the same line, 100 minus WEED_MIN_PERCENT or lower, named as the rating.
function weedFinding(s) {
  if (s.weedControl !== null && s.weedControl !== undefined) {
    return s.weedControl <= 100 - WEED_MIN_PERCENT ? `Weed control scored ${Math.round(s.weedControl)} today.` : null;
  }
  if (s.weedCoverage === null || s.weedCoverage === undefined || s.weedCoverage < WEED_MIN_PERCENT) return null;
  return `Photos show weeds on about ${Math.round(s.weedCoverage)}% of the lawn.`;
}

function fungusCard({ s, offers, troubleAreas }) {
  if (!atLeast(s.fungus, 'minor') || !offers.fungus?.item) return null;
  const { item, takeAll, blocked, limitWarning } = offers.fungus;
  const finding = `Photos show ${s.fungus} fungus activity.`;
  // The check only: take-all is treated on known trouble areas, and none is on file.
  // The product is held, not offered: it names no add button and must not be addable from anywhere else.
  if (takeAll && (!troubleAreas.length || blocked)) {
    return cardFor('fungus', { title: 'Fungus', finding, check: CHECKS.fungus, note: TAKE_ALL_NOTE, heldProductIds: [item.productId], actionLabel: null });
  }
  return cardFor('fungus', {
    title: 'Fungus', finding, check: CHECKS.fungus, detail: protocolLine(item), productIds: [item.productId], items: [item],
    // A take-all card offered because the lawn has take-all areas on file names them (GATE_LAWN_TROUBLE_AREAS).
    // GATE_LAWN_TROUBLE_AREAS: the card's row may go only on these mapped places (the sheet offers only them; /complete enforces it for a card row).
    ...(takeAll ? { note: `Take-all area on file: ${[...new Set(troubleAreas.map((area) => area.placeLabel || area.place))].join(', ')}.`, allowedPlaces: [...new Set(troubleAreas.map((area) => area.place))], checkOnlyNote: TAKE_ALL_NOTE } : {}),
    ...limitNoteOf(limitWarning, takeAll ? `Take-all area on file: ${[...new Set(troubleAreas.map((area) => area.placeLabel || area.place))].join(', ')}.` : null),
    actionLabel: 'I checked. Add it', dismissLabel: 'Nothing found',
  });
}

function chinchCard({ s, month, offers }) {
  if (!atLeast(s.insect, 'moderate') || month < CHINCH_FIRST_MONTH || month > CHINCH_LAST_MONTH || !offers.chinch?.item) return null;
  const { item, note } = offers.chinch;
  return cardFor('chinch', {
    title: 'Insects: check for chinch bugs',
    finding: `Photos show ${s.insect} insect damage.`,
    check: CHECKS.chinch,
    detail: `Chinch bugs at the edge of the damage: ${item.name}, spot treatment, ${chinchRecheckClause()}.`,
    note: note || null,
    productIds: [item.productId],
    items: [item],
    actionLabel: 'Found at the edge. Add it',
    dismissLabel: 'Nothing found',
    // GATE_LAWN_TROUBLE_AREAS: the product each place takes (Arena where it is open, the bifenthrin product where it is capped).
    ...(offers.chinch.byPlace ? { byPlace: chinchCardPlaces(offers.chinch.byPlace) } : {}),
  });
}

function chinchCardPlaces(byPlace) {
  return Object.fromEntries(Object.entries(byPlace).filter(([, d]) => d?.item).map(([place, d]) => [place, { productIds: [d.item.productId], names: [d.item.name], items: [d.item], note: d.note || null }]));
}

function caterpillarsCard({ s, offers }) {
  if (!atLeast(s.insect, 'moderate') || !offers.caterpillars?.item) return null;
  const { item, limitWarning } = offers.caterpillars;
  return cardFor('caterpillars', {
    ...limitNoteOf(limitWarning),
    title: 'Insects: check for caterpillars',
    finding: `Photos show ${s.insect} insect damage.`,
    check: CHECKS.caterpillars,
    detail: protocolLine(item),
    productIds: [item.productId],
    items: [item],
    actionLabel: 'Found them. Add it',
    dismissLabel: 'Nothing found',
  });
}

function dryCard({ s, offers }) {
  if (!atLeast(s.drought, 'minor') || !offers.dry_spots?.item) return null;
  const { item, limitWarning } = offers.dry_spots;
  return cardFor('dry_spots', {
    ...limitNoteOf(limitWarning),
    title: 'Dry spots',
    finding: `Photos show ${s.drought} drought stress.`,
    detail: protocolLine(item),
    productIds: [item.productId],
    items: [item],
    actionLabel: `Add ${item.name}`,
  });
}

// ── the record ──────────────────────────────────────────────────────────────

const MAX_RECORD_PRODUCTS = 4;

// One card of the record. With GATE_LAWN_TROUBLE_AREAS live, a card taken at a place also names that place (a closed-list place) and its
// product ids are the ones actually added: the ids stay a flat list, narrowed to the applied products when the completion's list is
// known, and a card with a place and nothing applied is not taken. Without a valid place the card is exactly what it always was.
function frozenCard(card, productIds, appliedIds) {
  const base = { kind: card.kind, shown: true, checked: card.checked === 'found' || card.checked === 'none' ? card.checked : null, taken: card.taken === true, productIds };
  const live = require('../config/feature-gates').lawnTroubleAreasLive();
  if (!live || !base.taken || !require('./lawn-trouble-areas').isPlace(card.place)) return base;
  const added = appliedIds ? productIds.filter((id) => appliedIds.has(id)) : productIds;
  return { ...base, taken: added.length > 0, productIds: added, ...(added.length ? { place: card.place } : {}) };
}

/**
 * The completion's record of the guide (owner choice D4): `{ lawnTreatmentGuide: { v: 1, cards } }`
 * to spread into structured_notes, or `{}`. Built from the `treatmentGuide` block of the submit's
 * `lawnFast` echo, checked here: only while the gate is live, only version 1, unknown kinds and
 * repeats dropped, product ids uuids (at most four each), `checked` found | none | null,
 * `taken` a boolean (every product the card offers is on the sheet; the client decides). Every card kept was shown. Frozen on the record for tuning the rules and read
 * by no customer or public path. With GATE_LAWN_TROUBLE_AREAS live a card taken at a place also carries `place` (see frozenCard).
 */
// The lower-case ids of the products a completion applied, or null when its list is not known.
const appliedIdsOf = (products) => (Array.isArray(products) ? new Set(products.map((row) => String(row?.productId || '').toLowerCase())) : null);

function treatmentGuideFreeze(lawnFast, { products = null, appliedIds = appliedIdsOf(products) } = {}) {
  if (!require('../config/feature-gates').lawnTreatmentGuideLive()) return {};
  const block = lawnFast && typeof lawnFast === 'object' ? lawnFast.treatmentGuide : null;
  if (!block || typeof block !== 'object' || Array.isArray(block) || block.v !== 1) return {};
  const seen = new Set();
  const cards = [];
  for (const card of Array.isArray(block.cards) ? block.cards.slice(0, KINDS.length * 2) : []) {
    if (!card || typeof card !== 'object' || !KINDS.includes(card.kind) || seen.has(card.kind)) continue;
    seen.add(card.kind);
    const productIds = [...new Set((Array.isArray(card.productIds) ? card.productIds : [])
      .filter((id) => typeof id === 'string' && UUID_RE.test(id)).map((id) => id.toLowerCase()))].slice(0, MAX_RECORD_PRODUCTS);
    cards.push(frozenCard(card, productIds, appliedIds));
  }
  return { lawnTreatmentGuide: { v: 1, cards } };
}

// The technician's own finds, read back from the record for the lawn report's finding-to-product tie
// (service-report/lawn-report-facts.js, GATE_LAWN_REPORT_FACTS): the cards whose check was answered
// "found" and whose product was taken, with the product ids the card named. Only the kinds that name
// something the technician saw (fungus, chinch bugs, caterpillars). The one deliberate reader of the record
// besides the freeze above. The echo came from the client, so a find reaches a customer only after
// verifyGuideFind below has checked it. Pure.
const TECH_FIND_KINDS = Object.freeze(['fungus', 'chinch', 'caterpillars']);
function guideTakenFindings(structuredNotes) {
  const notes = parseJson(structuredNotes);
  const block = notes && notes.lawnTreatmentGuide;
  if (!block || typeof block !== 'object' || block.v !== 1 || !Array.isArray(block.cards)) return [];
  const seen = new Set();
  const finds = [];
  for (const card of block.cards) {
    if (!card || card.checked !== 'found' || card.taken !== true || !TECH_FIND_KINDS.includes(card.kind) || seen.has(card.kind)) continue;
    seen.add(card.kind);
    finds.push({ kind: card.kind, productIds: Array.isArray(card.productIds) ? card.productIds.map((id) => String(id).toLowerCase()) : [] });
  }
  return finds;
}

// What the program's staged rows say each find's product must be (the same definitions the cards use above):
// the fungus card's fungicide (role), the caterpillar row (gates.trigger), the chinch rungs (gates.trigger).
const FIND_ROW_TEST = Object.freeze({
  fungus: (row) => row.role === FUNGICIDE_ROLE,
  caterpillars: (row, gates) => gates.trigger === CATERPILLAR_TRIGGER,
  chinch: (row, gates) => CHINCH_TRIGGERS.includes(gates.trigger),
});

/**
 * Whether a technician's recorded find is real enough to be told to the customer. false on any definite doubt (a
 * missing id, a product the program does not stage for the card), and the find stays on the technician record only.
 * A failed READ throws (see below).
 *   - every product id the card named is a uuid and a staged program row of the card's own kind (a fungicide
 *     row for fungus, the caterpillar row, a chinch rung), so a modified echo cannot name any product it likes;
 *   - a fungus card also needs the confirmed assessment to read fungus minor or worse, a caterpillar card insect
 *     damage moderate or worse (the live guide's own thresholds, from `signals`); the standing chinch tap is
 *     offered in every month by design, so chinch is checked against its rungs alone.
 * `signals` is signalsFromAssessment(assessment, run) of the confirmed assessment, or null (fungus and
 * caterpillars then fail). The applied-product side (that those products really went down on the visit, and are
 * of the right kind) is checked by the caller against the visit's rows.
 */
async function verifyGuideFind({ kind, productIds, signals, knex }) {
  const test = FIND_ROW_TEST[kind];
  const ids = Array.isArray(productIds) ? productIds : [];
  if (!test || !ids.length || !ids.every((id) => UUID_RE.test(id))) return false;
  if (kind === 'fungus' && !(signals && atLeast(signals.fungus, 'minor'))) return false;
  if (kind === 'caterpillars' && !(signals && atLeast(signals.insect, 'moderate'))) return false;
  const { activeProtocolProducts } = require('./lawn-protocol-retired');
  // A failed program read THROWS: it is not an answer. The caller (the facts freeze) treats it as a failed attempt
  // and records that, instead of freezing a visit without a find it could not check.
  const staged = await activeProtocolProducts(knex('lawn_protocol_products as lpp'), 'lpp')
    .whereIn('lpp.product_id', ids)
    .select('lpp.product_id', 'lpp.role', 'lpp.gates');
  return ids.every((id) => staged.some((row) => String(row.product_id).toLowerCase() === id && test(row, parseJson(row.gates) || {})));
}

module.exports = {
  KINDS,
  WEED_MIN_PERCENT,
  CHECKS,
  CHINCH_TRIGGERS,
  signalsFromAssessment,
  addOnOffers,
  pickAddOns,
  PREVENTION_ONLY_TRIGGERS,
  group11HeldAddOns,
  takeAllAddOns,
  weedOffer,
  blockedProductIds,
  limitWarnedProducts,
  unreadableProductIds,
  UNREADABLE_NOTE,
  resolveChinch,
  chinchLadderIds,
  chinchLadderSets,
  chinchOnlyIdsOf,
  buildCards,
  treatmentGuideFreeze,
  guideTakenFindings,
  verifyGuideFind,
};
