/**
 * Capital allocation — band channels by LTV:CAC into a "where to dump cash"
 * decision surface.
 *
 * Basis (keep the UI label in sync — charts.jsx CapitalAllocationCard): the
 * numerator is GROSS-PROFIT LTV (12-mo projected GP for recurring + realized GP
 * for one-time — channel-attribution.js), never revenue. The denominator is
 * ALL-IN marketing cost (platform ad spend + channel_fixed_costs retainers +
 * referral rewards), not raw ad spend. There is no separate sales payroll to
 * include (the owner sells); if one ever exists it belongs in the denominator.
 *
 * Rule of thumb (gross-profit LTV:CAC): 3:1 is the floor; the real money is in
 * outlier channels (30:1–200:1) where you pour in as much cash as the channel
 * can absorb. Bands:
 *   losing       <1    — spending more than lifetime gross profit returns
 *   below_target 1–3   — under the 3:1 minimum
 *   healthy      3–10   — profitable
 *   scale        10–30  — strong, increase budget
 *   pour_in      ≥30    — outlier, pour cash in
 *   no_spend     null   — free/organic or untracked (no paid spend to measure)
 *
 * Small-N guard: a ratio off a handful of customers is noise — a channel below
 * MIN_CONFIDENT_CUSTOMERS is flagged confidence='low' and is NOT eligible to be
 * the headline "scale this" opportunity (a 200:1 off 2 customers must not trigger
 * "pour cash in"). Pure / unit-testable.
 */

const MIN_CONFIDENT_CUSTOMERS = 5;

function round1(n) { return Math.round((Number(n) || 0) * 10) / 10; }

// CAC payback in months. lifetimeValue is a 12-MONTH gross-profit figure
// (channel-attribution's projectedLtv12moGP + realized GP), so monthly gross
// profit ≈ lifetimeValue / 12 and payback = spend ÷ (lifetimeValue / 12) =
// 12 ÷ (lifetimeValue / spend) — i.e. 12 over the exact LTV:CAC ratio. Null
// when there's no spend to pay back or no gross profit coming in (a losing
// channel with zero GP never pays back — that's the band's job to flag).
function paybackMonthsFor(exactRatio) {
  if (exactRatio == null || !(exactRatio > 0)) return null;
  return round1(12 / exactRatio);
}

const BAND_META = {
  no_spend:     { label: 'No paid spend', tone: 'neutral', verdict: 'Free or untracked — no ad spend to measure.' },
  losing:       { label: 'Losing money',  tone: 'bad',     verdict: 'Returns less gross profit than it costs — cut or fix.' },
  below_target: { label: 'Below 3:1',     tone: 'warn',    verdict: 'Under the 3:1 floor — improve close rate / targeting, or cut.' },
  healthy:      { label: 'Healthy',       tone: 'good',    verdict: 'Profitable — hold and optimize.' },
  scale:        { label: 'Scale up',      tone: 'good',    verdict: 'Strong returns — increase budget.' },
  pour_in:      { label: 'Pour cash in',  tone: 'great',   verdict: 'Outlier returns — pour in as much as it can absorb.' },
};

function bandFor(ltvCac) {
  if (ltvCac == null) return 'no_spend';
  if (ltvCac < 1) return 'losing';
  if (ltvCac < 3) return 'below_target';
  if (ltvCac < 10) return 'healthy';
  if (ltvCac < 30) return 'scale';
  return 'pour_in';
}

/**
 * rankCapitalAllocation(attribution, opts)
 * @param {Object} attribution  output of buildChannelAttribution + display `source`
 *   names ({ sources:[{ source, sourceKey, ltvCac, cac, adSpend, customers, ... }], blendedLtvCac })
 * @returns { channels (ranked, +band/tone/verdict/confidence), headline, minConfidentCustomers }
 */
