'use strict';

/**
 * What a technician checks on a product before reaching for it, on the job card: how much of its yearly limit this lawn has
 * used, and the label limits on file. A yearly limit is a warning, never a block (owner 2026-10-30). Nothing is counted
 * here: the figures are the plan's own limit read (v13VisitLimits), asked for the products no one has ticked yet.
 */
const logger = require('./logger');
const { addETDays, etCalendarDayOf, formatETDate } = require('../utils/datetime-et');
const { reviewedWeather } = require('./product-label-weather');
const { labelRainRuleFor } = require('../config/label-rain-rules');

const COUNT = 'annual_max_apps';
const AMOUNT = 'annual_max_rate';
const INTERVAL = 'min_interval_days';
const REACHED = 'Yearly limit reached.';
const UNREAD = 'Yearly limit could not be checked.';

const share = (use) => (use.max > 0 ? use.current / use.max : 0);
// In the order they matter: with the year used up, the date the spacing allows is no use to anyone.
const ALERTS = [
  [COUNT, () => REACHED],
  [AMOUNT, (use) => (share(use) >= 1 ? REACHED : 'One more goes over the yearly limit.')],
  [INTERVAL, (use, visitDay) => `Next allowed ${formatETDate(addETDays(new Date(`${visitDay}T12:00:00Z`), use.max - use.current))}.`],
];
const SAID_HERE = new Set(ALERTS.map(([type]) => type));

/** `uses`: every limit the read judged; `blocks`: what it found. Null when the product has no yearly limit and nothing to say. */
function yearUseOf({ uses = [], blocks = [], visitDay }) {
  const tightest = (type) => uses.filter((use) => use.type === type).sort((a, b) => share(b) - share(a))[0];
  const count = tightest(COUNT);
  const amount = tightest(AMOUNT);
  const amountText = amount && share(amount) > 0 ? `${Math.round(share(amount) * 100)}% of the yearly amount used` : null;
  const [worst] = ALERTS.flatMap(([type, say]) => uses.filter((use) => use.type === type && use.violated).map((use) => say(use, visitDay)));
  // A block with no type is a read that failed; any other kind speaks for itself.
  const others = blocks.filter((block) => !SAID_HERE.has(block.type)).map((block) => (block.type ? block.message : UNREAD));
  const alert = [worst, ...others].filter(Boolean).join(' ') || null;
  // Short beside a warning, so the two fit one line on a phone.
  const text = count ? `${count.current} of ${count.max} used${alert ? '' : ` ${count.when}`}` : amountText;
  const interval = uses.filter((use) => use.type === INTERVAL).sort((a, b) => b.limit - a.limit)[0];
  const details = [count && amountText, interval && count?.max !== 1 && `At least ${interval.limit} days between treatments`].filter(Boolean);
  return text || alert || details.length ? { text, alert, details } : null;
}

// The label limits the spray check would judge by: a reviewed label's, else the catalog's once its label is verified.
function trustedLimits(product, source, limitsOf) {
  const review = reviewedWeather(product, source);
  if (review) return review.verified ? review.limits : {};
  return product.label_verified_at ? limitsOf(product) : {};
}

function temperatureText({ minTempF, maxTempF }) {
  if (minTempF != null && maxTempF != null) return `${minTempF} to ${maxTempF}°F`;
  if (maxTempF != null) return `Not over ${maxTempF}°F`;
  return minTempF != null ? `Not under ${minTempF}°F` : null;
}

// The wind limit to print: the lower of the one on file and the label's line for every use, so the card never prints a
// higher number than the one it warns at (Celsius: 15 on file, 10 on the label).
function windLimitOf(product, { maxWindMph }) {
  const line = [].concat(labelRainRuleFor(product)?.wind || []).find((entry) => !entry.services && !entry.text);
  const known = [maxWindMph, line?.mph].filter((mph) => mph != null);
  return known.length ? Math.min(...known) : null;
}

