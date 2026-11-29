const db = require('../models/db');
const { excludeNeverAttemptedHoldDeferrals } = require('./collections/collection-hold');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { inferServiceLine, inferServiceBucket } = require('../utils/service-line-infer');

const PRE_SALE_LEAD_STAGES = new Set([
  'new_lead',
  'contacted',
  'estimate_sent',
  'estimate_viewed',
  'follow_up',
  'negotiating',
]);

const PEST_TECH2_LINES = new Set(['pest', 'mosquito', 'termite', 'rodent', 'specialty']);

class LeadScorer {
  async calculateScore(customerId) {
    const customer = await db('customers').where({ id: customerId }).first();
    if (!customer) return 0;
    let score = 0;

    const estimates = await db('estimates').where({ customer_id: customerId });
    const inboundSms = await db('sms_log').where({ customer_id: customerId, direction: 'inbound' }).count('* as count').first();
    const inboundCount = parseInt(inboundSms?.count || 0, 10);

    if (PRE_SALE_LEAD_STAGES.has(customer.pipeline_stage)) {
      let leadRow = null;
      try {
        leadRow = await db('leads')
          .where({ customer_id: customerId })
          .whereNull('deleted_at')
          .orderBy('created_at', 'desc')
          .first();
      } catch { /* leads table or columns may be absent in unit mocks */ }

      // 1. Speed-to-lead freshness & declared urgency (max 30)
      const urgency = String(leadRow?.urgency || '').toLowerCase();
      if (['urgent', 'emergency', 'asap', 'today', 'high'].includes(urgency)) score += 15;
      else if (['soon', 'this_week', 'medium'].includes(urgency)) score += 10;

      const anchorTs = leadRow?.created_at || customer.created_at || customer.last_contact_date;
      if (anchorTs) {
        const hoursOld = (Date.now() - new Date(anchorTs).getTime()) / 3600000;
        if (hoursOld <= 1) score += 15;
        else if (hoursOld <= 24) score += 12;
        else if (hoursOld <= 72) score += 8;
        else if (hoursOld <= 168) score += 5;
        else if (hoursOld > 24 * 30) score -= 10;
      }

      // 2. Tech #2 pest route & recurring/high-ticket fit (max 30)
      const interestSignal = [
        leadRow?.service_interest,
        customer.lead_service_interest,
        customer.landing_page_url,
        customer.lead_source_detail,
      ].filter(Boolean).join(' ').trim();

      if (interestSignal) {
        const line = inferServiceLine(interestSignal);
        const bucket = inferServiceBucket(interestSignal);
        score += PEST_TECH2_LINES.has(line) ? 20 : 10;
        if (bucket === 'recurring' || bucket === 'high_ticket_specialty') score += 10;
      } else {
        score += 10;
      }

      // 3. Quote & reply engagement (max 25)
      let engagementPts = 0;
      if (estimates.some(e => e.status === 'accepted')) engagementPts += 20;
      else if (estimates.some(e => e.status === 'viewed')) engagementPts += 15;
      else if (estimates.some(e => e.status === 'sent')) engagementPts += 10;
      else if (estimates.length > 0) engagementPts += 5;

      if (inboundCount > 2) engagementPts += 10;
      else if (inboundCount > 0) engagementPts += 5;
      score += Math.min(25, engagementPts);

      // 4. Bookable contact & property completeness (max 15)
      if (customer.phone) score += 5;
      if (customer.address_line1 && (customer.city || customer.zip)) score += 7;
      if (customer.email) score += 3;
    } else {
      // Existing customer scoring: Engagement (max 40) + Value (max 35) + Loyalty (max 15)
      if (estimates.some(e => e.status === 'accepted')) score += 15;
      else if (estimates.some(e => e.status === 'viewed')) score += 10;
      else if (estimates.some(e => e.status === 'sent')) score += 5;

      if (inboundCount > 5) score += 10;
      else if (inboundCount > 0) score += 5;

      if (customer.last_contact_date) {
        const days = Math.floor((Date.now() - new Date(customer.last_contact_date)) / 86400000);
        if (days < 7) score += 10;
        else if (days < 30) score += 5;
        else if (days > 90) score -= 10;
      }

      const tierPts = { Platinum: 15, Gold: 12, Silver: 8, Bronze: 4 };
      score += tierPts[customer.waveguard_tier] || 0;

      const rate = parseFloat(customer.monthly_rate || 0);
      if (rate >= 200) score += 10;
      else if (rate >= 150) score += 7;
      else if (rate >= 100) score += 4;

      const svcTypes = await db('service_records').where({ customer_id: customerId }).select('service_type').groupBy('service_type');
      if (svcTypes.length >= 3) score += 10;
      else if (svcTypes.length >= 2) score += 5;

      if (customer.member_since || customer.customer_since) {
        const since = customer.customer_since || customer.member_since;
        const months = Math.floor((Date.now() - new Date(since)) / (86400000 * 30));
        if (months >= 24) score += 10;
        else if (months >= 12) score += 7;
        else if (months >= 6) score += 4;
      }

      const referrals = await db('referrals').where({ referrer_customer_id: customerId }).count('* as count').first();
      if (parseInt(referrals?.count || 0) > 0) score += 5;
    }

    // Risk deductions
    // B10: hold deferrals (never attempted) are not failed payments.
    const failedPay = await excludeNeverAttemptedHoldDeferrals(db('payments').where({ customer_id: customerId, status: 'failed' })
      .whereNull('superseded_by_payment_id')
      .where('payment_date', '>', etDateString(addETDays(new Date(), -90))))
      .count('* as count').first();
    score -= parseInt(failedPay?.count || 0) * 5;

    score = Math.max(0, Math.min(100, score));
    await db('customers').where({ id: customerId }).update({ lead_score: score });
    return score;
  }

  async recalculateAll() {
    const customers = await db('customers').whereNull('deleted_at').select('id');
    for (const c of customers) {
      await this.calculateScore(c.id);
    }
  }
}

module.exports = new LeadScorer();
