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

/** Holding a time on `day`, or approving today with or without a time picked: the refusal to answer when it is not the fee's day, or null. */
function otherDayRefusal(estimate, serviceMode, day = etDateString()) {
  const fee = serviceMode === 'one_time' ? soldSameDayFee(estimate) : null;
  return fee && fee.date !== day ? { status: 409, body: { error: otherDayWords(fee), code: OTHER_DAY_CODE } } : null;
}

const OLD_PRICE_COLUMNS = ['primary_line_price', ...['line_discount', 'discount'].flatMap((slot) => ['id', 'name', 'type', 'amount', 'dollars'].map((part) => `${slot}_${part}`))];

/**
 * Adds same_day_fee to a visit being booked from this estimate. Another day is refused, never booked with the fee and never
 * booked with it quietly taken off: the price the customer accepted is for that day. A visit already on the schedule
 * (`adopted`) drops its own older price and discounts, which completion would bill instead of the accepted total.
 */
function stampSameDayFee(updates, { estimate, serviceMode, visitDate, adopted = {} }) {
  // A plan's first visit is priced on its own; the fee is only ever inside a one-time visit's price.
  const fee = serviceMode === 'one_time' ? soldSameDayFee(estimate) : null;
  if (!fee) return updates;
  if (dateOnlyString(visitDate) !== fee.date) {
    throw Object.assign(new Error(otherDayWords(fee)), { status: 409, statusCode: 409, code: OTHER_DAY_CODE, isOperational: true });
  }
  for (const column of OLD_PRICE_COLUMNS) if (adopted[column] != null) updates[column] = null;
  updates.same_day_fee = fee.amount;
  return updates;
}

// The office can edit an invoice, and the edit keeps the line's category.
const isSameDayFeeLine = (line) => [line?.service_key, line?.service].includes(SAME_DAY_FEE_KEY) || [line?.category, line?.description].includes(SAME_DAY_FEE_NAME);
// Kept on the invoice line, so a line the office renames is still the fee.
const sameDayFeeIdentity = (row) => (isSameDayFeeLine(row) ? { category: SAME_DAY_FEE_NAME, service_key: SAME_DAY_FEE_KEY } : {});
/** What a discount on an invoice can reach: its subtotal without the fee. */
const discountableTotal = (subtotal, lines) => (cents(subtotal) - lines.filter(isSameDayFeeLine).reduce((sum, line) => sum + cents(line.amount), 0)) / 100;
const isDeadRodentInvoiceLine = (line) => Boolean(deadRodentKeyForText([line.service_key, line.category, line.description].join(' ')));

/**
 * The only day a customer is offered for a price with the fee, as slot-search options; {} for any other estimate. Dates the
 * customer asked for are kept to: a search that leaves the day out gets an empty window (from after to), which offers nothing.
 */
function sameDayFeeDates(estimate, serviceMode, { dateFrom, dateTo } = {}) {
  const fee = serviceMode === 'one_time' ? soldSameDayFee(estimate) : null;
  if (!fee) return {};
  const asked = dateFrom && dateTo;
  return { dateFrom: asked && dateFrom > fee.date ? dateFrom : fee.date, dateTo: asked && dateTo < fee.date ? dateTo : fee.date };
}

const refusal = (message, code) => Object.assign(new Error(message), { status: 409, statusCode: 409, code, isOperational: true });
const ONE_VISIT = 'This visit\'s price includes the same-day fee, which is for one visit. Book the repeating service on its own.';
const NO_DISCOUNT = 'This visit\'s price includes the same-day fee, which takes no discount. Put the discount on the estimate or on the invoice.';

/**
 * The office booking a visit from an estimate: only the dead rodent visit itself holds the fee. It has to be the visit's main
 * service, so the fee is on the line that a move takes it off, and it takes no booking discount, which would cut the fee too.
 */
function stampStaffSameDayFee(visit, estimate, pricing = {}) {
  if (!estimate) return visit;
  const addons = pricing.addonLines || [];
  // By catalog key first: the office can rename a service.
  const isDeadRodent = (...words) => Boolean(deadRodentKeyForText(words.filter(Boolean).join(' ')));
  if (!isDeadRodent(pricing.primaryServiceKey, visit.service_type)) {
    if (soldSameDayFee(estimate) && addons.some((line) => isDeadRodent(line.serviceKey, line.serviceName, line.name))) {
      throw refusal('This estimate includes a same-day fee. Book the dead rodent job as the visit\'s main service, not as an add-on.', 'SAME_DAY_FEE_MAIN_SERVICE');
    }
    return visit;
  }
  try {
    stampSameDayFee(visit, { estimate, serviceMode: 'one_time', visitDate: visit.scheduled_date });
  } catch (err) {
    err.message = `${err.message.split('. ')[0]}. To book another day, take the fee off the estimate first.`;
    throw err;
  }
  if (!visit.same_day_fee) return visit;
  if (visit.is_recurring) throw refusal(ONE_VISIT, 'SAME_DAY_FEE_ONE_VISIT');
  if (pricing.appointmentDiscount || pricing.primaryDiscount) throw refusal(NO_DISCOUNT, 'SAME_DAY_FEE_NO_DISCOUNT');
  assertPriceHoldsFee(pricing.primaryBase ?? visit.estimated_price, estimate);
  return visit;
}

