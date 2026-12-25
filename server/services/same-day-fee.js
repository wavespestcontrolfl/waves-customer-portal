// The $75 same-day fee on a dead rodent job, after the estimate (owner 2026-12-24). The estimate sells it as its own line
// for one day, the day the customer contacted us. A visit booked from it must be on that day, keeps the full total in
// estimated_price and says in same_day_fee how much of it is the fee, and its invoice prints the fee as its own line.
const { SAME_DAY_FEE_KEY, SAME_DAY_FEE_NAME, deadRodentKeyForText } = require('./pricing-engine/dead-rodent-lines');
const { storedEstimateContainer } = require('./estimate-result-container');
const { dateOnlyString } = require('../utils/date-only');
const { etDateString } = require('../utils/datetime-et');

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

const OTHER_DAY_CODE = 'SAME_DAY_FEE_OTHER_DAY';
const otherDayWords = (fee) => `This price includes a same-day fee for a visit on ${spokenDay(fee.date)}. For another day, please contact our office for an updated estimate.`;

/** Approving a price with the fee once its day has passed, with or without a time picked: the refusal to answer, or null. */
function expiredSameDayFeeRefusal(estimate, serviceMode) {
  const fee = serviceMode === 'one_time' ? soldSameDayFee(estimate) : null;
  return fee && fee.date !== etDateString() ? { status: 409, body: { error: otherDayWords(fee), code: OTHER_DAY_CODE } } : null;
}

/**
 * Adds same_day_fee to a visit being booked from this estimate. Another day is refused, never booked with the fee and never
 * booked with it quietly taken off: the price the customer accepted is for that day.
 */
function stampSameDayFee(updates, { estimate, serviceMode, visitDate }) {
  // A plan's first visit is priced on its own; the fee is only ever inside a one-time visit's price.
  const fee = serviceMode === 'one_time' ? soldSameDayFee(estimate) : null;
  if (!fee) return updates;
  if (dateOnlyString(visitDate) !== fee.date) {
    throw Object.assign(new Error(otherDayWords(fee)), { status: 409, statusCode: 409, code: OTHER_DAY_CODE, isOperational: true });
  }
  updates.same_day_fee = fee.amount;
  return updates;
}

// The office can edit an invoice, and the edit keeps the line's category.
const isSameDayFeeLine = (line) => line?.service_key === SAME_DAY_FEE_KEY || [line?.category, line?.description].includes(SAME_DAY_FEE_NAME);
const sameDayFeeTotal = (lines) => lines.filter(isSameDayFeeLine).reduce((sum, line) => sum + cents(line.amount), 0) / 100;
const isDeadRodentInvoiceLine = (line) => Boolean(deadRodentKeyForText([line.service_key, line.category, line.description].join(' ')));

/** The only day a customer is offered for a price with the fee, as slot-search options; {} for any other estimate. */
function sameDayFeeDates(estimate, serviceMode) {
  const fee = serviceMode === 'one_time' ? soldSameDayFee(estimate) : null;
  return fee ? { dateFrom: fee.date, dateTo: fee.date } : {};
}

/** The office booking a visit from an estimate: only the dead rodent visit itself holds the fee. */
function stampStaffSameDayFee(visit, estimate) {
  if (!estimate || !deadRodentKeyForText(visit.service_type)) return visit;
  try {
    return stampSameDayFee(visit, { estimate, serviceMode: 'one_time', visitDate: visit.scheduled_date });
  } catch (err) {
    err.message = `${err.message.split('. ')[0]}. To book another day, take the fee off the estimate first.`;
    throw err;
  }
}

const ROW_PRICES = ['priceAfterDiscount', 'amountAfterDiscount', 'totalAfterDiscount', 'manualFinalOneTime', 'price', 'amount', 'total'];

/** The sold rows as the office books them: the fee is never a visit of its own, so its dollars ride the dead rodent row. */
function foldSameDayFee(rows) {
  const fee = rows.find((row) => row?.service === SAME_DAY_FEE_KEY);
  if (!fee) return rows;
  const work = rows.find((row) => row !== fee && deadRodentKeyForText([row?.service, row?.name, row?.label].join(' ')));
  const withFee = (row) => ({ ...row, ...Object.fromEntries(ROW_PRICES.filter((key) => Number(row[key]) > 0).map((key) => [key, (cents(row[key]) + cents(fee.price)) / 100])) });
  return rows.filter((row) => row !== fee).map((row) => (row === work ? withFee(row) : row));
}

/**
 * The fee as its own line: taken out of the line that holds it, so the total does not move. That is the dead rodent line, or
 * the one line that bills the whole visit (`total`) under another service's name.
 */
function splitSameDayFee(lineItems, sold) {
  const fee = cents(sold?.amount);
  if (!(fee > 0) || lineItems.some(isSameDayFeeLine)) return lineItems;
  const holds = (line) => Number(line.quantity ?? 1) === 1 && cents(line.unit_price) > fee;
  const named = lineItems.findIndex((line) => isDeadRodentInvoiceLine(line) && holds(line));
  const at = named >= 0 ? named : lineItems.findIndex((line) => holds(line) && cents(line.unit_price) === cents(sold.total));
  if (at < 0) return lineItems;
  const rest = (cents(lineItems[at].unit_price) - fee) / 100;
  // The rest of the line (its property, its address) is the fee's too; its own id is not.
  const { client_id: _own, ...held } = lineItems[at];
  const feeLine = { ...held, description: SAME_DAY_FEE_NAME, quantity: 1, unit_price: fee / 100, amount: fee / 100, category: SAME_DAY_FEE_NAME, service_key: SAME_DAY_FEE_KEY };
  return [...lineItems.slice(0, at), { ...lineItems[at], unit_price: rest, amount: rest }, feeLine, ...lineItems.slice(at + 1)];
}

/** An invoice for a visit prints the visit's fee as its own line. */
async function withVisitSameDayFee(database, visitId, lineItems) {
  if (!visitId || !lineItems.length) return lineItems;
  const visit = await database('scheduled_services').where({ id: visitId }).first('same_day_fee', 'estimated_price');
  return splitSameDayFee(lineItems, { amount: visit?.same_day_fee, total: visit?.estimated_price });
}

module.exports = {
  expiredSameDayFeeRefusal, foldSameDayFee, soldSameDayFee, stampSameDayFee, stampStaffSameDayFee, sameDayFeeDates, splitSameDayFee,
  withVisitSameDayFee, isSameDayFeeLine, sameDayFeeTotal,
};
