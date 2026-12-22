const db = require('../models/db');
const { isNeverAttemptedHoldDeferral, excludeNeverAttemptedHoldDeferrals } = require('./collections/collection-hold');
const logger = require('./logger');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { SIGNAL_TYPES } = require('./customer-intelligence/signal-detector');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
const { whereLiveCustomer } = require('./customer-stages');
const { intervalDaysForPattern, normalizeRecurringPattern, SEASONAL_FEB_OCT } = require('./recurring-appointment-seeder');

// ---------------------------------------------------------------------------
// Weights for composite score
// ---------------------------------------------------------------------------
const WEIGHTS = {
  payment: 0.25,
  service: 0.20,
  satisfaction: 0.20,
  engagement: 0.15,
  loyalty: 0.10,
  growth: 0.10,
};

// Bounds on how far behavioral signals (from signal-detector) can move the
// composite score. Signals nudge the 6-factor diagnostic; they never dominate
// it, so the radar (sub-scores) and the headline score stay within this band.
const SIGNAL_SCORE_FLOOR = -20; // max points behavioral signals can subtract
const SIGNAL_SCORE_CEIL = 10;   // max points behavioral signals can add

// ---------------------------------------------------------------------------
// Grade helpers
// ---------------------------------------------------------------------------
function getGrade(score) {
  if (score >= 80) return 'A';
  if (score >= 65) return 'B';
  if (score >= 50) return 'C';
  if (score >= 35) return 'D';
  return 'F';
}

function clamp(v, lo = 0, hi = 100) {
  return Math.max(lo, Math.min(hi, Math.round(v)));
}

// ---------------------------------------------------------------------------
// Table-existence cache (reset each batch run)
// ---------------------------------------------------------------------------
let _tableCache = {};
async function tableExists(name) {
  if (_tableCache[name] !== undefined) return _tableCache[name];
  try {
    const exists = await db.schema.hasTable(name);
    _tableCache[name] = exists;
    return exists;
  } catch {
    _tableCache[name] = false;
    return false;
  }
}

async function columnExists(table, column) {
  const key = `col:${table}.${column}`;
  if (_tableCache[key] !== undefined) return _tableCache[key];
  try {
    const exists = Boolean(await db.schema?.hasColumn?.(table, column));
    _tableCache[key] = exists;
    return exists;
  } catch {
    _tableCache[key] = false;
    return false;
  }
}

// ---------------------------------------------------------------------------
// 1. Payment Score (0-100)
// ---------------------------------------------------------------------------
async function computePaymentScore(customerId) {
  const details = { source: 'none', onTimeRate: null, lateCount: 0, failedCount: 0, verified: false };

  // Third-party Bill-To: payer-billed invoices — and the payments linked to them
  // (stored under the homeowner's customer_id but joined via metadata.invoice_id)
  // — belong to the payer (AP contact), not the homeowner. They must NOT count
  // toward the homeowner's payment-health score, or an AP late/failed payment
  // would surface as the customer's delinquency. Fixing it here (not just at the
  // webhook rescore triggers) also covers the nightly batch rescore. Resolve the
  // customer's payer-billed invoice id set once; degrades to "no exclusion" if
  // the payer_id column doesn't exist yet (migration not run).
  let payerInvoiceIds = new Set();
  if (await tableExists('invoices')) {
    try {
      const pr = await db('invoices').where('customer_id', customerId).whereNotNull('payer_id').select('id');
      payerInvoiceIds = new Set(pr.map(r => String(r.id)));
    } catch (err) {
      logger.debug(`[health] payer-invoice lookup error for ${customerId}: ${err.message}`);
    }
  }
  const isPayerRow = (tbl, r) => {
    if (tbl === 'invoices') return r.payer_id != null;
    if (!payerInvoiceIds.size) return false; // payments link to a payer invoice via metadata.invoice_id
    let m = r.metadata;
    if (typeof m === 'string') { try { m = JSON.parse(m); } catch { m = null; } }
    const invId = m && m.invoice_id != null ? String(m.invoice_id) : null;
    return !!(invId && payerInvoiceIds.has(invId));
  };

  let hadQueryError = false;
  // Try invoices table first, then payments table
  for (const tbl of ['invoices', 'payments']) {
    if (!(await tableExists(tbl))) continue;
    try {
      // Over-fetch then drop payer-billed rows so a customer with payer history
      // still gets a representative self-pay sample.
      // A never-attempted dispute-hold deferral (a payments row Stripe never
      // saw) is not payment history at all: it is left out of the fetch itself
      // (so it cannot displace a real payment from the 24-row sample) and, as
      // a belt for any row the SQL twin could not see, out of the sample
      // before total / recent / failed are derived from it.
      let q = db(tbl).where('customer_id', customerId);
      if (tbl === 'payments') q = excludeNeverAttemptedHoldDeferrals(q, 'payments');
      const fetched = await q.orderBy('created_at', 'desc').limit(payerInvoiceIds.size ? 48 : 24);
      const rows = fetched.filter(r => !isPayerRow(tbl, r) && !(tbl === 'payments' && isNeverAttemptedHoldDeferral(r))).slice(0, 24);
      if (rows.length === 0) continue;

      details.source = tbl;
      details.verified = true;
      const total = rows.length;
      const paid = rows.filter(r => ['paid', 'completed', 'succeeded'].includes(r.status));
      const late = rows.filter(r => ['late', 'overdue', 'past_due'].includes(r.status));
      const failed = rows.filter(r => ['failed', 'declined', 'void'].includes(r.status) && !r.superseded_by_payment_id && !isNeverAttemptedHoldDeferral(r));

      details.onTimeRate = total > 0 ? paid.length / total : 0;
      details.lateCount = late.length;
      details.failedCount = failed.length;

      let score = 60; // base
      score += Math.round(details.onTimeRate * 30); // up to 30 for on-time
      score -= late.length * 5;
      score -= failed.length * 10;

      // Bonus for consistent recent payments
      const recent = rows.slice(0, 6);
      const recentPaid = recent.filter(r => ['paid', 'completed', 'succeeded'].includes(r.status));
      if (recent.length >= 3 && recentPaid.length === recent.length) score += 10;

      return { score: clamp(score), details };
    } catch (err) {
      hadQueryError = true;
      logger.debug(`[health] ${tbl} query error for ${customerId}: ${err.message}`);
    }
  }

  details.verified = !hadQueryError;
  // No payment data → default
  return { score: 60, details };
}

