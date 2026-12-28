/**
 * The tank sheet's reference amounts (Protocols tab, lawn "110-gallon tank mixing reference", GET /admin/protocols/lawn-mix).
 *
 * For each sprayed product the sheet shows what goes in one fill:
 *   per100Gal     100 gal of the big tank (a broadcast liquid line, or any product sold in a 2.5 gal jug),
 *   fullTank      a full tank of the selected rig when it is not 100 gal (the 110 gal tank),
 *   backpack4Gal  the 4 gal FlowZone backpack (every sprayed product: spot work, or a top-up).
 * amount = rate per 1,000 sq ft x (tank gallons / carrier gal per 1,000 sq ft), sized by calculateProductAmount over the area one
 * fill covers. The carrier is the staged program row's own carrier where the job calculation uses it (the spring catch-up, a spot row
 * with its own rate), else the protocol line's stated spray volume ("in 4 gal per 1,000 sq ft"), else the last calibration of that sprayer. A percent-of-spray product (surfactant, 0.25% v/v) is that share of the fill. A spreader
 * product has no tank amount, only its rate per 1,000 sq ft.
 *
 * Reference only (owner 2026-11-26: every safety or limit alert is a warning, never hides an amount): an overdue or estimated
 * sprayer test, a plan hold or a limit is a warning beside the amount. The plan, the job card and the close-out keep their own
 * rules; nothing here feeds a job amount, a cost or a completion.
 */
const { calculateProductAmount, v13RateOptions } = require('./waveguard-plan-engine');
const { etDateString } = require('../utils/datetime-et');
const roundsCatchUp = require('./lawn-rounds-catchup');
const { SURFACTANT_CHECK_NOTE } = require('./lawn-weed-mix');
const { labelUseRate, labelRateCarrier, labelRateHoldText, perGallonRate } = require('../utils/protocol-label-rate');

const BIG_TANK_GAL = 100;
const BACKPACK_GAL = 4;
const TANK_CATEGORIES = new Set(['water_conditioner', 'dry_wg_wdg_wp_df', 'liquid_flowable_sc', 'ec_ew', 'solution_sl', 'liquid_fertilizer', 'adjuvant_last']);
const LIQUID_UNIT = /^(fl[\s_]*oz|gal|gallons?|qt|quarts?|pt|pints?|ml)$/i;
const SMALL_AMOUNT = 0.25;
const GRAMS_PER_OZ = 28.3495;
const ML_PER_FL_OZ = 29.5735;
const FL_OZ_PER_GAL = 128;

// The spray volume a protocol line fixes: "in 4 gal per 1,000 sq ft", "at 2 gal per 1,000 sq ft", "in 4 gal of water per 1,000 sq ft",
// "3 fl oz per 1,000 sq ft in 5 gal of water". null when the line states none.
const LINE_VOLUME = [
  /\b(?:in|at)\s+(\d+(?:\.\d+)?)\s*gal(?:lons?)?\s+(?:of\s+water\s+)?per\s+1,?000\s*sq\.?\s*ft/i,
  /\bin\s+(\d+(?:\.\d+)?)\s*gal(?:lons?)?\s+of\s+water\b/i,
];
function lineCarrierGalPer1000(raw) {
  for (const pattern of LINE_VOLUME) {
    const found = String(raw || '').match(pattern);
    if (found && Number(found[1]) > 0) return Number(found[1]);
  }
  return null;
}

// A percent of the spray volume (a surfactant): the staged row's concentration, else the line's "0.25% of the spray volume".
function concentrationPercent(row, raw) {
  const found = String(row?.gates?.concentration || '').match(/(\d+(?:\.\d+)?)\s*%/)
    || String(raw || '').match(/(\d+(?:\.\d+)?)\s*%\s+of\s+the\s+spray\s+volume/i);
  return found && Number(found[1]) > 0 ? Number(found[1]) : null;
}

