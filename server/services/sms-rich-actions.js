'use strict';

// Deterministic operator-approved action chips for rich SMS drafting.
// NEVER LLM-generated: computed strictly from verified context + hold/mismatch state.
// Every returned action is human-clicked (zero auto-send).

const featureGates = require('../config/feature-gates');
const reserviceScheduler = require('./reservice-scheduler');

const QUOTE_REQUEST_RE = /\b(?:quotes?|estimates?|pricing|prices?|how\s+much|costs?|rates?|ballpark)\b/i;
const BILLING_DISPUTE_SIGNAL_RE = /\b(?:chargeback|dispute\s+(?:the\s+)?charge|overcharg\w*|unauthorized\s+charge|charged\s+me\s+twice|double\s+charged|fraud\w*|scam\w*|demand\s+a\s+refund|refuse\s+to\s+pay|disputing\s+this\s+bill)\b/i;

function resolveAllInboundTexts(ctx) {
  const inbound = Array.isArray(ctx?.fullInboundTexts) && ctx.fullInboundTexts.length
    ? ctx.fullInboundTexts
    : [ctx?.inboundText].filter(Boolean);
  return [...inbound, ...(Array.isArray(ctx?.crossChannelHoldTexts) ? ctx.crossChannelHoldTexts : [])].filter(Boolean);
}

function isQuoteRequest(ctx) {
  const texts = Array.isArray(ctx?.fullInboundTexts) && ctx.fullInboundTexts.length
    ? ctx.fullInboundTexts
    : [ctx?.inboundText].filter(Boolean);
  return texts.some((t) => QUOTE_REQUEST_RE.test(String(t || '')));
}

function hasBillingDisputeEvidence(ctx) {
  return resolveAllInboundTexts(ctx).some((t) => BILLING_DISPUTE_SIGNAL_RE.test(String(t || '')));
}

// Single target estimate resolver shared by service-mismatch detection and
// action-chip selection so both always inspect and link the exact same quote.
// If the message explicitly names one or more EST-YYYY-NNNN slugs, require one
// unambiguous active match — never fall back to a different quote.
function resolveTargetEstimate(estimates, inboundText = '') {
  const active = (estimates || []).filter((e) => e && (e.status === 'draft' || e.priceAllowed === true || e.status === 'sent' || e.status === 'viewed'));
  const slugs = [...new Set([...String(inboundText || '').matchAll(/\bEST-(?:\d{4}-\d+|[A-Z0-9]{6,12})\b/gi)].map((m) => m[0].toUpperCase()))];
  if (slugs.length) {
    const matches = active.filter((e) => e.slug && slugs.includes(String(e.slug).toUpperCase()));
    return matches.length === 1 ? matches[0] : null;
  }
  return active[0] || null;
}

function makeReviewEstimateAction(est, fallbackLabel, warning) {
  return {
    kind: 'review_estimate',
    type: 'navigate',
    label: `Review ${est.slug || fallbackLabel}`,
    href: `/admin/estimates?estimateId=${encodeURIComponent(est.id)}`,
    estimateId: est.id,
    warning: warning || null,
  };
}

function canAuthorizeCustomerPhoneLink(ctx) {
  return ctx?.identity?.status === 'customer'
    && !ctx.isInternationalPhone
    && ctx.identity.phoneRole !== 'service_contact'
    && ctx.phoneMatchesCustomerPhone !== false
    && !ctx.multiPropertyServiceContact;
}

function canLinkOpenEstimate(ctx, openEst) {
  if (openEst.linkable === false || ctx?.isInternationalPhone) return false;
  if (ctx?.identity?.status === 'lead') {
    return Boolean(ctx.primaryLeadId) && openEst.ownedByPrimaryLead === true;
  }
  return canAuthorizeCustomerPhoneLink(ctx);
}

