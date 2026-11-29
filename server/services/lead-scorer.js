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
const HIGH_FIT_BUCKETS = new Set(['recurring', 'high_ticket_specialty']);
const ESTIMATE_RANK = ['accepted', 'viewed', 'sent'];

const WEIGHT_PROFILES = {
  lead: {
    estimate: { accepted: 20, viewed: 15, sent: 10, draft: 5 },
    smsBands: [[3, 10], [1, 5]],
    engagementCap: 25,
  },
  customer: {
    estimate: { accepted: 15, viewed: 10, sent: 5, draft: 0 },
    smsBands: [[6, 10], [1, 5]],
    engagementCap: 40,
  },
};

const URGENCY_PTS = {
  urgent: 15,
  emergency: 15,
  asap: 15,
  today: 15,
  high: 15,
  soon: 10,
  this_week: 10,
  medium: 10,
};

const LEAD_FRESHNESS_BANDS = [[1, 15], [24, 12], [72, 8], [168, 5], [720, 0], [Infinity, -10]];
const CONTACT_RECENCY_BANDS = [[6.999, 10], [29.999, 5], [90, 0], [Infinity, -10]];
const RATE_BANDS = [[200, 10], [150, 7], [100, 4]];
const SVC_TYPE_BANDS = [[3, 10], [2, 5]];
const TENURE_BANDS = [[24, 10], [12, 7], [6, 4]];
const TIER_PTS = { Platinum: 15, Gold: 12, Silver: 8, Bronze: 4 };

function scoreAtMost(value, bands) {
  for (const [max, pts] of bands) {
    if (value <= max) return pts;
  }
  return 0;
}

function scoreAtLeast(value, bands) {
  for (const [min, pts] of bands) {
    if (value >= min) return pts;
  }
  return 0;
}

function bestEstimateKey(estimates) {
  for (const status of ESTIMATE_RANK) {
    if (estimates.some((e) => e.status === status)) return status;
  }
  return estimates.length > 0 ? 'draft' : null;
}

function scoreLeadInterest(leadRow, customer) {
  const signal = [
    leadRow?.service_interest,
    customer.lead_service_interest,
    customer.landing_page_url,
    customer.lead_source_detail,
  ].filter(Boolean).join(' ').trim();
  if (!signal) return 10;
  const linePts = PEST_TECH2_LINES.has(inferServiceLine(signal)) ? 20 : 10;
  const bucketPts = HIGH_FIT_BUCKETS.has(inferServiceBucket(signal)) ? 10 : 0;
  return linePts + bucketPts;
}

function scoreContactCompleteness(customer) {
  const hasAddress = Boolean(customer.address_line1 && (customer.city || customer.zip));
  return (customer.phone ? 5 : 0) + (hasAddress ? 7 : 0) + (customer.email ? 3 : 0);
}

async function fetchLatestLead(customerId) {
  try {
    return await db('leads')
      .where({ customer_id: customerId })
      .whereNull('deleted_at')
      .orderBy('created_at', 'desc')
      .first();
  } catch {
    return null;
  }
}

function countOf(row) {
  return parseInt(row?.count || 0, 10);
}

function tenureMonthsFor(customer) {
  const since = customer.customer_since || customer.member_since;
  return since ? Math.floor((Date.now() - new Date(since)) / (86400000 * 30)) : 0;
}

function leadFreshnessPts(leadRow, customer) {
  const anchorTs = leadRow?.created_at || customer.created_at || customer.last_contact_date;
  if (!anchorTs) return 0;
  return scoreAtMost((Date.now() - new Date(anchorTs).getTime()) / 3600000, LEAD_FRESHNESS_BANDS);
}

class LeadScorer {
  async calculateScore(customerId) {
    const customer = await db('customers').where({ id: customerId }).first();
    if (!customer) return 0;

    const isLead = PRE_SALE_LEAD_STAGES.has(customer.pipeline_stage);
    const profile = WEIGHT_PROFILES[isLead ? 'lead' : 'customer'];
    const estimates = await db('estimates').where({ customer_id: customerId });
    const inboundSms = await db('sms_log').where({ customer_id: customerId, direction: 'inbound' }).count('* as count').first();

    const estKey = bestEstimateKey(estimates);
    let engagement = (estKey ? profile.estimate[estKey] : 0) + scoreAtLeast(countOf(inboundSms), profile.smsBands);
    let score = 0;

    if (isLead) {
      const leadRow = await fetchLatestLead(customerId);
      const urgencyKey = String(leadRow ? leadRow.urgency : '').toLowerCase();
      score += (URGENCY_PTS[urgencyKey] || 0)
        + leadFreshnessPts(leadRow, customer)
        + scoreLeadInterest(leadRow, customer)
        + scoreContactCompleteness(customer);
    } else {
      if (customer.last_contact_date) {
        const days = Math.floor((Date.now() - new Date(customer.last_contact_date)) / 86400000);
        engagement += scoreAtMost(days, CONTACT_RECENCY_BANDS);
      }
      const svcTypes = await db('service_records').where({ customer_id: customerId }).select('service_type').groupBy('service_type');
      const referrals = await db('referrals').where({ referrer_customer_id: customerId }).count('* as count').first();
      score += (TIER_PTS[customer.waveguard_tier] || 0)
        + scoreAtLeast(Number(customer.monthly_rate) || 0, RATE_BANDS)
        + scoreAtLeast(svcTypes.length, SVC_TYPE_BANDS)
        + scoreAtLeast(tenureMonthsFor(customer), TENURE_BANDS)
        + (countOf(referrals) > 0 ? 5 : 0);
    }

    score += Math.min(profile.engagementCap, engagement);

    // B10: hold deferrals (never attempted) are not failed payments.
    const failedPay = await excludeNeverAttemptedHoldDeferrals(db('payments').where({ customer_id: customerId, status: 'failed' })
      .whereNull('superseded_by_payment_id')
      .where('payment_date', '>', etDateString(addETDays(new Date(), -90))))
      .count('* as count').first();
    score -= countOf(failedPay) * 5;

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
