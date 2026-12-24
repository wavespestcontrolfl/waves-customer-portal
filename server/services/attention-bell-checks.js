'use strict';

/**
 * The counted checks that had no notification of their own when the Alerts page went away (owner 2026-12-24:
 * "Everything's going to admin notifications"). One notification per check counts what is waiting and clears at zero.
 * Each one reads the item dashboard-alerts.js already computes, so the count and the list it opens agree.
 * Auto Pay coverage is a percentage, not work to finish: it stays a figure on Dashboard Cash.
 */

const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;

// The item's records. A failed read, or a count held through an outage (no `members`), throws: nothing changes.
const membersOf = (alertId) => async () => {
  const { alerts, failures } = await require('./dashboard-alerts').computeDashboardAlerts();
  if (failures.some(({ id, alertIds }) => id === alertId || alertIds?.includes(alertId))) throw new Error('check not read');
  const alert = alerts.find(({ id }) => id === alertId);
  if (!alert) return [];
  if (!alert.members?.length) throw new Error('records not known');
  return alert.members.map((id) => ({ id }));
};

const check = (name, category, alertId, group) => ({
  prefix: `${name}:`, category, load: membersOf(alertId), groupOnly: true, group,
});

const CHECK_KINDS = [
  // Members are `visit:open item`, so a new gap on a counted visit is new work; the count is of visits.
  check('closeout-gap', 'schedule', 'closeout_gaps_today', {
    area: 'Schedule', action: (n) => `${plural(n, 'visit', 'visits')} today not closed out`, link: '/admin/dispatch?tab=schedule',
    countOf: (ids) => new Set(ids.map((id) => id.split(':')[0])).size, done: 'Closed out, or the day ended',
  }),
  check('plan-at-risk', 'billing', 'at_risk_mrr', {
    area: 'Billing', action: (n) => `${plural(n, 'recurring account', 'recurring accounts')} at risk`, link: '/admin/billing-recovery?tab=at-risk',
  }),
  check('builder-warranty', 'lead', 'builder_warranty_expiring', {
    area: 'Leads', action: (n) => `${plural(n, 'builder warranty ends', 'builder warranties end')} soon`, link: '/admin/leads?builder_warranty=expiring',
  }),
  check('lead-source', 'lead', 'leads_unattributed_7d', {
    area: 'Leads', action: (n) => `${plural(n, 'lead', 'leads')} this week with no source`, link: '/admin/leads',
    done: 'Source was added, or the week passed',
  }),
  check('number-unknown', 'lead', 'calls_unmapped_today', {
    area: 'Leads', action: (n) => `${plural(n, 'number that rang is', 'numbers that rang are')} not set up`, link: '/admin/communications#tab=calls',
    done: 'Number was set up, or the day ended',
  }),
  check('lawn-price', 'billing', 'admin_lawn_pricing_invariant_sweep', {
    area: 'Billing', action: () => 'lawn prices need a check', link: '/admin/pricing-logic', done: 'Lawn prices passed the check',
  }),
];

module.exports = { CHECK_KINDS };