// The rate the recipe line states ("6.2 g per 1,000 sq ft"), for a line whose staged row states none (a label-rate row, or no
// row): the recipe's first stated rate, never the catalog default beside it. A range first ("0.5 to 0.7 oz") states no one rate.
const LINE_RATE = /(\d+(?:\.\d+)?)(\s*to\s*\d+(?:\.\d+)?)?\s*(fl\.?\s*oz|oz|lb|g)\s+per\s+1,?000\s*sq\.?\s*ft/i;
function recipeRateOptions(row, raw) {
  const options = v13RateOptions(row);
  if (options.protocolRate || options.deriveNutrientFirst) return { options, lineRate: false };
  const found = String(raw || '').match(LINE_RATE);
  if (!found || found[2]) return { options, lineRate: false };
  // A line in grams ("6.2 g per 1,000 sq ft") is worked out in ounces, the unit every rate is kept in.
  const stated = /^g$/i.test(found[3]) ? { rate: Number((Number(found[1]) / 28.3495).toFixed(4)), unit: 'oz' } : { rate: Number(found[1]), unit: found[3].replace(/\.\s*|\s+/g, ' ').trim() };
  return { options: { protocolRate: stated }, lineRate: true };
}

// How the program mixes the product: added to another product's mix (gates.tankMixWith), or applied alone (gates.applyAlone). A
// surfactant in the Celsius mix carries the Celsius label's heat rule (lawn-weed-mix.js), for its card and the Celsius card.
function mixFields(row, percent) {
  const mixWith = row?.gates?.tankMixWith || null;
  const surfactantNote = percent && /celsius/i.test(mixWith || '') ? SURFACTANT_CHECK_NOTE : null;
  return { mixWith, applyAlone: row?.gates?.applyAlone === true, surfactantNote };
}

// Each sprayer number that differs from a volume the program fixes (Arena at 4 gal per 1,000 sq ft on a sprayer at 2), with the use
// it applies to (null = the whole line): the fill stays (it is sized on the label volume); the card says to mix one 1,000 sq ft dose
// in the label volume and how to put it on (owner 2026-11-27: no pass counts). One check per use and sprayer, with its name.
const fixedVolumes = (lineCarrier, useFills) => [
  ...(lineCarrier ? [{ use: null, label: lineCarrier }] : []),
  ...useFills.map((entry) => ({ use: entry.use, label: entry.carrierGalPer1000 })),
];
function volumeChecks(volumes, sprayers) {
  return volumes.flatMap(({ use, label }) => sprayers
    .filter((sprayer) => rigCarrier(sprayer) > 0 && Math.abs(rigCarrier(sprayer) - label) > 1e-9)
    .map((sprayer) => ({ use, sprayerName: sprayer.system_name || null, labelGalPer1000: label, sprayerGalPer1000: rigCarrier(sprayer) })));
}

const isTwoAndHalfGallonJug = (product) => /^\s*2\.5\s*-?\s*gal/i.test(String(product?.container_size || ''));

function isSpreaderProduct(product, rateUnit) {
  if (TANK_CATEGORIES.has(product?.mixing_order_category)) return false;
  if (LIQUID_UNIT.test(String(rateUnit || '').trim())) return false;
  return /granul|spread/i.test(`${product?.application_method || ''} ${product?.category || ''} ${product?.name || ''}`)
    || /^lb/i.test(String(rateUnit || ''));
}

// A small amount also in metric: dry oz under 0.25 in grams, fl oz under 0.25 in mL.
function metricFor(amount, unit) {
  if (!(amount > 0) || amount >= SMALL_AMOUNT) return {};
  const key = String(unit || '').trim().toLowerCase();
  if (/^fl[\s_]*oz$/.test(key)) return { metricAmount: Number((amount * ML_PER_FL_OZ).toFixed(1)), metricUnit: 'mL' };
  if (key === 'oz') return { metricAmount: Number((amount * GRAMS_PER_OZ).toFixed(1)), metricUnit: 'g' };
  return {};
}