// ---------------------------------------------------------------------------
// 2. Service Score (0-100)
// ---------------------------------------------------------------------------
async function computeServiceScore(customerId) {
  const details = { completedCount: 0, cancelledCount: 0, skippedCount: 0, daysSinceLastService: null, adherenceRate: null, verified: false };
  let score = 50;

  try {
    // Service records
    if (await tableExists('service_records')) {
      const records = await db('service_records').where('customer_id', customerId).orderBy('service_date', 'desc').limit(50);
      const completed = records.filter(r => r.status === 'completed');
      const cancelled = records.filter(r => r.status === 'cancelled');
      details.completedCount = completed.length;
      details.cancelledCount = cancelled.length;

      if (completed.length > 0) {
        const lastDate = new Date(completed[0].service_date);
        details.daysSinceLastService = Math.floor((Date.now() - lastDate.getTime()) / 86400000);
      }

      if (records.length > 0) {
        details.adherenceRate = completed.length / records.length;
      }
    }

    // Scheduled services
    if (await tableExists('scheduled_services')) {
      const scheduled = await db('scheduled_services').where('customer_id', customerId)
        .where('scheduled_date', '<', new Date().toISOString())
        .limit(50);
      const skipped = scheduled.filter(s => s.status === 'skipped' || s.status === 'cancelled');
      details.skippedCount = skipped.length;
      details.cadenceGapDays = await loadActiveCadenceGapDays(customerId);
    }

    // Callback ratio tracking
    details.callbackCount = 0;
    details.callbackRatio = 0;
    try {
      if (await tableExists('service_records')) {
        const sixMonthsAgo = new Date(Date.now() - 180 * 86400000);
        const cbResult = await db('service_records')
          .where('customer_id', customerId)
          .where('service_date', '>', sixMonthsAgo)
          .where(function() {
            this.where('is_callback', true)
              .orWhere('service_type', 'ilike', '%callback%')
              .orWhere('service_type', 'ilike', '%re-service%');
          })
          .count('* as count').first();
        details.callbackCount = parseInt(cbResult?.count || 0, 10) || 0;

        const totalRecent = await db('service_records')
          .where('customer_id', customerId)
          .where('service_date', '>', sixMonthsAgo)
          .count('* as count').first();
        const totalCount = parseInt(totalRecent?.count || 0, 10) || 0;
        details.callbackRatio = totalCount ? details.callbackCount / totalCount : 0;
      }
    } catch { /* is_callback column may not exist */ }

    // Calculate score
    if (details.completedCount > 0) {
      score = 50 + serviceRecencyAdjustment(details.daysSinceLastService, details.cadenceGapDays);
      if (details.adherenceRate !== null) score += Math.round(details.adherenceRate * 20);
      score += details.completedCount >= 12 ? 10 : details.completedCount >= 6 ? 5 : 0;
      score -= details.cancelledCount * 3 + details.skippedCount * 2 + details.callbackCount * 5;
      if (details.callbackRatio > 0.2) score -= 10;
    }
    details.verified = true;
  } catch (err) {
    logger.debug(`[health] service score error for ${customerId}: ${err.message}`);
  }

  return { score: clamp(score), details };
}

