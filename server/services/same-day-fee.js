// The $75 same-day fee on a dead rodent job, after the estimate (owner 2026-12-24). The estimate sells it as its own line
// for one day, the day the customer contacted us. A visit booked from it must be on that day, keeps the full total in
// estimated_price and says in same_day_fee how much of it is the fee, and its invoice prints the fee as its own line.
const { SAME_DAY_FEE_KEY, SAME_DAY_FEE_NAME } = require('./pricing-engine/dead-rodent-lines');
const { storedEstimateContainer } = require('./estimate-result-container');
const { dateOnlyString } = require('../utils/date-only');

const cents = (value) => Math.round(Number(value) * 100);

/** The fee a stored estimate sells: { amount, date }, or null. */
function soldSameDayFee(estimate) {
  const container = storedEstimateContainer(estimate?.estimate_data, { pricingAuthority: estimate?.pricing_authority });
  const oneTime = container?.oneTime || {};
  const row = [oneTime.items, oneTime.specItems, container?.specItems, container?.lineItems]
    .filter(Array.isArray).flat().find((item) => item?.service === SAME_DAY_FEE_KEY);
  return row && Number(row.price) > 0 ? { amount: Number(row.price), date: row.sameDayDate } : null;
}

const spokenDay = (date) => new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' });

/**
 * Adds same_day_fee to a visit being booked from this estimate. Another day is refused, never booked with the fee and never
 * booked with it quietly taken off: the price the customer accepted is for that day.
 */
function stampSameDayFee(updates, { estimate, serviceMode, visitDate }) {
  // A plan's first visit is priced on its own; the fee is only ever inside a one-time visit's price.
  const fee = serviceMode === 'one_time' ? soldSameDayFee(estimate) : null;
  if (!fee) return updates;
  if (dateOnlyString(visitDate) !== fee.date) {
    throw Object.assign(new Error(`This price includes a same-day fee for a visit on ${spokenDay(fee.date)}. For another day, please contact our office for an updated estimate.`), {
      status: 409, statusCode: 409, code: 'SAME_DAY_FEE_OTHER_DAY', isOperational: true,
    });
  }
  updates.same_day_fee = fee.amount;
  return updates;
}

/** The fee as its own line: taken out of the line that holds it, so the total does not move. */
function splitSameDayFee(lineItems, amount, isVisitLine) {
  const fee = cents(amount);
  if (!(fee > 0) || lineItems.some((line) => line.service_key === SAME_DAY_FEE_KEY)) return lineItems;
  const at = lineItems.findIndex((line) => isVisitLine(line) && Number(line.quantity ?? 1) === 1 && cents(line.unit_price) > fee);
  if (at < 0) return lineItems;
  const rest = (cents(lineItems[at].unit_price) - fee) / 100;
  const feeLine = { description: SAME_DAY_FEE_NAME, quantity: 1, unit_price: fee / 100, amount: fee / 100, category: SAME_DAY_FEE_NAME, service_key: SAME_DAY_FEE_KEY };
  return [...lineItems.slice(0, at), { ...lineItems[at], unit_price: rest, amount: rest }, feeLine, ...lineItems.slice(at + 1)];
}

module.exports = { soldSameDayFee, stampSameDayFee, splitSameDayFee };
