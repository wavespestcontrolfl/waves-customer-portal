/**
 * The saved mix sheet of one stop, as lines a technician can read or hear: the Job tab's own products, amounts and
 * warnings (job-card.js buildJobCard), each number as it is stored. Nothing is worked out here: a per-gallon rate stays a
 * per-gallon rate, and the tank amounts for this home stay on the Job tab. A product with no amount on the sheet says so.
 *
 * Read by the "Mix sheet" quick answer (tech-instant-answers.js, no AI) and the technician bar's get_mix_sheet
 * (intelligence-bar/tech-tools.js). No prices, and no access codes or customer notes: only the fields named below are read.
 */
const jobCard = require('./job-card');
const PLAN_PROBLEMS = require('../../shared/lawn-plan-problem-codes.json');

const ON_JOB_TAB = 'Tank amounts for this home are on the stop\'s Job tab.';
const NO_AMOUNT = 'No amount on the sheet. Check the Job tab and the label.';
const SHEET_OFF = 'The mix sheet is switched off. Check the label, or ask the office.';
const NO_SHEET = 'No products on this stop\'s sheet. Ask the office before you mix anything.';
const FL_OZ_PER_ML = 1 / 29.5735;

// At most four places, cut and never rounded up, so the words never go over the sheet. Nothing a technician reads is in mL (owner rule).
function amountText(amount, unit) {
  const ml = /^m(?:l|illilit(?:er|re)s?)$/i.test(String(unit || '').trim());
  const value = Number(amount) * (ml ? FL_OZ_PER_ML : 1);
  if (!(value > 0)) return null;
  return `${Math.floor(value * 10000 + 1e-6) / 10000} ${ml ? 'fl oz' : String(unit || '').replace(/_/g, ' ')}`.trim();
}

// A row with its own amounts for each tank says them tank by tank: its gallon rate times the gallons is not what goes in.
const tankAmounts = (tankSteps, unit) => Object.entries(tankSteps)
  .map(([gallons, steps]) => `${amountText(steps[0], unit)} to ${amountText(steps.at(-1), unit)} in ${gallons} gal`).join(', ');

function rowAmount({ perGallon, dose, tankSteps }) {
  if (tankSteps) return tankAmounts(tankSteps, perGallon.unit);
  const low = perGallon && amountText(perGallon.amount, perGallon.unit);
  if (!low) return dose || null;
  const high = perGallon.amountMax > perGallon.amount ? amountText(perGallon.amountMax, perGallon.unit) : null;
  return `${high ? `${low} to ${high}` : low} per gallon`;
}

// The protocol rows for one product: an added service's product reads its own service (the visit itself when it was booked
// alone), any other the visit and what was added.
function rowsFor(protocol, product) {
  const own = { procedure: protocol?.procedure };
  const added = (protocol?.addons || []).filter((addon) => !product.source || addon.name === product.source);
  return (product.addOnKey && added.length ? added : [own, ...added])
    .flatMap(({ procedure }) => procedure?.fieldGuide?.mixRates || procedure?.mixRates || [])
    .filter((row) => row.productId != null && String(row.productId) === String(product.id));
}

const spotAmount = ({ lawnDose }) => {
  const rate = lawnDose?.rate;
  if (!rate) return null;
  if (rate.percent) return `${rate.percent}% of the spray`;
  const text = amountText(rate.ratePer1000, rate.unit);
  return text ? `${text} per 1,000 sq ft` : null;
};

// The water and the lawn a planned amount is for, from the visit's own plan.
const overLawn = ({ lawnDose }) => [
  lawnDose?.waterGal > 0 && ` in ${Math.round(lawnDose.waterGal * 10) / 10} gal of water`,
  lawnDose?.sqft > 0 && ` over ${Math.round(lawnDose.sqft).toLocaleString('en-US')} sq ft`,
].filter(Boolean).join('');

function amountsOf(product, rows, bedOrPalmDose) {
  if (bedOrPalmDose?.lb > 0) return [`${bedOrPalmDose.lb} lb`];
  const planned = product.planned && amountText(product.planned.amount, product.planned.unit);
  if (planned) return [`${planned}${overLawn(product)}`];
  if (product.governed?.rate) return [product.governed.rate];
  const written = rows.filter((row) => /\d/.test(rowAmount(row))).map((row) => `${rowAmount(row)}${row.where ? ` (${row.where})` : ''}`);
  return written.length ? written : [spotAmount(product)].filter(Boolean);
}

// Navigator and Taurus have a yearly limit at each home: two at 0.06%. A count that is used up, or that could not be read, leaves it out, as on the Job tab.
function taurusSkip(card, product) {
  const eligible = card.pestSizing?.taurusYearly?.eligibleHigh;
  if (card.serviceLine !== 'pest' || !/^(?:navigator|taurus)\s*sc\b/i.test(product.name) || eligible === true) return null;
  return eligible === false ? 'this home has had its yearly limit' : 'the yearly count for this home could not be read';
}

// Palm feed at a home whose palms were counted as none.
const palmSkip = (plan, dose) => (dose?.basis === 'palms' && plan.palms && !Object.values(plan.palms).some(Boolean) ? 'this property has no palms' : null);

const skipReason = (card, product, dose) => dose?.skip || palmSkip(card.treeShrubPlan, dose) || product.lawnDose?.skip || taurusSkip(card, product);