// ---------------------------------------------------------------------------
// 3. Engagement Score (0-100)
// ---------------------------------------------------------------------------
async function computeEngagementScore(customerId) {
  const details = { smsInbound: 0, smsOutbound: 0, interactions: 0, daysSinceLastContact: null, verified: false };
  let score = 50;

  try {
    // SMS engagement
    if (await tableExists('sms_log')) {
      // Unresolved review-ask reservations excluded (Codex #4331 P2): an
      // in-flight, unconfirmed placeholder must not count as an outbound
      // touch or set daysSinceLastContact — a resolved row still counts.
      const smsRows = await excludeUnresolvedSendReservations(db('sms_log').where('customer_id', customerId))
        .orderBy('created_at', 'desc').limit(100);
      details.smsInbound = smsRows.filter(s => s.direction === 'inbound').length;
      details.smsOutbound = smsRows.filter(s => s.direction === 'outbound').length;

      if (smsRows.length > 0) {
        const lastSms = new Date(smsRows[0].created_at);
        details.daysSinceLastContact = Math.floor((Date.now() - lastSms.getTime()) / 86400000);
      }
    }

    // Customer interactions
    if (await tableExists('customer_interactions')) {
      const interactions = await db('customer_interactions').where('customer_id', customerId).count('* as cnt').first();
      details.interactions = parseInt(interactions?.cnt || 0);
    }

    // Scoring
    const totalEngagement = details.smsInbound + details.interactions;
    if (totalEngagement >= 10) score += 25;
    else if (totalEngagement >= 5) score += 15;
    else if (totalEngagement >= 2) score += 5;
    else if (totalEngagement === 0) score -= 15;

    // Response ratio (inbound vs outbound)
    if (details.smsOutbound > 0 && details.smsInbound > 0) {
      const ratio = details.smsInbound / details.smsOutbound;
      if (ratio >= 0.5) score += 10;
      else if (ratio >= 0.2) score += 5;
    }

    // Recency
    if (details.daysSinceLastContact !== null) {
      if (details.daysSinceLastContact <= 14) score += 10;
      else if (details.daysSinceLastContact <= 30) score += 5;
      else if (details.daysSinceLastContact > 90) score -= 10;
    }
    details.verified = true;
  } catch (err) {
    logger.debug(`[health] engagement score error for ${customerId}: ${err.message}`);
  }

  return { score: clamp(score), details };
}

// ---------------------------------------------------------------------------
// 4. Satisfaction Score (0-100)
// ---------------------------------------------------------------------------
async function computeSatisfactionScore(customerId) {
  const details = { avgRating: null, reviewCount: 0, complaintCount: 0, complimentCount: 0, verified: false };
  let score = 50;
  let hadError = false;

  try {
    // Check for ratings in service_records
    if (await tableExists('service_records') && await db.schema.hasColumn('service_records', 'rating')) {
      try {
        const ratings = await db('service_records')
          .where('customer_id', customerId)
          .whereNotNull('rating')
          .select('rating');
        if (ratings.length > 0) {
          const avg = ratings.reduce((sum, r) => sum + parseFloat(r.rating), 0) / ratings.length;
          details.avgRating = Math.round(avg * 10) / 10;
          details.reviewCount = ratings.length;
          score = Math.round((avg / 5) * 100);
        }
      } catch { hadError = true; /* rating query failed */ }
    }

    // Check for interactions tagged as complaint/compliment
    if (await tableExists('customer_interactions')) {
      try {
        const complaints = await db('customer_interactions')
          .where('customer_id', customerId)
          .where('interaction_type', 'complaint')
          .count('* as cnt').first();
        details.complaintCount = parseInt(complaints?.cnt || 0);

        const compliments = await db('customer_interactions')
          .where('customer_id', customerId)
          .where('interaction_type', 'compliment')
          .count('* as cnt').first();
        details.complimentCount = parseInt(compliments?.cnt || 0);

        score -= details.complaintCount * 10;
        score += details.complimentCount * 5;
        if (!hadError) details.verified = true;
      } catch { hadError = true; /* interaction_type query failed */ }
    } else if (!hadError) {
      details.verified = true;
    }
  } catch (err) {
    logger.debug(`[health] satisfaction score error for ${customerId}: ${err.message}`);
  }

  return { score: clamp(score), details };
}

// ---------------------------------------------------------------------------
// 5. Loyalty Score (0-100)
// ---------------------------------------------------------------------------
async function computeLoyaltyScore(customerId) {
  const details = { tenureMonths: 0, tier: null, referralCount: 0, verified: false };
  let score = 50;

  try {
    const customer = await db('customers').where('id', customerId).first();
    if (!customer) return { score, details };

    // Tenure
    const memberSince = customer.member_since || customer.created_at;
    if (memberSince) {
      const months = Math.floor((Date.now() - new Date(memberSince).getTime()) / (30.44 * 86400000));
      details.tenureMonths = months;
      details.verified = true;
      if (months >= 24) score += 25;
      else if (months >= 12) score += 15;
      else if (months >= 6) score += 8;
      else if (months >= 3) score += 3;
    }

    // Tier
    details.tier = customer.waveguard_tier || null;
    if (details.tier) {
      const tierBonus = { platinum: 15, gold: 10, silver: 5, bronze: 2 };
      score += tierBonus[details.tier.toLowerCase()] || 0;
    }

    // Referrals
    if (customer.referral_count) {
      details.referralCount = parseInt(customer.referral_count) || 0;
    } else if (await tableExists('customer_tags')) {
      try {
        const refTags = await db('customer_tags')
          .where('customer_id', customerId)
          .where('tag', 'like', '%referral%')
          .count('* as cnt').first();
        details.referralCount = parseInt(refTags?.cnt || 0);
      } catch { /* ok */ }
    }
    if (details.referralCount > 0) {
      score += Math.min(details.referralCount * 5, 15);
    }
  } catch (err) {
    logger.debug(`[health] loyalty score error for ${customerId}: ${err.message}`);
  }

  return { score: clamp(score), details };
}

