'use strict';

/**
 * The one service an estimate was for, for work that ties its price to its answer (price-study.js, competitor-prices.js).
 * Everything priced on it counts: a pest plan sold with a rodent job is two. Keys are the Margins screen's own
 * (real-margins.js), so a price and the finished visits behind it meet.
 */
const { SERVICE_LINE_LABELS, inferEstimateServiceLines, parseEstimateData, structuredServiceLinesFromData } = require('./estimate-service-lines');
const { storedEstimateContainer } = require('./estimate-result-container');
const { serviceKeyOf } = require('./real-margins');

const itemsOf = (result) => [result?.oneTime?.items, result?.oneTime?.specItems, result?.specItems].filter(Array.isArray).flat();
const nameOf = (item) => String(item.name || item.label || item.service || '').replace(/_/g, ' ').trim();

/** The one-time jobs priced on it, by name, each with its service key. */
function jobsOn(data) {
  const items = itemsOf(data?.result).filter((item) => item && !item.onProg && !item.includedOnProgram && nameOf(item));
  return new Map(items.map((item) => [nameOf(item).toLowerCase(), { name: nameOf(item), key: serviceKeyOf({ service_type: `${nameOf(item)} ${item.service || ''}`.replace(/_/g, ' '), revenue: 1 }) }]));
}

/** The estimate as it is now: a revised one can still hold its older pricing beside the current one. */
function currentData(row) {
  const data = parseEstimateData(row.estimate_data);
  const result = storedEstimateContainer(data, { pricingAuthority: row.pricing_authority });
  return result ? { ...data, result, engineResult: null } : data;
}

/** `{ count, key, name }`, with no key when it was for more than one, or for one we cannot name. A one-time job is told apart by its own name. */
function oneServiceOf(row) {
  const data = currentData(row);
  const estimate = { ...row, estimateData: data, serviceInterest: row.service_interest };
  const lines = [...inferEstimateServiceLines(estimate), ...structuredServiceLinesFromData(estimate)];
  const keys = new Set(lines.map((line) => line.key).filter((key) => key && key !== 'unknown'));
  if (keys.size !== 1) return { count: keys.size };
  const [key] = keys;
  const jobs = [...jobsOn(data).values()].filter((job) => job.key !== 'other');
  const plan = Number(row.monthly_total) > 0;
  const others = jobs.filter((job) => (plan ? job.key !== key : job !== jobs[0]));
  if (others.length) return { count: 1 + others.length };
  return { count: 1, key: plan || !jobs.length ? key : jobs[0].key, name: plan || !jobs.length ? SERVICE_LINE_LABELS[key] : jobs[0].name };
}

module.exports = { currentData, oneServiceOf };