/** A booking sent with a price from before the fee (or before any other change to the estimate) is not stamped as holding it. */
function assertPriceHoldsFee(price, estimate) {
  const { acceptanceServiceLists, parseEstimateDataSafe } = require('../routes/estimate-public');
  const { oneTimeList } = acceptanceServiceLists(parseEstimateDataSafe(estimate));
  const work = foldSameDayFee(oneTimeList).find(isWorkRow);
  const sold = work && ROW_PRICES.map((key) => work[key]).find(isAmount);
  if (isAmount(price) && isAmount(sold) && cents(sold) === cents(price)) return;
  throw refusal('This price does not match the estimate, which includes a same-day fee. Reload the estimate, or change the price on the estimate first.', 'SAME_DAY_FEE_PRICE_CHANGED');
}

/** The office changing a booked visit that holds the fee: no discount, and no turning it into a repeating service. */
async function refuseSameDayFeeEdit(database, visitId, { discountId, discountType, isRecurring } = {}) {
  if (!discountId && !discountType && !isRecurring) return;
  const visit = await database('scheduled_services').where({ id: visitId }).first('same_day_fee');
  if (visit?.same_day_fee) throw isRecurring ? refusal(ONE_VISIT, 'SAME_DAY_FEE_ONE_VISIT') : refusal(NO_DISCOUNT, 'SAME_DAY_FEE_NO_DISCOUNT');
}

/** Checkout at the visit works on the whole price, fee included, so a discount added there is refused too. */
function refuseCheckoutDiscount(visit, extraLines) {
  if (Number(visit.same_day_fee) > 0 && extraLines.some((line) => Number(line.amount) < 0)) throw refusal(NO_DISCOUNT, 'SAME_DAY_FEE_NO_DISCOUNT');
  return extraLines;
}

const isWorkRow = (row) => Boolean(deadRodentKeyForText([row?.service, row?.name, row?.label].join(' ')));
// What a sold row costs, in the order the booking window reads it.
const ROW_PRICES = ['priceAfterDiscount', 'amountAfterDiscount', 'totalAfterDiscount', 'price', 'amount', 'total'];
const isAmount = (value) => value != null && value !== '' && Number.isFinite(Number(value));

/**
 * The sold rows as the office books them: the fee is never a visit of its own, so its dollars ride the dead rodent row. A saved
 * estimate can list the same rows twice (oneTime.specItems and specItems), so every copy is treated alike and stays a copy.
 * A discount on the estimate is already in the row's price here: a booking that holds the fee takes no discount of its own.
 */
function foldSameDayFee(rows) {
  const fee = rows.find((row) => row?.service === SAME_DAY_FEE_KEY);
  if (!fee) return rows;
  const plus = (value) => (cents(value) + cents(fee.price)) / 100;
  const withFee = (row) => {
    const net = isAmount(row.manualFinalOneTime) ? { manualFinalOneTime: plus(row.manualFinalOneTime) } : {};
    const prices = ROW_PRICES.filter((key) => isAmount(row[key])).map((key) => [key, net.manualFinalOneTime ?? plus(row[key])]);
    return { ...row, ...net, ...Object.fromEntries(prices), sameDayFee: Number(fee.price) };
  };
  return rows.filter((row) => row?.service !== SAME_DAY_FEE_KEY).map((row) => (isWorkRow(row) ? withFee(row) : row));
}

/**
 * The fee as its own line: taken out of the line that holds it, so the total does not move. That is the dead rodent line, or
 * the one line that bills the whole visit (`total`) under another service's name. Work discounted to nothing stays, at $0.
 */
function splitSameDayFee(lineItems, sold) {
  const fee = cents(sold?.amount);
  if (!(fee > 0) || lineItems.some(isSameDayFeeLine)) return lineItems;
  const holds = (line) => Number(line.quantity ?? 1) === 1 && cents(line.unit_price) >= fee;
  const named = lineItems.findIndex((line) => isDeadRodentInvoiceLine(line) && holds(line));
  const at = named >= 0 ? named : lineItems.findIndex((line) => holds(line) && cents(line.unit_price) === cents(sold.total));
  if (at < 0) return lineItems;
  const rest = (cents(lineItems[at].unit_price) - fee) / 100;
  // The rest of the line (its property, its address) is the fee's too; its own id is not.
  const { client_id: _own, ...held } = lineItems[at];
  const feeLine = { ...held, description: SAME_DAY_FEE_NAME, quantity: 1, unit_price: fee / 100, amount: fee / 100, ...sameDayFeeIdentity({ service_key: SAME_DAY_FEE_KEY }) };
  return [...lineItems.slice(0, at), { ...lineItems[at], unit_price: rest, amount: rest }, feeLine, ...lineItems.slice(at + 1)];
}

/** An invoice for a visit prints the visit's fee as its own line. */
async function withVisitSameDayFee(database, visitId, lineItems) {
  if (!visitId || !lineItems.length) return lineItems;
  const visit = await database('scheduled_services').where({ id: visitId }).first('same_day_fee', 'estimated_price');
  return splitSameDayFee(lineItems, { amount: visit?.same_day_fee, total: visit?.estimated_price });
}

module.exports = {
  refuseSameDayFeeEdit, refuseCheckoutDiscount, otherDayRefusal, foldSameDayFee, soldSameDayFee, stampSameDayFee, stampStaffSameDayFee, sameDayFeeDates, splitSameDayFee,
  withVisitSameDayFee, isSameDayFeeLine, sameDayFeeIdentity, discountableTotal,
};