function rankCapitalAllocation(attribution = {}, { minConfidentCustomers = MIN_CONFIDENT_CUSTOMERS } = {}) {
  // All-in spend (ad spend + fixed costs) is the CAC denominator; fall back to
  // adSpend for older callers that don't supply allInSpend.
  const spendOf = (c) => Number(c.allInSpend != null ? c.allInSpend : c.adSpend) || 0;
  const channels = (attribution.sources || []).map((s) => {
    // Band off the EXACT ratio (lifetimeValue / all-in spend), not the display-
    // rounded ltvCac — otherwise a 2.96:1 rounds to 3.0 and crosses the 3:1 floor
    // into "Healthy". The rounded ltvCac is still carried through (spread) for display.
    const spend = spendOf(s);
    const exactRatio = spend > 0 ? (Number(s.lifetimeValue) || 0) / spend : null;
    const band = bandFor(exactRatio);
    const meta = BAND_META[band];
    return {
      ...s,
      band,
      bandLabel: meta.label,
      tone: meta.tone,
      verdict: meta.verdict,
      paybackMonths: paybackMonthsFor(exactRatio),
      // small-N guard: too few customers to trust the ratio
      confidence: (s.customers || 0) >= minConfidentCustomers ? 'ok' : 'low',
    };
  });

  // Rank: paid channels (have a ratio) first, by LTV:CAC desc; free/no-spend last.
  channels.sort((a, b) => {
    const aHas = a.ltvCac != null;
    const bHas = b.ltvCac != null;
    if (aHas !== bHas) return aHas ? -1 : 1;
    return (b.ltvCac || 0) - (a.ltvCac || 0);
  });

  // Blend from PAID channels only. attribution.blendedLtvCac divides ALL sources'
  // lifetime value (incl. free organic/referral) by paid spend — for a "where to
  // put ad dollars" card that would let strong organic mask losing paid spend.
  const paid = channels.filter((c) => c.ltvCac != null); // ltvCac null ⇒ no spend (ad or fixed)
  const paidLifetime = paid.reduce((t, c) => t + (Number(c.lifetimeValue) || 0), 0);
  const paidSpend = paid.reduce((t, c) => t + spendOf(c), 0);
  // Band off the EXACT blended ratio (round only for display) — same threshold-drift
  // guard as the per-channel bands, so a 2.96 blend isn't promoted to "Healthy".
  const blendedExact = paidSpend > 0 ? paidLifetime / paidSpend : null;
  const blendedLtvCac = blendedExact == null ? null : round1(blendedExact);
  const blendedBand = bandFor(blendedExact);
  // Small-N guard for the HEADLINE too — the blended ratio is only as trustworthy
  // as the paid customers underneath it. A 22:1 blend off 1 customer must not read
  // as a confident "scale up"; carry the paid-customer count + a confidence flag so
  // the card can fade the headline exactly as it fades the per-channel rows.
  const blendedCustomers = paid.reduce((t, c) => t + (Number(c.customers) || 0), 0);
  const blendedConfidence = blendedCustomers >= minConfidentCustomers ? 'ok' : 'low';
  // Blended CAC (all-in paid spend ÷ paid customers) + payback so the headline
  // can say what a customer costs and how fast the spend comes back, not just
  // the ratio. Both null-safe: no paid customers ⇒ no CAC to state.
  const blendedCac = blendedCustomers > 0 ? Math.round(paidSpend / blendedCustomers) : null;
  // Lifetime value per paid customer (12-month gross profit), the other half of the blended ratio.
  const blendedLtv = blendedCustomers > 0 ? Math.round(paidLifetime / blendedCustomers) : null;
  const blendedPaybackMonths = paybackMonthsFor(blendedExact);

  // Opportunity (the optimistic "pour cash in" call) requires CONFIDENCE — don't
  // bet on a sky-high ratio off a handful of customers. Highest-ratio scale/
  // pour-in channel (channels already sorted by LTV:CAC desc).
  const opp = channels.find(
    (c) => c.confidence === 'ok' && (c.band === 'scale' || c.band === 'pour_in'),
  );
  // Leak (the warning "cut or fix" call). CUTTABLE ad spend (adSpend > 0) flags
  // regardless of confidence — a paid channel that spent real money and returned
  // almost nothing is the clearest waste, even off few customers. But a FIXED-cost-
  // only channel (adSpend === 0: a domain / SEO retainer / vehicle wrap / GBP-mgmt
  // fee) is sunk overhead you can't "cut" on one quarter's ratio, so don't headline
  // it as a leak until it has enough customers to actually judge — otherwise a
  // brand-new channel with one pending lead, or a wrap you already bought for 5
  // years, wrongly becomes the card's top warning. It still shows as its own faded
  // row; it just isn't the "cut or fix" headline. Pick the one wasting the MOST cash.
  const wasted = (c) => spendOf(c) - (Number(c.lifetimeValue) || 0);
  const leakEligible = (c) => c.band === 'losing' && spendOf(c) > 0
    && (c.adSpend > 0 || (c.customers || 0) >= minConfidentCustomers);
  const [leak] = channels.filter(leakEligible).sort((a, b) => wasted(b) - wasted(a));

  return {
    channels,
    headline: {
      blendedLtvCac,
      blendedBand,
      blendedBandLabel: BAND_META[blendedBand].label,
      blendedTone: BAND_META[blendedBand].tone,
      blendedCustomers,
      blendedConfidence,
      blendedCac,
      blendedLtv,
      blendedPaybackMonths,
      paidSpend: round1(paidSpend),
      topOpportunity: opp
        ? { source: opp.source, sourceKey: opp.sourceKey, ltvCac: opp.ltvCac, band: opp.band }
        : null,
      biggestLeak: leak
        ? { source: leak.source, sourceKey: leak.sourceKey, ltvCac: leak.ltvCac }
        : null,
    },
    minConfidentCustomers,
  };
}

module.exports = {
  rankCapitalAllocation,
  bandFor,
  paybackMonthsFor,
  BAND_META,
  MIN_CONFIDENT_CUSTOMERS,
};