// ---------------------------------------------------------------------------
// 6. Growth Score (0-100)
// ---------------------------------------------------------------------------
async function computeGrowthScore(customerId) {
  const details = { distinctServices: 0, monthlyRate: null, rateChange: null, verified: false };
  let score = 50;
  let hadError = false;

  try {
    // Distinct service types
    if (await tableExists('service_records')) {
      try {
        const types = await db('service_records')
          .where('customer_id', customerId)
          .distinct('service_type')
          .whereNotNull('service_type');
        details.distinctServices = types.length;
        if (types.length >= 4) score += 20;
        else if (types.length >= 3) score += 15;
        else if (types.length >= 2) score += 10;
        else if (types.length === 1) score += 3;
      } catch { hadError = true; /* service_records query failed */ }
    }

    // Monthly rate
    const customer = await db('customers').where('id', customerId).first();
    if (customer && customer.monthly_rate) {
      details.monthlyRate = parseFloat(customer.monthly_rate);
      if (details.monthlyRate >= 200) score += 15;
      else if (details.monthlyRate >= 100) score += 10;
      else if (details.monthlyRate >= 50) score += 5;
    }

    // Rate trend (check previous_monthly_rate if available)
    if (customer && customer.previous_monthly_rate && customer.monthly_rate) {
      const prev = parseFloat(customer.previous_monthly_rate);
      const curr = parseFloat(customer.monthly_rate);
      if (prev > 0) {
        details.rateChange = ((curr - prev) / prev * 100).toFixed(1);
        if (curr > prev) score += 10;
        else if (curr < prev) score -= 10;
      }
    }
    details.verified = Boolean(customer) && !hadError;
  } catch (err) {
    logger.debug(`[health] growth score error for ${customerId}: ${err.message}`);
  }

  return { score: clamp(score), details };
}

// ---------------------------------------------------------------------------
// Cadence-aware gap thresholds (active recurring series only)
// ---------------------------------------------------------------------------
function resolveActiveCadenceGapDays(activeParents, now = new Date()) {
  const gaps = [];
  const etMonth = parseInt(etDateString(now).slice(5, 7), 10);
  const inWinterGap = etMonth >= 11 || etMonth <= 2;

  for (const r of activeParents || []) {
    if (!r || r.status === 'cancelled') continue;
    const pat = normalizeRecurringPattern(r.recurring_pattern) || r.recurring_pattern;
    if (!pat || pat === 'one_time') continue;
    if (pat === SEASONAL_FEB_OCT) {
      gaps.push(inWinterGap ? 120 : 30);
      continue;
    }
    if (pat === 'lawn_rounds_9') {
      gaps.push(45);
      continue;
    }
    const days = intervalDaysForPattern(pat, r.recurring_interval_days);
    if (Number.isFinite(days) && days > 0) gaps.push(days);
  }
  return gaps.length > 0 ? Math.min(...gaps) : null;
}

async function loadActiveCadenceGapDays(customerId) {
  if (!(await tableExists('scheduled_services'))) return null;
  try {
    const { whereVisitRowLive } = require('./customer-lifecycle-guard');
    const { overlayRecurringTemplateOverrides } = require('./recurring-template-overrides');
    const hasTrackState = await columnExists('scheduled_services', 'track_state');
    const parents = await db('scheduled_services')
      .where({ customer_id: customerId, is_recurring: true })
      .whereNull('recurring_parent_id')
      .whereNotIn('status', ['cancelled']);
    if (!Array.isArray(parents) || parents.length === 0) return null;

    const today = etDateString();
    const activeParents = [];
    for (const rawParent of parents) {
      const parent = overlayRecurringTemplateOverrides(rawParent, {
        recurring_template_overrides: Object.prototype.hasOwnProperty.call(rawParent, 'recurring_template_overrides'),
      });
      if (rawParent.recurring_ongoing === true) {
        activeParents.push(parent);
        continue;
      }
      const upcoming = await db('scheduled_services')
        .where(function () {
          this.where({ recurring_parent_id: rawParent.id }).orWhere({ id: rawParent.id });
        })
        .where('is_recurring', true)
        .where(function () {
          whereVisitRowLive(this, today, { trackState: hasTrackState });
        })
        .first('id');
      if (upcoming) activeParents.push(parent);
    }
    return resolveActiveCadenceGapDays(activeParents);
  } catch {
    return null;
  }
}

function cadenceThresholdsForGapDays(cadenceGapDays) {
  const gap = Number.isFinite(cadenceGapDays) && cadenceGapDays > 0 ? cadenceGapDays : 30;
  const grace = Math.max(30, Math.min(45, Math.round(gap * 0.25)));
  return {
    serviceGapDays: Math.max(90, gap + grace),
    engagementGapDays: Math.max(60, gap + grace),
  };
}

function serviceRecencyAdjustment(daysSinceLastService, cadenceGapDays) {
  if (daysSinceLastService === null) return 0;
  const targetGap = cadenceGapDays || 30;
  const { serviceGapDays } = cadenceThresholdsForGapDays(cadenceGapDays);
  if (daysSinceLastService <= Math.max(30, Math.round(targetGap * 0.5))) return 20;
  if (daysSinceLastService <= Math.max(60, Math.round(targetGap * 0.85))) return 10;
  if (daysSinceLastService <= serviceGapDays) return 5;
  return -10;
}

