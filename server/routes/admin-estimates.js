const { stripSmsUrlScheme } = require('../services/messaging/sms-link-policy');
const express = require('express');
const crypto = require('crypto');
const { estimateOfferVersion, annualPlanOfferFingerprint } = require('../services/estimate-offer-version');
const { estimateNeverIssued, estimateHasBahiaLawn } = require('../services/estimate-bahia-review');
const { legacyAutofillPriceReasons, rowHeldForLegacyAutofillPrice } = require('../services/estimate-legacy-autofill-hold');
const { satellitePalmCountToConfirm } = require('../services/estimator-engine/lookup-palm-review');
const router = express.Router();
const ESTIMATE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
router.param('id', (req, _res, next, id) => {
  req._estimateIdParam = id;
  next();
});
const db = require('../models/db');
const { DELIVERY_CLAIM_NOT_LIVE_SQL, callSideBlockForEstimateData, callSideBlocksForEstimates, REPRICE_PENDING_ABSENT_SQL } = require('../utils/estimate-claim-sql');
const smsTemplatesRouter = require('./admin-sms-templates');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const logger = require('../services/logger');
const { applyListSearch } = require('../services/list-search-sql');
// Real handoffs kept in deliveryState.deliveredAt (oldest dropped first).
const DELIVERY_HISTORY_MAX = 25;
const { shortenOrPassthrough } = require('../services/short-url');
const { buildFollowUpText, followUpServiceNameFor, swapLongLinkForShort } = require('../services/estimate-follow-up-text');
const { mintEstimateAcceptToken } = require('../utils/estimate-handoff-token');
const { leadIdForEstimate } = require('../services/estimate-lead-linkage');
const { estimateGreetingFirstName, estimateGreetingFirstToken } = require('../utils/greeting-first-name');
const { wrapEmail, plainText } = require('../services/email-template');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const {
  estimateDataHasQuoteRequirement,
  estimateDataHasUnresolvedManagerApproval,
  commercialRiskTypeReviewNeeded,
  validateEstimateDeliveryOptions,
} = require('../services/estimate-delivery-options');
const EmailTemplateLibrary = require('../services/email-template-library');
const sendgrid = require('../services/sendgrid-mail');
const { clearRouteCacheForRequest } = require('../utils/route-cache');
const { nanpNationalDigits, isValidNanpNumber, nanpPhoneProblem } = require('../utils/phone');
const { lockCustomerComms } = require('../utils/customer-comms-lock');
const { clearEstimatePricingCache } = require('../services/estimate-pricing-cache');
const { freezeRoofPointsForEstimate } = require('../services/estimate-roof-points');
const { freezeExclusionStudioForEstimate } = require('../services/exclusion-studio-snapshot');
const { freezeWalkthroughPhotosForEstimate, walkthroughFreezeField } = require('../services/estimate-walkthrough-snapshot');
const fieldFindingPub = require('../services/field-finding-publication');
const { soldByLive, setEstimateSoldBy, listSellerCandidates, loadSoldByForList, soldByRowFields } = require('../services/estimate-sold-by');
const {
  buildEstimatePricingAudit,
  buildEstimatePricingRiskBatch,
  getLatestEstimatePricingAuditSnapshot,
  saveEstimatePricingAuditSnapshot,
} = require('../services/estimate-pricing-audit');
const { WAVEGUARD: PRICING_WAVEGUARD } = require('../services/pricing-engine/constants');
const {
  markLinkedLeadEstimateSent,
} = require('../services/lead-estimate-link');
const { WAVES_SUPPORT_PHONE_DISPLAY } = require('../constants/business');
const { smtpFallbackAllowed } = require('../services/email-fallback-gate');
const { markEstimateManuallyAccepted } = require('../services/estimate-manual-acceptance');
const { deliveredEstimateScope } = require('../services/triage-auto-resolve');
const updatedWording = require('../services/estimate-updated-wording');
const {
  createOrReuseAdminEstimate,
  deliveryClaimFresh,
  estimateExpiresAt,
  estimateReviseBlock,
  selfServeMintEditRefusal,
  estimateEditVersion,
  estimateViewUrl,
  reviseAdminEstimate,
  lockScheduledGroupGuardGroups,
  assertNoRevisionDuringGroupSend,
  staleCallLinkageReason,
  completePendingInvalidation,
  takePendingInvalidation,
} = require('../services/admin-estimate-persistence');
const { gatedAddOnStaffRefusal } = require('../services/pricing-engine/v1-legacy-mapper');
const {
  inferEstimateServiceInterest,
  inferEstimateServiceLines,
} = require('../services/estimate-service-lines');
const { buildEstimateScopeSummary, sanitizeEmailServiceSummary } = require('../services/estimate-email-scope');
const { normalizeProposal, computeProposalTotals, isCommercialProposalData, carryMistingIdentity } = require('../services/estimate-proposal');
const { programRevenueIssue } = require('../../shared/proposal-bid.cjs');
const { proposalExpiry, groupLinkViewableThrough, hasFixedBidValidity, assertBidSendDate, assertBidScheduleDate, earliestScheduledDelivery, latestReachableSchedule, validateBidFields, normalizeProjectCosting, FIXED_BID_VALIDITY_ABSENT_SQL } = require('../services/proposal-bid');
const { publishedGroupLinks, publishedOfferExpiry, extendPublishedGroupLinks } = require('../services/estimate-group-navigation');
const { generateEstimateProposalPDF } = require('../services/pdf/estimate-pdf');
const {
  acceptanceServiceLists,
  adminDraftPreviewEligible,
  buildPricingBundle,
  bookingServiceFor,
  isEstimateAcceptActive,
  isEstimateCustomerViewable,
  sentSnapshotServesAsIs,
} = require('./estimate-public');
const {
  leadEstimateAutoSendConfigFromEnv,
  previewLeadEstimateAutoSendAudit,
} = require('../services/lead-estimate-auto-send');
const {
  PRODUCT_REGISTRY_VERSION,
  contentLibraryVersion,
  protocolVersion,
  TEMPLATE_VERSION,
} = require('../services/lawn-service-outline');
const { OUTLINE_PROGRAMS, outlineProgram } = require('../services/service-outline-programs');

// ESTIMATE_LIST_LIMIT (the hard ceiling for limit=all list fetches) and SENT_ONLY_DELIVERY_ATTEMPT_STATUSES live with
// the list's row selection in services/estimate-call-list.js, which the 9 AM Call today push shares.
const { ESTIMATE_LIST_LIMIT, SENT_ONLY_DELIVERY_ATTEMPT_STATUSES, estimateListQuery, clickStatsByEstimateId } = require('../services/estimate-call-list');
const SENDABLE_ESTIMATE_STATUSES = new Set(['draft', 'scheduled', 'sending', 'sent', 'viewed', 'send_failed']);

function hasDeclinedDeliveryEvidence(estimate = {}) {
  if (estimate.viewed_at || estimate.send_method) return true;
  const ds = parseEstimateData(estimate.estimate_data)?.deliveryState;
  return Boolean(ds?.firstDeliveredAt || ds?.lastDeliveredAt);
}

function estimateMatchesSentOnlyScope(estimate = {}) {
  if (estimate.sent_at) return true;
  const status = String(estimate.status || '');
  if (SENT_ONLY_DELIVERY_ATTEMPT_STATUSES.includes(status)) return true;
  if (status === 'accepted') return true;
  return status === 'declined' && hasDeclinedDeliveryEvidence(estimate);
}

function isExtendEligibleRow(estimate = {}) {
  return !estimate.archived_at
    && !hasFixedBidValidity(estimate)
    && ['sent', 'viewed', 'expired'].includes(estimate.status)
    && (estimate.status !== 'expired' || Boolean(estimate.sent_at || estimate.viewed_at));
}

async function renderTemplate(templateKey, vars, context = {}) {
  try {
    if (typeof smsTemplatesRouter.getTemplate === 'function') {
      const body = await smsTemplatesRouter.getTemplate(templateKey, vars, context);
      if (body) return body;
    }
  } catch (err) {
    logger.warn(`[admin-estimates] SMS template ${templateKey} lookup failed: ${err.message}`);
  }
  logger.warn(`[admin-estimates] SMS template ${templateKey} missing/disabled/invalid`);
  return null;
}

function parseEstimateData(estimateData) {
  if (!estimateData) return null;
  if (typeof estimateData === 'string') {
    try {
      return JSON.parse(estimateData);
    } catch {
      return null;
    }
  }
  return typeof estimateData === 'object' ? estimateData : null;
}


// A group handoff delivers each published property's own offer and history.
function publishedSiblingDeliveryPatch(sibling, anchorDeliveryState, deliveredAt) {
  const prior = parseEstimateData(sibling.estimate_data);
  const fingerprint = annualPlanOfferFingerprint(sibling);
  const priorDeliveredAt = Array.isArray(prior?.deliveryState?.deliveredAt)
    ? prior.deliveryState.deliveredAt.filter((time) => typeof time === 'string')
    : [];
  return {
    deliveryState: {
      ...anchorDeliveryState,
      firstDeliveredAt: prior?.deliveryState?.firstDeliveredAt || deliveredAt,
      lastDeliveredAt: deliveredAt,
      deliveredAt: [...priorDeliveredAt, deliveredAt].slice(-DELIVERY_HISTORY_MAX),
      annualPlanOfferFingerprint: fingerprint || null,
    },
  };
}

// When an operator authors a commercial proposal, their line items ARE the
// quote — so the auto-quote-required state a commercial estimate is created
// with must be cleared, or the recursive estimateDataHasQuoteRequirement send
// gate keeps blocking delivery with the manual-review error. Clearing these
// raw booleans does NOT re-open the self-serve accept path: the public view
// derives its manual-acceptance state from estimate_data.proposal.enabled
// (see estimate-public resolveEstimateQuoteRequirement), not these flags.
function clearQuoteRequirementFlags(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 12) return;
  if (Array.isArray(value)) {
    value.forEach((item) => clearQuoteRequirementFlags(item, depth + 1));
    return;
  }
  if (value.quoteRequired === true) value.quoteRequired = false;
  if (value.requiresCustomQuote === true) value.requiresCustomQuote = false;
  if (value.autoQuoteRequiresAdminApproval === true) value.autoQuoteRequiresAdminApproval = false;
  for (const [key, v] of Object.entries(value)) {
    // A delivered sendSnapshot records what the customer was sent (the public
    // page fast-paths its pricingBundle) and the next send rebuilds it, so a
    // proposal save must not rewrite it. Top-level key only.
    if (depth === 0 && key === 'sendSnapshot') continue;
    clearQuoteRequirementFlags(v, depth + 1);
  }
}

// Lead-created manual-quote estimates carry a blocking draft/lead automation
// status (manual_review_required / blocked / generation_failed) that
// assertEstimateSendable also rejects. The authored proposal IS that manual
// review output, so mark those automation nodes resolved when it's saved —
// otherwise the operator's finished proposal still can't be sent.
const BLOCKING_AUTOMATION_STATUSES = new Set(['manual_review_required', 'blocked', 'generation_failed']);
function resolveBlockingAutomationForProposal(data) {
  const automation = data?.automation;
  if (!automation || typeof automation !== 'object') return;
  for (const key of ['draftEstimateAutomation', 'leadEstimateAutomation']) {
    const node = automation[key];
    if (node && typeof node === 'object' && BLOCKING_AUTOMATION_STATUSES.has(node.status)) {
      node.status = 'manual_review_complete';
      node.resolvedByProposalAt = new Date().toISOString();
    }
  }
}

// proposalDelivery records how a PREVIOUS send delivered the proposal PDF
// (estimate_data.proposalDelivery.pdfEmailed drives the public "PDF emailed"
// copy). Re-authoring the proposal makes that emailed-PDF claim stale, so drop
// it when saving — the next send re-stamps it against the new PDF.
function clearStaleProposalDelivery(data) {
  if (data && typeof data === 'object') delete data.proposalDelivery;
}

function leadEstimateAutomationSummary(estimateData) {
  const data = parseEstimateData(estimateData) || {};
  const automation = data.automation || {};
  const draft = automation.draftEstimateAutomation || null;
  const gate = automation.leadEstimateAutomation || null;
  if (!draft && !gate) return null;

  const status = draft?.status || gate?.status || 'unknown';
  const review = [
    ...(Array.isArray(gate?.review) ? gate.review : []),
    ...(Array.isArray(draft?.review) ? draft.review : []),
  ];
  const missing = Array.isArray(gate?.missing) ? gate.missing : [];
  return {
    status,
    generated: draft?.generated === true,
    confidence: gate?.confidence || null,
    minimumConfidence: gate?.minimumConfidence || null,
    quoteRequired: draft?.quoteRequired === true || data.quoteRequired === true,
    unsupportedReason: draft?.unsupportedReason || null,
    quoteRequiredReason: draft?.quoteRequiredReason || data.quoteRequiredReason || null,
    review: [...new Set(review.filter(Boolean))],
    missing: [...new Set(missing.filter(Boolean))],
  };
}

function estimateDataHasBlockingLeadAutomation(estimateData) {
  const summary = leadEstimateAutomationSummary(estimateData);
  if (!summary) return false;
  return ['blocked', 'manual_review_required', 'generation_failed'].includes(summary.status);
}

function currentTierDiscounts() {
  const tiers = PRICING_WAVEGUARD.tiers || {};
  return Object.fromEntries(
    Object.entries(tiers).map(([key, value]) => [
      key.charAt(0).toUpperCase() + key.slice(1),
      Number(value?.discount || 0),
    ]),
  );
}

function canFallbackFromTemplateEmailError(err, templateKey = null, estimate = null) {
  if (templateKey === fieldFindingPub.YARD_FINDING_EMAIL_KEY || fieldFindingPub.isYardFindingEstimate(estimate)) return false;
  return /relation .*email_templates.* does not exist|active template not found|template version not found|template not found/i.test(err?.message || '');
}
const canUseSmtpPreview = (delivery) => !delivery.unavailable && smtpFallbackAllowed();
const smtpFallbackAllowedForTemplate = (templateKey, estimate = null) => templateKey !== fieldFindingPub.YARD_FINDING_EMAIL_KEY && !fieldFindingPub.isYardFindingEstimate(estimate) && smtpFallbackAllowed();

function estimateEmailKeyPart(value) {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isNaN(date.getTime())) return date.toISOString();
  return String(value);
}

function estimateEmailIdempotencyKey(estimate, explicitAttemptKey = null) {
  const normalizedEmail = String(estimate.customer_email || '').trim().toLowerCase();
  const explicit = String(explicitAttemptKey || '').trim().replace(/[^a-zA-Z0-9_.:-]/g, '_').slice(0, 120);
  const scheduledAt = estimateEmailKeyPart(estimate.scheduled_at);
  const status = String(estimate.status || '').toLowerCase();
  const scheduledGeneration = estimateEmailKeyPart(estimate.sent_at)
    || estimateEmailKeyPart(estimate.created_at)
    || 'initial';
  const scope = explicit
    ? `attempt:${explicit}`
    : scheduledAt && ['scheduled', 'sending'].includes(status)
    ? `scheduled:${scheduledGeneration}`
    : 'manual:legacy';
  const rawKey = `estimate.delivery:${estimate.id}:${normalizedEmail}:${scope}`;
  return `estimate.delivery:${crypto.createHash('sha256').update(rawKey).digest('hex')}`;
}

const REVIEW_STALE_MESSAGE = 'The saved offer, its wording, or its PDF copy changed before delivery. Review the current version; nothing was sent.';
// For the one check that runs after the text may have gone out (the email build): it speaks of the email only.
const REVIEWED_EMAIL_LINE_STALE_MESSAGE = 'The estimate changed after its email was reviewed, so the email was not sent. Review the current version, then send the email.';

function moneySummary(estimate = {}, { allowTotals = false, average = null } = {}) {
  const monthlyTotal = parseFloat(estimate.monthly_total || estimate.monthlyTotal || 0);
  const annualTotal = parseFloat(estimate.annual_total || estimate.annualTotal || 0);
  const oneTimeTotal = parseFloat(estimate.onetime_total || estimate.oneTimeTotal || estimate.onetimeTotal || 0);
  if (monthlyTotal > 0) {
    // Commercial proposals (allowTotals) keep annual framing — boards budget
    // annually; the owner exempted them (2026-07-11). Residential emails
    // never restate monthly/annual totals: the linked estimate leads with
    // per-application pricing.
    if (allowTotals) {
      return annualTotal > 0
        ? `$${monthlyTotal.toFixed(2)}/mo · $${annualTotal.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}/yr`
        : `$${monthlyTotal.toFixed(2)}/mo`;
    }
    // Monthly average (owner 2026-10-20): `average` is the
    // resolved {priceLine, note} for a plan whose per-application lines
    // reconcile to the stored monthly total; absent = the line as before.
    if (average?.priceLine) return average.priceLine;
    return 'Priced per application — full breakdown inside';
  }
  if (oneTimeTotal > 0) return `$${oneTimeTotal.toFixed(2)} one-time`;
  return '';
}

function estimateSendableAmount(estimate = {}) {
  const monthlyTotal = parseFloat(estimate.monthly_total || estimate.monthlyTotal || 0);
  const oneTimeTotal = parseFloat(estimate.onetime_total || estimate.oneTimeTotal || estimate.onetimeTotal || 0);
  return Math.max(
    Number.isFinite(monthlyTotal) ? monthlyTotal : 0,
    Number.isFinite(oneTimeTotal) ? oneTimeTotal : 0,
  );
}

// Commercial proposals are accepted manually (no online checkout), so the
// "accept it online" next-step copy would point the customer at a flow that
// is intentionally rejected for them. Use proposal-specific copy instead.
const PROPOSAL_NEXT_STEP_SUMMARY = 'To get started, reply to this email or call us at (941) 297-5749. We will confirm your start date and send your service agreement to sign.';

// The PDF-copy decision helpers live with the rest of the feature (the review
// preview, the verdict check and the send all use these).
const emailPdfCopy = () => require('../services/estimate-email-pdf');

function estimateEmailPayload({ estimate, firstName, viewUrl, proposalMode = false, pdfNote = '', noVisitLine: decidedNoVisitLine }) {
  const serviceSummary = sanitizeEmailServiceSummary(inferEstimateServiceInterest({
    ...estimate,
    estimateData: estimate.estimate_data,
  }, { preferStructured: true }), estimate);
  const scopeSummary = buildEstimateScopeSummary(estimate);
  // The send passes the line it decided (for a reviewed send, the reviewed one: noVisitLineForSend), and the
  // preview passes '' to render the email without it. With no decision the row decides.
  const noVisitLine = decidedNoVisitLine ?? require('../services/estimate-no-visit-line').noVisitLineFor(estimate, { proposalMode });
  return {
    first_name: firstName,
    estimate_url: viewUrl,
    service_summary: serviceSummary || '',
    property_address: estimate.address || '',
    scope_summary: scopeSummary || '',
    next_step_summary: proposalMode
      ? PROPOSAL_NEXT_STEP_SUMMARY
      : 'When you are ready, open the estimate and accept it online. We will collect the final setup details after that.',
    // Only present when the PDF copy rides along:
    // an absent key renders no block, so a send without it is unchanged.
    ...(pdfNote ? { estimate_pdf_note: pdfNote } : {}),
    // "We measure your home and yard ... so most quotes need no visit." (owner 2026-11-21): a home estimate only.
    // estimate.delivery also carries a commercial estimate that has no proposal; for it, and for a proposal, the
    // key is absent and the template's paragraph renders nothing.
    ...(noVisitLine ? { estimate_no_visit_line: noVisitLine } : {}),
    ...(fieldFindingPub.yardFindingEmailVariables(estimate) || {}),
  };
}

// True when the engine-authoritative pricing gate applies to THIS send: gate
// on and not an authored proposal (its line items ARE the quote). Delivered
// rows are NOT exempt — a revision of a live link can fall back too, and its
// resend would deliver the unverified price (pre-push codex P0). Shared by
// the pre-read check in assertEstimateSendable and by the send CLAIMS, which
// re-assert it as a WHERE predicate so a revision that stamps CLIENT_FALLBACK
// between the check and the claim loses the race instead of being delivered.
// The server-owned provenance marker PUT /:id/proposal stamps on every
// proposal it writes. It is the ONLY evidence that the proposal editor
// authored the price: `category` is not provenance (the estimator engine
// and Agent Estimate also create COMMERCIAL rows, and an older generic
// reuse could keep the category beside a browser-supplied blob — pre-push
// codex P0), and since #3750 the generic create/revise never persists a
// browser proposal at all. A proposal without the marker — legacy rows
// included, until re-saved in the editor — gets NO exemption from the
// pricing-authority gate or its telemetry (the manual-review exemption in
// assertEstimateSendable deliberately keeps the older enabled-only
// predicate so existing proposals stay sendable with the gate off).
const { PROPOSAL_PROVENANCE_SOURCE, isProposalAuthoredByEditor } = require('../services/estimate-proposal');
function isAuthoredProposalRow(estimate = {}) {
  return isProposalAuthoredByEditor(parseEstimateData(estimate.estimate_data || estimate.estimateData)?.proposal);
}

function sendRequiresServerPricingFor(estimate = {}) {
  if (!require('../config/feature-gates').isEnabled('sendRequiresServerPricing')) return false;
  return !isAuthoredProposalRow(estimate);
}
// The ONE authority predicate every send claim re-asserts — gated manual
// sends and every automated send alike: the explicit SERVER stamp, fail
// closed on NULL, unknown or fallback values (pre-push codex P0s — a
// negative CLIENT_FALLBACK check let unstamped legacy rows through).
const {
  SERVER_PRICING_AUTHORITY_SQL,
  GATED_SEND_AUTHORITY_SQL,
  gatedSendAuthorityPredicateApplies,
  rowPassesGatedSendAuthority,
  applyLinkVisibleSiblingScope,
  estimateDeliverableUnderGate,
  groupPassesGatedSendAuthority,
} = require('../services/pricing-authority-gate');
// The gated MANUAL claims (immediate, scheduled, grouped anchor + siblings)
// re-assert the whole verdict IN SQL on the row as it is at claim time —
// engine-verified, OR an authored proposal by provenance (category stamp +
// enabled flag). Evaluating the exemption in JS on the pre-read row let a
// proposal disabled between the pre-read and the claim ride the stale
// exemption straight to the customer (pre-push codex P0).
// GATED_SEND_AUTHORITY_SQL / gatedSendAuthorityPredicateApplies live in
// services/pricing-authority-gate.js — one verdict shared with the follow-up
// lanes and the persistence guards (GH codex P1 r12).

// Gate-off telemetry for the rollout count: one warn per delivery attempt
// that actually reached the funnel WITHOUT the SERVER stamp (CLIENT_FALLBACK,
// unstamped legacy rows, unknown values — everything the gate will refuse),
// emitted AFTER the funnel's own sendability check passed (so a later
// rejection never counts) and only from that one site (the pre-read assert
// used to log too and double-counted; GH codex P2 on #3750). Silent while
// the gate is on — the assert refuses the send instead.
// `handoff`: whether a REAL provider handoff happened for this delivery —
// the funnel's stampChannels distinction (an SMS suppressed by the SMS gate,
// template policy or owner kill reports ok with real:false and reaches no
// customer). Rollout counts must reflect actual customer exposure (GH codex
// P2 on #3750), so a suppressed-only attempt logs nothing.
function shadowLogFallbackDelivery(estimate = {}, { handoff = true } = {}) {
  if (!handoff) return false;
  const authority = String(estimate.pricing_authority || '').toUpperCase();
  if (authority === 'SERVER') return false;
  if (isAuthoredProposalRow(estimate)) return false;
  if (require('../config/feature-gates').isEnabled('sendRequiresServerPricing')) return false;
  logger.warn(`[pricing-authority] shadow: estimate ${estimate.id} is being delivered with pricing authority ${authority || 'NULL'} (GATE_SEND_REQUIRES_SERVER_PRICING off)`);
  return true;
}

// Automation never publishes a price the engine did not verify — gate or no
// gate (AGENTS.md estimator-engine authority; pre-push codex P0s). Only the
// explicit SERVER stamp passes: null, unknown and CLIENT_FALLBACK all fail
// closed. The lead auto-send lane claims its anchor with
// AUTO_SEND_PRICING_AUTHORITY_SQL; this is the same verdict for every
// grouped SIBLING that lane would publish, applied in the group preflight
// when the caller declares options.autoSend.
function assertAutoSendPricingAuthority(row = {}) {
  // An authored proposal (any stored proposal object) is never automation's
  // to publish, whatever stamp the underlying draft still carries.
  const proposalData = parseEstimateData(row.estimate_data || row.estimateData)?.proposal;
  const isProposal = !!(proposalData && typeof proposalData === 'object');
  if (!isProposal && String(row.pricing_authority || '').toUpperCase() === 'SERVER') return;
  const err = new Error('This estimate\'s price has no engine verification stamp (or was saved from the browser preview because the pricing engine could not verify it) — it is never auto-sent. Re-save it from the estimate tool and send it by hand.');
  err.statusCode = 422;
  err.code = 'PRICING_AUTHORITY_NOT_SERVER';
  throw err;
}

// Schedule-time preflight for grouped sends (GH codex P2 on #3750). The
// scheduled cron publishes every active sibling under one claim, and
// claimGroupSiblingsForPublish refuses a sibling whose pricing authority
// fails the gate — by then the operator is gone, the anchor lands in
// send_failed (a gate refusal is never retried) and the customer never gets
// the group link. The same per-sibling verdict is applied HERE, at request
// time, so the schedule is refused while someone can still fix the sibling.
// Sibling enumeration mirrors the claim exactly (active, unlocked,
// unarchived). Returns the first blocking sibling with the code the claim
// would have raised, or null.
// `forUpdate`: lock the sibling rows for the caller's transaction (the
// schedule route), so a concurrent revision of a sibling serializes against
// the scheduling write instead of slipping between this read and it.
const GROUP_FIXED_HOLD_STATUSES = ['draft', 'scheduled', 'sending', 'send_failed', 'sent', 'viewed', 'expired'];

async function publishClaimedGroupSibling(estimate, sibling, siblingExpiry, snapshotPatch) {
  return db.transaction(async (trx) => {
    // Saves take this same group lock before locking member rows. Serialize
    // publication with them before touching this sibling or entry tokens.
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
      ['estimate-group-send', String(estimate.estimate_group_id)]);
    const updated = await trx('estimates')
      .where({ id: sibling.id, status: 'sending', estimate_group_id: estimate.estimate_group_id })
      .whereNull('price_locked_at')
      // A clarify hold arriving after the claim prevents publication.
      .whereRaw(REPRICE_PENDING_ABSENT_SQL)
      .update({
        // A view during the handoff stamps viewed_at without leaving sending.
        status: trx.raw("CASE WHEN viewed_at IS NOT NULL THEN 'viewed' ELSE 'sent' END"),
        sent_at: trx.fn.now(),
        expires_at: siblingExpiry,
        scheduled_at: null,
        send_method: null,
        followup_unviewed_sent: true,
        followup_viewed_sent: true,
        followup_final_sent: true,
        followup_expiring_sent: true,
        estimate_data: trx.raw("COALESCE(estimate_data, '{}'::jsonb) || ?::jsonb", [JSON.stringify(snapshotPatch)]),
        updated_at: trx.fn.now(),
      });
    if (updated) await extendPublishedGroupLinks(trx, estimate);
    return updated;
  });
}

async function reconcilePublishedGroupSiblings(estimate, ordinaryGroupExpiry) {
  await db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
      ['estimate-group-send', String(estimate.estimate_group_id)]);
    await trx('estimates')
      .where({ estimate_group_id: estimate.estimate_group_id })
      .whereNot({ id: estimate.id })
      .whereIn('status', ['sent', 'viewed'])
      .whereNull('archived_at')
      .whereNull('price_locked_at')
      .update({
        // Forward-only own expiry, even when reminder flags also need a burn.
        expires_at: trx.raw(`CASE WHEN ${FIXED_BID_VALIDITY_ABSENT_SQL} THEN GREATEST(COALESCE(expires_at, ?::timestamptz), ?::timestamptz) ELSE expires_at END`, [ordinaryGroupExpiry, ordinaryGroupExpiry]),
        followup_unviewed_sent: true,
        followup_viewed_sent: true,
        followup_final_sent: true,
        followup_expiring_sent: true,
        estimate_data: trx.raw("COALESCE(estimate_data, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ groupPublishedByEstimateId: estimate.id })]),
        updated_at: trx.fn.now(),
      });
    await extendPublishedGroupLinks(trx, estimate);
  });
}

async function findGroupSiblingBlockingSend(estimate, { database = db, autoSend = false, forUpdate = false, sendAt = null } = {}) {
  if (!estimate?.estimate_group_id) return null;
  // Two sets are judged (never re-claimed): the PUBLISHABLE siblings this
  // send would publish (draft / scheduled / send_failed, unlocked) and every
  // sibling the customer's one link already renders — the shared
  // link-visible scope (sending / sent / viewed while unexpired, accepted /
  // declined always; GH codex P1 r6 + uncapped P1 r19), so a SERVER anchor
  // is never delivered beside an unverified price the link would show.
  // Fixed holds remain blockers after expiry (including the sweep’s expired
  // status) so the query cannot
  // silently drop a promised property before the validity check runs.
  let query = database('estimates')
    .where({ estimate_group_id: estimate.estimate_group_id })
    .whereNot({ id: estimate.id })
    .whereNull('archived_at')
    .where((q) => q
      .where((publishable) => publishable.whereIn('status', ['draft', 'scheduled', 'send_failed']).whereNull('price_locked_at'))
      .orWhere((visible) => applyLinkVisibleSiblingScope(visible))
      // 'sending' too: a fixed sibling whose delivery claim outlived its
      // deadline (crashed or delayed) leaves the link-visible scope once
      // expired, yet still decides whether a later group send can deliver
      // (GH codex P2 r2 on #4309).
      .orWhere((fixed) => fixed.whereIn('status', ['sending', 'sent', 'viewed', 'expired']).whereRaw(`NOT (${FIXED_BID_VALIDITY_ABSENT_SQL})`))
      // …and any PUBLISHED sibling (expired ones included — the shared link
      // still renders them) under the county-roll address block, so the
      // scheduling preflight refuses what the cron's final verdict would
      // abort (codex #4667 r38 P1).
      // …an EXPIRED sibling only when it was ever published (sent_at or
      // viewed_at, never expired_unsent) — the renderer's own rule; a
      // never-delivered legacy row is not part of the link being
      // protected (codex #4667 r44 P2).
      .orWhere((held) => held.whereIn('status', ['sending', 'sent', 'viewed', 'expired'])
        .whereRaw("estimate_data->'addressUnverified' = 'true'::jsonb")
        .whereRaw("(status <> 'expired' OR ((sent_at IS NOT NULL OR viewed_at IS NOT NULL) AND COALESCE(disposition, '') <> 'expired_unsent'))")));
  if (forUpdate) query = query.forUpdate();
  const siblings = await query.select('id', 'status', 'price_locked_at', 'pricing_authority', 'estimate_data', 'sent_at', 'scheduled_at');
  for (const sibling of siblings) {
    if (sendAt && ['draft', 'scheduled', 'sending', 'send_failed', 'sent', 'viewed', 'expired'].includes(sibling.status)) {
      assertBidSendDate(sibling, sendAt);
    }
    // …and a sibling this send would publish while it still prices a
    // satellite palm count no admin count matches (pre-push audit P1): the
    // group claim would refuse it at delivery, so a schedule hears it now.
    if (['draft', 'scheduled', 'send_failed'].includes(sibling.status)) {
      try { assertSatellitePalmCountTyped(sibling, palmCountGateFor(sibling)); } catch (err) { return { sibling, statusCode: 409, code: err.code }; }
      // …and a never-issued sibling with a barrel tile roof and no eave footage: delivery's assertEstimateSendable
      // refuses it, so the schedule hears it now (pre-push P1).
      const siblingData = parseEstimateData(sibling.estimate_data);
      if (siblingData?.proposal?.enabled !== true && estimateNeverIssued(sibling)
        && require('../services/estimate-roof-style-replay').estimateHasUnmeasuredBarrelExclusion(siblingData)) {
        return { sibling, statusCode: 409, code: 'BARREL_EAVE_FOOTAGE_REQUIRED' };
      }
    }
    // A sibling under a clarify re-price hold blocks the group at REQUEST
    // time — schedule and immediate alike — so the operator hears it now,
    // not from the cron parking the anchor at publication (codex r16 P2 on
    // #3804). The publish-time claim re-asserts it atomically.
    if (siblingRepricePending(sibling)) return { sibling, statusCode: 409, code: 'REPRICE_PENDING' };
    // …and a sibling under the county-roll address block (codex #4667 r30
    // P1): the grouped claim's assertEstimateSendable would abort the
    // delivery later, so the refusal lands at scheduling time instead of
    // a queued send that cannot run.
    if (parseEstimateData(sibling.estimate_data)?.addressUnverified === true) return { sibling, statusCode: 409, code: 'ADDRESS_UNVERIFIED' };
    // …and a sibling whose stored price the lookup guards refuse: the group
    // link would show it, gate or no gate.
    if (rowHeldForLegacyAutofillPrice(sibling)) return { sibling, statusCode: 409, code: 'LEGACY_AUTOFILL_PRICE' };
    const authority = String(sibling.pricing_authority || '').toUpperCase();
    // Automation: the explicit SERVER stamp only. Manual sends: the ONE
    // shared row verdict — SERVER, a genuinely locked accepted price, or an
    // editor-authored proposal (uncapped codex P1 r21: a re-implemented
    // SERVER-or-proposal check blocked every group holding a legitimately
    // accepted property).
    if (autoSend) {
      if (authority === 'SERVER') continue;
      return { sibling, statusCode: 422, code: 'PRICING_AUTHORITY_NOT_SERVER' };
    }
    if (!gatedSendAuthorityPredicateApplies() || rowPassesGatedSendAuthority(sibling)) continue;
    return {
      sibling,
      statusCode: 409,
      code: authority === 'CLIENT_FALLBACK' ? 'CLIENT_FALLBACK_PRICING' : 'PRICING_AUTHORITY_NOT_SERVER',
    };
  }
  return null;
}

// The operator-facing reason a group cannot go out, from the preflight's
// verdict code — the same words the publish-time claim uses for a hold.
function blockingSiblingMessage(blockingSibling, beforeWhat) {
  const id = blockingSibling.sibling.id;
  if (blockingSibling.code === 'REPRICE_PENDING') {
    return `Grouped estimate ${id} is held for a re-price (a clarify answer replaces its dollars or address) — re-draft or revise it before ${beforeWhat}.`;
  }
  if (blockingSibling.code === 'LEGACY_AUTOFILL_PRICE') {
    return `Grouped estimate ${id} has a price saved before a pricing fix — open it in the estimate tool, generate it again and save before ${beforeWhat}.`;
  }
  if (['PALM_COUNT_REQUIRED', 'PALM_COUNT_MISMATCH'].includes(blockingSibling.code)) {
    return `Grouped estimate ${id} still prices a palm count from the satellite image that no admin count matches — rebuild it with the real palm count before ${beforeWhat}.`;
  }
  if (blockingSibling.code === 'ADDRESS_UNVERIFIED') {
    return `Grouped estimate ${id} has a house number county records could not confirm — correct or confirm its address before ${beforeWhat}.`;
  }
  return `Grouped estimate ${id} has no engine-verified price — re-save it from the estimate tool before ${beforeWhat}.`;
}

// Follow-up B to #6562 (owner 2026-10-24 "ok go"): the palm count a
// never-sent estimate still prices from the satellite read, which an admin
// types from the aerial photo before the first send. Null when nothing is
// asked (already sent, or no satellite palm line).
function satellitePalmCountAwaitingSend(estimate) {
  if (estimate.sent_at) return null;
  return satellitePalmCountToConfirm(parseEstimateData(estimate.estimate_data || estimate.estimateData));
}

const palmsLabel = (count) => `${count} palm${count === 1 ? '' : 's'}`;

// The satellite palm gate of assertEstimateSendable. A satellite palm count is
// a suggestion until an admin counts the palms on the aerial photo and types
// the number: acknowledging the AI review is not enough. A typed count other
// than the priced one refuses the send, so the quote is rebuilt with the real
// count. A scheduled or sending row cleared it at request time
// (palmCountCleared, like the review acknowledgment).
function assertSatellitePalmCountTyped(estimate, { confirmedPalmCount, palmCountCleared }) {
  const pricedPalms = palmCountCleared ? null : satellitePalmCountAwaitingSend(estimate);
  if (pricedPalms == null) return;
  const typed = Number.isInteger(confirmedPalmCount) && confirmedPalmCount >= 0 ? confirmedPalmCount : null;
  if (typed === pricedPalms) return;
  const err = new Error(typed == null
    ? `This quote priced ${palmsLabel(pricedPalms)} from the satellite image, which can count too many. Count the palms on the aerial photo, then type the number when you send.`
    : `You counted ${palmsLabel(typed)}, but this quote priced ${pricedPalms}. Rebuild the quote with ${palmsLabel(typed)} in the estimate builder, then send it.`);
  err.statusCode = 409;
  err.code = typed == null ? 'PALM_COUNT_REQUIRED' : 'PALM_COUNT_MISMATCH';
  throw err;
}

// The receipt a scheduled row's own schedule recorded (the manual send attempt
// reviewed for its current scheduled_at), or null.
function scheduledSendReceipt(row) {
  if (!row?.scheduled_at) return null;
  const scheduledAt = new Date(row.scheduled_at).toISOString();
  const attempts = parseEstimateData(row.estimate_data)?.manualSendAttempts;
  return (Array.isArray(attempts) ? attempts : []).findLast((entry) => entry.scheduleReview?.scheduledAt === scheduledAt) || null;
}

function scheduledAttemptKeyFor(idempotencyKey, { acknowledgedUncertainAttemptKeys, pinnedPalmCount, ccList, attachPdf = false, attachServiceGuideKey = '', productDocs = [], customSmsText = null, priorAttempts, scheduledAtIso }) {
  if (idempotencyKey) return idempotencyKey;
  const hadPriorSlotCc = priorAttempts.some((entry) => entry.scheduleReview?.scheduledAt === scheduledAtIso && entry.scheduleReview?.ccEmails?.length > 0);
  const hadPriorSlotPdf = priorAttempts.some((entry) => entry.scheduleReview?.scheduledAt === scheduledAtIso
    && (entry.scheduleReview?.attachPdf === true || entry.scheduleReview?.reviewedMessages?.email?.pdfCopy === true));
  const hadPriorSlotGuide = priorAttempts.some((entry) => entry.scheduleReview?.scheduledAt === scheduledAtIso && !!entry.scheduleReview?.attachServiceGuideKey);
  const hadPriorSlotDocs = priorAttempts.some((entry) => entry.scheduleReview?.scheduledAt === scheduledAtIso && entry.scheduleReview?.productDocs?.length > 0);
  const hadPriorSlotCustomSms = priorAttempts.some((entry) => entry.scheduleReview?.scheduledAt === scheduledAtIso && !!entry.scheduleReview?.customSmsText);
  if (acknowledgedUncertainAttemptKeys.length > 0 || pinnedPalmCount != null || ccList.length > 0 || hadPriorSlotCc || attachPdf === true || hadPriorSlotPdf || !!attachServiceGuideKey || hadPriorSlotGuide || productDocs.length > 0 || hadPriorSlotDocs || !!customSmsText || hadPriorSlotCustomSms) {
    return crypto.randomUUID();
  }
  return null;
}

const CUSTOM_ESTIMATE_SMS_MAX_LENGTH = 480;

// Validate an optional operator-edited SMS body on POST /api/admin/estimates/:id/send.
// Keeps the estimate link mandatory so a customer never gets a linkless estimate text,
// and caps length at 480 chars (<= 3 GSM-7 segments) to avoid runaway SMS spend.
function parseCustomEstimateSms(rawCustomSms, sendMethod, estimate) {
  if (rawCustomSms === undefined || rawCustomSms === null || sendMethod === 'email') {
    return { ok: true, customSmsText: null, customSmsField: {}, binding: [] };
  }
  if (typeof rawCustomSms !== 'string') {
    return { ok: false, status: 400, code: 'INVALID_CUSTOM_SMS', error: 'Custom text message must be plain text.' };
  }
  const text = rawCustomSms.trim();
  if (!text) {
    return { ok: false, status: 400, code: 'INVALID_CUSTOM_SMS', error: 'Custom text message cannot be empty.' };
  }
  if (text.length > CUSTOM_ESTIMATE_SMS_MAX_LENGTH) {
    return {
      ok: false,
      status: 400,
      code: 'CUSTOM_SMS_TOO_LONG',
      error: `Custom text message must be ${CUSTOM_ESTIMATE_SMS_MAX_LENGTH} characters or fewer.`,
    };
  }
  const longUrl = `https://portal.wavespestcontrol.com/estimate/${estimate.token}`;
  const bareUrl = stripSmsUrlScheme(longUrl);
  if (!text.includes(bareUrl) && !text.includes(longUrl)) {
    return {
      ok: false,
      status: 400,
      code: 'CUSTOM_SMS_MISSING_LINK',
      error: 'Custom text message must keep the estimate link so the customer can open it.',
    };
  }
  if (!/\breply\s+stop\b/i.test(text)) {
    return {
      ok: false,
      status: 400,
      code: 'CUSTOM_SMS_MISSING_OPT_OUT',
      error: 'Custom text message must keep the "Reply STOP to opt out." disclosure.',
    };
  }
  const { reentrySafetyClaimFinding } = require('../services/content/content-guardrails');
  const complianceFinding = reentrySafetyClaimFinding(text);
  if (complianceFinding) {
    return {
      ok: false,
      status: 400,
      code: 'CUSTOM_SMS_COMPLIANCE_BLOCKED',
      error: complianceFinding.message || 'Custom text message contains prohibited treatment or safety wording.',
    };
  }
  return { ok: true, customSmsText: text, customSmsField: { customSmsText: text }, binding: [{ customSmsText: text }] };
}

function assertValidCustomEstimateSms(body, sendMethod, estimate) {
  const parsed = parseCustomEstimateSms(body?.customSmsText, sendMethod, estimate);
  if (!parsed.ok) {
    throw Object.assign(new Error(parsed.error), { statusCode: parsed.status, code: parsed.code });
  }
  return parsed;
}

function resolveEstimateSmsBody(options, { longUrl, smsViewUrl, currentSmsBody }) {
  if (options.customSmsText) {
    return String(options.customSmsText)
      .split(longUrl).join(stripSmsUrlScheme(smsViewUrl))
      .split(stripSmsUrlScheme(longUrl)).join(stripSmsUrlScheme(smsViewUrl));
  }
  return options.reviewedMessages
    ? options.reviewedMessages.sms?.split(stripSmsUrlScheme(longUrl)).join(stripSmsUrlScheme(smsViewUrl))
    : currentSmsBody;
}

async function resolveAvailableServiceGuides(estimate) {
  if (process.env.GATE_SERVICE_DETAILS_PDF === 'false') return [];
  if (!estimate || normalizeProposal(estimate).enabled) return [];
  if (!String(estimate.customer_email || '').trim()) return [];
  try {
    return await require('./estimate-public').availableServiceGuidesForEstimate(estimate);
  } catch (err) {
    logger.warn(`[admin-estimates] available service guides lookup failed for ${estimate?.id}: ${err.message}`);
    return [];
  }
}

async function validateServiceGuideSelection(rawKey, sendMethod, estimate) {
  const key = typeof rawKey === 'string' ? rawKey.trim() : '';
  if (!key) return { ok: true, key: '' };
  if (process.env.GATE_SERVICE_DETAILS_PDF === 'false') {
    return { ok: false, status: 403, code: 'SERVICE_GUIDE_DISABLED', error: 'Service Guide PDF attachments are currently disabled.' };
  }
  if (sendMethod === 'sms' || !String(estimate?.customer_email || '').trim()) {
    return { ok: false, status: 400, code: 'SERVICE_GUIDE_REQUIRES_EMAIL', error: 'Service Guide PDF attachment requires sending an email to a saved customer email address.' };
  }
  if (normalizeProposal(estimate).enabled) {
    return { ok: false, status: 400, code: 'INVALID_SERVICE_GUIDE', error: 'Commercial proposals attach the proposal PDF automatically instead of a Service Guide PDF.' };
  }
  const available = await resolveAvailableServiceGuides(estimate);
  const match = available.find((g) => g.key === key);
  if (!match) {
    return { ok: false, status: 400, code: 'INVALID_SERVICE_GUIDE', error: 'Selected Service Guide PDF is not available for this estimate.' };
  }
  return { ok: true, key: match.key, scope: match.scope || null };
}

function stripDeliveryClaimData(row) {
  const data = row && parseEstimateData(row.estimate_data);
  if (!data) return row;
  const nextData = { ...data };
  delete nextData.leadServiceHandoffAttempt;
  delete nextData.leadServiceHandoffAt;
  delete nextData.leadServiceHandoffParkId;
  if (nextData.estimatorEngine) {
    const { delivering_at: _da, delivering_token: _dt, ...restEngine } = nextData.estimatorEngine;
    if (Object.keys(restEngine).length) nextData.estimatorEngine = restEngine;
    else delete nextData.estimatorEngine;
  }
  return { ...row, estimate_data: nextData };
}

function serviceGuideInputsMatch(a, b) {
  if (!a || !b) return false;
  const norm = (v) => String(v || '').trim();
  return norm(a.customer_email).toLowerCase() === norm(b.customer_email).toLowerCase()
    && ['customer_phone', 'customer_name', 'address', 'token'].every((k) => norm(a[k]) === norm(b[k]))
    && estimateOfferVersion(stripDeliveryClaimData(a)) === estimateOfferVersion(stripDeliveryClaimData(b));
}

async function prepareServiceGuideBeforeSend(estimate, sendMethod, rawKey, claimedGroupSiblings) {
  const key = typeof rawKey === 'string' ? rawKey.trim() : '';
  if (sendMethod === 'sms' || !key || normalizeProposal(estimate).enabled) return { attachments: [], key: '', snapshot: null };
  let preCheckErr = null;
  try {
    const freshForGuide = (estimate?.id && await db('estimates').where({ id: estimate.id }).first()) || estimate;
    if (!serviceGuideInputsMatch(freshForGuide, estimate)) {
      preCheckErr = Object.assign(new Error(REVIEW_STALE_MESSAGE), { statusCode: 409, code: 'ESTIMATE_REVIEW_STALE' });
      throw preCheckErr;
    }
    const validated = await validateServiceGuideSelection(key, sendMethod, freshForGuide);
    if (!validated.ok) {
      preCheckErr = Object.assign(new Error(validated.error), { statusCode: validated.status, code: validated.code });
      throw preCheckErr;
    }
    const { buildServiceDetailsContent } = require('../services/estimate-service-details');
    const { renderServiceDetailsPdf } = require('../services/pdf/service-details-pdf');
    const { estimateServiceDetailsScope } = require('./estimate-public');
    const detailsScope = await estimateServiceDetailsScope(freshForGuide, { preferOneTime: validated.scope === 'one_time' });
    const { serviceDetailsBuildOpts } = require('../services/estimate-service-details-specialty');
    const content = await buildServiceDetailsContent(validated.key, freshForGuide, serviceDetailsBuildOpts(validated.key, detailsScope));
    const buffer = await renderServiceDetailsPdf(content);
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error('Empty service guide PDF buffer');
    return {
      key: validated.key,
      snapshot: freshForGuide,
      attachments: [{ filename: `Waves_${validated.key}_guide.pdf`, content: buffer.toString('base64'), type: 'application/pdf', disposition: 'attachment' }],
    };
  } catch (err) {
    await releaseGroupSiblingClaims(claimedGroupSiblings, { restoreUpdatedAt: true });
    throw preCheckErr || Object.assign(new Error('Could not generate the Service Guide PDF. Uncheck it or try again.'), { statusCode: 422, code: 'SERVICE_GUIDE_PDF_FAILED', cause: err });
  }
}

function parseProductDocsBinding(rawProductDocs) {
  const { parseSelectionShapes } = require('../services/estimate-product-docs');
  const parsed = parseSelectionShapes(rawProductDocs);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  return { ok: true, items: parsed.entries.map(({ productId, docType }) => ({ productId, docType })) };
}

async function resolveProductDocsForHandler(rawProductDocs, sendMethod, customerEmail) {
  const hasNonEmptyInput = rawProductDocs != null && !(Array.isArray(rawProductDocs) && rawProductDocs.length === 0);
  if (!hasNonEmptyInput) return { ok: true, items: [] };
  const { estimateProductDocsLive } = require('../config/feature-gates');
  if (!estimateProductDocsLive()) {
    return { ok: false, status: 403, code: 'PRODUCT_DOCS_DISABLED', error: 'Product label and SDS attachments are currently disabled.' };
  }
  if (Array.isArray(rawProductDocs) && (sendMethod === 'sms' || !String(customerEmail || '').trim())) {
    return { ok: false, status: 400, code: 'PRODUCT_DOCS_REQUIRES_EMAIL', error: 'Product label and SDS attachments require sending an email to a saved customer email address.' };
  }
  const { validateProductDocsSelection } = require('../services/estimate-product-docs');
  const validated = await validateProductDocsSelection(db, rawProductDocs);
  if (!validated.ok) return { ok: false, status: 400, code: 'INVALID_PRODUCT_DOCS', error: validated.error };
  return { ok: true, items: validated.items.map(({ productId, docType }) => ({ productId, docType })) };
}

// The palm options for a row the send pipeline already claimed or scheduled.
// A count the request carried, or the row's own schedule recorded, is checked
// again on the row; only a row with no count (scheduled before this check)
// clears by status, like the review acknowledgment (pre-push audit P1).
function palmCountGateFor(row, carriedCount) {
  const cleared = ['scheduled', 'sending'].includes(String(row.status || ''));
  const confirmedPalmCount = carriedCount ?? (cleared ? scheduledSendReceipt(row)?.scheduleReview?.confirmedPalmCount : null);
  return { confirmedPalmCount, palmCountCleared: cleared && confirmedPalmCount == null };
}

function assertShareLinkPresent(estimate, requireShareLink) {
  if (!requireShareLink || String(estimate.token || '').trim()) return;
  const err = new Error('This estimate has no customer link token, so there is nothing to send. Rebuild it in the estimate tool to mint a shareable link.');
  err.statusCode = 400;
  throw err;
}

async function moveBlockReasonForEstimateData(conn, data) {
  if (!data?.move?.moveId) return null;
  return require('../services/customer-moves').moveLinkBlock(conn, data);
}

async function estimateLinkageBlockReason(conn, data, opts) {
  return (await staleCallLinkageReason(conn, data, opts))
    || (await moveBlockReasonForEstimateData(conn, data));
}

async function assertMoveEstimateSendable(conn, estimate) {
  const data = parseEstimateData(estimate?.estimate_data);
  const block = await moveBlockReasonForEstimateData(conn, data);
  if (block) {
    const err = new Error('This moving estimate is no longer current because the move changed or closed. Make a new estimate from the Moving card.');
    err.statusCode = 409;
    err.code = 'MOVE_ESTIMATE_STALE';
    err.reason = block;
    throw err;
  }
}

function assertEstimateSendable(estimate, { engineReviewAcknowledged = false, requireShareLink = true, ...palmCountGate } = {}) {
  assertBidSendDate(estimate);
  if (estimate.archived_at) {
    const err = new Error('Estimate is archived. Unarchive first.');
    err.statusCode = 400;
    throw err;
  }
  // A clarify re-price hold: nothing customer-facing goes out for a held
  // row — send, schedule, group publish AND the follow-up nudge, whose link
  // the public renderer now refuses (codex r6 P2 on #3804). The claim and
  // publication predicates re-assert it atomically.
  if (siblingRepricePending(estimate)) {
    const err = new Error('This estimate is held for a re-price (a customer clarify reply). Revise it with the answered unit before sending.');
    err.statusCode = 409;
    err.code = 'REPRICE_PENDING';
    throw err;
  }
  // The quote intake's county-roll verdict: the public renderer refuses
  // the link while it stands (estimateOffCustomerSurface), so a send would
  // hand the customer a 404. Staff clear it by correcting the address on
  // the estimate (a revision that changes the address), or by confirming it
  // explicitly (addressUnverified: false in the revision) — pre-push audit
  // P1 on #4667.
  {
    const data = typeof estimate.estimate_data === 'string'
      ? (() => { try { return JSON.parse(estimate.estimate_data); } catch { return null; } })()
      : estimate.estimate_data;
    if (data && data.addressUnverified === true) {
      const err = new Error('County records could not confirm this house number. Correct the address on the estimate (or confirm it) before sending — the customer link stays off until then.');
      err.statusCode = 409;
      err.code = 'ADDRESS_UNVERIFIED';
      throw err;
    }
    // A stored estimate-tool price built from values the 2026-09-26 lookup
    // guards now refuse: every send replays the stored price, so hold it until
    // staff regenerate and save it (services/estimate-legacy-autofill-hold.js).
    // An authored proposal and an accepted price are exempt (codex r1 P1 #4941).
    const legacyReasons = rowHeldForLegacyAutofillPrice(estimate) ? legacyAutofillPriceReasons(data) : [];
    if (legacyReasons.length > 0) {
      const err = new Error(`This estimate's price was saved before a pricing fix and was built from ${legacyReasons.join('; ')}. Open it in the estimate tool, generate it again and save, then send.`);
      err.statusCode = 409;
      err.code = 'LEGACY_AUTOFILL_PRICE';
      throw err;
    }
  }
  // One-tap purchase drafts are INTERNAL flow state, never a document to
  // publish (Codex #3395 r12 P2): sending one flips it to 'sent' — a state
  // the open purchase's confirm rejects and neither cleanup sweep reclaims
  // (their predicates are draft/expired) — and starts the normal estimate
  // comms for something the customer buys in-app.
  if (estimate.source === 'one_tap_purchase') {
    const err = new Error('This is an internal one-tap purchase draft — it is bought in the portal, never sent.');
    err.statusCode = 400;
    throw err;
  }
  // A persisted bermuda-suppression or area add-on estimate is only sendable while its gate
  // is LIVE: the send path serves stored rows without re-entering the pricer, so a
  // save-then-gate-off sequence would otherwise publish a disabled add-on (codex #3272 r2).
  // Same fail-closed rail as pricing.
  const gatedAddOn = gatedAddOnStaffRefusal(estimate.estimate_data || estimate.estimateData, 'sending', { pricingAuthority: estimate.pricing_authority, allowAcceptPending: true });
  if (gatedAddOn) {
    const err = new Error(gatedAddOn.message);
    err.statusCode = 409;
    err.code = gatedAddOn.code;
    throw err;
  }
  // Estimator-engine YELLOW drafts carry review reasons (fallback sqft
  // sources, comps outliers, constraint flags) the operator must see before
  // the first send — without this gate they read as ordinary priced drafts.
  // Green lanes stay one-click; a draft that already went out (sent_at) was
  // already reviewed, so resends/follow-ups don't re-prompt.
  {
    const engineReview = parseEstimateData(estimate.estimate_data || estimate.estimateData)?.estimatorEngine;
    if (engineReview?.lane === 'yellow' && !estimate.sent_at && !engineReviewAcknowledged) {
      const reasons = (engineReview.laneReasons || []).join('; ');
      const err = new Error(`This AI draft is flagged for review${reasons ? ` (${reasons})` : ''}. Open AI Draft Review on the estimate, then confirm the send.`);
      err.statusCode = 409;
      err.code = 'ENGINE_REVIEW_REQUIRED';
      throw err;
    }
  }
  assertSatellitePalmCountTyped(estimate, palmCountGate);
  // Some rows have no share token (quote-wizard mirrors, legacy imports).
  // Without this gate the customer link is built by template literal and the
  // SMS/email ships a literal /estimate/null — a dead link — while the
  // estimate still gets stamped `sent`.
  assertShareLinkPresent(estimate, requireShareLink);
  if (!SENDABLE_ESTIMATE_STATUSES.has(String(estimate.status || 'draft'))) {
    const err = new Error(`Estimate status ${estimate.status || 'unknown'} cannot be sent.`);
    err.statusCode = 400;
    throw err;
  }
  // An authored commercial proposal IS the manual-review output — its line
  // items are the quote — so it is sendable even though it is intentionally
  // surfaced as quote-required to the customer for manual acceptance. Exempt it
  // at the gate rather than only scrubbing stored flags: the send snapshot
  // re-derives quoteRequired:true from proposal.enabled (via buildPricingBundle
  // → attachQuoteRequirement), which would otherwise re-block every resend.
  // The manual-review exemption keeps the pre-#3750 predicate — an enabled
  // proposal, marker or not — so proposals authored before the provenance
  // marker existed stay sendable with the gate off (GH codex P0 r9:
  // in-flight rows must keep working). The provenance requirement is scoped
  // to the pricing-authority gate (isAuthoredProposalRow), where an
  // un-marked legacy proposal fails closed until re-saved in the editor.
  const isAuthoredProposal = parseEstimateData(estimate.estimate_data || estimate.estimateData)?.proposal?.enabled === true;
  if (!isAuthoredProposal && estimateDataHasQuoteRequirement(estimate.estimate_data || estimate.estimateData)) {
    const err = new Error('Quote-required estimates need manual review before they can be sent to the customer.');
    err.statusCode = 400;
    throw err;
  }
  // GATE_LAWN_V13 has no bahia program. A recurring bahia lawn plan that was never issued is
  // reviewed before it goes out, even when the draft was saved before the gate went live (its
  // stored flags are absent); an estimate already sent is honored. Staff clear it through the
  // authored-proposal path like any other review flag.
  if (!isAuthoredProposal && require('../config/feature-gates').lawnV13Live?.() === true && estimateNeverIssued(estimate)
    && estimateHasBahiaLawn(parseEstimateData(estimate.estimate_data || estimate.estimateData))) {
    const err = new Error('Bahia lawn plans need manual review before they can be sent to the customer (the lawn program has no bahia track).');
    err.statusCode = 400;
    err.code = 'LAWN_V13_BAHIA_REVIEW_REQUIRED';
    throw err;
  }
  // A barrel tile roof with no eave footage has no closure price yet. The engine stamps the quote-required flags on a
  // new or re-saved quote; a draft saved before that hold has none, so a draft never issued is read from its stored
  // roof pick here. An estimate already sent keeps the terms it was sent with.
  if (!isAuthoredProposal && estimateNeverIssued(estimate)
    && require('../services/estimate-roof-style-replay').estimateHasUnmeasuredBarrelExclusion(parseEstimateData(estimate.estimate_data || estimate.estimateData))) {
    const err = new Error('A barrel tile roof needs its eave footage entered before this quote can be sent.');
    err.statusCode = 400;
    err.code = 'BARREL_EAVE_FOOTAGE_REQUIRED';
    throw err;
  }
  if (!isAuthoredProposal && estimateDataHasBlockingLeadAutomation(estimate.estimate_data || estimate.estimateData)) {
    const err = new Error('Automated lead estimates need manual review before they can be sent to the customer.');
    err.statusCode = 400;
    throw err;
  }
  // Engine-authoritative pricing (validation audit SEC-002, 2026-09-02). A
  // save whose server recompute failed or had no replayable inputs persists
  // the BROWSER preview as a NON-authoritative price (pricing_authority
  // CLIENT_FALLBACK — fail-open so a broken engine never blocks the save),
  // and nothing re-verified that price before delivery. Every send of such
  // a row — first send or resend — is refused while
  // GATE_SEND_REQUIRES_SERVER_PRICING is on and logged as a would-block
  // while it is off (shadow count before the flip). Re-saving from the
  // estimate tool reprices through the engine and clears the stamp. An
  // authored proposal IS the manual quote (exempt like the gates above).
  // Historical delivered rows are the data audit's job; a revision of a
  // delivered row that falls back is refused at save time while the gate
  // is on (reviseAdminEstimate).
  // The gate-off would-block telemetry lives in the delivery funnel
  // (shadowLogFallbackDelivery), not here: this assert runs on the pre-read
  // in the route AND again inside sendEstimateNowInner, and may run before
  // a later gate rejects the request — logging here double-counted exposure
  // (GH codex P2 on #3750). Fail closed: only the explicit SERVER stamp
  // sends while the gate is on — a NULL / unknown stamp is no proof the
  // engine priced the row (pre-push codex P0), and the fallback stamp is
  // proof it did not. Each gets the message that tells the operator why.
  if (sendRequiresServerPricingFor(estimate)) {
    const authority = String(estimate.pricing_authority || '').toUpperCase();
    if (authority !== 'SERVER') {
      const fallback = authority === 'CLIENT_FALLBACK';
      const err = new Error(fallback
        ? 'This estimate\'s price was saved from the browser preview because the pricing engine could not verify it. Open it in the estimate tool and save again so the engine prices it, then send.'
        : 'This estimate\'s price carries no engine verification stamp (it was saved before server-authoritative pricing, or by a path that does not stamp it). Open it in the estimate tool and save again so the engine prices it, then send.');
      err.statusCode = 409;
      err.code = fallback ? 'CLIENT_FALLBACK_PRICING' : 'PRICING_AUTHORITY_NOT_SERVER';
      throw err;
    }
  }
  assertEstimateManagerApprovalResolved(estimate);
  if (commercialRiskTypeReviewNeeded(estimate.estimate_data || estimate.estimateData)) {
    const err = new Error('Set the commercial business type before sending — it sets the pest/rodent service cadence.');
    err.statusCode = 400;
    throw err;
  }
  if (estimateSendableAmount(estimate) <= 0) {
    const err = new Error('Estimate must have a positive monthly or one-time total before it can be sent.');
    err.statusCode = 400;
    throw err;
  }
}

function assertEstimateManagerApprovalResolved(estimate) {
  if (estimateDataHasUnresolvedManagerApproval(estimate.estimate_data || estimate.estimateData)) {
    const err = new Error('Manager approval is required before this estimate can be sent to the customer.');
    err.statusCode = 400;
    throw err;
  }
}

// The property row an estimate prices, as the property_* columns the
// sweep's batch fetch also reads; none when the estimate carries no
// property or the lookup fails (the scope then stands on its address
// column alone — a street-only column fails the locality rule downstream,
// which is the fail-closed side).
// rethrow: the updated-wording check must never read a failed lookup as a moved property (a changed quote).
async function pricedPropertyAddress(propertyId, { rethrow = false } = {}) {
  if (!propertyId) return {};
  try {
    const p = await db('customer_properties').where({ id: propertyId }).first('address_line1', 'address_line2', 'city', 'zip');
    return p ? { property_address_line1: p.address_line1, property_address_line2: p.address_line2, property_city: p.city, property_zip: p.zip } : {};
  } catch (err) {
    if (rethrow) throw err;
    logger.warn(`[admin-estimates] send scope property lookup failed for property ${propertyId}: ${err.message}`);
    return {};
  }
}

// The scope a send of this row delivers: the one buildEstimateSendSnapshot stamps (the row without its own
// sendSnapshot), so the updated-wording check compares a live quote with its last stamp like for like.
async function deliveryScopeOf(estimate, { rethrow = false } = {}) {
  const estimateData = { ...(parseEstimateData(estimate.estimate_data) || {}) };
  delete estimateData.sendSnapshot;
  return deliveredEstimateScope({ ...estimate, estimate_data: estimateData, ...(await pricedPropertyAddress(estimate.property_id, { rethrow })) });
}

// delivered: false = this attempt handed nothing to the customer (a
// suppressed send — SMS gate or template off — leaves lastDeliveredAt where
// it was), so the prior send's scope stamp is carried forward untouched.
// The scope THIS delivery stamps, plus the revision history it extends:
// scopeHistory keeps every delivered scope with its handoff time, oldest
// first, capped like deliveryState.deliveredAt. A resend overwrites
// sendSnapshot.scope, so without the history a complete quote delivered
// after a call and then edited and resent before the nightly sweep would
// leave only the incomplete latest scope for the triage sweep to judge
// (codex #3811 r32 P2). Malformed prior entries are dropped. deliveredAt is
// the GROUP handoff instant (the anchor's lastDeliveredAt) for the anchor
// and every sibling it publishes, so the sweep can pair the scopes one
// handoff delivered together and never combine an anchor's old revision
// with a sibling's newer one (codex r33 P1).
function scopeRevision(priorSendSnapshot, scope, deliveredAt) {
  const prior = Array.isArray(priorSendSnapshot?.scopeHistory)
    ? priorSendSnapshot.scopeHistory.filter((h) => h && typeof h === 'object' && typeof h.deliveredAt === 'string' && h.scope && typeof h.scope === 'object')
    : [];
  return { scope, scopeHistory: [...prior, { deliveredAt, scope }].slice(-DELIVERY_HISTORY_MAX) };
}

function mergeSnapshotBooleanStamp(target, key, value) {
  if (typeof value !== 'boolean') return;
  target.sendSnapshot = { ...(target.sendSnapshot || {}), [key]: value };
}

function preservePestGateSnapshotStamps(estimateData, estimateDataForBundle, finalSendSnapshot = null) {
  const replay = require('../services/estimate-floor-signal-replay');
  const stamps = {
    pestLargeHomeBrackets: replay.pestLargeHomeBracketsSignal(estimateData),
    pestPlanLargeHomeBrackets: replay.pestPlanLargeHomeBracketsSignal(estimateData),
    oneTimePestLargeHomeBrackets: replay.oneTimePestLargeHomeBracketsSignal(estimateData),
    oneTimePestMemberPerkUnclamped: replay.oneTimePestMemberPerkUnclampSignal(estimateData),
  };
  for (const [key, value] of Object.entries(stamps)) {
    mergeSnapshotBooleanStamp(estimateDataForBundle, key, value);
    if (finalSendSnapshot && typeof value === 'boolean') finalSendSnapshot[key] = value;
  }
}

async function buildEstimateSendSnapshot(estimate, now = () => new Date(), { delivered = true, deliveredAt = null } = {}) {
  const estimateData = parseEstimateData(estimate.estimate_data) || {};
  const estimateDataForBundle = { ...estimateData };
  delete estimateDataForBundle.sendSnapshot;
  // Which price rules priced this estimate (the 2026-11-26 fixes), read from the ORIGINAL data before the prior
  // snapshot is dropped: a resend of an estimate whose prices live only in its old snapshot keeps the old rules, and
  // the rebuild below replays under them (a stamp-only snapshot carries the answer to the replay reader).
  const priorRules = require('../services/estimate-floor-signal-replay').savedLegacyPricingRulesSignal(estimateData).legacyPricingRules;
  if (typeof priorRules === 'boolean') estimateDataForBundle.sendSnapshot = { legacyPricingRules: priorRules };
  // The same for the two-story roof-point rule (rodent exclusion, 2026-11-26): its own stamp, read before the snapshot is dropped.
  // An unstamped estimate that kept only its inputs is a quote saved before the rule: it reads legacy on a first send and a
  // resend alike, so the email total, the link and a failed-build readback all show the price staff saved.
  const priorTwoStory = require('../services/estimate-floor-signal-replay').savedLegacyTwoStoryRoofSignal(estimateData).legacyTwoStoryRoof;
  if (typeof priorTwoStory === 'boolean') estimateDataForBundle.sendSnapshot = { ...(estimateDataForBundle.sendSnapshot || {}), legacyTwoStoryRoof: priorTwoStory };
  require('../services/estimate-floor-signal-replay').attachRodentAudit1202Snapshot(estimateDataForBundle, estimateData);
  // The same for the specialty prices (bed bug added rooms, mosquito above 2 acres, wasp level 2; 2026-11-26): ONE stamp, read before the
  // snapshot is dropped. An unstamped estimate that kept only its inputs and asks for one of the three is a quote saved before them.
  const priorSpecialty = require('../services/estimate-floor-signal-replay').savedLegacySpecialty1126Signal(estimateData).legacySpecialty1126;
  if (typeof priorSpecialty === 'boolean') estimateDataForBundle.sendSnapshot = { ...(estimateDataForBundle.sendSnapshot || {}), legacySpecialty1126: priorSpecialty };
  // The services of the three a revision priced under the new prices on an otherwise old estimate ride the snapshot too.
  const priorSpecialtyCurrent = require('../services/estimate-floor-signal-replay').savedSpecialty1126CurrentServices(estimateData);
  if (priorSpecialtyCurrent.length) estimateDataForBundle.sendSnapshot = { ...(estimateDataForBundle.sendSnapshot || {}), specialty1126CurrentServices: priorSpecialtyCurrent };
  // The same for the one-time pest rule (new quotes only, 2026-11-26): its own stamp, read before the snapshot is dropped. An
  // unstamped estimate that kept only its inputs and asks for pest is a quote saved before the rule, on a first send and a resend alike.
  const priorPestBuffer = require('../services/estimate-floor-signal-replay').savedLegacyOneTimePestBufferSignal(estimateData).legacyOneTimePestBuffer;
  if (typeof priorPestBuffer === 'boolean') estimateDataForBundle.sendSnapshot = { ...(estimateDataForBundle.sendSnapshot || {}), legacyOneTimePestBuffer: priorPestBuffer };
  // The same for pest above the 5,500 sq ft table (new quotes only, 2026-11-26): its own stamp, read before the snapshot is dropped.
  // An unstamped estimate that kept only its inputs and asks for pest is a quote saved before the rule, on a first send and a resend alike.
  const priorPestAboveTable = require('../services/estimate-floor-signal-replay').savedLegacyPestAboveTableSignal(estimateData).legacyPestAboveTable;
  if (typeof priorPestAboveTable === 'boolean') estimateDataForBundle.sendSnapshot = { ...(estimateDataForBundle.sendSnapshot || {}), legacyPestAboveTable: priorPestAboveTable };
  // The same for whole-home sizing (bed bug, rodent guarantee on total living area; new quotes only, 2026-11-26): its own
  // stamp, read before the snapshot is dropped. An unstamped estimate that kept only its inputs and asks for one of the two is a
  // quote saved before the rule, on a first send and a resend alike.
  const priorWholeHomeSizing = require('../services/estimate-floor-signal-replay').savedLegacyWholeHomeSizingSignal(estimateData).legacyWholeHomeSizing;
  if (typeof priorWholeHomeSizing === 'boolean') estimateDataForBundle.sendSnapshot = { ...(estimateDataForBundle.sendSnapshot || {}), legacyWholeHomeSizing: priorWholeHomeSizing };
  // The same for the one lawn price lane (new quotes only, owner 2026-11-26): its own stamp, read before the snapshot is dropped. An
  // unstamped estimate that kept only its inputs and asks for lawn is a quote saved before the rule, on a first send and a resend alike.
  const priorLawnOneLane = require('../services/estimate-floor-signal-replay').savedLegacyLawnOneLaneSignal(estimateData).legacyLawnOneLane;
  if (typeof priorLawnOneLane === 'boolean') estimateDataForBundle.sendSnapshot = { ...(estimateDataForBundle.sendSnapshot || {}), legacyLawnOneLane: priorLawnOneLane };
  // Termite bait % discount exclusion (new quotes only, owner 2026-11-28): same replay freeze.
  const priorTermiteBaitPct = require('../services/estimate-floor-signal-replay').savedLegacyTermiteBaitPercentDiscountSignal(estimateData).legacyTermiteBaitPercentDiscount;
  mergeSnapshotBooleanStamp(estimateDataForBundle, 'legacyTermiteBaitPercentDiscount', priorTermiteBaitPct);
  const priorLawnMinRaise = require('../services/estimate-floor-signal-replay').savedLegacyLawnMinRaiseListSignal(estimateData).legacyLawnMinRaiseList;
  mergeSnapshotBooleanStamp(estimateDataForBundle, 'legacyLawnMinRaiseList', priorLawnMinRaise);
  const priorMosquitoWaterFlat = require('../services/estimate-floor-signal-replay').savedLegacyMosquitoWaterFlatSignal(estimateData).legacyMosquitoWaterFlat;
  mergeSnapshotBooleanStamp(estimateDataForBundle, 'legacyMosquitoWaterFlat', priorMosquitoWaterFlat);
  const priorBedBugSubcontractFloor = require('../services/estimate-floor-signal-replay').savedLegacyBedBugSubcontractFloorSignal(estimateData).legacyBedBugSubcontractFloor;
  mergeSnapshotBooleanStamp(estimateDataForBundle, 'legacyBedBugSubcontractFloor', priorBedBugSubcontractFloor);
  const priorMemberWasp = require('../services/estimate-floor-signal-replay').savedMemberFreeTier1WaspSignal(estimateData);
  mergeSnapshotBooleanStamp(estimateDataForBundle, 'memberFreeTier1Wasp', priorMemberWasp.memberFreeTier1Wasp);
  mergeSnapshotBooleanStamp(estimateDataForBundle, 'legacyMemberFreeTier1Wasp', priorMemberWasp.legacyMemberFreeTier1Wasp);
  preservePestGateSnapshotStamps(estimateData, estimateDataForBundle);
  // The one-time pest evidence a prior send froze (the resolved choice, the band verdict, the per-service rule): a snapshot-only quote
  // has no rows to recompute it from, so it rides the rebuild and is never replaced by an absent value. When rows exist the rebuild
  // recomputes them from those rows and its own answer stands.
  const priorSnapshot = estimateData.sendSnapshot && typeof estimateData.sendSnapshot === 'object' ? estimateData.sendSnapshot : null;
  const priorBundle = priorSnapshot?.pricingBundle && typeof priorSnapshot.pricingBundle === 'object' ? priorSnapshot.pricingBundle : null;
  const PEST_FROZEN_MARKERS = ['oneTimePestChoice', 'bandPricedPest', 'oneTimePestCurrentServices'];
  const priorMarkers = {};
  for (const key of PEST_FROZEN_MARKERS) {
    const value = priorSnapshot?.[key] ?? priorBundle?.[key];
    if (value !== undefined && value !== null) priorMarkers[key] = value;
  }
  const rebuildHasPestRows = require('../services/estimate-floor-signal-replay').storedPestServices({ ...estimateData, sendSnapshot: undefined }).size > 0;
  if (Object.keys(priorMarkers).length && !rebuildHasPestRows) {
    estimateDataForBundle.sendSnapshot = { ...(estimateDataForBundle.sendSnapshot || {}), ...priorMarkers };
  }
  // The same for the WDO size rule (2026-11-26): an unstamped estimate, or one that kept only inputs asking for a WDO inspection,
  // is a quote saved before the rule and reads legacy ($250 flat) on a first send and a resend alike.
  const priorWdoFlat = require('../services/estimate-floor-signal-replay').savedLegacyWdoFlatSignal(estimateData).legacyWdoFlat;
  if (typeof priorWdoFlat === 'boolean') estimateDataForBundle.sendSnapshot = { ...(estimateDataForBundle.sendSnapshot || {}), legacyWdoFlat: priorWdoFlat };
  const priorNoYear1PrepayStamp = require('../services/estimate-floor-signal-replay').savedYear1PrepayNoPercentSignal(estimateData);
  estimateDataForBundle.sendSnapshot = { ...estimateDataForBundle.sendSnapshot, ...priorNoYear1PrepayStamp };
  const snapshotAt = now().toISOString();
  const sendSnapshot = {
    ...(estimateData.sendSnapshot || {}),
    renderedAt: snapshotAt,
    tierDiscounts: currentTierDiscounts(),
  };
  // What THIS send delivers — the priced lines and the address — frozen
  // beside the pricing bundle, and moved ONLY by a real handoff: the same
  // send that advances deliveryState.lastDeliveredAt, so the triage
  // sweep's witness and the content it vouches for never drift apart. The
  // sweep binds a quote_promised card to the stamp, never to the row's
  // live content: a proposal re-authored in place keeps its deliveryState,
  // so live lines can grow past what the customer received without a new
  // handoff (codex r25 P1); a suppressed resend would otherwise re-stamp
  // undelivered content under the old witness (pre-push hook P1).
  // Independent of the bundle build below — it is content, not pricing.
  if (delivered) {
    Object.assign(sendSnapshot, scopeRevision(sendSnapshot, await deliveryScopeOf(estimate), deliveredAt || snapshotAt));
    // The prices this delivery carried (the totals and a digest of every line's price), beside its scope:
    // the witness that a later send with other prices is a corrected quote. Stamped on every delivery; a
    // suppressed attempt carries the prior stamp forward like the scope.
    sendSnapshot.priced = updatedWording.pricedContent(estimate);
  }

  try {
    clearEstimatePricingCache(estimate.id);
    sendSnapshot.pricingBundle = await buildPricingBundle({
      ...estimate,
      estimate_data: estimateDataForBundle,
    });
    // The rules this bundle was actually built under, frozen beside it: the saved-estimate reader finds sold prices that
    // live only in the snapshot and replays them under these rules. No evidence on the estimate = current rules (false).
    sendSnapshot.legacyPricingRules = priorRules === true;
    sendSnapshot.legacyTwoStoryRoof = priorTwoStory === true;
    Object.assign(sendSnapshot, require('../services/estimate-floor-signal-replay').freezeRodentAudit1202Snapshot(estimateData, { forceBoolean: true }));
    sendSnapshot.legacyWdoFlat = priorWdoFlat === true;
    sendSnapshot.legacySpecialty1126 = priorSpecialty === true;
    if (priorSpecialtyCurrent.length) sendSnapshot.specialty1126CurrentServices = priorSpecialtyCurrent;
    sendSnapshot.legacyOneTimePestBuffer = priorPestBuffer === true;
    sendSnapshot.legacyPestAboveTable = priorPestAboveTable === true;
    sendSnapshot.legacyWholeHomeSizing = priorWholeHomeSizing === true;
    Object.assign(sendSnapshot, priorNoYear1PrepayStamp);
    sendSnapshot.legacyLawnOneLane = priorLawnOneLane === true;
    sendSnapshot.legacyTermiteBaitPercentDiscount = priorTermiteBaitPct === true;
    sendSnapshot.legacyLawnMinRaiseList = priorLawnMinRaise === true;
    sendSnapshot.legacyMosquitoWaterFlat = priorMosquitoWaterFlat === true;
    sendSnapshot.legacyBedBugSubcontractFloor = priorBedBugSubcontractFloor === true;
    Object.assign(sendSnapshot, require('../services/estimate-floor-signal-replay').pickBooleanRuleStamps(priorMemberWasp, ['memberFreeTier1Wasp', 'legacyMemberFreeTier1Wasp']));
    preservePestGateSnapshotStamps(estimateData, estimateDataForBundle, sendSnapshot);
    // Carry the frozen one-time pest evidence onto the new bundle when there were no rows to recompute it from (never frozen -> absent).
    if (!rebuildHasPestRows) {
      for (const [key, value] of Object.entries(priorMarkers)) {
        if (sendSnapshot.pricingBundle && typeof sendSnapshot.pricingBundle === 'object') sendSnapshot.pricingBundle = { ...sendSnapshot.pricingBundle, [key]: value };
      }
    }
    // A prior send's persisted error was spread in above — a successful
    // rebuild must clear it or the validated-bundle check downstream
    // rejects a fresh bundle (GH codex P1).
    delete sendSnapshot.pricingBundleError;
    clearEstimatePricingCache(estimate.id);
  } catch (err) {
    logger.warn(`[admin-estimates] send pricing snapshot failed for estimate ${estimate.id}: ${err.message}`);
    // The spread above carries the PRIOR send's bundle forward. Keep it:
    // the public reader fast-paths sendSnapshot.pricingBundle, and
    // dropping it here would flip a still-live customer link from the
    // delivered quote to live pricing (GH codex P1). The AUDIT side never
    // promotes a snapshot carrying pricingBundleError (send path checks).
    sendSnapshot.pricingBundleError = err.message;
  }

  return {
    ...estimateData,
    sendSnapshot,
  };
}

// The SMTP fallback (SendGrid not configured) says the same as the approved estimate.proposal_delivery template
// (owner 2026-10-24): the same intro sentence, next step, button label and closing note.
const PROPOSAL_FALLBACK_NOTE = `Questions? Reply to this email or call ${WAVES_SUPPORT_PHONE_DISPLAY}.`;
const proposalFallbackIntro = (firstName) => `Hi ${firstName}, thank you for calling Waves Pest Control. Your proposal is attached as a PDF, and you can also open it online.`;

// Updated-estimate wording: the same email for a corrected estimate, saying it is the updated one.
// A proposal never takes it (it keeps its own copy).
function escEmailHtml(s) {
  if (s == null) return '';
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function estimateSmtpContent({ firstName, viewUrl, proposalMode, updated = false }) {
  const isUpdated = updated === true && !proposalMode;
  const ready = isUpdated ? 'Your updated Waves estimate is ready' : 'Your Waves estimate is ready';
  const heading = proposalMode ? 'Your Waves proposal is ready' : ready;
  const firstHtml = escEmailHtml(firstName);
  const viewUrlHtml = escEmailHtml(viewUrl);
  const intro = proposalMode
    ? `${proposalFallbackIntro(firstHtml)} ${PROPOSAL_NEXT_STEP_SUMMARY}`
    : (isUpdated
      ? `Hi ${firstHtml}, your updated service estimate is ready for review. It replaces the one we sent before. Tap below to view the full breakdown, add-ons, and pick a time that works for you.`
      : `Hi ${firstHtml}, your customized service estimate is ready for review. Tap below to view the full breakdown, add-ons, and pick a time that works for you.`);
  const html = wrapEmail({
    preheader: proposalMode
      ? 'Your proposal is attached. Here is how to get started.'
      : (isUpdated ? 'Review your updated estimate, what is included, and the next step.' : 'Review your service estimate, what is included, and the next step.'),
    heading,
    intro,
    ctaHref: viewUrlHtml,
    ctaLabel: proposalMode ? 'View your proposal' : 'View Your Estimate',
    ...(proposalMode ? { footerNote: PROPOSAL_FALLBACK_NOTE } : {}),
  });
  const text = plainText(proposalMode ? [
    proposalFallbackIntro(firstName),
    '',
    PROPOSAL_NEXT_STEP_SUMMARY,
    '',
    `View your proposal: ${viewUrl}`,
    '',
    PROPOSAL_FALLBACK_NOTE,
    '- Waves Pest Control',
  ] : [
    `Hi ${firstName},`,
    '',
    isUpdated ? 'Your updated service estimate is ready for review. It replaces the one we sent before.' : 'Your customized service estimate is ready for review.',
    '',
    `View your estimate: ${viewUrl}`,
    '',
    `Questions? Reply to this email or call ${WAVES_SUPPORT_PHONE_DISPLAY}.`,
    '- Waves Pest Control',
  ]);
  const subject = proposalMode ? 'Your service proposal from Waves'
    : (isUpdated ? 'Your Updated Waves Pest Control Estimate is Ready' : 'Your Waves Pest Control Estimate is Ready');
  return { subject, html, text };
}

// The amount the customer's link shows. The public page reconciles a frozen
// member snapshot against the live plan before it prices (a lapsed member is
// repriced as a non-member), so the email's price_summary and the SMTP
// preheader must read the same reconciled row, not the stored totals (10-30
// estimate audit F4). Works on a copy: the caller's row is hashed into the
// review's editVersion and must not change. Any failure falls back to the
// stored line, as before.
async function currentQuoteMoneySummary(estimate) {
  try {
    const copy = structuredClone(estimate);
    await require('./estimate-public').reconcileFrozenMembershipSnapshot(copy);
    return moneySummary(copy);
  } catch (err) {
    logger.warn(`[estimates] current quote price line unavailable for estimate ${estimate?.id}: ${err.message}`);
    return moneySummary(estimate);
  }
}



// Uses the same template renderers as delivery, without minting tracked links,
// auditing a template issue, or calling a transport. Only the link is shortened
// at handoff; the manual send pins the base SMS template shown here.
// A readable refusal when the estimate's saved phone is a US-shaped number that
// cannot exist; null when absent (the "No phone on file" leg handles that),
// valid, or not US-shaped.
function estimateSmsPhoneProblem(estimate) {
  const problem = nanpPhoneProblem(estimate.customer_phone);
  return problem ? `${problem} Fix the phone on the contact or the estimate, then send again. Nothing was sent.` : null;
}

// The text an estimate goes out with: the moving one, which names the plan that
// comes along, for a new-home estimate the app made for a move
// (services/moving-auto-estimate.js) while GATE_MOVING_AUTO_SEND is on; the
// standard one for every other estimate. The preview and the send both read it.
function estimateSmsTemplate(estimate) {
  const data = parseEstimateData(estimate.estimate_data) || {};
  const stamp = data.move && data.automation && data.automation.moveAutoEstimate;
  const planName = stamp ? String(stamp.planName || '').trim() : '';
  if (planName && require('../config/feature-gates').movingAutoSendLive?.() === true) {
    return { key: 'estimate_sent_move', vars: { plan_name: planName } };
  }
  const yfSms = fieldFindingPub.yardFindingSmsSpec(estimate);
  if (yfSms) return { key: yfSms.key, vars: yfSms.vars };
  return { key: 'estimate_sent', vars: {} };
}

// True when this send re-delivers an estimate whose priced lines, address or prices changed since the
// customer last received it (services/estimate-updated-wording.js). A grouped send judges the row it
// is called with (no live group sends since September). Any failure reads as the normal wording.
async function updatedWordingFor(estimate, proposalMode) {
  if (proposalMode) return false;
  try {
    const sendSnapshot = (parseEstimateData(estimate.estimate_data) || {}).sendSnapshot;
    return updatedWording.offerChangedSinceDelivery(sendSnapshot, await deliveryScopeOf(estimate, { rethrow: true }), updatedWording.pricedContent(estimate));
  } catch (err) {
    logger.warn(`[admin-estimates] updated-wording check failed for estimate ${estimate?.id}: ${err.message}`);
    return false;
  }
}

// The delivery email template key: the proposal's, the updated one for an update, else estimate.delivery.
function deliveryTemplateKey(proposalMode, updated, yardFinding = false) {
  if (proposalMode) return 'estimate.proposal_delivery';
  if (yardFinding === true) return fieldFindingPub.YARD_FINDING_EMAIL_KEY;
  return updated === true ? updatedWording.UPDATED_EMAIL_TEMPLATE_KEY : 'estimate.delivery';
}

async function deliveryEmailLibrary(proposalMode, updated, yardFinding = false) {
  if (yardFinding && !proposalMode) {
    if (!sendgrid.isConfigured()) return { library: null, updated: false, yardFinding: true, unavailable: true };
    const library = await EmailTemplateLibrary.loadTemplateByKey(fieldFindingPub.YARD_FINDING_EMAIL_KEY);
    return (library?.template?.status === 'active' && library?.activeVersion)
      ? { library, updated: false, yardFinding: true }
      : { library: null, updated: false, yardFinding: true, unavailable: true };
  }
  if (!sendgrid.isConfigured()) return { library: null, updated: false, yardFinding: false };
  if (updated && !proposalMode) {
    const library = await EmailTemplateLibrary.loadTemplateByKey(updatedWording.UPDATED_EMAIL_TEMPLATE_KEY);
    if (updatedWording.updatedEmailTemplateUsable(library)) return { library, updated: true, yardFinding: false };
  }
  return { library: await EmailTemplateLibrary.loadTemplateByKey(deliveryTemplateKey(proposalMode, false, false)), updated: false, yardFinding: false };
}

// The estimate text for a send: estimate_updated for an update while that template is on, else the estimate's own
// text (`own` = estimateSmsTemplate: estimate_sent, or estimate_sent_move for an app-made move estimate). `key` is the
// template that rendered `body`. `marker` rides in a review's messages ({ smsTemplate } only for the updated text, so
// a normal review is unchanged): the send then checks that template is still on (its off switch), as it does for
// the estimate's own text.
async function deliverySms(updated, own, vars, context = {}, opts = {}) {
  const updatedBody = updated && !fieldFindingPub.YARD_FINDING_SMS_KEY_SET.has(own.key)
    ? await smsTemplatesRouter.getTemplate(updatedWording.UPDATED_SMS_TEMPLATE_KEY, vars, context, opts)
    : null;
  if (updatedBody) {
    return { key: updatedWording.UPDATED_SMS_TEMPLATE_KEY, body: updatedBody, marker: { smsTemplate: updatedWording.UPDATED_SMS_TEMPLATE_KEY } };
  }
  return { key: own.key, body: await smsTemplatesRouter.getTemplate(own.key, { ...vars, ...own.vars }, context, opts), marker: fieldFindingPub.YARD_FINDING_SMS_KEY_SET.has(own.key) ? { smsTemplate: own.key } : {} };
}

// A review that chose the updated wording needs each updated template it used still on (estimate_updated active;
// estimate.updated_delivery sendable). Else the whole send is refused before any channel and the office reviews
// again (like the PDF and monthly-average decisions). The SMTP copy is code, so it cannot be turned off.
async function reviewedUpdatedWordingStale(reviewedMessages, sendMethod) {
  const smsUpdated = sendMethod !== 'email' && reviewedMessages?.smsTemplate === updatedWording.UPDATED_SMS_TEMPLATE_KEY;
  const emailUpdated = sendMethod !== 'sms' && reviewedMessages?.email?.updated === true;
  if (!smsUpdated && !emailUpdated) return false;
  if (smsUpdated && !(await smsTemplatesRouter.getTemplate(updatedWording.UPDATED_SMS_TEMPLATE_KEY, { first_name: 'there', estimate_url: 'portal.wavespestcontrol.com' }, {}, { noVariants: true, audit: false }))) return true;
  return emailUpdated && reviewedMessages.email.provider === 'sendgrid'
    && !updatedWording.updatedEmailTemplateUsable(await EmailTemplateLibrary.loadTemplateByKey(updatedWording.UPDATED_EMAIL_TEMPLATE_KEY));
}

// Rejects any reviewed/scheduled email preview whose rendered copy is now stale
// (e.g. pre-deploy one-time, commercial, or monthly-average previews containing
// prices that current open-estimate templates omit) before any channel sends.
async function reviewedEmailContentStale(reviewedMessages, estimateRow, { sendMethod, attachPdf }) {
  const email = reviewedMessages?.email;
  if (sendMethod === 'sms' || !email) return false;
  if (email.monthlyAverage) return true;
  const proposalMode = normalizeProposal(estimateRow).enabled;
  const firstName = await estimateGreetingFirstName(db, estimateRow);
  const viewUrl = `https://portal.wavespestcontrol.com/estimate/${estimateRow.token}`;
  if (email.provider === 'smtp' && email.contentHash) {
    const content = estimateSmtpContent({ firstName, viewUrl, proposalMode, updated: email.updated === true });
    return crypto.createHash('sha256').update(JSON.stringify(content)).digest('hex') !== email.contentHash;
  }
  if (email.provider === 'sendgrid' && email.versionId && typeof email.text === 'string') {
    const pdfCopy = !proposalMode && await emailPdfCopy().deliveryPdfCopyDecision(estimateRow, db, { attachPdf });
    const pdfNote = pdfCopy ? require('../services/pdf/estimate-doc-pdf').ESTIMATE_EMAIL_PDF_NOTES.delivery : '';
    const noVisit = require('../services/estimate-no-visit-line');
    const noVisitLine = noVisit.noVisitLineForSend(
      reviewedMessages,
      noVisit.noVisitLineFor(estimateRow, { proposalMode }),
    );
    try {
      const rendered = await EmailTemplateLibrary.renderVersion(
        email.versionId,
        estimateEmailPayload({ estimate: estimateRow, firstName, viewUrl, proposalMode, pdfNote, noVisitLine }),
      );
      if (rendered.text !== email.text) return true;
      if (email.subject != null && rendered.subject !== email.subject) return true;
    } catch {
      return true;
    }
  }
  return typeof email.text === 'string' && /\$/.test(email.text);
}

const previewYardFindingFlag = (flag) => (flag ? { yardFinding: true } : {});
async function buildEstimateSendPreview(estimate, { attachPdf = false } = {}) {
  const firstName = await estimateGreetingFirstName(db, estimate);
  const viewUrl = `https://portal.wavespestcontrol.com/estimate/${estimate.token}`;
  const proposalMode = normalizeProposal(estimate).enabled;
  // The "no visit needed" line of this email. The review records it when it changes the email (below), and the
  // send refuses a reviewed line that no longer fits the estimate (estimate-no-visit-line.js). Absent = none.
  const noVisitLine = require('../services/estimate-no-visit-line').noVisitLineFor(estimate, { proposalMode });
  // A corrected estimate's text and email say "updated". Each channel falls back to its normal template
  // when the updated one is off or missing, and the email carries `updated` only when it used the updated
  // template, so the send loads that same template.
  const updated = await updatedWordingFor(estimate, proposalMode);
  const yardFindingWant = fieldFindingPub.shouldUseYardFindingEmail(estimate, { proposalMode, updated });
  const smsChoice = await deliverySms(updated, estimateSmsTemplate(estimate), { first_name: firstName, estimate_url: viewUrl }, {}, { noVariants: true, audit: false });
  let email = null;
  const delivery = await deliveryEmailLibrary(proposalMode, updated, yardFindingWant);
  const library = delivery.library;
  // Standard first-send delivery defaults to link-only (attachPdf = false) so
  // customers click through to see pricing. Operators can opt in via attachPdf.
  const canAttachPdf = !proposalMode
    && !!String(estimate.customer_email || '').trim()
    && await emailPdfCopy().canAttachDeliveryPdf(estimate);
  const pdfCopy = !proposalMode && await emailPdfCopy().deliveryPdfCopyDecision(estimate, db, { attachPdf: attachPdf === true });
  if (library?.activeVersion) {
    // The reviewer sees the PDF line the customer gets when the copy is attached.
    const pdfNote = pdfCopy ? require('../services/pdf/estimate-doc-pdf').ESTIMATE_EMAIL_PDF_NOTES.delivery : '';
    const renderWith = (line) => EmailTemplateLibrary.renderTemplate({
      template: library.template, version: library.activeVersion,
      payload: estimateEmailPayload({ estimate, firstName, viewUrl, proposalMode, pdfNote, noVisitLine: line }),
    });
    const rendered = renderWith(noVisitLine);
    const emailParts = ({ subject, previewText, text, html }) => JSON.stringify([subject, previewText, text, html]);
    const reviewedNoVisitLine = noVisitLine && emailParts(rendered) !== emailParts(renderWith('')) ? noVisitLine : '';
    email = { provider: 'sendgrid', subject: rendered.subject, text: rendered.text, versionId: library.activeVersion.id, contentHash: EmailTemplateLibrary.templateContentHash(library.template, library.activeVersion), ...(pdfCopy ? { pdfCopy: true } : {}), ...(reviewedNoVisitLine ? { noVisitLine: reviewedNoVisitLine } : {}), ...(delivery.updated ? { updated: true } : {}), ...previewYardFindingFlag(delivery.yardFinding) };
  } else if (canUseSmtpPreview(delivery)) {
    const rendered = estimateSmtpContent({ firstName, viewUrl, proposalMode, updated });
    email = { provider: 'smtp', subject: rendered.subject, text: rendered.text, contentHash: crypto.createHash('sha256').update(JSON.stringify(rendered)).digest('hex'), ...(pdfCopy ? { pdfCopy: true } : {}), ...(updated ? { updated: true } : {}) };
  }
  const messages = { sms: smsChoice.body || null, email, ...smsChoice.marker };
  const attempts = parseEstimateData(estimate.estimate_data)?.manualSendAttempts;
  const uncertain = (Array.isArray(attempts) ? attempts : []).some((entry) => entry.startedAt && !entry.result);
  const availableServiceGuides = await resolveAvailableServiceGuides(estimate);
  return {
    id: estimate.id, status: estimate.status, editVersion: estimateEditVersion(estimate),
    customerName: estimate.customer_name, customerPhone: estimate.customer_phone,
    customerEmail: estimate.customer_email, address: estimate.address,
    smsBlockReason: estimateSmsPhoneProblem(estimate),
    updatedAt: estimate.updated_at,
    uncertainAttempt: uncertain,
    proposalMode: !!proposalMode,
    canAttachPdf: !!canAttachPdf,
    attachPdf: !!(attachPdf && pdfCopy),
    availableServiceGuides,
    groupVersions: estimate.estimate_group_id ? Object.fromEntries((await db('estimates')
      .where({ estimate_group_id: estimate.estimate_group_id }).whereNull('archived_at').orderBy('id').select('*'))
      .map((row) => [row.id, estimateOfferVersion(row)])) : null,
    previewPath: `/estimate/${estimate.token}?adminPreview=1`,
    customerUrl: ['sent', 'viewed'].includes(estimate.status) ? viewUrl : null,
    messages,
    messageVersion: crypto.createHash('sha256').update(JSON.stringify(messages)).digest('hex'),
  };
}

const ESTIMATE_CC_MAX_COUNT = 5;
const ESTIMATE_CC_EMAIL_MAX_LENGTH = 200;
const ESTIMATE_CC_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function parseEstimateCcInput(raw) {
  if (raw == null || raw === '') return { list: [] };
  const items = Array.isArray(raw)
    ? raw.flatMap((v) => (typeof v === 'string' ? v.split(/[,;]/) : [v]))
    : (typeof raw === 'string' ? raw.split(/[,;]/) : null);
  if (!items) return { error: 'CC must be one or more email addresses.', code: 'INVALID_CC_EMAIL' };
  const seen = new Set();
  for (const entry of items) {
    if (typeof entry !== 'string') return { error: 'CC must be one or more email addresses.', code: 'INVALID_CC_EMAIL' };
    const clean = entry.trim().toLowerCase();
    if (!clean) continue;
    if (clean.length > ESTIMATE_CC_EMAIL_MAX_LENGTH) {
      return { error: `Each CC email address must be ${ESTIMATE_CC_EMAIL_MAX_LENGTH} characters or fewer.`, code: 'INVALID_CC_EMAIL' };
    }
    if (!ESTIMATE_CC_EMAIL_RE.test(clean)) return { error: `Invalid CC email address: ${entry.trim()}`, code: 'INVALID_CC_EMAIL' };
    seen.add(clean);
  }
  const list = [...seen];
  if (list.length > ESTIMATE_CC_MAX_COUNT) return { error: `You can CC up to ${ESTIMATE_CC_MAX_COUNT} email addresses.`, code: 'INVALID_CC_EMAIL' };
  return { list };
}

function ccSpread(list, key = 'cc') {
  return Array.isArray(list) && list.length ? { [key]: list } : {};
}

function throwCcValidationError(message, code) {
  throw Object.assign(new Error(message), { statusCode: 400, code });
}

function assertValidEstimateSendCc({ ccEmail, ccEmails, sendMethod, customerEmail }) {
  const single = parseEstimateCcInput(ccEmail);
  if (single.error) throwCcValidationError(single.error, single.code);
  const multi = parseEstimateCcInput(ccEmails);
  if (multi.error) throwCcValidationError(multi.error, multi.code);
  const ccList = [...new Set([...single.list, ...multi.list])];
  if (ccList.length > ESTIMATE_CC_MAX_COUNT) {
    throwCcValidationError(`You can CC up to ${ESTIMATE_CC_MAX_COUNT} email addresses.`, 'INVALID_CC_EMAIL');
  }
  if (!ccList.length) return { ccList: [], ccField: {}, ccBinding: [] };
  if (sendMethod === 'sms') {
    throwCcValidationError('CC email can only be used when sending by email.', 'CC_REQUIRES_EMAIL');
  }
  const primary = String(customerEmail || '').trim().toLowerCase();
  if (primary && ccList.includes(primary)) {
    throwCcValidationError("CC email cannot match the customer's email address.", 'INVALID_CC_EMAIL');
  }
  return { ccList, ccField: ccSpread(ccList, 'ccEmails'), ccBinding: [ccList] };
}

function normalizeSendCcList(cc, toEmail) {
  if (!Array.isArray(cc) || !cc.length) return [];
  const primary = String(toEmail || '').trim().toLowerCase();
  return [...new Set(cc.map((e) => String(e || '').trim().toLowerCase()).filter((e) => e && e !== primary))];
}

// Updated-estimate email: send template estimate.updated_delivery, or the SMTP copy that says "updated".
// The caller sets it only when that template can send, or from the review.
async function sendEstimateEmail({ estimate, firstName, viewUrl, idempotencyKey, attachments = [], pdf, serviceGuideSnapshot = null, proposalMode = false, versionId = null, expectedContentHash = null, reviewedProvider = null, onDispatch = null, estimateIds = null, updated = false, yardFinding, noVisitLine, cc, autoSend = false }) {
  const ccField = ccSpread(normalizeSendCcList(cc, estimate.customer_email));
  const provider = sendgrid.isConfigured() ? 'sendgrid' : 'smtp';
  const templateKey = deliveryTemplateKey(proposalMode, updated, yardFinding);
  const isUpdated = templateKey === updatedWording.UPDATED_EMAIL_TEMPLATE_KEY;
  // The delivery PDF copy's note, fence and veto handling (estimate-email-pdf.js).
  const pdfPieces = emailPdfCopy().deliverySendPieces(pdf);
  const assertServiceGuideSnapshot = async (database) => {
    if (!serviceGuideSnapshot) return;
    let freshRow;
    try { freshRow = await (database || db)('estimates').where({ id: estimate.id }).first(); } catch (err) { throw Object.assign(new Error(err.message), { providerBoundaryCheckFailed: true }); }
    if (!freshRow || !serviceGuideInputsMatch(freshRow, serviceGuideSnapshot)) throw Object.assign(new Error(REVIEW_STALE_MESSAGE), { providerBoundaryBlocked: true });
  };
  const assertAutoSendPartnerConsent = async (database) => {
    if (!autoSend) return;
    const held = await require('../services/partner-referral-comms-hold').hasHeldPartnerReferralForEstimate(database || db, estimate);
    if (held) {
      throw Object.assign(new Error('Partner-referred lead requires direct homeowner opt-in before automated estimate email'), {
        providerBoundaryBlocked: true,
        code: 'PARTNER_REFERRAL_COMMS_HOLD',
      });
    }
  };
  const baseHandoff = pdfPieces.templateOptions.withProviderHandoff;
  const wrappedBase = (serviceGuideSnapshot || autoSend) ? {
    withProviderHandoff: (dispatch) => {
      const wrapped = (database, baseCheck) => dispatch(database, async () => {
        if (baseCheck) await baseCheck();
        await assertServiceGuideSnapshot(database);
        await assertAutoSendPartnerConsent(database);
      });
      return baseHandoff ? baseHandoff(wrapped) : wrapped(db, null);
    },
  } : pdfPieces.templateOptions;
  const templateFenceOptions = fieldFindingPub.wrapYardFindingEmailFence(wrappedBase, { estimate, yardFinding });
  if (reviewedProvider && reviewedProvider !== provider) return { ok: false, error: 'The reviewed email provider changed. Review the message again before sending.' };
  if (reviewedProvider === 'smtp') {
    const content = estimateSmtpContent({ firstName, viewUrl: `https://portal.wavespestcontrol.com/estimate/${estimate.token}`, proposalMode, updated: isUpdated });
    if (crypto.createHash('sha256').update(JSON.stringify(content)).digest('hex') !== expectedContentHash) return { ok: false, error: 'The reviewed email content changed. Review the message again before sending.' };
  }
  if (provider === 'sendgrid') {
    try {
      const result = await EmailTemplateLibrary.sendTemplate({
        templateKey,
        ...(versionId ? { versionId } : {}),
        ...(expectedContentHash ? { expectedContentHash } : {}),
        to: estimate.customer_email,
        ...ccField,
        payload: estimateEmailPayload({ estimate, firstName, viewUrl, proposalMode, pdfNote: pdfPieces.note, noVisitLine }),
        recipientType: estimate.customer_id ? 'customer' : 'lead',
        recipientId: estimate.customer_id || null,
        triggerEventId: `estimate_delivery:${estimate.id}`,
        idempotencyKey: estimateEmailIdempotencyKey(estimate, idempotencyKey),
        categories: ['estimate_delivery'],
        attachments: Array.isArray(attachments) ? attachments : [],
        // The delivery fence runs at the provider boundary (with the file or without it).
        ...templateFenceOptions,
        onQueued: onDispatch,
        estimateId: estimate.id,
        ...(estimateIds ? { estimateIds } : {}),
      });
      if (result.blocked) {
        return { ok: false, blocked: true, error: result.reason || 'Email suppressed', template: templateKey };
      }
      return { ok: !!result.sent, providerAttempted: result.providerAttempted === true, providerAccepted: result.providerAccepted === true, messageId: result.message?.provider_message_id || null, template: templateKey, ...ccField, ...pdfPieces.resultExtras(result) };
    } catch (err) {
      if (versionId || !canFallbackFromTemplateEmailError(err, templateKey, estimate)) {
        throw err;
      }
      logger.warn(`[admin-estimates] ${templateKey} template unavailable; falling back to SMTP for estimate ${estimate.id}: ${err.message}`);
    }
  }

  if (!smtpFallbackAllowedForTemplate(templateKey, estimate)) {
    logger.error(`[admin-estimates] SMTP fallback disabled in production for estimate ${estimate.id} — SendGrid template send required`);
    return {
      ok: false,
      error: 'Email send unavailable: SendGrid template path failed and SMTP fallback is disabled in production',
      template: templateKey,
    };
  }

  if (!process.env.GOOGLE_SMTP_PASSWORD) {
    return { ok: false, error: 'Email not configured (SENDGRID_API_KEY or GOOGLE_SMTP_PASSWORD missing)' };
  }

  const nodemailer = require('nodemailer');
  const transporter = nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 587,
    secure: false,
    auth: {
      user: 'contact@wavespestcontrol.com',
      pass: process.env.GOOGLE_SMTP_PASSWORD,
    },
  });
  const { html, text, subject: smtpSubject } = estimateSmtpContent({ firstName, viewUrl, proposalMode, updated: isUpdated });
  // Convert SendGrid-shaped attachments ({ content: base64, type }) to
  // nodemailer's shape ({ content: Buffer, contentType }) for the SMTP path.
  const smtpAttachments = (Array.isArray(attachments) ? attachments : []).map((a) => ({
    filename: a.filename,
    content: Buffer.from(a.content, 'base64'),
    contentType: a.type || 'application/pdf',
  }));
  // Pre-push audit P1: the SMTP fallback bypasses EmailTemplateLibrary.
  // sendTemplate entirely, so the annual-offer guard never gets a chance to
  // run on this path (reviewedProvider === 'smtp', or a fallback triggered
  // by an eligible sendTemplate error) — compose it here, immediately
  // before the provider handoff, on a fresh read of the anchor AND every
  // grouped sibling this call carries. A blocked verdict maps to the same
  // shape sendTemplate's own blocked branch returns above, so
  // sendEstimateNowInner's existing not-ok handling (claim release, no
  // delivery stamp) applies unchanged. A guard infrastructure error must be
  // a definite failure here too — never a throw the caller's catch could
  // read as an uncertain provider attempt.
  try {
    const { annualHandoffGuard } = require('../services/estimate-annual-guard');
    const verdict = await annualHandoffGuard({ db, estimateIds: [estimate.id, ...(estimateIds || [])] })();
    if (verdict.blocked) {
      return { ok: false, blocked: true, error: 'annual_offer_withheld', providerAttempted: false, provider: 'smtp_fallback' };
    }
    if (autoSend && await require('../services/partner-referral-comms-hold').hasHeldPartnerReferralForEstimate(db, estimate)) {
      return { ok: false, blocked: true, error: 'partner_referral_comms_hold', providerAttempted: false, provider: 'smtp_fallback' };
    }
  } catch (err) {
    return { ok: false, providerAttempted: false, error: err.message, provider: 'smtp_fallback' };
  }
  // The same final fence for the attached PDF copy / service guide on the SMTP path.
  await pdfPieces.assertSmtpFence();
  await assertServiceGuideSnapshot(db);
  onDispatch?.();
  await transporter.sendMail({
    from: '"Waves Pest Control, LLC" <contact@wavespestcontrol.com>',
    to: estimate.customer_email,
    ...ccField,
    subject: smtpSubject,
    html,
    text,
    ...(smtpAttachments.length ? { attachments: smtpAttachments } : {}),
  });
  return { ok: true, providerAttempted: true, providerAccepted: true, provider: 'smtp_fallback', ...ccField };
}

// Estimates are an owner/admin-only sales & pricing surface. Technicians use
// /api/tech/estimates (which pins reads/writes to their own drafts & route).
// The former GET /:id/schedule-source staff carve-out had no UI caller outside
// the admin-only Pipeline page and returned unscoped customer PII, pricing, and
// the live estimate token.
router.use(adminAuthenticate, requireAdmin);

// Post-commit bell for a save whose engine recompute FAILED (validation audit
// SEC-002; pre-push codex P1): the resolver fails open and reports the
// reason, the route rings only after the create/revise transaction committed
// — never from a dryRun preflight — keyed per estimate so a preflight-plus-
// save or a retry never rings twice. Best-effort; never fails the request.
const PRICING_FALLBACK_BELL_DEDUPE_WINDOW_MS = 6 * 60 * 60 * 1000;
function notifyPricingFallbackAfterCommit(estimate, reason) {
  if (reason !== 'ENGINE_ERROR' || !estimate?.id) return;
  try {
    const NotificationService = require('../services/notification-service');
    void NotificationService.notifyAdmin(
      'estimate',
      `Estimate saved without engine pricing: ${estimate.customer_name || estimate.id}`,
      'The pricing engine failed while this estimate was saved, so the browser preview was stored as a NON-authoritative price (pricing authority: client fallback). Open it in the estimate tool and save again so the engine prices it before it is sent.',
      {
        icon: '\u26A0\uFE0F',
        link: `/admin/estimates?estimateId=${estimate.id}`,
        // bell: true — an unverified price on a saved estimate must ring even
        // under GATE_ADMIN_BELL_POLICY, whose default denies the 'estimate'
        // category (pre-push codex P1; same override the commercial-schedule
        // bell carries).
        bell: true,
        // Bounded, not forever (GH codex P2 on #3750): a later engine
        // failure on the same estimate — after a successful SERVER re-save
        // — must ring again once the window has passed.
        dedupeKey: `estimate-pricing-fallback:${estimate.id}`,
        dedupeWindowMs: PRICING_FALLBACK_BELL_DEDUPE_WINDOW_MS,
        // customerId lets NotificationService apply its internal-test
        // suppression (GH codex P2 on #3750), like the neighbouring alerts.
        metadata: { estimateId: estimate.id, customerId: estimate.customer_id || null, pricingAuthority: 'CLIENT_FALLBACK', reason },
      },
    ).catch((err) => logger.warn(`[pricing-authority] fallback admin notify failed for estimate ${estimate.id}: ${err.message}`));
  } catch (err) {
    logger.warn(`[pricing-authority] fallback admin notify setup failed for estimate ${estimate.id}: ${err.message}`);
  }
}

// POST /api/admin/estimates — create estimate
router.post('/', async (req, res, next) => {
  try {
    const { estimate, reused, memberLinkageWarning, pricingFallbackReason } = await createOrReuseAdminEstimate({
      body: req.body,
      technicianId: req.technicianId,
      technician: req.technician,
      // Moving PR B1 / B-42: only an admin may start a new-home estimate or waive setup fees.
      moveAllowed: req.techRole === 'admin',
      waiveSetupFeeAllowed: req.techRole === 'admin',
    });
    notifyPricingFallbackAfterCommit(estimate, pricingFallbackReason);
    res.status(reused ? 200 : 201).json({
      id: estimate.id,
      token: estimate.token,
      editVersion: estimateEditVersion(estimate),
      status: estimate.status,
      viewUrl: estimateViewUrl(estimate.token),
      // Server-authoritative pricing (Decision #2): the UI compares these to the
      // client preview it sent and surfaces a "recomputed" notice if they differ.
      monthlyTotal: estimate.monthly_total != null ? Number(estimate.monthly_total) : null,
      annualTotal: estimate.annual_total != null ? Number(estimate.annual_total) : null,
      onetimeTotal: estimate.onetime_total != null ? Number(estimate.onetime_total) : null,
      pricingAuthority: estimate.pricing_authority || null,
      pricingDrift: estimate.pricing_drift || null,
      // Unlinked-member guard (2026-08-10): the typed address matches an
      // active member but no customer was linked, so member pricing was not
      // applied — the builder surfaces this beside the saved totals.
      // ADMIN ONLY (codex #3338 r23, same rule as the edit-source customer
      // block below): the reverse address lookup is unscoped, so returning
      // the matched customer's identity/tier to a technician token would
      // let an arbitrary-address save enumerate customers outside the
      // assignment gate. Technicians save fine; they just get no warning.
      memberLinkageWarning: req.techRole === 'admin' ? (memberLinkageWarning || null) : null,
    });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// GET /api/admin/estimates/second-look — read-only ranked preview of eligible
// expired residential non-termite estimates for the weekly approve-first
// Second-Look check-in queue. Protected by router-level adminAuthenticate +
// requireAdmin above; safe while GATE_ESTIMATE_SECOND_LOOK is off (gateLive: false).
router.get('/second-look', async (req, res, next) => {
  try {
    const { listSecondLookCandidates } = require('../services/estimate-second-look');
    const result = await listSecondLookCandidates({
      limit: req.query.limit,
      lookbackDays: req.query.lookbackDays ?? req.query.lookback_days,
      cooldownDays: req.query.cooldownDays ?? req.query.cooldown_days,
    });
    res.json({ success: true, ...result });
  } catch (err) {
    next(err);
  }
});

// POST /api/admin/estimates/second-look/approve — approve and send Second-Look
// emails for selected expired estimates (silently extends each quote 14 days,
// zero SMS, emails via estimate.second_look template). Hard-blocked (409) while
// GATE_ESTIMATE_SECOND_LOOK is off.
router.post('/second-look/approve', async (req, res, next) => {
  try {
    const { approveAndSendSecondLook } = require('../services/estimate-second-look');
    const performedBy = req.technician?.email || req.technician?.name || req.technicianId || 'admin';
    const result = await approveAndSendSecondLook({
      estimateIds: req.body?.estimateIds,
      performedBy,
      batchKey: req.body?.batchKey,
    });
    if (!result.ok) {
      return res.status(result.statusCode || 400).json({
        success: false,
        gateOff: Boolean(result.gateOff),
        error: result.error,
      });
    }
    res.json({ success: true, ...result });
  } catch (err) {
    next(err);
  }
});

// PUT /api/admin/estimates/:id — revise an existing estimate in place. Same
// body + server-authoritative pricing pipeline as create, but the row keeps
// its id/token/status/expiry/linkage so the link the customer already has
// starts showing the updated quote. Blocked once the estimate leaves the
// editable window (accepted/declined/expired/sending/price-locked/archived)
// and for commercial proposals (their editor is PUT /:id/proposal).
router.put('/:id', async (req, res, next) => {
  try {
    // dryRun runs every guard + the full pricing pipeline without writing, so
    // the builder can confirm a server reprice with the operator BEFORE the
    // edit publishes to the customer's live link.
    const dryRun = req.body?.dryRun === true;
    const { estimate, memberLinkageWarning, pricingFallbackReason } = await reviseAdminEstimate({
      estimateId: req.params.id,
      body: req.body,
      technicianId: req.technicianId,
      technician: req.technician,
      waiveSetupFeeAllowed: req.techRole === 'admin',
      dryRun,
    });
    if (!dryRun) {
      logger.info(`[estimates] Revised estimate ${estimate.id} in place (status ${estimate.status})`);
      // An operator revision IS the explicit price correction a pending
      // re-price waits for; reviseAdminEstimate lifts the marker it
      // observed inside its own locked write (a newer attempt stamped after
      // its pre-read keeps its guard — codex r2/r3 P1 on #3796).
      notifyPricingFallbackAfterCommit(estimate, pricingFallbackReason);
    }
    res.json({
      dryRun: dryRun || undefined,
      id: estimate.id,
      editVersion: estimateEditVersion(estimate),
      token: estimate.token,
      viewUrl: estimateViewUrl(estimate.token),
      status: estimate.status,
      monthlyTotal: estimate.monthly_total != null ? Number(estimate.monthly_total) : null,
      annualTotal: estimate.annual_total != null ? Number(estimate.annual_total) : null,
      onetimeTotal: estimate.onetime_total != null ? Number(estimate.onetime_total) : null,
      pricingAuthority: estimate.pricing_authority || null,
      pricingDrift: estimate.pricing_drift || null,
      // Unlinked-member guard (2026-08-10) — same contract and ADMIN-ONLY
      // scope as POST / (codex #3338 r23).
      memberLinkageWarning: req.techRole === 'admin' ? (memberLinkageWarning || null) : null,
      // The county-roll block as it stands AFTER this write (false once a
      // changed premise or `confirmAddress: true` cleared it), so the
      // builder drops its notice without a reload.
      addressUnverified: parseEstimateData(estimate.estimate_data)?.addressUnverified === true,
    });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// GET /api/admin/estimates/sold-by/options — the active W-2 technicians an admin can pick as
// "Sold by" (GATE_COMMISSION_SOLD_BY; 404 while the gate is off). Admin only: the path is not
// on the staff GET allowlist above.
router.get('/sold-by/options', async (req, res, next) => {
  try {
    if (!soldByLive()) return res.status(404).json({ error: 'Not found' });
    res.json({ technicians: await listSellerCandidates() });
  } catch (err) { next(err); }
});

// PUT /api/admin/estimates/:id/sold-by { technicianId | null } — an admin sets or clears who sold
// the estimate (GATE_COMMISSION_SOLD_BY; 404 while the gate is off). Admin only, like every
// estimate write. 409 once the customer accepts. Records who sold; pays and sends nothing.
router.put('/:id/sold-by', async (req, res, next) => {
  try {
    if (!soldByLive()) return res.status(404).json({ error: 'Not found' });
    if (!req.body || !Object.prototype.hasOwnProperty.call(req.body, 'technicianId')) {
      return res.status(400).json({ error: 'technicianId is required (a technician id, or null for no one).' });
    }
    const soldBy = await setEstimateSoldBy({
      estimateId: req.params.id,
      technicianId: req.body.technicianId,
      actorId: req.technicianId,
    });
    res.json({ success: true, soldBy: { technicianId: soldBy.sold_by_technician_id, source: soldBy.sold_by_source } });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// GET /api/admin/estimates/customer-spend/:customerId — what a linked customer
// already buys and what they pay PER APPLICATION today, so the builder can show
// it beside the quote being written. Read-only projection of the same shared
// loader the Agent Estimate lane and the membership snapshot use, so all three
// surfaces quote the same figure.
//
// ADMIN ONLY: this router is requireTechOrAdmin and the payload is per-service
// pricing — technicians get 403 rather than a price list (same reasoning as the
// edit-source customer block below). Fail-soft on a loader error: the builder
// treats an errored response as "no context" and simply renders no panel, which
// was the behavior before this endpoint existed.
router.get('/customer-spend/:customerId', async (req, res, next) => {
  try {
    if (req.techRole !== 'admin') return res.status(403).json({ error: 'Admin only' });
    const { loadCurrentServiceSpendContext } = require('../services/estimate-membership-context');
    const spend = await loadCurrentServiceSpendContext(db, req.params.customerId);
    res.json({
      currentServices: spend.currentServices,
      currentSpendPerVisitTotal: spend.currentSpendPerVisitTotal,
      currentTierLabel: spend.currentTierLabel,
      currentDiscountPct: spend.currentDiscountPct,
      existingServiceKeys: spend.existingServiceKeys,
    });
  } catch (err) { next(err); }
});

function operatorFirstVisitDiscountForEditSource(estData, techRole) {
  if (techRole !== 'admin') return null;
  const fvd = require('../services/estimate-first-visit-discount').normalizeFirstVisitDiscount(estData?.firstVisitDiscount);
  if (!fvd) return null;
  return { amount: fvd.amount, label: fvd.label, internalReason: fvd.internalReason || '' };
}

function operatorSetupFeeWaiverForEditSource(estData, techRole) {
  if (techRole !== 'admin') return null;
  if (estData?.move && typeof estData.move === 'object') return null;
  const adj = estData?.operatorPriceAdjustment;
  if (!adj || typeof adj !== 'object' || adj.waiveSetupFee !== true) return null;
  if (require('../services/returning-setup-fee-waiver').returningSetupFeeWaiverOf(estData)) return null;
  return { waived: true, internalReason: String(adj.internalReason || '').trim() };
}

// GET /api/admin/estimates/:id/edit-source — everything the estimate builder
// needs to reopen an existing estimate for in-place editing: the saved builder
// inputs + engine profile (when the estimate was authored in the builder), the
// live contact columns, and the same editability verdict the revise write
// enforces. `inputs` is null for rows created outside the builder (lead
// auto-send / agent drafts) — the client falls back to contact-only seeding.
router.get('/:id/edit-source', async (req, res, next) => {
  try {
    const estimate = await db('estimates').where({ id: req.params.id }).first();
    if (!estimate) return res.status(404).json({ error: 'Estimate not found' });
    const estData = parseEstimateData(estimate.estimate_data) || {};
    const block = estimateReviseBlock(estimate, estData);
    const inputs = estData.inputs && typeof estData.inputs === 'object' && !Array.isArray(estData.inputs)
      ? estData.inputs
      : null;
    const engineProfile = estData.engineRequest?.profile && typeof estData.engineRequest.profile === 'object'
      ? estData.engineRequest.profile
      : null;
    // The builder's Customer Lookup panel has exactly one linked-customer
    // visual (the existingCustomerMatch chip), and it renders from a live
    // customer object — without this block every opened estimate shows the
    // empty search state even when customer_id is set. Shape mirrors the
    // fields the chip and its setters read from the customer search results.
    // Best-effort: a lookup failure must not block opening the estimate.
    // ADMIN ONLY: this router is requireTechOrAdmin and the estimate lookup
    // is unscoped, so returning the payload to a technician token would leak
    // contact fields and office-only monthlyRate outside the customer APIs'
    // assignment gate (codex P1). Technicians get customer:null — the chip
    // simply doesn't render, which was the pre-PR behavior for everyone.
    let customer = null;
    if (estimate.customer_id && req.techRole === 'admin') {
      const c = await db('customers').where({ id: estimate.customer_id }).first().catch(() => null);
      if (c) {
        // hasActivePlan is the canonical membership verdict (admin-customers
        // hasMembership): sentinel tiers (One-Time/Commercial/…) are NOT
        // members even with a rate, and a rate-only member (null tier,
        // monthly_rate > 0) IS one — raw tier truthiness gets both wrong, so
        // the chip renders plan status from this boolean (codex P2 + P1 r4).
        // tier/monthlyRate stay raw for display.
        const { hasMembership } = require('./admin-customers');
        customer = {
          id: c.id,
          firstName: c.first_name || '',
          lastName: c.last_name || '',
          phone: c.phone || null,
          email: c.email || null,
          tier: c.waveguard_tier,
          monthlyRate: parseFloat(c.monthly_rate || 0),
          hasActivePlan: hasMembership(c),
        };
      }
    }
    res.json({
      id: estimate.id,
      status: estimate.status,
      editable: !block,
      editVersion: estimateEditVersion(estimate),
      blockReason: block ? block.message : null,
      customerId: estimate.customer_id,
      customerName: estimate.customer_name,
      customerPhone: estimate.customer_phone,
      customerEmail: estimate.customer_email,
      address: estimate.address,
      notes: estimate.notes,
      serviceInterest: estimate.service_interest,
      showOneTimeOption: !!estimate.show_one_time_option,
      // Good / Better / Best (GATE_ESTIMATE_OFFER_TIERS): the saved tier mark
      // and whether the stored result may carry one, so a reopened estimate
      // shows its checkbox and a revise keeps the mark without a regenerate.
      offerTiersRequested: estData?.offerTiersRequested === true,
      offerTiersAvailable: (() => {
        try {
          const OfferTiers = require('../services/estimate-offer-tiers');
          const { isCommercialEstimateData } = require('../services/estimate-delivery-options');
          // A marked row already on the pest plan (lawn parked at send or
          // removed by the customer) keeps its choice on reopen.
          return OfferTiers.offerTiersSaveEligibility({
            estData, commercial: isCommercialEstimateData(estData),
          }).eligible === true || OfferTiers.offerTiersMarkedPestOnlyState(estData);
        } catch (_) { return false; }
      })(),
      // Live estimator feature flags (GATE_CAGE_TWO_SIZES, GATE_PALM_PRICING_V2, etc.), read LIVE (never from the stored result).
      ...require('../config/feature-gates').lawnV2FeatureFlags(),
      billByInvoice: !!estimate.bill_by_invoice,
      satelliteUrl: estimate.satellite_url,
      propertyId: estimate.property_id || null,
      estimateGroupId: estimate.estimate_group_id || null,
      inputs,
      draftRequestedServices: require('../services/estimate-draft-requested-services').draftRequestedServicesFromEstimate(estimate, estData, inputs),
      result: inputs ? estData.result || null : null,
      engineRequest: inputs ? estData.engineRequest || null : null, exclusionStudio: await require('../services/exclusion-studio-snapshot').exclusionStudioForEditSource(estData, estimate.id), fieldFinding: await require('../services/field-finding-photo').fieldFindingForEditSource(estData),
      token: estimate.token,
      engineProfile,
      // The quote intake's county-roll verdict on this draft, so the builder
      // can offer the explicit confirmation the revise route honors
      // (`confirmAddress: true`) — without it staff could only clear the
      // block by changing the premise (pre-push audit P1 on #4667).
      // Moving PR B1: a new-home estimate reopens with its move, so the
      // builder previews with the setup fee waived (calculate moveEstimateId).
      moveEstimate: estData.move && typeof estData.move === 'object'
        ? { moveId: estData.move.moveId || null, moveOutDate: estData.move.moveOutDate || null, moveInDate: estData.move.moveInDate || null }
        : null,
      operatorFirstVisitDiscount: operatorFirstVisitDiscountForEditSource(estData, req.techRole),
      // Admin manual $99 setup-fee waiver (distinct from move & returning-customer
      // automatic waivers), so the builder reopens with its checkbox and reason seeded.
      operatorSetupFeeWaiver: operatorSetupFeeWaiverForEditSource(estData, req.techRole),
      addressUnverified: estData.addressUnverified === true
        ? {
          reason: String(estData.addressUnverifiedFlag?.reason || 'County records could not confirm this house number.').slice(0, 600),
          county: estData.addressUnverifiedFlag?.county || null,
          houseNumber: estData.addressUnverifiedFlag?.house_number || null,
          nearestNumbers: Array.isArray(estData.addressUnverifiedFlag?.nearest_numbers) ? estData.addressUnverifiedFlag.nearest_numbers.map(String).slice(0, 5) : [],
        }
        : null,
      customer,
    });
  } catch (err) { next(err); }
});

// GET /api/admin/estimates/:id/group — the multi-property group this estimate
// belongs to: every sibling (including the requested one) with the summary the
// builder's group strip renders. Ungrouped estimates return just themselves so
// the client needs no special case.
router.get('/:id/group', async (req, res, next) => {
  try {
    const estimate = await db('estimates').where({ id: req.params.id }).first();
    if (!estimate) return res.status(404).json({ error: 'Estimate not found' });
    const siblings = estimate.estimate_group_id
      ? await db('estimates')
        .where({ estimate_group_id: estimate.estimate_group_id })
        .whereNull('archived_at')
        .orderBy('created_at', 'asc')
      : [estimate];
    res.json({
      estimateGroupId: estimate.estimate_group_id || null,
      estimates: siblings.map((e) => ({
        id: e.id,
        status: e.status,
        address: e.address,
        propertyId: e.property_id || null,
        customerId: e.customer_id || null,
        customerName: e.customer_name,
        monthlyTotal: e.monthly_total != null ? Number(e.monthly_total) : null,
        annualTotal: e.annual_total != null ? Number(e.annual_total) : null,
        onetimeTotal: e.onetime_total != null ? Number(e.onetime_total) : null,
        waveguardTier: e.waveguard_tier || null,
        isCurrent: e.id === estimate.id,
      })),
    });
  } catch (err) { next(err); }
});

// GET /api/admin/estimates/:id/product-docs — catalog product labels & SDS picker
router.get('/:id/product-docs', productDocsHandler);
async function productDocsHandler(req, res, next) {
  try {
    const estimate = await db('estimates').where({ id: req.params.id }).first();
    if (!estimate) return res.status(404).json({ error: 'Estimate not found' });
    const { listCatalogProductDocs } = require('../services/estimate-product-docs');
    const payload = await listCatalogProductDocs(db, estimate);
    res.set('Cache-Control', 'private, no-store').json(payload);
  } catch (err) { next(err); }
}

// POST /api/admin/estimates/:id/send — send via SMS and/or email (immediate or scheduled)
router.get('/:id/send-preview', sendPreviewHandler);
async function sendPreviewHandler(req, res, next) {
  try {
    const estimate = await db('estimates').where({ id: req.params.id }).first();
    if (!estimate) return res.status(404).json({ error: 'Estimate not found' });
    const attachPdf = req.query?.attachPdf === 'true' || req.query?.attachPdf === '1';
    const preview = await buildEstimateSendPreview(estimate, { attachPdf });
    try {
      assertEstimateSendable(estimate, { palmCountCleared: true });
      await assertMoveEstimateSendable(db, estimate);
    } catch (err) {
      preview.blockReason = err.message;
      preview.requiresEngineReview = err.code === 'ENGINE_REVIEW_REQUIRED';
    }
    // The dialog asks for the typed palm count; it never blocks the preview.
    // The priced count lets it refuse a different number before an attempt.
    const satellitePalmCount = satellitePalmCountAwaitingSend(estimate);
    if (satellitePalmCount != null) preview.satellitePalmCount = satellitePalmCount;
    const onsiteOffer = await require('../services/onsite-assessment-treat-today').buildSendPreviewOffer(db, estimate);
    if (onsiteOffer) preview.onsiteAssessmentOffer = onsiteOffer;
    const yardFinding = await fieldFindingPub.buildYardFindingSendPreview(db, estimate);
    if (yardFinding) {
      preview.fieldFinding = yardFinding;
      if (yardFinding.marketingSmsBlockReason && !preview.smsBlockReason) preview.smsBlockReason = yardFinding.marketingSmsBlockReason;
    }
    res.set('Cache-Control', 'private, no-store').json(preview);
  } catch (err) { next(err); }
}

router.post('/:id/field-finding-photo', async (req, res, next) => {
  try {
    const outcome = await fieldFindingPub.updateFieldFindingPhotoSettings(db, req.params.id, {
      showPhotoToCustomer: req.body?.showPhotoToCustomer,
      observationKey: req.body?.observationKey,
      removePhoto: req.body?.removePhoto === true,
      expectedEditVersion: req.body?.expectedEditVersion || null,
      actor: req.technicianId || req.user?.id || 'admin',
    });
    if (!outcome.ok) return res.status(outcome.status || 400).json({ error: outcome.error, code: outcome.code });
    res.json(outcome);
  } catch (err) { next(err); }
});

router.post('/:id/send', sendEstimateHandler);
router.post('/:id/onsite-assessment-offer', async (req, res, next) => {
  try {
    const onsiteSvc = require('../services/onsite-assessment-treat-today');
    if (!onsiteSvc.isGateLive()) return res.status(404).json({ enabled: false });
    const estimate = await db('estimates').where({ id: req.params.id }).first();
    if (!estimate) return res.status(404).json({ error: 'Estimate not found' });
    const outcome = await onsiteSvc.setOnsiteAssessmentOffer(db, {
      estimate,
      enabled: req.body?.enabled === true,
      armedBy: req.technicianId || req.user?.id || 'admin',
    });
    if (!outcome.ok) return res.status(outcome.status || 409).json({ error: outcome.error, code: outcome.code });
    res.json(outcome);
  } catch (err) { next(err); }
});
function validateSendRequestBasics(sendMethod, attachPdf, attachServiceGuideKey, idempotencyKey) {
  if (!['sms', 'email', 'both'].includes(sendMethod)) return { status: 400, body: { error: 'Invalid sendMethod' } };
  if (attachPdf && attachServiceGuideKey) {
    return {
      status: 400,
      body: {
        error: 'Choose either the Estimate PDF or one Service Guide PDF on the first email (max 1 attachment).',
        code: 'MULTIPLE_FIRST_SEND_PDFS',
      },
    };
  }
  if (idempotencyKey && !/^[A-Za-z0-9_.:-]{1,120}$/.test(idempotencyKey)) {
    return { status: 400, body: { error: 'Invalid send attempt identifier' } };
  }
  return null;
}

async function sendEstimateHandler(req, res, next) {
  try {
    const estimate = await db('estimates').where({ id: req.params.id }).first();
    if (!estimate) return res.status(404).json({ error: 'Estimate not found' });

    const sendMethod = req.body?.sendMethod || 'both';
    const scheduledAt = req.body?.scheduledAt || null;
    const idempotencyKey = req.body?.idempotencyKey || req.body?.idempotency_key || req.body?.sendAttemptId || null;
    const engineReviewAcknowledged = req.body?.acknowledgeEngineReview === true;
    // The admin's own palm count from the aerial photo (satellite palm gate);
    // the gate reads only a whole number, anything else counts as not typed.
    const confirmedPalmCount = req.body?.confirmedPalmCount;
    const attachPdf = req.body?.attachPdf === true && sendMethod !== 'sms';
    const rawGuideKey = req.body?.attachServiceGuideKey;
    const attachServiceGuideKey = typeof rawGuideKey === 'string' ? rawGuideKey.trim() : '';
    const onsiteOfferBinding = require('../services/onsite-assessment-treat-today').offerSendBinding(req.body);
    const offerTreatToday = onsiteOfferBinding.length > 0;

    const basicErr = validateSendRequestBasics(sendMethod, attachPdf, attachServiceGuideKey, idempotencyKey);
    if (basicErr) return res.status(basicErr.status).json(basicErr.body);
    const { ccList, ccField, ccBinding } = assertValidEstimateSendCc({
      ccEmail: req.body?.ccEmail,
      ccEmails: req.body?.ccEmails,
      sendMethod,
      customerEmail: estimate.customer_email,
    });
    const parsedDocsBinding = parseProductDocsBinding(req.body?.productDocs);
    if (!parsedDocsBinding.ok) {
      return res.status(400).json({ error: parsedDocsBinding.error, code: 'INVALID_PRODUCT_DOCS' });
    }
    const bindingDocs = parsedDocsBinding.items;
    const { customSmsText, customSmsField, binding: customSmsBinding } = assertValidCustomEstimateSms(req.body, sendMethod, estimate);
    const attemptBinding = JSON.stringify([sendMethod, scheduledAt, req.body?.expectedEditVersion || null, req.body?.messageVersion || null, req.body?.groupVersions || null, ...(attachPdf ? [{ attachPdf: true }] : []), ...(attachServiceGuideKey ? [{ attachServiceGuideKey }] : []), ...(bindingDocs.length ? [{ productDocs: bindingDocs }] : []), ...onsiteOfferBinding, ...customSmsBinding, ...ccBinding]);
    const attempts = parseEstimateData(estimate.estimate_data)?.manualSendAttempts;
    const previousAttempt = (Array.isArray(attempts) ? attempts : []).find((entry) => entry.key === idempotencyKey);
    if (previousAttempt) {
      if (previousAttempt.binding !== attemptBinding) return res.status(409).json({ error: 'This send attempt belongs to a different reviewed request.' });
      // The scheduler can stop a stale offer before the attempt starts.
      // Its old queued receipt must not describe that terminal row as scheduled.
      if (!previousAttempt.result && !previousAttempt.startedAt && previousAttempt.scheduleResult
        && estimate.status === 'send_failed' && !estimate.scheduled_at) {
        return res.status(422).json({ success: false, sent: false, scheduled: false, replayed: true,
          code: 'SCHEDULED_SEND_FAILED', error: estimate.last_send_error || 'The scheduled estimate send failed. Review the estimate before scheduling a new attempt.' });
      }
      const receipt = previousAttempt.result || (!previousAttempt.startedAt && previousAttempt.scheduleResult);
      if (receipt) return res.status(receipt.sent || receipt.scheduled ? 200 : 422).json({ ...receipt, replayed: true });
      return res.status(409).json({ error: 'The earlier send may have reached a provider. Check its channel outcome before starting a new send.', code: 'SEND_OUTCOME_UNCERTAIN', channels: previousAttempt.channels || {} });
    }
    const productDocsResult = await resolveProductDocsForHandler(req.body?.productDocs, sendMethod, estimate.customer_email);
    if (!productDocsResult.ok) {
      return res.status(productDocsResult.status).json({ error: productDocsResult.error, code: productDocsResult.code });
    }
    const productDocs = productDocsResult.items;
    const guideSelection = await validateServiceGuideSelection(attachServiceGuideKey, sendMethod, estimate);
    if (!guideSelection.ok) {
      return res.status(guideSelection.status).json({ error: guideSelection.error, code: guideSelection.code });
    }
    if ((Array.isArray(attempts) ? attempts : []).some((entry) => entry.startedAt && !entry.result) && req.body?.acknowledgeUncertainSend !== true) {
      return res.status(409).json({ error: 'An earlier send has an uncertain outcome. Check delivery records before authorizing a deliberate resend.', code: 'SEND_OUTCOME_UNCERTAIN' });
    }
    if (req.body?.expectedEditVersion && req.body.expectedEditVersion !== estimateEditVersion(estimate)) {
      return res.status(409).json({ error: 'This saved estimate changed. Close this dialog and review the current version before sending.', code: 'ESTIMATE_REVIEW_STALE' });
    }
    let reviewedMessages = null;
    if (req.body?.messageVersion) {
      const preview = await buildEstimateSendPreview(estimate, { attachPdf });
      if (preview.messageVersion !== req.body.messageVersion) return res.status(409).json({ error: 'The delivery message changed. Close this dialog and review it again.', code: 'ESTIMATE_REVIEW_STALE' });
      reviewedMessages = preview.messages;
    }
    const onsiteOfferErr = await require('../services/onsite-assessment-treat-today').assertSendOfferEligible(db, {
      offerTreatToday, scheduledAt, estimate, estData: parseEstimateData(estimate.estimate_data),
    });
    if (onsiteOfferErr) return res.status(onsiteOfferErr.status).json(onsiteOfferErr.body);
    assertEstimateSendable(estimate, { engineReviewAcknowledged, confirmedPalmCount });
    await assertMoveEstimateSendable(db, estimate);
    // A typed satellite palm count passed on this pre-read row (it equals
    // confirmedPalmCount). Pin it (pre-push audit P1): the claims below check
    // it against the row they claim, and a schedule records it for the cron
    // leg to check again on the row it sends.
    const pinnedPalmCount = satellitePalmCountAwaitingSend(estimate);
    // An impossible US number refuses the WHOLE send (400, nothing leaves, no
    // claim taken) rather than letting the email go and the text fail at the
    // provider: a resend after the fix would deliver the email twice.
    if (sendMethod !== 'email') {
      const smsProblem = estimateSmsPhoneProblem(estimate);
      if (smsProblem) return res.status(400).json({ error: smsProblem, code: 'INVALID_SMS_PHONE' });
    }
    if (attachPdf && !String(estimate.customer_email || '').trim()) {
      return res.status(400).json({
        error: 'Estimate PDF copy requires a customer email address. Add an email or uncheck "Attach estimate PDF copy".',
        code: 'PDF_REQUIRES_EMAIL',
      });
    }

    if (scheduledAt) {
      const scheduledTime = new Date(scheduledAt);
      if (isNaN(scheduledTime.getTime())) {
        return res.status(400).json({ error: 'Invalid scheduledAt' });
      }
      if (scheduledTime <= new Date()) {
        return res.status(400).json({ error: 'scheduledAt must be in the future' });
      }
      const scheduleMessages = reviewedMessages || (await buildEstimateSendPreview(estimate, { attachPdf })).messages;
      const requestedChannels = sendMethod === 'both' ? ['sms', 'email'] : [sendMethod];
      const unavailableChannels = requestedChannels.filter((channel) => !scheduleMessages[channel]);
      if (unavailableChannels.length) {
        return res.status(422).json({ code: 'ESTIMATE_MESSAGE_UNAVAILABLE',
          error: `Cannot schedule: the ${unavailableChannels.join(' and ')} message is unavailable. Restore the template or choose an available channel.` });
      }
      // Grouped schedule: every active sibling must clear the pricing-
      // authority gate NOW, not when the cron's group claim refuses it
      // hours later with nobody watching (GH codex P2 on #3750) — and the
      // check is ATOMIC with the schedule write (GH codex P2 r5): the
      // sibling rows are locked FOR UPDATE under the group's advisory lock
      // inside the same transaction as the anchor's scheduling UPDATE, so a
      // concurrent revision that would stamp a sibling CLIENT_FALLBACK
      // either committed first (this schedule refuses it) or waits for this
      // commit (and is then refused by the scheduled-group guard in
      // admin-estimate-persistence assertNoFallbackRevisionInScheduledGroup).
      // The claim itself mirrors the immediate-send path below: the
      // assertEstimateSendable check above ran on a stale read, and writing
      // status='scheduled' unconditionally could clobber an in-flight
      // 'sending' row (its guarded sent-write then misses and the cron
      // re-sends — duplicate customer texts) or overwrite a concurrent
      // accept (money-bearing state lost, and the row re-enters the send
      // pipeline on a committed conversion).
      const scheduleResult = { success: true, scheduled: true, scheduledAt: scheduledTime.toISOString(), ...ccField };
      // A deliberate resend acknowledges only the uncertain attempts staff
      // reviewed now, not a later handoff that may fail before the cron runs.
      const acknowledgedUncertainAttemptKeys = req.body?.acknowledgeUncertainSend === true
        ? (Array.isArray(attempts) ? attempts : []).filter((entry) => entry.startedAt && !entry.result).map((entry) => entry.key)
        : [];
      const scheduleOutcome = await db.transaction(async (trx) => {
        if (estimate.estimate_group_id) {
          await trx.raw(
            'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
            ['estimate-group-send', String(estimate.estimate_group_id)],
          );
        }
        // Fixed holds are judged at the first scheduler tick the job can
        // reach, not the requested minute (GH codex P2 on #4309).
        const blockingSibling = await findGroupSiblingBlockingSend(estimate, { database: trx, forUpdate: true, sendAt: earliestScheduledDelivery(scheduledTime) });
        if (blockingSibling) return { blockingSibling };
        await assertReviewedEstimateGroup(trx, estimate, req.body?.groupVersions);
        const lockedRow = await trx('estimates').where({ id: estimate.id }).forUpdate().first();
        assertBidScheduleDate(lockedRow, scheduledTime);
        if (req.body?.expectedEditVersion && estimateEditVersion(lockedRow) !== req.body.expectedEditVersion) {
          return { stale: true };
        }
        // The typed palm count must match the row this schedule locks, not
        // only the pre-read (a revision may have landed in between).
        assertSatellitePalmCountTyped(lockedRow, { confirmedPalmCount });
        if (attachPdf && !normalizeProposal(lockedRow).enabled
          && !(await emailPdfCopy().deliveryPdfCopyDecision(lockedRow, trx, { attachPdf: true }))) {
          return { pdfUnavailable: true };
        }
        if (productDocs.length > 0 && !String(lockedRow?.customer_email || '').trim()) {
          return { productDocsRequiresEmail: true };
        }
        if (attachServiceGuideKey && !String(lockedRow?.customer_email || '').trim()) {
          return { serviceGuideRequiresEmail: true };
        }
        const lockedData = parseEstimateData(lockedRow?.estimate_data) || {};
        const priorAttempts = Array.isArray(lockedData.manualSendAttempts) ? lockedData.manualSendAttempts : [];
        const effectiveAttemptKey = scheduledAttemptKeyFor(idempotencyKey, {
          acknowledgedUncertainAttemptKeys, pinnedPalmCount, ccList, attachPdf, attachServiceGuideKey, productDocs, customSmsText, priorAttempts, scheduledAtIso: scheduledTime.toISOString(),
        });
        const receipt = effectiveAttemptKey ? {
          key: effectiveAttemptKey, binding: attemptBinding, scheduleResult, channels: {},
          scheduleReview: {
            scheduledAt: scheduledTime.toISOString(),
            reviewedMessages,
            reviewedOffer: req.body?.expectedEditVersion ? estimateOfferVersion(lockedRow) : null,
            reviewedGroupVersions: req.body?.groupVersions || null,
            acknowledgedUncertainAttemptKeys,
            confirmedPalmCount: pinnedPalmCount,
            ...(attachPdf ? { attachPdf: true } : {}),
            ...(attachServiceGuideKey ? { attachServiceGuideKey } : {}),
            ...(productDocs.length ? { productDocs } : {}),
            ...customSmsField,
            ...ccField,
          },
        } : null;
        const nextScheduleEstimateData = await fieldFindingPub.prepareYardFindingScheduleData(trx, lockedRow, { lockedData, priorAttempts, receipt, reviewedMessages, ccEmails: ccList, historyMax: DELIVERY_HISTORY_MAX, scheduledAtIso: scheduledTime.toISOString() });
        await require('../services/member-free-wasp-usage').assertMemberFreeWaspRowsInTrx(trx, [lockedRow]);
        const claimed = await trx('estimates')
          .where({ id: estimate.id })
          // Same observed-membership pin as the immediate claim (GH codex
          // P1 r8): the sibling preflight above judged THIS group's rows —
          // a move to another group since the read must lose the race.
          .where({ estimate_group_id: estimate.estimate_group_id || null })
          .whereNull('price_locked_at')
          // Archived rows can never re-enter the send pipeline (codex P0,
          // PR #3304): a stale scheduling request racing an invalidation
          // must not restore status='scheduled' on the archived draft.
          .whereNull('archived_at')
          .whereNotIn('status', ['sending', 'accepted', 'declined', 'expired'])
          // A clarify hold stamped between assertEstimateSendable's pre-read
          // and this claim loses the race here (codex r13 P2 on #3804): the
          // immediate path re-asserts the hold inside sendEstimateNow, but a
          // scheduled row would otherwise report "scheduled" and the cron
          // would only refuse it later, with nothing unscheduling it if the
          // reply's own unschedule ran while the row was still a draft.
          .whereRaw(REPRICE_PENDING_ABSENT_SQL)
          // …and the county-roll address block (codex #4667 r27 P1): a
          // warning stamped between the pre-read and this claim must not
          // move the row to 'scheduled' for the cron to refuse later.
          .whereRaw(ADDRESS_UNVERIFIED_ABSENT_SQL)
          // Same pricing-authority re-assertion as the immediate-send claim
          // (pre-push codex P1): a revision stamping CLIENT_FALLBACK between
          // the pre-read check and this UPDATE must lose the race with a 409
          // here, not report "scheduled" and have the cron burn retries.
          .modify((q) => {
            if (gatedSendAuthorityPredicateApplies()) q.whereRaw(GATED_SEND_AUTHORITY_SQL);
          })
          .update({
            status: 'scheduled',
            scheduled_at: scheduledTime,
            send_method: sendMethod,
            expires_at: estimateExpiresAt(() => scheduledTime, lockedRow),
            scheduled_send_attempts: 0,
            last_send_error: null, ...(nextScheduleEstimateData ? { estimate_data: nextScheduleEstimateData } : {}),
            updated_at: trx.fn.now(),
          });
        return { claimed };
      });
      if (scheduleOutcome.stale) return res.status(409).json({ error: 'The saved estimate changed before scheduling. Review the current offer.', code: 'ESTIMATE_REVIEW_STALE' });
      if (scheduleOutcome.pdfUnavailable) {
        return res.status(422).json({
          code: 'ESTIMATE_PDF_FAILED',
          error: 'Could not attach the estimate PDF copy (this estimate may be in a multi-property group or PDF generation is disabled). Uncheck "Attach estimate PDF copy".',
        });
      }
      if (scheduleOutcome.productDocsRequiresEmail) {
        return res.status(400).json({
          code: 'PRODUCT_DOCS_REQUIRES_EMAIL',
          error: 'Product label and SDS attachments require sending an email to a saved customer email address.',
        });
      }
      if (scheduleOutcome.serviceGuideRequiresEmail) {
        return res.status(400).json({ code: 'SERVICE_GUIDE_REQUIRES_EMAIL', error: 'Service Guide PDF attachment requires sending an email to a saved customer email address.' });
      }
      if (scheduleOutcome.blockingSibling) {
        const { blockingSibling } = scheduleOutcome;
        return res.status(blockingSibling.statusCode).json({
          error: blockingSiblingMessage(blockingSibling, 'scheduling this group (the scheduled send publishes every property together)'),
          code: blockingSibling.code,
          siblingEstimateId: blockingSibling.sibling.id,
        });
      }
      const scheduledClaim = scheduleOutcome.claimed;
      if (!scheduledClaim) {
        return res.status(409).json({
          error: 'This estimate is mid-send, already accepted, locked, held for a re-price, or its address is unconfirmed — refresh and retry.',
        });
      }
      return res.json(scheduleResult);
    }

    // Send immediately. Claim the row as `sending` first so a concurrent
    // proposal save (PUT /:id/proposal rejects `sending`) can't slip new
    // totals/PDF between this send's render and its sent-write — the
    // immediate-send save/send race the prior fresh-read could not fully close.
    // The scheduled-send cron and lead-auto-send already pre-claim before
    // calling sendEstimateNow, so the claim happens here only for immediate
    // sends. A crashed immediate send is recovered by the stale-claim sweep.
    // Grouped estimates claim their anchor INSIDE the group advisory lock
    // (codex #3248 r4): pre-claiming here let two concurrent sends of
    // different members each mark their own row 'sending' before either
    // took the lock — both then saw the other mid-send and both aborted,
    // delivering nothing. Ungrouped sends keep the standalone claim.
    if (!estimate.estimate_group_id) {
      const { acquireEstimateSendScopeLocks } = require('../services/estimator-engine/call-estimate-auto-send');
      const runClaim = (fn) => (typeof db.transaction === 'function' ? db.transaction(fn) : fn(db));
      const claimed = await runClaim(async (trx) => {
        await acquireEstimateSendScopeLocks(trx, estimate, parseEstimateData(estimate.estimate_data));
        return trx('estimates')
          .where({ id: estimate.id })
          // Claim ONLY the membership this send observed (GH codex P1 r8): a
          // SERVER revision grouping this row between the read above and this
          // claim would otherwise hand sendEstimateNow a stale ungrouped
          // object that skips the group claim while the public link renders
          // every viewable sibling — a fallback sibling included. Zero rows →
          // 409, the refreshed retry runs the grouped path.
          .whereNull('estimate_group_id')
          .whereNull('price_locked_at')
          // An ARCHIVED row is never claimable for send (codex P0, PR
          // #3304): linkage invalidation archives stale wrong-lead drafts
          // atomically, and a send that read the row earlier must not
          // deliver the old recipient's content after that commit.
          .whereNull('archived_at')
          .whereNotIn('status', ['sending', 'accepted', 'declined', 'expired'])
          // Re-assert the pricing-authority gate ON the claim (pre-push codex
          // P0): assertEstimateSendable checked the pre-read row, and a revision
          // committing CLIENT_FALLBACK between that check and this claim must
          // lose the race — a zero-row claim 409s, and the refreshed retry
          // meets the gate's own message.
          .modify((q) => {
            if (gatedSendAuthorityPredicateApplies()) q.whereRaw(GATED_SEND_AUTHORITY_SQL);
            if (req.body?.expectedEditVersion || pinnedPalmCount != null) {
              // CAS the snapshot observed before this claim. The later delivery
              // verdict also compares content; this pin stops two reviewed
              // clicks that both pre-read the same sent/draft row from winning
              // sequentially after the first handoff completes. A typed
              // satellite palm count was checked on this same snapshot, so a
              // revision that moves the priced count loses the claim too.
              q.where('status', estimate.status)
                .whereRaw("COALESCE(estimate_data, '{}'::jsonb) = ?::jsonb", [JSON.stringify(parseEstimateData(estimate.estimate_data) || {})]);
            }
            if (idempotencyKey) q.whereRaw("NOT (COALESCE(estimate_data->'manualSendAttempts', '[]'::jsonb) @> ?::jsonb)", [JSON.stringify([{ key: idempotencyKey }])]);
            // The county-roll address block is reasserted IN the claim: a
            // flagged /calculate that refreshed the draft after the
            // request-time read must not be sent by a caller that omitted
            // expectedEditVersion (codex #4667 r13 P1).
            q.whereRaw(ADDRESS_UNVERIFIED_ABSENT_SQL);
          })
          .update({ status: 'sending', updated_at: trx.fn.now() });
      });
      if (!claimed) {
        return res.status(409).json({
          error: 'This estimate is being sent or is locked right now. Wait a moment and retry.',
        });
      }
    }
    // Grouped sends claim inside the group lock; claimState.anchorClaimed
    // records whether THIS request won it, so a losing request never resets
    // a concurrent winner's in-flight claim (codex #3248 r5).
    const claimState = { anchorClaimed: !estimate.estimate_group_id };
    const releaseSendClaim = (failed = false, { restoreUpdatedAt = false } = {}) => (claimState.anchorClaimed
      ? db('estimates')
        .where({ id: estimate.id, status: 'sending' })
        .update({ status: failed && idempotencyKey && estimate.status === 'scheduled' ? 'send_failed' : estimate.status,
          ...(failed && idempotencyKey && estimate.status === 'scheduled' ? { scheduled_at: null } : {}),
          updated_at: restoreUpdatedAt && estimate.updated_at ? estimate.updated_at : db.fn.now() })
        .catch((e) => logger.warn(`[admin-estimates] failed to release send claim for estimate ${estimate.id}: ${e.message}`))
      : Promise.resolve());

    let result;
    try {
      result = await sendEstimateNow(
        estimate.estimate_group_id ? estimate : { ...estimate, status: 'sending' },
        sendMethod,
        {
          idempotencyKey, engineReviewAcknowledged, confirmedPalmCount, claimState,
          manualAttempt: idempotencyKey ? { key: idempotencyKey, binding: attemptBinding } : null,
          reviewedMessages,
          reviewedOffer: req.body?.expectedEditVersion ? estimateOfferVersion(estimate) : null,
          reviewedEditVersion: req.body?.expectedEditVersion || null,
          reviewedGroupVersions: req.body?.groupVersions || null,
          ...(attachPdf ? { attachPdf: true } : {}),
          ...(attachServiceGuideKey ? { attachServiceGuideKey } : {}),
          ...(productDocs.length ? { productDocs } : {}),
          ...customSmsField,
          ...ccField,
        },
      );
    } catch (e) {
      const preDispatchCleanAbort = ['ESTIMATE_PDF_FAILED', 'PDF_REQUIRES_EMAIL', 'SERVICE_GUIDE_PDF_FAILED', 'SERVICE_GUIDE_DISABLED', 'SERVICE_GUIDE_REQUIRES_EMAIL', 'INVALID_SERVICE_GUIDE', 'ESTIMATE_PRODUCT_DOCS_FAILED', 'PRODUCT_DOCS_DISABLED', 'PRODUCT_DOCS_REQUIRES_EMAIL', 'INVALID_PRODUCT_DOCS'].includes(e?.code);
      await releaseSendClaim(!preDispatchCleanAbort && e?.statusCode !== 422, { restoreUpdatedAt: preDispatchCleanAbort });
      throw e;
    }
    if (!result.sent) {
      // Known failures restore the editable prior state. An uncertain
      // immediate attempt cancels an old schedule until staff review it.
      await releaseSendClaim(result.uncertain === true);
      return res.status(422).json({
        success: false,
        error: 'Estimate was not sent on any requested channel',
        channels: result.channels,
      });
    }
    const onsitePost = await require('../services/onsite-assessment-treat-today').applyPostSendOffer(db, {
      offerTreatToday, estimate, armedBy: req.technicianId || req.user?.id || 'admin',
    });
    res.json({ success: true, ...result, ...onsitePost });
  } catch (err) {
    // err.code rides along so the client can distinguish the engine-review
    // gate (ENGINE_REVIEW_REQUIRED → confirm-and-retry) from other 4xx.
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
    next(err);
  }
}

// The estimate page's Send dialog and its preview without an HTTP request: the Intelligence
// Bar's send_estimate tool (owner 2026-11-24) runs the SAME two handlers, so the bar and the
// dialog read the same preview and send through the same claim, attempt record, review pins and
// pricing-authority gate. Each runs its handler with the only request fields it reads
// (params.id, body) and resolves the reply it would send: { status, json }. An error the
// handler passes to next() rejects. The route's own wiring above is unchanged.
function runEstimateHandler(handler, req) {
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      set() { return this; },
      json(json) { resolve({ status: this.statusCode, json }); return this; },
    };
    handler(req, res, reject).catch(reject);
  });
}
const sendEstimateFromBar = ({ estimateId, body }) => runEstimateHandler(sendEstimateHandler, { params: { id: estimateId }, body });
const estimateSendPreviewForBar = ({ estimateId }) => runEstimateHandler(sendPreviewHandler, { params: { id: estimateId }, body: {} });

// Send-time "lead with one service" (GATE_ESTIMATE_LEAD_SERVICE_SEND).
// Scope, all deliberate: NEW residential customers only (no membership
// evidence — a member's combined tier is theirs to keep), ungrouped, not a
// proposal, EXACTLY two recurring lines with the non-lead one REMOVABLE per
// the opt-out resolver (one atomic park — never a partial multi-step mix).
// Lead = the estimator's first selected recurring service (engineRequest
// order, else section order). Every other removable line goes through the
// shared applyServiceMixChange rail as actor 'staff' — dry run, then commit
// bound to that preview — so the parked lines re-enter the plan through the
// customer's own "Add it" tap on the page. Returns the fresh row (or the
// input row untouched when nothing applied).
// `leadShapeRef` (from sendEstimateNow) receives the parked key the moment
// the commit lands — before any post-commit step can fail — so compensation
// never depends on this function returning normally.
async function applyLeadServiceForSend(estimate, { leadShapeRef = null, preserveReviewedOffer = false } = {}) {
  const untouched = { estimate, parkedKey: null };
  let parkedKey = null;
  const featureGates = require('../config/feature-gates');
  try {
    if (!estimate) return untouched;
    // Pending / structural restoration runs BEFORE any gate exit: a kill
    // switch flipped after an undelivered park must never let the next send
    // go out on the reduced totals (pre-push codex P0). Only NEW parking is
    // gated, below.
    const pendingRow = await db('estimates').where({ id: estimate.id }).first();
    if (!pendingRow) return untouched;
    let pendingData = {};
    try { pendingData = typeof pendingRow.estimate_data === 'string' ? JSON.parse(pendingRow.estimate_data) : (pendingRow.estimate_data || {}); }
    catch { pendingData = {}; }
    const OptOut = require('../services/estimate-service-opt-out');
    {
      const parkedEvent = OptOut.staffOfferedEvents(pendingData || {})[0] || null;
      const witnessedParkId = pendingData?.leadServiceHandoffParkId || null;
      const unwitnessed = parkedEvent
        && !(parkedEvent.parkId ? witnessedParkId === parkedEvent.parkId : Boolean(pendingData?.leadServiceHandoffAt));
      // AMBIGUOUS: a provider handoff was ATTEMPTED for this very park (the
      // pre-handoff intent stamp) but no witness landed — the customer may
      // already hold the reduced quote, so it is neither restored nor
      // resent; the send aborts and the office reviews (pre-push codex P1).
      const attempt = pendingData?.leadServiceHandoffAttempt || null;
      // A bound revert marker is CONFIRMED no-handoff (the wrapper writes it
      // only after every channel failed and compensation failed): it wins
      // over the attempt stamp, so a transient restore failure retries
      // instead of stranding the estimate in review (GH codex r9 P1).
      const boundMarker = pendingData?.leadServiceRevertPending || null;
      const markerBound = boundMarker && parkedEvent && boundMarker.serviceKey === parkedEvent.serviceKey
        && (!boundMarker.parkId || boundMarker.parkId === parkedEvent.parkId);
      if (!markerBound && unwitnessed && attempt && parkedEvent.parkId && attempt.parkId === parkedEvent.parkId) {
        await pageOfficeAmbiguousPark(estimate, parkedEvent.serviceKey).catch(() => {});
        const abort = new Error('This estimate needs a review: an earlier send may have delivered a single-service quote whose delivery could not be confirmed. Nothing was sent.');
        abort.statusCode = 409;
        abort.leadServiceAbort = true;
        throw abort;
      }
      const structuralPending = unwitnessed ? parkedEvent.serviceKey : null;
      // The marker is bound to its park: a customer who restored the offer
      // from the delivered link and then deliberately removed the same
      // service has superseded the park, and the retry must not restore
      // over that choice (GH codex r7 P2). A superseded marker is cleared.
      const marker = pendingData?.leadServiceRevertPending || null;
      let markerKey = marker?.serviceKey ? String(marker.serviceKey) : null;
      if (markerKey && marker.parkId
        && !(parkedEvent && parkedEvent.serviceKey === markerKey && parkedEvent.parkId === marker.parkId)) {
        await clearLeadServiceRevertPending(estimate.id);
        markerKey = null;
      }
      const pendingKey = markerKey || structuralPending;
      if (pendingKey) {
        const restored = await revertLeadServiceForSend(estimate.id, pendingKey, marker?.parkId || parkedEvent?.parkId || null);
        if (!restored) {
          const abort = new Error('This estimate is waiting on a review: an earlier undelivered send left an add-on offer unrestored. Nothing was sent.');
          abort.statusCode = 409;
          abort.leadServiceAbort = true;
          throw abort;
        }
        try {
          await clearLeadServiceRevertPending(estimate.id);
        } catch (err) {
          const abort = new Error(`Could not clear the add-on review marker (${err.message}). Nothing was sent.`);
          abort.statusCode = 503;
          abort.leadServiceAbort = true;
          throw abort;
        }
        const restoredRow = await db('estimates').where({ id: estimate.id }).first();
        if (!restoredRow) {
          const abort = new Error('Estimate disappeared while restoring an add-on offer. Nothing was sent.');
          abort.statusCode = 409;
          abort.leadServiceAbort = true;
          throw abort;
        }
        return { estimate: { ...restoredRow, status: estimate.status }, parkedKey: null };
      }
    }
    // An explicit staff review commits to the saved bundle. Automated sends
    // retain the existing lead-first rail; manual review never silently parks
    // a service after the operator has approved that bundle and its price.
    if (preserveReviewedOffer) return untouched;
    // NEW parking is gated (strict opt-in, needs opt-out + add).
    if (!featureGates.isEnabled('estimateLeadServiceSend')) return untouched;
    if (!featureGates.isEnabled('estimateServiceOptOut') || !featureGates.isEnabled('estimateServiceAdd')) return untouched;
    if (estimate.estimate_group_id || estimate.price_locked_at) return untouched;
    // Frozen restart quotes (plan_restart) carry the cancellation-time
    // families verbatim and accept validates that array — never reshape
    // them (GH codex r5 P1).
    if (String(estimate.source || '') === 'plan_restart') return untouched;
    // The category COLUMN is the scope — never default a missing one to
    // residential (same fail-closed rule as the add resolver).
    if (String(estimate.category || '').toUpperCase() !== 'RESIDENTIAL') return untouched;
    // The caller's object predates its own send claim (the route stamps
    // status='sending' + updated_at before calling in), and the rail's CAS
    // compares updated_at to the millisecond — a stale version would 409
    // every commit and silently send the full bundle (pre-push codex P1).
    // Work from the row as it is NOW; keep only the caller's in-flight status.
    const claimedRow = await db('estimates').where({ id: estimate.id }).first();
    if (!claimedRow || claimedRow.archived_at || claimedRow.price_locked_at) return untouched;
    // Scope re-applied to the row as it is NOW: a grouping or category change
    // between the route's read and the claim must not park one member of a
    // multi-property group (pre-push codex P1).
    if (claimedRow.estimate_group_id) return untouched;
    if (String(claimedRow.category || '').toUpperCase() !== 'RESIDENTIAL') return untouched;
    let current = { ...claimedRow, status: estimate.status };
    let estData = {};
    try { estData = typeof current.estimate_data === 'string' ? JSON.parse(current.estimate_data) : (current.estimate_data || {}); }
    catch { return untouched; }
    // Frozen restart quote, re-checked on the claimed row (source column or
    // the planRestart blob flag the public page keys on).
    if (String(claimedRow.source || '') === 'plan_restart' || estData?.planRestart === true) return untouched;
    // A pending revert from an earlier undelivered send is retried BEFORE
    // anything else; if it still fails the send aborts (the office was
    // paged when the marker was written). Success clears the marker and the
    // restored full bundle goes out (pre-push codex P1).
    if (estData?.serviceOptOut) return untouched; // already shaped once — never re-park on a resend
    // Member exclusion (security-critical, AGENTS.md): the ONE shared
    // evidence reader (snapshot flag, priors in any carrier, recurring flag
    // in any replay shape) PLUS a live active-plan check that fails CLOSED
    // (a lookup error keeps the full bundle). A member's combined tier is
    // theirs to keep.
    if (OptOut.memberEvidenceInEstimateData(estData)) return untouched;
    if (current.customer_id) {
      const { isActivePlanCustomer } = require('../services/waveguard-existing-services');
      let activeMember = true;
      // strict: a failed read THROWS (read as "member", i.e. never parked)
      // instead of the helper's default "no plan" (GH codex r9 P1).
      try { activeMember = await isActivePlanCustomer(db, current.customer_id, { strict: true }); } catch (_) { activeMember = true; }
      if (activeMember) return untouched;
    }
    const estimatePublic = require('./estimate-public');
    const bundle = await estimatePublic.buildPricingBundle(current).catch(() => null);
    const sections = Array.isArray(bundle?.services) ? bundle.services : [];
    const removable = OptOut.serviceOptOutRemovableKeys(estData, sections, current.waveguard_tier);
    if (removable.size < 1) return untouched;
    const recurringKeys = sections.filter((s) => s && s.isRecurring === true).map((s) => String(s.key || ''));
    // EXACTLY two recurring lines: one lead, one parked. A three-line
    // estimate would need a multi-step park that can refuse midway and send
    // a partial mix — neither the full bundle nor the single-service quote
    // (pre-push codex P0). Those go out as the full bundle, as today.
    if (recurringKeys.length !== 2) return untouched;
    // Lead: first selected recurring token in the estimator's own order —
    // the ONLY lead provenance. v1 estimator shapes (engineInputs, no
    // engineRequest) carry no selection order, and the renderer's section
    // order is not a substitute: the legacy mapper lists Lawn before Pest,
    // so falling back to it sent a pest-led Pest + Lawn quote as Lawn-only
    // (GH codex r9 P1). No provable lead = the full bundle goes out.
    const tokenToKey = Object.fromEntries(Object.entries(OptOut.SERVICE_OPT_OUT_KEYS)
      .flatMap(([key, spec]) => spec.selected.map((t) => [t, key])));
    const selectedOrder = (Array.isArray(estData.engineRequest?.selectedServices) ? estData.engineRequest.selectedServices : [])
      .map((t) => tokenToKey[String(t).toUpperCase()]).filter(Boolean);
    // Good / Better / Best: an estimate the office marked for tiers leads
    // with PEST whatever the selection order (the tool lists lawn first), so
    // lawn is the parked line and the customer lands on the pest plan with
    // Best one tap away. Parking pest instead would leave a lawn-only quote
    // and no picker.
    const OfferTiersForSend = require('../services/estimate-offer-tiers');
    const leadKey = OfferTiersForSend.offerTiersGateLive()
      && OfferTiersForSend.optOutRailGateLive()
      && OfferTiersForSend.offerTiersRequested(estData)
      && recurringKeys.includes('pest_control')
      ? 'pest_control'
      : selectedOrder.find((k) => recurringKeys.includes(k));
    if (!leadKey) return untouched;
    const toPark = recurringKeys.filter((k) => k !== leadKey && removable.has(k));
    if (toPark.length !== 1) return untouched;

    for (const serviceKey of toPark) {
      // The rail's own resolver re-runs on every step (removability shrinks
      // as lines leave — the last recurring line is never removable).
      const preview = await estimatePublic.applyServiceMixChange({
        estimate: cloneEstimateRow(current), body: { serviceKey, included: false, dryRun: true }, actor: 'staff',
      });
      if (preview.status !== 200 || !preview.body?.previewBasis) {
        logger.info(`[admin-estimates] lead-service send: ${serviceKey} not parked on estimate ${estimate.id} (${preview.body?.error || preview.status})`);
        continue;
      }
      const commit = await estimatePublic.applyServiceMixChange({
        estimate: cloneEstimateRow(current), body: { serviceKey, included: false, previewBasis: preview.body.previewBasis }, actor: 'staff',
      });
      if (commit.status !== 200) {
        logger.warn(`[admin-estimates] lead-service send: commit for ${serviceKey} refused on estimate ${estimate.id} (${commit.body?.error || commit.status})`);
        continue;
      }
      parkedKey = serviceKey;
      if (leadShapeRef) {
        leadShapeRef.parkedKey = serviceKey;
        leadShapeRef.parkId = commit.body?.parkId || null;
      }
      // The park is COMMITTED. From here every failure must surface — a
      // swallowed reread would deliver full-bundle in-memory content over a
      // parked row and lose the key compensation needs (pre-push codex P1).
      const fresh = await db('estimates').where({ id: estimate.id }).first();
      if (!fresh) throw new Error('post-park reread found no row');
      // Keep the caller's in-flight status (the route-level 'sending' claim)
      // while taking every parked total from the row.
      current = { ...fresh, status: estimate.status };
    }
    return parkedKey ? { estimate: current, parkedKey } : untouched;
  } catch (err) {
    if (err && err.leadServiceAbort) throw err;
    if (parkedKey) {
      // Post-commit failure: abort the send (the wrapper compensates through
      // leadShapeRef, the route releases its claim on the throw).
      const abort = new Error(`lead-service send: ${err.message}`);
      abort.statusCode = 503;
      abort.leadServiceParkedKey = parkedKey;
      throw abort;
    }
    logger.warn(`[admin-estimates] lead-service send skipped for estimate ${estimate?.id}: ${err.message}`);
    return untouched;
  }
}

// The rail parses estimate_data and PRUNES the parsed carriers in place; when
// Postgres hands the JSONB column back as an object, that object IS the row's
// carrier, so a dry run would mutate the row the commit then re-reads —
// "service_not_removable" on every commit (GH codex r3 P1). Every rail call
// gets its own deep copy of the row.
function cloneEstimateRow(row) {
  if (!row || typeof row !== 'object') return row;
  const copy = { ...row };
  if (row.estimate_data && typeof row.estimate_data === 'object') {
    copy.estimate_data = JSON.parse(JSON.stringify(row.estimate_data));
  }
  return copy;
}

// Pre-handoff INTENT stamp for a park: written before the first provider
// call so a witness write that fails after a real handoff (then a crash
// before finalization) leaves an unambiguous "attempted" trace — the next
// send treats that park as ambiguous (abort + office review) instead of
// restoring a quote the customer may already hold (pre-push codex P1). If
// this stamp itself cannot be written, the send aborts BEFORE any provider
// call and the wrapper's compensation restores the park.
async function stampLeadHandoffAttempt(estimate, options) {
  const ref = options?.leadShapeRef;
  if (!ref || !ref.parkedKey) return;
  await db('estimates')
    .where({ id: estimate.id })
    .update({
      estimate_data: db.raw(
        "jsonb_set(COALESCE(estimate_data, '{}'::jsonb), '{leadServiceHandoffAttempt}', ?::jsonb)",
        [JSON.stringify({ parkId: String(ref.parkId || ''), at: new Date().toISOString() })],
      ),
    });
}

async function pageOfficeAmbiguousPark(estimate, serviceKey) {
  const NotificationService = require('../services/notification-service');
  await NotificationService.notifyAdmin(
    'estimate',
    `Estimate needs review: ${estimate.customer_name || 'customer'} — delivery of a single-service quote unconfirmed`,
    'A send may have delivered the single-service quote but its handoff could not be recorded. Confirm what the customer received before resending.',
    { link: `/admin/estimates?estimateId=${estimate.id}`, metadata: { estimateId: estimate.id, customerId: estimate.customer_id || null, serviceKey }, bell: true },
  );
}

// DURABLE per-park handoff witness, written the moment a provider accepted a
// message — inside the provider branch, before the next channel leg starts —
// so a termination between the SMS and email legs can never leave a
// delivered single-service quote looking undelivered (GH codex r5/r6 P1).
// Idempotent per send; a failure is logged loudly and the later
// firstDeliveredAt stamp remains the fallback witness.
async function stampLeadHandoffWitness(estimate, options) {
  const ref = options?.leadShapeRef;
  if (!ref || !ref.parkedKey) return;
  ref.delivered = true;
  if (ref.witnessStamped) return;
  // Three attempts; a persistent failure is logged loudly and the pre-handoff
  // intent stamp keeps the park classified as ambiguous, never undelivered.
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const n = await db('estimates')
        .where({ id: estimate.id })
        .update({
          estimate_data: db.raw(
            "jsonb_set(jsonb_set(COALESCE(estimate_data, '{}'::jsonb), '{leadServiceHandoffAt}', to_jsonb(?::text)), '{leadServiceHandoffParkId}', to_jsonb(?::text))",
            [new Date().toISOString(), String(ref.parkId || '')],
          ),
        });
      if (!n) throw new Error('zero rows updated');
      ref.witnessStamped = true;
      return;
    } catch (err) {
      logger.error(`[admin-estimates] lead-service handoff witness attempt ${attempt} failed for estimate ${estimate.id}: ${err.message}`);
    }
  }
}

// Compensation for a send that delivered on NO channel: the parked line is
// restored through the same rail (actor 'staff', dry run → commit), against
// the row as it is now. Runs after the delivery claim is released.
async function revertLeadServiceForSend(estimateId, serviceKey, parkId = null) {
  try {
    const row = await db('estimates').where({ id: estimateId }).first();
    if (!row || row.archived_at || row.price_locked_at) return false;
    // Idempotent: the line may already be back — the customer restored it in
    // the park-to-claim gap, or an earlier attempt restored it and stopped
    // before clearing the marker. The estimate's own event log is the proof;
    // restoring again would refuse forever (pre-push codex P1).
    let parsed = {};
    try { parsed = typeof row.estimate_data === 'string' ? JSON.parse(row.estimate_data) : (row.estimate_data || {}); }
    catch { parsed = {}; }
    const { currentlyOptedOutKeys, staffOfferedEvents } = require('../services/estimate-service-opt-out');
    if (!currentlyOptedOutKeys(parsed).includes(serviceKey)) {
      logger.info(`[admin-estimates] lead-service revert: ${serviceKey} already on estimate ${estimateId}; nothing to restore`);
      return true;
    }
    // Bound to the park it compensates, on the row as it is NOW: a customer
    // who restored the offer from the delivered link and then removed the
    // same service deliberately has superseded the park, and the line being
    // opted out is no longer ours to restore (GH codex r9 P2 — the deferred
    // marker retry already binds this way; the immediate path must too).
    if (parkId) {
      const latestStaffPark = staffOfferedEvents(parsed).find((e) => e.serviceKey === serviceKey);
      if (!latestStaffPark || latestStaffPark.parkId !== parkId) {
        logger.info(`[admin-estimates] lead-service revert: park ${parkId} for ${serviceKey} on estimate ${estimateId} was superseded by a later change; nothing to restore`);
        return true;
      }
    }
    const estimatePublic = require('./estimate-public');
    const preview = await estimatePublic.applyServiceMixChange({
      estimate: cloneEstimateRow(row), body: { serviceKey, included: true, dryRun: true }, actor: 'staff',
    });
    if (preview.status !== 200 || !preview.body?.previewBasis) {
      logger.warn(`[admin-estimates] lead-service revert: preview refused for ${serviceKey} on estimate ${estimateId} (${preview.body?.error || preview.status})`);
      return false;
    }
    const commit = await estimatePublic.applyServiceMixChange({
      estimate: cloneEstimateRow(row), body: { serviceKey, included: true, previewBasis: preview.body.previewBasis }, actor: 'staff',
    });
    if (commit.status !== 200) {
      logger.warn(`[admin-estimates] lead-service revert: commit refused for ${serviceKey} on estimate ${estimateId} (${commit.body?.error || commit.status})`);
      return false;
    }
    logger.info(`[admin-estimates] lead-service revert: ${serviceKey} restored on estimate ${estimateId} after an undelivered send`);
    return true;
  } catch (err) {
    logger.warn(`[admin-estimates] lead-service revert failed for estimate ${estimateId}: ${err.message}`);
    return false;
  }
}

// Shared send logic — used by both immediate send and scheduled cron
// Multi-property group pre-flight (codex #3244 r1). Publishing the group makes
// every sibling token publicly acceptable, so BEFORE any channel delivery:
// (a) every publishable sibling must clear the same send gate as the anchor —
// a quote-required / unapproved / zero-amount sibling aborts the WHOLE send
// rather than partially publishing the group; (b) siblings are claimed to
// 'sending' one row at a time (claim = update WHERE id+current status, so a
// row a concurrent send already claimed is never stolen or released by this
// one) — two concurrent sends of different group members serialize, the loser
// aborts pre-delivery. Returns the claimed rows for later publish/release.
// Sibling rows are read whole inside the claim transaction; the marker
// lives in estimate_data (see estimate-clarify-asks.repricePendingActive).
function siblingRepricePending(row) {
  try {
    const data = typeof row.estimate_data === 'string' ? JSON.parse(row.estimate_data) : (row.estimate_data || {});
    return require('../services/estimate-clarify-asks').repricePendingActive(data?.estimatorEngine);
  } catch { return false; }
}

async function assertReviewedEstimateGroup(database, estimate, expectedVersions) {
  if (!expectedVersions || !estimate.estimate_group_id) return;
  const rows = await database('estimates').where({ estimate_group_id: estimate.estimate_group_id }).whereNull('archived_at').orderBy('id').forUpdate().select('*');
  const current = Object.fromEntries(rows.map((row) => [row.id, estimateOfferVersion(row)]));
  if (JSON.stringify(current) !== JSON.stringify(expectedVersions)) {
    throw Object.assign(new Error('A property on this estimate changed. Review the current group before sending.'), { statusCode: 409, code: 'ESTIMATE_REVIEW_STALE' });
  }
}

async function claimGroupSiblingsForPublish(estimate, { callerPreClaimed = false, autoSend = false, reviewedEditVersion = null, reviewedGroupVersions = null } = {}) {
  // Mid-send check, sibling enumeration, and the claims run in ONE
  // transaction under a group-scoped advisory xact lock (codex #3244 r8):
  // without it, two overlapping immediate sends of different members could
  // interleave check→claim so that A publishes while B's row was neither
  // claimed by A nor allowed to send itself. The lock releases at commit;
  // a competing route-level anchor claim serializes against the row-status
  // guards either way.
  return db.transaction(async (trx) => {
    await trx.raw(
      'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
      ['estimate-group-send', String(estimate.estimate_group_id)],
    );
    await assertReviewedEstimateGroup(trx, estimate, reviewedGroupVersions);
    // The caller can have read the anchor before a proposal save committed.
    // Even legacy sends without a reviewed edit version must use the offer
    // that is current under this lock, before deriving the delivery deadline.
    const anchor = await trx('estimates')
      .where({ id: estimate.id, estimate_group_id: estimate.estimate_group_id })
      .forUpdate().first();
    if (!anchor || estimateOfferVersion(anchor) !== estimateOfferVersion(estimate)
      || (reviewedEditVersion && estimateEditVersion(anchor) !== reviewedEditVersion)) {
      throw Object.assign(new Error('The saved estimate changed before its send claim. Review it again.'), { statusCode: 409, code: 'ESTIMATE_REVIEW_STALE' });
    }
    // A sibling already mid-send is a concurrent publisher (another pod's
    // scheduled batch, or a parallel operator click): its send will publish
    // this group with its own message, so this send must abort rather than
    // deliver a second one.
    const midSendSibling = await trx('estimates')
      .where({ estimate_group_id: estimate.estimate_group_id, status: 'sending' })
      .whereNot({ id: estimate.id })
      .first('id');
    if (midSendSibling) {
      const err = new Error('Another send is publishing this multi-property group — wait a moment and retry.');
      err.statusCode = 409;
      throw err;
    }
    // Group-wide pricing-authority verdict at DELIVERY (GH codex P1 r6):
    // every viewable sibling — published ones included — must clear the
    // gate before this send hands the customer the group link. Same verdict
    // the schedule route applied at request time; here it runs under the
    // group lock on the rows the claims below will actually publish beside.
    const blockingSibling = await findGroupSiblingBlockingSend(estimate, { database: trx, autoSend, sendAt: new Date() });
    if (blockingSibling) {
      const err = new Error(blockingSiblingMessage(blockingSibling, 'sending this group (the group link shows every property together)'));
      err.statusCode = blockingSibling.statusCode;
      err.code = blockingSibling.code;
      throw err;
    }
    // Claim the ANCHOR here too, under the same lock (codex #3248 r4) —
    // unless a pre-claiming caller (scheduled cron, lead auto-send) already
    // moved it to 'sending' before calling.
    let anchorClaimedInLock = false;
    if (String(estimate.status || '') !== 'sending') {
      const anchorClaimed = await trx('estimates')
        // Observed-membership pin (GH codex P1 r8): the siblings enumerated
        // below are THIS group's; an anchor moved elsewhere since the read
        // must not be published beside them.
        .where({ id: estimate.id, status: estimate.status, estimate_group_id: estimate.estimate_group_id })
        .whereNull('price_locked_at')
        // Same archive guard as the standalone claim (codex P0, PR #3304).
        .whereNull('archived_at')
        .whereNotIn('status', ['accepted', 'declined', 'expired'])
        // Same pricing-authority re-assertion as the standalone claim.
        .modify((q) => {
          if (gatedSendAuthorityPredicateApplies()) q.whereRaw(GATED_SEND_AUTHORITY_SQL);
        })
        .update({ status: 'sending', updated_at: trx.fn.now() });
      if (!anchorClaimed) {
        const err = new Error('This estimate is being sent or is locked right now. Wait a moment and retry.');
        err.statusCode = 409;
        throw err;
      }
      anchorClaimedInLock = true;
    } else if (!callerPreClaimed) {
      // An anchor ALREADY 'sending' that this caller did not pre-claim
      // belongs to someone else's in-flight send (codex #3248 r6) —
      // proceeding would deliver a duplicate message on their claim.
      const err = new Error('This estimate is being sent or is locked right now. Wait a moment and retry.');
      err.statusCode = 409;
      throw err;
    }
    const siblings = await trx('estimates')
      .where({ estimate_group_id: estimate.estimate_group_id })
      .whereNot({ id: estimate.id })
      .whereNull('archived_at')
      .whereNull('price_locked_at')
      .whereIn('status', ['draft', 'scheduled', 'send_failed']);
    if (!siblings.length) {
      // No siblings to publish — the anchor claim above already ran under
      // this lock (codex #3248 r6: a second compare-and-set here required
      // the stale pre-claim status and 409'd every grouped resend whose
      // siblings were already published/terminal).
      return { claimed: [], anchorClaimedInLock, anchor };
    }
  for (const sibling of siblings) {
    try {
      // Acknowledgment is PER ESTIMATE (codex #3244 r4): the anchor's
      // acknowledged warning (or its scheduled-status implicit ack) says
      // nothing about a yellow-lane DRAFT sibling the operator never
      // reviewed. A sibling only carries its own implicit ack when it was
      // itself scheduled (it cleared its own request-time gate then); an
      // unacknowledged yellow draft aborts the whole group send.
      // The typed satellite palm count is per estimate too: the anchor's count
      // says nothing about a sibling's palms, and a scheduled sibling is held
      // to the count its own schedule recorded.
      assertEstimateSendable(sibling, {
        engineReviewAcknowledged: ['scheduled', 'sending'].includes(String(sibling.status || '')),
        ...palmCountGateFor(sibling),
      });
      // A sibling under a clarify re-price hold is not publishable either
      // — the anchor's verdict never inspects sibling markers (codex r1 P1
      // on #3804); the claim below re-asserts this atomically.
      if (siblingRepricePending(sibling)) {
        const held = new Error('it is held for a re-price (a clarify answer replaces its dollars or address) — re-draft or revise it first');
        held.statusCode = 409;
        throw held;
      }
      // Automation policy (pre-push codex P0): the gate-dependent check
      // above lets a CLIENT_FALLBACK sibling through while the gate is off;
      // an auto-send never publishes one.
      if (autoSend) assertAutoSendPricingAuthority(sibling);
    } catch (e) {
      const err = new Error(`Grouped property "${sibling.address || sibling.id}" is not sendable: ${e.message}`);
      err.statusCode = e.statusCode || 422;
      err.code = e.code || err.code;
      throw err;
    }
  }
    // Anchor-claim ownership rides back to the caller (codex #3248 r5):
    // the route must only release a claim THIS request actually won — a
    // loser releasing by status alone would flip the concurrent winner's
    // in-flight claim back to a stale status and strand its sent-write.
    const claimed = [];
    for (const sibling of siblings) {
      // updated_at joins the claim predicate (codex #3244 r5): a revision
      // between this transaction's read and the claim bumps updated_at, so
      // the claim misses and the group send aborts instead of publishing
      // (and snapshotting) a stale validation.
      const won = await trx('estimates')
        .where({ id: sibling.id, status: sibling.status, updated_at: sibling.updated_at })
        .whereNull('price_locked_at')
        .whereRaw(REPRICE_PENDING_ABSENT_SQL)
        // Same atomic re-assertion as the anchor claims: the preflight above
        // read the sibling before this lock; a fallback stamp landing in
        // between loses the race here.
        .modify((q) => {
          if (autoSend) q.whereRaw(SERVER_PRICING_AUTHORITY_SQL);
          else if (gatedSendAuthorityPredicateApplies()) q.whereRaw(GATED_SEND_AUTHORITY_SQL);
        })
        .update({ status: 'sending', updated_at: trx.fn.now() });
      if (won) claimed.push(sibling);
    }
    if (claimed.length !== siblings.length) {
      // Transaction rollback releases the partial claims atomically.
      const err = new Error('Another send is publishing this multi-property group — wait a moment and retry.');
      err.statusCode = 409;
      throw err;
    }
    return { claimed, anchorClaimedInLock, anchor };
  });
}

// Hand claimed siblings back to their pre-claim status. Scoped to rows still
// 'sending' so a sibling a concurrent accept moved off the claim keeps its
// terminal state.
async function releaseGroupSiblingClaims(claimedSiblings = [], { restoreUpdatedAt = false } = {}) {
  for (const sibling of claimedSiblings) {
    try {
      const restored = await db('estimates')
        .where({ id: sibling.id, status: 'sending' })
        .whereRaw(REPRICE_PENDING_ABSENT_SQL)
        .update({
          status: sibling.status,
          updated_at: restoreUpdatedAt && sibling.updated_at ? sibling.updated_at : db.fn.now(),
        });
      // A sibling HELD while claimed (a clarify reply stamps the hold on a
      // 'sending' row by design, past the reach of the reply's own
      // unschedule, which touches 'scheduled' rows only) goes back as an
      // INERT draft with no due time — restoring its pre-claim 'scheduled'
      // with scheduled_at intact would re-enter the cron, which the hold
      // promised to pull it off (codex r14 P2 on #3804). A row already
      // moved off 'sending' (accepted) keeps its terminal state either way.
      if (!restored) {
        await db('estimates')
          .where({ id: sibling.id, status: 'sending' })
          .update({ status: 'draft', scheduled_at: null, updated_at: db.fn.now() });
      }
    } catch (e) {
      logger.warn(`[admin-estimates] failed to release group sibling claim ${sibling.id}: ${e.message}`);
    }
  }
}

// Claim release + deferred-invalidation finalizer (see the delivery-claim
// protocol note in admin-estimate-persistence.js). Token-fenced: only THIS
// send's claim is cleared, so a rare back-to-back send on the same row never
// loses its own fresh claim to a predecessor's cleanup. If the reconciler
// recorded a PENDING invalidation while this send's claim was live (codex
// P0 r22 — deferrals must never be lost), the release COMPLETES it here:
// full marker, linkage keys removed, old-lead unlink, row archived. Failure
// is non-fatal — an uncleared claim ages out by TTL, the pending marker
// already blocks any resend, and the next reconcile (claim now stale)
// applies the full invalidation itself.
// The group siblings' share of a send's claim (stamped in the claim
// transaction, codex #4667 r41 P1): a plain token-fenced clear — siblings
// carry no pending-invalidation bookkeeping of this send's. Non-fatal (TTL).
async function clearGroupSiblingDeliveryClaims(estimate, deliveryClaimToken) {
  if (!estimate?.id || !estimate.estimate_group_id || !deliveryClaimToken) return;
  try {
    await db('estimates')
      .where({ estimate_group_id: estimate.estimate_group_id })
      .whereNot({ id: estimate.id })
      .whereRaw("estimate_data->'estimatorEngine'->>'delivering_token' = ?", [deliveryClaimToken])
      .update({
        estimate_data: db.raw("jsonb_set(estimate_data, '{estimatorEngine}', (estimate_data->'estimatorEngine') - 'delivering_at' - 'delivering_token', true)"),
        updated_at: db.fn.now(),
      });
  } catch (err) {
    logger.warn(`[admin-estimates] group sibling delivery-claim release failed for estimate ${estimate.id} (ages out by TTL): ${err.code || err.name || 'db_error'}`);
  }
}

async function clearEstimateDeliveryClaim(estimateId, deliveryClaimToken) {
  if (!estimateId || !deliveryClaimToken) return;
  try {
    await db.transaction(async (trx) => {
      const row = await trx('estimates').where({ id: estimateId }).forUpdate().first('id', 'status', 'archived_at', 'estimate_data');
      if (!row) return;
      let data;
      try {
        data = typeof row.estimate_data === 'string'
          ? JSON.parse(row.estimate_data) : (row.estimate_data || {});
      } catch { return; }
      if (!data || typeof data !== 'object') return;
      const eng = data.estimatorEngine && typeof data.estimatorEngine === 'object' ? data.estimatorEngine : null;
      if (!eng || eng.delivering_token !== deliveryClaimToken) return;
      delete eng.delivering_at;
      delete eng.delivering_token;
      const pending = takePendingInvalidation(data);
      if (pending && !eng.linkage_invalidated_at) {
        // ONE shared transition (admin-estimate-persistence): the full
        // marker lands, linkage keys go, the old lead unlinks, and the row
        // archives back to an inert draft — EXCEPT a money-bearing
        // terminal, which keeps status, archive state, and money fields
        // (codex P0 r23/r26: an accept can race the pending marker through
        // the closing public gate; conversion is the operator's to unwind,
        // but the permanent public token must still die).
        const { terminal, status, obsolete, deferred } = await completePendingInvalidation(trx, estimateId, { row, data, pending });
        if (deferred) {
          logger.info(`[admin-estimates] deferred a pending invalidation on estimate ${estimateId} — a newer processing generation is mid-flight; the wedged-invalidation sweep re-attempts once the call settles`);
        } else if (obsolete) {
          logger.info(`[admin-estimates] discarded an OBSOLETE pending invalidation on estimate ${estimateId} — a later retry restored the recorded linkage`);
        } else if (terminal) {
          logger.warn(`[admin-estimates] deferred invalidation of estimate ${estimateId} met terminal status '${status}' — marker-only invalidation applied (status and money preserved), needs operator review`);
        } else {
          logger.info(`[admin-estimates] completed deferred invalidation of estimate ${estimateId} at delivery-claim release (${pending.from || pending.conflict || 'unlink'} → ${pending.to || 'none'})`);
        }
        return;
      }
      await trx('estimates').where({ id: estimateId })
        .update({ estimate_data: JSON.stringify(data), updated_at: trx.fn.now() });
    });
  } catch (e) {
    logger.warn(`[admin-estimates] delivery-claim clear failed for estimate ${estimateId}: ${e.message}`);
  }
}

// Last-instant re-check before each provider handoff (codex P0 r23, P1 GH
// r5): the verdict lock released moments ago, and BOTH an estimate marker
// AND a call-side correction can commit in between — a retry can stamp a
// new lead while its detached estimator run hasn't recorded the pending
// invalidation yet, leaving a real unmarked window that only the call row
// shows. So the linkage revalidation is repeated here, not just the marker
// read. Nothing can make a provider call atomic with a DB commit, but this
// shrinks the window to milliseconds — and the public routes fail closed
// on the markers, so a message that still slips out carries a link that
// serves nothing. DB failure fails CLOSED (the leg is retryable);
// unparseable estimate_data proceeds, matching the verdict read.
// SQL form of the county-roll address block (estimate_data.addressUnverified
// === true): every atomic send claim carries it (codex #4667 r13 P1).
const { ADDRESS_UNVERIFIED_ABSENT_SQL } = require('../utils/estimate-claim-sql');

async function estimateInvalidatedJustBeforeHandoff(estimateId, now = null) {
  const row = await db('estimates').where({ id: estimateId }).first('id', 'estimate_group_id', 'archived_at', 'estimate_data', 'status');
  if (!row) return true;
  if (row.archived_at) return true;
  let data;
  try {
    data = typeof row.estimate_data === 'string'
      ? JSON.parse(row.estimate_data) : (row.estimate_data || {});
  } catch { return false; }
  // The county-roll address block landing between the claim and the
  // provider handoff (codex #4667 r13 P1).
  if (data?.addressUnverified === true) return true;
  const eng = data?.estimatorEngine;
  if (eng && (eng.linkage_invalidated_at || eng.invalidation_pending_at)) return true;
  // A bedroom re-price in flight (estimate-clarify-asks): the draft's
  // dollars are about to be replaced — not sendable meanwhile.
  if (require('../services/estimate-clarify-asks').repricePendingActive(eng)) return true;
  if (await estimateLinkageBlockReason(db, data, { estimateStatus: row.status })) return true;
  // Short-link, template and PDF preparation can carry an immediate send
  // past midnight after the preflight deadline check (GH codex P2 r4 on
  // #4309): re-read every property's fixed hold right before the provider
  // handoff. A passed deadline THROWS the validity 409 so the leg records a
  // definite failure with that message, never an uncertain handoff.
  if (typeof now === 'function') {
    const at = now();
    if (row.estimate_group_id) {
      const fixedSiblings = await db('estimates')
        .where({ estimate_group_id: row.estimate_group_id })
        .whereNot({ id: row.id })
        .whereNull('archived_at')
        .whereIn('status', GROUP_FIXED_HOLD_STATUSES)
        .whereRaw(`NOT (${FIXED_BID_VALIDITY_ABSENT_SQL})`)
        .select('estimate_data');
      for (const sibling of Array.isArray(fixedSiblings) ? fixedSiblings : []) assertBidSendDate(sibling, at);
    }
    assertBidSendDate(row, at);
  }
  return false;
}

async function recordManualSendAttempt(estimateId, attempt, patch) {
  if (!attempt) return;
  await db.transaction(async (trx) => {
    const row = await trx('estimates').where({ id: estimateId }).forUpdate().first('estimate_data');
    const data = parseEstimateData(row?.estimate_data);
    if (!data || !Array.isArray(data.manualSendAttempts)) throw new Error('Send attempt receipt is unavailable; check the provider outcome before retrying.');
    const entry = data.manualSendAttempts.find((item) => item.key === attempt.key && item.binding === attempt.binding);
    if (!entry) throw new Error('Send attempt receipt changed; check the provider outcome before retrying.');
    Object.assign(entry, patch);
    await trx('estimates').where({ id: estimateId }).update({ estimate_data: JSON.stringify(data) });
  });
}

async function sendEstimateNow(estimate, sendMethod, options = {}) {
  // The existing scheduled sender passes the claimed row. Carry the exact
  // reviewed offer/template from its scheduled receipt into the same delivery
  // claim used for immediate sends; no second scheduler or transport.
  if (options.callerPreClaimed && estimate.scheduled_at) {
    const attempts = parseEstimateData(estimate.estimate_data)?.manualSendAttempts;
    const scheduled = scheduledSendReceipt(estimate);
    const acknowledged = scheduled?.scheduleReview?.acknowledgedUncertainAttemptKeys || [];
    if ((Array.isArray(attempts) ? attempts : []).some((entry) => entry.startedAt && !entry.result && !acknowledged.includes(entry.key))) throw Object.assign(new Error('An earlier send has an uncertain outcome. Staff must review it before this schedule runs.'), { code: 'SEND_OUTCOME_UNCERTAIN', statusCode: 409 });
    if (scheduled) {
      if (scheduled.startedAt) throw Object.assign(new Error('This scheduled send already started. Review the recorded provider outcome before another send.'), { code: 'SEND_OUTCOME_UNCERTAIN', statusCode: 409 });
      options = { ...options, ...scheduled.scheduleReview, idempotencyKey: scheduled.key, manualAttempt: { key: scheduled.key, binding: scheduled.binding } };
    }
  }
  // The claim is stamped inside the verdict transaction (see below) and
  // MUST be released on every exit — success, partial failure, or throw —
  // or legitimate linkage corrections stay blocked until the TTL expires.
  const yardFindingGuard = await fieldFindingPub.assertYardFindingSendGuard(db, estimate, { sendMethod, options });
  const deliveryClaimToken = crypto.randomUUID();
  // Send-time lead service (GATE_ESTIMATE_LEAD_SERVICE_SEND) parks a line
  // BEFORE delivery; the inner send records the parked key HERE (not only in
  // its return value) so a throw after the park — the invalidation verdict,
  // a provider error — still reaches the compensation below (pre-push codex
  // P1).
  const leadShapeRef = { parkedKey: null, delivered: false };
  let result;
  let thrown = null;
  try {
    result = await sendEstimateNowInner(estimate, sendMethod, { ...options, leadShapeRef, yardFindingGuard }, deliveryClaimToken);
  } catch (err) {
    thrown = err;
  } finally {
    await clearEstimateDeliveryClaim(estimate?.id, deliveryClaimToken);
    await clearGroupSiblingDeliveryClaims(estimate, deliveryClaimToken);
  }
  // When NO channel delivered, the customer never saw the single-service
  // shape, so the park is compensated — the line is restored through the
  // same rail — after the delivery claim is released (the rail's write
  // refuses while a claim is live). `delivered` is the provider-handoff
  // witness: a throw AFTER a successful handoff (snapshot read, status
  // finalize) must not revert a quote the customer already holds (GH codex
  // P1). Best-effort: a failed revert is logged and the row keeps the offer
  // shape a resend would carry anyway.
  // Reverts on ANY exit without a real handoff — sent:false, a throw, or a
  // sent:true built only from suppression sentinels (r2).
  if (leadShapeRef.parkedKey && !leadShapeRef.delivered) {
    // Every channel conclusively failed (no throw): the attempt stamp is no
    // longer ambiguous evidence — clear it so a later retry is a retry, not
    // a review abort (GH codex r9 P1). Best-effort; the bound marker below
    // wins over the stamp regardless.
    if (!thrown && result && result.sent === false) {
      try {
        await db('estimates').where({ id: estimate?.id }).update({
          estimate_data: db.raw("COALESCE(estimate_data, '{}'::jsonb) - 'leadServiceHandoffAttempt'"),
        });
      } catch (err) { logger.warn(`[admin-estimates] attempt-stamp clear failed for estimate ${estimate?.id}: ${err.message}`); }
    }
    const restored = await revertLeadServiceForSend(estimate?.id, leadShapeRef.parkedKey, leadShapeRef.parkId || null);
    // A failed compensation is a DURABLE retry state, never a silent
    // reshape: the marker makes the next send retry the restore first (and
    // abort if it still fails), and the office is paged (pre-push codex P1).
    if (!restored) await markLeadServiceRevertPending(estimate, leadShapeRef.parkedKey, leadShapeRef.parkId || null);
  }
  if (thrown) throw thrown;
  if (options.manualAttempt && Object.values(result?.channels || {}).some((channel) => channel.uncertain)) {
    // No completed receipt: a provider timeout may already have handed off.
    // Preserve channel evidence and require deliberate review for a new key.
    await recordManualSendAttempt(estimate.id, options.manualAttempt, { channels: result.channels });
    return { ...result, uncertain: true };
  }
  await recordManualSendAttempt(estimate.id, options.manualAttempt, { result, completedAt: new Date().toISOString() });
  return result;
}

async function markLeadServiceRevertPending(estimate, serviceKey, parkId = null) {
  let markerWritten = false;
  let markerError = null;
  try {
    await db('estimates')
      .where({ id: estimate.id })
      .update({
        estimate_data: db.raw(
          "jsonb_set(COALESCE(estimate_data, '{}'::jsonb), '{leadServiceRevertPending}', ?::jsonb)",
          [JSON.stringify({ serviceKey, ...(parkId ? { parkId } : {}), at: new Date().toISOString() })],
        ),
        updated_at: db.fn.now(),
      });
    markerWritten = true;
  } catch (err) {
    markerError = err;
    logger.error(`[admin-estimates] lead-service revert-pending marker failed for estimate ${estimate?.id}: ${err.message}`);
  }
  try {
    const NotificationService = require('../services/notification-service');
    await NotificationService.notifyAdmin(
      'estimate',
      `Estimate needs review: ${estimate.customer_name || 'customer'} — add-on offer not restored`,
      'A send delivered on no channel and the parked service could not be restored automatically. The next send retries; check the estimate before resending.',
      { link: `/admin/estimates?estimateId=${estimate.id}`, metadata: { estimateId: estimate.id, customerId: estimate.customer_id || null, serviceKey }, bell: true },
    );
  } catch (err) {
    logger.error(`[admin-estimates] lead-service revert-pending bell failed for estimate ${estimate?.id}: ${err.message}`);
  }
  // Fail CLOSED when the durable marker could not persist (GH codex r4 P1):
  // the send already failed; surfacing the outage is right, and the next
  // send is still guarded structurally (a staff-parked line on a never-
  // delivered row is treated as pending — see applyLeadServiceForSend).
  if (!markerWritten) {
    const err = new Error(`Send delivered on no channel and the add-on review marker could not be written (${markerError?.message || 'unknown'}). Check the estimate before resending.`);
    err.statusCode = 503;
    throw err;
  }
}

async function clearLeadServiceRevertPending(estimateId) {
  await db('estimates')
    .where({ id: estimateId })
    .update({
      estimate_data: db.raw("COALESCE(estimate_data, '{}'::jsonb) - 'leadServiceRevertPending'"),
      updated_at: db.fn.now(),
    });
}


// A sibling that left 'sending' before publication (the public flow
// deliberately exposes siblings mid-'sending', and both accept and decline
// move the row off it; acceptance also sets price_locked_at — either way
// the guarded finalization update zero-rows). The customer SAW THIS
// delivery's scope, so: (1) merge the scope stamp UNDER the terminal row's
// sendSnapshot (its bundle is kept, never status / price lock) AND the
// anchor's deliveryState beside it — exactly as the superseded anchor path
// does. The accept witness alone cannot close a quote_promised card
// without the scope (codex r26 P1), and a DECLINED sibling has no accept
// witness and no anchor inheritance (its status disqualifies it), so its
// own deliveryState is the only proof the quote went out (codex r31 P1);
// real deliveries only. (2) Snapshot the terminal row for
// the pricing audit (GH codex P2), built from the PRE-ACCEPT sibling row +
// THIS delivery's freshly built bundle — an accept rewrites result/totals,
// and a stale prior sendSnapshot must not outrank the bundle just handed
// to the customer (GH codex P1); status reflects the delivered state. Both
// fail-soft: the accepted state stands. Lifted out of the publication
// retry loop so the flow reads flat (codex r30 P2).
// Send-time pricing snapshot for a PUBLISHED sibling (estimator audit M4):
// only the anchor wrote one, so grouped properties had no frozen quote
// provenance. NO re-read: a customer can accept the now-sent sibling
// before a re-read completes, and the acceptance rewrite would contaminate
// this permanent send-time record (GH codex P1). The pre-claim row + the
// patch just written IS the published state; status/expiry override to the
// delivered values, and the ANCHOR's channel is how it was delivered (the
// sibling's own send_method is cleared at publication). Fail-soft like the
// anchor's — an audit-snapshot failure never unwinds a delivered send.
async function snapshotPublishedSibling(sibling, siblingSnapshotPatch, { now, nextExpiresAt, sendMethod }) {
  try {
    const { saveEstimatePricingAuditSnapshot } = require('../services/estimate-pricing-audit');
    let publishedData = sibling.estimate_data;
    if (typeof publishedData === 'string') { try { publishedData = JSON.parse(publishedData); } catch { publishedData = {}; } }
    await saveEstimatePricingAuditSnapshot({
      ...sibling,
      status: sibling.viewed_at ? 'viewed' : 'sent',
      sent_at: now,
      expires_at: nextExpiresAt,
      estimate_data: { ...(publishedData || {}), ...siblingSnapshotPatch },
    }, { trigger: 'group_send', sendMethod });
  } catch (auditErr) {
    logger.warn(`[admin-estimates] sibling ${sibling.id} pricing audit snapshot failed (send stands): ${auditErr.message}`);
  }
}

async function recordTerminalSiblingDelivery(sibling, snapshot, { delivered, sendMethod, deliveryStatePatch }) {
  logger.warn(`[admin-estimates] sibling ${sibling.id} left 'sending' before publication (accepted or declined) — state preserved.`);
  if (delivered && snapshot.sendSnapshot.scope) {
    try {
      await db('estimates').where({ id: sibling.id }).update({
        estimate_data: db.raw(
          "jsonb_set(COALESCE(estimate_data, '{}'::jsonb), '{sendSnapshot}', COALESCE(estimate_data -> 'sendSnapshot', '{}'::jsonb) || ?::jsonb, true) || ?::jsonb",
          [JSON.stringify({ scope: snapshot.sendSnapshot.scope, scopeHistory: snapshot.sendSnapshot.scopeHistory }), JSON.stringify(deliveryStatePatch)],
        ),
        updated_at: db.fn.now(),
      });
    } catch (scopeErr) {
      logger.warn(`[admin-estimates] sibling ${sibling.id} delivered-scope merge failed (state stands): ${scopeErr.message}`);
    }
  }
  try {
    const { saveEstimatePricingAuditSnapshot } = require('../services/estimate-pricing-audit');
    let preAcceptData = sibling.estimate_data;
    if (typeof preAcceptData === 'string') { try { preAcceptData = JSON.parse(preAcceptData); } catch { preAcceptData = {}; } }
    preAcceptData = preAcceptData || {};
    await saveEstimatePricingAuditSnapshot({
      ...sibling,
      status: sibling.viewed_at ? 'viewed' : 'sent',
      estimate_data: { ...preAcceptData, sendSnapshot: snapshot.sendSnapshot },
    }, { trigger: 'group_send', sendMethod });
  } catch (auditErr) {
    logger.warn(`[admin-estimates] sibling ${sibling.id} pricing audit snapshot failed (state stands): ${auditErr.message}`);
  }
}

async function prepareProductDocsBeforeSend(estimate, sendMethod, productDocs, claimedGroupSiblings) {
  if (sendMethod === 'sms' || !Array.isArray(productDocs) || productDocs.length === 0) {
    return { attachments: [], summary: [] };
  }
  const { estimateProductDocsLive } = require('../config/feature-gates');
  if (!estimateProductDocsLive()) {
    await releaseGroupSiblingClaims(claimedGroupSiblings, { restoreUpdatedAt: true });
    throw Object.assign(new Error('Product label and SDS attachments are currently disabled.'), { statusCode: 403, code: 'PRODUCT_DOCS_DISABLED' });
  }
  let freshForDocs;
  try {
    freshForDocs = await db('estimates').where({ id: estimate.id }).first() || estimate;
  } catch (err) {
    await releaseGroupSiblingClaims(claimedGroupSiblings, { restoreUpdatedAt: true });
    throw err;
  }
  if (!String(estimate.customer_email || '').trim() || !String(freshForDocs.customer_email || '').trim()) {
    await releaseGroupSiblingClaims(claimedGroupSiblings, { restoreUpdatedAt: true });
    throw Object.assign(new Error('Product label and SDS attachments require sending an email to a saved customer email address.'), { statusCode: 400, code: 'PRODUCT_DOCS_REQUIRES_EMAIL' });
  }
  try {
    const { fetchProductDocAttachments } = require('../services/estimate-product-docs');
    return await fetchProductDocAttachments(db, productDocs);
  } catch (err) {
    await releaseGroupSiblingClaims(claimedGroupSiblings, { restoreUpdatedAt: true });
    throw Object.assign(new Error(err?.message || 'Could not attach selected product documents.'), { statusCode: 422, code: 'ESTIMATE_PRODUCT_DOCS_FAILED' });
  }
}

async function sendEstimateNowInner(estimate, sendMethod, options, deliveryClaimToken) {
  if (!['sms', 'email', 'both'].includes(sendMethod)) {
    const err = new Error('Invalid sendMethod');
    err.statusCode = 400;
    throw err;
  }
  // A row in 'scheduled'/'sending' already cleared the request-time gate
  // (the operator acknowledged the engine review when scheduling/clicking) —
  // the cron leg must not bounce it at execution time.
  const engineReviewAcknowledgedResolved = options.engineReviewAcknowledged === true
    || ['scheduled', 'sending'].includes(String(estimate.status || ''));
  const sendGateOptions = {
    engineReviewAcknowledged: engineReviewAcknowledgedResolved,
    ...palmCountGateFor(estimate, options.confirmedPalmCount),
  };
  assertEstimateSendable(estimate, sendGateOptions);
  await assertMoveEstimateSendable(db, estimate);

  // Send-time lead-with-one-service (GATE_ESTIMATE_LEAD_SERVICE_SEND): parks
  // the non-lead recurring lines as staff opt-out events BEFORE any delivery
  // so every channel carries the single-service quote. Best-effort by
  // design — a refusal or engine miss sends the full bundle exactly as today
  // (never a blocked send), and the row is re-read so the message text and
  // the delivery claim below see the parked totals.
  // The post-operator, PRE-park row is what the draft-to-send learning
  // event must see — an automated park is not an operator edit (GH codex
  // r9 P1).
  const preParkEstimate = estimate;
  const leadShape = await applyLeadServiceForSend(estimate, { leadShapeRef: options.leadShapeRef || null, preserveReviewedOffer: !!options.reviewedOffer });
  estimate = leadShape.estimate;
  if (leadShape.parkedKey) {
    // The operator acknowledged the pre-park bundle; the parked single-line
    // quote is a DIFFERENT recompute and must clear sendability on its own —
    // review-only output falls back to the full bundle (GH codex r9 P1).
    let shapedSendable = true;
    try {
      assertEstimateSendable(estimate, sendGateOptions);
  await assertMoveEstimateSendable(db, estimate);
      let shapedData = {};
      try { shapedData = typeof estimate.estimate_data === 'string' ? JSON.parse(estimate.estimate_data) : (estimate.estimate_data || {}); } catch { shapedData = {}; }
      const lines = Array.isArray(shapedData?.engineResult?.lineItems) ? shapedData.engineResult.lineItems : [];
      // The rail's own predicate — the draft builder's flags PLUS the low
      // pricing-confidence grade it records separately (GH codex r10 P1).
      const { lineReviewOnly } = require('../services/estimate-service-opt-out');
      if (lines.some((li) => li && typeof li === 'object' && lineReviewOnly(li))) shapedSendable = false;
    } catch (_) { shapedSendable = false; }
    if (!shapedSendable) {
      logger.warn(`[admin-estimates] lead-service send: parked quote not sendable on estimate ${estimate.id}; restoring the full bundle`);
      const restored = await revertLeadServiceForSend(estimate.id, leadShape.parkedKey, options.leadShapeRef?.parkId || null);
      if (!restored) {
        const abort = new Error('The single-service quote needs a review and the full bundle could not be restored. Nothing was sent.');
        abort.statusCode = 409;
        abort.leadServiceAbort = true;
        throw abort;
      }
      const restoredRow = await db('estimates').where({ id: estimate.id }).first();
      if (!restoredRow) throw Object.assign(new Error('Estimate disappeared while restoring. Nothing was sent.'), { statusCode: 409, leadServiceAbort: true });
      estimate = { ...restoredRow, status: estimate.status };
      leadShape.parkedKey = null;
      if (options.leadShapeRef) { options.leadShapeRef.parkedKey = null; options.leadShapeRef.parkId = null; }
    }
  }

  // Group pre-flight runs before ANY channel delivery (see helper above).
  let claimedGroupSiblings = [];
  if (estimate.estimate_group_id) {
    const groupClaim = await claimGroupSiblingsForPublish(estimate, {
      callerPreClaimed: options.callerPreClaimed === true,
      autoSend: options.autoSend === true,
      reviewedEditVersion: options.reviewedEditVersion,
      reviewedGroupVersions: options.reviewedGroupVersions,
    });
    claimedGroupSiblings = groupClaim.claimed;
    estimate = groupClaim.anchor;
    // Signal claim ownership to the caller AFTER the claim transaction
    // committed. Ownership = this send claimed in-lock, or its CALLER
    // pre-claimed (scheduled cron / lead auto-send) — a bare 'sending'
    // status read is never proof (codex #3248 r6).
    if (options.claimState && (groupClaim.anchorClaimedInLock || options.callerPreClaimed === true)) {
      options.claimState.anchorClaimed = true;
    }
  }
  // Delivery-guards slice (re-cut of #4569): every provider call below
  // represents the WHOLE claimed set — the anchor plus every sibling just
  // claimed for publish — so a sibling withheld since its claim aborts the
  // send rather than publishing the group around it.
  const deliveryEstimateIds = [estimate.id, ...claimedGroupSiblings.map((s) => s.id)];
  // …and every OTHER link-visible member of the group (sent / viewed
  // siblings the shared link already renders): a county hold landing on one
  // of them between the sibling preflight and the provider call would make
  // that property silently disappear from the delivered group link, so the
  // final pre-handoff verdict covers the whole visible set (codex #4667 r34
  // P1). Claimed rows keep driving the send metadata.
  const linkVisibleGroupIds = [...deliveryEstimateIds];
  if (estimate.estimate_group_id) {
    const published = await db('estimates')
      .where({ estimate_group_id: estimate.estimate_group_id })
      .whereNotIn('id', deliveryEstimateIds)
      // …expired published siblings too: the public group renderer keeps
      // them as summaries while the anchor's navigation window is open
      // (codex r35 P1).
      // …'sending' too — the renderer's link-visible scope includes it (codex r51 P1).
      .whereIn('status', ['sending', 'sent', 'viewed', 'expired'])
      // …published ones only (the renderer's rule — codex r44 P2).
      .whereRaw("(status <> 'expired' OR ((sent_at IS NOT NULL OR viewed_at IS NOT NULL) AND COALESCE(disposition, '') <> 'expired_unsent'))")
      .whereNull('archived_at')
      .select('id');
    for (const row of published) linkVisibleGroupIds.push(row.id);
  }

  // When the operator explicitly opted into attaching the first-send PDF copy,
  // build and verify it BEFORE stamping startedAt or sending SMS so a render failure
  // aborts cleanly with 422 and never leaves an orphaned SMS or uncertain attempt.
  const nowClock = typeof options.now === 'function' ? options.now : () => new Date();
  const attachPdfEffective = options.attachPdf === true || options.reviewedMessages?.email?.pdfCopy === true;
  let preBuiltDeliveryPdf = null;
  let preBuildValidThrough = null;
  if (sendMethod !== 'sms' && options.attachPdf === true && !normalizeProposal(estimate).enabled) {
    const outboundEmail = String(estimate.customer_email || '').trim();
    const freshForPdf = await db('estimates').where({ id: estimate.id }).first() || estimate;
    const freshEmail = String(freshForPdf.customer_email || '').trim();
    if (!outboundEmail || !freshEmail) {
      await releaseGroupSiblingClaims(claimedGroupSiblings, { restoreUpdatedAt: true });
      throw Object.assign(
        new Error('Estimate PDF copy requires a customer email address. Add an email or uncheck "Attach estimate PDF copy".'),
        { statusCode: 400, code: 'PDF_REQUIRES_EMAIL' },
      );
    }
    preBuildValidThrough = estimateExpiresAt(nowClock, freshForPdf);
    preBuiltDeliveryPdf = await emailPdfCopy().prepareDeliveryPdfCopy({
      freshEstimate: freshForPdf,
      sendTo: outboundEmail,
      validThrough: preBuildValidThrough,
      reviewedMessages: options.reviewedMessages,
      proposalMode: false, deliveredWalkthroughRef: options.leadShapeRef,
      attachPdf: true,
    });
    if (preBuiltDeliveryPdf.requiredFailed) {
      await releaseGroupSiblingClaims(claimedGroupSiblings, { restoreUpdatedAt: true });
      throw Object.assign(
        new Error('Could not generate the estimate PDF copy. Uncheck "Attach estimate PDF copy" or try again.'),
        { statusCode: 422, code: 'ESTIMATE_PDF_FAILED' },
      );
    }
  }
  const preBuiltProductDocs = await prepareProductDocsBeforeSend(estimate, sendMethod, options.productDocs, claimedGroupSiblings);
  const preBuiltServiceGuide = await prepareServiceGuideBeforeSend(estimate, sendMethod, options.attachServiceGuideKey, claimedGroupSiblings);

  // FINAL pre-delivery verdict re-read (codex P0, PR #3304): a linkage
  // invalidation can archive the row after this send claimed it — the
  // in-memory estimate still carries the FORMER lead's recipient and
  // content, and delivering it would expose another customer's PII. A row
  // archived (or marked invalidated) since the claim releases back to
  // send_failed and aborts before any provider call.
  {
    const reviewedWordingStale = await reviewedUpdatedWordingStale(options.reviewedMessages, sendMethod);
    const freshForReview = sendMethod !== 'sms' && options.reviewedMessages?.email
      ? (await db('estimates').where({ id: estimate.id }).first() || estimate)
      : estimate;
    const reviewedEmailStale = await reviewedEmailContentStale(options.reviewedMessages, freshForReview, {
      sendMethod,
      attachPdf: attachPdfEffective,
    });
    const invalidatedNow = await db.transaction(async (trx) => {
      // Group advisory lock BEFORE any row lock when siblings are claimed
      // below (pre-push audit P1 after r42): two grouped sends / extensions
      // on different members would otherwise each hold their anchor and
      // wait on the other's. Reentrant when the caller already holds it.
      if (estimate.estimate_group_id && linkVisibleGroupIds.length > 1) {
        await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['estimate-group-send', String(estimate.estimate_group_id)]);
      }
      const verdictRow = await trx('estimates')
        .where({ id: estimate.id })
        .forUpdate()
        .first();
      if (!verdictRow) return 'invalidated_before_delivery';
      if (verdictRow.archived_at) return 'invalidated_before_delivery';
      if (options.reviewedOffer && estimateOfferVersion(verdictRow) !== options.reviewedOffer) {
        return 'saved_offer_changed';
      }
      if (reviewedWordingStale || reviewedEmailStale) return 'saved_offer_changed';
      // The reviewed "no visit needed" line must still fit the row as locked here: an estimate made commercial after
      // the review (an edit the saved offer does not cover) never gets the home-and-yard sentence. A mismatch
      // refuses the send before any channel. A review with no line is never stale on this.
      if (sendMethod !== 'sms') {
        const noVisit = require('../services/estimate-no-visit-line');
        if (noVisit.noVisitLineStale(options.reviewedMessages, noVisit.noVisitLineFor(verdictRow, { proposalMode: normalizeProposal(verdictRow).enabled }))) {
          return 'saved_offer_changed';
        }
      }
      if (sendMethod !== 'sms' && emailPdfCopy().reviewedPdfDecisionStale(options.reviewedMessages, await emailPdfCopy().deliveryPdfCopyDecision(verdictRow, trx, { attachPdf: attachPdfEffective }))) {
        return 'saved_offer_changed';
      }
      if (preBuiltServiceGuide.key && sendMethod !== 'sms') {
        if (process.env.GATE_SERVICE_DETAILS_PDF === 'false'
          || !String(verdictRow.customer_email || '').trim()
          || normalizeProposal(verdictRow).enabled
          || !serviceGuideInputsMatch(verdictRow, preBuiltServiceGuide.snapshot)) {
          return 'saved_offer_changed';
        }
      }
      let data;
      try {
        data = typeof verdictRow.estimate_data === 'string'
          ? JSON.parse(verdictRow.estimate_data) : (verdictRow.estimate_data || {});
      } catch { data = null; }
      if (data?.estimatorEngine?.linkage_invalidated_at) return 'invalidated_before_delivery';
      // A PENDING invalidation (recorded by the reconciler while an
      // earlier send's claim was live, codex P0 r22) is as final as the
      // full marker for send purposes — the archive just hasn't landed
      // yet. Never re-send, and never stamp a new claim over it.
      if (data?.estimatorEngine?.invalidation_pending_at) return 'invalidated_before_delivery';
      // A bedroom re-price in flight replaces this draft's dollars —
      // never deliver the fallback price meanwhile (time-boxed marker,
      // see repricePendingActive).
      if (require('../services/estimate-clarify-asks').repricePendingActive(data?.estimatorEngine)) return 'reprice_pending';
      // LIVE call-linkage revalidation for engine-drafted rows (codex P0,
      // PR #3304 r21): the call processor can commit a corrected stamp
      // BEFORE its reconcile archives this draft — the marker check alone
      // misses that window, and stamping the claim below would then defer
      // the very reconcile meant to stop this send.
      const staleLinkage = await estimateLinkageBlockReason(trx, data, { estimateStatus: verdictRow.status });
      if (staleLinkage) return staleLinkage;
      if (options.autoSend === true && await require('../services/partner-referral-comms-hold').hasHeldPartnerReferralForEstimate(trx, verdictRow)) {
        return 'partner_referral_comms_hold';
      }
      await require('../services/member-free-wasp-usage').assertMemberFreeWaspRowsInTrx(trx, [verdictRow, ...claimedGroupSiblings]);
      // Unparseable estimate_data: verdict passes (matches the prior
      // read-only behavior) but no claim is stamped — a blind rewrite
      // would clobber whatever is in the column.
      if (data && typeof data === 'object') {
        if (options.manualAttempt) {
          const attempts = Array.isArray(data.manualSendAttempts) ? data.manualSendAttempts : [];
          const priorAttempt = attempts.find((entry) => entry.key === options.manualAttempt.key);
          if (priorAttempt?.startedAt) return 'send_attempt_already_started';
          const started = { ...priorAttempt, ...options.manualAttempt, startedAt: new Date().toISOString(), channels: {} };
          data.manualSendAttempts = [...attempts.filter((entry) => entry.key !== options.manualAttempt.key), started].slice(-DELIVERY_HISTORY_MAX);
        }
        data.estimatorEngine = {
          ...(data.estimatorEngine && typeof data.estimatorEngine === 'object' ? data.estimatorEngine : {}),
          delivering_at: new Date().toISOString(),
          delivering_token: deliveryClaimToken,
        };
        await trx('estimates').where({ id: estimate.id })
          .update({ estimate_data: JSON.stringify(data), updated_at: trx.fn.now() });
        // …and the SAME claim on every other link-visible group member
        // (codex #4667 r41 P1): the county-roll withdrawal refuses to
        // commit a hold while a delivery claim is live, so a sibling
        // flagged after its final recheck cannot vanish from the group
        // link mid-send. Token-fenced release in the outer finally. A
        // sibling already under another send's fresh claim keeps that one.
        const siblingIds = linkVisibleGroupIds.filter((id) => String(id) !== String(estimate.id));
        if (siblingIds.length) {
          const stamped = await trx('estimates')
            .whereIn('id', siblingIds)
            .whereNull('archived_at')
            .whereRaw(DELIVERY_CLAIM_NOT_LIVE_SQL)
            .update({
              estimate_data: trx.raw(
                "jsonb_set(COALESCE(estimate_data, '{}'::jsonb), '{estimatorEngine}', COALESCE(estimate_data->'estimatorEngine', '{}'::jsonb) || jsonb_build_object('delivering_at', ?::text, 'delivering_token', ?::text), true)",
                [data.estimatorEngine.delivering_at, deliveryClaimToken],
              ),
              updated_at: trx.fn.now(),
            });
          // EVERY link-visible sibling must carry this token (pre-push audit
          // P1 after r44): a sibling under another sender's live claim could
          // be released and quarantined before the provider handoff. The
          // throw rolls this claim transaction back (no orphaned stamps);
          // the send releases to send_failed below.
          if (Number(stamped) !== siblingIds.length) {
            throw Object.assign(new Error('sibling delivery claim unavailable'), { code: 'SIBLING_CLAIM_UNAVAILABLE' });
          }
        }
      }
      return null;
    }).catch((claimErr) => {
      if (claimErr?.code === 'SIBLING_CLAIM_UNAVAILABLE') return 'sibling_claim_unavailable';
      throw claimErr;
    });
    if (invalidatedNow) {
      if (invalidatedNow === 'saved_offer_changed') {
        await releaseGroupSiblingClaims(claimedGroupSiblings);
        throw Object.assign(new Error(REVIEW_STALE_MESSAGE), { statusCode: 409, code: 'ESTIMATE_REVIEW_STALE' });
      }
      if (invalidatedNow === 'partner_referral_comms_hold') {
        await releaseGroupSiblingClaims(claimedGroupSiblings);
        throw Object.assign(
          new Error('Partner-referred lead requires direct homeowner opt-in before automated estimate delivery. Nothing was sent.'),
          { statusCode: 409, code: 'PARTNER_REFERRAL_COMMS_HOLD', definiteNotSent: true },
        );
      }
      await db('estimates')
        .where({ id: estimate.id, status: 'sending' })
        .update({ status: 'send_failed', last_send_error: invalidatedNow, updated_at: db.fn.now() });
      // …and the draft siblings this send already claimed as 'sending' go
      // back too (pre-push audit P1 after r45): every pre-delivery exit
      // releases the status claims, or the next group send fails its
      // mid-send check on rows nobody is delivering.
      await releaseGroupSiblingClaims(claimedGroupSiblings);
      const err = new Error(invalidatedNow === 'reprice_pending'
        ? "This estimate is being re-priced from the customer's bedroom answer — the replacement draft is on its way. Nothing was sent."
        : invalidatedNow === 'sibling_claim_unavailable'
          ? 'Another send of this group is still delivering — retry in a few minutes. Nothing was sent.'
          : 'This estimate was invalidated by a call-linkage correction before delivery. Nothing was sent.');
      err.statusCode = 409;
      throw err;
    }
  }
  // Park-to-claim gap (pre-push codex P1): the public service-mix route can
  // commit a customer change between the park above and the claim just
  // stamped (the claim blocks it from here on). Compose every message from
  // the row as it is NOW, never the parked snapshot.
  if (leadShape.parkedKey) {
    const postClaim = await db('estimates').where({ id: estimate.id }).first();
    if (!postClaim) {
      const err = new Error('Estimate disappeared before delivery. Nothing was sent.');
      err.statusCode = 409;
      throw err;
    }
    estimate = { ...postClaim, status: estimate.status };
  }

  // Intent stamp BEFORE any provider call (see stampLeadHandoffAttempt).
  if (leadShape.parkedKey) await stampLeadHandoffAttempt(estimate, options);

  const now = typeof options.now === 'function' ? options.now : () => new Date();
  assertBidSendDate(estimate, now());
  // This row's OWN offer deadline, never widened by a sibling (owner ruling
  // 2026-09-11 on #4309 round 7). Group entry access is a separate concept
  // and is recorded separately, below.
  const nextExpiresAt = preBuildValidThrough || estimateExpiresAt(now, estimate);
  // Group ENTRY access is independent of the anchor's own price eligibility:
  // whether the anchor is ordinary or carries a shorter fixed hold, its token
  // must outlive every published sibling's offer, whether a fixed date or
  // an ordinary seven-day send window. That
  // window is written to estimate_data.groupLinkViewableThrough instead of
  // being folded into expires_at, so nothing that means "offer deadline" —
  // acceptance, voice quoting, reminder eligibility and copy, the CTA — can
  // read a navigation date by accident. Monotonic per delivered link: a link
  // already promised a date is never shortened by a later send.
  let nextGroupLinkViewableThrough = null;
  if (estimate.estimate_group_id) {
    const publishedSiblings = (await publishedGroupLinks(db, estimate))
      .filter((sibling) => String(sibling.id) !== String(estimate.id));
    const promised = groupLinkViewableThrough(estimate);
    const widest = [nextExpiresAt, ...publishedSiblings.map(publishedOfferExpiry), promised].filter(Boolean)
      .reduce((latest, at) => (!latest || at > latest ? at : latest), null);
    // Record this delivered anchor's own hold too. A later edit may shorten
    // it, while a best-effort sibling reconciliation may never have run.
    if (widest) nextGroupLinkViewableThrough = widest;
  }
  const requestedChannels = sendMethod === 'both' ? ['sms', 'email'] : [sendMethod];
  const longUrl = `https://portal.wavespestcontrol.com/estimate/${estimate.token}`;
  // One tracked short code PER CHANNEL LEG (same rule as estimate-follow-up
  // .js mintStageLinks): on sendMethod='both' either leg can fail alone
  // (missing/disabled SMS template, policy-blocked SMS, provider error), and
  // the click-followup candidate scan (services/click-followup.js) admits
  // sc.channel='sms' links only — a single sms-tagged code reused in the
  // email payload would let a click on an EMAIL-only delivery masquerade as
  // an SMS click and queue a proactive SMS nudge. Minting per leg keeps
  // every click attributable to the channel that actually carried it: a leg
  // that never goes out just leaves an undelivered (hence unclickable) code
  // behind, which is harmless. A leg without a contact handle skips the mint
  // entirely — the long-URL fallback mirrors shortenOrPassthrough's own
  // graceful degradation on shortener failure.
  const linkMeta = {
    kind: 'estimate', entityType: 'estimates', entityId: estimate.id, customerId: estimate.customer_id,
    leadId: await leadIdForEstimate(estimate),
    purpose: 'estimate_send',
  };
  const smsViewUrl = (sendMethod !== 'email' && estimate.customer_phone)
    ? await shortenOrPassthrough(longUrl, { ...linkMeta, channel: 'sms' })
    : longUrl;
  const emailViewUrl = (sendMethod !== 'sms' && estimate.customer_email)
    ? await shortenOrPassthrough(longUrl, { ...linkMeta, channel: 'email' })
    : longUrl;
  const firstName = await estimateGreetingFirstName(db, estimate);
  // A reviewed send delivers what was reviewed (its text body, and its email's `updated` flag picks the template
  // the review rendered). An unreviewed send (auto-send, a schedule built without a review) decides here, from
  // the row it delivers, before this delivery restamps the scope.
  const updatedSend = options.reviewedMessages ? false : await updatedWordingFor(estimate, normalizeProposal(estimate).enabled);

  // Commercial proposal PDF — attached to the delivery email only when the
  // operator has authored a multi-building proposal (proposal.enabled). A
  // synthesized fallback proposal is NOT attached, so ordinary residential
  // estimate emails are unchanged. PDF failure is non-fatal: the link-based
  // email still goes out. SMS can't carry attachments (carrier MMS limits),
  // so the texted estimate link remains the SMS channel's payload.
  // The commercial proposal PDF attachment is built later, from a fresh row
  // read taken right before the email send (see the email branch below), so a
  // proposal saved during this send — the immediate-send PUT race that the
  // `sending`-status guard can't catch, since immediate sends don't claim the
  // row — is reflected in the attachment rather than a stale pre-send copy.

  const channels = {};
  // Tracks whether the formal proposal PDF actually went out as an email
  // attachment, so the public link can be channel-aware and never promise an
  // emailed PDF after an SMS-only (or email-failed) proposal send.
  let proposalPdfEmailed = false;

  // Send SMS
  if (sendMethod === 'sms' || sendMethod === 'both') {
    const smsPreBlock = await fieldFindingPub.smsChannelPreBlock(db, estimate, options);
    if (smsPreBlock) { channels.sms = smsPreBlock; } else {
      // Shared NANP rule (utils/phone): a ten-digit number whose area code or
      // exchange starts with 0/1 can never be texted, so refuse the leg here,
      // before any provider call, rather than at Twilio (21211).
      const smsNational = nanpNationalDigits(estimate.customer_phone);
      const normalized = smsNational && isValidNanpNumber(smsNational) ? `+1${smsNational}` : null;
      if (!normalized) {
        channels.sms = { ok: false, error: nanpPhoneProblem(estimate.customer_phone) || `Invalid phone format: ${estimate.customer_phone}` };
      } else {
        try {
          const smsContext = { workflow: 'admin_estimate_send', entity_type: 'estimate', entity_id: estimate.id };
          const smsVars = { first_name: firstName, estimate_url: smsViewUrl };
          // The estimate's own text: estimate_sent, or estimate_sent_move for an app-made move estimate (GATE_MOVING_AUTO_SEND).
          const smsTemplate = estimateSmsTemplate(estimate);
          // The template this text uses must be on. A reviewed send delivers the reviewed body: a review of the
          // estimate's own text needs that template on; an updated one had estimate_updated checked before the claim.
          // An unreviewed update takes estimate_updated while it is on, else the estimate's own text.
          const reviewedUpdatedText = options.reviewedMessages?.smsTemplate === updatedWording.UPDATED_SMS_TEMPLATE_KEY;
          const unreviewedSms = options.reviewedMessages ? null : await deliverySms(updatedSend, smsTemplate, smsVars, smsContext, { noVariants: false });
          const currentSmsBody = reviewedUpdatedText ? null : (options.reviewedMessages
            ? await smsTemplatesRouter.getTemplate(smsTemplate.key, { ...smsVars, ...smsTemplate.vars }, smsContext, { noVariants: true })
            : unreviewedSms.body);
          // The template that rendered this body: the provider's per-template kill switch (services/twilio.js
          // isTemplateActive) reads it as the messageType, so each text is held to its own template's switch
          // (estimate_updated, estimate_sent_move or estimate_sent), never to another template's.
          const smsTemplateKey = reviewedUpdatedText ? updatedWording.UPDATED_SMS_TEMPLATE_KEY : (unreviewedSms?.key || smsTemplate.key);
          if (!reviewedUpdatedText && !currentSmsBody) throw new Error(`SMS template ${smsTemplateKey} is missing or inactive`);
          const smsBody = resolveEstimateSmsBody(options, { longUrl, smsViewUrl, currentSmsBody });
          if (!smsBody) throw new Error('The reviewed text message is unavailable; nothing was sent');
          // EVERY claimed member of a grouped send, not only the anchor: a
          // county warning landing on a sibling before the provider call
          // aborts the shared handoff (codex #4667 r20 P1).
          for (const deliveryId of linkVisibleGroupIds) {
            if (await estimateInvalidatedJustBeforeHandoff(deliveryId, now)) {
              throw new Error('invalidated_before_delivery');
            }
          }
          if (options.autoSend === true && await require('../services/partner-referral-comms-hold').hasHeldPartnerReferralForEstimate(db, estimate)) {
            channels.sms = { ok: false, blocked: true, code: 'PARTNER_REFERRAL_COMMS_HOLD', error: 'Partner-referred lead requires direct homeowner opt-in before automated estimate SMS' };
          } else {
            const yardSmsOverrides = fieldFindingPub.yardFindingSmsSendOverrides(db, estimate, options.liveYardFindingGuard);
            const existingSmsPreCheck = yardSmsOverrides.providerPreSendCheck;
            const autoSendSmsPreCheck = options.autoSend === true
              ? async (ctx = {}) => {
                  if (existingSmsPreCheck) {
                    const prev = await existingSmsPreCheck(ctx);
                    if (prev && prev.ok === false) return prev;
                  }
                  const heldNow = await require('../services/partner-referral-comms-hold').hasHeldPartnerReferralForEstimate(ctx.dbi || db, estimate);
                  if (heldNow) {
                    return { ok: false, code: 'PARTNER_REFERRAL_COMMS_HOLD', reason: 'Partner-referred lead requires direct homeowner opt-in before automated estimate SMS' };
                  }
                  return { ok: true };
                }
              : existingSmsPreCheck;
            const result = await sendCustomerMessage({
              to: normalized,
              body: smsBody,
              channel: 'sms',
              audience: estimate.customer_id ? 'customer' : 'lead',
              purpose: 'estimate_followup',
              customerId: estimate.customer_id || undefined,
              estimateId: estimate.id,
              estimateIds: deliveryEstimateIds,
              identityTrustLevel: estimate.customer_id ? 'phone_matches_customer' : 'phone_provided_unverified',
              consentBasis: estimate.customer_id ? undefined : {
                status: 'transactional_allowed',
                source: 'admin_estimate_send',
                capturedAt: estimate.created_at || new Date().toISOString(),
              },
              entryPoint: 'admin_estimate_send',
              // The app's own send of a new-home estimate (services/moving-auto-send.js)
              // is automation, not an office click: its entry point keeps the text
              // inside 8 AM to 8 PM ET (validators/send-window.js).
              ...(options.movingAutoSend === true ? { entryPoint: 'moving_auto_send' } : {}),
              // A technician's send from the phone (services/tech-estimate-send.js): its own entry point, fenced to
              // 8 AM to 8 PM ET like the one above. A new person's consent is the technician's on-site confirmation.
              ...(options.techEstimateSend ? {
                entryPoint: 'tech_estimate_send',
                ...(estimate.customer_id ? {} : { consentBasis: { status: 'transactional_allowed', source: 'tech_estimate_on_site_request', capturedAt: options.techEstimateSend.consentCapturedAt } }),
              } : {}),
              ...yardSmsOverrides,
              ...(autoSendSmsPreCheck ? { providerPreSendCheck: autoSendSmsPreCheck } : {}),
              metadata: {
                original_message_type: smsTemplateKey,
              },
            });
            if (!result.sent) {
              // The code tells the auto-send a text held for the morning from one refused.
              channels.sms = { ok: false, uncertain: result.code === 'PROVIDER_FAILURE' && result.terminal !== true, ...(result.code ? { code: result.code } : {}), error: result.reason || result.code || 'SMS send blocked/failed' };
              logger.error(`Estimate SMS failed: ${result.reason || result.code || 'unknown'}`);
            } else {
              // Suppression is not a provider handoff and never publishes an
              // offer or clears a promised-estimate obligation.
              const { isRealProviderSend } = require('../services/sms-auto-send');
              const real = isRealProviderSend(result);
              channels.sms = real
                ? { ok: true, real: true, status: 'provider_accepted' }
                : { ok: false, real: false, suppressed: true, error: result.reason || 'SMS suppressed; no provider handoff' };
              if (channels.sms.real) {
                if (options.leadShapeRef) options.leadShapeRef.delivered = true;
                await stampLeadHandoffWitness(estimate, options);
              }
            }
          }
        } catch (e) {
          logger.error(`Estimate SMS failed: ${e.message}`);
          const { isRealProviderSend } = require('../services/sms-auto-send');
          if (channels.sms?.real || isRealProviderSend(e.providerOutcome)) {
            channels.sms = { ok: true, real: true, status: 'provider_accepted', warning: 'Provider accepted; some delivery bookkeeping failed.' };
            if (options.leadShapeRef) options.leadShapeRef.delivered = true;
          } else {
            const rejected = e.providerOutcome?.terminal === true || sendgrid.isDefiniteRejection({ status: e.providerOutcome?.providerHttpStatus || e.status });
            channels.sms = { ok: false, uncertain: !!e.providerOutcome && !rejected, error: e.message };
          }
        }
      }
    }
  }

  await recordManualSendAttempt(estimate.id, options.manualAttempt, { channels: { ...channels } });

  // Send email through the template library when SendGrid is configured,
  // with the existing Workspace SMTP path kept only as an environment fallback.
  if (sendMethod === 'email' || sendMethod === 'both') {
    const emailPreBlock = fieldFindingPub.emailChannelPreBlock(estimate, options);
    if (emailPreBlock) { channels.email = emailPreBlock; } else {
      let emailDispatchStarted = false;
      try {
        // Read the row fresh right before sending so the proposal state (and
        // its PDF) reflects any save that landed during this send. nextExpiresAt
        // is the validity window the link gets, so the attached PDF advertises
        // the same "valid through" date. PDF failure is non-fatal — the
        // link-based email still goes out.
        const freshEstimate = await db('estimates').where({ id: estimate.id }).first() || estimate;
        const proposalMode = normalizeProposal(freshEstimate).enabled;
        let proposalAttachments = [];
        let proposalPdfFailed = false;
        if (proposalMode) {
          try {
            // Browser document under GATE_ESTIMATE_DOC_PDF (falls back to the
            // pdfkit builder internally — this call throws only when BOTH
            // renderers fail, preserving the no-PDF-no-proposal-email rule).
            // nextExpiresAt travels as a signed display pin because the row's
            // expires_at persists later in this send flow; the pdfkit
            // fallback receives the same override on the row object.
            const { buildEstimateProposalEmailAttachmentPreferred } = require('../services/pdf/estimate-doc-pdf');
            proposalAttachments = [await buildEstimateProposalEmailAttachmentPreferred(
              freshEstimate,
              { validThrough: nextExpiresAt },
            )];
          } catch (e) {
            proposalPdfFailed = true;
            logger.error(`[admin-estimates] proposal PDF attachment failed for estimate ${estimate.id}: ${e.message}`);
          }
        }
        // An ordinary estimate email carries the
        // browser work-order document too, for customers who cannot open the
        // link. The whole decision, address check, fence and render live in
        // prepareDeliveryPdfCopy; it never throws, and no attachment sends the
        // email exactly as before (no PDF, no note) with a warning on the
        // channel result. The same validThrough pin as the proposal path keeps
        // the PDF's date equal to the link's.
        const pdfCopy = preBuiltDeliveryPdf || await emailPdfCopy().prepareDeliveryPdfCopy({
          freshEstimate, sendTo: estimate.customer_email, validThrough: nextExpiresAt,
          reviewedMessages: options.reviewedMessages, proposalMode,
          attachPdf: options.attachPdf === true, deliveredWalkthroughRef: options.leadShapeRef,
        });
        if (proposalPdfFailed) {
          // The proposal email + template promise an attached PDF, and the
          // public link doesn't expose it, so never send proposal copy with
          // nothing attached — fail the channel and let the operator retry.
          channels.email = { ok: false, error: 'Proposal PDF generation failed; proposal email not sent' };
        } else {
          // EVERY claimed member of a grouped send, not only the anchor: a
          // county warning landing on a sibling before the provider call
          // aborts the shared handoff (codex #4667 r20 P1).
          for (const deliveryId of linkVisibleGroupIds) {
            if (await estimateInvalidatedJustBeforeHandoff(deliveryId, now)) {
              throw new Error('invalidated_before_delivery');
            }
          }
          if (options.reviewedMessages && !options.reviewedMessages.email) throw new Error('The reviewed email template was unavailable. Review a new message before sending.');
          // The "no visit needed" line, from the same fresh row. The check in the claim stops both channels; this one
          // covers an edit that landed between it and this build. The text may have gone out by now, so the
          // message speaks of the email only. Nothing was dispatched, so the failure is not uncertain.
          const noVisit = require('../services/estimate-no-visit-line');
          const noVisitNow = noVisit.noVisitLineFor(freshEstimate, { proposalMode });
          if (noVisit.noVisitLineStale(options.reviewedMessages, noVisitNow)) throw new Error(REVIEWED_EMAIL_LINE_STALE_MESSAGE);
          if (preBuiltServiceGuide.key && !serviceGuideInputsMatch(freshEstimate, preBuiltServiceGuide.snapshot)) {
            throw new Error(REVIEW_STALE_MESSAGE);
          }
          // The updated email: the reviewed choice, or for an unreviewed update the updated template when it can send
          // (the SMTP copy always can). A proposal never takes it.
          const emailUpdated = options.reviewedMessages
            ? options.reviewedMessages.email?.updated === true
            : (updatedSend && !proposalMode && (!sendgrid.isConfigured() || (await deliveryEmailLibrary(proposalMode, true)).updated));
          if (options.autoSend === true && await require('../services/partner-referral-comms-hold').hasHeldPartnerReferralForEstimate(db, freshEstimate)) {
            channels.email = { ok: false, blocked: true, code: 'PARTNER_REFERRAL_COMMS_HOLD', error: 'Partner-referred lead requires direct homeowner opt-in before automated estimate email' };
          } else {
            const baseAttachments = pdfCopy.attachment ? [pdfCopy.attachment] : proposalAttachments;
            const result = await sendEstimateEmail({
              estimate: proposalMode ? freshEstimate : estimate,
              firstName,
              viewUrl: emailViewUrl,
              noVisitLine: noVisit.noVisitLineForSend(options.reviewedMessages, noVisitNow),
              idempotencyKey: options.idempotencyKey || options.emailIdempotencyKey || null,
              attachments: [...baseAttachments, ...preBuiltServiceGuide.attachments, ...preBuiltProductDocs.attachments],
              pdf: pdfCopy, serviceGuideSnapshot: preBuiltServiceGuide.snapshot, proposalMode,
              versionId: options.reviewedMessages?.email?.versionId || null,
              expectedContentHash: options.reviewedMessages?.email?.contentHash || null,
              reviewedProvider: options.reviewedMessages?.email?.provider || null,
              onDispatch: () => { emailDispatchStarted = true; },
              estimateIds: deliveryEstimateIds, updated: emailUpdated,
              yardFinding: fieldFindingPub.shouldUseYardFindingEmail(freshEstimate, { proposalMode, updated: emailUpdated, reviewedMessages: options.reviewedMessages }),
              autoSend: options.autoSend === true,
              ...ccSpread(options.ccEmails),
            });
            channels.email = result.ok
              ? {
                  ok: true,
                  providerAttempted: result.providerAttempted,
                  providerAccepted: result.providerAccepted,
                  provider: result.template || result.provider || 'email',
                  ...(result.providerAccepted === true && preBuiltProductDocs.summary.length ? { attachedProductDocs: preBuiltProductDocs.summary } : {}),
                  ...ccSpread(result.cc),
                }
              : { ok: false, ...(result.blocked ? { blocked: true } : {}), error: result.error || 'Email send failed' };
            pdfCopy.annotate(channels.email, result);
            if (result.ok && result.providerAccepted) {
              // The provider accepted the email that carried the PDF: only now is
              // its rate review disclosure evidence (never throws).
              await pdfCopy.recordDelivered(result);
              if (options.leadShapeRef) options.leadShapeRef.delivered = true;
              await stampLeadHandoffWitness(estimate, options);
            }
            if (proposalMode && result.ok && result.providerAccepted && proposalAttachments.length > 0) {
              proposalPdfEmailed = true;
            }
          }
        }
      } catch (e) {
        logger.error(`Estimate email failed: ${e.message}`);
        if (channels.email?.ok) channels.email.warning = "Provider accepted; some delivery bookkeeping failed.";
        else channels.email = { ok: false, uncertain: emailDispatchStarted && !sendgrid.isDefiniteRejection(e), error: e.message };
      }
    }
  }

  await recordManualSendAttempt(estimate.id, options.manualAttempt, { channels: { ...channels } });

  const sentChannels = requestedChannels.filter((ch) => channels[ch]?.ok);
  const failedChannels = requestedChannels.filter((ch) => !channels[ch]?.ok);
  // Historical email idempotency hits report success without a handoff.
  // Only this invocation's real provider delivery advances a witness.
  const stampChannels = sentChannels.filter((ch) => (ch === 'sms' ? channels.sms?.real === true : channels.email?.providerAccepted === true));
  // A REAL provider handoff succeeded: the customer holds the single-service
  // quote, so the send-time park must NEVER be reverted from here on — even
  // if the snapshot read or the status finalize below throws. A suppressed
  // SMS (gate/template/owner kill) reports ok with real:false and is NOT a
  // handoff, so it never sets this (GH codex P1 r1 + r2).
  // Safety net: each provider branch stamps the witness the moment it
  // succeeds (stampLeadHandoffWitness); this catches nothing new but keeps
  // the in-memory verdict aligned with the channels.
  if (options.leadShapeRef && stampChannels.length > 0) {
    await stampLeadHandoffWitness(estimate, options);
  }
  const sent = sentChannels.length > 0;

  if (!sent) {
    await releaseGroupSiblingClaims(claimedGroupSiblings);
    return {
      sent: false,
      channels,
      sentChannels,
      failedChannels,
    };
  }
  // Rollout telemetry from the FINAL delivered row — after the provider
  // handoff, after the send-time park recompute and every pre-delivery
  // check (GH codex P2 on #3750: counting earlier labelled aborted or
  // repriced attempts as fallback deliveries). Published siblings log
  // themselves below.
  shadowLogFallbackDelivery(estimate, { handoff: stampChannels.length > 0 });
  // Gate-off shadow count, GROUP-wide (GH codex P2 r30): a SERVER anchor
  // delivered beside an already-published fallback sibling hands the
  // customer that price too — the gate would refuse the send, so it counts
  // as a would-block delivery. Published siblings are never claimed, so the
  // per-sibling log below cannot see them.
  if (stampChannels.length > 0 && estimate.estimate_group_id
    && !require('../config/feature-gates').isEnabled('sendRequiresServerPricing')
    && !(await groupPassesGatedSendAuthority(db, estimate))) {
    logger.warn(`[pricing-authority] shadow: estimate ${estimate.id} delivered a group link whose visible siblings include a price without the SERVER stamp (GATE_SEND_REQUIRES_SERVER_PRICING off)`);
  }

  const updatePayload = {
    // Finalize the claim. The row is held as `sending` for the whole send (a
    // first view stamps viewed_at but does NOT leave `sending`, so the lock and
    // the PUT /:id/proposal block stay airtight), so resolve to `viewed` if the
    // customer opened the link mid-send, otherwise `sent`.
    status: db.raw("CASE WHEN viewed_at IS NOT NULL THEN 'viewed' ELSE 'sent' END"),
    sent_at: db.fn.now(),
    scheduled_at: null,
    send_method: null,
    expires_at: nextExpiresAt,
    scheduled_send_attempts: 0,
    last_send_error: null,
    updated_at: db.fn.now(),
  };
  // firstDeliveredAt: the FIRST real handoff, durable across resends and
  // suppressed later attempts (GitHub #3391 round). Each send replaces the
  // deliveryState key wholesale, so without carrying it forward a later
  // suppressed-SMS attempt would erase the real-delivery witness, and
  // sent_at (overwritten per resend) would inflate first-handoff latency.
  // Stamped only when stampChannels is non-empty — the same real-vs-
  // suppression-sentinel line drawn above — and consumed by the
  // click-mint delivery predicates (source-performance + watchers).
  const priorDeliveryState = (() => {
    try {
      const data = typeof estimate.estimate_data === 'string'
        ? JSON.parse(estimate.estimate_data)
        : estimate.estimate_data;
      return data?.deliveryState || null;
    } catch { return null; }
  })();
  const firstDeliveredAt = priorDeliveryState?.firstDeliveredAt
    || (stampChannels.length ? now().toISOString() : null);
  // lastDeliveredAt advances on every REAL handoff and is carried forward
  // (never dropped) by suppressed later attempts — the watcher predicates
  // compare it against their call/task boundary, because pairing mutable
  // sent_at with the mere existence of firstDeliveredAt let a pre-promise
  // delivery plus a later suppressed attempt falsely keep the promise
  // (uncapped audit on 573ee332e).
  const lastDeliveredAt = stampChannels.length
    ? now().toISOString()
    : (priorDeliveryState?.lastDeliveredAt || null);
  // Roof points (owner ruling 2026-11-20, choice 4A): the customer page shows only the points the technician confirmed, as
  // they stood at the last send that reached the customer. Every delivered send passes here (immediate, scheduled, lead
  // auto-send, tech send and re-sends all end in sendEstimateNow), but only a REAL provider handoff takes the copy, the
  // same test that moves the price snapshot: a suppressed or deduplicated send must not change a link the customer
  // already holds. The copy carries this handoff's time (the lastDeliveredAt stamped below), and the page shows a copy
  // only while the estimate has no later handoff: if this write fails, the older copy is not shown. Each group sibling
  // takes its copy below, once this send has published it. A re-send replaces the copy; no confirmed points now deletes
  // it. Never throws, so it cannot fail the send.
  const walkthroughFreeze = stampChannels.length > 0 ? (await Promise.all([freezeRoofPointsForEstimate(estimate, { deliveredAt: lastDeliveredAt }), freezeExclusionStudioForEstimate(estimate, { deliveredAt: lastDeliveredAt }), freezeWalkthroughPhotosForEstimate(estimate, { deliveredAt: lastDeliveredAt, capturedRef: options.leadShapeRef }), fieldFindingPub.freezeFieldFindingPhotoForEstimate(estimate, { deliveredAt: lastDeliveredAt })]))[2] : null;
  // Use one handoff-anchored ordinary expiry for the navigation promise and
  // every ordinary sibling publication/reconciliation below. Recomputing
  // seven days later in the publication loop could leave the sibling's offer
  // a few milliseconds longer than the delivered link that reaches it.
  const ordinaryGroupExpiry = estimate.estimate_group_id
    ? estimateExpiresAt(() => new Date(lastDeliveredAt || now()))
    : null;
  // deliveredAt: EVERY real handoff, oldest first, capped — the durable
  // send history. first/last alone lose the middle: an estimate delivered
  // before a call, resent inside its fulfillment window and resent again
  // after it would carry no in-window witness, and the commitment's
  // association hint would clear on refresh (codex #3811 r30 P2). Carried
  // forward untouched by suppressed attempts.
  const priorDeliveredAt = Array.isArray(priorDeliveryState?.deliveredAt) ? priorDeliveryState.deliveredAt.filter((t) => typeof t === 'string') : [];
  const deliveredAt = (stampChannels.length ? [...priorDeliveredAt, lastDeliveredAt] : priorDeliveredAt).slice(-DELIVERY_HISTORY_MAX);
  const deliveredAnnualFingerprint = stampChannels.length
    ? annualPlanOfferFingerprint(estimate)
    : priorDeliveryState?.annualPlanOfferFingerprint;
  const deliveryStatePatch = {
    deliveryState: {
      attemptedAt: now().toISOString(),
      sentChannels,
      failedChannels,
      channels,
      ...(firstDeliveredAt ? { firstDeliveredAt } : {}),
      ...(lastDeliveredAt ? { lastDeliveredAt } : {}),
      ...(deliveredAt.length ? { deliveredAt } : {}),
      // Suppressed or historical deduped attempts retain the prior receipt.
      ...(deliveredAnnualFingerprint ? { annualPlanOfferFingerprint: deliveredAnnualFingerprint } : {}),
    },
    // The per-park handoff witness rides the finalization write too, so a
    // transient failure of the in-branch stamp can never leave a delivered
    // park looking undelivered once finalization lands (pre-push codex P1).
    ...(options.leadShapeRef?.parkedKey && stampChannels.length
      ? {
        leadServiceHandoffAt: (lastDeliveredAt || firstDeliveredAt || now().toISOString()),
        leadServiceHandoffParkId: String(options.leadShapeRef.parkId || ''),
      }
      : {}),
    // The delivered group link's viewability window rides the same
    // finalization write as expires_at, so the token that just went out and
    // the window it is promised are committed together (#4309 round 7).
    ...(nextGroupLinkViewableThrough
      ? { groupLinkViewableThrough: nextGroupLinkViewableThrough.toISOString() }
      : {}),
  };
  // Delivery outcomes must survive even if snapshot construction fails;
  // partial-send retry state is operational data, not part of pricing QA.
  updatePayload.estimate_data = db.raw(
    "COALESCE(estimate_data, '{}'::jsonb) || ?::jsonb",
    [JSON.stringify(deliveryStatePatch)],
  );
  // Persist only the send-time pricing snapshot, merged into estimate_data via
  // a jsonb || merge rather than a full overwrite, so it replaces just the
  // `sendSnapshot` (+ proposalDelivery) keys and preserves any concurrently
  // saved top-level keys (proposal/etc.). Totals live in columns and are
  // intentionally left untouched here.
  const freshForSnapshot = await db('estimates').where({ id: estimate.id }).first() || estimate;
  const proposalEnabledForDelivery = normalizeProposal(freshForSnapshot).enabled;
  // Hoisted so the superseded-send branch can graft the rendered bundle
  // into ITS audit snapshot too (GH codex P2 on #3628).
  let builtSendSnapshot = null;
  try {
    // A historical success cannot replace the delivered billing terms with
    // current configuration. Only a real handoff freezes a new quote.
    const snapshot = stampChannels.length
      ? await buildEstimateSendSnapshot({ ...freshForSnapshot, expires_at: nextExpiresAt }, now, { deliveredAt: lastDeliveredAt })
      : (parseEstimateData(freshForSnapshot.estimate_data) || {});
    // Only a VALIDATED bundle feeds the audit — same rule as the sibling
    // and superseded branches (codex pre-push P1).
    builtSendSnapshot = snapshot.sendSnapshot && !snapshot.sendSnapshot.pricingBundleError
      ? snapshot.sendSnapshot
      : null;
    // Merge only the keys we own (sendSnapshot, and proposalDelivery for an
    // authored proposal) so a proposal save committing mid-send isn't clobbered
    // by a full estimate_data write. proposalDelivery is a sibling of proposal,
    // never a nested write, so the `||` merge can't drop the proposal itself.
    const mergePatch = {
      ...(stampChannels.length ? { sendSnapshot: snapshot.sendSnapshot || {} } : {}),
      ...deliveryStatePatch,
    };
    // Proposal saves clear stale receipts; SMS alone preserves a surviving PDF receipt.
    if (proposalEnabledForDelivery && stampChannels.length
      && (channels.email?.providerAccepted || !parseEstimateData(freshForSnapshot.estimate_data)?.proposalDelivery)) {
      mergePatch.proposalDelivery = {
        stampedAt: now().toISOString(),
        pdfEmailed: proposalPdfEmailed,
        channels: sentChannels,
      };
    }
    updatePayload.estimate_data = db.raw(
      "COALESCE(estimate_data, '{}'::jsonb) || ?::jsonb",
      [JSON.stringify(mergePatch)],
    );
  } catch (e) {
    logger.warn(`[admin-estimates] estimate_data snapshot update failed for estimate ${estimate.id}: ${e.message}`);
  }
  // Finalize only while we still hold the `sending` claim. A customer can accept
  // while the SMS/email/PDF work is in flight (the public accept path price-locks
  // + creates invoice/conversion and moves the row off `sending`); scoping the
  // write to status='sending' leaves that accepted, money-bearing state intact.
  // A first view does NOT leave `sending` (it only stamps viewed_at), so the
  // normal send still finalizes here. When the claim is lost, a terminal state
  // won — leave it and skip the `sent` downstream effects (which would regress a
  // won lead back to sent). price_locked_at is belt-and-suspenders.
  const sentCount = await db('estimates')
    .where({ id: estimate.id, status: 'sending' })
    .whereNull('price_locked_at')
    // A clarify hold stamped after the pre-handoff check (a reply lands on
    // the 'sending' row by design) must not finalize the whole-building
    // quote as 'sent' — the delivered link would render it (codex r3 P1 on
    // #3804); the row parks as send_failed instead, like the pre-handoff
    // verdict, and the operator re-drafts and re-sends.
    .whereRaw(REPRICE_PENDING_ABSENT_SQL)
    .update(updatePayload);
  if (!sentCount) {
    const heldNow = await db('estimates').where({ id: estimate.id }).first('status', 'price_locked_at', 'estimate_data');
    if (heldNow && String(heldNow.status) === 'sending' && !heldNow.price_locked_at && siblingRepricePending(heldNow)) {
      await db('estimates')
        .where({ id: estimate.id, status: 'sending' })
        .update({ status: 'send_failed', last_send_error: 'reprice_pending', scheduled_at: null, updated_at: db.fn.now() });
      logger.warn(`[admin-estimates] estimate ${estimate.id} was held for a re-price while its send was in flight — parked as send_failed, not published.`);
      await releaseGroupSiblingClaims(claimedGroupSiblings);
      const held = new Error("This estimate was held for a re-price (the customer's clarify answer replaces its dollars or address) while the send was in flight. The message went out, but the link will not render until it is re-drafted and re-sent.");
      held.statusCode = 409;
      throw held;
    }
    logger.warn(`[admin-estimates] estimate ${estimate.id} left the 'sending' claim during send (likely accepted/declined concurrently); preserving its current state.`);
    // The channels DID deliver — a customer accepting mid-flight is exactly
    // the outcome the learning loop must not lose, so the first-send event
    // still stamps on this path (idempotent via the ledger's unique
    // constraint). Fail-soft: never turns a delivered send into an error.
    try {
      const { recordSentLearningEvent } = require('../services/estimate-learning');
      await recordSentLearningEvent({ estimateId: estimate.id, sentRow: preParkEstimate });
    } catch (e) {
      logger.warn(`[admin-estimates] learning event failed for estimate ${estimate.id}: ${e.message}`);
    }
    // The delivery WITNESS must survive losing the claim (GitHub #3391
    // round P1): when a customer accepts mid-flight, the guarded update
    // above misses and deliveryState would never persist — the click-mint
    // delivery predicates (source-performance + both watchers) would then
    // classify a genuinely delivered estimate as unsent forever. Merge
    // ONLY the deliveryState key into the accepted/declined row — never
    // status, sent_at, or expiry, which are exactly what must not be
    // regressed here. Real deliveries only; a suppressed attempt leaves
    // the terminal row untouched. Fail-soft like every branch below.
    // The scope THIS send delivered rides along — built from the
    // PRE-DELIVERY claimed row (the accept handler rewrites result /
    // totals) and merged UNDER sendSnapshot, never replacing the bundle
    // the accepted row now carries — or the triage sweep, which reads the
    // witness and the stamp together, could never close a quote_promised
    // card on an estimate accepted mid-flight (pre-push hook P1 on
    // 1b4240350).
    if (stampChannels.length) {
      try {
        const scope = deliveredEstimateScope({ ...estimate, ...(await pricedPropertyAddress(estimate.property_id)) });
        const revision = scopeRevision(parseEstimateData(estimate.estimate_data)?.sendSnapshot, scope, lastDeliveredAt || now().toISOString());
        await db('estimates').where({ id: estimate.id }).update({
          estimate_data: db.raw(
            "jsonb_set(COALESCE(estimate_data, '{}'::jsonb) || ?::jsonb, '{sendSnapshot}', COALESCE(estimate_data -> 'sendSnapshot', '{}'::jsonb) || ?::jsonb, true)",
            [JSON.stringify(deliveryStatePatch), JSON.stringify(revision)],
          ),
          updated_at: db.fn.now(),
        });
      } catch (e) {
        logger.warn(`[admin-estimates] superseded-send deliveryState merge failed for estimate ${estimate.id}: ${e.message}`);
      }
    }
    // The channels DID reach the customer even though the row moved on —
    // other same-contact open leads were still answered by this send. Loose
    // SLA stamp only (never status/linkage — the accepted/declined state is
    // exactly what must not be regressed here). Fail-soft.
    if (stampChannels.length) {
      try {
        const { stampFirstResponseByContact } = require('../services/lead-estimate-link');
        await stampFirstResponseByContact({
          phone: stampChannels.includes('sms') ? estimate.customer_phone : null,
          email: stampChannels.includes('email') ? estimate.customer_email : null,
        });
      } catch (e) {
        logger.warn(`[admin-estimates] superseded-send first-response stamp failed: ${e.message}`);
      }
    }
    // The customer SAW this quote (channels delivered) even though the row
    // moved on — the accepted/declined anchor still gets its send-time
    // pricing snapshot, with the rendered bundle grafted in for the audit
    // only when the terminal row lacks one (GH codex P2; same rule as the
    // accepted-mid-publication sibling). Fail-soft.
    try {
      const { saveEstimatePricingAuditSnapshot } = require('../services/estimate-pricing-audit');
      // Build from the PRE-DELIVERY claimed row (`estimate` — read before
      // the provider handoff): the accept handler rewrites
      // estimate_data.result/totals, and even freshForSnapshot is read
      // after channels delivered, so it can already carry the accepted
      // state (GH codex P1 x2). THIS delivery's freshly built bundle
      // outranks any stale sendSnapshot a prior send left behind.
      let preAcceptData = estimate.estimate_data;
      if (typeof preAcceptData === 'string') { try { preAcceptData = JSON.parse(preAcceptData); } catch { preAcceptData = {}; } }
      preAcceptData = preAcceptData || {};
      // For a real delivery, ONLY a bundle rebuilt from the PRE-DELIVERY
      // claimed row is send-time truth — builtSendSnapshot came from freshForSnapshot,
      // which post-dates delivery and can carry the acceptance rewrite,
      // and a prior send's stored sendSnapshot is equally stale. When the
      // rebuild fails, the audit goes out with NO bundle rather than a
      // wrong one (codex pre-push P1). Historical success retains its prior
      // snapshot because no new offer reached the provider.
      let raceBundle = null;
      try {
        const rebuilt = stampChannels.length
          ? await buildEstimateSendSnapshot({ ...estimate, expires_at: nextExpiresAt }, now)
          : preAcceptData;
        if (rebuilt?.sendSnapshot && !rebuilt.sendSnapshot.pricingBundleError) raceBundle = rebuilt.sendSnapshot;
      } catch { /* no validated pre-delivery bundle */ }
      const { sendSnapshot: stalePriorSnapshot, ...preAcceptSansSnapshot } = preAcceptData;
      void stalePriorSnapshot;
      const auditRow = {
        ...estimate,
        status: estimate.viewed_at ? 'viewed' : 'sent',
        estimate_data: raceBundle
          ? { ...preAcceptSansSnapshot, sendSnapshot: raceBundle }
          : preAcceptSansSnapshot,
      };
      await saveEstimatePricingAuditSnapshot(auditRow, { trigger: 'send', sendMethod });
    } catch (auditErr) {
      logger.warn(`[admin-estimates] superseded-send pricing audit snapshot failed (state stands): ${auditErr.message}`);
    }
    // Superseded anchor: a concurrent accept/decline won the anchor row while
    // channels were in flight. Hand claimed siblings back rather than publish
    // a group whose anchor is no longer in a sent state — the operator can
    // re-send from a sibling if the group should still go out.
    await releaseGroupSiblingClaims(claimedGroupSiblings);
    return {
      sent: true,
      superseded: true,
      partialFailure: failedChannels.length > 0,
      channels,
      sentChannels,
      failedChannels,
    };
  }

  // Multi-property group publication: sending the anchor publishes its sibling
  // estimates too — the customer's ONE link renders every property, and each
  // sibling's own token must be acceptable, which requires sent status. Expiry
  // aligns to this send. Follow-up state is PRE-BURNED (booleans true, and the
  // engagement sweeps key on the same flags): the customer got one message for
  // the whole group, so only the anchor may ever drive follow-up comms —
  // sibling rows must never re-message the same person about the same link.
  // Publishes ONLY the rows this send claimed pre-delivery (validated
  // sendable + moved to 'sending' by claimGroupSiblingsForPublish) — a row
  // that lost the claim, or was accepted mid-flight, keeps its own state.
  // Per-sibling, each publication freezes the sibling's own send snapshot
  // (codex #3244 r2: without it the sibling link reprices live, so a pricing
  // change after the group message could alter what the customer accepts).
  // A failed publication retries; a sibling that still can't publish is
  // RELEASED back to its prior state (visible as unsent, operator re-sends)
  // rather than left dangling in 'sending' for the stale-claim sweep to
  // mislabel — and the failure is surfaced on the send result instead of
  // silently reporting a fully-published group.
  let groupPublicationFailures = 0;
  if (estimate.estimate_group_id && claimedGroupSiblings.length) {
    for (const sibling of claimedGroupSiblings) {
      let published = false;
      for (let attempt = 1; attempt <= 3 && !published; attempt += 1) {
        try {
          let siblingSnapshotPatch = { groupPublishedByEstimateId: estimate.id };
          // A snapshot whose pricing bundle failed is NOT a freeze — the
          // public page would fall back to live repricing, exactly what the
          // snapshot exists to prevent (codex #3244 r7). Treat it like any
          // other publication failure: throw into the retry loop; after the
          // final attempt the sibling is released for an operator re-send.
          // A sibling is delivered by the anchor's handoff — the same
          // real-channel test decides whether its scope stamp moves.
          const siblingExpiry = proposalExpiry(sibling) || ordinaryGroupExpiry;
          const snapshot = stampChannels.length
            ? await buildEstimateSendSnapshot({ ...sibling, expires_at: siblingExpiry }, now, { deliveredAt: lastDeliveredAt })
            : (parseEstimateData(sibling.estimate_data) || {});
          if (stampChannels.length && (!snapshot?.sendSnapshot || snapshot.sendSnapshot.pricingBundleError)) {
            throw new Error(`sibling send snapshot did not freeze pricing${snapshot?.sendSnapshot?.pricingBundleError ? `: ${snapshot.sendSnapshot.pricingBundleError}` : ''}`);
          }
          const siblingDeliveryStatePatch = stampChannels.length > 0
            ? publishedSiblingDeliveryPatch(sibling, deliveryStatePatch.deliveryState, lastDeliveredAt)
            : {};
          siblingSnapshotPatch = { ...siblingSnapshotPatch,
            ...(stampChannels.length ? { sendSnapshot: snapshot.sendSnapshot } : {}), ...siblingDeliveryStatePatch };
          const updated = await publishClaimedGroupSibling(estimate, sibling, siblingExpiry, siblingSnapshotPatch);
          if (!updated) {
            // Zero rows is EITHER a mid-publication acceptance (price-locked,
            // handled below) OR a clarify hold stamped after the claim — a
            // still-'sending', unlocked, held row must not be reported as
            // published and left customer-viewable behind the anchor link
            // (codex r2 P1 on #3804): throw into the retry loop, whose final
            // attempt releases the sibling for the operator.
            const fresh = await db('estimates').where({ id: sibling.id }).first('status', 'price_locked_at', 'estimate_data');
            if (fresh && String(fresh.status) === 'sending' && !fresh.price_locked_at && siblingRepricePending(fresh)) {
              throw new Error('sibling is held for a re-price (a clarify answer replaces its dollars or address) — not published');
            }
          }
          published = true;
          // The sibling's link went out with this real handoff: take its roof points copy now, under the same handoff
          // time its delivery state gets below (never throws).
          if (stampChannels.length > 0) await Promise.all([freezeRoofPointsForEstimate(sibling, { deliveredAt: lastDeliveredAt }), freezeExclusionStudioForEstimate(sibling, { deliveredAt: lastDeliveredAt, claimedEstimateData: sibling.estimate_data }), freezeWalkthroughPhotosForEstimate(sibling, { deliveredAt: lastDeliveredAt })]);
          // A sibling is a delivered row of its own after the confirmed
          // handoff — same telemetry as the anchor (a fallback sibling
          // behind a SERVER anchor was invisible before; GH codex P2 on
          // #3750) — on BOTH paths below: a sibling accepted mid-publication
          // (guarded update zero-rowed by price_locked_at) was exposed just
          // the same (GH codex P2 r3).
          shadowLogFallbackDelivery(sibling, { handoff: stampChannels.length > 0 });
          if (!updated) {
            await recordTerminalSiblingDelivery(sibling, snapshot, { delivered: stampChannels.length > 0, sendMethod, deliveryStatePatch: siblingDeliveryStatePatch });
          } else {
            await snapshotPublishedSibling(sibling, siblingSnapshotPatch, { now, nextExpiresAt, sendMethod });
          }
        } catch (e) {
          logger.error(`[admin-estimates] sibling ${sibling.id} publication attempt ${attempt} failed: ${e.message}`);
          if (attempt === 3) {
            groupPublicationFailures += 1;
            await releaseGroupSiblingClaims([sibling]);
          }
        }
      }
    }
    const publishedCount = claimedGroupSiblings.length - groupPublicationFailures;
    logger.info(`[admin-estimates] group ${estimate.estimate_group_id}: published ${publishedCount}/${claimedGroupSiblings.length} sibling estimate(s) with anchor ${estimate.id}${groupPublicationFailures ? ` (${groupPublicationFailures} released for re-send)` : ''}`);
  }
  // A sibling that was ALREADY sent/viewed before joining the group (operator
  // added a property to a live estimate) is public with its OWN expiry and
  // follow-up state (codex #3244 r4): left alone it keeps sending its own
  // reminders alongside the group's anchor and drops off the combined link
  // when its earlier expiry hits. Reconcile without any channel delivery:
  // align expiry forward-only and pre-burn the follow-up flags — the group's
  // anchor owns all further comms. Status/snapshot untouched (their original
  // send froze them).
  if (estimate.estimate_group_id) {
    const liveSiblings = () => db('estimates')
      .where({ estimate_group_id: estimate.estimate_group_id })
      .whereNot({ id: estimate.id })
      .whereIn('status', ['sent', 'viewed'])
      .whereNull('archived_at')
      .whereNull('price_locked_at');
    try {
      await reconcilePublishedGroupSiblings(estimate, ordinaryGroupExpiry);
    } catch (e) {
      logger.warn(`[admin-estimates] live-sibling group reconciliation failed for estimate ${estimate.id}: ${e.message}`);
    }
    // The combined link this REAL handoff delivered carries each live
    // sibling's frozen scope too, so that scope joins its history at the
    // GROUP handoff instant: the triage sweep pairs a cited revision only
    // with sibling revisions of the same instant, and a sibling stamped
    // only at its own earlier send would drop out of a genuinely complete
    // group quote (codex #3811 r34 P2). ONE statement, reading the row's
    // snapshot as it is at write time — a customer's bond / interior /
    // service-mix selection landing on the sibling between a read and a
    // write deliberately drops pricingBundle / tierDiscounts, and a
    // rebuilt snapshot would restore the pre-selection pricing (r35 P1).
    // Only the history key is set; scope and pricing are never touched.
    // Same cap as scopeRevision; a non-array history is replaced.
    if (stampChannels.length > 0) {
      try {
        const history = "CASE WHEN jsonb_typeof(estimate_data->'sendSnapshot'->'scopeHistory') = 'array' THEN estimate_data->'sendSnapshot'->'scopeHistory' ELSE '[]'::jsonb END";
        const appended = `(${history} || jsonb_build_array(jsonb_build_object('deliveredAt', ?::text, 'scope', estimate_data->'sendSnapshot'->'scope')))`;
        await liveSiblings()
          .whereRaw("jsonb_typeof(estimate_data->'sendSnapshot'->'scope'->'lines') = 'array'")
          .update({
            estimate_data: db.raw(
              `jsonb_set(estimate_data, '{sendSnapshot,scopeHistory}', (SELECT COALESCE(jsonb_agg(e ORDER BY ord), '[]'::jsonb) FROM jsonb_array_elements(${appended}) WITH ORDINALITY AS h(e, ord) WHERE ord > jsonb_array_length(${appended}) - ?), true)`,
              [lastDeliveredAt, lastDeliveredAt, DELIVERY_HISTORY_MAX],
            ),
          });
      } catch (e) {
        logger.warn(`[admin-estimates] live-sibling scope stamp failed for estimate ${estimate.id}: ${e.message}`);
      }
    }
  }

  try {
    // stampChannels: only channels that actually delivered a REAL send gate
    // the loose first-response stamp (partial 'both' sends are permitted
    // above; sentinel-suppressed sms legs are excluded).
    await markLinkedLeadEstimateSent({ estimateId: estimate.id, sendMethod, sentChannels: stampChannels });
  } catch (e) {
    logger.warn(`[admin-estimates] linked lead status update failed for estimate ${estimate.id}: ${e.message}`);
  }

  try {
    // The audit basis must be UNCONTAMINATED by acceptance yet include a
    // proposal save that legitimately committed mid-send (GH codex P1 both
    // ways): freshForSnapshot — the same row the delivery itself rendered
    // from — is the basis UNLESS acceptance already rewrote it, in which
    // case the pre-delivery claimed row is; this delivery's built bundle
    // is grafted either way, and status/sent_at/expiry reflect the
    // published values.
    const acceptedMidSend = !!freshForSnapshot.accepted_at
      || freshForSnapshot.status === 'accepted'
      || !!freshForSnapshot.price_locked_at;
    const basisRow = acceptedMidSend ? estimate : freshForSnapshot;
    let basisData = basisRow.estimate_data;
    if (typeof basisData === 'string') { try { basisData = JSON.parse(basisData); } catch { basisData = {}; } }
    const auditAnchor = {
      ...basisRow,
      status: basisRow.viewed_at ? 'viewed' : 'sent',
      sent_at: now,
      expires_at: nextExpiresAt,
      // No validated bundle ⇒ no sendSnapshot at all in the anchor: a
      // prior send's frozen pricing must not be recorded as this send's
      // customer-shown truth (codex pre-push P1).
      estimate_data: builtSendSnapshot
        ? { ...(basisData || {}), sendSnapshot: builtSendSnapshot }
        : (() => { const { sendSnapshot: _stale, ...rest } = basisData || {}; return rest; })(),
    };
    await saveEstimatePricingAuditSnapshot(auditAnchor, {
      trigger: 'send',
      sendMethod,
    });
  } catch (e) {
    logger.warn(`[admin-estimates] pricing audit snapshot failed for estimate ${estimate.id}: ${e.message}`);
  }

  // Learning loop: stamp the draft→sent edit-distance event for AI-composed
  // drafts (first send only; the ledger's unique constraint makes resends
  // no-ops). The claimed snapshot — not a re-read — feeds the diff so a
  // customer accepting right after delivery can't have their own choices
  // counted as operator edits. Fail-soft — never blocks the send result.
  try {
    const { recordSentLearningEvent } = require('../services/estimate-learning');
    await recordSentLearningEvent({ estimateId: estimate.id, sentRow: estimate });
  } catch (e) {
    logger.warn(`[admin-estimates] learning event failed for estimate ${estimate.id}: ${e.message}`);
  }

  // Fire-and-forget: enroll the customer in the estimate_sent follow-up
  // automation (lands ~2h later with a neighborly "any questions?" note).
  // Enrollment is deduped by customer id when present, otherwise by lead
  // email, so re-sends of the same lead estimate won't spam. The estimate id
  // rides along: the runner drops the follow-up once it is accepted.
  if (fieldFindingPub.shouldEnrollEstimateSentFollowup(estimate)) {
    try {
      const AutomationRunner = require('../services/automation-runner');
      const parts = (estimate.customer_name || '').trim().split(/\s+/).filter(Boolean);
      // The enrollment's first_name is only the automation's {{first_name}} merge value: a
      // linked customer with no first name gets the same 'there' greeting as the delivery,
      // never their surname, and the whole estimate name stays the last name.
      const greetingToken = await estimateGreetingFirstToken(db, estimate);
      await AutomationRunner.enrollCustomer({
        templateKey: 'estimate_sent',
        customer: {
          id: estimate.customer_id || null,
          email: estimate.customer_email,
          first_name: greetingToken || (parts.length ? 'there' : ''),
          last_name: (greetingToken ? parts.slice(1) : parts).join(' ') || '',
        },
        context: { estimateId: estimate.id },
      });
    } catch (e) {
      logger.warn(`[admin-estimates] estimate_sent enroll failed: ${e.message}`);
    }
  }

  return {
    sent: true,
    partialFailure: failedChannels.length > 0,
    ...(groupPublicationFailures > 0 ? { groupPublicationFailures } : {}),
    channels,
    sentChannels,
    failedChannels, ...walkthroughFreezeField(walkthroughFreeze),
  };
}

// Export for cron usage
router.sendEstimateNow = sendEstimateNow;

// GET /api/admin/estimates/lead-auto-send/preview — read-only dry-run audit.
// Uses the same config as the scan, including the created-after cutoff
// (LEAD_ESTIMATE_AUTO_SEND_CREATED_AFTER, read from the environment only, never
// from the query string): unset or unparseable lists no candidates.
router.get('/lead-auto-send/preview', async (req, res, next) => {
  try {
    const config = leadEstimateAutoSendConfigFromEnv({
      ...process.env,
      LEAD_ESTIMATE_AUTO_SEND_DELAY_MINUTES:
        req.query.delayMinutes || req.query.delay_minutes || process.env.LEAD_ESTIMATE_AUTO_SEND_DELAY_MINUTES,
      LEAD_ESTIMATE_AUTO_SEND_LIMIT:
        req.query.limit || process.env.LEAD_ESTIMATE_AUTO_SEND_LIMIT,
      LEAD_ESTIMATE_AUTO_SEND_STALE_CLAIM_MINUTES:
        req.query.staleClaimMinutes || req.query.stale_claim_minutes || process.env.LEAD_ESTIMATE_AUTO_SEND_STALE_CLAIM_MINUTES,
      LEAD_ESTIMATE_AUTO_SEND_ALLOWED_REVIEW_REASONS:
        req.query.allowedReviewReasons || req.query.allowed_review_reasons || process.env.LEAD_ESTIMATE_AUTO_SEND_ALLOWED_REVIEW_REASONS,
      LEAD_ESTIMATE_AUTO_SEND_METHOD:
        req.query.sendMethod || req.query.send_method || process.env.LEAD_ESTIMATE_AUTO_SEND_METHOD,
    });
    const audit = await previewLeadEstimateAutoSendAudit({
      config,
      limit: config.limit,
    });
    res.json({ success: true, dryRun: true, ...audit });
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/estimates/actuals-variance — estimate-vs-actuals systematic
// bias per service line (sample sizes + average deltas; positive = actuals
// ran OVER the estimate). Ledger written nightly by the estimate-actuals cron.
router.get('/actuals-variance', async (req, res, next) => {
  try {
    const days = Math.min(365, Math.max(7, parseInt(req.query.days, 10) || 90));
    const { varianceSummary } = require('../services/estimate-actuals');
    const serviceLines = await varianceSummary({ days });
    res.json({ success: true, days, serviceLines });
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/estimates/win-loss-slices — resolved-only win/loss rates
// sliced by the property-lookup profile's fieldVerifyFlags (clean vs
// flagged, per flag field, per priority) and by price band, plus the
// recurring-band × flag cross, plus (estimator audit 2026-08-29) loss
// dispositions, service-line / lead-source / WaveGuard-tier win rates and
// the sent-cohort funnel. Won = accepted; lost = declined/expired — same
// semantics as the client's PipelineAnalytics. Read-only analytics.
router.get('/win-loss-slices', async (req, res, next) => {
  try {
    const days = Math.min(365, Math.max(7, parseInt(req.query.days, 10) || 90));
    const { winLossSlices } = require('../services/estimate-winloss');
    const slices = await winLossSlices({ days });
    res.json({ success: true, ...slices });
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/estimates/source-performance — drafted→sent funnel, close
// rate, send latency, and AI-draft edit stats per estimate source (learning
// loop). Won/lost mirror win-loss-slices semantics; edit stats read the
// estimate_learning_events ledger. Read-only analytics.
router.get('/source-performance', async (req, res, next) => {
  try {
    const days = Math.min(365, Math.max(7, parseInt(req.query.days, 10) || 90));
    const { sourcePerformance } = require('../services/estimate-source-performance');
    const report = await sourcePerformance({ days });
    res.json({ success: true, ...report });
  } catch (err) {
    next(err);
  }
});

// Free-text filter for the estimates list. EVERY column here is
// table-qualified on purpose: the list query leftJoins `technicians`, and
// that table grew its own `address` column in the payroll-profile migration
// (20260428000007_technicians_payroll_profile). An unqualified `address`
// therefore compiles to a Postgres "column reference \"address\" is
// ambiguous" error, and every admin estimate search — by name, phone, or
// address alike — 500'd instead of returning rows. Qualify anything added
// here, even when the column is unique on `estimates` today.
const ESTIMATE_SLUG_SEARCH_RE = /^#?est[-\s]+\d+(?:[-\s]+\d+)*$/i;

function normalizedEstimateSlugSearch(search) {
  if (typeof search !== 'string') return null;
  const trimmed = search.trim();
  if (!ESTIMATE_SLUG_SEARCH_RE.test(trimmed)) return null;
  return trimmed.replace(/^#/, '').replace(/[\s-]+/g, '-');
}

function applyEstimateSearchFilter(query, search, selectedQuote) {
  if (selectedQuote !== undefined) {
    if (typeof selectedQuote !== 'string' || !ESTIMATE_UUID_RE.test(selectedQuote)) {
      throw Object.assign(new Error('Invalid quote ID'), { status: 400 });
    }
    query = query.where('estimates.id', selectedQuote);
  }
  if (!search) return query;
  const slugSearch = normalizedEstimateSlugSearch(search);
  return applyListSearch(query, slugSearch || search, {
    nameExprs: ['estimates.customer_name'],
    textExprs: [
      ...(slugSearch ? ['estimates.estimate_slug'] : []),
      'estimates.customer_name',
      'estimates.customer_phone',
      'estimates.customer_email',
      'estimates.address',
    ],
    phoneExprs: ['estimates.customer_phone'],
  });
}

// The proposal's recurring lines when ALL of them are priced per-application
// lines (a flat-monthly or unknown-cadence line means the plan is not
// described by application); otherwise null.
function recurringPerApplicationLines(proposal) {
  if (!proposal || proposal.enabled === true) return null;
  if ((proposal.programs || []).length > 0 || (proposal.correctiveWork || []).length > 0) return null;
  const recurring = (proposal.buildings || [])
    .flatMap((b) => b.lineItems || [])
    .filter((l) => l.frequency !== 'one_time');
  if (recurring.length === 0) return null;
  if (!recurring.every((l) => l.frequency === 'per_application'
    && Number(l.amount) > 0 && Number(l.visitsPerYear) > 0 && l.taxable !== true)) return null;
  return recurring.map((l) => ({
    // The synthesized description is "<name> — N applications/yr"; the card prints the count itself.
    label: String(l.description || '').replace(/\s+—\s+\d+\s+applications\/yr\s*$/, '').trim() || 'Recurring service',
    amount: Math.round(Number(l.amount) * 100) / 100,
    visitsPerYear: Math.round(Number(l.visitsPerYear)),
  }));
}

// Per-application price lines for the Pipeline card (admin-only, read-only).
// ONE source: normalizeProposal(row, { recurringMode: 'per_application' }), the
// authority the estimate PDF and delivery emails read. It runs on the FROZEN
// send snapshot (no live repricing, so the list stays cheap) and only returns
// lines that already reconcile to the row's stored totals; anything else gives
// null and the card shows exactly what it showed before. Skipped for commercial
// proposals, quote-required rows, one-time-only plans, annual prepay sales and
// customers who keep monthly billing. Never throws: one bad row never breaks
// the list.
function perApplicationLinesForRow(row, estData) {
  try {
    if (!row || String(row.category || '').toUpperCase() === 'COMMERCIAL') return null;
    if (isCommercialProposalData(estData)) return null;
    // Recursive check (nested result.recurring.services[*].quoteRequired included), the same one the send gate uses.
    if (row.quote_required === true || estimateDataHasQuoteRequirement(estData)) return null;
    if (!(parseFloat(row.monthly_total || 0) > 0)) return null;
    return recurringPerApplicationLines(normalizeProposal(row, { recurringMode: 'per_application' }));
  } catch (err) {
    logger.warn(`[admin-estimates] per-application lines unavailable for estimate ${row?.id}: ${err.message}`);
    return null;
  }
}

// Fills `perApplicationById` for the page's rows. Rows with no frozen
// per-application lines cost nothing; the rest are checked against the
// annual-prepay sale (one batched query) and the billing lane. A closed offer
// (accepted, declined, expired, archived, held, call-blocked) shows the lane it
// was SENT in (sentBundleBillsPerApplication), the lane the staff PDF's frozen
// view prints, so a later change to the customer's billing never rewrites an
// old quote. An offer that can still be accepted (isEstimateAcceptActive, no
// call-side block) shows the price only while the customer page still sells
// exactly that snapshot in that lane: sent per application, billed per
// application today (what accepting would bill), and served as is
// (sentSnapshotServesAsIs; a rejected snapshot is rebuilt from live pricing).
async function perApplicationByEstimateId(estimates, parsedDataById, callBlocks) {
  const out = new Map();
  const candidates = [];
  for (const e of estimates) {
    const lines = perApplicationLinesForRow(e, parsedDataById.get(e.id));
    if (lines) candidates.push({ row: e, lines });
  }
  if (!candidates.length) return out;
  let prepaidIds = new Set();
  try {
    if (await db.schema.hasTable('annual_prepay_terms')) {
      const rows = await db('annual_prepay_terms')
        .whereIn('source_estimate_id', candidates.map((c) => c.row.id))
        .select('source_estimate_id');
      prepaidIds = new Set(rows.map((r) => r.source_estimate_id));
    }
  } catch (err) {
    // Unknown prepay state: show nothing rather than risk a wrong cadence.
    logger.warn(`[admin-estimates] prepay lookup failed for the per-application card view: ${err.message}`);
    return out;
  }
  const todo = candidates.filter((c) => !prepaidIds.has(c.row.id));
  const { sentBundleBillsPerApplication } = require('../services/estimate-proposal-billing');
  const liveRows = todo.map((c) => c.row).filter((row) => isEstimateAcceptActive(row) && !callBlocks.has(row.id));
  const liveIds = new Set(liveRows.map((row) => row.id));
  const perApplicationToday = await rowsBilledPerApplicationToday(liveRows);
  const stillSold = (row) => {
    const data = parsedDataById.get(row.id);
    return perApplicationToday.has(row.id) && sentSnapshotServesAsIs(data?.sendSnapshot?.pricingBundle, row, data);
  };
  for (const c of todo) {
    if (sentBundleBillsPerApplication(c.row) && (!liveIds.has(c.row.id) || stillSold(c.row))) out.set(c.row.id, c.lines);
  }
  return out;
}

// The ids of the offers (that can still be accepted) whose accept would bill
// per application TODAY. Batched: ONE schema probe (cached in the billing
// module), then the customer each row's accept lands on, in the accept's own
// order (resolveProspectiveAcceptCustomer): the linked customer; for an
// UNLINKED grouped row, the owner of its linked sibling
// (resolveGroupedEstimateOwnerIds); otherwise the phone match
// (matchAcceptCustomersByPhoneBatch, the same rules as
// matchAcceptCustomerByPhone). Each step is one query (phones: one per 500),
// so a limit=all list costs a constant number of queries. A customer who keeps
// monthly membership bills monthly; no match, or an ambiguous one, is
// per-application, as the resolver answers. A row the phone batch cannot judge
// (unresolved) or whose customer could not be read is unknown, and so is every
// row when a lookup fails: no price line.
async function rowsBilledPerApplicationToday(rows) {
  const ids = new Set();
  if (!rows.length) return ids;
  const { customerPreservesMonthlyMembership } = require('../services/billing-cadence');
  try {
    if (!(await require('../services/estimate-proposal-billing').perApplicationBillingColumnsExist())) return ids;
    const unlinked = rows.filter((row) => !row.customer_id);
    const ownerIds = unlinked.length
      ? await require('../services/recurring-card-on-file').resolveGroupedEstimateOwnerIds(unlinked, db)
      : new Map();
    const customerIdOf = (row) => row.customer_id || ownerIds.get(row.id) || null;
    const customerIds = [...new Set(rows.map(customerIdOf).filter(Boolean))];
    const customers = customerIds.length
      ? await db('customers').whereIn('id', customerIds).select('id', 'pipeline_stage', 'monthly_rate', 'billing_mode')
      : [];
    const byId = new Map(customers.map((c) => [c.id, c]));
    const phoneRows = unlinked.filter((row) => !ownerIds.has(row.id));
    const verdicts = phoneRows.length
      ? await require('./estimate-public').matchAcceptCustomersByPhoneBatch(phoneRows, db)
      : new Map();
    for (const row of rows) {
      const customerId = customerIdOf(row);
      let customer = null;
      if (customerId) {
        customer = byId.get(customerId);
        if (!customer) continue;
      } else {
        const verdict = verdicts.get(row.id);
        if (!verdict) continue;
        customer = verdict.match || null;
      }
      if (customer && customerPreservesMonthlyMembership(customer)) continue;
      ids.add(row.id);
    }
  } catch (err) {
    logger.warn(`[admin-estimates] billing lane unavailable for the per-application card view: ${err.message}`);
    ids.clear();
  }
  return ids;
}

// Accepted rows that have a recorded acceptance (terms_version set AND a
// estimate_acceptances row), the same condition the record helper uses.
async function acceptanceRecordIdSet(estimates) {
  const ids = estimates.filter((e) => e.status === 'accepted' && e.terms_version).map((e) => e.id);
  if (!ids.length) return new Set();
  try {
    const rows = await db('estimate_acceptances').whereIn('estimate_id', ids).distinct('estimate_id');
    return new Set(rows.map((r) => r.estimate_id));
  } catch (err) {
    logger.warn(`[admin-estimates] acceptance record lookup failed: ${err.message}`);
    return new Set();
  }
}

// GET /api/admin/estimates — list
router.get('/', async (req, res, next) => {
  try {
    const { status, search, source, page = 1, limit = 50, archived: archivedRaw } = req.query;
    const includePricingRisk = ['1', 'true', 'yes'].includes(String(req.query.pricingRisk || '').toLowerCase());
    const sentOnly = ['1', 'true', 'yes'].includes(String(req.query.sentOnly || req.query.sent_only || '').toLowerCase());
    // archived=only → archived-only view. archived=all → include both.
    // Default (unset / any other value) → hide archived.
    const archived = archivedRaw === 'only' || archivedRaw === '1' || archivedRaw === 'true'
      ? 'only'
      : archivedRaw === 'all'
      ? 'all'
      : 'hide';

    let query = estimateListQuery(db, {
      status,
      sentOnly,
      sources: source ? source.split(',') : null,
      archived,
    });
    query = applyEstimateSearchFilter(query, search, req.query.selectedQuote);

    let estimates;
    if (limit === 'all') {
      estimates = await query.limit(ESTIMATE_LIST_LIMIT);
    } else {
      const lim = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 500);
      const pg = Math.max(parseInt(page, 10) || 1, 1);
      const offset = (pg - 1) * lim;
      estimates = await query.limit(lim).offset(offset);
    }

    // Short-link click telemetry per estimate (summed counts, newest click), the read the Call today push shares.
    const ids = estimates.map((e) => e.id);
    const clickStats = await clickStatsByEstimateId(db, ids);

    // The newest outline per estimate and program: each program's packets (service-outline-programs.js: Tree & Shrub,
    // Pest Control, Mosquito) apart; every other packet is lawn.
    let outlineByEstimateId = new Map();
    const programOutlines = new Map(Object.keys(OUTLINE_PROGRAMS).map((line) => [line, new Map()]));
    const livePrograms = Object.entries(OUTLINE_PROGRAMS).filter(([, program]) => program.live());
    if (ids.length) {
      try {
        const outlineRows = await db('service_outline_packets')
          .whereIn('estimate_id', ids)
          .orderBy('created_at', 'desc')
          .select(
            'id',
            'estimate_id',
            'service_line',
            'status',
            'validation_status',
            'turf_type',
            'sent_at',
            'first_viewed_at',
            'last_viewed_at',
            'view_count',
            'revoked_at',
            'expires_at',
            'created_at',
            'summary_json',
            'content_json',
            'content_library_version',
            'protocol_version',
            'product_registry_version',
            'template_version',
          );
        const outlineIds = outlineRows.map((row) => row.id).filter(Boolean);
        let outlineEventStats = new Map();
        if (outlineIds.length) {
          const eventRows = await db('service_outline_events')
            .whereIn('packet_id', outlineIds)
            .whereIn('event_type', ['cta_clicked'])
            .groupBy('packet_id')
            .select('packet_id')
            .count({ cta_click_count: '*' })
            .max({ last_cta_clicked_at: 'created_at' });
          outlineEventStats = new Map(eventRows.map((row) => [row.packet_id, row]));
        }
        for (const row of outlineRows) {
          const program = outlineProgram(row.service_line);
          const byEstimate = program ? programOutlines.get(row.service_line) : outlineByEstimateId;
          if (!row.estimate_id || byEstimate.has(row.estimate_id)) continue;
          const stats = outlineEventStats.get(row.id) || {};
          const currentContentLibraryVersion = program ? program.contentLibraryVersion() : contentLibraryVersion();
          const currentProtocolVersion = program ? program.protocolVersion() : protocolVersion();
          const staleReasons = [
            row.content_library_version !== currentContentLibraryVersion ? 'content library updated' : null,
            row.protocol_version !== currentProtocolVersion ? 'protocol updated' : null,
            row.product_registry_version !== PRODUCT_REGISTRY_VERSION ? 'product facts updated' : null,
            row.template_version !== TEMPLATE_VERSION ? 'template updated' : null,
          ].filter(Boolean);
          byEstimate.set(row.estimate_id, {
            id: row.id,
            status: row.status,
            validationStatus: row.validation_status,
            turfType: row.turf_type,
            sentAt: row.sent_at,
            firstViewedAt: row.first_viewed_at,
            lastViewedAt: row.last_viewed_at,
            viewCount: row.view_count || 0,
            revokedAt: row.revoked_at,
            expiresAt: row.expires_at,
            createdAt: row.created_at,
            ctaClickCount: Number(stats.cta_click_count || 0),
            lastCtaClickedAt: stats.last_cta_clicked_at || null,
            productCardCount: Number(row.summary_json?.productCardCount || row.content_json?.productCards?.length || 0),
            contentLibraryVersion: row.content_library_version,
            protocolVersion: row.protocol_version,
            productRegistryVersion: row.product_registry_version,
            templateVersion: row.template_version,
            currentContentLibraryVersion,
            currentProtocolVersion,
            currentProductRegistryVersion: PRODUCT_REGISTRY_VERSION,
            currentTemplateVersion: TEMPLATE_VERSION,
            stale: staleReasons.length > 0,
            staleReasons,
          });
        }
      } catch (err) {
        logger.warn(`[admin-estimates] service outline summary unavailable: ${err.message}`);
      }
    }

    // Cross-reference confirmed appointments so the UI can flag estimates
    // whose customer is already on the schedule. Two paths in priority order:
    //   1) Linked: call-recording-processor stitches the scheduled_services.id
    //      it just created into estimate.estimate_data.scheduled_service_id
    //      when the same call produced both. That's an exact match.
    //   2) Fallback: the customer simply has *some* upcoming confirmed
    //      service. Less precise (e.g. an unrelated quarterly visit), but
    //      still a useful signal — flagged with linked:false so the UI can
    //      soften the wording.
    const customerIdsForAppt = [...new Set(estimates.map((e) => e.customer_id).filter(Boolean))];
    const linkedSvcIds = new Set();
    for (const e of estimates) {
      let data = e.estimate_data;
      if (typeof data === 'string') { try { data = JSON.parse(data); } catch { data = null; } }
      if (data?.scheduled_service_id) linkedSvcIds.add(data.scheduled_service_id);
    }
    const apptByLinkedId = new Map();
    const apptBySourceEstimateId = new Map();
    const nextApptByCustomer = new Map();
    if (customerIdsForAppt.length || linkedSvcIds.size || ids.length) {
      // Compare scheduled_date (YYYY-MM-DD in ET) against today in ET so a
      // late-night UTC server doesn't show today's appointment as past.
      const todayET = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
      const apptRows = await db('scheduled_services')
        .where('status', 'confirmed')
        .where('scheduled_date', '>=', todayET)
        .where(function () {
          if (customerIdsForAppt.length) this.whereIn('customer_id', customerIdsForAppt);
          if (linkedSvcIds.size) this.orWhereIn('id', [...linkedSvcIds]);
          if (ids.length) this.orWhereIn('source_estimate_id', ids);
        })
        .orderBy('scheduled_date', 'asc')
        .orderBy('window_start', 'asc')
        .select('id', 'customer_id', 'source_estimate_id', 'scheduled_date', 'window_start', 'window_display', 'service_type');
      for (const row of apptRows) {
        apptByLinkedId.set(row.id, row);
        if (row.source_estimate_id && !apptBySourceEstimateId.has(row.source_estimate_id)) {
          apptBySourceEstimateId.set(row.source_estimate_id, row);
        }
        if (row.customer_id && !nextApptByCustomer.has(row.customer_id)) {
          nextApptByCustomer.set(row.customer_id, row);
        }
      }
    }

    // Standing record-based flag for accepted estimates with zero live/completed non-assessment visits (owner 2026-12-07).
    const unscheduledAcceptedIds = await require('../services/accepted-unscheduled-estimates').safeFindAcceptedUnscheduledIds(db, estimates, logger);

    const pricingRiskById = new Map();
    if (includePricingRisk && estimates.length) {
      try {
        const batch = await buildEstimatePricingRiskBatch(estimates);
        for (const [id, risk] of batch.entries()) pricingRiskById.set(id, risk);
      } catch (err) {
        for (const estimate of estimates) {
          pricingRiskById.set(estimate.id, {
            status: 'warning',
            hasRisk: true,
            missingCogsCount: 0,
            lowMarginCount: 0,
            warningCount: 1,
            margin: null,
            estimatedCost: 0,
            labels: ['Audit Unavailable'],
            error: err.message,
          });
        }
      }
    }

    // Parsed once: the per-application lines and the row payload read the same data.
    const parsedDataById = new Map(estimates.map((e) => [e.id, parseEstimateData(e.estimate_data)]));
    // The /data gate, judged per row: its row verdicts (the staff draft preview,
    // or a row the customer page shows), then the call-side verdict for the
    // rows it would serve (callSideBlocksForEstimates, one batched read; fails
    // closed). A blocked row is neither previewable nor acceptable.
    const servedRows = estimates.filter((e) => adminDraftPreviewEligible(e, '1') || isEstimateCustomerViewable(e));
    const callBlocks = await callSideBlocksForEstimates(db, servedRows.map((e) => ({ id: e.id, status: e.status, data: parsedDataById.get(e.id) })));
    const staffPreviewableIds = new Set(servedRows.filter((e) => !callBlocks.has(e.id)).map((e) => e.id));
    const perApplicationById = await perApplicationByEstimateId(estimates, parsedDataById, callBlocks);
    const acceptanceRecordIds = await acceptanceRecordIdSet(estimates);
    // GATE_COMMISSION_SOLD_BY: null (no read, no key) while the gate is off.
    const soldByById = await loadSoldByForList(db, estimates);
    // Call list: the newest outbound call to each VIEWED row's phone, one batched read.
    // A failed read costs only the field (lastCalledAt stays null).
    const { lastCalledAtByEstimateId, lastCallOutcomeByEstimateId, stillDecidingByEstimateId, callTodayFields } = require('../services/estimate-call-list');
    let lastCalledById = new Map();
    try {
      lastCalledById = await lastCalledAtByEstimateId(db, estimates);
    } catch (err) {
      // Never err.message: a Knex error carries the SQL with its bindings, i.e. every customer
      // phone in the batch's whereIn (AGENTS.md, PII in logs). The driver code is enough.
      logger.warn(`[estimates] call-list lastCalledAt read failed (${err?.code || 'no code'})`);
    }
    // The newest call outcome tapped on each row (POST /:id/call-outcome), one batched read. A failed read marks every
    // row callOutcomeUnknown, and the shared rule then keeps it off Call today: a row someone logged must not come
    // back because the read failed (the 9 AM push sends nothing then).
    let lastCallOutcomeById = null;
    try {
      lastCallOutcomeById = await lastCallOutcomeByEstimateId(db, estimates.map((e) => e.id));
    } catch (err) {
      logger.warn(`[estimates] call-list call outcome read failed (${err?.code || 'no code'})`);
    }
    // What each customer said would help them decide (the estimate page's "Not ready yet?" sheet), one batched read.
    // A failed read costs only the field: the row then follows the plain 2h rule and shows no reason.
    let stillDecidingById = new Map();
    try {
      stillDecidingById = await stillDecidingByEstimateId(db, estimates.map((e) => e.id));
    } catch (err) {
      logger.warn(`[estimates] call-list still-deciding read failed (${err?.code || 'no code'})`);
    }

    res.json({
      estimates: estimates.map(e => {
        const estData = parsedDataById.get(e.id);
        const monthlyTotal = parseFloat(e.monthly_total || 0);
        const onetimeTotal = parseFloat(e.onetime_total || 0);
        const hasBeenSent = !!e.sent_at;
        const serviceLines = inferEstimateServiceLines({
          ...e,
          estimateData: estData,
          serviceInterest: e.service_interest,
          monthlyTotal,
          onetimeTotal,
        });
        const serviceInterest = e.service_interest || inferEstimateServiceInterest({
          ...e,
          estimateData: estData,
          monthlyTotal,
          onetimeTotal,
        });
        const linkedSvcId = estData?.scheduled_service_id || null;
        const linkedAppt = linkedSvcId ? apptByLinkedId.get(linkedSvcId) : null;
        const sourceLinkedAppt = apptBySourceEstimateId.get(e.id) || null;
        const fallbackAppt = e.customer_id ? nextApptByCustomer.get(e.customer_id) : null;
        const apptRow = linkedAppt || sourceLinkedAppt || fallbackAppt;
        const confirmedAppointment = apptRow ? {
          id: apptRow.id,
          scheduledDate: apptRow.scheduled_date,
          windowDisplay: apptRow.window_display,
          windowStart: apptRow.window_start,
          serviceType: apptRow.service_type,
          linked: !!(
            (linkedAppt && linkedAppt.id === apptRow.id)
            || (sourceLinkedAppt && sourceLinkedAppt.id === apptRow.id)
          ),
        } : null;
        return {
          id: e.id, estimateSlug: e.estimate_slug || null, customerName: e.customer_name,
          customerId: e.customer_id,
          address: e.address,
          customerEmail: e.customer_email,
          updatedAt: e.updated_at,
          monthlyTotal,
          onetimeTotal,
          // Per-application price lines for the card, or null (see perApplicationLinesForRow).
          perApplication: perApplicationById.get(e.id) || null,
          hasAcceptanceRecord: acceptanceRecordIds.has(e.id),
          // Whether the staff preview (?adminPreview=1) renders this row; a held,
          // invalidated, expired, archived or call-blocked row 404s there even for
          // staff, so the card opens the staff PDF instead.
          staffPreviewable: staffPreviewableIds.has(e.id),
          tier: e.waveguard_tier, createdBy: e.created_by_name,
          acceptedAt: e.accepted_at,
          scheduledAt: e.scheduled_at,
          expiresAt: e.expires_at,
          sendMethod: e.send_method,
          declinedAt: e.declined_at,
          viewCount: hasBeenSent ? e.view_count || 0 : 0,
          clickCount: parseInt(clickStats.get(e.id)?.click_count || 0, 10),
          createdAt: e.created_at,
          // The follow-up fields (status, phone, archivedAt, sentAt, views, click, follow-up, newest answered
          // call): one mapping shared with the 9 AM push (services/estimate-call-list.js callTodayFields).
          // undeliveredSelfServe also keeps the quote out of Going cold and Follow-up overdue, and its
          // mint stamp out of sentAt.
          ...callTodayFields(e, {
            lastClickedAt: clickStats.get(e.id)?.last_clicked_at,
            lastCalledAt: lastCalledById.get(e.id),
            lastCallOutcome: lastCallOutcomeById?.get(e.id),
            callOutcomeUnknown: !lastCallOutcomeById,
            stillDeciding: stillDecidingById.get(e.id),
            undeliveredSelfServe: require('../services/self-serve-estimates').isUndeliveredSelfServe(e.source, estData),
          }),
          source: e.source || 'manual',
          serviceInterest,
          serviceLines,
          leadSource: e.lead_source,
          leadSourceDetail: e.lead_source_detail,
          isPriority: e.is_priority,
          description: serviceInterest || e.notes,
          notes: e.notes,
          followUpCount: e.follow_up_count || 0,
          declineReason: e.decline_reason,
          disposition: e.disposition || null,
          dispositionSource: e.disposition_source || null,
          dispositionNote: e.disposition_note || null,
          competitorName: e.competitor_name || null,
          competitorPrice: e.competitor_price != null ? parseFloat(e.competitor_price) : null,
          token: e.token,
          showOneTimeOption: e.show_one_time_option,
          billByInvoice: e.bill_by_invoice,
          // The row offers "Send booking link" only when the route would not refuse it
          // on the row alone (recurring-only and invoice-mode offers never qualify).
          bookingLinkEligible: bookingLinkEligible(e, estData),
          // Scaffolds count: a disabled machine-seeded proposal must route
          // to the proposal builder, not the normal edit flow (revise
          // rejects COMMERCIAL rows).
          isCommercialProposal: isCommercialProposalData(estData),
          fixedBidValidity: hasFixedBidValidity(e),
          // Authoritative extend eligibility evaluated on the raw DB row (before
          // callTodayFields masks sentAt on undelivered self-serve quotes).
          extendEligible: isExtendEligibleRow(e),
          repricePending: siblingRepricePending(e),
          confirmedAppointment,
          needsScheduling: unscheduledAcceptedIds.has(String(e.id)),
          automation: leadEstimateAutomationSummary(estData),
          // Estimator-engine drafts keep their operator review material in
          // estimate_data (the notes COLUMN is customer-visible via the
          // public endpoint) — surface it here so the admin list can render
          // the lane + review reasons.
          estimatorEngine: estData?.estimatorEngine
            ? {
              lane: estData.estimatorEngine.lane || null,
              laneReasons: estData.estimatorEngine.laneReasons || [],
              reviewNotes: estData.estimatorEngine.reviewNotes || null,
              // Margin visibility (owner ruling: surfaced, never enforced):
              // the engine's report-only warnings ride the stored result —
              // without projecting them, an engine draft's review modal
              // shows no sub-35% signal (only the row badge does).
              marginWarnings: (() => {
                const result = estData?.result || estData?.engineResult || null;
                const list = result?.marginWarnings
                  || result?.recurring?.marginWarnings
                  || [];
                return Array.isArray(list) ? list.slice(0, 10) : [];
              })(),
            }
            : null,
          // ai_agent (IB quoting agent) drafts keep their reasoning /
          // assumptions / uncertainty in estimate_data for the same reason —
          // surface the operator review material so the pipeline can render
          // it before send.
          agentDraftReview: estData?.agentDraftReview
            ? {
              reasoning: estData.agentDraftReview.reasoning || null,
              assumptions: Array.isArray(estData.agentDraftReview.assumptions)
                ? estData.agentDraftReview.assumptions : [],
              uncertainty: Array.isArray(estData.agentDraftReview.uncertainty)
                ? estData.agentDraftReview.uncertainty : [],
              sqftSource: estData.agentDraftReview.sqftSource || null,
              belowTargetServices: Array.isArray(estData.agentDraftReview.marginCheck?.below_target_services)
                ? estData.agentDraftReview.marginCheck.below_target_services : [],
              // Priced lines whose margin could not be verified are a review
              // signal too — dropping this would show an unflagged badge for
              // a draft the engine could not fully vouch for.
              unverifiedLineCount: Number(estData.agentDraftReview.marginCheck?.unverified_line_count || 0),
              createdAt: estData.agentDraftReview.createdAt || null,
            }
            : null,
          ...soldByRowFields(soldByById, e.id),
          pricingRisk: pricingRiskById.get(e.id) || null,
          riskTypeNeedsReview: commercialRiskTypeReviewNeeded(estData),
          lawnServiceOutline: outlineByEstimateId.get(e.id) || null,
          // Each program whose gate is on: whether the estimate offers its outline, and its newest outline; off = neither key.
          ...Object.fromEntries(livePrograms.flatMap(([line, program]) => [
            [program.listKeys.available, serviceLines.some((line) => program.offeredOn(line, { monthlyTotal, estimateData: estData, pricingAuthority: e.pricing_authority || null }))],
            [program.listKeys.outline, programOutlines.get(line).get(e.id) || null],
          ])),
        };
      }),
      // Signals the ESTIMATE_LIST_LIMIT cap was hit, so the client can warn that
      // list-derived KPIs may be incomplete instead of silently undercounting.
      truncated: estimates.length >= ESTIMATE_LIST_LIMIT,
    });
  } catch (err) { next(err); }
});

// GET /api/admin/estimates/:id/acceptance — the recorded customer acceptance
// (terms version + text, time, device, masked IP) for an accepted estimate.
// Owner-only: the router's allowlist above only lets /:id and
// /:id/schedule-source through to staff. 404 when there is no record
// (staff "Mark Won" writes none).
router.get('/:id/acceptance', async (req, res, next) => {
  try {
    const estimate = await db('estimates').where({ id: req.params.id }).first();
    if (!estimate) return res.status(404).json({ error: 'Estimate not found' });
    // Strict: a failed read (or a record terms_version promises but the table lacks) is a server
    // error, never the 404 that means no acceptance record was ever committed.
    const record = await require('../services/estimate-acceptance-record').acceptanceRecordForEstimate(estimate, { strict: true });
    if (!record) return res.status(404).json({ error: 'No acceptance record for this estimate' });
    res.json({ acceptance: record });
  } catch (err) { next(err); }
});

// GET /api/admin/estimates/:id/pricing-audit — explain stored price, protocol,
// inventory COGS, and margin by estimate line.
router.get('/:id/pricing-audit', async (req, res, next) => {
  try {
    const estimate = await db('estimates').where({ id: req.params.id }).first();
    if (!estimate) return res.status(404).json({ error: 'Estimate not found' });
    const audit = await buildEstimatePricingAudit(estimate);
    audit.snapshot = await getLatestEstimatePricingAuditSnapshot(estimate.id);
    res.json(audit);
  } catch (err) { next(err); }
});

// GET /api/admin/estimates/:id/proposal — read the normalized commercial
// proposal (multi-building line items) + computed totals. Always returns a
// proposal: an authored one if present, otherwise a synthesized single-
// building fallback the operator can promote to a real proposal.
router.get('/:id/proposal', async (req, res, next) => {
  try {
    const estimate = await db('estimates').where({ id: req.params.id }).first();
    if (!estimate) return res.status(404).json({ error: 'Estimate not found' });
    const proposal = normalizeProposal(estimate);
    // Suggested tax rate (a fraction) for the builder's tax field: the same
    // canonical resolver the Generate-from-estimate draft uses (verified
    // exemption -> 0, county rate, FL commercial default), in strict mode: a
    // failed customer / exemption / county lookup is null (no autofill), never
    // the unchecked default labelled as the customer's rate. Never throws the read.
    // suggestedTaxSource names where the rate came from ("Sarasota County"); the
    // builder shows it beside the rate. Null whenever the rate is null.
    let suggestedTaxRate = null;
    let suggestedTaxSource = null;
    try {
      const { rate, source } = await require('../services/estimate-converter')
        .resolveCommercialPrepayTax(estimate.customer_id ?? null, { database: db, strict: true, propertyId: estimate.property_id || undefined });
      suggestedTaxRate = Number.isFinite(Number(rate)) ? Number(rate) : null;
      suggestedTaxSource = suggestedTaxRate === null ? null : (source || null);
    } catch (_) { suggestedTaxRate = null; suggestedTaxSource = null; }
    // Whether the customer has a verified tax exemption, from the calculator's own check (calculateTax answers it first for
    // a self-pay bill). No linked customer = false. A failed read is null: the builder then predicts nothing for any row.
    let taxExemptVerified = false;
    if (estimate.customer_id) {
      try {
        taxExemptVerified = Boolean(await require('../services/tax-calculator').findVerifiedExemption(estimate.customer_id));
      } catch (_) { taxExemptVerified = null; }
    }
    // Whose tax status the visit bills follow. Visit close resolves the Bill-To payer first (payer.resolveForInvoice in
    // complete-scheduled-service.js); a visit booked from a proposal carries no payer of its own, so the account's active
    // payer decides. An exempt payer's bills carry no tax; a taxed payer's bills skip the customer's own exemption
    // (calculateTax skipCustomerExemption). 'self' with no linked customer or no active payer. A failed read is null:
    // the builder then predicts nothing for any row.
    let billToTaxBasis = 'self';
    if (estimate.customer_id) {
      try {
        const payer = await require('../services/payer').resolveForInvoice({ customerId: estimate.customer_id, throwOnError: true });
        if (payer?.payerId) billToTaxBasis = payer.taxExempt === true ? 'payer_exempt' : 'payer_taxed';
      } catch (_) { billToTaxBasis = null; }
    }
    // Whether the account bills as commercial. Visit close and InvoiceService.create give a residential account no tax
    // (customers.property_type), and a win makes the account commercial only when the proposal has a taxable amount
    // (proposal-win.js flagProposalCustomerCommercialIfTaxable); the builder applies that rule to its own rows. No linked
    // customer = true: the win creates a new commercial customer. A failed read, or no customer row, is null: no warnings.
    let accountCommercial = true;
    if (estimate.customer_id) {
      try {
        const customer = await db('customers').where({ id: estimate.customer_id }).first('property_type');
        accountCommercial = customer ? ['commercial', 'business'].includes(customer.property_type) : null;
      } catch (_) { accountCommercial = null; }
    }
    const proposalGenerate = require('../services/estimate-proposal-generate');
    // Never throws: a failed read is null, and the family defaults apply.
    const taxabilityMap = await proposalGenerate.loadTaxabilityMap(db);
    // Whether the customer page offers nothing on this published estimate (won, declined, expired, archived), for
    // both lines of the builder's Readiness card; a failure reads as closed. A failed read leaves the line off; it
    // never fails the builder's load.
    let closedOnline = true;
    try { closedOnline = require('./estimate-public').estimateClosedOnline(estimate); } catch (_) { closedOnline = true; }
    let commercialAgreement = null;
    if (require('../config/feature-gates').commercialProposalSignLive()) {
      try {
        commercialAgreement = await require('../services/commercial-proposal-agreement')
          .agreementAdminStatus(estimate, db, { closed: closedOnline });
      } catch (_) { commercialAgreement = null; }
    }
    // Whether the signer will book the first visit online, and if not why, for the builder's Readiness card
    // (owner 2026-11-01). Never throws.
    const firstVisit = await require('../services/commercial-first-visit').firstVisitReadiness(estimate, { conn: db, closed: closedOnline });
    res.json({
      proposal,
      totals: computeProposalTotals(proposal),
      suggestedTaxRate,
      suggestedTaxSource,
      bidToolsEnabled: true,
      // GATE_COMMERCIAL_AUTOPAY: the builder offers Auto Pay as the payment term (and prefills it).
      commercialAutopayEnabled: require('../config/feature-gates').commercialAutopayLive(),
      // GATE_BUILDING_USE_TAX: a residential building use means bills carry no tax only while it is on (tax-calculator.js
      // step 1b); the builder's Taxable-box warning for a Residential pick follows it.
      buildingUseTaxLive: require('../config/feature-gates').buildingUseTaxLive(),
      // Verified exemption (true / false; null = could not be read): an exempt customer's self-pay bills carry no tax whatever the
      // building use, so the builder's Taxable-box warning compares with not taxable (null: no warning).
      taxExemptVerified,
      // Bill-To tax basis ('self' / 'payer_exempt' / 'payer_taxed'; null = could not be read): a payer-billed visit bill
      // follows the payer's tax status, not the customer's exemption, so the Taxable-box warning follows it too.
      billToTaxBasis,
      // Account type (true = commercial or business; null = could not be read): a residential account's bills carry no
      // tax unless the proposal's win makes it commercial, so the Taxable-box warning follows it too.
      accountCommercial,
      // GATE_COMMERCIAL_PROPOSAL_SIGN: where the customer's online agreement stands (none / awaiting /
      // signed) for the builder's read-only line. The key is absent with the gate off.
      ...(commercialAgreement ? { commercialAgreement } : {}),
      ...(firstVisit ? { firstVisit } : {}),
      // Private operator inputs live beside the public proposal allowlist.
      projectCosting: parseEstimateData(estimate.estimate_data)?.proposalCosting || null,
      // Engine-composed prospect research (commercial proposal lane) — the
      // builder page shows it read-only above the line items. Additive:
      // null for operator-originated proposals.
      prospectBrief: parseEstimateData(estimate.estimate_data)?.commercialProspect || null,
      // Per-family inclusions/exclusions/responsibilities/taxability
      // registry: the INSTALL source for the builder's family-change resync
      // (codex 1A-ii r14). Pruning of generated responsibility lines rides
      // the proposal's own persisted generatedResponsibilities provenance,
      // never catalog membership (codex 1A-ii r15 — a hand-authored line
      // matching a stock sentence must survive), so reopened proposals
      // prune exactly what their generation installed.
      familyRegistry: proposalGenerate.buildFamilyRegistry(taxabilityMap),
      // Business-building Taxable rule per saved row that names a service (row id ->
      // boolean): a residential proposal switched to Business building restores each
      // such row to it, keeping service-specific rules (owner 2026-10-28, building use).
      businessTaxRules: proposalGenerate.businessTaxRulesFor(proposal, taxabilityMap),
      // Estimate summary for the standalone proposal-builder page, which loads
      // by id without the pipeline list. Additive — older consumers only read
      // `proposal`/`totals`.
      estimate: {
        id: estimate.id,
        estimateSlug: estimate.estimate_slug || null,
        editVersion: estimateEditVersion(estimate),
        status: estimate.status,
        customerName: estimate.customer_name,
        customerId: estimate.customer_id,
        customerEmail: estimate.customer_email,
        customerPhone: estimate.customer_phone,
        address: estimate.address,
        token: estimate.token,
        sentAt: estimate.sent_at,
        viewedAt: estimate.viewed_at,
        acceptedAt: estimate.accepted_at,
        expiresAt: estimate.expires_at,
        fixedBidValidity: hasFixedBidValidity(estimate),
        extendEligible: isExtendEligibleRow(estimate),
        archivedAt: estimate.archived_at,
        priceLockedAt: estimate.price_locked_at,
        billByInvoice: estimate.bill_by_invoice,
        // The Mark-won gate mirrors the list's canMarkEstimateWon, which also
        // blocks one-time-option estimates (manual accept rejects them).
        showOneTimeOption: estimate.show_one_time_option,
        category: estimate.category,
      },
    });
  } catch (err) { next(err); }
});

// GET /api/admin/estimates/:id/proposal/generated — DRAFT structured
// sections derived from what the estimator already priced/knows (slice
// 1A-ii "generate from estimate"). Read-only; nothing becomes customer-
// visible until the operator edits and saves through PUT /:id/proposal.
router.get('/:id/proposal/generated', async (req, res, next) => {
  try {
    const estimate = await db('estimates').where({ id: req.params.id }).first();
    if (!estimate) return res.status(404).json({ error: 'Estimate not found' });
    const { deriveProposalDraft } = require('../services/estimate-proposal-generate');
    res.json({ draft: await deriveProposalDraft(estimate, { database: db }) });
  } catch (err) { next(err); }
});

// PUT /api/admin/estimates/:id/proposal — author/replace the commercial
// proposal. Persisted into estimate_data.proposal (JSONB, no migration).
// The operator-entered line items ARE the commercial quote, so the three
// authoritative total columns are recomputed from them — that's what makes
// a manual-quote commercial estimate sendable.
router.put('/:id/proposal', async (req, res, next) => {
  try {
    const estimate = await db('estimates').where({ id: req.params.id }).first();
    if (!estimate) return res.status(404).json({ error: 'Estimate not found' });
    if (estimate.archived_at) return res.status(400).json({ error: 'Estimate is archived. Unarchive first.' });

    // Re-pricing guard. Acceptance locks the price (price_locked_at) and spins
    // up downstream records (onboarding / invoice / booking); declined and
    // expired are closed; `sending` means a send is mid-flight (scheduled-send
    // cron claims the row as `sending` before dispatching, and that sender
    // rewrites estimate_data from its pre-send read). Saving a proposal rewrites
    // the authoritative totals + proposal JSON, so block it once the estimate
    // has left the editable window — otherwise a late edit corrupts a locked
    // accepted price, or races a send into a stale-PDF / clobbered-proposal split.
    // An EXPIRED proposal the pricing-authority gate refuses (no editor
    // provenance yet — saved before the marker existed) has no other way
    // back (uncapped codex P1 r32 on #3750): the extension is refused until
    // the row carries provenance, and only this editor can stamp it. Mirror
    // the ordinary expired-row recovery: the re-save is allowed, leaves the
    // row expired, and the operator extends it afterwards.
    const { expiredRowRecoverableUnderGate } = require('../services/admin-estimate-persistence');
    const expiredRecovery = estimate.status === 'expired' && (hasFixedBidValidity(estimate) || expiredRowRecoverableUnderGate(estimate));
    const closedStatuses = expiredRecovery
      ? ['accepted', 'declined', 'sending']
      : ['accepted', 'declined', 'expired', 'sending'];
    if (estimate.price_locked_at || closedStatuses.includes(estimate.status)) {
      return res.status(409).json({
        error: estimate.price_locked_at
          ? 'This estimate is price-locked (accepted) and can no longer be re-priced.'
          : estimate.status === 'sending'
          ? 'This estimate is being sent right now. Wait for the send to finish, then retry.'
          : `A ${estimate.status} estimate can no longer be re-priced.`,
      });
    }

    const incoming = { ...(req.body?.proposal || req.body || {}) };
    const savedProposal = normalizeProposal(estimate);
    // Older proposal editors do not send the new date field. An omission
    // preserves the authored hold; clearing it requires an explicit null.
    if (!Object.hasOwn(incoming, 'validThrough')) incoming.validThrough = savedProposal.validThrough;
    const bidValidation = validateBidFields(incoming, req.body?.projectCosting);
    if (bidValidation) return res.status(400).json({ error: bidValidation });
    // Programs-only callers may omit buildings entirely — normalize once
    // and use the array everywhere (pre-push codex P1: undefined.some threw).
    const incomingBuildings = Array.isArray(incoming.buildings) ? incoming.buildings : [];
    const hasBuildings = incomingBuildings.length > 0;
    const incomingPrograms = Array.isArray(incoming.programs) ? incoming.programs : null;
    const hasPrograms = Boolean(incomingPrograms && incomingPrograms.length);
    // One recurring itemization, never two that can disagree (slice 1A-ii):
    // a proposal is priced by its building line items OR by its service
    // programs. Program subdivisions carry the multi-building labels.
    // Corrective work ALONE is a valid itemization too — a one-time-only
    // commercial proposal has no recurring side (codex 1A-ii r2g).
    const hasCorrective = Array.isArray(incoming.correctiveWork) && incoming.correctiveWork.length > 0;
    if (!hasBuildings && !hasPrograms && !hasCorrective) {
      return res.status(400).json({ error: 'Add building line items, service programs, or corrective work — a proposal needs a priced itemization.' });
    }
    if (hasPrograms && hasBuildings
      && incomingBuildings.some((b) => Array.isArray(b?.lineItems || b?.line_items) && (b.lineItems || b.line_items).length > 0)) {
      return res.status(400).json({ error: 'Service programs are the recurring itemization — remove the building line items (use program subdivisions for building labels).' });
    }
    if (hasPrograms) {
      if (incomingPrograms.length > 10) {
        return res.status(400).json({ error: 'Proposals are limited to 10 service programs.' });
      }
      for (const program of incomingPrograms) {
        // Whole-number 1–52 frequency; finite, positive, cent-representable
        // price — 0.001 or Infinity would normalize to a dropped program and
        // rewrite the authoritative totals to zero (pre-push codex P0). The
        // predicate is shared with the builder's costing card (GH codex P2
        // r8 on #4270).
        const programIssue = programRevenueIssue(program);
        if (programIssue) return res.status(400).json({ error: programIssue });
        // Visit length: blank, or whole minutes from 5 to 480 (the normalizer drops anything else, so say so here).
        const visitMinutes = program?.visitMinutes;
        if (visitMinutes != null && String(visitMinutes).trim() !== ''
          && !(Number.isInteger(Number(visitMinutes)) && Number(visitMinutes) >= 5 && Number(visitMinutes) <= 480)) {
          return res.status(400).json({ error: 'Visit length must be a whole number of minutes from 5 to 480.' });
        }
        if (String(program?.label ?? program?.name ?? '').length > 120) {
          return res.status(400).json({ error: 'Program names are limited to 120 characters.' });
        }
        const overList = (arr, maxItems, maxLen) => Array.isArray(arr)
          && (arr.length > maxItems || arr.some((line) => String(line ?? '').length > maxLen));
        if (overList(program?.inclusions, 12, 200)) {
          return res.status(400).json({ error: 'Program inclusions are limited to 12 lines of 200 characters.' });
        }
        if (overList(program?.exclusions, 8, 160)) {
          return res.status(400).json({ error: 'Program exclusions are limited to 8 lines of 160 characters.' });
        }
        // Notes and subdivisions clamp silently in the normalizer — reject
        // oversize here so customer-facing scope can't vanish on save
        // (codex 1A-ii r1b).
        if (String(program?.note ?? '').length > 300) {
          return res.status(400).json({ error: 'Program notes are limited to 300 characters.' });
        }
        if (Array.isArray(program?.buildings)
          && (program.buildings.length > 12
            || program.buildings.some((b) => String(b?.name ?? '').length > 120 || String(b?.note ?? '').length > 300))) {
          return res.status(400).json({ error: 'Program subdivisions are limited to 12 buildings (names 120 chars, notes 300 chars).' });
        }
      }
    }
    // Reject negative line pricing outright so the operator sees the error
    // rather than a silently-clamped zero. (normalizeLineItem also clamps as a
    // last-resort safety net for any other entry path.)
    const hasNegativeLine = incomingBuildings.some((b) => Array.isArray(b?.lineItems || b?.line_items)
      && (b.lineItems || b.line_items).some((i) => Number(i?.unitPrice ?? i?.unit_price ?? i?.price) < 0
        || Number(i?.quantity) < 0));
    if (hasNegativeLine) {
      return res.status(400).json({ error: 'Proposal line items cannot have negative quantities or unit prices.' });
    }
    // Same feedback-over-silent-clamp rule for structured corrective-work
    // amounts (slice 1A-i) — they fold into the one-time totals like any
    // one_time line, so a negative here is the same repricing hazard.
    if (Array.isArray(incoming.correctiveWork)
      && incoming.correctiveWork.some((w) => Number(w?.amount ?? w?.price) < 0)) {
      return res.status(400).json({ error: 'Corrective work amounts cannot be negative.' });
    }
    // Every corrective amount must be finite and cent-representable, and a
    // corrective-ONLY itemization needs at least one positive amount — an
    // all-zero (or NaN/Infinity) payload would normalize to nothing, clear
    // the quote-required flags, and rewrite the authoritative totals to
    // zero (codex 1A-ii r2i).
    if (Array.isArray(incoming.correctiveWork) && incoming.correctiveWork.length) {
      for (const w of incoming.correctiveWork) {
        const amount = Number(w?.amount ?? w?.price ?? 0);
        if (!Number.isFinite(amount) || Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-6) {
          return res.status(400).json({ error: 'Corrective work amounts must be whole-cent dollar values.' });
        }
      }
      if (!hasBuildings && !hasPrograms
        && !incoming.correctiveWork.some((w) => Number(w?.amount ?? w?.price) >= 0.01)) {
        return res.status(400).json({ error: 'A corrective-work-only proposal needs at least one item priced at $0.01 or more.' });
      }
    }
    // Oversized structured-section lists get a 400, not a silent clamp —
    // normalizeProposal truncates lines and drops over-limit entries as a
    // safety net, but an operator's contractual bullet must never vanish or
    // cut mid-sentence without explanation (codex #3297 r3).
    const overLimit = (arr, maxItems, maxLen, pick) => Array.isArray(arr)
      && (arr.length > maxItems || arr.some((entry) => String(pick(entry) ?? '').length > maxLen));
    if (Array.isArray(incoming.correctiveWork)) {
      if (incoming.correctiveWork.length > 24) {
        return res.status(400).json({ error: 'Corrective work is limited to 24 items.' });
      }
      for (const work of incoming.correctiveWork) {
        // Same alias expression the normalizer reads (label ?? description) —
        // validating only `label` let an aliased oversized description slip
        // through to the silent clamp (codex #3297 r5).
        if (String(work?.label ?? work?.description ?? '').length > 160) {
          return res.status(400).json({ error: 'Corrective work descriptions are limited to 160 characters.' });
        }
        if (overLimit(work?.includes, 12, 200, (line) => line)) {
          return res.status(400).json({ error: 'Each corrective work item is limited to 12 include lines of 200 characters.' });
        }
      }
    }
    if (overLimit(incoming.customerResponsibilities, 16, 200, (line) => line)) {
      return res.status(400).json({ error: 'Customer responsibilities are limited to 16 lines of 200 characters.' });
    }
    {
      const scopeItems = incoming.propertyScope?.items ?? (Array.isArray(incoming.propertyScope) ? incoming.propertyScope : null);
      if (Array.isArray(scopeItems)
        && (scopeItems.length > 24 || scopeItems.some((item) => String(item?.label ?? '').length > 80 || String(item?.value ?? '').length > 160))) {
        return res.status(400).json({ error: 'Property scope is limited to 24 rows (labels 80 chars, values 160 chars).' });
      }
    }
    // Building use (owner 2026-10-28): residential or nonresidential. It decides which rows the builder taxes and the
    // tax every visit bill takes, and online signing refuses a proposal without one, so every save states it (owner
    // 2026-11-01, proposal readiness PR B; the builder already asks, CommercialProposalPage.jsx BUILDING_USE_REQUIRED,
    // same words). An unknown value gets a 400 rather than a silent drop.
    if (incoming.buildingUse == null || String(incoming.buildingUse).trim() === '') {
      return res.status(400).json({ error: 'Pick the building use before saving: homes or residential community, or business building. It sets which rows carry sales tax.' });
    }
    if (require('../services/estimate-proposal').normalizeBuildingUse(incoming.buildingUse) === null) {
      return res.status(400).json({ error: 'Building use must be residential or nonresidential.' });
    }
    // Present-but-invalid term numbers get a 400, not a silent normalize:
    // cleanBoundedInt rounds fractions and drops out-of-range values, so
    // without this the operator could see "1.5" or "61" months while the
    // saved proposal says "2 months" or omits the term (codex 1A-i r4).
    const badBoundedInt = (value, min, max) => value != null && String(value).trim() !== ''
      && (!Number.isInteger(Number(value)) || Number(value) < min || Number(value) > max);
    // Hoisted for the atomic UPDATE below: saving a canonical payment term
    // must be predicated on bill_by_invoice STILL being true at write time.
    let savingPaymentTerm = false;
    if (incoming.commercialTerms && typeof incoming.commercialTerms === 'object') {
      if (badBoundedInt(incoming.commercialTerms.initialTermMonths, 0, 60)) {
        return res.status(400).json({ error: 'Initial term must be a whole number of months between 0 and 60.' });
      }
      // Payment terms speak the canonical payer vocabulary only — free text
      // here would silently normalize to null (codex #3297 r2).
      const rawPaymentTerms = incoming.commercialTerms.paymentTerms;
      const canonicalPaymentTerms = rawPaymentTerms != null && String(rawPaymentTerms).trim() !== ''
        ? require('../services/estimate-proposal').normalizePaymentTerms(rawPaymentTerms)
        : null;
      const autopayLive = require('../config/feature-gates').commercialAutopayLive();
      if (rawPaymentTerms != null && String(rawPaymentTerms).trim() !== '' && canonicalPaymentTerms === null) {
        return res.status(400).json({ error: `Payment terms must be one of: ${autopayLive ? 'Auto Pay, ' : ''}Due on receipt, Net-15, Net-30, Net-60.` });
      }
      const { AUTOPAY_PAYMENT_TERMS } = require('../../shared/commercial-agreement-terms.cjs');
      if (canonicalPaymentTerms === AUTOPAY_PAYMENT_TERMS) {
        // Auto Pay (GATE_COMMERCIAL_AUTOPAY, owner 2026-10-24): the agreement's charge after each service, enforced by
        // the customer's Auto Pay enrollment, not by an invoice. So it needs no Bill by invoice, and never sits on an
        // invoice-mode proposal (that bills its first invoice on its terms). With the gate off, a proposal already
        // saved on Auto Pay keeps it; a new Auto Pay term is refused.
        if (!autopayLive && savedProposal.commercialTerms?.paymentTerms !== AUTOPAY_PAYMENT_TERMS) {
          return res.status(400).json({ error: 'Payment terms must be one of: Due on receipt, Net-15, Net-30, Net-60.' });
        }
        if (estimate.bill_by_invoice) {
          return res.status(400).json({ error: 'Auto Pay cannot be combined with Bill by invoice. Pick Net-30 or Net-60 for an invoiced proposal, or turn off Bill by invoice.' });
        }
      } else if (canonicalPaymentTerms && !estimate.bill_by_invoice) {
        // Structured Net terms belong to invoice mode: the signed agreement
        // prints them and the win checks them against the customer's payer,
        // whose terms bill each visit. On any other proposal the field would
        // render a promise no billing path reads. Payment language for
        // manually-billed agreements belongs in Additional terms (codex #3297 r4).
        return res.status(400).json({ error: 'Structured payment terms require Bill by invoice. Put payment language in Additional terms, or turn on invoice billing for this proposal.' });
      }
      // The invoice-mode state the term was checked against, re-asserted at write time below.
      savingPaymentTerm = canonicalPaymentTerms ? { billByInvoice: canonicalPaymentTerms !== AUTOPAY_PAYMENT_TERMS } : false;
      // A linked ACTIVE payer's terms are the standing billing relationship
      // (they drive statement accrual for every visit; the win re-checks them
      // in assertProposalTermsMatchPayer). Authoring a CONTRADICTING term here
      // would render a promise the invoice won't keep — reject it at the
      // only surface that authors terms, so agreement and invoice always
      // match (codex #3297 r2d).
      if (canonicalPaymentTerms && estimate.customer_id) {
        const { resolveForInvoice } = require('../services/payer');
        let payerResolution;
        try {
          // throwOnError: uncertainty must BLOCK authoring — fail-soft
          // self-pay would let a contradicting term publish (codex 1A-i r3).
          payerResolution = await resolveForInvoice({ customerId: estimate.customer_id, throwOnError: true });
        } catch (resolveErr) {
          logger.warn(`[admin-estimates] payer term check failed for estimate ${estimate.id}: ${resolveErr.message}`);
          return res.status(503).json({ error: 'Could not verify the customer’s payer billing terms just now — try saving again.' });
        }
        if (payerResolution?.payerId != null && payerResolution.paymentTerms
          && payerResolution.paymentTerms !== canonicalPaymentTerms) {
          const labels = { due_on_receipt: 'Due on receipt', net15: 'Net-15', net30: 'Net-30', net60: 'Net-60' };
          return res.status(400).json({
            error: `This customer bills through a payer on ${labels[payerResolution.paymentTerms] || payerResolution.paymentTerms} terms — set payment terms to match, or leave them unset.`,
          });
        }
      }
    }

    // per_application is a RENDERING-only cadence (the estimate PDF's
    // synthesized lines). It must never be persisted here: the editor payload
    // carries no visitsPerYear, so such a line annualizes to $0 and the UPDATE
    // below would write that into the estimate's authoritative annual_total
    // (codex #3120 r1, re-flagged pre-push r5 at the normalizer level).
    const hasRenderingOnlyCadence = incomingBuildings.some((b) => Array.isArray(b?.lineItems || b?.line_items)
      && (b.lineItems || b.line_items).some((i) => String(i?.frequency || '')
        .trim().toLowerCase().replace(/[\s-]+/g, '_') === 'per_application'));
    if (hasRenderingOnlyCadence) {
      return res.status(400).json({ error: 'Proposal line items cannot use the per-application cadence. Pick a billing cadence for each line.' });
    }

    // Normalize through the shared model so what we store matches what the
    // PDF and totals read. Force enabled:true — an explicit PUT means the
    // operator is authoring a real proposal (not the synthesized fallback).
    // The misting system's identity (GATE_MOSQUITO_MISTING) rides the stored lines / programs: carry it from the saved proposal by
    // line id, so an editor that omits it cannot launder a priced misting row past the gated and acceptance-pending refusals.
    const incomingWithIdentity = savedProposal.enabled ? carryMistingIdentity(incoming, savedProposal) : incoming;
    const normalized = normalizeProposal({
      ...estimate,
      estimate_data: { proposal: { ...incomingWithIdentity, enabled: true } },
    });
    normalized.enabled = true;
    normalized.synthesized = false;
    // Belt to the field checks above: if the normalizer dropped ANY
    // submitted program, persisting would silently rewrite the
    // authoritative totals without it (pre-push codex P0). Fail loud.
    if (hasPrograms && (normalized.programs?.length ?? 0) !== incomingPrograms.length) {
      return res.status(400).json({ error: 'One or more service programs failed validation and would be dropped — fix or remove them, then save again.' });
    }
    if (hasCorrective && (normalized.correctiveWork?.length ?? 0) !== incoming.correctiveWork.length) {
      return res.status(400).json({ error: 'One or more corrective-work items failed validation and would be dropped — fix or remove them, then save again.' });
    }
    const totals = computeProposalTotals(normalized);
    // estimates.monthly_total/annual_total/onetime_total are decimal(10,2)
    // — a finite-but-huge authored price (e.g. $2,000,000 × 52
    // applications) would overflow the UPDATE with a raw numeric error
    // instead of actionable validation (codex 1A-ii r10).
    const DB_TOTAL_MAX = 99999999.99;
    for (const [totalLabel, totalValue] of [
      ['annual recurring', totals.annualRecurring],
      ['monthly equivalent', totals.monthlyEquivalent],
      ['one-time', totals.oneTime],
    ]) {
      if (Number(totalValue) > DB_TOTAL_MAX) {
        return res.status(400).json({ error: `The proposal's ${totalLabel} total exceeds $99,999,999.99 — reduce the amounts before saving.` });
      }
    }
    // Deep clone: the cleanups below mutate nested nodes, and pg hands back the
    // pre-read row's jsonb as the same object. An alias would change the
    // pre-read's edit version and 409 every save of a sent proposal.
    const existingData = structuredClone(parseEstimateData(estimate.estimate_data) || {});
    const authoredExpiry = proposalExpiry({ estimate_data: { proposal: normalized } });
    const hadFixedValidity = hasFixedBidValidity(estimate);
    const standardStart = estimate.status === 'scheduled'
      ? estimate.scheduled_at || estimate.sent_at
      : estimate.sent_at || estimate.scheduled_at;
    const expiryUpdate = authoredExpiry || (hadFixedValidity && standardStart
      ? estimateExpiresAt(() => new Date(standardStart)) : null);
    const revivingBid = expiredRecovery && (expiryUpdate > new Date() || (hadFixedValidity && !expiryUpdate));
    const nextData = {
      ...existingData,
      ...(Object.hasOwn(req.body || {}, 'projectCosting') ? { proposalCosting: normalizeProjectCosting(req.body.projectCosting) } : {}),
      proposal: {
        ...normalized,
        updatedAt: new Date().toISOString(),
        // Server-owned provenance: the send gate's authored-proposal
        // exemption keys on THIS marker (isAuthoredProposalRow /
        // GATED_SEND_AUTHORITY_SQL), never on category or the blob alone.
        provenance: { source: PROPOSAL_PROVENANCE_SOURCE, stampedAt: new Date().toISOString(), stampedBy: req.technicianId || null },
      },
    };
    // The prior send's delivery state describes the PREVIOUS proposal PDF. Once
    // the operator re-authors the proposal, that emailed-PDF claim is stale, so
    // drop it — the public copy falls back to "your account manager has the
    // proposal" until the next send re-stamps proposalDelivery against the new
    // PDF. Otherwise the link would keep saying the edited proposal was emailed.
    // A private-cost-only save leaves the customer proposal and its PDF
    // exactly as delivered, so the emailed marker stays true (GH codex P2 on
    // #4270). Anything that changes the normalized proposal drops it.
    // Customer-visible content only: line `id`s exist for the bid-form row
    // mapping and are minted client-side for legacy lines on load, so they
    // must not turn a cost-only save into a "changed proposal" (GH codex P2
    // r12 on #4270).
    const proposalContent = (value) => {
      const { updatedAt, provenance, buildings, ...rest } = value || {};
      const visibleLine = (line) => { const { id, ...visible } = line || {}; return visible; };
      return JSON.stringify({ ...rest, buildings: (Array.isArray(buildings) ? buildings : []).map((b) => ({ ...b, lineItems: (Array.isArray(b?.lineItems) ? b.lineItems : []).map(visibleLine) })) });
    };
    const privateCostOnly = Object.hasOwn(req.body || {}, 'projectCosting') && proposalContent(normalized) === proposalContent({ ...savedProposal, enabled: true, synthesized: false });
    if (!privateCostOnly) {
      clearStaleProposalDelivery(nextData);
    }
    // Make the authored proposal sendable: clear the auto-quote-required
    // booleans the commercial estimate was created with, and resolve any
    // blocking lead/draft automation status. proposal.enabled (set above) is
    // what keeps acceptance manual in the public view, so this only unblocks
    // the admin send gate — it does not re-enable self-serve accept.
    clearQuoteRequirementFlags(nextData);
    resolveBlockingAutomationForProposal(nextData);

    // Atomic re-pricing guard. The status/price-lock check above runs on a
    // pre-read; scope the UPDATE to the same editable conditions so a customer
    // accept or another admin's Mark accepted landing between SELECT and UPDATE
    // can't overwrite the locked accepted price/proposal. 409 when it loses.
    // The write rides ONE transaction under the group's send advisory lock
    // (uncapped codex P0 r31): a grouped auto-send validates its published
    // siblings under that lock and releases it before the provider handoff,
    // so an unlocked proposal rewrite of a sibling could slip between the
    // verdict and the handoff and put authored pricing on the automated
    // link. Same lock order as every send/schedule path (group, then row);
    // a group with a member mid-send is refused for a retry.
    // Membership is observed INSIDE the transaction and pinned on the write
    // (uncapped codex P0 + GH codex P1 r32): the pre-transaction read can be
    // stale — a row moved into another group after it would otherwise be
    // rewritten under the wrong group's lock. Group lock first, then the row
    // lock; a membership change between the two reads is refused for a
    // retry. "In flight" is any member that is 'sending' OR still holds a
    // fresh delivery claim (GH codex P1 r32): an anchor accepted mid-handoff
    // leaves 'sending' while the automated link is still being delivered.
    const retry = (message) => { const err = new Error(message); err.statusCode = 409; return err; };
    const { updatedCount, editVersion: committedEditVersion } = await db.transaction(async (trx) => {
    // The county-roll ADDRESS-VERDICT contact-pair lock FIRST (before the
    // group and row locks — the order every other verdict writer uses): a
    // save that lifts the hold below stamps the linked leads' verdicts
    // under it, so a concurrent /calculate cannot overwrite that clean
    // verdict with its stale flagged read (pre-push audit P1 after r42).
    if (estimate.customer_email && estimate.customer_phone) {
      const { contactPairLockKey } = require('../services/lead-address-unverified');
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['address-verdict', contactPairLockKey(estimate.customer_email, estimate.customer_phone)]);
    }
    const observed = await trx('estimates').where({ id: estimate.id }).first('id', 'estimate_group_id');
    if (!observed) throw retry('This estimate changed while you were editing — reload and retry.');
    const groupId = observed.estimate_group_id || null;
    if (groupId) {
      await trx.raw(
        'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
        ['estimate-group-send', String(groupId)],
      );
    }
    const locked = await trx('estimates').where({ id: estimate.id }).forUpdate().first();
    if (!locked || (locked.estimate_group_id || null) !== groupId) {
      throw retry('This estimate changed groups while you were editing — reload and retry.');
    }
    if (estimateEditVersion(locked) !== estimateEditVersion(estimate)
      || (req.body?.expectedEditVersion && req.body.expectedEditVersion !== estimateEditVersion(locked))) {
      throw retry('The saved proposal changed while you were editing. Reload and review the current proposal before saving.');
    }
    // These server-owned keys may be advanced by a group handoff or earlier
    // save. The whole-blob proposal write must carry the LOCKED row's values
    // even when this edit does not need to extend its own link again.
    const lockedData = parseEstimateData(locked.estimate_data) || {};
    // …and the county-roll address block (codex #4667 r35 P1): a flagged
    // lookup that stamped the row after this save's pre-read must survive
    // the whole-blob write, or the county-rejected proposal becomes
    // sendable again.
    for (const key of ['groupLinkViewableThrough', 'groupPublishedByEstimateId', 'addressUnverified', 'addressUnverifiedFlag', 'addressUnverifiedClearedBy', 'addressUnverifiedSupersededAt']) {
      if (Object.hasOwn(lockedData, key)) nextData[key] = lockedData[key];
      else delete nextData[key];
    }
    // …but the proposal editor IS the commercial row's only correction
    // path (the residential revise refuses COMMERCIAL rows and the editor
    // has no confirm control), so a save that moves the proposal's
    // editable premise off the flagged one — or an explicit
    // confirmAddress — lifts the block here, as reviseAdminEstimate does
    // for residential rows (codex #4667 r42 P1). Judged on the LOCKED
    // row's marker against the proposal address this save writes; a
    // same-premise edit keeps the hold.
    if (lockedData.addressUnverified === true || lockedData.addressUnverifiedFlag) {
      const { premiseChanged } = require('../services/admin-estimate-persistence');
      const priorProposalAddress = existingData?.proposal?.propertyAddress || locked.address || null;
      const addressCorrected = !!normalized?.propertyAddress
        && premiseChanged(priorProposalAddress, normalized.propertyAddress);
      const explicitConfirm = req.body?.confirmAddress === true;
      if (addressCorrected || explicitConfirm) {
        nextData.addressUnverified = false;
        nextData.addressUnverifiedFlag = null;
        nextData.addressUnverifiedClearedBy = addressCorrected ? 'address_corrected' : 'staff_confirmed';
        delete nextData.addressUnverifiedSupersededAt;
        // …and the SHARED lead-verdict reconciliation (pre-push audit P1
        // after r42): the leads under this row's contact pair whose flag
        // covers the resolved premise take the clean verdict, or a later
        // lookup / outage recovers the old flag and blocks this proposal
        // again. Judged on the premise the proposal now names; the base
        // address column stays immutable on this path by design.
        const { stampContactMatchedLeadsClean } = require('../services/admin-estimate-persistence');
        await stampContactMatchedLeadsClean(trx, {
          row: locked,
          clearedBy: nextData.addressUnverifiedClearedBy,
          premiseAddress: addressCorrected ? normalized.propertyAddress : (lockedData.addressUnverifiedFlag?.address_line1
            ? [lockedData.addressUnverifiedFlag.address_line1, lockedData.addressUnverifiedFlag.city, lockedData.addressUnverifiedFlag.zip].filter(Boolean).join(', ')
            : null),
        });
      }
    }
    // A pending send is judged at the first scheduler tick it can reach,
    // exactly as scheduling judged it (pre-push codex P1 on #4309): a 23:58
    // ET send whose hold is shortened to that day would otherwise save, then
    // fail at the midnight tick with nothing delivered.
    if (locked.status === 'scheduled' && locked.scheduled_at && authoredExpiry
      && authoredExpiry < earliestScheduledDelivery(locked.scheduled_at)) {
      throw retry('Valid through must include the scheduled send date. Extend the validity date or reschedule before saving.');
    }
    // The engine block is carried from the LOCKED row, never the pre-read:
    // a clarify re-price guard stamped between the two would otherwise be
    // dropped by this whole-blob write. And the guard this save OBSERVED on
    // the pre-read is lifted HERE — an authored proposal IS the operator's
    // re-price, and reviseAdminEstimate (the residential path that lifts
    // it) refuses commercial rows, so without this every later send of a
    // held commercial scaffold failed as reprice_pending (codex r4 P1 on
    // #3796). A NEWER attempt the locked row carries stays.
    {
      const lockedEngine = parseEstimateData(locked.estimate_data)?.estimatorEngine;
      if (lockedEngine && typeof lockedEngine === 'object') {
        const nextEngine = { ...lockedEngine };
        const observedEngine = existingData.estimatorEngine && typeof existingData.estimatorEngine === 'object' ? existingData.estimatorEngine : {};
        if (observedEngine.reprice_pending_at && nextEngine.reprice_pending_at
          && String(nextEngine.reprice_attempt || '') === String(observedEngine.reprice_attempt || '')) {
          // A UNIT hold is lifted only once the row's address carries the
          // answered unit (the proposal save never edits the address column;
          // the operator corrects it first) — codex r1 P1 on #3804.
          // The proposal's EDITABLE address (proposal.propertyAddress) is
          // what the operator corrects — the base column is immutable here
          // and the residential revision refuses commercial rows (codex r3
          // P1 on #3804).
          const { unitHoldSatisfied } = require('../utils/estimate-claim-sql');
          if (await unitHoldSatisfied(trx, nextEngine.callLogId || null, normalized?.propertyAddress || locked.address)) {
            delete nextEngine.reprice_pending_at;
            delete nextEngine.reprice_attempt;
          }
        }
        nextData.estimatorEngine = nextEngine;
      }
    }
    if (groupId) {
      const inFlightMember = await trx('estimates')
        .where({ estimate_group_id: groupId })
        .whereNot({ id: estimate.id })
        .whereNull('archived_at')
        .where((q) => q.where({ status: 'sending' }).orWhereRaw(`NOT (${DELIVERY_CLAIM_NOT_LIVE_SQL})`))
        .first('id');
      if (inFlightMember) throw retry('This multi-property group is being sent right now — wait a moment and retry.');
      if (authoredExpiry) {
        const laterSchedule = await trx('estimates').where({ estimate_group_id: groupId, status: 'scheduled' })
          .whereNot({ id: estimate.id }).whereNull('archived_at').whereNull('price_locked_at')
          .where('scheduled_at', '>', latestReachableSchedule(authoredExpiry)).first('id');
        if (laterSchedule) throw retry('Valid through must include this group’s scheduled send date. Extend the validity date or reschedule before saving.');
      }
    }
    const updateQuery = trx('estimates')
      .where({ id: estimate.id })
      .modify((qb) => (groupId ? qb.where({ estimate_group_id: groupId }) : qb.whereNull('estimate_group_id')))
      .whereNull('price_locked_at')
      // An ARCHIVED row is not editable (codex P1, PR #3304): a linkage
      // invalidation archiving the draft between this route's pre-read
      // and the write must win — the stale whole-blob rewrite would strip
      // linkage_invalidated_at and revive the old linkage data.
      .whereNull('archived_at')
      // …and neither a MARKER nor a live delivery CLAIM may be present
      // (codex P0, PR #3304 GH r8c): sendEstimateNow flips status back to
      // 'sent' BEFORE its finally block clears delivering_token, so a
      // proposal save that began earlier can land in that window and
      // overwrite a concurrently recorded invalidation_pending_* marker
      // and the claim itself — after which claim cleanup finds no matching
      // token and wrong-lead content stays public and sendable. The
      // status-only exclusion could not see that window.
      .whereRaw("COALESCE(estimate_data->'estimatorEngine'->>'linkage_invalidated_at', '') = ''")
      .whereRaw("COALESCE(estimate_data->'estimatorEngine'->>'invalidation_pending_at', '') = ''")
      .whereRaw(DELIVERY_CLAIM_NOT_LIVE_SQL)
      .whereNotIn('status', closedStatuses);
    // Payment terms are predicated on bill_by_invoice AT WRITE TIME too — a
    // concurrent PATCH turning invoice mode off between the pre-read guard
    // and this UPDATE must not persist a term no billing path enforces
    // (codex #3297 r4c). Auto Pay is the mirror: invoice mode must still be off.
    if (savingPaymentTerm) updateQuery.where({ bill_by_invoice: savingPaymentTerm.billByInvoice });
    // Monotonic by design, including when a hold SHRINKS. A link already
    // delivered promising reachability through a date keeps it; what changes
    // is the offer, which lives in each row's own expires_at and closes on
    // its own schedule. That is the whole point of the split: navigation can
    // stay open over a group of expired cards (each renders expired and
    // refuses acceptance), so there is nothing to reconstruct when a hold
    // moves — which is why the old shrink-reconstruction pass and its
    // groupWidenFloorExpiresAt floor are deleted rather than repaired.
    const count = await updateQuery.update({
      estimate_data: JSON.stringify(nextData),
      category: 'COMMERCIAL',
      // Authored totals are NOT engine output: the engine stamp a generated
      // draft carried is cleared so the SERVER-only automation (lead
      // auto-send) can never deliver operator-authored proposal prices; the
      // manual send exemption rides the provenance marker instead (GH codex
      // P1 r30 on #3750).
      pricing_authority: null,
      monthly_total: totals.monthlyEquivalent,
      annual_total: totals.annualRecurring,
      onetime_total: totals.oneTime,
      ...(authoredExpiry || hadFixedValidity ? { expires_at: expiryUpdate } : {}),
      ...(revivingBid ? { status: estimate.viewed_at ? 'viewed' : estimate.sent_at ? 'sent' : 'draft' } : {}),
      ...(revivingBid && ['expired_unviewed', 'expired_viewed', 'expired_unsent'].includes(estimate.disposition)
        ? { disposition: null, disposition_source: null, disposition_at: null, disposition_note: null } : {}),
      // A staff loss reason (the call list's Pick reason) does not survive a revive either. Judged on
      // the LOCKED row: a Pick reason saved after the pre-read must not ride into the live offer.
      ...(revivingBid && require('../services/estimate-disposition').isStaffLossRow(locked)
        ? require('../services/estimate-disposition').STAFF_LOSS_CLEARED_UPDATES : {}),
      // A SYSTEM booked-another-way stamp (the daily reclaim's) goes too: the revived offer is live again.
      ...(revivingBid && require('../services/estimate-disposition').isSystemBookedRow(locked)
        ? require('../services/estimate-disposition').SYSTEM_BOOKED_CLEARED_UPDATES : {}),
      updated_at: db.fn.now(),
    });
    if (!count) return { updatedCount: 0 };
    // Read the persisted post-save rows: this edit may clear a reprice hold
    // or revive an expired member, making it newly eligible as a published
    // source. All entry-link extensions commit with the guarded offer save.
    if (groupId && (authoredExpiry || hadFixedValidity)) await extendPublishedGroupLinks(trx, locked);
    // Each property's expires_at remains its own offer deadline. A sibling
    // edit only extends navigation on eligible delivered links above.
    // The version THIS write committed, read under the same lock: the editor
    // keys its next save and its delivery review on it, so a save that lands
    // in the window before the editor's reload cannot be adopted as if it
    // were this one (pre-push codex P1 r3 on #4305).
    let committed = await trx('estimates').where({ id: estimate.id }).first();
    // A private-cost-only save can change bookkeeping and DB representations
    // without changing the offer staff scheduled. Preserve ONLY reviews that
    // still matched the locked old offer; an already-stale review stays stale.
    // Keep the persisted hash format unchanged for existing scheduled sends.
    const reviewComparableData = { ...nextData, proposal: lockedData.proposal };
    if (Object.hasOwn(lockedData, 'proposalCosting')) reviewComparableData.proposalCosting = lockedData.proposalCosting;
    else delete reviewComparableData.proposalCosting;
    const priorOfferVersion = estimateOfferVersion(locked);
    if (privateCostOnly && savedProposal.enabled === true && savedProposal.synthesized !== true && committed
      && estimateOfferVersion({ ...locked, estimate_data: reviewComparableData }) === priorOfferVersion
      && Number(locked.monthly_total) === totals.monthlyEquivalent
      && Number(locked.annual_total) === totals.annualRecurring
      && Number(locked.onetime_total) === totals.oneTime) {
      const committedOfferVersion = estimateOfferVersion(committed);
      const scheduledRows = groupId
        ? await trx('estimates').where({ estimate_group_id: groupId, status: 'scheduled' }).whereNull('archived_at').forUpdate().select()
        : (committed.status === 'scheduled' ? [committed] : []);
      for (const scheduledRow of scheduledRows) {
        const scheduledData = parseEstimateData(scheduledRow.estimate_data) || {};
        let reviewUpdated = false;
        for (const attempt of scheduledData.manualSendAttempts || []) {
          const review = attempt.scheduleReview;
          if (!review || attempt.startedAt || attempt.result
            || !scheduledRow.scheduled_at || review.scheduledAt !== new Date(scheduledRow.scheduled_at).toISOString()) continue;
          if (scheduledRow.id === locked.id && review.reviewedOffer === priorOfferVersion) {
            review.reviewedOffer = committedOfferVersion; reviewUpdated = true;
          }
          if (review.reviewedGroupVersions?.[locked.id] === priorOfferVersion) {
            review.reviewedGroupVersions[locked.id] = committedOfferVersion; reviewUpdated = true;
          }
        }
        if (reviewUpdated) await trx('estimates').where({ id: scheduledRow.id }).update({ estimate_data: JSON.stringify(scheduledData) });
      }
      committed = await trx('estimates').where({ id: estimate.id }).first();
    }
    return { updatedCount: count, editVersion: committed ? estimateEditVersion(committed) : null };
    });
    if (!updatedCount) {
      return res.status(409).json({
        error: savingPaymentTerm
          ? `Estimate was accepted, locked, or switched ${savingPaymentTerm.billByInvoice ? 'off' : 'to'} invoice billing while you were editing. Refresh and retry.`
          : 'Estimate was accepted or locked while you were editing. Refresh and retry.',
      });
    }

    logger.info(`[estimates] Saved commercial proposal for estimate ${estimate.id} (${normalized.buildings.length} buildings, first-year ${totals.firstYearTotal})`);
    res.json({ success: true, proposal: normalized, totals, editVersion: committedEditVersion });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// Originals are processed in memory for this download and never retained.
const bidFormUpload = require('multer')({
  storage: require('multer').memoryStorage(),
  limits: { fileSize: 12 * 1024 * 1024, files: 1, fields: 1, fieldSize: 64 * 1024 },
}).single('sourcePdf');
router.post('/:id/proposal/bid-form.pdf', (req, res, next) => {
  bidFormUpload(req, res, (err) => err ? res.status(400).json({ error: 'Upload one original PDF up to 12 MB, with the form options.' }) : next());
}, async (req, res, next) => {
  try {
    let options;
    try { options = JSON.parse(req.body.options); } catch { return res.status(400).json({ error: 'Invalid bid-form options.' }); }
    const estimate = await db('estimates').where({ id: req.params.id }).first();
    if (!estimate) return res.status(404).json({ error: 'Estimate not found' });
    if (!options?.expectedEditVersion || options.expectedEditVersion !== estimateEditVersion(estimate)) return res.status(409).json({ error: 'The saved proposal changed. Reload and review the prices before exporting.' });
    const { buildProposalBidForm } = require('../services/pdf/proposal-bid-form');
    const pdf = await buildProposalBidForm({ ...options, estimate, sourcePdf: req.file?.buffer });
    const current = await db('estimates').where({ id: estimate.id }).first();
    if (!current || estimateEditVersion(current) !== options.expectedEditVersion) return res.status(409).json({ error: 'The proposal changed while preparing the form. Review the latest prices and export again.' });
    res.set({ 'Content-Type': 'application/pdf', 'Cache-Control': 'private, no-store', 'Content-Disposition': `attachment; filename="${options.template}-bid-form.pdf"` });
    res.send(pdf);
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// Download name for the staff proposal PDF: the number the estimate page
// prints (estimate_slug), else a short id. No customer name in the file name.
function proposalPdfFilename(estimate) {
  const slug = String(estimate?.estimate_slug || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
  const fallback = String(estimate?.id || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 8);
  return `Waves-Proposal-${slug || fallback || 'copy'}.pdf`;
}

// GET /api/admin/estimates/:id/proposal.pdf — branded commercial proposal
// PDF (inline), using the same generator as its email attachment.
router.get('/:id/proposal.pdf', async (req, res, next) => {
  try {
    const estimate = await db('estimates').where({ id: req.params.id }).first();
    if (!estimate) return res.status(404).json({ error: 'Estimate not found' });
    const billing = require('../services/estimate-proposal-billing');
    const data = parseEstimateData(estimate.estimate_data);
    const unsent = ['draft', 'scheduled'].includes(estimate.status);
    // Only a real handoff writes the send bundle; a row without one (unsent,
    // or a first send that failed on every channel) has nothing to freeze to.
    const sentBundle = data?.sendSnapshot?.pricingBundle;
    const hasSentBundle = !unsent && Boolean(sentBundle) && typeof sentBundle === 'object';
    // Judged as the public /data route judges the row: the public page's own
    // predicate, then the call-side verdict.
    const publicViewable = isEstimateCustomerViewable(estimate)
      && !(await callSideBlockForEstimateData(db, data, { estimateStatus: estimate.status }));
    // A price-locked quote (accepted / declined) is the offer as it was SENT.
    // The customer's document reads today's billing lane, so when that lane is
    // no longer the one the quote was sent in, the staff copy is the frozen one.
    let laneMoved = false;
    if (publicViewable && hasSentBundle && billing.estimateIsPriceLocked(estimate)) {
      const [today, sent] = await Promise.all([
        billing.resolveProposalBillingContext(estimate),
        billing.resolveFrozenBillingContext(estimate),
      ]);
      laneMoved = today.billsPerApplication !== sent.billsPerApplication;
    }
    // A delivered quote the public page no longer serves (archived, expired by
    // status or by date, send_failed after an earlier delivery, held for a
    // re-price, invalidated, call-blocked), or a locked quote whose lane moved,
    // renders from the frozen send bundle in the lane it was sent in
    // (resolveFrozenBillingContext); resolveProposalBillingContext would reprice
    // an unlocked row live and reads today's lane. Everything else is the
    // customer's own document: the browser renderer (GATE_ESTIMATE_DOC_PDF,
    // the renderer of the customer download, so the operator's copy matches the
    // customer's), else pdfkit on the same live billing lane. Any render
    // failure falls through to pdfkit — the admin download must never 500 on a
    // browser hiccup.
    const sentOfferView = hasSentBundle && (!publicViewable || laneMoved);
    // An unsent draft/scheduled row is not publicViewable, but the operator's
    // copy must still be the document the email will attach (not the legacy
    // pdfkit one), so it renders through the staff-preview pin: the render
    // pass may read the unpublished row, the public route never can.
    const staffDraftRender = unsent && !publicViewable && !estimate.archived_at;
    if (!sentOfferView && (publicViewable || staffDraftRender) && require('../config/feature-gates').isEnabled('estimateDocPdf')) {
      try {
        const { renderEstimateDocumentPdf } = require('../services/pdf/estimate-doc-pdf');
        const buffer = await renderEstimateDocumentPdf(estimate, staffDraftRender ? { staffPreview: true } : {});
        res.set('Content-Type', 'application/pdf');
        res.set('Content-Disposition', `attachment; filename="${proposalPdfFilename(estimate)}"`);
        return res.send(buffer);
      } catch (e) {
        const { sanitizeRenderError } = require('../services/pdf/estimate-doc-pdf');
        logger.warn(`[admin-estimates] browser document render failed for estimate ${estimate.id}; serving pdfkit fallback: ${sanitizeRenderError(e)}`);
      }
    }
    const { acceptanceRecordForEstimate } = require('../services/estimate-acceptance-record');
    generateEstimateProposalPDF(estimate, res, {
      ...(await (sentOfferView ? billing.resolveFrozenBillingContext : billing.resolveProposalBillingContext)(estimate)),
      // Same recorded acceptance the customer's download carries (strict: an
      // accepted document is never produced without its record).
      acceptance: await acceptanceRecordForEstimate(estimate, { strict: true }),
    });
  } catch (err) { next(err); }
});

// GET /:id/schedule-source — one estimate formatted exactly like a
// /admin/customers/:id/schedule-estimates row, so the New Appointment modal can
// surface a quote that has NO customer yet (a lead's estimate). This lets the
// operator schedule a verbal "yes" before the lead is converted; booking then
// attaches the estimate to the chosen customer (POST /admin/schedule). Returns
// the estimate's captured contact + lead linkage so the modal can prefill the
// customer it needs to create.
router.get('/:id/schedule-source', async (req, res, next) => {
  try {
    const estimate = await db('estimates')
      .where({ id: req.params.id })
      .whereNull('archived_at')
      .first(
        'id', 'customer_id', 'status', 'token', 'service_interest', 'estimate_data',
        'estimate_slug', 'monthly_total', 'annual_total', 'onetime_total', 'waveguard_tier',
        'bill_by_invoice', 'show_one_time_option', 'created_at', 'accepted_at', 'expires_at',
        'customer_name', 'customer_phone', 'customer_email', 'address', 'property_id',
      );
    if (!estimate) return res.status(404).json({ error: 'Estimate not found' });

    const { indexServicesForSchedule, scheduleLinesFromEstimate } = require('./admin-customers')._private;
    const serviceRows = await db('services')
      .where({ is_active: true })
      .select(
        'id', 'service_key', 'name', 'short_name', 'category', 'billing_type',
        'frequency', 'visits_per_year', 'default_duration_minutes', 'min_duration_minutes',
        'base_price', 'price_range_min', 'price_range_max',
      )
      .catch(() => []);
    const serviceIndex = indexServicesForSchedule(serviceRows);
    const lines = scheduleLinesFromEstimate(estimate, serviceIndex);

    // Already linked to a live appointment?
    let linked = null;
    try {
      linked = await db('scheduled_services')
        .where({ source_estimate_id: estimate.id })
        .whereNotIn('status', ['cancelled', 'rescheduled'])
        .orderBy('scheduled_date', 'asc')
        .orderBy('window_start', 'asc')
        .first('id', 'scheduled_date', 'window_start', 'service_type', 'status');
    } catch { linked = null; }

    let deposit = null;
    try {
      const { summarizeEstimateDeposit } = require('../services/estimate-deposits');
      deposit = await summarizeEstimateDeposit(
        estimate,
        linked ? { scheduledServiceId: linked.id, useLinkedFallback: false } : {},
      );
    } catch { deposit = null; }

    // Lead linkage — for the modal's customer prefill when there's no customer
    // yet. Prefer the FK (leads.estimate_id); fall back to the public-quote
    // mirror in estimate_data.lead_id.
    let leadId = null;
    try {
      const lead = await db('leads').where({ estimate_id: estimate.id }).whereNull('deleted_at').first('id');
      leadId = lead?.id || null;
      if (!leadId) {
        const data = typeof estimate.estimate_data === 'string'
          ? (() => { try { return JSON.parse(estimate.estimate_data); } catch { return null; } })()
          : estimate.estimate_data;
        leadId = data?.lead_id || null;
      }
    } catch { leadId = null; }

    const monthlyTotal = estimate.monthly_total != null ? Number(estimate.monthly_total) : null;
    const annualTotal = estimate.annual_total != null ? Number(estimate.annual_total) : null;
    const onetimeTotal = estimate.onetime_total != null ? Number(estimate.onetime_total) : null;
    // Mirror the customer endpoint: recurring period charge (monthly, or annual
    // only when there's no monthly) plus any one-time. annual_total is the
    // annualized monthly, so summing both would double-count.
    const quotedTotal = (monthlyTotal || annualTotal || 0) + (onetimeTotal || 0);

    // Whether the Schedule modal may offer one-step annual prepay for this
    // quote + the exact amount the prepay invoice would bill (discount + floor
    // applied). Server-derived so the modal never offers a billing term the
    // accept would reject. Fail-soft: no prepay offer on error.
    let prepay = { eligible: false, invoiceTotal: null };
    try {
      const e = await require('../services/estimate-manual-acceptance').prepayBookingEligibility(estimate);
      prepay = { eligible: !!e.eligible, invoiceTotal: e.invoiceTotal != null ? Number(e.invoiceTotal) : null };
    } catch { prepay = { eligible: false, invoiceTotal: null }; }

    const nameParts = String(estimate.customer_name || '').trim().split(/\s+/).filter(Boolean);

    res.json({
      estimate: {
        id: estimate.id,
        token: estimate.token,
        // Human-facing estimate number (EST-YYYY-NNNN) — matches the
        // schedule-estimates row shape so the provenance card can cite it.
        estimateSlug: estimate.estimate_slug || null,
        // Quoted property — same key as the schedule-estimates row, so the
        // modal's service-address picker lands on it and keeps it selectable.
        propertyId: estimate.property_id || null,
        status: estimate.status,
        serviceInterest: estimate.service_interest,
        acceptedAt: estimate.accepted_at,
        createdAt: estimate.created_at,
        monthlyTotal,
        annualTotal,
        onetimeTotal,
        quotedTotal,
        waveguardTier: estimate.waveguard_tier,
        lines,
        deposit,
        prepay,
        linkedAppointment: linked ? {
          id: linked.id,
          scheduledDate: linked.scheduled_date,
          windowStart: linked.window_start,
          serviceType: linked.service_type,
          status: linked.status,
        } : null,
      },
      customerId: estimate.customer_id || null,
      leadId,
      contact: {
        firstName: nameParts[0] || '',
        lastName: nameParts.slice(1).join(' ') || '',
        phone: estimate.customer_phone || '',
        email: estimate.customer_email || '',
        address: estimate.address || '',
      },
    });
  } catch (err) { next(err); }
});

// POST /:id/archive — tuck an estimate out of the default list. Allowed
// for sent / viewed / declined / expired / accepted. Drafts can't be
// archived (they should be deleted instead — DELETE /:id). Archiving a
// sent or viewed estimate hides it from the admin queue but preserves the
// public token so the customer can still open the link they were sent.
router.post('/:id/archive', async (req, res, next) => {
  try {
    const estimate = await db('estimates').where({ id: req.params.id }).first();
    if (!estimate) return res.status(404).json({ error: 'Estimate not found' });
    if (!['sent', 'viewed', 'declined', 'expired', 'accepted'].includes(estimate.status)) {
      return res.status(400).json({
        error: `Drafts can't be archived — delete the draft instead. Current status: ${estimate.status}.`,
      });
    }
    if (estimate.archived_at) return res.json(estimate);  // idempotent
    // Never park a LIVE estimate holding a received (unconsumed, unrefunded)
    // acceptance deposit: archived rows are excluded from expiration, and
    // sweepTerminalEstimateDeposits only scans declined/expired estimates —
    // archiving would strand the customer's deposit money forever. Same rule
    // as the converted-customer auto-archive sweep. Terminal rows (declined/
    // expired/accepted) archive freely: the sweep already covers them.
    if (['sent', 'viewed'].includes(estimate.status)) {
      const heldDeposit = await db('estimate_deposits')
        .where({ estimate_id: estimate.id, status: 'received' })
        .first('id');
      if (heldDeposit) {
        return res.status(409).json({
          error: 'This estimate holds a customer deposit. Decline it or let it expire first — the refund runs automatically from those states; archiving now would strand the deposit.',
        });
      }
    }
    const archiveUpdates = { archived_at: db.fn.now(), updated_at: db.fn.now() };
    // Parking a LIVE courtship is a loss outcome too (estimator audit
    // 2026-08-29 P0): an optional staff disposition in the body wins;
    // otherwise the row is classified archived_unresolved so it never
    // vanishes from the loss picture. Terminal rows already carry theirs.
    if (['sent', 'viewed'].includes(estimate.status) && !estimate.disposition) {
      const { staffDispositionUpdates } = require('../services/estimate-disposition');
      const given = req.body?.disposition !== undefined || req.body?.declineReason !== undefined
        ? staffDispositionUpdates(req.body)
        : null;
      if (given?.error) return res.status(400).json({ error: given.error });
      let systemUpdates = null;
      if (!given) {
        // Before defaulting to a LOSS, apply the conversion sweep's own
        // criteria (GH codex P1): evidence can land between sweep runs, and
        // this write sets archived_at — the sweep only scans unarchived
        // rows, so a false archived_unresolved here would be permanent.
        // customerConvertedSince fails toward converted on lookup errors
        // (guard-error), which must NOT mint a phantom conversion here.
        let disposition = 'archived_unresolved';
        try {
          const { whereConversionEligibilitySignal, whereNoConversionBeforeEstimate } = require('../services/estimate-conversion-guard');
          // EXACTLY the sweep's predicates (narrow paid-invoice/completed-
          // service evidence + none-before disqualifiers) — a pending
          // booking or customer stage must not mint a conversion here.
          const convertedRow = await db('estimates')
            .where({ id: estimate.id })
            .whereNotNull('customer_id')
            .modify(whereConversionEligibilitySignal)
            .modify(whereNoConversionBeforeEstimate)
            .first('id');
          if (convertedRow) disposition = 'converted_other_path';
        } catch { /* classification stays archived_unresolved */ }
        systemUpdates = {
          disposition,
          disposition_source: 'system',
          disposition_at: db.fn.now(),
        };
      }
      Object.assign(archiveUpdates, given?.updates || systemUpdates);
    }
    // Predicate on the OBSERVED state, not just id (codex pre-push P1
    // TOCTOU): a public decline / accept / conversion sweep committing
    // after the pre-read must not be overwritten by this stale archive
    // classification — the racing writer owns the row's story.
    const [updated] = await db('estimates')
      .where({ id: req.params.id, status: estimate.status })
      .whereNull('archived_at')
      .modify((q) => (estimate.disposition
        ? q.where({ disposition: estimate.disposition })
        : q.whereNull('disposition')))
      .update(archiveUpdates)
      .returning('*');
    if (!updated) {
      return res.status(409).json({ error: 'Estimate changed while you were archiving it. Refresh and retry.' });
    }
    // Post-write verification (GH codex P2): conversion evidence can commit
    // between the classification SELECT and the archive UPDATE, and the
    // sweep never rescans archived rows — so after a SYSTEM
    // archived_unresolved stamp, re-run the same predicates once. Evidence
    // seen now committed before this check and therefore effectively at
    // archive time; evidence landing later genuinely postdates archival.
    if (updated.disposition === 'archived_unresolved' && updated.disposition_source === 'system') {
      try {
        const { whereConversionEligibilitySignal, whereNoConversionBeforeEstimate } = require('../services/estimate-conversion-guard');
        const convertedNow = await db('estimates')
          .where({ id: updated.id })
          .whereNotNull('customer_id')
          .modify(whereConversionEligibilitySignal)
          .modify(whereNoConversionBeforeEstimate)
          .first('id');
        if (convertedNow) {
          const [upgraded] = await db('estimates')
            .where({ id: updated.id, disposition: 'archived_unresolved' })
            .update({ disposition: 'converted_other_path' })
            .returning('*');
          if (upgraded) return res.json(upgraded);
        }
      } catch { /* the unresolved stamp stands */ }
    }
    res.json(updated);
  } catch (err) { next(err); }
});

// POST /:id/unarchive — pulls an archived estimate back into the default view.
router.post('/:id/unarchive', async (req, res, next) => {
  try {
    const estimate = await db('estimates').where({ id: req.params.id }).first();
    if (!estimate) return res.status(404).json({ error: 'Estimate not found' });
    // A draft ARCHIVED by linkage invalidation is permanently
    // non-revivable (codex P0, PR #3304): its composed content —
    // recipient, address, pricing — belongs to the FORMER lead of a
    // repointed/unlinked call, and unarchiving would restore public-token
    // access and make the send claim succeed against the wrong customer.
    // The engine already rebuilt a corrected draft; this one is history.
    // Checked BEFORE the idempotent return (an invalidated-but-live row is
    // never blessed) and enforced ATOMICALLY in the UPDATE's own predicate
    // — a concurrent invalidation between read and write zero-rows into
    // the same 409 (codex P0 r16).
    const invalidatedMessage = 'This draft was invalidated by a call-linkage correction — its content belongs to a different lead. A corrected draft was rebuilt; this one cannot be unarchived.';
    // A draft SUPERSEDED by a clarify-reply re-draft is permanent too:
    // restoring it would put its stale fallback price and public token
    // back alongside the replacement.
    const supersededMessage = 'This draft was superseded by a re-priced replacement (customer answered the bedroom question). The replacement is the live draft; this one cannot be unarchived.';
    const markers = (() => {
      try {
        const data = typeof estimate.estimate_data === 'string'
          ? JSON.parse(estimate.estimate_data) : (estimate.estimate_data || {});
        return {
          invalidatedAt: data?.estimatorEngine?.linkage_invalidated_at || null,
          supersededAt: data?.estimatorEngine?.superseded_at || null,
        };
      } catch { return { invalidatedAt: null, supersededAt: null }; }
    })();
    if (markers.invalidatedAt) return res.status(409).json({ error: invalidatedMessage });
    if (markers.supersededAt) return res.status(409).json({ error: supersededMessage });
    if (!estimate.archived_at) return res.json(estimate);  // idempotent
    // A customer's own plan quote (plan_restart / plan_start) that a newer
    // quote of the same kind replaced is permanent as well (#8132 pre-push
    // r40). The mint archives the quotes it replaces and stamps nothing else,
    // so Unarchive put the older price, and for a restart the older
    // cancellation scope, back beside the live quote, with its link working
    // again. Read as a query, not a stamp: it also covers a quote the office
    // archived before the customer minted the next one, and every quote
    // replaced before this check existed. No other writer clears the archive
    // stamp of such a quote (the quote wizard revives its own drafts only).
    // An accepted quote is history, is never replaced, and is not held here.
    // The read and the write share one transaction under the customer-comms
    // advisory lock, which the mint takes first: a mint in flight has either
    // committed its replacement, and this read sees it, or it waits here and
    // then archives this row with the rest of the lineage. The lock is the
    // pre-read owner's, so the read confirms the owner under it and the write
    // names it: a customer merge that moved the quote gets the retry message.
    const replacedMessage = 'Another plan quote for this customer replaced this one, so it cannot be unarchived. The customer can start a new quote from their portal.';
    const planQuotes = require('../services/cancellation-resolution/restart');
    const heldByLineage = planQuotes.retiresWithLineage(estimate);
    const writeUnarchive = (dbh, owner = {}) => dbh('estimates')
      .where({ id: req.params.id, status: estimate.status, ...owner })
      // Observed-state guard, mirroring the archive route (codex pre-push
      // P1 TOCTOU): a concurrent decline/accept that resolved the archived
      // row owns its disposition — unarchiving from a stale pre-read must
      // not erase it.
      .whereNotNull('archived_at')
      .modify((q) => (estimate.disposition
        ? q.where({ disposition: estimate.disposition })
        : q.whereNull('disposition')))
      .whereRaw("estimate_data->'estimatorEngine'->>'linkage_invalidated_at' IS NULL")
      .whereRaw("estimate_data->'estimatorEngine'->>'superseded_at' IS NULL")
      .update({
        archived_at: null,
        updated_at: db.fn.now(),
        // A LIVE (sent/viewed) row can only have gotten its disposition from
        // the archive action — reviving the courtship un-classifies it, or a
        // later expiry would COALESCE-preserve a stale "archived" loss
        // (codex pre-push P1). Terminal rows (declined/expired/accepted)
        // keep theirs: those were stamped by their own resolution.
        ...(['sent', 'viewed'].includes(estimate.status) ? {
          disposition: null,
          disposition_source: null,
          disposition_at: null,
          disposition_note: null,
          competitor_name: null,
          competitor_price: null,
          // The archive path also wrote the legacy badge label — a revived
          // live row must not keep displaying a stale loss (codex P1).
          decline_reason: null,
        } : {}),
      })
      .returning('*');
    let updated = null;
    let block = null;
    if (heldByLineage) {
      block = await db.transaction(async (trx) => {
        await lockCustomerComms(trx, estimate.customer_id);
        const reason = await planQuotes.lineageUnarchiveBlock(trx, estimate);
        if (!reason) {
          await require('../services/member-free-wasp-usage').assertMemberFreeWaspRowsInTrx(trx, [estimate]);
          [updated] = await writeUnarchive(trx, { customer_id: estimate.customer_id });
        }
        return reason;
      });
      if (block === 'replaced') return res.status(409).json({ error: replacedMessage });
    } else {
      [updated] = await require('../services/member-free-wasp-usage').runUnarchiveWithMemberWaspGuard(db, estimate, writeUnarchive);
    }
    if (!updated) {
      // Zero rows: either a linkage marker (permanent) or a concurrent
      // writer moved the row. Re-read once to say which.
      const fresh = await db('estimates').where({ id: req.params.id }).first('status', 'archived_at', 'disposition', 'customer_id');
      const moved = block === 'moved' || (heldByLineage && !!fresh && fresh.customer_id !== estimate.customer_id);
      const changed = moved || (fresh && (fresh.status !== estimate.status || !fresh.archived_at || (fresh.disposition || null) !== (estimate.disposition || null)));
      return res.status(409).json({ error: changed ? 'Estimate changed while you were unarchiving it. Refresh and retry.' : invalidatedMessage });
    }
    res.json(updated);
  } catch (err) { next(err); }
});

// POST /:id/call-outcome — what a call from the Call today list came to (owner 2026-11-20, D1 A): Booked, Call back,
// Not interested or No answer (shared/estimate-call-today.cjs CALL_OUTCOMES). One tap saves the outcome, who tapped and
// when as an activity_log row on the estimate, and the row leaves Call today until the customer opens or taps the
// estimate again. It only records: it texts, emails and calls nobody, books nothing and changes no estimate field.
// "Not interested" also opens the page's Mark lost box, which saves through PATCH /:id as before. The log line carries
// no customer name (the row's estimate_id and customer_id say whose it is), so a failed insert puts none in the error
// log (AGENTS.md, PII in logs).
router.post('/:id/call-outcome', async (req, res, next) => {
  try {
    const { CALL_OUTCOMES } = require('../../shared/estimate-call-today.cjs');
    const { CALL_OUTCOME_ACTION, staffFirstName } = require('../services/estimate-call-list');
    const outcome = CALL_OUTCOMES.find((o) => o.key === req.body?.outcome);
    if (!outcome) return res.status(400).json({ error: 'Pick an outcome: Booked, Call back, Not interested or No answer.' });
    const estimate = await db('estimates').where({ id: req.params.id }).first('id', 'customer_id', 'status');
    if (!estimate) return res.status(404).json({ error: 'Estimate not found' });
    // A draft was never sent, so no call came of it. Only a draft can be deleted, and an outcome row on it would block
    // that delete (activity_log.estimate_id has no ON DELETE).
    if (estimate.status === 'draft') return res.status(409).json({ error: 'A draft estimate has no call to log. Send it first.' });
    const [row] = await db('activity_log').insert({
      admin_user_id: req.technicianId || null,
      customer_id: estimate.customer_id || null,
      estimate_id: estimate.id,
      action: CALL_OUTCOME_ACTION,
      description: `Call outcome: ${outcome.label}`,
      metadata: JSON.stringify({ outcome: outcome.key }),
    }).returning(['created_at']);
    res.status(201).json({ callOutcome: { outcome: outcome.key, at: row.created_at, by: staffFirstName(req.technician?.name) } });
  } catch (err) { next(err); }
});

// The refusals both follow-up routes judge before anything is sent, so the ready text (GET draft) and the send (POST)
// never disagree. Returns { status, body } for a refusal, or null. assertEstimateSendable throws its own statusCode.
async function followUpRefusal(estimate) {
  if (!estimate.customer_phone) return { status: 400, body: { error: 'No phone on file' } };
  const smsProblem = estimateSmsPhoneProblem(estimate);
  if (smsProblem) return { status: 400, body: { error: smsProblem, code: 'INVALID_SMS_PHONE' } };
  if (estimate.status === 'accepted') return { status: 400, body: { error: 'Already accepted' } };
  assertEstimateSendable(estimate);
  await assertMoveEstimateSendable(db, estimate);
  // Group-aware pricing-authority verdict (#3750, uncapped codex P0 r24):
  // this text carries the estimate link, and the link renders every
  // viewable sibling — a SERVER anchor beside an unverified sibling is
  // refused like any other send while the gate is on.
  if (!(await estimateDeliverableUnderGate(db, estimate))) {
    return {
      status: 409,
      body: {
        error: 'A property on this estimate\'s link has no engine-verified price — re-save it from the estimate tool before sending this follow-up.',
        code: 'PRICING_AUTHORITY_NOT_SERVER',
      },
    };
  }
  return null;
}

const followUpLongUrl = (estimate) => `https://portal.wavespestcontrol.com/estimate/${estimate.token}`;

// Does this estimate's link open the estimate for the customer? Judged as the proposal PDF route judges it: the public
// page's own predicate, then the call-side verdict (a pending linkage invalidation, a call-side block).
async function followUpLinkViewable(estimate) {
  if (!estimate.token || !isEstimateCustomerViewable(estimate)) return false;
  const data = parseEstimateData(estimate.estimate_data);
  return !(await callSideBlockForEstimateData(db, data, { estimateStatus: estimate.status }));
}

// The ready text says "your estimate is here: <link>": only for an open sent estimate (sent or viewed, where the Follow
// Up button shows) whose expiry date, when it has one, is readable and still ahead. Never for a self-serve quote that
// staff did not deliver: it gets no follow-up prompt anywhere (AGENTS.md, zero delivery), so no ready text either.
async function followUpDraftOffersLink(estimate, now = Date.now()) {
  if (!['sent', 'viewed'].includes(estimate.status)) return false;
  if (estimate.expires_at && !(new Date(estimate.expires_at).getTime() > now)) return false;
  const { isUndeliveredSelfServe } = require('../services/self-serve-estimates');
  if (isUndeliveredSelfServe(estimate.source, parseEstimateData(estimate.estimate_data))) return false;
  return followUpLinkViewable(estimate);
}

// The send: a text that carries this estimate's link is refused when the link no longer opens (the estimate expired or
// was pulled while the box was open). A text without the link is not judged here. Nor is a multi-property group: the
// public page can still open a group link whose anchor expired (it leads to a live sibling), so a group keeps today's
// send unchanged.
async function followUpDeadLinkRefusal(estimate, message) {
  if (estimate.estimate_group_id) return null;
  if (typeof message !== 'string' || !estimate.token || !message.includes(followUpLongUrl(estimate))) return null;
  if (await followUpLinkViewable(estimate)) return null;
  return {
    status: 409,
    body: {
      error: 'The estimate link in this text no longer opens for the customer. Remove the link, or send the estimate again first.',
      code: 'ESTIMATE_LINK_NOT_VIEWABLE',
    },
  };
}

// GET /api/admin/estimates/:id/follow-up-draft — the ready text for the Follow Up button. Read only: it sends nothing,
// mints no short link and writes no row. { message: null } = the box keeps its own default words, which carry no link:
// the send would be refused, or the link would not open the estimate for the customer (followUpDraftOffersLink).
router.get('/:id/follow-up-draft', async (req, res, next) => {
  try {
    const estimate = await db('estimates').where({ id: req.params.id }).first();
    if (!estimate) return res.status(404).json({ error: 'Estimate not found' });
    let refused;
    try {
      refused = !!(await followUpRefusal(estimate));
    } catch (err) {
      if (!err.statusCode) throw err;
      refused = true;
    }
    if (refused || !(await followUpDraftOffersLink(estimate))) return res.json({ message: null });
    const [firstName, serviceName] = await Promise.all([
      estimateGreetingFirstName(db, estimate),
      followUpServiceNameFor(estimate),
    ]);
    res.json({ message: buildFollowUpText({ firstName, serviceName, link: followUpLongUrl(estimate) }) });
  } catch (err) { next(err); }
});

// POST /api/admin/estimates/:id/follow-up — manually send a follow-up SMS
router.post('/:id/follow-up', async (req, res, next) => {
  try {
    const estimate = await db('estimates').where({ id: req.params.id }).first();
    if (!estimate) return res.status(404).json({ error: 'Estimate not found' });
    const refusal = (await followUpRefusal(estimate)) || (await followUpDeadLinkRefusal(estimate, req.body.message));
    if (refusal) return res.status(refusal.status).json(refusal.body);

    const longUrl = followUpLongUrl(estimate);
    const viewUrl = await shortenOrPassthrough(longUrl, {
      kind: 'estimate', entityType: 'estimates', entityId: estimate.id, customerId: estimate.customer_id,
      leadId: await leadIdForEstimate(estimate),
      channel: 'sms', purpose: 'estimate_followup_manual',
    });
    const firstName = await estimateGreetingFirstName(db, estimate);

    // The ready text carries the long link; the send swaps in the short one. A message without it goes as typed.
    const msg = req.body.message
      ? swapLongLinkForShort(req.body.message, longUrl, viewUrl)
      : await renderTemplate('estimate_followup_unviewed', {
        first_name: firstName,
        estimate_url: viewUrl,
      }, {
        workflow: 'admin_estimate_followup',
        entity_type: 'estimate',
        entity_id: estimate.id,
      });
    if (!msg) return res.status(422).json({ error: 'SMS template estimate_followup_unviewed is missing or inactive' });

    const smsResult = await sendCustomerMessage({
      to: estimate.customer_phone,
      body: msg,
      channel: 'sms',
      audience: estimate.customer_id ? 'customer' : 'lead',
      purpose: 'estimate_followup',
      customerId: estimate.customer_id || undefined,
      estimateId: estimate.id,
      identityTrustLevel: estimate.customer_id ? 'phone_matches_customer' : 'phone_provided_unverified',
      consentBasis: estimate.customer_id ? undefined : {
        status: 'transactional_allowed',
        source: 'admin_estimate_follow_up',
        capturedAt: estimate.created_at || new Date().toISOString(),
      },
      entryPoint: 'admin_estimate_follow_up',
      metadata: { original_message_type: 'estimate_followup_manual' },
    });
    if (!smsResult.sent) {
      return res.status(422).json({ error: smsResult.reason || smsResult.code || 'SMS send blocked/failed' });
    }
    await db('estimates').where({ id: estimate.id }).update({
      follow_up_count: db.raw('COALESCE(follow_up_count, 0) + 1'),
      last_follow_up_at: db.fn.now(),
    });

    res.json({ success: true });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// The one-time service the booking link pre-selects in /book (the same line the
// auto-accept flow uses), or '' when the estimate has none. Shared by the route
// below and the list's bookingLinkEligible.
function bookingLinkOneTimeLabel(estimateData) {
  try {
    const estData = typeof estimateData === 'string' ? JSON.parse(estimateData) : estimateData;
    const { oneTimeList } = acceptanceServiceLists(estData || {});
    return oneTimeList[0]?.name || '';
  } catch (_) {
    return '';
  }
}

function isExpiredUnacceptedBookingOffer(estimate) {
  return estimate.status !== 'accepted'
    && Boolean(estimate.expires_at)
    && new Date(estimate.expires_at).getTime() <= Date.now();
}

// Whether a list row may offer "Send booking link": the route's refusals that
// depend on the row alone (status, expiry, archived, invoice mode, unresolved
// manager approval, and a recurring-only offer, which routes through onboarding).
// The phone checks and the booked-slot guard stay request-time in the route.
function bookingLinkEligible(estimate, estimateData = estimate.estimate_data) {
  if (!['sent', 'viewed', 'accepted'].includes(estimate.status)) return false;
  if (isExpiredUnacceptedBookingOffer(estimate)) return false;
  if (estimate.archived_at || estimate.bill_by_invoice) return false;
  try {
    if (estimateDataHasUnresolvedManagerApproval(estimateData)) return false;
  } catch (_) {
    return false; // unreadable estimate_data: hide the action, never fail the list
  }
  return !!bookingLinkOneTimeLabel(estimateData) || !(Number(estimate.monthly_total || 0) > 0);
}

// POST /api/admin/estimates/:id/send-booking-link — manual override that
// mirrors the post-accept one-time booking SMS. Re-fires the same flow the
// system auto-runs when a customer accepts a one-time estimate: pre-select
// the service in /book via bookingServiceFor(), use the
// `estimate_accepted_onetime` template (same first_name + service_label +
// booking_url vars). Useful when (a) the auto SMS missed (carrier block,
// no phone at accept time, etc.), (b) admin marked accepted from verbal
// yes and the customer never got the booking text, or (c) operator wants
// to nudge a viewed estimate straight into scheduling without the accept
// step.
router.post('/:id/send-booking-link', async (req, res, next) => {
  try {
    const estimate = await db('estimates').where({ id: req.params.id }).first();
    if (!estimate) return res.status(404).json({ error: 'Estimate not found' });
    if (!estimate.customer_phone) return res.status(400).json({ error: 'No phone on file' });
    {
      const smsProblem = estimateSmsPhoneProblem(estimate);
      if (smsProblem) return res.status(400).json({ error: smsProblem, code: 'INVALID_SMS_PHONE' });
    }

    // Status gate — only active offers can be booked. Drafts aren't real
    // offers yet; declined/expired/archived are intentionally closed and
    // shouldn't be quietly reopened by a self-schedule text.
    if (!['sent', 'viewed', 'accepted'].includes(estimate.status)) {
      return res.status(400).json({
        error: `Booking link can only be sent for sent/viewed/accepted estimates. Current status: ${estimate.status}.`,
      });
    }
    if (isExpiredUnacceptedBookingOffer(estimate)) {
      return res.status(400).json({
        error: 'This estimate has expired. Extend or resend it before sending a booking link.',
      });
    }
    if (estimate.archived_at) {
      return res.status(400).json({ error: 'Estimate is archived. Unarchive first.' });
    }

    // Invoice mode skips the booking flow by design — acceptance generates
    // an invoice immediately and there's no slot to pick. Texting a /book
    // URL would bypass the pay-link delivery the customer is expecting.
    if (estimate.bill_by_invoice) {
      return res.status(400).json({
        error: 'Invoice mode is on for this estimate — booking link not applicable. Disable Invoice mode first.',
      });
    }
    assertEstimateManagerApprovalResolved(estimate);

    // Parse the same one-time line the auto-accept flow uses so we can
    // pre-select the service in /book. A missing one-time line on a
    // recurring estimate is a hard refusal: recurring customers belong in
    // onboarding, not the self-booking flow.
    const oneTimeLabel = bookingLinkOneTimeLabel(estimate.estimate_data);
    if (!oneTimeLabel && Number(estimate.monthly_total || 0) > 0) {
      return res.status(400).json({
        error: 'No one-time service on this estimate — recurring offers route through onboarding, not /book.',
      });
    }
    const primarySvc = bookingServiceFor(oneTimeLabel);

    // Reservation collision guard. If the estimate is already linked to a
    // live scheduled service, this customer has already picked a slot —
    // texting a fresh /book URL would invite a second appointment. Every
    // real booking path (operator "Schedule", the Create Appointment modal,
    // and the customer's own /book) stamps scheduled_services.source_estimate_id
    // — estimate_data.scheduled_service_id is written only by the call-agent
    // assessment pre-draft, so keying the guard on that key alone left every
    // normal booking unchecked. OR both keys and match any live status —
    // TERMINAL_STATUSES (cancelled/completed/no_show/skipped/rescheduled),
    // the same terminal set waveguard-existing-services.js uses, so a
    // skipped or no-show visit doesn't block a legitimate replacement
    // booking link. An UNCLAIMED hold (customer_id NULL) is only truly
    // "booked" once reservation_expires_at is cleared or still in the
    // future — because a customer who abandoned a self-booking hold stays a
    // pending, customer-less row with this source_estimate_id link until
    // the 15-minute sweep reclaims it, and without this an abandoned hold
    // would block the very replacement link staff are trying to send. A
    // COMMITTED row (customer_id set) counts regardless of its
    // reservation_expires_at: estimate-public.js's public-contract comment
    // and slot-reservation.js's own rescue sweep (which selects
    // `reservation_expires_at < now AND customer_id IS NOT NULL` as
    // "expiredCommitted") both document that a real, booked appointment can
    // carry a stray expired timestamp the rescue hasn't cleared yet — the
    // expiry test must never apply to it, or a live appointment reads as
    // gone and a duplicate link goes out.
    let linkedSvcId = null;
    try {
      const estData = typeof estimate.estimate_data === 'string'
        ? JSON.parse(estimate.estimate_data)
        : estimate.estimate_data;
      linkedSvcId = estData?.scheduled_service_id;
    } catch { linkedSvcId = null; }
    // Keep the DB collision check OUTSIDE the JSON parse catch: a transient
    // DB failure must fail closed (500, no SMS) rather than sending a
    // duplicate /book link to a customer who already has a live visit.
    const { TERMINAL_STATUSES } = require('../services/waveguard-existing-services');
    const linked = await db('scheduled_services')
      .where((q) => {
        q.where({ source_estimate_id: estimate.id });
        if (linkedSvcId) q.orWhere({ id: linkedSvcId });
      })
      .whereNotIn('status', TERMINAL_STATUSES)
      .andWhere((q) => {
        q.whereNotNull('customer_id')
          .orWhereNull('reservation_expires_at')
          .orWhereRaw('reservation_expires_at > NOW()');
      })
      .first();
    if (linked) {
      return res.status(409).json({
        error: `Customer already has an appointment on ${linked.scheduled_date} for this estimate. Use the Schedule view to manage the booking.`,
      });
    }

    // estimate_id stamps scheduled_services.source_estimate_id (same
    // correlation the accept-flow links carry) and the namespaced accept
    // token lets the recipient through the customers-only /book gate
    // (GATE_BOOKING_CUSTOMERS_ONLY) — without it this admin-sent link
    // dead-ends at the gate's 403 for anyone not yet on file. The token is
    // never a pricing input (wrong namespace for the pricing-handoff check).
    const gateToken = mintEstimateAcceptToken(
      estimate.id,
      estimate.accepted_at ? new Date(estimate.accepted_at).getTime() : Date.now(),
    );
    const longBookingUrl = `https://portal.wavespestcontrol.com/book?service=${primarySvc.id}&source=admin-manual-booking-resend&estimate_id=${estimate.id}${gateToken ? `&accept_token=${encodeURIComponent(gateToken)}` : ''}`;
    const bookingUrl = await shortenOrPassthrough(longBookingUrl, {
      kind: 'booking', entityType: 'estimates', entityId: estimate.id, customerId: estimate.customer_id,
      leadId: await leadIdForEstimate(estimate),
      channel: 'sms', purpose: 'estimate_booking_link',
    });
    const firstName = await estimateGreetingFirstName(db, estimate);

    // Use the same template as the post-accept SMS so the customer sees a
    // consistent voice. Admin can still override via req.body.message.
    const msg = req.body?.message || (await renderTemplate(
      'estimate_accepted_onetime',
      { first_name: firstName, service_label: primarySvc.label, booking_url: bookingUrl },
    ));
    if (!msg) return res.status(422).json({ error: 'SMS template estimate_accepted_onetime is missing or inactive' });

    const identity = estimate.customer_id
      ? {
        audience: 'customer',
        customerId: estimate.customer_id,
        identityTrustLevel: 'phone_matches_customer',
      }
      : {
        audience: 'lead',
        identityTrustLevel: 'phone_provided_unverified',
        consentBasis: {
          status: 'transactional_allowed',
          source: 'admin_estimate_send_booking_link',
          capturedAt: estimate.created_at || new Date().toISOString(),
        },
      };
    const smsResult = await sendCustomerMessage({
      to: estimate.customer_phone,
      body: msg,
      channel: 'sms',
      purpose: 'estimate_followup',
      estimateId: estimate.id,
      ...identity,
      entryPoint: 'admin_estimate_send_booking_link',
      metadata: {
        original_message_type: 'estimate_accepted_onetime_manual_resend',
        booking_service_id: primarySvc.id,
        booking_service_label: primarySvc.label,
      },
    });
    if (!smsResult.sent) {
      return res.status(422).json({ error: smsResult.reason || smsResult.code || 'SMS send blocked/failed' });
    }
    await db('estimates').where({ id: estimate.id }).update({
      follow_up_count: db.raw('COALESCE(follow_up_count, 0) + 1'),
      last_follow_up_at: db.fn.now(),
    });
    logger.info(`[estimates] Manual booking-link SMS sent for estimate ${estimate.id} → ${primarySvc.id}`);
    res.json({ success: true, bookingServiceId: primarySvc.id, bookingServiceLabel: primarySvc.label });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// POST /api/admin/estimates/:id/extend — push expires_at forward by N days
// and re-arm the expiring-nudge so the customer hears about the new
// deadline. Used when Adam knows a customer is still considering and
// doesn't want the estimate to lapse mid-decision.
//
// Body: { days: 7 | 14 | 30 | 90 | <any 1-180 int> }
// Send SMS by default; pass { silent: true } to skip the customer text.
// Core (expiry anchoring, status revival, nudge re-arm, estimate_extended
// SMS) lives in services/estimate-extension.js, shared with the public
// expired-screen auto-grant — behavior here is 1:1 with the pre-extraction
// inline version, including the 422-after-write template quirk.
router.post('/:id/extend', async (req, res, next) => {
  try {
    const estimate = await db('estimates').where({ id: req.params.id }).first();
    if (!estimate) return res.status(404).json({ error: 'Estimate not found' });

    const days = Number.parseInt(req.body?.days, 10);
    const { extendEstimate } = require('../services/estimate-extension');
    const { newExpiry, status, smsResult, emailResult } = await extendEstimate({
      estimate,
      days,
      silent: !!req.body?.silent,
      entryPoint: 'admin_estimate_extend',
      workflow: 'admin_estimate_extend',
      smsMetadata: { original_message_type: 'estimate_extended_manual' },
    });
    if (smsResult.reason === 'template_missing') {
      return res.status(422).json({ error: 'SMS template estimate_extended is missing or inactive' });
    }

    res.json({
      success: true,
      expires_at: newExpiry.toISOString(),
      days_added: days,
      status,
      sms: { sent: !!smsResult.sent, reason: smsResult.reason || null },
      email: { sent: !!emailResult?.sent, reason: emailResult?.reason || null },
    });
  } catch (err) {
    if (err.statusCode === 400 || err.statusCode === 409) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    next(err);
  }
});

// POST /api/admin/estimates/:id/mark-accepted — admin records a verbal yes.
// This is intentionally separate from PATCH status edits so accepted_at is
// stamped for funnel reporting and acceptance side effects run once.
router.post('/:id/mark-accepted', markAcceptedHandler);
async function markAcceptedHandler(req, res, next) {
  try {
    // The DURABLE call-side verdict blocks a MANUAL acceptance too (codex
    // P0, PR #3304 GH r10b): when estimate-side invalidation failed — the
    // exact case the queued marker covers — the public routes and the
    // delivery paths already refuse, but recording a verbal yes here
    // would still convert the customer and mint billing off a
    // wrong-identity or rejected-call estimate.
    {
      // `status` rides the preflight (codex #4815 r8 P2): a queued
      // row-scoped (agreed-price) verdict never blocks a terminal row, so an
      // idempotent retry on an ALREADY-accepted estimate reaches
      // markEstimateManuallyAccepted's alreadyAccepted result instead of a
      // false 409. Omitted, the guard could not prove the row terminal.
      const row = await db('estimates').where({ id: req.params.id }).first('estimate_data', 'status');
      let data = row?.estimate_data;
      if (typeof data === 'string') {
        try { data = JSON.parse(data); } catch { data = null; }
      }
      if (data && typeof data === 'object') {
        const blocked = await callSideBlockForEstimateData(db, data, { estimateStatus: row?.status });
        if (blocked) {
          return res.status(409).json({
            error: String(blocked).startsWith('move_')
              // Moving PR B1: the move behind a new-home estimate changed.
              ? 'This new-home estimate no longer matches the customer\'s move and cannot be accepted. Make a new one from the Moving card.'
              : 'This estimate is quarantined by a call-linkage correction and cannot be accepted. Rebuild it from the corrected call.',
          });
        }
      }
    }
    const result = await markEstimateManuallyAccepted({
      estimateId: req.params.id,
      adminUserId: req.technicianId,
      source: req.body?.source || 'verbal_yes',
      billingTerm: req.body?.billingTerm || 'standard',
      // The Intelligence Bar card's pins and the dry-run switch are internal
      // arguments, set only by markEstimateAcceptedAsStaff on the request
      // object. NOTHING here reads them from req.body: a caller of the HTTP
      // route cannot supply pins (for example an approved "no email") or
      // switch the accept into a dry run.
      ...(req.acceptExpected && typeof req.acceptExpected === 'object' ? { expected: req.acceptExpected } : {}),
      ...(req.acceptDryRun === true ? { dryRun: true } : {}),
    });
    if (result.dryRun) return res.json({ success: true, ...result });
    clearRouteCacheForRequest(req, ['/admin/dashboard']);
    res.json({ success: true, ...result });
  } catch (err) {
    // err.code rides along (same shape as POST /:id/send): the converter's
    // fail-closed pricing refusals (PER_APPLICATION_ADD_ON_UNPRICED,
    // LEGACY_MONTHLY_TERMITE_UNCONVERTIBLE — docs/public-route-contracts.md)
    // reach the admin UI machine-distinguishable (pre-push codex P1 on #3751).
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
    next(err);
  }
}

// Mark accepted without an HTTP request — the Intelligence Bar's
// accept_estimate tool (owner ruling 2026-10-07, Q5) runs this so the bar and
// the estimate page accept through the SAME handler (the call-linkage
// preflight, markEstimateManuallyAccepted, the dashboard cache clear). It runs
// the handler with the only request fields it reads and resolves the reply it
// would send: { status, json }. An error the handler passes to next() rejects.
function markEstimateAcceptedAsStaff({ estimateId, body, actor, dryRun = false, expected = null }) {
  const req = {
    params: { id: estimateId }, body, technicianId: actor.technicianId, acceptDryRun: dryRun === true, acceptExpected: expected,
  };
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(json) { resolve({ status: this.statusCode, json }); return this; },
    };
    markAcceptedHandler(req, res, reject).catch(reject);
  });
}

// Estimate status values backed by the estimates_status_check constraint
// (models/migrations/20260518000003_estimate_scheduled_send_claims.js).
const ESTIMATE_STATUSES = [
  'draft', 'scheduled', 'sending', 'send_failed', 'sent', 'viewed',
  'accepted', 'declined', 'expired',
];

// The only status the admin UI writes through the generic PATCH is
// 'declined' (decline modals in EstimatePage / EstimateModalsV2 /
// OpportunityActions). Every other transition is owned by a deliberate
// path that stamps timestamps, locks pricing, or fires side effects:
//   accepted              → POST /:id/mark-accepted or the public accept
//   scheduled/sending/
//   send_failed/sent      → POST /:id/send + the scheduled-send cron claims
//   expired               → expiry cron; revival via POST /:id/extend
// Terminal statuses are not writable here: flipping accepted→sent would
// re-arm the public accept link (its guard is whereNotIn accepted/declined/
// expired) and re-run EstimateConverter — tier/monthly_rate rewritten and a
// duplicate first-application invoice.
const PATCHABLE_STATUS_TRANSITIONS = {
  draft: ['declined'],
  scheduled: ['declined'],
  send_failed: ['declined'],
  sent: ['declined'],
  viewed: ['declined'],
  // sending / accepted / declined / expired: no generic-PATCH transitions
};

function resolveEstimateStatusPatch(currentStatus, nextStatus) {
  if (typeof nextStatus !== 'string' || !ESTIMATE_STATUSES.includes(nextStatus)) {
    return {
      ok: false,
      httpStatus: 400,
      error: `Invalid status '${String(nextStatus)}'. Must be one of: ${ESTIMATE_STATUSES.join(', ')}.`,
    };
  }
  if (nextStatus === currentStatus) return { ok: true, noop: true };
  const allowed = PATCHABLE_STATUS_TRANSITIONS[currentStatus] || [];
  if (!allowed.includes(nextStatus)) {
    return {
      ok: false,
      httpStatus: 409,
      error: `Cannot change status from '${currentStatus}' to '${nextStatus}' here. Use the dedicated flow instead (mark-accepted, send, or extend).`,
    };
  }
  return { ok: true, noop: false };
}

// PATCH /api/admin/estimates/:id — update priority, decline reason, status
router.patch('/:id', async (req, res, next) => {
  try {
    const estimate = await db('estimates').where({ id: req.params.id }).first();
    if (!estimate) return res.status(404).json({ error: 'Estimate not found' });

    const updates = {};
    if (req.body.isPriority !== undefined) updates.is_priority = req.body.isPriority;
    // Decline reason is now a NORMALIZED disposition (estimator audit
    // 2026-08-29 P0). Clients send `disposition` (a staff code from
    // estimate-disposition.js, plus competitorName/competitorPrice/
    // dispositionNote) — a legacy `declineReason` label alone still maps to
    // a code so the pipeline's free-text action and older tabs keep working.
    // The human label is preserved in decline_reason for existing badges.
    const wantsDisposition = req.body.disposition !== undefined || req.body.declineReason !== undefined;
    let expiredReason = false;
    if (wantsDisposition) {
      // Loss fields land ONLY on a decline transition in this same request
      // or a reason edit on an already-declined row (codex pre-push P1): a
      // live estimate stamped here would carry the stale staff loss through
      // expiry/conversion via their COALESCEs. Archive reasons belong to
      // the archive endpoint.
      // the call list adds one more: a staff reason on an EXPIRED row, status left alone.
      expiredReason = require('../services/estimate-call-list').staffReasonOnExpiredAllowed(estimate, req.body);
      if (!expiredReason && req.body.status !== 'declined' && estimate.status !== 'declined') {
        return res.status(400).json({ error: 'A decline reason can only be set while declining the estimate (or editing an already-declined one).' });
      }
      const { staffDispositionUpdates } = require('../services/estimate-disposition');
      const verdict = staffDispositionUpdates(req.body);
      if (verdict.error) return res.status(400).json({ error: verdict.error });
      Object.assign(updates, verdict.updates);
    }
    // A customer's own mint (plan_restart / plan_start) is never edited in place, and these two
    // options change what its accept does (codex pre-push r29 on #8132): any change to either gets the
    // revise refusal, in both directions. Turning one back OFF would make a quote the page already
    // refused acceptable again on the same estimate, where a card that tab captured and dropped could
    // be replayed (tenth pre-push audit). Such a quote is replaced instead: the customer's next portal
    // tap archives it and mints a fresh one (reuseLiveQuote).
    const mintRefusal = (req.body.showOneTimeOption !== undefined || req.body.billByInvoice !== undefined)
      ? selfServeMintEditRefusal(estimate) : null;
    if (mintRefusal) return res.status(409).json({ error: mintRefusal });
    if (req.body.showOneTimeOption !== undefined) {
      const nextShowOneTimeOption = !!req.body.showOneTimeOption;
      const deliveryError = nextShowOneTimeOption ? validateEstimateDeliveryOptions({
        showOneTimeOption: true,
        billByInvoice: false,
        onetimeTotal: estimate.onetime_total,
        monthlyTotal: estimate.monthly_total,
        annualTotal: estimate.annual_total,
        estimateData: estimate.estimate_data,
      }) : null;
      if (deliveryError) return res.status(400).json({ error: deliveryError });
      updates.show_one_time_option = nextShowOneTimeOption;
    }
    if (req.body.billByInvoice !== undefined) {
      const nextBillByInvoice = !!req.body.billByInvoice;
      const deliveryError = nextBillByInvoice ? validateEstimateDeliveryOptions({
        showOneTimeOption: false,
        billByInvoice: true,
        onetimeTotal: estimate.onetime_total,
        monthlyTotal: estimate.monthly_total,
        annualTotal: estimate.annual_total,
        estimateData: estimate.estimate_data,
      }) : null;
      if (deliveryError) return res.status(400).json({ error: deliveryError });
      // Structured payment terms exist only where invoice billing consumes
      // them — turning invoice mode OFF while the authored proposal still
      // promises a term would strand a promise no billing path enforces
      // (and Mark won would then 409). Same invariant as the proposal PUT
      // guard, enforced on the other side (codex #3297 r4b).
      if (!nextBillByInvoice && estimate.bill_by_invoice
        && parseEstimateData(estimate.estimate_data)?.proposal?.commercialTerms?.paymentTerms) {
        return res.status(400).json({ error: 'This proposal has structured payment terms, which require invoice billing. Clear the payment terms in the proposal editor first.' });
      }
      // The mirror (GATE_COMMERCIAL_AUTOPAY): Auto Pay never sits on an invoice-mode proposal, so turning invoice mode
      // ON while the proposal says Auto Pay is refused (the write below re-asserts it).
      if (nextBillByInvoice && !estimate.bill_by_invoice
        && parseEstimateData(estimate.estimate_data)?.proposal?.commercialTerms?.paymentTerms === 'autopay') {
        return res.status(400).json({ error: 'This proposal is on Auto Pay, which cannot be combined with Bill by invoice. Set Payment terms to Not set in the proposal editor first.' });
      }
      updates.bill_by_invoice = nextBillByInvoice;
    }
    if (req.body.status !== undefined) {
      // One-tap purchase drafts take NO generic status transitions (Codex
      // #3395 r13 P2): a staff decline flips the row out of 'draft', which
      // strands the open purchase ledger (confirm rejects; neither cleanup
      // sweep reclaims a declined row) and contaminates the declined
      // pipeline with an internal draft the customer never received.
      if (estimate.source === 'one_tap_purchase' && req.body.status !== estimate.status) {
        return res.status(400).json({ error: 'This is an internal one-tap purchase draft — its lifecycle is owned by the purchase flow.' });
      }
      const verdict = resolveEstimateStatusPatch(estimate.status, req.body.status);
      if (!verdict.ok) return res.status(verdict.httpStatus).json({ error: verdict.error });
      // A clarify re-price HOLD refuses the generic decline (codex r5 P0 on
      // #3804): a held row parked send_failed that staff flipped to
      // 'declined' would keep its stale whole-building quote as a terminal
      // nothing re-prices. Lift the hold first (revise the estimate with the
      // answered unit, or archive it). Mirrored on the UPDATE below.
      if (!verdict.noop && siblingRepricePending(estimate)) {
        return res.status(409).json({ error: 'This estimate is held for a re-price (a customer clarify reply). Revise it with the answered unit, or archive it, instead of declining.' });
      }
      // Same-status writes are a no-op for the status column (no declined_at
      // re-stamp); other fields in the same request still persist below.
      if (!verdict.noop) {
        updates.status = req.body.status;
        if (req.body.status === 'declined') {
          updates.declined_at = db.fn.now();
          // A decline without a reason is exactly the unexplained loss the
          // disposition layer exists to end — the modals always send one;
          // this closes the API path.
          if (!updates.disposition) {
            return res.status(400).json({ error: 'A decline reason (disposition) is required to mark an estimate declined.' });
          }
        }
      }
    }

    if (Object.keys(updates).length === 0) return res.json({ success: true });

    // Status flips are guarded optimistically: the UPDATE only lands while
    // the row still holds the status we validated against, so a customer
    // accept racing this PATCH can't be silently overwritten.
    let updateQuery = db('estimates').where({ id: req.params.id });
    // The row must still be in the archive state this handler read: an edit
    // that waited behind an archive (staff, or the draft-retire sweep) must
    // not land on the now-hidden row and report success.
    updateQuery = estimate.archived_at ? updateQuery.whereNotNull('archived_at') : updateQuery.whereNull('archived_at');
    if (updates.status !== undefined) updateQuery = updateQuery.where({ status: estimate.status }).whereRaw(REPRICE_PENDING_ABSENT_SQL);
    // A staff reason on an expired row lands only while the row is still expired: an extension that
    // revived it between the read and this write must not leave a loss reason on a live offer.
    if (expiredReason) updateQuery = updateQuery.where({ status: 'expired' });
    const changesDeliveryOptions = updates.show_one_time_option !== undefined || updates.bill_by_invoice !== undefined;
    if (changesDeliveryOptions) {
      updateQuery = updateQuery.whereNot({ status: 'sending' }).whereRaw(DELIVERY_CLAIM_NOT_LIVE_SQL);
    }
    // Every staff edit stamps updated_at (priority and disposition too): the
    // draft-retire sweep reads it to keep a draft someone touched after a
    // newer estimate was delivered.
    if (Object.keys(updates).length) updates.updated_at = db.fn.now();
    // Turning invoice mode OFF is predicated on the stored proposal STILL
    // having no structured payment term at write time — the pre-read guard
    // above can race a concurrent proposal PUT that saves one (the PUT's
    // write predicates on bill_by_invoice=true; this is the mirror side, so
    // the two writes serialize instead of interleaving into a promised term
    // with no billing path — codex #3297 r4d). JSONB path verified against
    // the live schema.
    if (updates.bill_by_invoice === false) {
      updateQuery = updateQuery.whereRaw(
        "COALESCE(estimate_data->'proposal'->'commercialTerms'->>'paymentTerms', '') = ''",
      );
    }
    // Turning invoice mode ON is predicated on the stored proposal still not being on Auto Pay (the mirror of the
    // proposal PUT, whose Auto Pay write predicates on bill_by_invoice=false).
    if (updates.bill_by_invoice === true && !estimate.bill_by_invoice) {
      updateQuery = updateQuery.whereRaw(
        "COALESCE(estimate_data->'proposal'->'commercialTerms'->>'paymentTerms', '') <> 'autopay'",
      );
    }
    const updatedCount = changesDeliveryOptions ? await db.transaction(async (trx) => {
      // Published siblings stay sent/viewed during a group handoff. Use the
      // same group-then-row lock and in-flight guard as a full revision.
      await lockScheduledGroupGuardGroups(trx, estimate);
      const locked = await trx('estimates').where({ id: estimate.id }).forUpdate().first();
      if (!locked || estimateEditVersion(locked) !== estimateEditVersion(estimate)) return 0;
      await assertNoRevisionDuringGroupSend(trx, locked);
      return updateQuery.transacting(trx).update(updates);
    }) : await updateQuery.update(updates);
    if (!updatedCount) {
      return res.status(409).json({ error: 'Estimate changed while you were editing. Refresh and retry.' });
    }
    logger.info(`[estimates] Updated estimate ${req.params.id}: ${JSON.stringify(Object.keys(updates))}`);
    res.json({ success: true });
  } catch (err) {
    if (err.statusCode === 409) return res.status(409).json({ error: err.message });
    next(err);
  }
});

function draftDeleteError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

async function deleteDraftEstimateInTransaction(trx, estimateId) {
  // Lock one_tap_purchases BEFORE estimates — matching server/services/one-tap-purchase.js
  // confirmation lock order so concurrent delete vs confirm cannot deadlock.
  const lockedOneTapRows = await trx('one_tap_purchases')
    .where({ estimate_id: estimateId })
    .orderBy('id')
    .forUpdate()
    .select('id', 'status');
  const locked = await trx('estimates').where({ id: estimateId }).forUpdate().first();
  if (!locked) throw draftDeleteError(404, 'Estimate not found');
  if (
    locked.status !== 'draft'
    || !estimateNeverIssued(locked)
    || locked.price_locked_at
    || deliveryClaimFresh(parseEstimateData(locked.estimate_data)?.estimatorEngine)
  ) {
    throw draftDeleteError(409, 'This estimate changed while you were deleting it. Refresh and retry.');
  }
  if (lockedOneTapRows.some((r) => r.status === 'completed')) {
    throw draftDeleteError(400, 'This estimate carries a completed one-tap purchase and cannot be deleted.');
  }
  // Release any live uncommitted slot holds inside this transaction AFTER the
  // locked eligibility checks so a failed/409 delete never discards a customer's hold.
  await require('../services/slot-reservation').releaseEstimateHolds({
    estimateId,
    database: trx,
  });
  if (lockedOneTapRows.length) {
    await trx('one_tap_purchases')
      .whereIn('id', lockedOneTapRows.map((r) => r.id))
      .whereNot({ status: 'completed' })
      .del();
  }
  await trx('leads')
    .where({ estimate_id: estimateId })
    .update({ estimate_id: null, updated_at: new Date() });
  const deletedCount = await trx('estimates')
    .where({ id: estimateId, status: 'draft' })
    .whereNull('sent_at')
    .whereNull('viewed_at')
    .whereNull('price_locked_at')
    .whereRaw(DELIVERY_CLAIM_NOT_LIVE_SQL)
    .del();
  if (!deletedCount) {
    throw draftDeleteError(409, 'This estimate changed while you were deleting it. Refresh and retry.');
  }
}

// DELETE /api/admin/estimates/:id — delete a draft estimate only.
// Sent/customer-facing estimates must stay auditably available; use archive
// for closed rows instead of breaking public links.
router.delete('/:id', async (req, res, next) => {
  try {
    const estimate = await db('estimates').where({ id: req.params.id }).first();
    if (!estimate) return res.status(404).json({ error: 'Estimate not found' });
    if (estimate.status !== 'draft') {
      return res.status(400).json({ error: 'Only draft estimates can be deleted. Archive closed estimates instead.' });
    }
    if (!estimateNeverIssued(estimate)) {
      return res.status(400).json({ error: 'Previously issued estimates cannot be deleted. Archive them instead.' });
    }
    if (estimate.price_locked_at || deliveryClaimFresh(parseEstimateData(estimate.estimate_data)?.estimatorEngine)) {
      return res.status(409).json({ error: 'This estimate is locked or being sent and cannot be deleted.' });
    }
    // One-tap ledger rows FK this estimate (NO ACTION): without removing
    // them first the delete below dies on 23503. A completed ledger row is
    // a consent artifact and must never be deleted — re-asserted under lock
    // inside the transaction too so a racing completion cannot be deleted.
    const oneTapRows = await db('one_tap_purchases')
      .where({ estimate_id: req.params.id })
      .select('id', 'status');
    if (oneTapRows.some((r) => r.status === 'completed')) {
      return res.status(400).json({ error: 'This estimate carries a completed one-tap purchase and cannot be deleted.' });
    }
    await db.transaction((trx) => deleteDraftEstimateInTransaction(trx, req.params.id));
    logger.info(`[estimates] Deleted estimate ${req.params.id}`);
    res.json({ success: true });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// Malformed UUID :id path parameters throw Postgres 22P02; answer 404 instead
// of 500 while preserving unrelated 22P02 DB errors on valid estimate UUIDs
// and keeping synthetic-id unit mocks unaffected.
router.use((err, req, res, next) => (
  err?.code === '22P02' && req._estimateIdParam && !ESTIMATE_UUID_RE.test(req._estimateIdParam)
    ? res.status(404).json({ error: 'Estimate not found' })
    : next(err)
));

// The old POST /cleanup-demo endpoint (bulk-delete estimates matching a
// hardcoded list of seed customer names) is intentionally GONE: it was live
// in production, reachable by any staff token, and deleted by name match
// alone — a real customer sharing a seed name would lose sent/accepted
// estimates permanently. One-off seed cleanup belongs in ops/agents/ scripts,
// not a standing route.

router._internals = {
  estimateSmtpContent,
  perApplicationLinesForRow,
  perApplicationByEstimateId,
  acceptanceRecordIdSet,
  clearQuoteRequirementFlags,
  resolveBlockingAutomationForProposal,
  clearStaleProposalDelivery,
  assertEstimateSendable,
  sendRequiresServerPricingFor,
  isAuthoredProposalRow,
  PROPOSAL_PROVENANCE_SOURCE,
  shadowLogFallbackDelivery,
  SERVER_PRICING_AUTHORITY_SQL,
  GATED_SEND_AUTHORITY_SQL,
  assertAutoSendPricingAuthority,
  findGroupSiblingBlockingSend,
  blockingSiblingMessage,
  notifyPricingFallbackAfterCommit,
  assertEstimateManagerApprovalResolved,
  leadEstimateAutomationSummary,
  estimateDataHasBlockingLeadAutomation,
  estimateMatchesSentOnlyScope,
  sendEstimateEmail,
  moneySummary,
  currentQuoteMoneySummary,
  estimateEmailPayload,
  estimateEmailIdempotencyKey,
  smtpFallbackAllowed,
  resolveEstimateStatusPatch,
  applyEstimateSearchFilter,
  operatorFirstVisitDiscountForEditSource,
  operatorSetupFeeWaiverForEditSource,
  prepareProductDocsBeforeSend,
  parseCustomEstimateSms,
  CUSTOM_ESTIMATE_SMS_MAX_LENGTH,
};

module.exports = router;
// Publish-without-delivery consumers (report click-to-estimate mint) freeze
// the SAME send snapshot the send/sibling-publication paths do — one bundle
// builder, so a minted estimate's locked price replays exactly like a sent
// one. Lazy-required by services to avoid load-order cycles.
module.exports.buildEstimateSendSnapshot = buildEstimateSendSnapshot;
module.exports.applyLeadServiceForSend = applyLeadServiceForSend;
module.exports.revertLeadServiceForSend = revertLeadServiceForSend;
module.exports.markLeadServiceRevertPending = markLeadServiceRevertPending;
module.exports.clearEstimateDeliveryClaim = clearEstimateDeliveryClaim;
module.exports.clearGroupSiblingDeliveryClaims = clearGroupSiblingDeliveryClaims;

// Same handler as POST /:id/mark-accepted — see markEstimateAcceptedAsStaff above.
module.exports.markEstimateAcceptedAsStaff = markEstimateAcceptedAsStaff;
// Same handlers as POST /:id/send and GET /:id/send-preview — see sendEstimateFromBar above.
module.exports.sendEstimateFromBar = sendEstimateFromBar;
module.exports.estimateSendPreviewForBar = estimateSendPreviewForBar;