// `sprayer`: the calibration a 'calibration' fill is sized on; the fill names that unit, so the dose is used with that sprayer.
function fill({ gallons, carrier, carrierSource, rateArgs, percent, sprayer }) {
  if (percent) {
    const amount = Number(((percent / 100) * gallons * FL_OZ_PER_GAL).toFixed(3));
    return { gallons, carrierGalPer1000: null, carrierSource: 'concentration', amount, amountUnit: 'fl oz', ...metricFor(amount, 'fl oz') };
  }
  if (!(carrier > 0)) return null;
  const mix = calculateProductAmount({ ...rateArgs, lawnSqft: (gallons / carrier) * 1000, carrierGalPer1000: carrier });
  if (!(mix.amount > 0) || !mix.amountUnit) return null;
  const sprayerName = carrierSource === 'calibration' ? sprayer?.system_name || null : null;
  return { gallons, carrierGalPer1000: carrier, carrierSource, sprayerName, amount: mix.amount, amountUnit: mix.amountUnit, ...metricFor(mix.amount, mix.amountUnit) };
}

const rigCarrier = (calibration) => Number(calibration?.carrier_gal_per_1000 || 0);

// A spot product's label rate per gallon of finished spray (owner 2026-11-27: "Spot products mix per gallon from the label"): the
// line's own declared rate (lineMeta.labelRatePerGallon, for that product's EPA number: protocol-label-rate.js), else the catalog's
// per-gallon rate when the line, its staged row and the catalog give no rate per 1,000 sq ft (as job-card.js reads it). Else null,
// and always null for a big-tank line or a percent-of-spray line (already per gallon). A line the shared label-rate hold covers
// never gets here (noTankCard: no fill in any tank).
function spotRatePerGallon({ lineMeta, product, ratePer1000, bigTank, percent }) {
  if (bigTank || percent) return null;
  const declared = labelUseRate(lineMeta, product);
  // The spray volume the label states the rate over (Tekko Pro on cockroaches: 2 fl oz per gallon at 1 gal per 1,000 sq ft), if any.
  if (declared) return { lo: declared.amount, hi: declared.amountMax, unit: declared.unit, carrier: labelRateCarrier(lineMeta, product) };
  return Number(ratePer1000) > 0 ? null : perGallonRate(product);
}

// The FlowZone 4 gal fill and the sprayer number it is sized on: a per-gallon label rate x 4 with no sprayer in it (its label
// volume, when the label states one, checked against the FlowZone's number), else the area math on the FlowZone's number.
function flowZoneFill(spot, sized, backpack) {
  if (spot) {
    const checks = spot.carrier ? volumeChecks([{ use: null, label: spot.carrier }], [backpack].filter(Boolean)) : [];
    return { fill: perGallonFill(spot), sprayer: null, labelRateHold: null, checks };
  }
  return { fill: sized(BACKPACK_GAL, backpack), sprayer: backpack, labelRateHold: null, checks: [] };
}

// The FlowZone 4 gal fill at a per-gallon label rate: the rate x 4, with no sprayer volume in it.
function perGallonFill(spot) {
  const amount = Number((spot.lo * BACKPACK_GAL).toFixed(3));
  const amountMax = spot.hi > spot.lo ? Number((spot.hi * BACKPACK_GAL).toFixed(3)) : null;
  // A range shows no metric: one metric figure would read as the whole band.
  const metric = amountMax == null ? metricFor(amount, spot.unit) : {};
  return { gallons: BACKPACK_GAL, carrierGalPer1000: spot.carrier || null, carrierSource: 'label_per_gallon', sprayerName: null, amount, amountMax, amountUnit: spot.unit, ...metric };
}

