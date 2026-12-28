/**
 * The least a customer already on a plan pays for a one-time pest or one-time mosquito visit, after their 15% off: $149 on NEW quotes
 * (owner 2026-12-28), so the 15% applies in full; $199 on every quote made before. A CODE constant, so an edit in Settings can never move
 * the price on a link already sent; another change of it is a new rule with its own stamp. Everyone else keeps the $199 minimum: a
 * customer with no plan, and one buying a first plan on the same quote. A mosquito visit booked straight on the schedule follows the
 * same rule (mosquitoOneTimeDefaultPrice in routes/admin-schedule.js); a visit already booked keeps its stored price.
 *
 * Each service has its own stamp (true = made at the old minimum), so a visit added to an older quote takes $149 and the quote's other
 * visit keeps $199. `quoted` is the same answer as a symbol: no request can carry it (see QUOTED_ON_OLD_PRICES in mosquito-plan-prices.js).
 */
const PLAN_CUSTOMER_MINIMUM = 149;

const RULES = Object.freeze([
  Object.freeze({
    service: 'one_time_pest', stamp: 'legacyOneTimePestMin199', quoted: Symbol('quotedOneTimePestMin'),
    input: 'oneTimePest', token: 'OT_PEST', form: 'svcOnetimePest', name: /^(one[-\s]?time|ot) (general )?pest\b/i,
  }),
  Object.freeze({
    service: 'one_time_mosquito', stamp: 'legacyOneTimeMosquitoMin199', quoted: Symbol('quotedOneTimeMosquitoMin'),
    input: 'oneTimeMosquito', token: 'OT_MOSQUITO', form: 'svcOnetimeMosquito', name: /^(one[-\s]?time|ot) mosquito\b/i,
  }),
]);
const STAMPS = Object.freeze(RULES.map((rule) => rule.stamp));

// A saved quote replays the minimum it was made at; a visit it never had, and every new quote, take today's.
function legacyMinimum(input, rule) {
  if (Array.isArray(input?.addedServiceKeys) && input.addedServiceKeys.includes(rule.service)) return false;
  return (input?.[rule.quoted] ?? input?.[rule.stamp]) === true;
}

const oneTimeMinimumStamps = (input) => Object.fromEntries(RULES.map((rule) => [rule.stamp, legacyMinimum(input, rule)]));

// Does this service's visit go down to the plan customer's minimum? Only for a customer already on a plan, on a quote made at it.
const usesPlanCustomerMinimum = (input, service, existingMember) => existingMember
  && !legacyMinimum(input, RULES.find((rule) => rule.service === service));

function stampOneTimeMinimumOnLine(line, input) {
  const rule = RULES.find((entry) => entry.service === line?.service);
  if (rule) line[rule.stamp] = legacyMinimum(input, rule);
}

// `usual` is the $199 of the service; a usual minimum set under $149 stays.
const oneTimeMinimum = (usual, planCustomer) => (planCustomer === true ? Math.min(usual, PLAN_CUSTOMER_MINIMUM) : usual);

module.exports = { PLAN_CUSTOMER_MINIMUM, RULES, STAMPS, oneTimeMinimumStamps, usesPlanCustomerMinimum, stampOneTimeMinimumOnLine, oneTimeMinimum };
