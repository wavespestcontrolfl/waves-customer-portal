/**
 * Lead sources ranked for the dashboard's Growth tab (dashboard plan step 3,
 * owner 2026-12-20): each source's first-year profit after the cost to win, its
 * cost per new plan customer and its close rate, over one window (the card asks
 * for 90 days).
 *
 * Basis (channel-attribution.js rows):
 *   first-year profit  12-month projected gross profit for plan customers +
 *                      realized gross profit for one-time customers
 *                      (lifetimeValue), never revenue
 *   cost               all-in marketing cost: platform ad spend +
 *                      channel_fixed_costs + referral rewards (allInSpend)
 *   close rate         new plan customers over leads (every attribution row of
 *                      the source in the window, any stage)
 * A source with no platform ad spend counts only the costs recorded for it
 * (websites, Google Business, the van wrap), so its cost is partial
 * (partialCost) and reads cheaper than it is. Referral is not partial: its cost
 * is the reward paid for each customer it won.
 *
 * Small-N guard: a source below MIN_CONFIDENT_CUSTOMERS customers is flagged
 * confidence='low'.
 *
 * The headline is the one cost to win a plan customer (owner 2026-12-22, over the
 * 2026-12-20 figure that also counted one-time customers): all paid marketing in
 * the window over the plan customers it won. Its lifetime value counts the same
 * plan customers, so the two compare. Pure / unit-testable.
 */
const { formatSourceName } = require('./source-names');

const MIN_CONFIDENT_CUSTOMERS = 5;

function round1(n) { return Math.round((Number(n) || 0) * 10) / 10; }

/**
 * rankCapitalAllocation(attribution, opts)
 * @param {Object} attribution  fetchChannelAttribution output
 *   ({ sources:[{ source, sourceKey, lifetimeValue, adSpend, allInSpend, customers, planCustomers, planLifetimeValue, planGrossProfit, ... }] })
 * @param {Object} opts.leadsBySource  { '<sourceKey>': leads in the same window }
 * @returns { channels (ranked by profitAfterCost), headline, minConfidentCustomers }
 */
function rankCapitalAllocation(attribution = {}, { leadsBySource = {}, minConfidentCustomers = MIN_CONFIDENT_CUSTOMERS } = {}) {
  // All-in spend (ad spend + fixed costs) is the cost; fall back to adSpend for
  // older callers that don't supply allInSpend.
  const spendOf = (c) => Number(c.allInSpend != null ? c.allInSpend : c.adSpend) || 0;
  const sources = [...(attribution.sources || [])];
  // A source whose leads won nobody and cost nothing still ranks: its close rate is the news.
  for (const [sourceKey, leads] of Object.entries(leadsBySource)) {
    if (leads > 0 && !sources.some((s) => s.sourceKey === sourceKey)) {
      sources.push({ sourceKey, source: formatSourceName(sourceKey), lifetimeValue: 0, adSpend: 0, allInSpend: 0, customers: 0, planCustomers: 0 });
    }
  }
  const channels = sources.map((s) => {
    const spend = spendOf(s);
    const leads = Number(leadsBySource[s.sourceKey]) || 0;
    const plan = Number(s.planCustomers) || 0;
    return {
      ...s,
      leads,
      profitAfterCost: Math.round((Number(s.lifetimeValue) || 0) - spend),
      // null when the spend won no plan customer; a source with no cost recorded reads from its spend.
      costPerPlanCustomer: spend > 0 && plan > 0 ? Math.round(spend / plan) : null,
      closeRate: leads > 0 ? round1((plan / leads) * 100) : null,
      partialCost: !(Number(s.adSpend) > 0) && s.sourceKey !== 'referral',
      confidence: (s.customers || 0) >= minConfidentCustomers ? 'ok' : 'low',
    };
  });
  channels.sort((a, b) => b.profitAfterCost - a.profitAfterCost || b.leads - a.leads);

  // The cost to win a plan customer counts the sources with any recorded cost, so a
  // free source never lowers it.
  const paid = channels.filter((c) => spendOf(c) > 0);
  const paidLifetime = paid.reduce((t, c) => t + (Number(c.planLifetimeValue) || 0), 0);
  const paidSpend = paid.reduce((t, c) => t + spendOf(c), 0);
  const paidSoFar = paid.reduce((t, c) => t + (Number(c.planGrossProfit) || 0), 0);
  const ads = channels.filter((c) => Number(c.adSpend) > 0);
  const blendedPlanCustomers = paid.reduce((t, c) => t + (Number(c.planCustomers) || 0), 0);
  return {
    channels,
    headline: {
      blendedLtvCac: paidSpend > 0 ? round1(paidLifetime / paidSpend) : null,
      blendedPlanCustomers,
      blendedCac: blendedPlanCustomers > 0 ? Math.round(paidSpend / blendedPlanCustomers) : null,
      // First-year profit per paid plan customer, the scorecard's LTV.
      blendedLtv: blendedPlanCustomers > 0 ? Math.round(paidLifetime / blendedPlanCustomers) : null,
      paidSpend: round1(paidSpend),
      // Beside the forecast: what each marketing dollar brought back so far, and the platform ads alone.
      backSoFar: paidSpend > 0 ? Math.round((paidSoFar / paidSpend) * 100) / 100 : null,
      adSpend: round1(ads.reduce((t, c) => t + Number(c.adSpend), 0)),
      adPlanCustomers: ads.reduce((t, c) => t + (Number(c.planCustomers) || 0), 0),
    },
    minConfidentCustomers,
  };
}

module.exports = {
  rankCapitalAllocation,
  MIN_CONFIDENT_CUSTOMERS,
};