// The spray volume a line's amount is stated over, read as the job calculation reads it, so the sheet and the job card agree:
//   'row'   the staged row's own carrier: the spring catch-up's hose pass (roundsCatchUp.carrierFor, as the plan sizes it), or a spot
//           row that states its own rate (job-card.js sizes that dose on the row's carrier, never the rig's). Read from the row's
//           mode, not the plan's state, so a limit or a hold changes only the warning, never the dose;
//   'line'  the volume the protocol line's text states ("in 4 gal per 1,000 sq ft");
// else [null, null]: each sprayer's own calibration.
function fixedCarrier(item, row) {
  const rowCarrier = roundsCatchUp.carrierFor(item, row, null)
    || (row?.applicationMode === 'spot' && Number(row?.ratePer1000) > 0 && Number(row?.carrierGalPer1000) > 0 ? Number(row.carrierGalPer1000) : null);
  if (rowCarrier) return [rowCarrier, 'row'];
  // A volume stated for one use of a several-use line belongs to that use only (lineUses); the line's other uses take the sprayer's.
  const stated = lineUses(item.raw).length ? null : lineCarrierGalPer1000(item.raw);
  return stated ? [stated, 'line'] : [null, null];
}

// A line with several uses (its ';' clauses, where another clause states its own rate: October Velista's large patch at 2 gal per
// 1,000 sq ft, then fairy ring and dollar spot at their own rates): each clause that states a spray volume, as its own use. [] for a
// line whose one use the volume covers (Arena: the clause after the rate is a recheck note).
function lineUses(raw) {
  const text = String(raw || '');
  const clauses = text.slice(text.indexOf(' \u2014 ') + 1).split(';').map((clause) => clause.trim()).filter(Boolean);
  const withVolume = clauses.filter((clause) => lineCarrierGalPer1000(clause));
  if (!clauses.some((clause) => !lineCarrierGalPer1000(clause) && LINE_RATE.test(clause))) return [];
  return withVolume.map((clause) => ({
    use: clause.split(',')[0].replace(/^\u2014\s*/, '').replace(/\s+(?:in|at)\s+\d[\s\S]*$/i, '').trim(),
    carrier: lineCarrierGalPer1000(clause),
    raw: clause,
  }));
}

// The fills of one scoped use, on its own volume (and its own stated rate, when the clause states one).
function useFill({ use, carrier, raw }, { product, row, nutrientTargets, tankFills }) {
  const rateArgs = { product, ...nutrientTargets, ...recipeRateOptions(row, raw).options };
  const sized = (gallons) => fill({ gallons, carrier, carrierSource: 'line', rateArgs });
  return { use, carrierGalPer1000: carrier, per100Gal: tankFills ? sized(BIG_TANK_GAL) : null, backpack4Gal: sized(BACKPACK_GAL) };
}

// How a granular product goes on: the hand spreader when the line says so (Advion bait on mole cricket tunnels), else a spreader.
const granularApplicator = (raw) => (/hand\s*spreader/i.test(String(raw || '')) ? 'hand_spreader' : 'spreader');

// The selected rig's full tank as its own line: its gallons when it is a tank of another size than 100 gal (the 100 gal line covers
// that one), else 0.
function fullTankGallons(rig) {
  const gallons = Number(rig?.tank_capacity_gal || 0);
  return rig?.system_type === 'backpack' || gallons === BIG_TANK_GAL ? 0 : gallons;
}

// The big tank: a 2.5 gal jug, or a whole-lawn line (a staged row that is not a spot row; with no staged row, a base line).
function goesInBigTank(product, item, row) {
  if (isTwoAndHalfGallonJug(product)) return true;
  return row ? row.applicationMode !== 'spot' : item.role === 'base' && !item.conditional;
}

// A card with no tank fill: a SKIP or inspection line (the plan's INSPECTION_ONLY scope, "IF soil K >80 ppm: SKIP K-Flow") puts
// nothing down; a granular product goes on by spreader or hand spreader at its rate.
function noTankCard(base, { product, item, rate, percent, lineMeta }) {
  if (item.scope === 'INSPECTION_ONLY') return { ...base, skipped: true };
  if (!percent && isSpreaderProduct(product, rate.rateUnit)) return { ...base, application: 'spreader', applicator: granularApplicator(item.raw) };
  // A line the shared label-rate hold covers gets no fill at all, in any tank (base carries none), only the hold's reason.
  const held = labelRateHoldText(lineMeta, product);
  return held ? { ...base, application: 'spray', labelRateHold: held } : null;
}

