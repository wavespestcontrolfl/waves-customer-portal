'use strict';

/**
 * The one service an estimate was for, for work that ties its price to its answer (price-study.js, competitor-prices.js).
 * Everything priced on it counts: a pest plan sold with a rodent job is two. Keys are the Margins screen's own
 * (real-margins.js), so a price and the finished visits behind it meet.
 */
const { SERVICE_LINE_LABELS, inferEstimateServiceLines, parseEstimateData, structuredServiceLinesFromData } = require('./estimate-service-lines');
const { linesIn } = require('./estimate-pricing-audit');
const { proposalIsAuthoritative, storedEstimateContainer } = require('./estimate-result-container');
const { serviceKeyOf } = require('./real-margins');

// What starts a plan is part of the plan, not a second thing sold.
const MEMBERSHIP = /membership/i;
const STARTS_A_PLAN = /set-?\s?up|bait\b.*install|install.*\bbait/i;

/** The result without the rows a plan already includes, which keep a price nobody is charged. */
function charged(result) {
  const keep = (rows) => (Array.isArray(rows) ? rows.filter((item) => item && !item.onProg && !item.includedOnProgram) : rows);
  const { oneTime } = result;
  return { ...result, lineItems: keep(result.lineItems), oneTime: oneTime && { ...oneTime, items: keep(oneTime.items), specItems: keep(oneTime.specItems) } };
}

/** What was sold on it, each once: plans by service, one-time jobs by name. */
function soldOn(data, plan) {
  const words = (line) => `${line.label} ${line.serviceKey}`.replace(/_/g, ' ');
  const sold = linesIn(charged(data?.result || {})).filter((line) => line.price > 0 && !MEMBERSHIP.test(words(line)) && !(plan && line.cadence === 'one_time' && STARTS_A_PLAN.test(words(line))));
  return [...new Map(sold.map((line) => {
    const name = String(line.label).replace(/_/g, ' ').trim();
    return [line.cadence === 'recurring' ? line.serviceKey : name.toLowerCase(), { name, cadence: line.cadence, visits: line.visitsPerYear, key: serviceKeyOf({ service_type: words(line), revenue: 1 }) }];
  })).values()];
}

/** The estimate as it is now: a revised one can still hold its older pricing beside the current one. */
function currentData(row) {
  const data = parseEstimateData(row.estimate_data);
  const result = storedEstimateContainer(data, { pricingAuthority: row.pricing_authority });
  return result ? { ...data, result, engineResult: null } : data;
}

/** The service families on it. Notes and what the customer asked about are read only when nothing priced is saved: "no termite treatment" sells none. */
function servicesOf(row, data, sold) {
  const words = sold.length
    ? { service_interest: null, notes: null, description: null, estimateData: { ...data, inputs: { ...data.inputs, leadServiceInterest: null }, engineInputs: { ...data.engineInputs, serviceInterest: null } } }
    : { estimateData: data };
  const estimate = { ...row, ...words };
  const keys = new Set([...inferEstimateServiceLines(estimate), ...structuredServiceLinesFromData(estimate)].map((line) => line.key).filter((key) => key && key !== 'unknown'));
  return keys.size ? keys : new Set(sold.map((one) => one.key).filter((key) => key !== 'other'));
}

/** `{ count, key, name, visits }`, with no key when it was for more than one, or for one we cannot name. A one-time job is told apart by its own name. */
function oneServiceOf(row) {
  const data = currentData(row);
  // A proposal written by hand is what the customer was offered, whatever pricing sits behind it. Its one total can cover anything.
  if (proposalIsAuthoritative(data)) return { count: 0 };
  const plan = Number(row.monthly_total) > 0;
  const sold = soldOn(data, plan);
  const keys = servicesOf(row, data, sold);
  if (keys.size !== 1) return { count: keys.size };
  const [key] = keys;
  // A plan's own line can be missing from an old estimate. The jobs beside it still count.
  const count = Math.max(1, sold.length + (plan && sold.length && !sold.some((one) => one.cadence === 'recurring') ? 1 : 0));
  if (count > 1) return { count };
  const [only] = sold;
  return !plan && only ? { count, key: only.key, name: only.name } : { count, key, name: SERVICE_LINE_LABELS[key], visits: only?.visits };
}

module.exports = { currentData, oneServiceOf };