// What may go down and how often, beside the amount: the same words the Job tab shows.
// With several rows, each line names the place it is for.
// A product that is one of several for the job (`oneOf`) says so, and what goes in the tank with another names it (`mixedWith`).
// `shown` false (tech-alerts.js): a yearly count on the high rate is a product warning, and when High may be used is not.
const choiceNotes = ({ oneOf, mixedWith, highNote }, shown) => [mixedWith ? `Goes only with ${mixedWith}` : oneOf && 'Use only one of the products for this job, never mixed', highNote && (shown || !/\byear/i.test(highNote)) && `High: ${highNote}`];
const rowLimits = (rows, shown) => rows.flatMap((row) => [...choiceNotes(row, shown), row.condition, row.sprayVolume, row.note, row.limit].filter(Boolean).map((text) => (rows.length > 1 && row.where ? `${row.where}: ${text}` : text)));
// An add-on's own card: what was sold, its area, its limit, how often this home has had it, and its safety line, as on the Job tab.
const addOnFacts = (governed) => ['sold', 'grass', 'area', 'limit', 'use', 'safety'].map((field) => governed?.[field]);
const limitsOf = ({ governed, yearUse }, rows, shown) => [...new Set([...addOnFacts(governed), ...rowLimits(rows, shown), yearUse?.text, ...(yearUse?.details || [])].filter(Boolean))];

// A limit whose history did not load is not a product warning (the client's lib/quiet-notes.js).
// Nor are the weather and a number that is not on file.
const isUnread = (text) => /could not be|unavailable|(?:limit|rate) on file|not yet verified|spray check|is not on this visit/i.test(text || '');
const unreadOf = (text) => (text || '').split(/(?<=\.)\s+| · /).filter(isUnread);
// `shown` false (tech-alerts.js): how the label says to use it and the weather, and no product warning.
const warningsOf = (product, rows, shown) => [...new Set([
  ...(shown ? [product.yearUse?.alert, product.amountNote, product.governed?.rateNote] : [product.yearUse?.alert, product.amountNote, product.governed?.rateNote].flatMap(unreadOf)),
  ...['required', 'conditions', 'notes'].flatMap((kind) => product.lawnDose?.[kind] || []),
  ['hold', 'caution'].includes(product.verdict) && product.verdictReason,
  product.verdictAction,
  ...rows.flatMap((row) => [row.labelRateMissing && 'Label rate not on file', shown && row.labelWarning, ...(row.calibrationWarnings || [])]),
].filter(Boolean))];

function productLine(card, product, shown) {
  const rows = rowsFor(card.protocol, product);
  const dose = product.addOnKey ? null : card.treeShrubPlan?.doses?.find((item) => item.productId === String(product.id));
  // A product the sheet leaves out today shows the reason in place of an amount.
  const skip = skipReason(card, product, dose);
  const amounts = skip ? [shown || isUnread(skip) ? `Skip today. ${skip[0].toUpperCase()}${skip.slice(1)}` : 'Not in today\'s mix'] : amountsOf(product, rows, dose);
  return {
    product: product.name,
    // A tree and shrub dose that is due goes down today, though its line is written "if needed".
    only_if_needed: Boolean(dose ? dose.ifNeeded : product.conditional),
    amounts: amounts.length ? amounts : [NO_AMOUNT],
    limits: limitsOf(product, rows, shown),
    spreader: product.spreader?.text || null,
    warnings: warningsOf(product, rows, shown),
    // When this home last had the same kind of product. In the data only: the quick answer does not read it out.
    last_same_kind: product.rotation || null,
  };
}

function noteFor(products) {
  if (!products.length) return NO_SHEET;
  return products.some((row) => row.amounts.some((text) => /per gallon/.test(text))) ? ON_JOB_TAB : null;
}

/** The sheet as data; `null` when the visit is gone. `productWarnings` false: without them, as the visit screens show it. */
async function stopMixSheet(serviceId, { dbh, productWarnings = true } = {}) {
  if (!jobCard.jobCardEnabled()) return { products: [], note: SHEET_OFF };
  // A read here leaves no trace: the Job tab alone records what its spray check showed.
  const card = await jobCard.buildJobCard(serviceId, { ...(dbh ? { dbh } : {}), includePricing: false, deps: { recordSprayRainShadow: async () => {} } });
  if (!card) return null;
  const products = (card.products || []).map((product) => productLine(card, product, productWarnings));
  return {
    products,
    plan_warnings: (card.planBlocks || []).filter(({ code, message }) => productWarnings || PLAN_PROBLEMS.includes(code) || /could not be read/i.test(message)).map((block) => block.message).filter(Boolean),
    note: noteFor(products),
  };
}

const sentence = (text) => `${text[0].toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? '' : '.'}`;
const spoken = ({ product, amounts, limits, spreader, warnings }) => [`${product}: ${amounts.join('; ')}`, ...limits, spreader, ...warnings].filter(Boolean).map(sentence).join(' ');

/** The sheet as the quick answer's lines: what goes down today in full. "If needed" products are named only, unless that is all there is. */
function mixSheetLines(sheet) {
  const ifNeeded = sheet.products.filter((row) => row.only_if_needed);
  const today = sheet.products.filter((row) => !row.only_if_needed);
  const extra = today.length ? [ifNeeded.length && `If needed: ${ifNeeded.map((row) => row.product).join(', ')}. Rates are on the Job tab.`] : ifNeeded.map((row) => `If needed: ${spoken(row)}`);
  return [...(sheet.plan_warnings || []).map(sentence), ...today.map(spoken), ...extra, sheet.note].filter(Boolean);
}

module.exports = { stopMixSheet, mixSheetLines };