function makeInsertEstimateAction(openEst, ctx) {
  const isLead = ctx?.identity?.status === 'lead';
  return {
    kind: 'insert_estimate_link',
    type: 'composer_link',
    linkKind: 'estimate',
    label: openEst.slug ? `Insert ${openEst.slug} link` : 'Insert estimate link',
    estimateId: openEst.id,
    ...(isLead ? { leadId: ctx.primaryLeadId } : {}),
  };
}

function buildEstimateActions(ctx, mismatchWarning, explicitTarget = null, sensitiveHold = false) {
  const inbound = Array.isArray(ctx.fullInboundTexts) ? (ctx.fullInboundTexts[0] || ctx.inboundText) : ctx.inboundText;
  const target = explicitTarget || resolveTargetEstimate(ctx.estimates, inbound || '');
  if (!target || !target.id) return [];
  if (target.status === 'draft') return [makeReviewEstimateAction(target, 'draft quote', mismatchWarning)];
  if (target.priceAllowed !== true) return [];
  if (mismatchWarning || sensitiveHold || !canLinkOpenEstimate(ctx, target)) {
    return [makeReviewEstimateAction(target, 'quote', mismatchWarning)];
  }
  return [makeInsertEstimateAction(target, ctx)];
}

function buildLeadAssessmentAction(ctx, sensitiveHold) {
  if (sensitiveHold || ctx?.isInternationalPhone || ctx?.identity?.status !== 'lead' || !ctx.primaryLeadId) return null;
  if (!featureGates.leadInspectionLinkLive()) return null;
  const estimates = Array.isArray(ctx?.estimates) ? ctx.estimates : [];
  const hasActiveEstimate = ctx.hasAnyActiveLeadEstimate === true || estimates.some((e) => e && (e.status === 'draft' || e.priceAllowed === true));
  if (hasActiveEstimate || isQuoteRequest(ctx)) return null;
  return {
    kind: 'book_assessment',
    type: 'composer_link',
    linkKind: 'consultation',
    label: 'Book Assessment',
    leadId: ctx.primaryLeadId,
  };
}

function buildCustomerAccountActions(ctx, { holdCategory, hasBillingDispute } = {}) {
  if (!canAuthorizeCustomerPhoneLink(ctx)) return [];
  const actions = [];
  const hasBalanceSentence = (ctx.paymentSentences || []).some((s) => s && s.kind === 'balance');
  const disputeBlocked = holdCategory === 'billing_dispute' || hasBillingDispute === true || hasBillingDisputeEvidence(ctx);
  if (hasBalanceSentence && !disputeBlocked) {
    actions.push({ kind: 'insert_pay_link', type: 'composer_link', linkKind: 'pay_balance', label: 'Insert pay link' });
  }
  if (ctx.hasUpcomingVisit === true) {
    actions.push({ kind: 'insert_reschedule_link', type: 'composer_link', linkKind: 'reschedule', label: 'Insert reschedule link' });
  }
  if (ctx.canOfferReservice === true && reserviceScheduler.reserviceSelfServeEnabled()) {
    actions.push({ kind: 'insert_reservice_link', type: 'composer_link', linkKind: 'reservice', label: 'Insert free re-service link' });
  }
  return actions;
}

function buildSuggestedActions(ctx, opts = {}) {
  if (!ctx || ctx.blocked || ctx.ambiguousSharedPhone) return [];
  const { mismatchWarning = null, sensitiveHold = false, holdCategory = null, hasBillingDispute = false, targetEstimate = null } = opts;
  const actions = [...buildEstimateActions(ctx, mismatchWarning, targetEstimate, sensitiveHold)];
  const assessment = buildLeadAssessmentAction(ctx, sensitiveHold);
  if (assessment) actions.push(assessment);
  actions.push(...buildCustomerAccountActions(ctx, { holdCategory, hasBillingDispute }));
  return actions;
}

module.exports = { buildSuggestedActions, isQuoteRequest, resolveTargetEstimate, hasBillingDisputeEvidence };