// ---------------------------------------------------------------------------
// Churn signal detection
// ---------------------------------------------------------------------------
// The plan level before the newest automatic plan lowering of the last 90
// days, or null. self-booking-plan-sync writes that history row
// (waveguard_tier_auto_lapsed, metadata.previous_tier) when upcoming coverage
// shrinks; no other writer keeps an older level that the score can read.
async function loadTierBeforeRecentLowering(customerId) {
  const row = await db('activity_log')
    .where({ customer_id: customerId, action: 'waveguard_tier_auto_lapsed' })
    .where('created_at', '>', db.raw("now() - interval '90 days'"))
    .orderBy('created_at', 'desc')
    .first('metadata');
  return row?.metadata?.previous_tier || null;
}

async function detectChurnSignals(customerId, scores) {
  const signals = [];

  try {
    const customer = await db('customers').where('id', customerId).first();
    if (!customer) return signals;

    if (scores.overall <= 35) {
      signals.push({ signal: 'critical_score', severity: 'critical', message: `Overall health score is critically low (${scores.overall})` });
    }
    if (scores.scoreChange30d !== null && scores.scoreChange30d < -15) {
      signals.push({ signal: 'rapid_decline', severity: 'high', message: `Score dropped ${Math.abs(scores.scoreChange30d)} points in 30 days` });
    }

    const serviceDetails = scores.serviceDetails || {};
    const cadenceGapDays = serviceDetails.cadenceGapDays !== undefined
      ? serviceDetails.cadenceGapDays
      : await loadActiveCadenceGapDays(customerId);
    const { serviceGapDays, engagementGapDays } = cadenceThresholdsForGapDays(cadenceGapDays);

    if (Number(serviceDetails.daysSinceLastService) > serviceGapDays) {
      signals.push({ signal: 'service_gap', severity: 'high', message: `No service in ${serviceDetails.daysSinceLastService} days` });
    }

    const failedCount = Number(scores.paymentDetails?.failedCount || 0);
    if (failedCount >= 2) {
      signals.push({ signal: 'payment_failures', severity: 'high', message: `${failedCount} failed payments` });
    }

    const lastContactDays = Number(scores.engagementDetails?.daysSinceLastContact || 0);
    if (lastContactDays > engagementGapDays) {
      signals.push({ signal: 'no_engagement', severity: 'moderate', message: `No contact in ${lastContactDays} days` });
    }

    // 6. Multiple cancelled/skipped services
    if (serviceDetails.cancelledCount >= 3 || serviceDetails.skippedCount >= 3) {
      const cnt = (serviceDetails.cancelledCount || 0) + (serviceDetails.skippedCount || 0);
      signals.push({ signal: 'service_avoidance', severity: 'moderate', message: `${cnt} cancelled/skipped services` });
    }

    // 7. Low satisfaction + complaints
    const satDetails = scores.satisfactionDetails || {};
    if (satDetails.avgRating && satDetails.avgRating < 3) {
      signals.push({ signal: 'low_satisfaction', severity: 'high', message: `Average rating ${satDetails.avgRating}/5` });
    }
    if (satDetails.complaintCount && satDetails.complaintCount >= 2) {
      signals.push({ signal: 'complaints', severity: 'moderate', message: `${satDetails.complaintCount} complaints on record` });
    }

    // 8. Downgraded tier: an automatic lowering in the last 90 days, and the
    // plan is still below the level it had before that lowering.
    const previousTier = customer.waveguard_tier ? await loadTierBeforeRecentLowering(customerId) : null;
    if (previousTier) {
      const tierRank = { platinum: 4, gold: 3, silver: 2, bronze: 1 };
      const prev = tierRank[String(previousTier).toLowerCase()] || 0;
      const curr = tierRank[String(customer.waveguard_tier).toLowerCase()] || 0;
      if (prev > curr) {
        signals.push({ signal: 'tier_downgrade', severity: 'moderate', message: `Downgraded from ${previousTier} to ${customer.waveguard_tier}` });
      }
    }

    // 9. Low payment score
    if (scores.payment < 30) {
      signals.push({ signal: 'payment_risk', severity: 'high', message: `Payment score critically low (${scores.payment})` });
    }

    // 10. Short tenure + low engagement
    const loyaltyDetails = scores.loyaltyDetails || {};
    if (loyaltyDetails.tenureMonths < 6 && scores.engagement < 40) {
      signals.push({ signal: 'new_disengaged', severity: 'moderate', message: 'New customer with low engagement' });
    }

    // 11. Multiple sub-scores below 30
    const subScores = [scores.payment, scores.service, scores.engagement, scores.satisfaction, scores.loyalty, scores.growth];
    const belowThreshold = subScores.filter(s => s < 30).length;
    if (belowThreshold >= 3) {
      signals.push({ signal: 'multi_factor_risk', severity: 'critical', message: `${belowThreshold} sub-scores below 30` });
    }

    // 12. 2+ consecutive visits placed on hold (owner 2026-11-27: likely-to-cancel mark)
    try {
      const { visitHoldLive, hasConsecutiveHoldCancelRisk } = require('./visit-hold');
      if (visitHoldLive()) {
        const holdRisk = await hasConsecutiveHoldCancelRisk(customerId);
        if (holdRisk?.likelyToCancel) {
          signals.push({
            signal: 'consecutive_visit_holds',
            severity: 'high',
            message: `${holdRisk.consecutiveHolds} consecutive visits placed on hold (likely to cancel)`,
          });
        }
      }
    } catch { /* ignore */ }
  } catch (err) {
    logger.debug(`[health] churn signal error for ${customerId}: ${err.message}`);
  }

  return signals;
}

