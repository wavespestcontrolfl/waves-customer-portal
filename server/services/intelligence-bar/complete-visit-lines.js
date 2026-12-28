/**
 * Intelligence Bar — which visits complete_visit takes, and what each kind asks for
 * server/services/intelligence-bar/complete-visit-lines.js
 *
 * complete-visit-tools.js owns the card, the bill and the completion. A line says which visits are its own, what its Complete
 * sheet asks for, and what that sheet adds to the /complete body. Pest is the first (owner 2026-12-24). Tree & shrub and the
 * lawn re-service (owner "Yes, build the glasses plan in that order" 2026-12-28) are dark behind GATE_IB_COMPLETE_TREE_LAWN;
 * rodent trapping and mosquito visits behind GATE_IB_COMPLETE_TRAP_MOSQUITO; termite treatments behind
 * GATE_IB_COMPLETE_TERMITE; regular lawn visits behind GATE_IB_COMPLETE_LAWN (complete-visit-lawn.js). Off, they are refused as any other kind. Each
 * reads the visit through its own sheet's context, so it takes no visit that sheet would not.
 */
const db = require('../../models/db');
const { etDateString } = require('../../utils/datetime-et');
const { serviceKeys: TRAPPING_KEYS } = require('../../../shared/rodent-trapping-short-form.json');
const { serviceKeys: MOSQUITO_KEYS, mixes: MOSQUITO_MIXES } = require('../../../shared/mosquito-short-form.json');
const { serviceKeys: TERMITE_KEYS } = require('../../../shared/termite-short-form.json');
const { workOf, termiteProduct, soilGallons, termiteApplication, termiteValues } = require('../termite-visit-record');

const METHOD_WORDS = {
  spot_treatment: 'spot treatment', perimeter_spray: 'perimeter spray', bait_placement: 'bait placement', granular_broadcast: 'granular broadcast',
  broadcast_spray: 'broadcast spray', foliar_spray: 'foliar spray', soil_drench: 'soil drench',
};
// Mosquito and termite methods come from the product and the work, so they are never asked or offered.
const PRODUCT_METHOD_WORDS = { station_check: 'station check', foam: 'foam', wood_spray: 'wood treatment' };
// The pest sheet's own areas (fast-complete-voice-fill.js PEST_SHEET_*; the unit test holds them equal).
const AREAS = ['Inside', 'Outside', 'Garage'];

// What a kind of visit has nothing of its own for.
const NOTHING_MORE = {
  mixed: () => [], mixOf: () => undefined, counted: () => false, onProduct: () => ({}),
  fill: (said) => said,
  report: (said, _products, missing) => { if (!said) missing.push('what was done, for the customer’s report'); return said; },
  work: () => null, workWords: () => [], workRefusal: () => null,
};

// ── The product he means ──