// `said`: the spray check's own words on the card. A wind limit it already gives is not printed again.
function labelFactsOf(product, source, limitsOf, said = '') {
  const limits = trustedLimits(product, source, limitsOf);
  const windMph = windLimitOf(product, limits);
  const hours = Math.round(limits.rainFreeHours * 10) / 10;
  return [
    hours > 0 && `No rain for ${hours} ${hours === 1 ? 'hour' : 'hours'}`,
    windMph != null && !new RegExp(`(above|at) ${windMph} mph( or more)?\\.`).test(said) && `Wind up to ${windMph} mph`,
    temperatureText(limits),
    product.epa_reg_number && `EPA ${product.epa_reg_number}`,
  ].filter(Boolean);
}

// By card: the step's lines are judged by the Bermuda step's own limits, so they are read apart from the other spots.
async function readYearUse(cards, { products, serviceId, structured, dbh, readWidth }) {
  const engine = require('./waveguard-plan-engine');
  const visit = await engine.loadVisitForPlan(dbh, serviceId);
  if (!visit) throw new Error('visit not found');
  const rows = engine.v13ProtocolRows(structured);
  const visitDay = etCalendarDayOf(visit.scheduled_date);
  const found = new Map();
  for (const bermudaStep of [false, true]) {
    const group = cards.filter((card) => Boolean(card.bermudaStep) === bermudaStep);
    const items = group.map((card) => ({ selected: true, product: products.get(card.id), ...(bermudaStep ? { bermudaStep } : {}) }));
    const { uses, capped } = await engine.v13VisitLimits(dbh, visit, items, rows, {}, { readWidth });
    for (const card of group) found.set(card, yearUseOf({ uses: uses.get(String(card.id)), blocks: capped.get(String(card.id)), visitDay }));
  }
  return found;
}

// The yearly sum of one active ingredient across products (bifenthrin) reads as an amount like any other.
const asAmount = (warning) => ({ type: AMOUNT, limit: warning.max, current: warning.current, max: warning.max, violated: warning.severity === 'warning' });

/**
 * The same for one product a technician opens in Other products, on any visit: this property's year so far and, when `proposed`
 * ({ ratePer1000, unit }) is given, that rate on top of it. Only words: nothing is refused here (owner 2026-12-26).
 */
async function yearUseForProduct(dbh, visit, productId, proposed = null) {
  const visitDay = etCalendarDayOf(visit.scheduled_date);
  const { uses = [], warnings = [] } = await require('./application-limits').checkLimits(visit.customer_id, productId, visitDay, dbh, {
    proposal: true, onlyWords: true, ...(proposed ? { proposed } : {}), propertyId: visit.property_id || null, service: visit, excludeScheduledServiceId: visit.id,
    serviceType: visit.service_type, // bifenthrin's yearly amount is for lawns, not a home's walls
  });
  const sums = warnings.filter((warning) => warning.type === 'yearly_chemical_sum').map(asAmount);
  return yearUseOf({ uses: [...uses, ...sums], visitDay });
}

/** Adds `labelFacts` to every card, and `yearUse` to a lawn plan's products a technician picks ("Only if you see it"), and to a one-time weed visit's own mix. */
async function attachProductFacts(cards, { catalog, labelSources, limitsOf, serviceId, structured, dbh, readWidth }) {
  const products = new Map(catalog.map((product) => [product.id, product]));
  const spots = cards.filter((card) => card.lawnDose && (card.conditional || card.planOption || card.visitMix));
  const yearUse = spots.length ? await readYearUse(spots, { products, serviceId, structured, dbh, readWidth }).catch((err) => {
    logger.warn(`[job-card] yearly use not read for ${serviceId}: ${err.message}`);
    return new Map(spots.map((card) => [card, yearUseOf({ blocks: [{}] })]));
  }) : new Map();
  return cards.map((card) => ({
    ...card,
    labelFacts: labelFactsOf(products.get(card.id), labelSources[card.id], limitsOf, card.verdictReason || ''),
    ...(yearUse.get(card) ? { yearUse: yearUse.get(card) } : {}),
  }));
}

module.exports = { attachProductFacts, yearUseForProduct, yearUseOf, labelFactsOf };