// ---------------------------------------------------------------------------
// Determine churn risk level
// ---------------------------------------------------------------------------
function determineChurnRisk(signals, overallScore) {
  const hasCritical = signals.some(s => s.severity === 'critical');
  const hasConsecutiveHoldRisk = signals.some(s => s.signal === 'consecutive_visit_holds');
  const highCount = signals.filter(s => s.severity === 'high').length;

  if (hasCritical || overallScore < 25) return 'critical';
  if (hasConsecutiveHoldRisk || highCount >= 2 || overallScore < 40) return 'high';
  if (signals.length >= 2 || overallScore < 55) return 'moderate';
  return 'low';
}

function estimateChurnProbability(risk, overallScore) {
  const base = { critical: 0.80, high: 0.55, moderate: 0.30, low: 0.10 };
  const b = base[risk] || 0.10;
  // Adjust based on score distance from 50
  const adj = (50 - overallScore) * 0.003;
  return Math.max(0, Math.min(1, Math.round((b + adj) * 10000) / 10000));
}

function estimateDaysUntilChurn(risk) {
  const days = { critical: 30, high: 60, moderate: 120, low: null };
  return days[risk] || null;
}

// ---------------------------------------------------------------------------
// Score trend from history
// ---------------------------------------------------------------------------
async function computeTrend(customerId) {
  try {
    const thirtyDaysAgo = etDateString(addETDays(new Date(), -30));
    const history = await db('customer_health_history')
      .where('customer_id', customerId)
      .where('scored_at', '>=', thirtyDaysAgo)
      .orderBy('scored_at', 'asc');

    if (history.length < 2) return { trend: 'stable', previousScore: null, change30d: null };

    const oldest = history[0].overall_score;
    const newest = history[history.length - 1].overall_score;
    const change = newest - oldest;

    let trend = 'stable';
    if (change >= 5) trend = 'improving';
    else if (change <= -5) trend = 'declining';

    return { trend, previousScore: oldest, change30d: change };
  } catch {
    return { trend: 'stable', previousScore: null, change30d: null };
  }
}

// ---------------------------------------------------------------------------
// Behavioral signals (from signal-detector) — folded into the score so the
// canonical engine reflects ALL inputs, not just the 6 diagnostic factors.
// ---------------------------------------------------------------------------
async function loadBehavioralSignals(customerId) {
  try {
    if (!(await tableExists('customer_signals'))) return { rows: [], verified: false };
    const rows = await db('customer_signals')
      .where('customer_id', customerId)
      .where('resolved', false);
    return { rows, verified: true };
  } catch (err) {
    logger.debug(`[health] signal load error for ${customerId}: ${err.message}`);
    return { rows: [], verified: false };
  }
}

// Pure: given raw customer_signals rows, return the bounded score adjustment
// and the negative drivers normalized for the churn-signal list. Exported for
// tests. 'info'-severity signals don't surface as churn drivers; 'warning'
// maps to 'moderate', 'critical' stays 'critical' (so determineChurnRisk
// escalates on any critical behavioral signal).
function summarizeBehavioralSignals(rows) {
  let net = 0;
  const churnSignals = [];
  for (const r of rows || []) {
    const cfg = SIGNAL_TYPES[r.signal_type];
    if (!cfg) continue;
    net += cfg.weight;
    if (cfg.weight < 0 && cfg.severity !== 'info') {
      churnSignals.push({
        signal: r.signal_type,
        severity: cfg.severity === 'critical' ? 'critical' : 'moderate',
        message: r.signal_value || r.signal_type,
      });
    }
  }
  const adjustment = Math.max(SIGNAL_SCORE_FLOOR, Math.min(SIGNAL_SCORE_CEIL, net));
  return { adjustment, churnSignals };
}

