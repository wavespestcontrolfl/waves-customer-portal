/**
 * Money owed by age: the one split every screen and the Intelligence Bar use. Days are whole ET days past the due
 * date; a bill due today, or with no due date, is current. Labels: client/src/lib/aging-buckets.js.
 */
const AGING_BUCKETS = Object.freeze([
  ['current', 0], ['days_30', 30], ['days_60', 60], ['days_90', 90], ['over_90', Infinity],
]);
const AGING_KEYS = Object.freeze(AGING_BUCKETS.map(([key]) => key));

const agingBucketFor = (daysPastDue) => AGING_BUCKETS.find(([, lastDay]) => daysPastDue <= lastDay)[0];

module.exports = { AGING_KEYS, agingBucketFor };