const words = (text) => String(text || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

// One catalog product for the said name: its exact name, else the only product carrying every said word. Several = ask.
function matchProduct(name, catalog) {
  const said = words(name);
  if (!said.length) return { row: null, options: [] };
  const exact = catalog.filter((row) => words(row.name).join(' ') === said.join(' '));
  const hits = exact.length ? exact : catalog.filter((row) => { const has = new Set(words(row.name)); return said.every((word) => has.has(word)); });
  return hits.length === 1 ? { row: hits[0], options: [] } : { row: null, options: hits.slice(0, 6).map((row) => row.name) };
}

const PEST = {
  ...NOTHING_MORE,
  serviceLine: 'pest',
  keys: new Set(['pest_general_monthly', 'pest_general_bimonthly', 'pest_general_quarterly', 'pest_general_semiannual', 'pest_re_service']),
  methods: ['spot_treatment', 'perimeter_spray', 'bait_placement', 'granular_broadcast'],
  areas: AREAS,
  read: (id) => require('../pest-recap').buildRecapContext(id),
  needsSqft: () => false,
  refuses: () => null,
  body: ({ reservice }) => ({ includePayLink: !reservice, requestReview: true }),
};

// What pest's context reads and the short sheets' contexts leave to /complete.
async function shortSheetContext(id, build) {
  const [ctx, existingRecord, away] = await Promise.all([
    build(id),
    db('service_records').where({ scheduled_service_id: id }).first('id'),
    require('../away-watch').visitInAwayWatchWindow(db, id),
  ]);
  // An Away Watch visit needs photos.
  return { ...ctx, existingRecord, eligible: ctx.eligible === true && !away };
}

const feet = (sqft) => Number(sqft).toLocaleString('en-US');
const savedSize = (what, sqft, estimated) => (sqft > 0 ? ` (the ${estimated ? 'estimated' : 'saved'} ${what} is ${feet(sqft)})` : '');

const TREE_SHRUB = {
  ...NOTHING_MORE,
  serviceLine: 'tree_shrub',
  keys: new Set(['tree_shrub_quarterly', 'tree_shrub_6week', 'tree_shrub_program']),
  methods: ['foliar_spray', 'soil_drench', 'granular_broadcast'],
  areas: [],
  read: (id) => shortSheetContext(id, require('../tree-shrub-fast-context').buildTreeShrubFastContext),
  // The 13-0-13 bed feed has a county cap per square foot (FastCompleteTreeShrubSheet.jsx needsBedArea).
  needsSqft: (product) => /\b13-0-13\b/.test(product.name),
  sizeHint: (ctx) => savedSize('bed size', ctx.bedSqft, ctx.bedSqftEstimated),
  // An injection is dosed per tree, and NutriRoot has questions of its own.
  refuses: (product) => (product.tsFlags?.injection || product.tsFlags?.nutriRoot ? `${product.name} needs more than an amount.` : null),
  body: ({ products, ctx }) => ({
    structuredFindings: { type: 'tree_shrub', values: rotationChecked(products, ctx) },
    includePayLink: true, requestReview: true, reviewTiming: 'auto',
  }),
};

// "Yes" only when the app could check the rotation itself, as the sheet answers it; else unanswered, never claimed.
const GROUP_FIELDS = ['irac_group', 'frac_group', 'hrac_group', 'hrac_group_secondary', 'moa_group'];
function rotationChecked(products, ctx) {
  const logged = products.filter(({ row }) => row.tsFlags?.needsIracFrac);
  const checked = !ctx.warningsUnavailable && logged.every(({ row }) => GROUP_FIELDS.some((field) => String(row[field] ?? '').trim()));
  return logged.length && checked ? { irac_frac_logged: 'Yes' } : {};
}

const LAWN_RESERVICE = {
  ...NOTHING_MORE,
  serviceLine: 'lawn',
  keys: new Set(['lawn_re_service']),
  methods: ['spot_treatment', 'broadcast_spray', 'granular_broadcast', 'soil_drench', 'foliar_spray', 'bait_placement'],
  areas: [],
  read: (id) => shortSheetContext(id, require('../lawn-reservice-fast-context').buildLawnReserviceFastContext),
  needsSqft: (_product, method) => require('../complete-scheduled-service').requiresSqftForReportApplication(method, 'lawn'),
  sizeHint: (ctx) => savedSize('lawn size', ctx.lawnSqft, ctx.lawnSqftEstimated),
  refuses: () => null,
  body: () => ({
    structuredFindings: { type: 'one_time_lawn_treatment', values: {} },
    includePayLink: true, requestReview: true, wrapUpReviewAsk: true,
  }),
};

// ── Rodent trapping: counts, no products (FastCompleteRodentTrappingSheet.jsx) ──

const RODENTS = ['Roof rat', 'Norway rat', 'House mouse', 'Mixed'];
const TRAP_ACTIONS = ['Traps reset', 'Traps moved', 'Traps replaced', 'New traps added', 'Bait/lure refreshed', 'All traps removed (final check)'];
const REMOVED_ALL = TRAP_ACTIONS[5];
const CHECK_KEYS = ['rodent_trapping_followup', 'rodent_trap_check_additional'];
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
const wholeIn = (value, most) => (Number.isInteger(value) && value >= 0 && value <= most ? value : null);

async function trappingContext(id) {
  const ctx = await shortSheetContext(id, require('../termite-treatment-fast-context').buildRodentTrappingFastContext);
  if (ctx.eligible !== true) return ctx;
  const pins = await db('termite_stations').where({ customer_id: ctx.service.customerId, program: 'trapping', is_active: true })
    .orderBy('station_number').select('id', 'station_number', 'created_at');
  return { ...ctx, pins, check: ctx.trapsOut === true || pins.length > 0 || CHECK_KEYS.includes(ctx.service.serviceKey) };
}

// Each trap on the map with what the operator said about it. Asks until the numbers add up: the report prints that map.
function mappedTraps(pins, { count, caught, caughtIn, notReached }, missing) {
  const numbers = new Set(pins.map((pin) => pin.station_number));
  const unknown = [...caughtIn, ...notReached].filter((number) => !numbers.has(number));
  if (unknown.length) missing.push(`which traps: the map has no trap ${unknown.join(' or ')}`);
  if (count != null && count + notReached.length !== pins.length) missing.push(`which trap numbers they could not reach (the map has ${plural(pins.length, 'trap')})`);
  if (caught > 0 && !caughtIn.length) missing.push('which trap numbers caught something');
  if (caughtIn.some((number) => notReached.includes(number)) || (caughtIn.length > (caught ?? 0))) missing.push('how many rodents were caught, and in which traps');
  const statusOf = (number) => (caughtIn.includes(number) && 'activity') || (notReached.includes(number) && 'inaccessible');
  return pins.map((pin) => ({ id: pin.id, ...(statusOf(pin.station_number) ? { status: statusOf(pin.station_number), touched: true } : { status: 'ok' }) }));
}

// Traps he checked, caught something in or brought back were out before today, whatever is on file (the sheet's trapVisitFor).
function trapWork({ traps = {} }, { pins, check: booked }, missing) {
  const list = (value) => [...new Set(Array.isArray(value) ? value : [])];
  // Trap numbers are the map's: with no map there is nowhere to record them, so the card does not claim them.
  const numbers = (value) => (pins.length ? list(value) : []);
  const [set, checked, caught] = [traps.set, traps.checked, traps.caught].map((value) => wholeIn(value, 99));
  const used = wholeIn(Math.abs(traps.from_truck), 99) ? traps.from_truck : 0;
  const check = booked || checked != null || caught > 0 || used < 0;
  const said = { count: check ? checked : set, caught: check ? caught : null, caughtIn: numbers(traps.caught_in), notReached: numbers(traps.not_reached) };
  const asks = check
    ? [[checked == null, 'how many traps were checked'], [caught == null, 'how many rodents were caught'], [set > 0 && !used, 'how many new traps came off the truck']]
    : [[!set, 'how many traps were set']];
  missing.push(...asks.filter(([unsaid]) => unsaid).map(([, words]) => words));
  const stations = pins.length ? mappedTraps(pins, said, missing) : [];
  // The phone form drops these on a setup too: traps going out today cannot have been reset or moved.
  const actions = check ? TRAP_ACTIONS.filter((action) => list(traps.actions).includes(action)) : [];
  return { ...said, check, actions, used: check ? used : 0, stations, rodent: RODENTS.includes(traps.rodent) ? traps.rodent : null };
}

const trapWords = ({ check, count, caught, caughtIn, notReached, actions, used, rodent }) => [
  check
    ? `${plural(count, 'trap')} checked, ${caught} caught${caughtIn.length ? ` in trap ${caughtIn.join(' and ')}` : ''}${rodent ? `, ${rodent.toLowerCase()}` : ''}`
    : `${plural(count, 'trap')} set${rodent ? ` for ${rodent.toLowerCase()}` : ''}. They come out of stock`,
  notReached.length && `Could not reach trap ${notReached.join(' and ')}`,
  actions.length && actions.join(', '),
  used && (used > 0 ? `${plural(used, 'trap')} off the truck` : `${plural(-used, 'trap')} back in stock`),
].filter(Boolean);

function trapRefusal({ pins }, { actions }) {
  // A map made today is this visit's own setup, which the phone form knows and this one can't tell from an earlier one.
  if (pins.some((pin) => etDateString(new Date(pin.created_at)) === etDateString())) return 'Its traps went on the map today.';
  return pins.length && actions.includes(REMOVED_ALL) ? 'Its traps have to come off the map.' : null;
}

function trapBody({ check, count, caught, actions, used, stations, rodent }) {
  return {
    structuredFindings: { type: 'rodent_trapping', values: {
      species: rodent || 'Unknown', trap_visit_type: check ? 'Follow-up check' : 'Initial setup', traps_checked: String(count),
      ...(check ? { captures: String(caught) } : {}), ...(actions.length ? { trap_actions: actions.join(', ') } : {}),
    } },
    ...(stations.length ? { termiteStations: stations } : {}),
    ...(used ? { trapsUsed: used } : {}),
  };
}

const TRAPPING = {
  ...NOTHING_MORE,
  serviceLine: 'rodent',
  keys: new Set(TRAPPING_KEYS),
  oneTime: true, noAsks: true, noProducts: true,
  methods: [], areas: [],
  read: trappingContext,
  needsSqft: () => false,
  refuses: () => null,
  work: trapWork, workWords: trapWords, workRefusal: trapRefusal,
  body: ({ work }) => ({ ...trapBody(work), includePayLink: true, requestReview: true, reviewTiming: 'auto' }),
};

// ── Mosquito: a tank by the gallon, or a product and its amount (client/src/lib/mosquito-short-form.js) ──

const LARVICIDE = /\bdunks?\b|\bbits\b|\bbriquets?\b|\blarvicid\w*\b|\baltosid\b|\bbti\b/i;
const MOSQUITO_STATION = /\bin2care\b|\bstations?\b/i;
const MOSQUITO_WORK = {
  barrier: { method: 'foliar_spray', plan: 'Directed barrier treatment', event: 'Barrier treatment' },
  water: { method: 'spot_treatment', plan: 'Larvicide applied to labeled water source', event: 'Larvicide applied', area: 'Standing-water source' },
  station: { method: 'station_check', plan: 'Mosquito stations installed or serviced' },
};
function mosquitoWork(product) {
  if (LARVICIDE.test(product.name)) return MOSQUITO_WORK.water;
  return MOSQUITO_STATION.test(product.name) ? MOSQUITO_WORK.station : MOSQUITO_WORK.barrier;
}

// The gallons sprayed, as this visit's own mix: each product's fluid ounces at the rate the phone form uses. Gallons that
// name no product (nothing to spray today, or the past sprays did not load) are asked about, never left out.
function tankProducts({ tank_gallons: gallons }, { ctx: { mix }, named }, missing) {
  if (gallons == null) return [];
  if (!(gallons > 0 && gallons <= 500)) {
    missing.push('how many gallons were sprayed');
    return [];
  }
  const tank = MOSQUITO_MIXES[mix === 'callback' ? 'none' : mix || 'start'].products.filter((product) => product.flOzPerGallon);
  if (!tank.length && !named.some((product) => mosquitoWork({ name: product.name || '' }) === MOSQUITO_WORK.barrier)) {
    missing.push('which product was sprayed, and how much of it');
  }
  return tank.map(({ name, flOzPerGallon }) => ({
    name, unit: 'fl_oz', amount: Math.max(0.01, Math.round(gallons * flOzPerGallon * 100) / 100), mix: { ozPerGal: flOzPerGallon, gallons },
  }));
}

function mosquitoBody({ products, ctx }) {
  const done = [...new Set(products.map(({ row }) => mosquitoWork(row)))];
  if (!ctx.typed) return { structuredObservations: [], protocolActionsCompleted: done.map((work) => work.plan) };
  const treated = done.map((work) => work.event).filter(Boolean).join(', ');
  return { structuredFindings: { type: 'mosquito_event', values: treated ? { treatment_completed: treated } : {} } };
}

const MOSQUITO = {
  ...NOTHING_MORE,
  serviceLine: 'mosquito',
  keys: new Set(MOSQUITO_KEYS),
  oneTime: true, noAsks: true,
  methods: [], areas: [],
  read: (id) => shortSheetContext(id, require('../termite-treatment-fast-context').buildMosquitoFastContext),
  needsSqft: () => false,
  methodOf: (product) => mosquitoWork(product).method,
  // A dunk, briquet or station is counted; the catalog often has no unit for one.
  counted: (product) => LARVICIDE.test(product.name) || MOSQUITO_STATION.test(product.name),
  onProduct: ({ row, mix }, { ctx }) => ({
    targets: ['Mosquitoes'],
    applicationArea: ctx.typed ? '' : mosquitoWork(row).area || '',
    ...(mix ? { rate: mix.ozPerGal, rateUnit: 'fl_oz/gal', sprayedGallons: mix.gallons } : {}),
  }),
  mixed: tankProducts,
  refuses: () => null,
  body: ({ products, ctx }) => ({ ...mosquitoBody({ products, ctx }), includePayLink: true, requestReview: true, reviewTiming: 'auto' }),
};

// ── Termite treatments: feet and depth, or gallons, and the posted notice (FastCompleteTermiteTreatmentSheet.jsx) ──

const TERMITES = ['Subterranean termites', 'Formosan subterranean termites', 'Drywood termites'];
const TERMITE_EVIDENCE = [
  'Live termites observed', 'Active shelter tubes', 'Inactive shelter tubes', 'Wood damage observed', 'Swarmers / discarded wings',
  'Frass / pellets', 'Previous treatment evidence',
];
const TERMITE_AREAS = [
  'Foundation perimeter', 'Exterior perimeter', 'Garage / slab edge', 'Interior slab penetrations', 'Plumbing penetrations',
  'Expansion joints', 'Wall void', 'Attic framing', 'Crawlspace', 'Exposed wood framing',
];
const above = (value, most) => (Number.isFinite(value) && value > 0 && value <= most ? value : null);

function termiteWork({ termite: said = {}, tank_gallons: tank }, ctx, missing) {
  const work = workOf(said.work) ? said.work : ctx.bookedWork;
  const { soilRun } = workOf(work);
  const [feet, depth] = [above(said.feet, 5000), above(said.depth_ft, 20)];
  const onFile = [ctx.tracedFeet, ctx.quotedFeet, ctx.homeFeet].find((size) => size > 0);
  const asks = [
    [soilRun && !feet, `how many feet were treated${onFile ? ` (${Math.round(onFile)} on file)` : ''}`],
    [soilRun && !depth, `how many feet deep${ctx.quotedDepthFt ? ` (${ctx.quotedDepthFt} quoted)` : ''}`],
    [typeof said.notice_posted !== 'boolean', 'whether the treatment notice is posted'],
    [soilRun && said.notice_posted === false, 'to post the notice first, then say it is posted'],
  ];
  missing.push(...asks.filter(([unsaid]) => unsaid).map(([, words]) => words));
  const listed = (value, known) => known.filter((name) => Array.isArray(value) && value.includes(name));
  return {
    work, feet, depth, tank, strength: said.strength, notice: said.notice_posted,
    termite: TERMITES.includes(said.kind) ? said.kind : null, evidence: listed(said.evidence, TERMITE_EVIDENCE), areas: listed(said.areas, TERMITE_AREAS),
  };
}

// A concentrate is recorded by the gallons of finished mix: as said, else the label's for the feet and depth when it is the
// only product. Undefined for a product that is not mixed by the gallon, null while something is still to be said.
function termiteMix(row, said, { counts, alone }, missing) {
  const { kind, ozPerGal, strength } = termiteProduct(row, counts.work, counts.strength);
  if (kind !== 'mix') return undefined;
  const { feet, depth, work } = counts;
  const amount = said.amount ?? (alone ? counts.tank : null);
  const byLabel = alone && amount == null && workOf(work).soilRun;
  if (byLabel && !(feet && depth)) return null; // both are asked for already
  const inGallons = said.amount == null || said.unit === 'gal';
  const gallons = byLabel ? soilGallons(feet, depth) : inGallons && above(amount, 5000);
  if (!gallons) {
    missing.push(`how many gallons of ${row.name} mix`);
    return null;
  }
  return { row, amount: Math.round(gallons * ozPerGal * 100) / 100, unit: 'fl_oz', method: termiteApplication(row, work), mix: { ozPerGal, strength, gallons } };
}

const termiteWords = ({ work, feet, depth, notice, termite, evidence, areas }) => [
  `${workOf(work).method}${workOf(work).soilRun ? `, ${feet} feet, ${depth} ${depth === 1 ? 'foot' : 'feet'} deep` : ''}`,
  areas.length && `Treated ${areas.join(', ')}`,
  termite && `For ${termite}`,
  evidence.length && `Seen: ${evidence.join(', ')}`,
  notice ? 'Notice posted' : 'Notice not posted',
].filter(Boolean);

const TERMITE = {
  ...NOTHING_MORE,
  serviceLine: 'termite',
  keys: new Set(Object.keys(TERMITE_KEYS)),
  oneTime: true, noAsks: true,
  methods: [], areas: [],
  read: (id) => shortSheetContext(id, require('../termite-treatment-fast-context').buildTermiteTreatmentFastContext),
  needsSqft: () => false,
  methodOf: (row, { counts }) => termiteApplication(row, counts.work),
  mixOf: termiteMix,
  refuses: (row) => (termiteProduct(row, 'spot').strength && row.epa_reg_number ? null : `The strength or EPA number of ${row.name} is not on file.`),
  work: termiteWork, workWords: termiteWords,
  onProduct: ({ row, mix }, { counts }) => ({
    targets: counts.termite ? [counts.termite] : [],
    applicationArea: counts.areas.join(', '),
    ...(mix ? { rate: mix.ozPerGal, rateUnit: 'fl_oz/gal' } : {}),
    ...(termiteApplication(row, counts.work) === 'soil_drench' ? { areaValue: counts.feet, areaUnit: 'linear_ft' } : {}),
  }),
  body: ({ products, work }) => ({
    structuredFindings: { type: 'termite_treatment', values: termiteValues({ ...work, products }) },
    includePayLink: true, requestReview: true, reviewTiming: 'auto',
  }),
};

const RESERVICE_KEYS = new Set(['pest_re_service', ...LAWN_RESERVICE.keys]);

/** The line a visit belongs to. Pest for anything not named here: its own checks refuse the rest. */
async function lineOf(id) {
  const gates = require('../../config/feature-gates');
  const live = [...(gates.ibCompleteTreeLawnLive() ? [TREE_SHRUB, LAWN_RESERVICE] : []), ...(gates.ibCompleteTrapMosquitoLive() ? [TRAPPING, MOSQUITO] : []), ...(gates.ibCompleteTermiteLive() ? [TERMITE] : []), ...(gates.ibCompleteLawnLive() ? [require('./complete-visit-lawn').LAWN] : [])];
  if (!live.length) return PEST;
  const { profile } = await require('../pest-recap').resolveEligibility(id, db, { strict: true });
  return live.find((line) => line.keys.has(profile?.serviceKey)) || PEST;
}

module.exports = { METHOD_WORDS, PRODUCT_METHOD_WORDS, AREAS, RODENTS, TRAP_ACTIONS, TERMITES, TERMITE_EVIDENCE, TERMITE_AREAS, PEST, TREE_SHRUB, LAWN_RESERVICE, TRAPPING, MOSQUITO, TERMITE, RESERVICE_KEYS, NOTHING_MORE, shortSheetContext, matchProduct, lineOf };