/**
 * The reference amounts of one matched line. `rig` is the selected calibration (the big tank; a backpack picked as the rig gives
 * no 100 gal or full-tank fill), `backpack` the FlowZone's;
 * `v13Line` the plan's own decision for the line (v13LineState: its staged row and state), absent with the gate off.
 */
function tankReference({ product, item, v13Line, nutrientTargets, rig, backpack, lineMeta }) {
  if (!product) return null;
  const { row, state: planState } = v13Line || {};
  const recipe = recipeRateOptions(row, item.raw);
  const rateArgs = { product, ...nutrientTargets, ...recipe.options };
  const rate = calculateProductAmount({ ...rateArgs, lawnSqft: 1000, carrierGalPer1000: 0 });
  const percent = concentrationPercent(row, item.raw);
  const none = { bigTank: false, fixedCarrierGalPer1000: null, fixedCarrierSource: null, per100Gal: null, fullTank: null, backpack4Gal: null, backpackMissing: false, labelRateHold: null, useFills: [], volumeChecks: [] };
  const base = {
    ratePer1000: rate.ratePer1000, rateUnit: rate.rateUnit, rateSource: recipe.lineRate ? 'recipe_line_rate' : rate.rateSource,
    concentrationPercent: percent, planState: planState || null, ...mixFields(row, percent), ...none,
  };
  const noTank = noTankCard(base, { product, item, rate, percent, lineMeta });
  if (noTank) return noTank;
  const [lineCarrier, lineSource] = fixedCarrier(item, row);
  // A backpack picked as the rig is not the big tank: no 100 gal or full-tank fill, whatever sets the carrier.
  const tankRig = rig?.system_type === 'backpack' ? null : rig;
  const bigTank = goesInBigTank(product, item, row);
  const tankFills = bigTank && rig?.system_type !== 'backpack';
  const sized = (gallons, calibration) => fill({
    gallons, carrier: lineCarrier || rigCarrier(calibration), carrierSource: lineSource || 'calibration', rateArgs, percent, sprayer: calibration,
  });
  const fullGallons = fullTankGallons(rig);
  // A spot product (not the big tank) with a per-gallon label rate mixes per gallon on the FlowZone, never on its gal per 1,000.
  const flowZone = flowZoneFill(spotRatePerGallon({ lineMeta, product, ratePer1000: rate.ratePer1000, bigTank, percent }), sized, backpack);
  const backpack4Gal = flowZone.fill;
  const useFills = percent ? [] : lineUses(item.raw).map((use) => useFill(use, { product, row, nutrientTargets, tankFills }));
  return {
    ...base,
    application: 'spray',
    bigTank,
    fixedCarrierGalPer1000: lineCarrier,
    fixedCarrierSource: lineSource,
    per100Gal: tankFills ? sized(BIG_TANK_GAL, tankRig) : null,
    fullTank: bigTank && fullGallons > 0 ? sized(fullGallons, tankRig) : null,
    backpack4Gal,
    labelRateHold: flowZone.labelRateHold,
    useFills,
    volumeChecks: [...volumeChecks(fixedVolumes(lineCarrier, useFills), [tankFills && tankRig, flowZone.sprayer].filter(Boolean)), ...flowZone.checks],
    // The FlowZone has no sprayer test on file, so its amount cannot be sized (a rate exists, the line fixes no volume).
    backpackMissing: !backpack4Gal && rate.ratePer1000 > 0 && !(lineCarrier || percent || rigCarrier(backpack) > 0),
  };
}

// Why a calibration is not a field test: an estimated (or any other non-verified) status, or no status on file at all.
const notFieldTested = (status) => (status == null ? 'field test not on file' : status !== 'field_verified' ? 'estimated, not field tested' : null);

