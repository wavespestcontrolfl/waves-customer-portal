const db = require('../../models/db');
const logger = require('../logger');
const { SIGNAL_TYPES } = require('./signal-detector');
const { whereLiveCustomer } = require('../customer-stages');

// Intelligence ENRICHMENT layer.
//
// The canonical health SCORE — overall_score, score_grade, the 6 sub-scores,
// churn_risk/probability/signals, per-day history, and alerts — is owned
// solely by customer-health.js (the nightly diagnostic engine, which also
// folds in this module's behavioral signals). This pass runs AFTER it and only
// ADDS intelligence columns to the current customer_health_scores row:
// upsell_opportunities, next_best_action, lifetime_value_estimate. It never
// recomputes or overwrites the score. This eliminates the prior two-engine
// collision where this file and customer-health.js wrote the same row with
// different algorithms.
class HealthScorer {

  async enrichAllCustomers() {
    const customers = await whereLiveCustomer(db('customers')).select('id');
    logger.info(`Customer enrichment: ${customers.length} customers`);

    let enriched = 0, upsells = 0;
    for (const c of customers) {
      try {
        const result = await this.enrichCustomer(c.id);
        if (result) { enriched++; upsells += result.upsellCount; }
      } catch (err) {
        logger.error(`Enrichment failed for customer ${c.id}: ${err.message}`);
      }
    }

    logger.info(`Customer enrichment complete: ${enriched} enriched, ${upsells} upsell opportunities`);
    return { enriched, upsells };
  }

  async enrichCustomer(customerId) {
    const customer = await db('customers').where('id', customerId).first();
    if (!customer) return null;

    // Canonical health row (written by customer-health.js earlier in the
    // pipeline). Latest row per customer.
    const row = await db('customer_health_scores')
      .where('customer_id', customerId)
      .orderByRaw('scored_at DESC NULLS LAST')
      .first();

    // Behavioral signals → next best action (unresolved only)
    const signals = await db('customer_signals')
      .where('customer_id', customerId)
      .where('resolved', false);
    const riskFactors = signals
      .filter(s => (SIGNAL_TYPES[s.signal_type]?.weight ?? 0) < 0)
      .map(s => ({
        signal: s.signal_type,
        value: s.signal_value,
        severity: s.severity,
        impact: SIGNAL_TYPES[s.signal_type]?.weight,
      }));

    // Upsell opportunities (also persisted to the upsell_opportunities table).
    const upsellOpps = await this.identifyUpsells(customer);

    // Read risk/probability from the canonical row — never recompute them here.
    const churnRisk = row?.churn_risk || 'low';
    const churnProbability = row?.churn_probability != null ? parseFloat(row.churn_probability) : 0.1;
    const nextAction = this.determineNextAction(customer, churnRisk, riskFactors, upsellOpps);
    const ltv = customer.monthly_rate ? parseFloat(customer.monthly_rate) * 12 * (1 - churnProbability) : 0;

    // Write ONLY enrichment columns onto the canonical row. If no row exists
    // yet (scorer hasn't run for this customer), skip the update — writing a
    // score is not this layer's job. Upsells were still persisted above.
    // engagement_trend is mirrored from the canonical score_trend (which the
    // scorer just refreshed) so consumers that surface engagement_trend — e.g.
    // the admin customer-intel at-risk views — never read a stale value
    // left over from the old engine.
    if (row) {
      await db('customer_health_scores').where('id', row.id).update({
        upsell_opportunities: JSON.stringify(upsellOpps),
        next_best_action: nextAction,
        lifetime_value_estimate: ltv,
        engagement_trend: row.score_trend || 'stable',
        updated_at: new Date(),
      });
    }

    return { upsellCount: upsellOpps.length, nextAction, hadRow: !!row };
  }

  // Retired 2026-12-01 (owner "do whatever you rec", Build 3): upsell_opportunities
  // has no live UI consumer and its legacy mosquito/termite rules conflict with the
  // 2026-11-21 pest + lawn ladder. Keep returning [] without scanning or inserting.
  async identifyUpsells() {
    return [];
  }

  // Risk vocabulary is the canonical engine's: low / moderate / high / critical.
  determineNextAction(customer, riskLevel, riskFactors, upsells) {
    if (riskLevel === 'critical') {
      const top = riskFactors[0];
      if (top?.signal === 'COMPETITOR_MENTIONED') return `CALL: Retention save — ${customer.first_name} mentioned competitor`;
      if (top?.signal === 'PAYMENT_FAILED_TWICE') return `CALL: Payment issue — offer card update or payment plan`;
      if (top?.signal === 'COMPLAINT_FILED') return `CALL: Resolve complaint for ${customer.first_name}`;
      return `CALL: Urgent retention check-in with ${customer.first_name}`;
    }

    if (riskLevel === 'high') {
      if (riskFactors.some(f => f.signal.includes('SERVICE_GAP'))) return `SMS: Re-engage — hasn't had service in 60+ days`;
      if (riskFactors.some(f => f.signal === 'PRICE_COMPLAINT')) return `SMS: Value reminder — highlight plan perks + savings`;
      return `SMS: Check-in — ask if everything is going well`;
    }

    if (riskLevel === 'moderate') return `MONITOR: Watch ${customer.first_name} — minor signals detected`;

    if (upsells.length > 0) {
      const best = upsells.sort((a, b) => b.confidence - a.confidence)[0];
      return `UPSELL: Recommend ${best.service.replace(/_/g, ' ')} (+$${best.monthly_value}/mo)`;
    }

    return 'MAINTAIN: Healthy customer — continue standard service';
  }
}

module.exports = new HealthScorer();