// ---------------------------------------------------------------------------
// Main scoring function
// ---------------------------------------------------------------------------
async function scoreCustomer(customerId) {
  try {
    const customer = await db('customers').where('id', customerId).first();
    if (!customer) {
      logger.warn(`[health] Customer ${customerId} not found`);
      return null;
    }

    // Compute all sub-scores in parallel
    const [payment, service, engagement, satisfaction, loyalty, growth] = await Promise.all([
      computePaymentScore(customerId),
      computeServiceScore(customerId),
      computeEngagementScore(customerId),
      computeSatisfactionScore(customerId),
      computeLoyaltyScore(customerId),
      computeGrowthScore(customerId),
    ]);

    // Diagnostic composite from the 6 sub-scores
    const baseOverall = clamp(Math.round(
      payment.score * WEIGHTS.payment +
      service.score * WEIGHTS.service +
      satisfaction.score * WEIGHTS.satisfaction +
      engagement.score * WEIGHTS.engagement +
      loyalty.score * WEIGHTS.loyalty +
      growth.score * WEIGHTS.growth
    ));

    // Fold behavioral signals (signal-detector) into the canonical score so a
    // signal-only churner — e.g. clean billing but "switching to Orkin" — is
    // caught, and so the drivers surface in the churn-signal list. Bounded so
    // the 6-factor diagnostic stays dominant and the radar never diverges from
    // the headline by more than the cap.
    const { rows: behavioralRows, verified: signalsVerified } = await loadBehavioralSignals(customerId);
    const behavioral = summarizeBehavioralSignals(behavioralRows);
    const overall = clamp(baseOverall + behavioral.adjustment);

    const grade = getGrade(overall);

    // Trend
    const { trend, previousScore, change30d } = await computeTrend(customerId);

    // Build score data for signal detection
    const scoreData = {
      overall,
      payment: payment.score,
      service: service.score,
      engagement: engagement.score,
      satisfaction: satisfaction.score,
      loyalty: loyalty.score,
      growth: growth.score,
      paymentDetails: payment.details,
      serviceDetails: service.details,
      engagementDetails: engagement.details,
      satisfactionDetails: satisfaction.details,
      loyaltyDetails: loyalty.details,
      growthDetails: growth.details,
      scoreChange30d: change30d,
      signalsVerified,
    };

    // Churn signals — diagnostic (sub-score derived) + behavioral (signal-detector).
    // Merging the behavioral drivers makes them visible in the UI and lets a
    // critical behavioral signal escalate churn risk (determineChurnRisk treats
    // any 'critical'-severity signal as critical).
    const churnSignals = await detectChurnSignals(customerId, scoreData);
    for (const bs of behavioral.churnSignals) churnSignals.push(bs);
    // Consumers read different fields off each driver: the /admin/health UI
    // reads `message`, the retention engine + Adam churn-alert read `value`.
    // Keep both populated so neither surfaces `undefined`.
    for (const s of churnSignals) {
      if (s.value === undefined) s.value = s.message;
      if (s.message === undefined) s.message = s.value;
    }
    const churnRisk = determineChurnRisk(churnSignals, overall);
    const churnProbability = estimateChurnProbability(churnRisk, overall);
    const daysUntilChurn = estimateDaysUntilChurn(churnRisk);

    const now = new Date();
    const today = etDateString(now);

    // Upsert into customer_health_scores
    const record = {
      customer_id: customerId,
      overall_score: overall,
      score_grade: grade,
      payment_score: payment.score,
      service_score: service.score,
      engagement_score: engagement.score,
      satisfaction_score: satisfaction.score,
      loyalty_score: loyalty.score,
      growth_score: growth.score,
      payment_details: JSON.stringify(payment.details),
      service_details: JSON.stringify(service.details),
      engagement_details: JSON.stringify(engagement.details),
      satisfaction_details: JSON.stringify(satisfaction.details),
      loyalty_details: JSON.stringify(loyalty.details),
      growth_details: JSON.stringify(growth.details),
      churn_risk: churnRisk,
      churn_probability: churnProbability,
      churn_signals: JSON.stringify(churnSignals),
      days_until_predicted_churn: daysUntilChurn,
      score_trend: trend,
      previous_score: previousScore,
      score_change_30d: change30d,
      scored_at: now,
      updated_at: now,
    };

    // Live-alert claim for the event-driven critical alert (event-rescore.js):
    // clear it whenever the customer is NOT critical so a future re-entry into
    // critical can atomically re-claim and re-alert. While critical, leave the
    // column untouched so the claim persists across nightly rescores — exactly
    // one live alert per critical episode.
    if (churnRisk !== 'critical') record.critical_alert_sent_at = null;

    // Ensure sub-score columns exist before writing (Railway auto-heal may have created table without them)
    try {
      const hasPmtScore = await db.schema.hasColumn('customer_health_scores', 'payment_score');
      if (!hasPmtScore) {
        for (const col of ['payment_score', 'service_score', 'engagement_score', 'satisfaction_score', 'loyalty_score', 'growth_score']) {
          if (!(await db.schema.hasColumn('customer_health_scores', col))) {
            await db.schema.alterTable('customer_health_scores', t => { t.integer(col).defaultTo(50); });
          }
        }
        for (const col of ['payment_details', 'service_details', 'engagement_details', 'satisfaction_details', 'loyalty_details', 'growth_details', 'churn_signals']) {
          if (!(await db.schema.hasColumn('customer_health_scores', col))) {
            await db.schema.alterTable('customer_health_scores', t => { t.jsonb(col); });
          }
        }
        for (const col of ['score_grade', 'churn_risk', 'score_trend']) {
          if (!(await db.schema.hasColumn('customer_health_scores', col))) {
            await db.schema.alterTable('customer_health_scores', t => { t.string(col, col === 'score_grade' ? 1 : 10); });
          }
        }
        for (const col of ['churn_probability']) {
          if (!(await db.schema.hasColumn('customer_health_scores', col))) {
            await db.schema.alterTable('customer_health_scores', t => { t.decimal(col, 5, 4); });
          }
        }
        for (const col of ['days_until_predicted_churn', 'previous_score', 'score_change_30d']) {
          if (!(await db.schema.hasColumn('customer_health_scores', col))) {
            await db.schema.alterTable('customer_health_scores', t => { t.integer(col); });
          }
        }
        if (!(await db.schema.hasColumn('customer_health_scores', 'scored_at'))) {
          await db.schema.alterTable('customer_health_scores', t => { t.timestamp('scored_at').defaultTo(db.fn.now()); });
        }
        if (!(await db.schema.hasColumn('customer_health_scores', 'overall_score'))) {
          await db.schema.alterTable('customer_health_scores', t => { t.integer('overall_score').defaultTo(50); });
        }
        logger.info('[health] Auto-added missing sub-score columns');
      }
      // Independent of the sub-score auto-heal above: the table can be
      // auto-created WITH payment_score but WITHOUT critical_alert_sent_at, and
      // the event-driven live-alert claim (event-rescore.js) needs it. Ensure
      // it regardless so claimCriticalAlert never hits an undefined column.
      if (!(await db.schema.hasColumn('customer_health_scores', 'critical_alert_sent_at'))) {
        await db.schema.alterTable('customer_health_scores', t => { t.timestamp('critical_alert_sent_at'); });
      }
    } catch (e) { logger.error('[health] Column check error:', e.message); }

    const existing = await db('customer_health_scores').where('customer_id', customerId).first();
    try {
      if (existing) {
        await db('customer_health_scores').where('customer_id', customerId).update(record);
      } else {
        await db('customer_health_scores').insert({ ...record, created_at: now });
      }
    } catch (e) {
      // Fallback: write only columns that exist
      logger.error('[health] Score write error, trying minimal:', e.message);
      const minimal = { customer_id: customerId, overall_score: overall, updated_at: now };
      if (existing) await db('customer_health_scores').where('customer_id', customerId).update(minimal).catch(err => logger.error(`[health] Minimal score write failed: ${err.message}`));
      else await db('customer_health_scores').insert({ ...minimal, created_at: now }).catch(err => logger.error(`[health] Minimal score insert failed: ${err.message}`));
    }

    // Insert/refresh today's history snapshot. Idempotent per (customer, day)
    // so a manual re-scan on the same day refreshes the point instead of
    // appending a duplicate (which would skew the trend chart).
    const snapshot = {
      customer_id: customerId,
      overall_score: overall,
      payment_score: payment.score,
      service_score: service.score,
      engagement_score: engagement.score,
      satisfaction_score: satisfaction.score,
      loyalty_score: loyalty.score,
      growth_score: growth.score,
      churn_risk: churnRisk,
      scored_at: today,
    };
    try {
      const existingSnapshot = await db('customer_health_history')
        .where('customer_id', customerId)
        .where('scored_at', today)
        .first();
      if (existingSnapshot) {
        await db('customer_health_history').where('id', existingSnapshot.id).update(snapshot);
      } else {
        await db('customer_health_history').insert(snapshot);
      }
    } catch (e) {
      // Fallback: minimal, still idempotent per (customer, day)
      try {
        const existingSnapshot = await db('customer_health_history')
          .where('customer_id', customerId).where('scored_at', today).first();
        if (!existingSnapshot) {
          await db('customer_health_history').insert({ customer_id: customerId, overall_score: overall, scored_at: today });
        }
      } catch { /* ignore */ }
    }

    // Auto-resolve recovered alerts without creating new unread background alert piles (owner 2026-12-19)
    try {
      const alertService = require('./health-alerts');
      await alertService.autoResolveRecoveredAlerts(customerId, {
        ...scoreData,
        grade,
        churnRisk,
        churnSignals,
        churnProbability,
        daysUntilChurn,
        customer,
      });
    } catch (err) {
      logger.error(`[health] Alert recovery check failed for ${customerId}: ${err.message}`);
    }

    return {
      customerId,
      overall,
      grade,
      payment: payment.score,
      service: service.score,
      engagement: engagement.score,
      satisfaction: satisfaction.score,
      loyalty: loyalty.score,
      growth: growth.score,
      churnRisk,
      churnProbability,
      churnSignals,
      trend,
    };
  } catch (err) {
    logger.error(`[health] Score computation failed for ${customerId}: ${err.message}`);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Batch scoring
// ---------------------------------------------------------------------------
async function scoreAllCustomers() {
  _tableCache = {}; // reset cache per batch
  let scored = 0;
  let failed = 0;

  try {
    // Score live paying customers only (active, non-deleted, and in CUSTOMER_STAGES — excludes leads/lost/churned).
    const customers = await whereLiveCustomer(db('customers')).select('id');
    logger.info(`[health] Scoring ${customers.length} active customers`);

    for (const cust of customers) {
      try {
        await scoreCustomer(cust.id);
        scored++;
      } catch (err) {
        failed++;
        logger.error(`[health] Failed to score ${cust.id}: ${err.message}`);
      }
    }

    logger.info(`[health] Batch scoring complete: ${scored} scored, ${failed} failed`);
  } catch (err) {
    logger.error(`[health] Batch scoring error: ${err.message}`);
  }

  return { scored, failed };
}

module.exports = {
  scoreCustomer,
  scoreAllCustomers,
  getGrade,
  summarizeBehavioralSignals,
  WEIGHTS,
  // Exported for focused unit coverage of the outbound-count signal (Codex
  // #4331 P2) — not part of the scoreCustomer public surface otherwise.
  computeEngagementScore,
  // Exported for the never-attempted hold-deferral sample coverage (codex #5394).
  computePaymentScore,
  detectChurnSignals,
  loadActiveCadenceGapDays,
  resolveActiveCadenceGapDays,
  cadenceThresholdsForGapDays,
};