// The sprayer numbers the owner set with no expiry (owner 2026-11-27, "we will use the best guess"): tank #1 from its tank counts
// (field_verified) and each owner estimate. Their sheet line is a neutral note of the number the amounts use, never a test prompt.
// Its basis: an owner estimate says so; a field-verified row says "from tank counts" only when its notes record tank counts, else
// "field test".
const STANDING_BASIS = {
  field_verified: (calibration) => (/tank count/i.test(calibration.verification_notes || '') ? 'from tank counts' : 'field test'),
  owner_estimate: () => 'owner estimate',
};
function standingNumberNote(calibration, carrier, code) {
  const basisOf = calibration.expires_at == null ? STANDING_BASIS[calibration.calibration_status] : null;
  if (!basisOf) return null;
  const basis = basisOf(calibration);
  const name = calibration.system_name || 'The selected sprayer';
  return { code, severity: 'note', equipmentSystemId: calibration.equipment_system_id || null, message: `${name}: ${Number(carrier)} gal per 1,000 sq ft, ${basis}.` };
}

// The sheet line for a sprayer: a standing number with no expiry gets its neutral note; a test past its expiry (old data) or one
// that is not a field test gets a warning. The amounts stay; the line says what they assume.
function sprayerTestWarning(calibration, { code, noteCode = code, now = new Date() } = {}) {
  const carrier = rigCarrier(calibration);
  if (!calibration || !(carrier > 0)) return null;
  const standing = standingNumberNote(calibration, carrier, noteCode);
  if (standing) return standing;
  const overdue = Boolean(calibration.expires_at) && new Date(calibration.expires_at) <= now;
  const untested = notFieldTested(calibration.calibration_status);
  if (!overdue && !untested) return null;
  const name = calibration.system_name || 'The selected sprayer';
  const at = `${carrier} gal per 1,000 sq ft`;
  const testedOn = calibration.calibrated_at ? ` last tested ${etDateString(new Date(calibration.calibrated_at))}` : '';
  const message = overdue
    ? `Sprayer test overdue: ${name}${testedOn} at ${at}${untested ? ` (${untested})` : ''}. Amounts below assume that. Test the sprayer again.`
    : `Sprayer not field tested: ${name} at ${at} (${untested}). Amounts below assume that. Test the sprayer.`;
  return { code, severity: 'warning', equipmentSystemId: calibration.equipment_system_id || null, message };
}

// A sheet opened with no sprayer picked, while the big tanks on file differ (owner 2026-11-27: tank #1 at 2.0, tank #2 at 4.0): one
// named 100 gal and full-tank line per tank, and each tank's label volume check, never one tank's number for both. The rest of
// the reference (the FlowZone fill, the rate) is the one `tankReference` gives for the first tank. Any other sheet: unchanged.
const tanksDiffer = (tanks) => tanks.length > 1 && new Set(tanks.map((tank) => rigCarrier(tank))).size > 1;
function tankReferenceAcrossTanks({ tanks = [], ...args }) {
  const reference = tankReference(args);
  if (!reference?.bigTank || !tanksDiffer(tanks)) return reference;
  const perTank = tanks.map((tank) => ({ tank, ref: tankReference({ ...args, rig: tank }) }));
  const checks = [...reference.volumeChecks, ...perTank.flatMap(({ ref }) => ref.volumeChecks)];
  return {
    ...reference,
    tankOptions: perTank.map(({ tank, ref }) => ({ sprayerName: tank.system_name || null, per100Gal: ref.per100Gal, fullTank: ref.fullTank })),
    volumeChecks: checks.filter((check, index) => checks.findIndex((other) => other.use === check.use && other.sprayerName === check.sprayerName
      && other.labelGalPer1000 === check.labelGalPer1000) === index),
  };
}

module.exports = { tankReference, tankReferenceAcrossTanks, tanksDiffer, sprayerTestWarning, lineCarrierGalPer1000, BIG_TANK_GAL, BACKPACK_GAL };
