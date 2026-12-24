/**
 * Per-customer link builders for the SMS composer's Insert Link sheet —
 * the link kinds beyond the existing reschedule/re-service pair:
 * review request, pay balance, latest estimate, referral, Auto Pay setup,
 * and (step 2) appointment page, card request, prep guide, latest service
 * report, contract signing, payer statement.
 *
 * Contract mirrors reschedule-link/reservice-link: each builder returns
 * { url, line, ...context } with url null + a `reason` sentence when there
 * is nothing to insert (the route turns that into a 404 {error}). The line
 * is a self-contained plain-ASCII SMS clause ending in '\n\n'.
 *
 * These reuse the owning systems rather than minting parallel credentials:
 *   review   — ReviewService.createInline (the dispatch completion-SMS
 *              pattern) with armSafetyNet:false: mints a real
 *              review_requests row WITHOUT sending and WITHOUT a scheduled
 *              fallback — the operator's composer send is the only delivery
 *              (POST /sms marks it delivered); a withdrawn link's row is
 *              retired via customer-link/cancel.
 *   pay      — open-balance.js selection (self-pay only, live payer
 *              re-resolution) + the oldest open invoice's /pay/:token link,
 *              short-wrapped with the repo-wide invoice idiom. Totals a
 *              resolve failure made incomplete suppress the amount, never
 *              understate it.
 *   estimate — the customer's newest OPEN estimate (sending/sent/viewed ∩
 *              isEstimateCustomerViewable), short-wrapped kind 'estimate'.
 *   referral — referral-engine.resolvePromoter: idempotent, self-healing,
 *              guarantees a personal /r/CODE link. No short code (referral
 *              links go out raw everywhere).
 */

const db = require('../models/db');
const logger = require('./logger');
const { publicPortalUrl } = require('../utils/portal-url');
const { isDeployedProduction } = require('../utils/railway-deployment');
const { etCalendarDayOf, formatETDayDate, parseETDateTime } = require('../utils/datetime-et');
const { shortenOrPassthrough, invoiceShortCodePrefix } = require('./short-url');

// Estimate statuses that count as "open" for a composer insert: delivered or
// mid-delivery, not yet resolved. Draft/scheduled are unpublished (must never
// be linked), accepted/declined/expired/void are settled, quote_required
// needs a human quote first.
const OPEN_ESTIMATE_STATUSES = ['sending', 'sent', 'viewed'];

// The gate outcomes checkUnscheduledAskGates can return, phrased for the
// composer (mirrors the messages create() throws for the same outcomes).
const REVIEW_GATE_REASONS = {
  in_cadence: 'Customer is in an active review cadence — manage outreach from the cadence instead of a one-off link.',
  at_cap: 'Customer has already received 3 review requests in the last 6 months',
  cooldown: 'Customer received a review request in the last 30 days',
  already_queued: 'A review request to this customer is already queued and will send automatically.',
  in_flight: 'A review request to this customer is being sent right now.',
};

async function buildReviewRequestLink(customerId) {
  const ReviewService = require('./review-request');
  const { runExclusive } = require('../utils/cron-lock');
  const customer = await db('customers').where({ id: customerId }).first('id', 'has_left_google_review');
  if (customer?.has_left_google_review) {
    return { url: null, line: '', reason: 'This customer is already marked as having left a review' };
  }
  // No click guard by owner ruling: the Quick Links link is the staff "send
  // anytime" link, so an earlier tap does not suppress a fresh one. A tap on the
  // new link still records and stops the cadence (review-gate /go).

  // A composer mint is an unscheduled ask like /trigger — it must pass the
  // SAME gate stack (cadence, 3-in-180d cap, 30-day cooldown, already-queued)
  // or the sheet becomes a path around the caps. Gate-check + mint run under
  // the per-customer advisory lock create() uses so a concurrent trigger
  // can't slip a second ask past the gates between check and insert.
  //
  // armSafetyNet:false — the row is UNSCHEDULED: the only delivery is the
  // operator's own composer send (which marks it delivered). No scheduler
  // ever picks the row up, so an abandoned draft can't auto-text the
  // customer later, the fallback can't target a different recipient than
  // the operator composed to, and cancellation has no send to race.
  const minted = await runExclusive(
    `review-send:${customerId}`,
    async () => {
      const gate = await ReviewService.checkUnscheduledAskGates(customerId, { staffComposer: true });
      if (!gate.allowed) return { gate };
      return { inline: await ReviewService.createInline({ customerId, armSafetyNet: false }) };
    },
    { recordHealth: false },
  );
  if (minted?.skipped) {
    return { url: null, line: '', reason: 'A review request to this customer is already being sent — try again in a moment' };
  }
  if (minted?.gate) {
    return { url: null, line: '', reason: REVIEW_GATE_REASONS[minted.gate.outcome] || 'Review request blocked' };
  }
  const inline = minted?.inline;
  if (!inline?.url) {
    return { url: null, line: '', reason: 'No review link for this customer — review texts may be turned off in their notification preferences' };
  }

  return {
    url: inline.url,
    line: `Would you share how we did? It takes 30 seconds: ${inline.url}\n\n`,
    requestId: inline.requestId,
  };
}

async function buildPayBalanceLink(customerIds) {
  const { openBalanceSummary } = require('./open-balance');

  // Oldest open self-pay invoice across the account is the anchor — the pay
  // page itself (GATE_PAY_INCLUDE_BALANCE) offers the rest of the balance.
  // openBalanceInvoices deliberately never selects tokens, so the anchor's
  // token comes from its own scoped query.
  //
  // The reported amount comes from the pay page's OWN authority (below):
  // anchor scoping alone still overclaims, because the combined flow is
  // opt-in (GATE_PAY_INCLUDE_BALANCE) and excludes stopped-dunning siblings
  // and rows owned by a live PaymentIntent — the figure must match what the
  // linked page will actually display and charge.
  let anchor = null;
  let anchorSummary = null;
  let anchorIncomplete = false;
  for (const id of customerIds) {
    let incomplete = false;
    const summary = await openBalanceSummary(id, {
      onResolveFailure: () => { incomplete = true; },
      onTruncation: () => { incomplete = true; },
    });
    const first = summary.invoices[0];
    if (first) {
      const firstDue = new Date(first.due_date || first.created_at || 0).getTime();
      const anchorDue = anchor ? new Date(anchor.due_date || anchor.created_at || 0).getTime() : Infinity;
      if (firstDue < anchorDue) {
        anchor = first;
        anchorSummary = summary;
        anchorIncomplete = incomplete;
      }
    }
  }
  if (!anchor || !(anchorSummary.total > 0)) {
    return { url: null, line: '', reason: 'No open balance on this account' };
  }

  // Full row: combinedEligibleSiblings and amountDueCents read payer/amount
  // columns, not just the token.
  const invoice = await db('invoices').where({ id: anchor.id }).first();
  if (!invoice?.token) {
    return { url: null, line: '', reason: 'No open balance on this account' };
  }

  // Derive the displayed figure from the pay page's combined-payment
  // authority so the composer never announces a balance the link can't
  // settle: combinedEligibleSiblings is exactly what GET /pay/:token uses —
  // it returns null when the combined flow won't engage (gate off, payer
  // resolution, incomplete read, no siblings) and otherwise the sibling
  // rows it will itemize, already filtered for stopped dunning and live
  // PaymentIntent ownership. It never throws; null degrades the figure to
  // the anchor invoice alone, which is what the page will show and charge.
  let balance = null;
  if (!anchorIncomplete) {
    const { combinedEligibleSiblings, amountDueCents } = require('./pay-combined');
    const siblings = (await combinedEligibleSiblings(invoice)) || [];
    const totalCents = amountDueCents(invoice)
      + siblings.reduce((sum, sib) => sum + amountDueCents(sib), 0);
    balance = { total: totalCents / 100, count: 1 + siblings.length };
  }
  const url = await shortenOrPassthrough(`${publicPortalUrl()}/pay/${invoice.token}`, {
    kind: 'invoice',
    entityType: 'invoices',
    entityId: invoice.id,
    customerId: invoice.customer_id,
    channel: 'sms',
    purpose: 'composer_insert',
    codePrefix: invoiceShortCodePrefix(invoice),
  });
  return {
    url,
    line: `You can view and pay your balance securely here: ${url}\n\n`,
    // An incomplete read (payer resolve failure / truncation) may understate
    // the total — say nothing about the amount rather than assert a wrong
    // figure (the open-balance SMS-line rule). balance stays null then.
    balance,
  };
}

const { findLatestOpenEstimateForLead, verifyEstimateDeliverable, checkLeadEstimateLinks } = require('./composer-lead-estimate-link');

// The newest OPEN, customer-viewable, pricing-gate-deliverable estimate on
// the account — resolved WITHOUT minting anything, so a caller can decide
// whether the link will actually be sent before a permanent short_codes row
// exists (GH codex #3814 r1 P2). When `estimateId` is pinned (e.g. from a
// draft action chip), validate ONLY that estimate and refuse if ineligible.
async function findLatestOpenEstimate(customerIds, { estimateId = null } = {}) {
  const { isEstimateCustomerViewable } = require('../routes/estimate-public');
  if (estimateId) {
    const row = await db('estimates')
      .where({ id: estimateId }).whereIn('customer_id', customerIds)
      .whereIn('status', OPEN_ESTIMATE_STATUSES).whereNull('archived_at').first();
    if (!row?.token || !isEstimateCustomerViewable(row)) {
      return { estimate: null, reason: 'That estimate is no longer open or eligible for this account' };
    }
    return verifyEstimateDeliverable(row, 'That estimate has no engine-verified price — re-save it from the estimate tool before linking it');
  }
  const PAGE = 15;
  let estimate = null;
  for (let offset = 0; ; offset += PAGE) {
    const rows = await db('estimates')
      .whereIn('customer_id', customerIds)
      .whereIn('status', OPEN_ESTIMATE_STATUSES)
      .whereNull('archived_at')
      .orderBy('created_at', 'desc')
      .offset(offset)
      .limit(PAGE);
    estimate = rows.find((row) => isEstimateCustomerViewable(row)) || null;
    if (estimate || rows.length < PAGE) break;
  }
  if (!estimate?.token) {
    return { estimate: null, reason: 'No open estimate on this account' };
  }
  return verifyEstimateDeliverable(estimate, 'The latest open estimate has no engine-verified price — re-save it from the estimate tool before linking it');
}

// Mint the customer-facing short link for an estimate findLatestOpenEstimate
// resolved. createShortCode always inserts a fresh row, so a caller whose
// send can retry (the call-booking confirmation) passes reuseExisting to
// take the earliest code THIS purpose already minted for the estimate
// instead of accumulating bearer links across retries (pre-push codex P1);
// never another workflow's code — click attribution stays with the send
// that minted it. The composer insert keeps its own per-insert code.
async function mintEstimateLink(estimate, { purpose = 'composer_insert', reuseExisting = false } = {}) {
  if (reuseExisting) {
    const { existingShortUrlFor } = require('./short-url');
    const reused = await existingShortUrlFor({ kind: 'estimate', entityType: 'estimates', entityId: estimate.id, purpose });
    if (reused) {
      return {
        url: reused,
        line: `You can view your estimate here: ${reused}\n\n`,
        estimate: { id: estimate.id, serviceType: estimate.service_type || null, status: estimate.status },
      };
    }
  }
  const url = await shortenOrPassthrough(`${publicPortalUrl()}/estimate/${estimate.token}`, {
    kind: 'estimate',
    entityType: 'estimates',
    entityId: estimate.id,
    customerId: estimate.customer_id,
    channel: 'sms',
    // Click-tracking label only (short-url row.purpose): the composer
    // insert by default; the call-booking confirmation passes its own.
    purpose,
  });
  return {
    url,
    line: `You can view your estimate here: ${url}\n\n`,
    estimate: { id: estimate.id, serviceType: estimate.service_type || null, status: estimate.status },
  };
}

// The call-booking confirmation's accept line resolves the NEWEST open
// estimate, and only when the accept page would adopt this very visit
// (findLinkedUpcomingAppointment pinned to it). `estimateId` pins a choice
// already persisted on the reminder row (appointment_reminders
// .confirmation_estimate_id): the stranded-confirmation sweep re-delivering
// a held text must not switch to an estimate created since — a stale pin
// yields no line, never a different estimate's.
async function resolveConfirmationEstimate({ customerId, scheduledServiceId, estimateId = null }) {
  const { estimate } = await findLatestOpenEstimate([customerId]);
  if (!estimate) return null;
  if (estimateId && String(estimate.id) !== String(estimateId)) return null;
  const { findLinkedUpcomingAppointment, adoptionServiceModesForContract } = require('../routes/estimate-public');
  let estData = estimate.estimate_data;
  if (typeof estData === 'string') { try { estData = JSON.parse(estData); } catch { estData = {}; } }
  estData = estData || {};
  const offered = await findLinkedUpcomingAppointment(estimate, estData, {
    appointmentId: String(scheduledServiceId),
    serviceModes: adoptionServiceModesForContract(estimate, estData),
  });
  return offered && String(offered.id) === String(scheduledServiceId) ? estimate : null;
}

// Accept line for a confirmation text, minted at SEND time: callers resolve
// (never mint) the estimate up front, so the permanent short_codes row
// exists only for a text that is actually going out (GH codex #3814 r1
// P2). Best-effort — a mint failure sends the plain confirmation rather
// than losing it.
async function appendEstimateAcceptLine(body, estimate, { scheduledServiceId = null } = {}) {
  if (!estimate || !body) return body;
  try {
    const { url } = await mintEstimateLink(estimate, { purpose: 'call_booking_confirmation', reuseExisting: true });
    if (!url) return body;
    return `${String(body).trimEnd()}\n\nYou can accept your estimate and choose your plan here: ${url}`;
  } catch (err) {
    logger.warn(`[composer-links] open-estimate accept line skipped for visit ${scheduledServiceId}: ${err.message}`);
    return body;
  }
}

async function buildLatestEstimateLink(customerIds, { purpose = 'composer_insert', estimateId = null } = {}) {
  const found = await findLatestOpenEstimate(customerIds, { estimateId });
  if (!found.estimate) return { url: null, line: '', reason: found.reason };
  return mintEstimateLink(found.estimate, { purpose });
}

async function buildLeadEstimateLink(lead, last10, { purpose = 'composer_insert', estimateId = null, rawPhone = null } = {}) {
  const found = await findLatestOpenEstimateForLead(lead, last10, { estimateId, rawPhone });
  if (!found.estimate) return { url: null, line: '', reason: found.reason };
  return mintEstimateLink(found.estimate, { purpose });
}

// The code of a member link that GET /r/:code answers (routes/referral-links.js): https, an owned portal host, the
// path /r/<code> with at most one trailing slash, and a code of that route's shape (its CODE_RE: keep the two in
// sync). null for every other link. Strict on purpose: buildReferralLink promises a credit only for such a link.
// The send check reads referral links more widely (ownedBearerShapes), because it must judge every link that could
// be one.
const MEMBER_LINK_PATH_RE = /^\/r\/([A-Za-z0-9_-]{4,32})\/?$/;
function memberLinkCode(link) {
  try {
    const url = new URL(String(link || '').trim());
    if (url.protocol !== 'https:' || !ownedPortalHosts().includes(ownedHostKey(url.host))) return null;
    return MEMBER_LINK_PATH_RE.exec(url.pathname)?.[1] || null;
  } catch {
    return null;
  }
}

async function buildReferralLink(customerId) {
  const { resolvePromoter, getLiveSettings, step2FriendCreditCentsOf } = require('./referral-engine');
  const { composerReferralLine } = require('./referral-step2');
  // Same STRICT settings read as the report referral endpoint
  // (reports-public.js): no live row or inactive program = no enrollment
  // and no link — enrollPromoter's own getSettings() falls back to
  // permissive defaults, which would let an admin enroll a promoter and
  // text a working, tracked referral after the owner disabled the program.
  // FAIL CLOSED on an unavailable read too.
  let liveSettings = null;
  try {
    liveSettings = await getLiveSettings();
  } catch {
    liveSettings = null;
  }
  if (!liveSettings?.program_active) {
    return { url: null, line: '', reason: 'Referral program is not active' };
  }
  let promoter;
  try {
    // Enroll-or-resolve: a multi-property sibling whose phone already backs
    // another sibling's promoter resolves the household promoter read-only,
    // scoped to the account (referral-engine.resolvePromoter); a cross-
    // account collision rethrows → the plain reason, never a guessed
    // attribution. Log err.code only, never err.message — PG constraint
    // violations quote the conflicting value, which here is a phone number
    // (AGENTS.md PII-in-logs rule).
    ({ promoter } = await resolvePromoter(customerId));
  } catch (err) {
    logger.warn(`[composer-links] referral enroll failed (customerId=${customerId}, code=${err?.code || 'none'})`);
    return { url: null, line: '', reason: 'Could not build a referral link for this customer' };
  }
  if (!promoter?.referral_link) {
    return { url: null, line: '', reason: 'Could not build a referral link for this customer' };
  }
  // GATE_REFERRAL_STEP2: the friend's credit from the live row read above (0 = today's line: gate off, paused, or no
  // amount). The line states it only when the link in the line leads to a member the office can confirm:
  //  - the link is one the public route answers, and the code is read from it (memberLinkCode above).
  //    getPromoterReferralLink can keep a stored link that is not such a link, and it names nobody;
  //  - that code has an owner the Referrals queue can name (referral-inbound customerForCode, the same rule as
  //    the friend page in routes/referral-links.js). A household promoter can belong to an archived sibling profile.
  // A failed lookup is a no. Gate off: no lookup.
  let friendCents = step2FriendCreditCentsOf(liveSettings);
  if (friendCents > 0) {
    try {
      const code = memberLinkCode(promoter.referral_link);
      const { customerForCode } = require('./referral-inbound');
      if (!code || !(await customerForCode(code))) friendCents = 0;
    } catch (err) {
      logger.warn(`[composer-links] referral code owner lookup failed (customerId=${customerId}, code=${err?.code || 'none'})`);
      friendCents = 0;
    }
  }
  return {
    url: promoter.referral_link,
    line: composerReferralLine(promoter.referral_link, friendCents),
  };
}

/**
 * Consultation link (lead-inspection-link-scope.md §4) for the Insert Link
 * sheet's `consultation` kind. The composer has no lead picker of its own,
 * so the row it inserts for is the resolved customer's newest non-deleted,
 * still-OPEN lead (leads.customer_id = customerId, applyOpenLeadPredicate
 * — lead-statuses.js's canonical status IN OPEN_LEAD_STATUSES AND
 * converted_at IS NULL, pre-push Codex P1: an existing customer's won/lost
 * lead must never mint a free-consultation invitation). No caller-supplied
 * lead override (Codex #4709 r15 P2): the composer never sends one, and a
 * lead-scoped send belongs on the Leads page. Renders the same
 * admin-editable lead_consultation_link SMS template the Leads page action
 * uses (buildLeadConsultationSmsLine) so both surfaces send identical copy
 * and never drift.
 */
async function buildConsultationLink(customerId) {
  const { buildLeadConsultationSmsLine } = require('./lead-consultation-link');
  const { applyOpenLeadPredicate } = require('./lead-statuses');
  const lead = await applyOpenLeadPredicate(
    db('leads').where({ customer_id: customerId }).whereNull('deleted_at')
  )
    .orderBy('created_at', 'desc')
    .first('id', 'first_name', 'phone');
  if (!lead) return { url: null, line: '', reason: 'No lead on file for this customer' };
  // Codex #4709 r4 P2: the send check requires the lead's own phone to be
  // the destination (this customer's number). Refuse before minting rather
  // than hand back an unsendable draft and a live, unused short code.
  const destination = await db('customers').where({ id: customerId }).whereNull('deleted_at').first('phone');
  if (!digitsLast10(destination?.phone) || digitsLast10(lead.phone) !== digitsLast10(destination.phone)) {
    return { url: null, line: '', reason: "This lead's phone differs from the customer's number — send the link from the Leads page" };
  }
  // The chosen lead rides back so the composer's send can bind the link to
  // it even with customer context (Codex #4709 r9 P1).
  const built = await buildLeadConsultationSmsLine(lead.id, lead.first_name);
  return built?.url ? { ...built, leadId: lead.id } : built;
}

// Every skip requestAutopaySetupLink can return, phrased for the composer
// (same vocabulary as cardLinkStatus.describeAutopaySetupLinkResult on the
// Customers page — one plain sentence per outcome, unknown reasons stay
// visible rather than pretending a link exists).
const AUTOPAY_SKIP_REASONS = {
  gate_off: 'Auto Pay setup links are switched off (GATE_AUTOPAY_SETUP_LINK)',
  customer_not_found: 'Customer not found',
  payer_billed: 'This customer bills to a third-party payer — no Auto Pay setup link',
  payer_check_uncertain: 'Could not confirm who this customer bills to — try again in a moment',
  autopay_already_active: 'This customer is already on Auto Pay',
  saved_method_available: 'This customer already has a saved card. The office can turn on Auto Pay.',
  autopay_paused: 'Auto Pay is already set up but paused — resume it instead of sending a setup link',
  unsupported_billing_lane: 'Auto Pay setup links are only for per-visit and per-application customers',
  completion_in_progress: 'This customer is finishing an Auto Pay setup right now — try again in a few minutes',
  autopay_sms_gate_off: 'Auto Pay customer texts are switched off (GATE_AUTOPAY_CUSTOMER_SMS)',
  template_inactive: 'The Auto Pay setup text is inactive in Templates — activate it before texting a setup link',
  template_missing_link: 'The Auto Pay setup text in Templates has no {secure_link} placeholder — add it before texting a setup link',
};

// The composer's insert IS an SMS delivery (the operator's /sms send goes
// out as original_message_type 'manual', so the Auto Pay classifier never
// re-applies its gates). Enforce the same two levers the service's own SMS
// branch checks — the customer-SMS rollout gate and the template's active
// toggle — BEFORE anything mints or enrolls (GH Codex #3812 r1 P1). Fail
// closed on an unreadable template row.
async function autopaySmsLever() {
  if (!require('../config/feature-gates').isEnabled('autopayCustomerSms')) return 'autopay_sms_gate_off';
  try {
    const row = await db('sms_templates').where({ template_key: 'autopay_setup_link' }).first('is_active');
    if (!row || row.is_active === false) return 'template_inactive';
  } catch (err) {
    logger.warn(`[composer-links] autopay template lookup failed: ${err.message}`);
    return 'template_inactive';
  }
  return null;
}

/**
 * Auto Pay setup link — delegates entirely to autopay-setup-link's ONE
 * entry point (inline delivery: mint or reuse the live /secure/:token row,
 * send nothing — the composer send is the only delivery). Every policy
 * decision (gate, payer exemption, already-on-Auto-Pay, paused, lane,
 * saved-method auto-secure, dedup) stays there; this only translates the
 * outcome into the composer's { url, line } / reason contract.
 *
 * auto_secured is the one outcome that is neither a link nor a refusal: a
 * consented saved card covered the ask and was enrolled (same behavior as
 * the Customers page button) — there is nothing to insert, and the reason
 * says so explicitly so the operator does not text a link that no longer
 * matters.
 */
async function buildAutopaySetupLink(customerId, options) {
  const lever = await autopaySmsLever();
  if (lever) return { url: null, line: '', reason: AUTOPAY_SKIP_REASONS[lever] };
  const { requestAutopaySetupLink } = require('./autopay-setup-link');
  const result = await requestAutopaySetupLink({ customerId, delivery: 'inline', trigger: 'admin', ...options });
  // A successful mutation, not a missing link (GH Codex #3812 r2 P2): the
  // route answers 200 with autoSecured so the composer reports it as done.
  if (result?.action === 'auto_secured') {
    return { url: null, line: '', autoSecured: true };
  }
  if (result?.action === 'link_created' && result.secureUrl) {
    // The customer-facing copy is the reviewed autopay_setup_link SMS
    // template — the SAME body the direct Auto Pay text path renders — not
    // a second hand-written copy (GH Codex #3812 r3 P1). Rendered here with
    // the real link, collapsed to ONE line so the composer's recipient-
    // change strip removes the whole message with the tracked URL (r1 P2),
    // and flagged standalone: it already greets, so the composer inserts it
    // as-is instead of wrapping it in the generic prefill.
    const { renderTemplate } = require('./appointment-card-request');
    const profile = await db('customers').where({ id: customerId }).first('first_name');
    const body = await renderTemplate({ first_name: profile?.first_name || 'there', secure_link: result.secureUrl }, 'autopay_setup_link');
    if (!body) return { url: null, line: '', reason: AUTOPAY_SKIP_REASONS.template_inactive };
    // validateTemplateBody does not require {secure_link} for this key — an
    // edit that drops it renders fine and would text setup copy with no
    // link (GH Codex #3812 r4 P2). The minted URL must be in the body —
    // compared scheme-stripped, because getTemplate strips https:// from
    // owned portal hosts before returning (r5 P1).
    const { stripSmsUrlScheme } = require('./messaging/sms-link-policy');
    if (!String(body).includes(stripSmsUrlScheme(result.secureUrl))) {
      return { url: null, line: '', reason: AUTOPAY_SKIP_REASONS.template_missing_link };
    }
    return {
      url: result.secureUrl,
      line: `${String(body).replace(/\s*\n+\s*/g, ' ').trim()}\n\n`,
      standalone: true,
      expiresAt: result.expiresAt || null,
    };
  }
  const reason = String(result?.reason || '');
  return { url: null, line: '', reason: AUTOPAY_SKIP_REASONS[reason] || `Could not build an Auto Pay setup link (${reason || 'unknown'})` };
}

// The /secure/:token bearer the composer inserts (autopay-setup-link mints
// 16 random bytes base64url = 22 chars; the visit lane's card requests share
// the page and the table). Bodies carry the link scheme-stripped
// (stripSmsUrlScheme), so the match is host + path, scheme optional.
// Percent-escapes decode before detection: React Router decodes the
// pathname, so "/secur%65/<token>" still opens the page and must still be
// judged (GH Codex #3812 r5 P1). Malformed escapes are left as typed.
function decodeLinkText(body) {
  // WHATWG parsing treats a backslash as a path separator for special
  // schemes — "portal…\\secure\\<token>" still opens the page (r7 P1).
  return String(body || '').replace(/\\/g, '/').replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
    try { return decodeURIComponent(seq); } catch { return seq; }
  });
}

// Bearer tokens are randomBytes(16).toString('base64url') — 22 URL-safe
// characters — for both the standalone and the visit lane. A band rather
// than an exact width so a longer mint never slips past; a run that is no
// token simply finds no row.
const TOKEN_RUN_RE = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{20,64}(?![A-Za-z0-9_-])/g;
// Every whitespace-delimited run of the (decoded) body that carries a
// /secure/ path, with wrapping punctuation shed and a bare "Label:" prefix
// dropped ("Link:portal…" is how operators type it). Each run is PARSED as
// a URL (https:// assumed when schemeless — that is how the composer inserts
// owned-host links) and accepted only when its hostname is exactly the
// portal host and its pathname is exactly /secure/<token>. A substring
// match is never enough: "https://evil.example/?next=portal…/secure/<tok>"
// sends the bearer to evil.example (GH Codex #3812 r6 P1; earlier rounds
// covered path-nested, subdomain and suffix look-alikes the same way).
// Runs are split on the ORIGINAL text and decoded one by one: decoding
// first would let "%0A" inside a hostile URL manufacture a fresh,
// trusted-looking run ("https://evil.example/%0Aportal…/secure/<tok>" —
// the browser keeps the escape and follows evil.example; r8 P1). Decoded
// whitespace inside a run stays inside it, and the URL parser then judges
// the whole run against the real origin.
// (Runs are produced by splitOwnedRuns below and decoded one by one in
// expandedView.)
// Whitespace runs of a body, further split where an owned-host URL directly
// follows punctuation glued to an owned-host URL ("portal…/a,portal…/b",
// "(portal…/a);portal…/b", "portal…/a|portal…/b", ...): two links the customer's phone shows as two
// (GH Codex #5332 r4 P2). A boundary is accepted ONLY when the text before it
// is itself a link on an owned host, so a foreign URL that merely carries an
// owned URL in its query ("https://evil.example/?next=,portal…/secure/<tok>")
// stays one run, judged whole against the real host. Returns
// [{ raw, start, end }] into the ORIGINAL text.
function ownedHostStartRe(hosts) {
  const alt = hosts.map((h) => String(h).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  // Separator = any printable character that cannot continue a URL path or
  // query (",", ";", "!", "|", ")", "]", quotes, ...). Characters that DO
  // continue one ("/", "?", "=", "&", ":", "@", "+", "%", word chars) never
  // split, so "?next=portal…" stays inside its link (GH Codex #5332 r5 P2).
  return new RegExp(`(?<=[^\\sA-Za-z0-9\\-._~%/?#=&+:@][(\\[<]*)(?:https?:\\/\\/)?(?:${alt})\\.?(?=[/?#])`, 'gi');
}
function isOwnedLinkCore(core, hosts) {
  try {
    const url = new URL(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(core) ? core : `https://${core}`);
    return !url.username && !url.password && hosts.includes(ownedHostKey(url.host));
  } catch {
    return false;
  }
}
function splitOwnedRuns(body, hosts) {
  const text = String(body || '');
  const pieces = [];
  const runRe = /\S+/g;
  const startRe = hosts.length ? ownedHostStartRe(hosts) : null;
  let m;
  while ((m = runRe.exec(text))) {
    const raw = m[0];
    let from = 0;
    if (startRe) {
      startRe.lastIndex = 0;
      let s;
      while ((s = startRe.exec(raw))) {
        // Openers glued in front of the next link ("),(portal…") belong to it.
        let cut = s.index;
        while (cut > from && /[(\[<]/.test(raw[cut - 1])) cut -= 1;
        // The separator itself (raw[cut - 1]) belongs to neither link: the
        // first piece ends before it, so "…/a|…/b" never mints "…/a|".
        const sepEnd = cut - 1;
        if (sepEnd <= from) continue;
        const segment = raw.slice(from, sepEnd);
        if (!isOwnedLinkCore(shedLinkRun(decodeLinkText(segment)), hosts)) continue;
        pieces.push({ raw: segment, start: m.index + from, end: m.index + sepEnd });
        from = cut;
      }
    }
    pieces.push({ raw: raw.slice(from), start: m.index + from, end: m.index + raw.length });
  }
  return pieces;
}
// A URL fragment percent-decoded until stable (bounded) — a wrapper may
// encode the inner link more than once.
// Until stable, not a fixed depth (Codex #4709 r19 P1): every pass
// decodes each %XX escape byte-wise (never throws on a malformed sequence,
// so one bad escape cannot shield the rest), and each pass that changes
// the text shortens it, so the loop is bounded by the input length; the
// cap is a backstop. Callers treat escapes that SURVIVE as fail-closed
// (stillEncoded).
const DECODE_PASS_CAP = 64;
function fullyDecoded(text) {
  let out = String(text || '');
  for (let i = 0; i < DECODE_PASS_CAP; i += 1) {
    const next = out.replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    if (next === out) break;
    out = next;
  }
  return out;
}
function stillEncoded(text) {
  return /%[0-9a-f]{2}/i.test(text);
}
// A consultation credential ANYWHERE in the message other than a canonical
// owned consultation link (Codex #4709 r12–r17 P1 — widened after four
// rounds of URL-shape gaps: path, query, fragment, hostname, userinfo, no
// trailing slash, candidate cap). No URL parsing decides what is scanned:
// every whitespace run that is not itself a canonical owned /l/<code> or
// /inspection/<token> link is fully percent-decoded and split into
// token-shaped pieces (dots split too, so hostname labels are pieces), and
// EVERY piece is checked — signed tokens by signature, short codes in one
// batched short_codes lookup per 500 candidates, never truncated. A hit
// means the bearer rides somewhere other than a link the send check
// validates, so the send is refused.
// short-url.js generateCode's ambiguity-free alphabet; consultation codes
// are 10–11 chars of it with no prefix.
// A run on a host we own is scanned without that host (our own hostname
// cannot carry a bearer, and its labels are code-shaped); any other run is
// scanned whole.
function ownedHostStripped(run, hosts) {
  try {
    const url = new URL(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(run) ? run : `https://${run}`);
    if ([].concat(hosts).includes(ownedHostKey(url.host)) && !url.username && !url.password) {
      return `${url.pathname}${url.search}${url.hash}`;
    }
  } catch { /* not a URL — scanned whole */ }
  return run;
}
const CODE_ALPHABET_RUN_RE = /[a-hjkmnp-z2-9]{10,}/gi;
// A signed consultation token's shape: <leadId>.<exp>[.<channel>].<43-char
// base64url signature>; the lead id is tried whole and as its trailing
// uuid, so a prefix glued onto it cannot hide the token.
const SIGNED_TOKEN_RE = /([A-Za-z0-9-]+)(\.\d{9,11}(?:\.sms-[0-9a-f]{16})?\.[A-Za-z0-9_-]{43})/g;
// codex #5018 P2: `conn` defaults to the global `db` for every EXISTING
// caller (send-time checks, never inside a held transaction) — call-
// booking-link-text.js's linkSentRecently is the one caller that threads
// its OWN held connection through, because it can run this whole scan
// while neverSendRecheck's phone-locked handoff already occupies one of a
// constrained pool's connections; a second implicit pool checkout here
// (this function's own short_codes lookup) could starve under that
// constraint and time out instead of completing on the connection already
// held.
async function strayConsultationCredentialPresent(runs, hosts, conn = db) {
  const { verifyLeadConsultationToken } = require('../utils/lead-consultation-token');
  const codes = new Set();
  for (const raw of runs) {
    const run = raw.replace(/^[(\[<'"]+/, '').replace(/[.,;:!?)\]}>'"]+$/, '');
    const canonical = canonicalPortalToken(run, hosts, /^\/l\/([A-Za-z0-9_-]+)$/i, ANY_SCHEME)
      || canonicalPortalToken(run, hosts, /^\/inspection\/([A-Za-z0-9._-]+)$/i, ANY_SCHEME);
    if (canonical) continue;
    const decoded = fullyDecoded(ownedHostStripped(run, hosts));
    // Escapes that survive the cap could still hide a bearer — refuse.
    if (stillEncoded(decoded)) return true;
    // Signed tokens by their own fixed shape ANYWHERE in the text (Codex
    // #4709 r20 P1): uuid.exp[.channel].43-char signature, so affixes glued
    // on either side never hide one.
    for (const m of decoded.matchAll(SIGNED_TOKEN_RE)) {
      if (verifyLeadConsultationToken(m[0], 0) || verifyLeadConsultationToken(`${m[1].slice(-36)}${m[2]}`, 0)) return true;
    }
    // Short codes: every 10- and 11-char window of every run of the code
    // alphabet (r20 P1 — "<code>_go", "x<code>" and the like).
    for (const m of decoded.matchAll(CODE_ALPHABET_RUN_RE)) {
      const text = m[0].toLowerCase();
      for (const len of [10, 11]) {
        for (let i = 0; i + len <= text.length; i += 1) codes.add(text.slice(i, i + len));
      }
    }
  }
  const all = [...codes];
  for (let i = 0; i < all.length; i += 500) {
    const rows = await conn('short_codes').whereIn('code', all.slice(i, i + 500)).where({ kind: 'consultation' }).select('code', 'kind');
    if ((rows || []).some((r) => r.kind === 'consultation')) return true;
  }
  return false;
}

// One run's link core: wrapping punctuation and a glued "Label:" prefix shed.
function shedLinkRun(run) {
  const core = run.replace(/^[(\[<'"]+/, '').replace(/[.,;:!?)\]}>'"]+$/, '')
    // A bare label glued to the link ("Link:", "now,") is shed — but only a
    // slash-free prefix, so an outer URL's own path/query is never cut away.
    .replace(/^[^/]*?(?=https?:\/\/)/i, '');
  return /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(core) ? core : core.replace(/^[^/:,;]*[:,;]/, '');
}
function linkRuns(runs, fragmentRe) {
  return runs
    .filter((run) => fragmentRe.test(run))
    .map(shedLinkRun);
}
function secureLinkRuns(runs) {
  return linkRuns(runs, /\/secure\//i);
}
// `hosts`: one owned host or the whole owned set (ownedPortalHosts) — this
// Express app serves the SPA and every public bearer route on EVERY host it
// answers (server/index.js has no Host restriction), so a long-form
// /prep, /pay/statement, /appointment or /report URL on the branded short
// host is the same working page as on the portal origin and is judged the
// same (GH Codex #3844 r8 P1 — the long-form twin of the r6 short-link fix).
// `anyScheme`: the schedule/draft FENCE judges presence, not sendability —
// the public Express mounts are protocol-agnostic and a client or edge that
// upgrades HTTP opens the same bearer, so an explicit http:// owned link is
// a protected link that must park the message, not a link that is not there
// (GH Codex #3844 r11 P1). The immediate seams keep the https-only read and
// refuse the plaintext form outright.
function canonicalPortalToken(run, hosts, pathRe, { anyScheme = false } = {}) {
  let url;
  try {
    url = new URL(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(run) ? run : `https://${run}`);
  } catch {
    return null;
  }
  // HTTPS or the schemeless canonical form only — an explicit http:// would
  // expose the 30-day bearer before any redirect reaches HTTPS.
  if (url.protocol !== 'https:' && !(anyScheme && url.protocol === 'http:')) return null;
  // A DNS-equivalent FQDN form (`portal.wavespestcontrol.com.`) keeps its
  // terminal dot through WHATWG parsing and still resolves to us — the
  // same working page, judged the same (GH Codex #3844 r10 P1).
  if (![].concat(hosts).includes(ownedHostKey(url.host))) return null;
  // The public routes match with a trailing slash too (React Router and the
  // Express /l and /secure mounts alike), so /prep/<token>/ is the same
  // working page as /prep/<token> — judged the same, or it would slip the
  // schedule/draft fence and every send-time check (GH Codex #3844 r7 P1).
  const m = pathRe.exec(url.pathname.replace(/\/+$/, ''));
  return m ? m[1] : null;
}
const SECURE_PATH_RE = /^\/secure\/([A-Za-z0-9_-]{16,})$/i;
function canonicalSecureToken(run, hosts, opts) {
  return canonicalPortalToken(run, hosts, SECURE_PATH_RE, opts);
}

/**
 * Delivery-seam check for a composer body carrying Auto Pay setup links
 * (GH Codex #3812 r2 P1/P2). The composer posts every send as
 * original_message_type 'manual', so the canonical Auto Pay classifier in
 * send-customer-message never sees it and the insert-time checks go stale
 * while a draft sits open. EVERY /secure occurrence in the body is judged
 * (pre-push Codex P0 — a visit link first must not shadow an Auto Pay link
 * after it), each must sit on the canonical portal host (pre-push P1 — a
 * look-alike host carrying a real token is not a Waves link), and each
 * customer-kind row is re-run through the mint's own side-effect-free
 * eligibility (pre-push P1). Called by /sms (with the recipient's last-10
 * AND the customer id the route trusts — the link's owner must be that
 * customer, so the send rides the owner's own SMS preferences instead of
 * the lead policy that permits a missing preferences row; GH Codex #3812
 * r3 P1), by /schedule-sms and the draft approve/revise endpoints
 * (presence is enough — they refuse):
 *   { present: false }                       — no customer-kind Auto Pay link in the body
 *   { present: true, ok: true, tokens }      — every Auto Pay link is live, eligible and
 *                                              owned by the recipient; the caller reclassifies
 *   { present: true, ok: false, error }      — refuse the send with this message
 * Visit-lane card requests (kind 'visit') use the same page but their own
 * gates — they are neither judged nor reclassified here.
 */
async function autopayLinkSendCheck(body, toLast10, { trustedCustomerId } = {}) {
  const runs = await expandedRuns(body);
  const text = runs.join(' ');
  const refuse = (error) => ({ present: true, ok: false, error });
  const hosts = ownedPortalHosts();
  // 1. Every run carrying a /secure/ path must parse as a canonical link.
  const canonicalTokens = [];
  for (const run of secureLinkRuns(runs)) {
    const token = canonicalSecureToken(run, hosts);
    if (!token) return refuse('A /secure link in this message is not on the Waves portal — remove it before sending.');
    if (!canonicalTokens.includes(token)) canonicalTokens.push(token);
  }

  // 2. TOKEN-FIRST: the bearer is the token, and a working link must carry
  // it verbatim (decoded above) whatever the surrounding text looks like.
  // Every token-shaped run is looked up; a live standalone token that is
  // not inside a canonical link refuses — that closes the obfuscation
  // class (percent-encoding, backslashes, hostile outer URLs, look-alike
  // hosts) under one rule instead of one detector per trick.
  const candidates = [...new Set([...canonicalTokens, ...(text.match(TOKEN_RUN_RE) || [])])];
  if (!candidates.length) return { present: false };
  const { KIND, setupLinkIneligibility } = require('./autopay-setup-link');
  const rows = await db('appointment_card_requests')
    .whereIn('token', candidates)
    .select('id', 'kind', 'token', 'status', 'expires_at', 'customer_id');
  const byToken = new Map(rows.filter((r) => r.kind === KIND).map((r) => [r.token, r]));
  for (const [token] of byToken) {
    if (!canonicalTokens.includes(token)) {
      return refuse('An Auto Pay setup link in this message is not a plain Waves portal link — remove it and re-insert it from Insert Link.');
    }
  }
  const live = [];
  for (const token of canonicalTokens) {
    const row = byToken.get(token);
    if (!row) {
      // A canonical /secure link whose token is unknown or belongs to the
      // visit lane: the visit lane keeps its own gates; an unknown token is
      // a dead link.
      if (rows.some((r) => r.token === token)) continue;
      return refuse('This Auto Pay setup link is expired or no longer live — remove it and insert a fresh one.');
    }
    if (row.status !== 'pending' || (row.expires_at && new Date(row.expires_at).getTime() <= Date.now())) {
      return refuse('This Auto Pay setup link is expired or no longer live — remove it and insert a fresh one.');
    }
    live.push({ token, customerId: row.customer_id });
  }
  if (!live.length) return { present: false };

  // 3. Levers, eligibility, ownership, trust — per live link.
  const lever = await autopaySmsLever();
  if (lever) return refuse(`${AUTOPAY_SKIP_REASONS[lever]} — remove the Auto Pay link before sending.`);
  for (const { customerId } of live) {
    const eligibility = await setupLinkIneligibility(customerId);
    if (eligibility.reason) {
      return refuse(`${AUTOPAY_SKIP_REASONS[eligibility.reason] || `Auto Pay setup link no longer applies (${eligibility.reason})`} — remove the Auto Pay link before sending.`);
    }
    const ownerLast10 = String(eligibility.customer?.phone || '').replace(/\D/g, '').slice(-10);
    if (!ownerLast10 || ownerLast10 !== String(toLast10 || '')) {
      return refuse('This Auto Pay setup link belongs to a different customer — remove it before sending.');
    }
    if (trustedCustomerId !== undefined && String(trustedCustomerId || '') !== String(customerId)) {
      return refuse('Pick this customer from the search dropdown before sending an Auto Pay setup link — the text must ride their own SMS preferences.');
    }
  }
  return { present: true, ok: true, tokens: live.map((l) => l.token) };
}

// Immediate-send-only bearer links beyond Auto Pay (pre-push Codex P1 +
// GH Codex #3844 r1 P1): the composer's client-side refusal is transient
// state — a loaded draft or a scheduled body has none — and ONLY the
// immediate /sms path re-runs bearerLinkSendCheck at delivery (the
// scheduler and draft approve/revise dispatch straight into
// sendCustomerMessage). So every per-row bearer that seam judges is
// immediate-only: a contract signing link (time-boxed, rotates), a visit-
// lane card request, a payer statement pay link, and a prep page (bound to
// the recipient at /sms alone). Presence-only — the callers (/schedule-sms, draft
// approve/revise) refuse on any hit. Canonical portal host + path only,
// like the Auto Pay seam: a look-alike host is not a Waves bearer and is
// simply not this seam's business. Customer-kind /secure links are the
// Auto Pay seam's (its own presence check runs first at every caller).
// The fence reads presence under ANY_SCHEME — see canonicalPortalToken.
const ANY_SCHEME = { anyScheme: true };
const IMMEDIATE_ONLY_LINK_KINDS = [
  {
    // A project report page (WDO / specialty) shows the customer's name,
    // address and findings, and only /sms
    // binds it to the recipient's account — same class as a service report.
    label: 'Project report',
    fragment: /\/report\/project\//i,
    token: (run, host) => canonicalPortalToken(run, host, PROJECT_REPORT_PATH_RE, ANY_SCHEME),
    applies: async () => true,
  },
  {
    // A receipt page shows the payment, card brand / last four and billing
    // address; /sms binds it to the recipient's account and re-runs the
    // recipient's receipt-text consent — a queued message or a draft would
    // dispatch past a later email-only preference (pre-push Codex P1 on r9).
    label: 'Receipt',
    fragment: /\/receipt\//i,
    token: (run, host) => canonicalPortalToken(run, host, RECEIPT_TOKEN_PATH_RE, ANY_SCHEME),
    applies: async () => true,
  },
  {
    // The receipt SMS falls back to this URL if shortening fails. Invoice
    // links also become receipt links when the payment page redirects.
    label: 'Receipt',
    fragment: /\/pay\//i,
    token: (run, host) => canonicalPortalToken(run, host, RECEIPT_PAY_TARGET_RE, ANY_SCHEME),
    applies: payLinkOpensReceipt,
  },
  {
    label: 'Contract signing',
    fragment: /\/contract\//i,
    token: (run, host) => canonicalPortalToken(run, host, /^\/contract\/([A-Za-z0-9_-]{16,})$/i, ANY_SCHEME),
    applies: async () => true,
  },
  {
    // Every prep page — the page shows the customer's name and address and
    // only /sms binds it to the recipient (pre-push Codex P0), expiry or not.
    label: 'Prep guide',
    fragment: /\/prep\//i,
    token: (run, host) => canonicalPortalToken(run, host, /^\/prep\/([a-f0-9]{32})$/i, ANY_SCHEME),
    applies: async () => true,
  },
  {
    // A moving page shows the customer's first name, plan
    // services and move details, and its holder can change the move. Only /sms
    // binds it to the recipient (checkMovingLinks); a queued text keeps the old
    // phone and replays later, so it never carries one (GH Codex security
    // review on #7486). Short forms arrive expanded (expandedRuns).
    label: 'Moving',
    fragment: /\/moving\//i,
    token: (run, host) => canonicalPortalToken(run, host, MOVING_PATH_RE, ANY_SCHEME),
    applies: async () => true,
  },
  {
    label: 'Statement pay',
    fragment: /\/pay\/statement\//i,
    token: (run, host) => canonicalPortalToken(run, host, /^\/pay\/statement\/([0-9a-f]{64})$/i, ANY_SCHEME),
    applies: async () => true,
  },
  {
    label: 'Card request',
    fragment: /\/secure\//i,
    token: (run, host) => canonicalSecureToken(run, host, ANY_SCHEME),
    applies: async (token) => {
      const row = await db('appointment_card_requests').where({ token }).first('kind');
      return row?.kind === 'visit';
    },
  },
];

// {short}/l/<code> runs → their short_codes rows. The composer inserts the
// branded short form of appointment and service-report links; the long
// forms are judged alongside. Codes are stored and resolved lower-case
// (public-shortlinks lowercases before its lookup), so a pasted upper- or
// mixed-case code — still a working link — is looked up the same way, or
// it would slip every fence and send-time check (GH Codex #3844 r5 P1).
// /l/:code is served on EVERY owned origin — the branded short host and the
// portal origin alike (server/index.js mounts /l with no host restriction) —
// so a branded URL rewritten onto the portal host is the same working link
// and is judged the same (GH Codex #3844 r6 P1) — and the long-form bearer
// paths the same way in reverse (r8 P1). A host is ours when its links
// resolve against this process's rows. Outside the production deployment
// that is exactly the hosts the app builds links on: the short-link base and
// publicPortalUrl(). The production deployment (isDeployedProduction) also
// owns every port-less host its portal origin env values name (utils/portal-url.js
// reads only the first one set, and production's CLIENT_URL still holds the
// raw Railway service host; RAILWAY_PUBLIC_DOMAIN is a bare host) and the
// branded portal host, in every configuration (also when its env values
// name only aliases). A preview owns none of these: its tokens and short
// codes resolve only on its own hosts, and a value it copied may still name
// production, so a production link is never judged against a preview's
// rows. A value that does not parse adds nothing. Any other host is not
// ours. Owned and incoming hosts are compared in one spelling (ownedHostKey).
const BRANDED_PORTAL_HOST = 'portal.wavespestcontrol.com';
const PORTAL_HOST_ENV_NAMES = Object.freeze(['PUBLIC_PORTAL_URL', 'PORTAL_URL', 'CLIENT_URL', 'PORTAL_DOMAIN', 'RAILWAY_PUBLIC_DOMAIN']);
// Lower case with no trailing DNS dot: `portal.wavespestcontrol.com.` is the same host.
function ownedHostKey(host) {
  return String(host).toLowerCase().replace(/\.$/, '');
}
// The host an alias value names; null when it names none, so one bad alias drops only itself. A full value is
// http(s):// followed at once by a host; a bare value is a host name alone (labels, an optional terminal dot and
// port). Anything else names no host: a path ('/links.example/x' would parse as the host links.example), a scheme
// with no `//` ('https:', 'mailto:x'), another scheme, extra slashes, userinfo.
const FULL_URL_VALUE_RE = /^https?:\/\/[A-Za-z0-9]/i;
const BARE_HOST_VALUE_RE = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.?(?::\d+)?$/;
function portalHostOf(value) {
  const raw = String(value || '').trim();
  const full = FULL_URL_VALUE_RE.test(raw);
  if (!full && !BARE_HOST_VALUE_RE.test(raw)) return null;
  try {
    const url = new URL(full ? raw : `https://${raw}`);
    return url.username || url.password ? null : url.host;
  } catch {
    return null;
  }
}
// A host the production deployment owns besides its link bases: a dotted domain name with no port. Production serves
// its hosts on the default port, so a value with a port names a dev or test setup and adds nothing; so does a single
// label, which would read every same word in a message as a link.
const PRODUCTION_ALIAS_HOST_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+\.?$/i;
function productionAliasHostOf(value) {
  const host = portalHostOf(value);
  return host && PRODUCTION_ALIAS_HOST_RE.test(host) ? host : null;
}
function ownedPortalHosts() {
  // The link bases parse exactly as before: the app builds its links on them as typed (the SMS wrap mints its short
  // links on the short-link base), so a base that is not a full URL throws, and no check or wrap runs on it (the wrap
  // then keeps the body as typed). Only an alias drops itself.
  const hosts = [require('./short-url').shortLinkBaseUrl(), publicPortalUrl()].map((u) => new URL(u).host);
  if (isDeployedProduction()) hosts.push(BRANDED_PORTAL_HOST, ...PORTAL_HOST_ENV_NAMES.map((name) => productionAliasHostOf(process.env[name])));
  return [...new Set(hosts.filter(Boolean).map(ownedHostKey))];
}
// Every owned-portal-host link in an outbound body that is NOT already an
// /l/<code> short link — the recognition the SMS link-wrap seam
// (messaging/sms-link-wrap.js) rewrites. Same run judgement as the bearer
// fences above: each whitespace run is shed to its link core (shedLinkRun)
// and PARSED as a URL (https:// assumed when schemeless, how SMS links go
// out), and accepted only when its hostname is exactly an owned host — never
// a substring match, so "https://evil.example/?next=portal…/prep/<tok>" and
// userinfo/subdomain look-alikes are left alone. Returns positions into the
// ORIGINAL body so the caller replaces in place: [{ start, end, url, family }]
// where `url` is the parsed https:// target and `family` the first path
// segment ('prep', 'pay', 'estimate', ...). Bare-host links with no path,
// query or fragment (the portal home) carry nothing to track and are skipped,
// as are runs with a backslash (parsed differently by browsers) and any
// non-http(s) scheme.
function ownedPortalLinkSpans(body) {
  const hosts = ownedPortalHosts();
  const spans = [];
  for (const piece of splitOwnedRuns(body, hosts)) {
    const raw = piece.raw;
    if (raw.includes('\\')) continue;
    const core = shedLinkRun(raw);
    if (!core) continue;
    let url;
    try {
      url = new URL(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(core) ? core : `https://${core}`);
    } catch {
      continue;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') continue;
    if (url.username || url.password) continue;
    if (!hosts.includes(ownedHostKey(url.host))) continue;
    const path = url.pathname.replace(/\/+$/, '');
    if (/^\/l(\/|$)/i.test(path)) continue;
    if (!path && !url.search && !url.hash) continue;
    const offset = raw.indexOf(core);
    if (offset < 0) continue;
    url.protocol = 'https:';
    spans.push({
      start: piece.start + offset,
      end: piece.start + offset + core.length,
      url: url.href,
      family: (path.split('/')[1] || 'other').toLowerCase(),
    });
  }
  return spans;
}
// Owned-host links NESTED inside another URL — the portal bearer sitting in a
// foreign URL's path, query or fragment ("https://evil.example/?next=https://
// portal…/receipt/<tok>", raw or percent-encoded, even twice): every run
// reader above parses that as ONE evil.example link, so the bearer inside is
// invisible to it. This reads the FULL text, raw and then percent-decoded
// until it stops changing (a malformed escape is left as typed), scanning every
// pass including the last, and returns each owned-host occurrence — host plus
// whatever follows it — as its own run, for a caller (the email-reply guard)
// to judge like any top-level owned link. A text still changing after the
// NESTED_DECODE_CAP loop guard is reported `unstable`: no scan can vouch for
// it, so callers refuse it (linkTextUnstable).
// Hosts come from ownedPortalHosts (never a second list); the host must not
// be the tail of a longer name ("evilportal…", "x.portal…") nor the head of a
// look-alike ("portal….evil.example"). Over-reports on purpose (fail closed).
const NESTED_DECODE_CAP = 12;
// A browser's URL parser (IDNA) reads full-width letters as ASCII and the
// ideographic / full-width / half-width full stops as a dot, so
// "portal。wavespestcontrol。com" opens the portal. The scan reads the text
// the same way (in every decode pass: the stop can arrive percent-encoded).
const IDNA_DOTS_RE = /[\u3002\uFF0E\uFF61]/g;
// IDNA also DROPS the default-ignorable code points (soft hyphen, zero-width
// space / joiners, word joiner, variation selectors, BOM): "port\u00ADal.…"
// opens the portal too. The whole Unicode class goes, not a list of them.
const IDNA_IGNORED_RE = /\p{Default_Ignorable_Code_Point}/gu;
// The WHATWG URL parser also drops TAB, CR and LF anywhere in its input, so
// "port%09al.…" (and a raw tab or newline left in a host) opens the portal too;
// removed in every decode pass, the percent-encoded forms arriving as late as
// the last one. (Bodies are split on whitespace BEFORE the SMS checks scan a
// token, so a RAW tab there ends the token — no client links across it; only
// the encoded forms reach this scan inside one token.)
const URL_DROPPED_RE = /[\t\r\n]/g;
const asciiHostText = (text) => text.normalize('NFKC').replace(IDNA_IGNORED_RE, '').replace(URL_DROPPED_RE, '').replace(IDNA_DOTS_RE, '.');
function scanNestedOwnedLinks(text) {
  const hostAlt = ownedPortalHosts().map((h) => h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const hostRe = new RegExp(`(?<![A-Za-z0-9.-])(?:${hostAlt})(?![A-Za-z0-9-]|\\.[A-Za-z0-9-])\\.?(?::\\d+)?(?:[/?#][^\\s"'<>]*)?`, 'gi');
  const found = new Set();
  let view = asciiHostText(String(text || ''));
  let unstable = false;
  for (let pass = 0; ; pass += 1) {
    for (const match of view.matchAll(hostRe)) found.add(match[0]);
    const next = asciiHostText(decodeLinkText(view));
    if (next === view) break;
    if (pass >= NESTED_DECODE_CAP) {
      unstable = true;
      break;
    }
    view = next;
  }
  return { runs: [...found], unstable };
}
const nestedOwnedLinkRuns = (text) => scanNestedOwnedLinks(text).runs;
// True when some whitespace token of a body is still percent-decoding past the
// cap: nothing can be said about what it opens, so the senders refuse it.
function linkTextUnstable(body) {
  return String(body || '').split(/\s+/).some((token) => scanNestedOwnedLinks(token).unstable);
}
// True when a body carries an owned-host link that is NOT a plain owned link:
// any whitespace token holding an owned-host run (nestedOwnedLinkRuns) must
// itself PARSE, as a browser would, to an http(s) URL whose real host is an
// owned host, with no userinfo, and with no owned-host run left in its path,
// query or fragment. So "https://evil.example/?next=<portal link>", a portal
// link in the userinfo ("https://portal…%2Fpay%2F<tok>@evil.example/"), a
// portal link inside another portal URL's query, or a token that does not
// parse at all are all "wrapped" (fail closed); a bare, schemed, bracketed or
// period-ended owned link, and the branded short host, are not.
function wrappedOwnedLinkIn(body) {
  const hosts = ownedPortalHosts();
  return String(body || '').split(/\s+/).some((token) => {
    const scan = scanNestedOwnedLinks(token);
    if (scan.unstable) return true;
    if (!scan.runs.length) return false;
    const core = shedLinkRun(token);
    let url;
    try {
      url = new URL(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(core) ? core : `https://${core}`);
    } catch {
      return true;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return true;
    if (!hosts.includes(ownedHostKey(url.hostname))) return true;
    if (url.username || url.password) return true;
    return nestedOwnedLinkRuns(`${url.pathname}${url.search}${url.hash}`).length > 0;
  });
}
// ONE resolver for every owned /l/<code> in a body (the SMS link wrap's
// wrapper codes — messaging/sms-link-wrap.js — are kind 'other' and carry a
// bearer page as their target, e.g. /prep/, /secure/, /contract/,
// /report/project/, /pay/statement/). What /l/:code opens is its target_url,
// so each code's target is judged as if that long link had been pasted: the
// target REPLACES the wrapper in the body and its runs (expandedView, in the
// wrapper's own scheme form) and every long-form check below
// (ownership / recipient binding, expiry, immediate-only, eligibility) runs
// on it unchanged. Called by every seam that derives its runs from a body
// (Auto Pay, immediate-only, bearer, prep re-check, consultation rows).
// Not expanded: a code whose target the short-row logic already judges by
// target (appointment / service report / receipt / pay page —
// shortRowDestination) or a consultation code (judged by its own row), so
// those never get double-judged. An unknown code (no row) adds nothing —
// exactly what shortCodeRows does with it; a lookup error propagates the
// same way. Codes are looked up lower-case, like the public resolver.
const SHORT_CODE_PATH_RE = /^\/l\/([A-Za-z0-9_-]+)$/i;
function targetOnOwnedHost(target, hosts) {
  try {
    const url = new URL(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(target) ? target : `https://${target}`);
    return hosts.includes(ownedHostKey(url.host));
  } catch {
    return false;
  }
}
function targetJudgedAsShortRow(target, hosts) {
  return [APPOINTMENT_TOKEN_RE, REPORT_TOKEN_RE, RECEIPT_TOKEN_PATH_RE, RECEIPT_PAY_TARGET_RE]
    .some((re) => canonicalPortalToken(target, hosts, re, ANY_SCHEME));
}
// The wrapper's own form, kept: its scheme (or none) prefixes the target's
// host + path, so an http:// wrapper judges as the http:// long link and a
// scheme-less one as the scheme-less long link (GH Codex #5332 r4 P1).
function targetInWrapperForm(core, target) {
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(core);
  return `${scheme ? `${scheme[0]}` : ''}${String(target).replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, '')}`;
}
// The body EXPANDED IN PLACE: every owned /l/<code> whose target is a
// protected page is replaced by that target, in the wrapper's scheme form,
// exactly where the wrapper stood — so the body and its runs read as if the
// long link had been pasted, and every check on either (link recognition,
// label wording such as the prep line's guide name, the plaintext-scheme
// refusal) sees the same thing. { body, runs }; both are the input's own
// when nothing expands. Each run is decoded once, the
// target once.
async function expandedView(body, conn = db) {
  const text = String(body || '');
  const hosts = ownedPortalHosts();
  const pieces = splitOwnedRuns(text, hosts);
  const decoded = pieces.map((piece) => decodeLinkText(piece.raw));
  const wrappers = new Map(); // piece index -> { core, code }
  decoded.forEach((run, i) => {
    if (!/\/l\//i.test(run)) return;
    const core = shedLinkRun(run);
    const code = core && canonicalPortalToken(core, hosts, SHORT_CODE_PATH_RE, ANY_SCHEME);
    if (code) wrappers.set(i, { core, code: code.toLowerCase() });
  });
  if (!wrappers.size) return { body: text, runs: decoded };
  const targets = new Map(); // code -> { rawTarget, keepWrapper } | null
  for (const code of new Set([...wrappers.values()].map((w) => w.code))) {
    const row = await conn('short_codes').where({ code }).first('code', 'kind', 'target_url');
    const rawTarget = String(row?.target_url || '').trim();
    const target = decodeLinkText(rawTarget);
    // A target on a host we do not own is no portal bearer (and never one of
    // our redirects): left to shortRowDestination's kind-based judgement.
    const expand = target && row.kind !== 'consultation' && targetOnOwnedHost(target, hosts) && !targetJudgedAsShortRow(target, hosts);
    // A code whose kind CLAIMS a protected page keeps its own /l/ run as well:
    // shortRowDestination fails a claim its target does not confirm closed.
    targets.set(code, expand ? { rawTarget, keepWrapper: ['appointment', 'service_report', 'receipt'].includes(row.kind) } : null);
  }
  const perPiece = decoded.map((run) => [run]);
  let out = '';
  let cursor = 0;
  let changed = false;
  pieces.forEach((piece, i) => {
    const wrapper = wrappers.get(i);
    const resolved = wrapper && targets.get(wrapper.code);
    if (!resolved) return;
    const { rawTarget, keepWrapper } = resolved;
    const offset = decoded[i].indexOf(wrapper.core);
    if (offset < 0) return;
    const head = decoded[i].slice(0, offset);
    const tail = decoded[i].slice(offset + wrapper.core.length);
    const expandedCore = targetInWrapperForm(wrapper.core, rawTarget);
    out += text.slice(cursor, piece.start) + head + expandedCore + tail;
    cursor = piece.end;
    // The runs: the decoded head/tail around the target decoded once (a
    // target with whitespace in it is several runs, as when pasted).
    perPiece[i] = (head + decodeLinkText(expandedCore) + tail).split(/\s+/).filter(Boolean);
    if (keepWrapper) perPiece[i].unshift(decoded[i]);
    changed = true;
  });
  if (!changed) return { body: text, runs: decoded };
  return { body: out + text.slice(cursor), runs: perPiece.flat() };
}
async function expandedRuns(body, conn = db) {
  return (await expandedView(body, conn)).runs;
}
async function shortCodeRows(runs, scheme = {}) {
  const shortRuns = linkRuns(runs, /\/l\//i);
  if (!shortRuns.length) return [];
  const hosts = ownedPortalHosts();
  const rows = [];
  for (const run of shortRuns) {
    const code = canonicalPortalToken(run, hosts, /^\/l\/([A-Za-z0-9_-]+)$/i, scheme);
    if (!code) continue;
    const row = await db('short_codes').where({ code: code.toLowerCase() }).first('code', 'kind', 'target_url', 'expires_at');
    const dest = row && await shortRowDestination(row, hosts);
    // The seam refuses a plaintext run outright; the fence only needs presence.
    if (dest) rows.push({ code: row.code, expires_at: row.expires_at, plaintext: /^http:\/\//i.test(run), ...dest });
  }
  return rows;
}
// What /l/:code actually opens is its target_url (public-shortlinks 302s
// there); `kind` is an analytics classifier, so a legacy or misclassified
// code whose target is a protected page is judged by the target — the same
// token path as the long form (pre-push Codex P0). Metadata that claims a
// protected kind the target does not confirm fails closed: present to the
// fence, unverifiable (refused) at the send. The stored target is our own
// redirect, judged under ANY_SCHEME like the fence.
async function shortRowDestination(row, hosts) {
  const target = String(row.target_url || '');
  const appointment = canonicalPortalToken(target, hosts, APPOINTMENT_TOKEN_RE, ANY_SCHEME);
  if (appointment) return { kind: 'appointment', token: appointment };
  const report = canonicalPortalToken(target, hosts, REPORT_TOKEN_RE, ANY_SCHEME);
  if (report) return { kind: 'service_report', token: report };
  // A receipt short code pasted from message history is judged by its
  // target like the long form (pre-push Codex P1 on r9). The receipt SMS
  // itself shortens /pay/<invoice token> (InvoiceService.receiptSmsFacts).
  // Any code targeting a payment page that now redirects to a receipt
  // needs the same checks, regardless of its original analytics kind.
  const receipt = canonicalPortalToken(target, hosts, RECEIPT_TOKEN_PATH_RE, ANY_SCHEME);
  if (receipt) return { kind: 'receipt', token: receipt };
  // payTarget: the pay page only redirects a paid / processing invoice to
  // its receipt — a refunded one stays on the payment page (PayPageV2), so
  // the seam refuses that form for a refunded row (r11 P2).
  const payTarget = canonicalPortalToken(target, hosts, RECEIPT_PAY_TARGET_RE, ANY_SCHEME);
  if (payTarget && (row.kind === 'receipt' || await payLinkOpensReceipt(payTarget))) {
    return { kind: 'receipt', token: payTarget, payTarget: true };
  }
  // Consultation is always short-wrapped (buildLeadConsultationLink never
  // hands out the long /inspection/:token form), so its own target never
  // matches a regex above — trusted by row.kind like the other three,
  // token: null since there is nothing further to re-verify here (this
  // fence only needs presence; consultation carries no account-bound
  // send-time re-check the way appointment/service_report/receipt do).
  if (['appointment', 'service_report', 'receipt', 'consultation'].includes(row.kind)) return { kind: row.kind, token: null };
  return null;
}
// /l/:code answers 410 past expires_at (public-shortlinks) — the same
// predicate, so an expired short bearer never rides an immediate send on
// the strength of an entity that still exists (pre-push Codex P1).
function expiredShortRow(row) {
  return Boolean(row.expires_at) && new Date(row.expires_at).getTime() < Date.now();
}

const APPOINTMENT_TOKEN_RE = /^\/appointment\/([A-Za-z0-9_-]{16,})$/i;
const REPORT_TOKEN_RE = /^\/report\/([A-Za-z0-9_-]{16,})$/i;
// /report/project/<vanity-slug>-<12-hex prefix> or /report/project/<32 hex>.
// The whole segment is taken and project-report-links.js
// extractProjectReportTokenLookup judges it — the viewer ignores the slug
// and accepts any characters ahead of the -<12 hex> suffix, so a narrower
// character class here would let a working vanity URL (`_` / `.` in the
// slug) slip the immediate-only fence and the account binding (GH Codex
// #3893 r5 P1). Judged before the service-report seam, which skips these runs.
const PROJECT_REPORT_PATH_RE = /^\/report\/project\/([^/]+)$/i;
const PROJECT_REPORT_RUN_RE = /\/report\/project\//i;
// /receipt/<invoices.token> — the permanent receipt URL; receipt delivery
// (invoice-email.js) also shortens it to /l/<code> of kind 'receipt'.
const RECEIPT_TOKEN_PATH_RE = /^\/receipt\/([A-Za-z0-9_-]{16,})$/i;
// /pay/<invoices.token> — receipt delivery's short-link target and raw fallback.
const RECEIPT_PAY_TARGET_RE = /^\/pay\/([A-Za-z0-9_-]{16,})$/i;

async function payLinkOpensReceipt(token) {
  const invoice = await db('invoices').where({ token }).first('status');
  // Mirrors PayPageV2's automatic receipt redirect, including pending ACH.
  return ['paid', 'processing'].includes(invoice?.status);
}

// Appointment page links (GH Codex #3844 r2 P1): every /appointment route
// 404s the moment GATE_APPOINTMENT_PAGE is off, and a queued message has no
// delivery-time re-check — so they are immediate-only, and /sms re-reads the
// gate. Service report links the same (pre-push Codex P0): only /sms binds
// the page to the recipient. Long form or the branded short form.
function appointmentLinkPresent(runs, hosts, shortRows, scheme = {}) {
  return linkRuns(runs, /\/appointment\//i).some((run) => canonicalPortalToken(run, hosts, APPOINTMENT_TOKEN_RE, scheme))
    || shortRows.some((row) => row.kind === 'appointment');
}
function reportLinkPresent(runs, hosts, shortRows, scheme = {}) {
  return linkRuns(runs, /\/report\//i).some((run) => canonicalPortalToken(run, hosts, REPORT_TOKEN_RE, scheme))
    || shortRows.some((row) => row.kind === 'service_report');
}

async function immediateOnlyLinkSendCheck(body) {
  const runs = await expandedRuns(body);
  const hosts = ownedPortalHosts();
  for (const kind of IMMEDIATE_ONLY_LINK_KINDS) {
    for (const run of linkRuns(runs, kind.fragment)) {
      const token = kind.token(run, hosts);
      if (token && await kind.applies(token)) return { present: true, label: kind.label };
    }
  }
  const shortRows = await shortCodeRows(runs, ANY_SCHEME);
  if (appointmentLinkPresent(runs, hosts, shortRows, ANY_SCHEME)) return { present: true, label: 'Appointment page' };
  if (reportLinkPresent(runs, hosts, shortRows, ANY_SCHEME)) return { present: true, label: 'Service report' };
  if (shortRows.some((row) => row.kind === 'receipt')) return { present: true, label: 'Receipt' };
  // Consultation's 14-day token TTL (pre-push Codex P1): the short form by
  // short_codes.kind like appointment/service_report/receipt above, AND a
  // pasted long /inspection/<token> URL (local audit P1 on #4709 r5 — the
  // send-time check reads both, so the fence must too). Presence only: any
  // owned-host /inspection/ path parks the message, valid token or not.
  if (shortRows.some((row) => row.kind === 'consultation')) return { present: true, label: 'Consultation link' };
  if (linkRuns(runs, /\/inspection\//i).some((run) => canonicalPortalToken(run, hosts, /^\/inspection\/([A-Za-z0-9._-]+)$/i, ANY_SCHEME))) {
    return { present: true, label: 'Consultation link' };
  }
  // ...and a consultation credential anywhere in a FOREIGN URL (Codex #4709
  // r12–r15 P1): parked here so the send-time check refuses it.
  if (await strayConsultationCredentialPresent(runs, hosts)) return { present: true, label: 'Consultation link' };
  // ...and a live moving token outside a canonical moving link (#7486). A
  // body too long to scan cannot be sent as an SMS (1,600 characters), and
  // the send-time seam refuses it with its own words.
  if ((await strayMovingTokenScan(runs, hosts)) === 'stray') return { present: true, label: 'Moving' };
  return { present: false };
}

/**
 * Immediate-send seam for the other per-row bearers the composer inserts
 * (pre-push Codex P0 on the step-2 rows — the same protection the Auto Pay
 * seam gives /secure customer-kind links): a stale tab or a direct API
 * call must not deliver a signable contract or a payment-adjacent visit
 * card link to another phone, after rotation, or after expiry.
 *   contract  — /contract/<token>: the token's hash must match a live,
 *               unexpired, non-terminal customer_contracts row (a rotated
 *               or expired link matches nothing → refuse) — OR be the
 *               composer's own unwritten insert: the caller names the
 *               contract (`contractId`), the token VERIFIES as the
 *               server's mint for that contract, unexpired (HMAC over the
 *               id, a per-insert nonce and the expiry —
 *               composer-contract-token.js; a caller can never choose the
 *               bearer) and the contract's customer owns the recipient; the
 *               send then activates it under the row lock
 *               (activatePreparedShareLinks). Either way a marketing
 *               customer guide refuses — that document rides the Document
 *               Templates delivery's consent + opt-out footer, never a
 *               conversational text (GH Codex #3844 r4 P1).
 *   prep      — /prep/<token>: the public page's own predicates at the send
 *               (GH Codex #3844 r3 P2) — the token still resolves
 *               (unexpired) and its guide still has an active version.
 *   card      — /secure/<token> visit-lane rows (kind 'visit'; the Auto Pay
 *               seam judges kind 'customer'): status must still be pending,
 *               never texted, AND the canonical funnel
 *               (requestCardForAppointment, inline) must still answer this
 *               very token — gate, template, price, payer, hold lane,
 *               first-time customer, saved-card auto-secure all re-run at
 *               the send (GH Codex #3844 r2 P1).
 *   appointment — {short}/l/<code> (kind 'appointment') or /appointment/<token>:
 *               GATE_APPOINTMENT_PAGE must still be on (r2 P1), the visit
 *               must still resolve, and its customer must be on an account
 *               the recipient number is on file for (pre-push Codex P0).
 *   report    — {short}/l/<code> (kind 'service_report') or /report/<token>:
 *               the builder's own public predicate (completed v1 record
 *               with a token, typed delivery not suppressed) and the same
 *               account binding (pre-push Codex P0).
 *   statement — /pay/statement/<token>: GATE_PAYER_STATEMENTS still on (the
 *               pay page 404s the moment it is off — GH Codex #3844 r1 P1),
 *               a payable payer_statements row whose ACTIVE payer's AP phone
 *               is the recipient number (a statement is the payer's, never
 *               a customer's — no customer-id trust).
 * For prep, the row's customer must own the recipient number, and — when
 * the route trusts a customer id — be that customer. FAIL CLOSED on any
 * miss. { ok: true } when nothing applies or all checks out; `statements`
 * rides back with every verified statement id so a real send can stamp
 * finalized → sent (markStatementsSent); `cards` with every live visit-lane
 * link so the caller can CLAIM the card request's one-text-ever send before
 * dispatch (claimCardRequestSends) — a row already texted (sent_at) refuses
 * here; `contracts` with every verified signing link ({ id, tokenHash,
 * delivered }) so the caller can ACTIVATE an unwritten one before dispatch
 * (activatePreparedShareLinks). One function per link kind below (GH Codex
 * #3844 r5 P2); bearerLinkSendCheck is the composition.
 */
// One check per link kind (GH Codex #3844 r5 P2 — the seam was one
// 40-branch function); the shared parts are the parsed runs, the canonical
// host and the two binding rules below.
const refuseSend = (error) => ({ ok: false, error });
const NON_US_REFUSAL = 'Customer links only go to a US number — check the recipient before sending.';
const digitsLast10 = (v) => String(v || '').replace(/\D/g, '').slice(-10);

// Per-ROW binding: the row's customer must own the recipient number and —
// when the route trusts a customer id — be that customer.
async function ownedByRecipient({ toLast10, trustedCustomerId }, customerId, label) {
  // A LIVE owner only (pre-push Codex P0): a deleted row's stale phone must
  // not authorize its page to whoever holds the number now.
  const owner = await db('customers').where({ id: customerId }).whereNull('deleted_at').first('id', 'phone');
  const ownerLast10 = digitsLast10(owner?.phone);
  if (!ownerLast10 || ownerLast10 !== toLast10) {
    return refuseSend(`This ${label} belongs to a different customer — remove it before sending.`);
  }
  // /sms passes null for "no customer selected" — that is no trusted id
  // (pre-push Codex P1 on r9): the row's owner rides on to the seam-wide
  // owner rule, which adopts a unique live owner and refuses an ambiguous one.
  if (trustedCustomerId != null && String(trustedCustomerId) !== String(customerId)) {
    return refuseSend(`Pick this customer from the search dropdown before sending a ${label}.`);
  }
  return null;
}

// Per-ACCOUNT binding for the account-scoped kinds (appointment page,
// service report — a household shares its visits and reports): the target's
// customer must be on an account the recipient number is on file for, and
// the trusted customer (when the route has one) on that account too. The
// client-side recipient-change strip is not authoritative (pre-push Codex
// P0). Returns the binder; the recipient's accounts are read once per send.
function recipientAccountBinder({ toLast10, trustedCustomerId }) {
  const accountKey = (c) => String(c.account_id || c.id);
  let recipientAccounts = null;
  return async (customerId, label) => {
    if (!recipientAccounts) {
      const rows = await db('customers')
        .whereNull('deleted_at')
        .whereRaw("right(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = ?", [toLast10])
        .select('id', 'account_id');
      recipientAccounts = new Set(rows.map(accountKey));
    }
    // A number on file for more than one ACCOUNT is ambiguous: with no
    // trusted customer naming the account, any of them would authorize a
    // bearer that belongs to the others (a stale or reassigned number). The
    // insert route 409s this same ambiguity; the send does too (GH Codex
    // #3844 r6 P1).
    if (!trustedCustomerId && recipientAccounts.size > 1) {
      return refuseSend(`That number is on file for more than one customer account — pick the customer from the search dropdown before sending a ${label}.`);
    }
    // The public appointment and report routes 404 once the owning customer
    // is deleted — a live sibling on the same account must not be texted a
    // dead bearer (pre-push Codex P1): the owner must be a LIVE row.
    const row = customerId ? await db('customers').where({ id: customerId }).whereNull('deleted_at').first('id', 'account_id') : null;
    if (!row) return refuseSend(`This ${label} no longer resolves — remove it and insert a fresh one.`);
    if (!recipientAccounts.has(accountKey(row))) {
      return refuseSend(`This ${label} belongs to a different customer — remove it before sending.`);
    }
    if (trustedCustomerId) {
      const trusted = await db('customers').where({ id: trustedCustomerId }).first('id', 'account_id');
      if (!trusted || accountKey(trusted) !== accountKey(row)) {
        return refuseSend(`This ${label} is not the selected customer's — remove it before sending.`);
      }
    }
    return null;
  };
}

// Prep guide pages: the page shows the customer's name and address and 404s
// once the token expires or its guide loses its active version — the public
// route's own predicates (resolvePrepSource, loadTemplateByKey), re-run at
// the send (GH Codex #3844 r3 P2).
// Every verified prep page's customer + pest identity lands in `preps` so a
// real send can write the tagger's dedupe marker (markPrepGuidesSent).
function guideLabelForTemplateKey(templateKey) {
  const { PREP_CONFIG } = require('./prep-guide-sender');
  return Object.values(PREP_CONFIG).find((c) => c.emailTemplateKey === templateKey)?.label || null;
}
// The guide the composer's prep line names for this page token, or null
// when the body carries no such line for it.
function namedGuideForToken(body, token) {
  const needle = `/prep/${String(token).toLowerCase()}`;
  for (const m of String(body || '').matchAll(PREP_LINE_RE)) {
    if (String(m[2]).toLowerCase().includes(needle)) return m[1].trim();
  }
  return null;
}

async function checkPrepLinks(ctx, preps) {
  const { PREP_CONFIG } = require('./prep-guide-sender');
  for (const run of linkRuns(ctx.runs, /\/prep\//i)) {
    const token = canonicalPortalToken(run, ctx.hosts, /^\/prep\/([a-f0-9]{32})$/i);
    if (!token) return refuseSend('A prep guide link in this message is not on the Waves portal — remove it before sending.');
    const source = await require('../routes/prep-public').resolvePrepSource(token);
    if (!source) return refuseSend('This prep guide link has expired — remove it and insert a fresh one.');
    const loaded = await require('./email-template-library').loadTemplateByKey(source.templateKey);
    if (!loaded?.activeVersion) return refuseSend('This prep guide has no active version in Email Templates — remove the prep link before sending.');
    // A page with no customer owner still shows a service address — nothing
    // can bind it to a recipient, so it never rides an SMS (pre-push Codex P0).
    if (!source.customerId) return refuseSend('This prep guide page has no customer on file — remove the prep link before sending.');
    // A scheduled-service prep page stays resolvable until its token
    // expires, so the visit's state is re-read NOW like the appointment
    // seam's: a visit underway, completed, cancelled or moved to a pending
    // rebook since the insert is not the "upcoming" treatment the text
    // names (GH Codex #3844 r14 P2). Project preps carry no visit.
    const serviceId = source.viewRow?.scheduled_service_id;
    if (serviceId) {
      const appointmentPublic = require('../routes/appointment-public');
      const visit = await db('scheduled_services').where({ id: serviceId })
        .first('id', 'customer_id', 'status', 'scheduled_date', 'window_start', 'window_end', 'source_action', 'customer_confirmed', 'visit_id');
      if (!visit || appointmentPublic.dispatchOwnedUnreviewed(visit) || (await appointmentPublic.pageStateForVisit(visit)).state !== 'upcoming') {
        return refuseSend('This prep guide\'s visit is no longer upcoming — remove the prep link and insert a fresh one.');
      }
    }
    const bad = await ownedByRecipient(ctx, source.customerId, 'prep guide link');
    if (bad) return bad;
    // The text must name the guide the page renders: the composer's line
    // carries the label the insert saw, and the page's key can differ
    // (a concurrent mint for another guide won the unkeyed visit; a fresh
    // claim released and re-claimed by another guide keeps the same token).
    // An operator-edited line that no longer matches the shape is not
    // checked — nothing to compare (GH Codex #3856 r27 P0).
    const named = namedGuideForToken(ctx.body, token);
    const rendersLabel = guideLabelForTemplateKey(source.templateKey);
    if (named && rendersLabel && named.toLowerCase() !== rendersLabel.toLowerCase()) {
      return refuseSend(`This prep guide link names ${named} but the page now shows the ${rendersLabel} guide — remove the link and insert a fresh one.`);
    }
    ctx.bearers += 1;
    // The marker is keyed by the tagger's pest type; a guide outside
    // PREP_CONFIG (a project prep page) has no replay guard to satisfy.
    const pestType = Object.keys(PREP_CONFIG).find((k) => PREP_CONFIG[k].emailTemplateKey === source.templateKey);
    // One entry per texted PAGE (visit): two links for different visits of
    // the same customer + pest each need their delivery stamp, or the
    // second visit's queued automation sends the guide again (pre-push
    // Codex P1 on 899bacd69). The interaction marker dedupes per customer +
    // pest in markPrepGuidesSent.
    const target = { customerId: source.customerId, pestType, serviceId: serviceId || null, templateKey: source.templateKey };
    if (pestType && !preps.some((p) => p.customerId === target.customerId && p.pestType === pestType && p.serviceId === target.serviceId)) {
      preps.push(target);
    }
  }
  return null;
}

// Statement pay links: the gate, a payable row, and the ACTIVE payer's AP
// phone as the recipient (a statement is the payer's, never a customer's).
// Every verified statement id lands in `statements`.
// Every live customer row whose phone is the recipient number (the seam-
// wide owner rule in bearerLinkSendCheck).
async function liveCustomersOnNumber(toLast10) {
  return db('customers')
    .whereNull('deleted_at')
    .whereRaw("right(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = ?", [toLast10])
    .select('id');
}

async function checkStatementLinks(ctx, statements) {
  for (const run of linkRuns(ctx.runs, /\/pay\/statement\//i)) {
    const token = canonicalPortalToken(run, ctx.hosts, /^\/pay\/statement\/([0-9a-f]{64})$/i);
    if (!token) return refuseSend('A statement link in this message is not on the Waves portal — remove it before sending.');
    if (!require('../config/feature-gates').isEnabled('payerStatements')) {
      return refuseSend('Payer statements are switched off (GATE_PAYER_STATEMENTS) — remove the statement link before sending.');
    }
    const { isPayableStatementStatus } = require('./payer-statement-settle');
    const stmt = await db('payer_statements').where({ token }).first('id', 'payer_id', 'status');
    if (!stmt || !isPayableStatementStatus(stmt.status)) {
      return refuseSend('This statement link is no longer payable — remove it and insert a fresh one.');
    }
    const payer = await db('payers').where({ id: stmt.payer_id, active: true }).first('id', 'ap_phone');
    if (!payer || !digitsLast10(payer.ap_phone) || digitsLast10(payer.ap_phone) !== ctx.toLast10) {
      return refuseSend("This statement link only goes to the payer's AP phone on file — remove it before sending.");
    }
    ctx.bearers += 1;
    if (!statements.includes(stmt.id)) statements.push(stmt.id);
  }
  return null;
}

// Appointment pages (long form by reschedule_token, or the branded short
// form): the visit must still resolve and bind to the recipient's account.
async function checkAppointmentLinks(ctx, shortRows, onRecipientAccount) {
  // Liveness NOW, not at the insert: the state the page would render —
  // grouped (a sibling in pending rebook / underway, or a membership that
  // no longer forms one stop, fails closed — GH Codex #3844 r13 P1) or the
  // row's own — plus the dispatch-owned-pending hide every visit-backed
  // link shares (r5 P1). A visit cancelled, completed, moved to a pending
  // rebook, elapsed, underway, or still unreviewed since the link was
  // inserted is not the upcoming appointment the text promises.
  const appointmentPublic = require('../routes/appointment-public');
  const visitById = async (where) => db('scheduled_services').where(where)
    .first('id', 'customer_id', 'status', 'scheduled_date', 'window_start', 'window_end', 'source_action', 'customer_confirmed', 'visit_id');
  const bind = async (visit) => {
    if (!visit) return refuseSend('This appointment link no longer resolves — remove it and insert a fresh one.');
    if (appointmentPublic.dispatchOwnedUnreviewed(visit) || (await appointmentPublic.pageStateForVisit(visit)).state !== 'upcoming') {
      return refuseSend('This appointment is no longer upcoming — remove the appointment link and insert a fresh one.');
    }
    const bad = await onRecipientAccount(visit.customer_id, 'appointment link');
    if (!bad) ctx.bearers += 1;
    return bad;
  };
  for (const run of linkRuns(ctx.runs, /\/appointment\//i)) {
    const token = canonicalPortalToken(run, ctx.hosts, APPOINTMENT_TOKEN_RE);
    if (!token) return refuseSend('An appointment link in this message is not on the Waves portal — remove it before sending.');
    const bad = await bind(await visitById({ reschedule_token: token }));
    if (bad) return bad;
  }
  for (const row of shortRows.filter((r) => r.kind === 'appointment')) {
    if (expiredShortRow(row)) return refuseSend('This appointment link has expired — remove it and insert a fresh one.');
    if (!row.token) return refuseSend('This appointment short link does not open an appointment page — remove it and insert a fresh one.');
    const bad = await bind(await visitById({ reschedule_token: row.token }));
    if (bad) return bad;
  }
  return null;
}

// Service reports (long form by report_view_token, or the short form): the
// builder's own public predicate re-run, then the account binding.
async function checkReportLinks(ctx, shortRows, onRecipientAccount) {
  const { suppressedTypedReport } = require('../routes/reports-public');
  const publicReport = async (where) => {
    const record = await db('service_records')
      .where(where)
      .where(PUBLIC_REPORT_WHERE)
      .whereNotNull('report_view_token')
      .first('id', 'customer_id', 'structured_notes');
    return record && !suppressedTypedReport(record) ? record : null;
  };
  const bind = async (record) => {
    if (!record) return refuseSend('This service report is no longer viewable — remove the link before sending.');
    const bad = await onRecipientAccount(record.customer_id, 'service report link');
    if (!bad) ctx.bearers += 1;
    return bad;
  };
  // /report/project/… runs are the project-report seam's (checkProjectReportLinks).
  for (const run of linkRuns(ctx.runs, /\/report\//i).filter((run) => !PROJECT_REPORT_RUN_RE.test(run))) {
    const token = canonicalPortalToken(run, ctx.hosts, REPORT_TOKEN_RE);
    if (!token) return refuseSend('A service report link in this message is not on the Waves portal — remove it before sending.');
    const bad = await bind(await publicReport({ report_view_token: token }));
    if (bad) return bad;
  }
  for (const row of shortRows.filter((r) => r.kind === 'service_report')) {
    if (expiredShortRow(row)) return refuseSend('This service report link has expired — remove it and insert a fresh one.');
    if (!row.token) return refuseSend('This service report short link does not open a report — remove it and insert a fresh one.');
    const bad = await bind(await publicReport({ report_view_token: row.token }));
    if (bad) return bad;
  }
  return null;
}

// Project reports (WDO / specialty; long vanity or full-token form): the
// public viewer's own lookup (extractProjectReportTokenLookup — a 12-hex
// prefix must resolve to exactly one project, as /data does), then the
// account binding — a household shares its projects.
async function checkProjectReportLinks(ctx, onRecipientAccount, projectReports) {
  for (const run of linkRuns(ctx.runs, PROJECT_REPORT_RUN_RE)) {
    const segment = canonicalPortalToken(run, ctx.hosts, PROJECT_REPORT_PATH_RE);
    const lookup = segment && require('./project-report-links').extractProjectReportTokenLookup(segment);
    if (!lookup) return refuseSend('A project report link in this message is not on the Waves portal — remove it before sending.');
    const project = await linkableProjectReport(lookup);
    // Issued only (the builder's own predicate — status AND sent_at): a
    // /send that failed after stamping report_token leaves a draft, and a
    // closed-but-never-sent project keeps a token too; texting either would
    // bypass the project send flow's readiness and official-document checks
    // (GH Codex #3893 r1 + r3 P1).
    if (!issuedProjectReport(project)) {
      return refuseSend('This project report is no longer viewable — remove the link before sending.');
    }
    const bad = await onRecipientAccount(project.customer_id, 'project report link');
    if (bad) return bad;
    ctx.bearers += 1;
    // The send flow's delivery claim is taken by the caller BEFORE dispatch
    // (claimProjectReportSends), keyed to the delivery state seen here.
    projectReports.push({ id: project.id, deliveryStatus: project.delivery_status || null });
  }
  return null;
}

// The account-scoped kinds together: the appointment gate is re-read at the
// send (every /appointment route 404s the moment it is off — r2 P1), then
// each kind binds to the recipient's account.
// A moving page link shows the customer's first name, plan
// services and move details, and its holder can change the move: bound to
// the recipient's account at the send like a report link (GH Codex security
// review on #7486). A short link arrives expanded to its /moving/ target
// (expandedView). The page must still open at the send: a move that
// is not closed (else its link is a 404). A look-alike host is not a Waves
// link and is not judged.
// A live moving token ANYWHERE in the message other than the path token of a
// canonical owned /moving/<token> link (GH Codex security reviews on #7486):
// a foreign host that redirects to the real page, a query parameter (also on
// a canonical link: /moving/<B>?shared=<A>), a percent-encoded or nested copy
// would all skip the owner binding. Every run is fully decoded and every
// 48-hex window is looked up against moves that still open, except each
// canonical link's own path token, which the owner binding judges.
// The scan is bounded (GH Codex security review on #7486): an SMS body is at
// most 1,600 characters (sms-guard validateOutbound), so a longer text can
// never be sent. Short links expand, so the runs may total 4x that; past it,
// or past MOVING_SCAN_MAX_WINDOWS candidates, the scan stops before any lookup.
// Answers 'stray', 'too_long' or null.
const MOVING_SCAN_MAX_CHARS = 6400;
const MOVING_SCAN_MAX_WINDOWS = 2000;
async function strayMovingTokenScan(runs, hosts, conn = db) {
  if (runs.reduce((total, run) => total + run.length, 0) > MOVING_SCAN_MAX_CHARS) return 'too_long';
  const windows = new Set();
  const bound = new Set();
  for (const raw of runs) {
    const run = raw.replace(/^[(\[<'"]+/, '').replace(/[.,;:!?)\]}>'"]+$/, '');
    const own = canonicalPortalToken(run, hosts, MOVING_PATH_RE, ANY_SCHEME);
    if (own) bound.add(own.toLowerCase());
    const decoded = fullyDecoded(ownedHostStripped(run, hosts)).toLowerCase();
    for (const m of decoded.matchAll(/[a-f0-9]{48,}/g)) {
      for (let i = 0; i + 48 <= m[0].length; i += 1) {
        windows.add(m[0].slice(i, i + 48));
        if (windows.size > MOVING_SCAN_MAX_WINDOWS) return 'too_long';
      }
    }
  }
  const all = [...windows].filter((w) => !bound.has(w));
  for (let i = 0; i < all.length; i += 500) {
    if (await conn('customer_moves').whereIn('token', all.slice(i, i + 500)).whereNot({ status: 'closed' }).first('id')) return 'stray';
  }
  return null;
}

async function checkMovingLinks(ctx, moveIds) {
  const stray = await strayMovingTokenScan(ctx.runs, ctx.hosts);
  if (stray === 'too_long') return refuseSend('This text is too long to check for customer links — shorten it and send again.');
  if (stray === 'stray') {
    return refuseSend('This text carries a moving link outside the Waves portal address — remove it and insert the moving link as itself.');
  }
  const onRecipientAccount = recipientAccountBinder(ctx);
  for (const run of linkRuns(ctx.runs, /\/moving\//i)) {
    const token = canonicalPortalToken(run, ctx.hosts, MOVING_PATH_RE, ANY_SCHEME);
    if (!token) continue;
    const move = await db('customer_moves').where({ token: token.toLowerCase() }).first('id', 'customer_id', 'status');
    if (!move || move.status === 'closed') return refuseSend('This moving link no longer opens — remove it and insert a fresh one.');
    const bad = await onRecipientAccount(move.customer_id, 'moving link');
    if (bad) return bad;
    ctx.bearers += 1;
    // A real send of this text is the link's delivery (POST /sms stamps it).
    if (!moveIds.includes(String(move.id))) moveIds.push(String(move.id));
  }
  return null;
}

async function checkAccountBoundLinks(ctx, projectReports) {
  // ANY_SCHEME here too: an http://<owned>/l/<code> run must not vanish from
  // the seam (nothing later sees the /l/ occurrence) — it is judged, and its
  // plaintext scheme refused like the long forms' (GH Codex #3844 r12 P1).
  const shortRows = await shortCodeRows(ctx.runs, ANY_SCHEME);
  if (shortRows.some((row) => row.plaintext)) {
    return refuseSend('A short link in this message uses http:// — remove it and insert a fresh one.');
  }
  if (appointmentLinkPresent(ctx.runs, ctx.hosts, shortRows) && process.env.GATE_APPOINTMENT_PAGE !== 'true') {
    return refuseSend('Appointment pages are switched off (GATE_APPOINTMENT_PAGE) — remove the appointment link before sending.');
  }
  const onRecipientAccount = recipientAccountBinder(ctx);
  return (await checkAppointmentLinks(ctx, shortRows, onRecipientAccount))
    || (await checkReportLinks(ctx, shortRows, onRecipientAccount))
    || (await checkProjectReportLinks(ctx, onRecipientAccount, projectReports))
    || checkReceiptLinks(ctx, shortRows, onRecipientAccount);
}

// Receipt links (permanent invoice token): the builder's own predicate
// re-run — a settled self-pay invoice whose receipt the receipt lifecycle
// already TEXTED — bound to the recipient's account, and the RECIPIENT's
// receipt-text consent re-checked at the send (a scheduled message or a
// draft dispatches long after the insert; the composer's /sms is
// 'conversational' and never runs the payment_receipt policy itself) —
// pre-push Codex P1 on r9. The recipient is the trusted customer, else the
// one live row on the number; an ambiguous number refuses, like the insert.
async function checkReceiptLinks(ctx, shortRows, onRecipientAccount) {
  const vet = async (token, { payTarget = false } = {}) => {
    if (!require('../config/feature-gates').isEnabled('composerReceiptLinks')) {
      return refuseSend('Receipt Quick Links are switched off (GATE_COMPOSER_RECEIPT_LINKS) — remove the receipt link before sending.');
    }
    const invoice = await db('invoices').where({ token }).first('id', 'customer_id', 'status', 'payer_id', 'receipt_sms_sent_at', 'stripe_payment_intent_id', 'stripe_charge_id', 'invoice_number');
    if (!invoice || !RECEIPT_INVOICE_STATUSES.includes(String(invoice.status || '')) || invoice.payer_id || !invoice.receipt_sms_sent_at) {
      return refuseSend('This receipt is not available to text — remove the link and insert a fresh one.');
    }
    // The receipt SMS's own /pay short link opens the payment page, which
    // redirects only a paid / processing invoice to its receipt — once the
    // invoice is refunded that page is no receipt (r11 P2); the permanent
    // /receipt form still is.
    if (payTarget && invoice.status === 'refunded') {
      return refuseSend('This receipt short link no longer opens the receipt (the invoice was refunded) — remove it and insert a fresh one.');
    }
    // A refunded invoice without its payment record cannot render its PDF.
    if (invoice.status === 'refunded') {
      const { loadPaymentForInvoice } = require('./receipt-payment');
      const payment = await loadPaymentForInvoice(invoice.id, invoice.customer_id, {
        stripePaymentIntentId: invoice.stripe_payment_intent_id,
        stripeChargeId: invoice.stripe_charge_id,
        invoiceNumber: invoice.invoice_number,
      });
      if (!payment) return refuseSend('This receipt is not available to text — remove the link and insert a fresh one.');
    }
    const bad = await onRecipientAccount(invoice.customer_id, 'receipt link');
    if (bad) return bad;
    const recipients = ctx.trustedCustomerId ? [{ id: ctx.trustedCustomerId }] : await liveCustomersOnNumber(ctx.toLast10);
    if (recipients.length !== 1) return refuseSend('That number is not on file for exactly one customer — pick the customer from the search dropdown before sending a receipt link.');
    const blocked = await receiptTextBlockedReason(recipients[0].id);
    if (blocked) return refuseSend(`${blocked} — remove the receipt link before sending.`);
    ctx.bearers += 1;
    return null;
  };
  for (const run of linkRuns(ctx.runs, /\/receipt\//i)) {
    const token = canonicalPortalToken(run, ctx.hosts, RECEIPT_TOKEN_PATH_RE);
    if (!token) return refuseSend('A receipt link in this message is not on the Waves portal — remove it before sending.');
    const bad = await vet(token);
    if (bad) return bad;
  }
  for (const run of linkRuns(ctx.runs, /\/pay\//i)) {
    const token = canonicalPortalToken(run, ctx.hosts, RECEIPT_PAY_TARGET_RE, ANY_SCHEME);
    if (!token || !await payLinkOpensReceipt(token)) continue;
    if (!canonicalPortalToken(run, ctx.hosts, RECEIPT_PAY_TARGET_RE)) {
      return refuseSend('A receipt payment link in this message uses http:// — remove it and insert a fresh one.');
    }
    const bad = await vet(token, { payTarget: true });
    if (bad) return bad;
  }
  // The shortened form receipt delivery texts (kind 'receipt', or any code
  // whose target is a receipt page), judged by its target.
  for (const row of shortRows.filter((r) => r.kind === 'receipt')) {
    if (expiredShortRow(row)) return refuseSend('This receipt link has expired — remove it and insert a fresh one.');
    if (!row.token) return refuseSend('This receipt short link does not open a receipt — remove it and insert a fresh one.');
    const bad = await vet(row.token, { payTarget: Boolean(row.payTarget) });
    if (bad) return bad;
  }
  return null;
}

// Contract signing links: a stored hash (a link the customer may hold —
// pasted from the Contracts page) must be live and non-terminal; otherwise
// the token must be the composer's own unwritten insert — the caller names
// the contract (`contractId`) and the token VERIFIES as the server's mint
// for it (HMAC over the id, a per-insert nonce and the expiry, 12h — the
// caller never chooses the bearer; pre-push Codex P0), on a row a fresh link
// may be written over (the writer's own rule — an expired document request
// re-opens, other expired contracts do not; pre-push Codex P1).
// Delivered-live is judged under the row lock at activation. Either way a
// marketing customer guide refuses (GH Codex #3844 r4 P1). Every verified
// link lands in `contracts` as { id, tokenHash, delivered }.
async function contractLinkEligibilityRefusal(ctx, row) {
  if (require('../config/contract-third-party').isNonCustomerContract(row)) return refuseSend(THIRD_PARTY_CONTRACT_REFUSAL);
  if (await isMarketingGuideContract(row)) return refuseSend(MARKETING_GUIDE_REFUSAL);
  return (await ownedByRecipient(ctx, row.customer_id, 'contract signing link')) || (await unsignableContractRefusal(row));
}

async function checkContractLinks(ctx, contracts) {
  const NOT_LIVE = 'This contract signing link is expired or no longer live — remove it and insert a fresh one.';
  const terminal = (status) => ['signed', 'cancelled', 'voided', 'expired'].includes(String(status || '').toLowerCase());
  for (const run of linkRuns(ctx.runs, /\/contract\//i)) {
    const token = canonicalPortalToken(run, ctx.hosts, /^\/contract\/([A-Za-z0-9_-]{16,})$/i);
    if (!token) return refuseSend('A contract link in this message is not on the Waves portal — remove it before sending.');
    const tokenHash = require('./contracts').hashContractToken(token);
    const row = await db('customer_contracts')
      .where({ share_token_hash: tokenHash })
      .first('id', 'customer_id', 'status', 'share_token_expires_at', ...CONTRACT_GUIDE_COLUMNS, ...CONTRACT_SIGN_COLUMNS);
    if (row) {
      const dead = terminal(row.status)
        || (row.share_token_expires_at && new Date(row.share_token_expires_at).getTime() <= Date.now());
      if (dead) return refuseSend(NOT_LIVE);
      const bad = await contractLinkEligibilityRefusal(ctx, row);
      if (bad) return bad;
      ctx.bearers += 1;
      if (!contracts.some((c) => c.tokenHash === tokenHash)) contracts.push({ id: row.id, tokenHash, delivered: true });
      continue;
    }
    if (!ctx.contractId || !require('../utils/composer-contract-token').verifyComposerContractToken(ctx.contractId, token)) {
      return refuseSend(NOT_LIVE);
    }
    const contract = await db('customer_contracts').where({ id: ctx.contractId }).first('id', 'customer_id', 'status', ...CONTRACT_GUIDE_COLUMNS, ...CONTRACT_SIGN_COLUMNS);
    const { shareLinkWritableStatuses } = require('../routes/admin-contracts');
    if (!contract || !shareLinkWritableStatuses(contract).includes(String(contract.status || '').toLowerCase())) {
      return refuseSend(NOT_LIVE);
    }
    const bad = await contractLinkEligibilityRefusal(ctx, contract);
    if (bad) return bad;
    ctx.bearers += 1;
    if (!contracts.some((c) => c.tokenHash === tokenHash)) contracts.push({ id: contract.id, tokenHash, delivered: false });
  }
  return null;
}

// Consultation short codes, re-checked at the actual SEND boundary (pre-push
// Codex P1) — distinct from immediateOnlyLinkSendCheck/scheduledSmsLinkRefusal,
// which only fence SCHEDULING it (never re-run at delivery, since the
// scheduler and draft approve/revise dispatch straight into
// sendCustomerMessage). An immediate send still needs the insert-time mint
// re-verified now: the gate can flip off, the lead can close/convert, or
// (rare, given the 14-day TTL) the token itself can expire between insert
// and send. Exported and called from BOTH routes that can carry one — this
// file's own bearerLinkSendCheck (POST /admin/communications/sms) and
// admin-leads.js's POST /:id/send-sms, which has no OTHER bearer link kind
// to check and so calls this directly rather than the whole
// bearerLinkSendCheck (which needs customer/account context this route
// doesn't have). Always short-wrapped (buildLeadConsultationLink never
// hands out the long /inspection/:token form), so presence is judged by
// short_codes.kind like the scheduling fence judges it, never a long-form
// path regex. Binds by the LAST TEN DIGITS of the recipient — the same
// primitive every other bearer check in this file binds by — rather than a
// customerId/leadId param, so the identical check works unmodified from
// either route: the consultation lead's OWN phone must be the destination.
// Every consultation link a body carries, short OR long form (empty when
// none). Short /l/ codes resolve through short_codes; a pasted long
// /inspection/<token> URL (Codex #4709 r5 P1 — e.g. copied after opening
// the short link in a browser) is verified directly. Each entry is
// { lead_id, expired, invalid }: a long-form token on our host that fails
// its signature is `invalid`, never ignored.
//
// Also reused (codex #5018 P2) by call-booking-link-text.js's own
// linkSentRecently, which scans PAST sms_log bodies for a long-form
// /inspection/<token> the short_codes-only EXISTS check can't see (a code
// minted through buildLeadConsultationLink is always short-wrapped before
// send, but staff can paste the long-form bearer directly). `expired` is
// deliberately not disqualifying there — history asks "was this lead's
// link already sent," not "is it still valid right now" — only `invalid`
// (the signature itself never matched) means the row proves nothing.
//
// `conn` (codex #5018 P2, pre-push finding): defaults to the global `db`,
// unchanged for every existing caller. linkSentRecently passes its OWN
// held connection — it can run while neverSendRecheck's phone-locked
// handoff already occupies a connection from a constrained pool, and this
// function's own short_codes lookups (here and in
// strayConsultationCredentialPresent) must land on THAT connection rather
// than checking out a second one that may not be available.
async function consultationLinkRows(body, conn = db) {
  const runs = await expandedRuns(body, conn);
  const hosts = ownedPortalHosts();
  // An explicit http:// link is remembered as plaintext (Codex #4709 r7
  // P2): the 14-day bearer would ride the first unencrypted request before
  // any HTTPS redirect, so the send check refuses it.
  const isPlaintext = (run) => /^http:\/\//i.test(run);
  const shortRuns = linkRuns(runs, /\/l\//i);
  const codes = [...new Set(
    shortRuns
      .map((run) => canonicalPortalToken(run, hosts, /^\/l\/([A-Za-z0-9_-]+)$/i, ANY_SCHEME))
      .filter(Boolean)
      .map((code) => code.toLowerCase())
  )];
  const plaintextCodes = new Set(shortRuns.filter(isPlaintext)
    .map((run) => canonicalPortalToken(run, hosts, /^\/l\/([A-Za-z0-9_-]+)$/i, ANY_SCHEME))
    .filter(Boolean)
    .map((code) => code.toLowerCase()));
  const rows = [];
  if (codes.length) {
    const shortRows = await conn('short_codes').whereIn('code', codes).where({ kind: 'consultation' }).select('code', 'expires_at', 'lead_id', 'target_url');
    const { verifyLeadConsultationToken: verifyTarget } = require('../utils/lead-consultation-token');
    for (const row of shortRows) {
      // The redirect's own signed target, re-verified at send (Codex #4709
      // r19 P2): a rotated signing secret leaves the short row live while
      // the /inspection token it points at no longer verifies.
      const targetToken = (/\/inspection\/([A-Za-z0-9._-]+)/.exec(String(row.target_url || '')) || [])[1];
      const signed = targetToken ? verifyTarget(targetToken, 0) : null;
      rows.push({
        lead_id: row.lead_id,
        expired: expiredShortRow(row) || Boolean(signed && !verifyTarget(targetToken)),
        invalid: !signed || String(signed.leadId) !== String(row.lead_id),
        plaintext: plaintextCodes.has(String(row.code).toLowerCase()),
      });
    }
  }
  // A consultation bearer anywhere inside a URL on a host we do NOT own is
  // refused outright: the third party could harvest the 14-day bearer.
  if (await strayConsultationCredentialPresent(runs, hosts, conn)) {
    rows.push({ lead_id: null, expired: false, invalid: false, foreignHost: true });
  }
  const { verifyLeadConsultationToken } = require('../utils/lead-consultation-token');
  const longRuns = linkRuns(runs, /\/inspection\//i);
  const tokenRuns = longRuns
    .map((run) => ({ run, token: canonicalPortalToken(run, hosts, /^\/inspection\/([A-Za-z0-9._-]+)$/i, ANY_SCHEME) }))
    .filter((t) => t.token);
  if (tokenRuns.length) {
    for (const { run, token } of tokenRuns) {
      const signed = verifyLeadConsultationToken(token, 0); // signature only, expiry ignored
      rows.push(signed
        ? { lead_id: signed.leadId, expired: !verifyLeadConsultationToken(token), invalid: false, plaintext: isPlaintext(run) }
        : { lead_id: null, expired: false, invalid: true, plaintext: isPlaintext(run) });
    }
  }
  return rows;
}

// Codex #4709 r3 P1: the composer route checks this BEFORE its phone-only
// recruiting diversion, so a consultation text never rides an applicant
// thread past the consultation checks.
async function bodyCarriesConsultationLink(body) {
  return (await consultationLinkRows(body)).length > 0;
}

// Per-row refusals for a consultation link's own state, in order.
const CONSULTATION_ROW_REFUSALS = [
  { fails: (row) => row.foreignHost, message: 'This consultation link is wrapped in another website\'s address — remove it and insert a fresh one.' },
  { fails: (row) => row.plaintext, message: 'Consultation links must use https — remove the http:// link and insert a fresh one.' },
  { fails: (row) => row.invalid, message: 'This consultation link is not valid — remove it and insert a fresh one.' },
  { fails: (row) => row.expired, message: 'This consultation link has expired — remove it and insert a fresh one.' },
  { fails: (row) => !row.lead_id, message: 'This consultation link no longer resolves to a lead — remove it and insert a fresh one.' },
];

// A lead linked to a customer: that customer must be live, still on this
// phone, and the one selected for the send. Null when the lead has none.
async function linkedCustomerRefusal(lead, toLast10, ctx) {
  if (!lead.customer_id) return null;
  // A lead linked to a customer must still be reachable at that customer's
  // CURRENT phone (Codex #4709 r10 P1): a stale or reassigned intake
  // number must never carry this lead's bearer to whoever owns it now.
  const owner = await db('customers').where({ id: lead.customer_id }).whereNull('deleted_at').first('phone');
  // An archived (soft-deleted) linked customer fails closed too (Codex
  // #4709 r11 P1): the lead's retained number may belong to someone
  // else by now.
  if (!owner) {
    return refuseSend("This lead's customer record is archived — update the lead before sending the consultation link.");
  }
  // Full identity (Codex #4709 r19 P1): the destination is US-only (the
  // bearer rule), so its identity is its last ten; an international owner
  // number sharing them is a different phone.
  const { phoneIdentityKey } = require('../utils/phone');
  if (phoneIdentityKey(owner.phone) !== String(toLast10 || '')) {
    return refuseSend("This lead's customer has a different phone on file now — update the lead before sending the consultation link.");
  }
  // A shared phone must not let one customer's lead bearer ride another
  // customer's send (Codex #4709 r14 P1): the selected customer is the
  // lead's own.
  if (ctx?.trustedCustomerId && String(ctx.trustedCustomerId) !== String(lead.customer_id)) {
    return refuseSend('This consultation link belongs to a different customer — remove it before sending.');
  }
  return null;
}

// expectedLeadId (Codex #4709 r3 P1): when the sending route knows which
// lead it is texting (the Leads page's /:id/send-sms, or the composer's
// lead-only leadId), every consultation link in the body must belong to
// THAT lead. Two open leads sharing a phone otherwise let lead A's bearer
// go out while the activity lands on lead B.
// usDestination (Codex #4709 r5 P1): the standalone Leads send path has no
// bearerLinkSendCheck around it, so it passes its own destination verdict
// and the shared US-only rule is enforced here; bearerLinkSendCheck callers
// get it from that function instead (ctx.bearers).
async function checkConsultationLinkSend(body, toLast10, ctx = null, expectedLeadId = null, { usDestination = true } = {}) {
  const rows = await consultationLinkRows(body);
  if (!rows.length) return null;
  const { leadInspectionLinkLive } = require('../config/feature-gates');
  if (!leadInspectionLinkLive()) {
    return refuseSend('Consultation links are switched off (GATE_LEAD_INSPECTION_LINK) — remove the link before sending.');
  }
  if (!ctx && !usDestination) return refuseSend(NON_US_REFUSAL);
  // The template kill switch, re-read at the send (Codex #4709 r5 P1): an
  // admin disabling lead_consultation_link after a link was inserted stops
  // the stale draft too. Missing, inactive or unreadable fails closed.
  try {
    const template = await db('sms_templates').where({ template_key: 'lead_consultation_link' }).first('is_active');
    if (!template || template.is_active === false) {
      return refuseSend('The consultation text template is switched off — remove the link before sending.');
    }
  } catch (err) {
    logger.warn(`[composer-customer-links] consultation template check failed: ${err.message}`);
    return refuseSend('Could not confirm the consultation text template — try again in a moment.');
  }
  // Send-time keep-list check (Codex #4709 r4 P1): both composers are
  // editable, so the operator can delete the STOP line after inserting the
  // link. Same hasStopLine the template save and render checks use.
  if (!require('../routes/admin-sms-templates').hasStopLine(body)) {
    return refuseSend('Consultation texts must keep "Reply STOP to opt out." — add it back before sending.');
  }
  const { isOpenLeadRow } = require('./lead-statuses');
  for (const row of rows) {
    const rowRefusal = CONSULTATION_ROW_REFUSALS.find((rule) => rule.fails(row));
    if (rowRefusal) return refuseSend(rowRefusal.message);
    const lead = await db('leads').where({ id: row.lead_id }).whereNull('deleted_at').first('id', 'phone', 'status', 'converted_at', 'customer_id');
    if (!lead || !isOpenLeadRow(lead)) {
      return refuseSend('This lead has already converted or closed — remove the consultation link before sending.');
    }
    const ownerRefusal = await linkedCustomerRefusal(lead, toLast10, ctx);
    if (ownerRefusal) return ownerRefusal;
    if (require('../utils/phone').phoneIdentityKey(lead.phone) !== String(toLast10 || '')) {
      return refuseSend('This consultation link belongs to a different lead — remove it before sending.');
    }
    if (ctx) ctx.consultationLeadIds = [...new Set([...(ctx.consultationLeadIds || []), String(row.lead_id)])];
    if (expectedLeadId && String(row.lead_id) !== String(expectedLeadId)) {
      return refuseSend('This consultation link was made for a different lead — remove it and insert a fresh one.');
    }
    // Pre-push Codex P1: a verified consultation link is a bearer like any
    // other — omitted from ctx.bearers, it silently skipped the shared
    // non-US-destination rejection and customer-owner recovery below. ctx is
    // only supplied by bearerLinkSendCheck; the standalone call from
    // admin-leads.js's lead-only send-sms route (no customer/owner recovery
    // to run there) passes none.
    if (ctx) ctx.bearers += 1;
  }
  return null;
}

// Visit-lane card request links (kind 'visit'; the Auto Pay seam judges kind
// 'customer'): status must still be pending, never texted, owned by the
// recipient, AND the canonical funnel (requestCardForAppointment, inline)
// must still answer this very token — gate, template, price, payer, hold
// lane, first-time customer, saved-card auto-secure all re-run at the send
// (GH Codex #3844 r2 P1). Every live link lands in `cards` for the claim.
async function checkCardLinks(ctx, cards) {
  for (const run of secureLinkRuns(ctx.runs)) {
    const token = canonicalSecureToken(run, ctx.hosts);
    // Refused HERE too (GH Codex #3851 r2 P1): the Auto Pay seam refuses a
    // non-canonical /secure run at every caller, but this seam never leans
    // on that order — an http:// or look-alike card link is not a bearer
    // this send may carry.
    if (!token) return refuseSend('A /secure link in this message is not on the Waves portal — remove it before sending.');
    const row = await db('appointment_card_requests').where({ token }).first('id', 'kind', 'status', 'customer_id', 'scheduled_service_id', 'sent_at', 'selected_plan', 'annual_prepay_term_id');
    if (!row || row.kind !== 'visit') continue; // unknown → the Auto Pay seam's verdict; customer-kind → its own
    if (row.status !== 'pending') return refuseSend('This card request link is no longer live — remove it and insert a fresh one.');
    if (row.sent_at) return refuseSend('This card request was already texted — the customer gets one card request per appointment. Remove the link before sending.');
    const bad = await ownedByRecipient(ctx, row.customer_id, 'card request link');
    if (bad) return bad;
    ctx.bearers += 1;
    // The destination rule BEFORE the funnel (pre-push Codex P1): the
    // funnel is stateful — it can auto-secure the visit from a saved card —
    // and a non-US number sharing the owner's last ten must not drive it.
    if (!ctx.usDestination) return refuseSend(NON_US_REFUSAL);
    // auto_secured = a consented saved card covered the ask meanwhile (the
    // funnel secured the visit, as any trigger would) — nothing to ask.
    const funnel = await require('./appointment-card-request').requestCardForAppointment({
      scheduledServiceId: row.scheduled_service_id, trigger: 'admin', delivery: 'inline', skipAutoSecure: ctx.skipAutoSecure,
    });
    if (funnel?.action === 'auto_secured') {
      return refuseSend('A consented card already secures this appointment — remove the card request link before sending.');
    }
    if (funnel?.action !== 'link_created' || !String(funnel.secureUrl || '').endsWith(`/secure/${token}`)) {
      return refuseSend(`${cardRequestSkipReason(funnel?.reason)} — remove the card request link before sending.`);
    }
    if (!cards.some((c) => c.token === token)) {
      // The email twin follows the copy variant the funnel would send for
      // THIS request (GH Codex #3851 r2 P1) — the same rule that picked the
      // inserted text, re-read at the send.
      const planChoice = !!(await cardRequestPlanVariant(row.scheduled_service_id, row, { secure_link: funnel.secureUrl }));
      cards.push({ token, scheduledServiceId: row.scheduled_service_id, planChoice });
    }
  }
  return null;
}

// `usDestination` (default true): the route says whether `to` normalizes to a
// US number. Every check here binds by the LAST TEN digits, so a non-US
// E.164 destination whose last ten equal a customer's or payer's US number
// would pass ownership and even adopt that customer while the provider
// texts the other country (GH Codex #3844 r10 P1) — a bearer never goes to
// a non-US destination.
/**
 * READ-ONLY presence of the links only the composer's /sms route may send —
 * the kinds whose send-time bookkeeping lives in that route (a card request's
 * one-text-ever claim, a prepared contract's activation, prep-guide and
 * statement sent marks, a project report's delivery claim, a consultation's
 * lead binding). Detection only: the same path shapes the per-kind checks
 * above match, plus a read of appointment_card_requests to tell a visit-lane
 * card request from a customer-kind Auto Pay link (the Auto Pay seam judges
 * those). Never calls the card funnel or any other stateful service, so it is
 * safe at proposal time, before any card is offered (Codex r3 on #6266 P1:
 * bearerLinkSendCheck's card branch runs requestCardForAppointment, which can
 * auto-enroll a consented card). Returns { present, kinds }.
 *
 * includeVerifyOnly: also flag the bearers the seam only verifies against the
 * recipient's phone (appointment page, service report, receipt) — for a
 * sender with no phone to bind to (an email reply goes to the sender's
 * address, which attribution does not prove is the customer's; Codex
 * security review on #6266), where no customer bearer may go at all.
 */
// The composer-only kinds by path shape, owned hosts only (a third-party URL
// whose path happens to contain /contract/ is nobody's bearer — Codex r4 on
// #6266 P2), and the verify-only bearers flagged for a sender with no phone
// to bind to. [kind, run fragment, canonical path RE]. Built on call: the
// path REs are declared further down this module.
const composerOnlyLinkShapes = () => [
  ['contract', /\/contract\//i, /^\/contract\/([A-Za-z0-9_-]{16,})$/i],
  ['prep_guide', /\/prep\//i, PREP_PATH_RE],
  ['statement', /\/pay\/statement\//i, /^\/pay\/statement\/([0-9a-f]{64})$/i],
  ['project_report', PROJECT_REPORT_RUN_RE, PROJECT_REPORT_PATH_RE],
];
const verifyOnlyLinkShapes = () => [
  ['portal_link', /\/l\//i, SHORT_CODE_PATH_RE],
  ['receipt', /\/receipt\//i, RECEIPT_TOKEN_PATH_RE],
  ['receipt', /\/pay\//i, RECEIPT_PAY_TARGET_RE],
];
async function composerOnlyLinkPresence(body, { includeVerifyOnly = false } = {}, conn = db) {
  const runs = await expandedRuns(body, conn);
  const hosts = ownedPortalHosts();
  const present = (fragment, pathRe) => linkRuns(runs, fragment).some((run) => canonicalPortalToken(run, hosts, pathRe, ANY_SCHEME));
  const shapes = includeVerifyOnly ? [...composerOnlyLinkShapes(), ...verifyOnlyLinkShapes()] : composerOnlyLinkShapes();
  const kinds = new Set(shapes.filter(([, fragment, pathRe]) => present(fragment, pathRe)).map(([kind]) => kind));
  if (includeVerifyOnly) {
    // No portal link of any shape rides such a sender: every owned-host link
    // with a path, whatever kind its short code resolves to.
    const shortRows = await shortCodeRows(runs, ANY_SCHEME);
    if (ownedPortalLinkSpans(String(body || '')).length) kinds.add('portal_link');
    if (appointmentLinkPresent(runs, hosts, shortRows, ANY_SCHEME)) kinds.add('appointment');
    if (reportLinkPresent(runs, hosts, shortRows, ANY_SCHEME)) kinds.add('service_report');
    if (shortRows.some((row) => row.kind === 'receipt')) kinds.add('receipt');
  }
  if (await visitCardRequestLinked(runs, hosts, conn)) kinds.add('card_request');
  if ((await consultationLinkRows(body, conn)).length) kinds.add('consultation');
  return { present: kinds.size > 0, kinds: [...kinds] };
}
// An owned /secure link whose row is the visit lane. A customer-kind row is an
// Auto Pay link (the Auto Pay seam judges those); an unparsable /secure run is
// not an owned link at all.
async function visitCardRequestLinked(runs, hosts, conn) {
  for (const run of secureLinkRuns(runs)) {
    const token = canonicalSecureToken(run, hosts);
    if (!token) continue;
    const row = await conn('appointment_card_requests').where({ token }).first('kind');
    if (row?.kind === 'visit') return true;
  }
  return false;
}

/**
 * READ-ONLY owner of every generated bearer the composer's seam does not
 * itself verify: reschedule and track (scheduled_services tokens), re-service
 * (customers.reservice_token), pay (invoices.token), estimate
 * (estimates.token), referral (the public /r/ resolver's three paths) and the
 * moving page (customer_moves.token), owned-host
 * links only. Short codes are judged by their stored target as well as by the
 * in-place expansion (which leaves an unpaid invoice's /pay target wrapped —
 * Codex r5 on #6266 P1), and a code with no row is unresolved. The
 * Intelligence Bar's generic senders use it to refuse a link built for one
 * customer in a text to another (Codex r4 P1). Returns
 * { owners: [{ kind, token, customerId }], unresolved: [{ kind, token }] } —
 * an owned-host link of these shapes that matches no row is `unresolved`
 * (the caller fails closed).
 */
// The moving page (routes/moving-public.js, 48 lowercase hex). A pasted
// upper-case token is looked up lower-cased, so it is judged, never skipped.
const MOVING_PATH_RE = /^\/moving\/([a-f0-9]{48})$/i;
const ownedBearerShapes = () => [
  ['reschedule', /\/reschedule\//i, RESCHEDULE_PATH_RE,
    async (conn, t) => (await conn('scheduled_services').where({ reschedule_token: t }).first('customer_id'))?.customer_id],
  ['track', /\/track\//i, TRACK_PATH_RE,
    async (conn, t) => (await conn('scheduled_services').where({ track_view_token: t }).first('customer_id'))?.customer_id],
  ['reservice', /\/reservice\//i, /^\/reservice\/([A-Za-z0-9_-]{8,})$/i,
    async (conn, t) => (await conn('customers').where({ reservice_token: t }).whereNull('deleted_at').first('id'))?.id],
  ['pay', /\/pay\//i, RECEIPT_PAY_TARGET_RE,
    async (conn, t) => (await conn('invoices').where({ token: t }).first('customer_id'))?.customer_id],
  ['estimate', /\/estimate\//i, /^\/estimate\/([A-Za-z0-9_-]{8,})$/i,
    async (conn, t) => (await conn('estimates').where({ token: t }).first('customer_id'))?.customer_id],
  ['referral', /\/r\//i, /^\/r\/([A-Za-z0-9_-]+)$/i, referralLinkOwner],
  ['moving', /\/moving\//i, MOVING_PATH_RE,
    // A closed move's link is a 404: unresolved, so the caller fails closed.
    async (conn, t) => (await conn('customer_moves').where({ token: String(t).toLowerCase() }).whereNot({ status: 'closed' }).first('customer_id'))?.customer_id],
];
// The public /r/:code resolver's own three paths (routes/referral-links.js):
// an active promoter, a merged-away promoter whose code survives as an alias
// of the surviving row (customer_id intentionally null on the alias), and the
// legacy customers.referral_code — a still-valid referral link is never
// unresolved here when the public route honors it (Codex r7 on #6266 P2).
async function referralLinkOwner(conn, code) {
  const active = await conn('referral_promoters').where({ referral_code: code, status: 'active' }).first('customer_id');
  if (active?.customer_id) return active.customer_id;
  const alias = await conn('referral_promoters').where({ referral_code: code, status: 'merged' })
    .whereNotNull('merged_into_promoter_id').first('merged_into_promoter_id');
  if (alias?.merged_into_promoter_id) {
    const survivor = await conn('referral_promoters').where({ id: alias.merged_into_promoter_id, status: 'active' }).first('customer_id');
    if (survivor?.customer_id) return survivor.customer_id;
  }
  return (await conn('customers').where({ referral_code: code }).whereNull('deleted_at').first('id'))?.id;
}
async function linkOwnersInBody(body, conn = db) {
  const hosts = ownedPortalHosts();
  const runs = [...await expandedRuns(body, conn)];
  const unresolved = [];
  for (const run of linkRuns(runs, /\/l\//i)) {
    const code = canonicalPortalToken(run, hosts, SHORT_CODE_PATH_RE, ANY_SCHEME);
    if (!code) continue;
    const row = await conn('short_codes').where({ code: code.toLowerCase() }).first('code', 'target_url');
    if (row?.target_url) runs.push(decodeLinkText(String(row.target_url).trim()));
    else unresolved.push({ kind: 'short_link', token: code });
  }
  const tokensFor = (fragment, pathRe) => [...new Set(linkRuns(runs, fragment)
    .map((run) => canonicalPortalToken(run, hosts, pathRe, ANY_SCHEME)).filter(Boolean))];
  const owners = [];
  for (const [kind, fragment, pathRe, lookup] of ownedBearerShapes()) {
    for (const token of tokensFor(fragment, pathRe)) {
      const customerId = await lookup(conn, token);
      if (customerId) owners.push({ kind, token, customerId: String(customerId) });
      else unresolved.push({ kind, token });
    }
  }
  return { owners, unresolved };
}

function buildBearerCheckResult(bags, ctx) {
  const out = { ok: true };
  for (const [key, list] of Object.entries(bags)) {
    if (list.length) out[key] = list;
  }
  if (ctx.consultationLeadIds && ctx.consultationLeadIds.length === 1) {
    out.consultationLeadId = ctx.consultationLeadIds[0];
  }
  if (ctx.leadEstimateLeadIds && ctx.leadEstimateLeadIds.length === 1) {
    out.estimateLeadId = ctx.leadEstimateLeadIds[0];
  }
  return out;
}

function bearerPostCheckRefusal(ctx) {
  if (ctx.bearers && !ctx.usDestination) return refuseSend(NON_US_REFUSAL);
  if ((ctx.consultationLeadIds?.length || 0) > 1) {
    return refuseSend('This text has consultation links for more than one lead — keep just one and send again.');
  }
  if ((ctx.leadEstimateLeadIds?.length || 0) > 1) {
    return refuseSend('This text has estimate links for more than one lead — keep just one and send again.');
  }
  return null;
}

async function bearerLinkSendCheck(body, toLast10, {
  trustedCustomerId, usDestination = true, contractId = null, expectedLeadId = null, skipAutoSecure,
} = {}) {
  // In-place expansion: ctx.body and ctx.runs are the SAME expanded view, so
  // a wrapped link is judged, labelled and scheme-checked as its long form.
  const view = await expandedView(body);
  const ctx = {
    runs: view.runs,
    body: view.body,
    hosts: ownedPortalHosts(),
    toLast10: String(toLast10 || ''),
    trustedCustomerId,
    usDestination,
    bearers: 0, // verified bearers seen — the owner rule below applies to any
    contractId,
    expectedLeadId,
    skipAutoSecure, // a technician's send: a card saved since the insert is left for the office
  };
  const bags = { cards: [], contracts: [], statements: [], preps: [], projectReports: [], moves: [] };
  const checks = [
    () => checkContractLinks(ctx, bags.contracts),
    () => checkPrepLinks(ctx, bags.preps),
    () => checkStatementLinks(ctx, bags.statements),
    () => checkAccountBoundLinks(ctx, bags.projectReports),
    () => checkMovingLinks(ctx, bags.moves),
    () => checkCardLinks(ctx, bags.cards),
    () => checkConsultationLinkSend(body, ctx.toLast10, ctx, ctx.expectedLeadId),
    () => checkLeadEstimateLinks(ctx, { canonicalPortalToken, linkRuns, refuseSend }),
  ];
  for (const check of checks) {
    const refusal = await check();
    if (refusal) return refusal;
  }
  const postRefusal = bearerPostCheckRefusal(ctx);
  if (postRefusal) return postRefusal;
  const out = buildBearerCheckResult(bags, ctx);
  if (ctx.bearers && !ctx.trustedCustomerId) {
    const rows = await liveCustomersOnNumber(ctx.toLast10);
    if (rows.length > 1) {
      return refuseSend('That number is on file for more than one customer — pick the customer from the search dropdown before sending a customer link.');
    }
    if (rows.length === 1) out.customerId = rows[0].id;
  }
  return out;
}

/**
 * Prep links only, re-run INSIDE the manual sender's per-customer
 * `prep-send:<customer>` lock immediately before dispatch: bearerLinkSendCheck
 * ran before the lock, so a manual send's provisional page it verified can
 * have failed and been released (prep_template_key cleared → 404) between
 * that read and the lock — serialization alone does not protect the earlier
 * read (pre-push Codex P1 on 7f82e7564). Same predicates as the pre-lock
 * check (checkPrepLinks); the caller reports a refusal as a not-sent result.
 */
async function recheckPrepLinks(body, toLast10, { trustedCustomerId, usDestination = true } = {}) {
  const view = await expandedView(body);
  const ctx = {
    runs: view.runs,
    body: view.body,
    hosts: ownedPortalHosts(),
    toLast10: String(toLast10 || ''),
    trustedCustomerId,
    usDestination,
    bearers: 0,
    contractId: null,
  };
  // The entries resolved HERE are the ones the post-send bookkeeping must
  // use: a provisional page released and re-claimed for another guide
  // between the checks renders a different key now, and stamping / settling
  // the pre-lock guide would record the wrong pest as delivered (pre-push
  // Codex P1 on e8b68e9cc).
  const preps = [];
  const refusal = await checkPrepLinks(ctx, preps);
  return refusal || { ok: true, preps };
}

/**
 * A REAL provider send of a composer prep link is a delivered prep text:
 * write the SAME customer_interactions marker the appointment tagger's
 * replay guard (hasSentPrepSms — sms_outbound + "<pestType> prep info
 * sent") looks for, as the manual Send prep guide path does, so a later
 * onServiceScheduled / regenerate-brief replay does not text prep again
 * (GH Codex #3844 r8 P2). Fail-soft: the text already went out.
 */
async function markPrepGuidesSent(preps, actorId) {
  const { settleHeldEnrollment } = require('./prep-guide-sender');
  const marked = new Set(); // customer + pest — one replay marker per pair
  for (const { customerId, pestType, serviceId, templateKey } of preps) {
    // The visit-level delivery fence FIRST: a texted page is a delivered
    // page — prep_sent_at is what every release predicate (the manual
    // sender's releasePrepPage, the executor's releaseFreshPrepClaim) fences
    // on, so an automation whose fresh claim this text rode cannot hand the
    // key back after a blocked or failed send and 404 a URL the customer
    // holds (pre-push Codex P1 on d5c33f299). Conditional on the key that
    // rendered; a lost stamp never fails a text that already left.
    if (serviceId) {
      try {
        await db('scheduled_services')
          .where({ id: serviceId, prep_template_key: templateKey })
          .whereNull('prep_sent_at')
          .update({ prep_sent_at: db.fn.now() });
      } catch (stampErr) {
        logger.warn(`[composer-customer-links] prep_sent_at stamp failed for service ${serviceId}: ${stampErr.message}`);
      }
    }
    if (marked.has(`${customerId}:${pestType}`)) continue;
    marked.add(`${customerId}:${pestType}`);
    // A sequence-backed guide (flea / bed bug / cockroach) texted here is the
    // prep delivery: the customer's live enrolment still awaiting its prep
    // step is settled, as the manual sender does, or the runner — which
    // consults neither the stamp above nor the marker — emails the same
    // prep on its next tick (GH Codex #3856 r30 P1). Fail-soft inside, and
    // BEFORE the audit marker: the duplicate-send fence must not depend on
    // a bookkeeping insert succeeding (GH Codex #3856 r31 P1).
    await settleHeldEnrollment(customerId, templateKey);
    try {
      await db('customer_interactions').insert({
        customer_id: customerId,
        interaction_type: 'sms_outbound',
        admin_user_id: actorId || null,
        subject: `${pestType} prep info sent`,
        body: 'Prep SMS sent via the Communications composer (prep guide link).',
      });
    } catch (markErr) {
      // The text already left; a lost marker only costs the tagger's replay
      // guard for this pest, and the next prep in the batch still settles.
      logger.warn(`[composer-customer-links] prep replay marker failed for customer ${customerId} (${pestType}): ${markErr.message}`);
    }
  }
}

/**
 * A REAL provider send of a composer statement link is the statement's
 * first delivery when it was still 'finalized' — stamp finalized → sent
 * through the email delivery's own writer so the viewed/dunning lifecycle
 * picks it up (GH Codex #3844 r2 P1). Value-guarded there (never
 * downgrades, never re-stamps a resend).
 */
async function markStatementsSent(statementIds, { actorTechnicianId = null, actorRole = null } = {}) {
  const { markStatementSent } = require('./payer-statement-email');
  for (const id of statementIds) await markStatementSent(id, db, { actorTechnicianId, actorRole });
}

/**
 * The composer's card-request send claim (GH Codex #3844 r1 P1 + pre-push
 * P1): requestCardForAppointment's inline delivery deliberately leaves the
 * one-text-ever markers unconsumed (the /book wizard's customer may
 * abandon the step), so the operator's /sms send has to run the SAME
 * claim mechanics the service's SMS path does — or two tabs, a resend, or
 * a later previsit/office trigger would text the same payment-adjacent
 * link again.
 *   claimCardRequestSends — BEFORE dispatch: the service's own claim
 *     (claimCardLinkSend — NULL → stamp, else the stale-claim lease
 *     adoption for a worker that died mid-send). A lost claim means
 *     another send owns this visit right now, or one already went out;
 *     every claim this call won is handed back and the send refuses.
 *   releaseCardRequestSends — the text never left (blocked, failed,
 *     suppressed, or a throw with no provider acceptance): value-guarded
 *     release so only THIS claim is cleared.
 *   markCardRequestSends — a REAL provider send: the service's own
 *     finalizer (markCardLinkSendOutcome — bounded retries, and a marker
 *     that cannot land PARKS the claim + alerts the office) stamps the
 *     request row's sent_at, the durable outcome marker the stale-claim
 *     lease reads, then starts the invite's EMAIL twin exactly as the
 *     service does after its own text (owner delivery rule: both
 *     channels; GH Codex #3844 r5 P1) — the composer inserts the base
 *     template copy, so the email follows the base variant. Returns
 *     false when any marker did not land. { emailTwin: false } = the
 *     AMBIGUOUS provider outcome: the marker lands (the claim stays
 *     consumed), no twin — nothing is known to have left.
 */
async function claimCardRequestSends(cards) {
  const { claimCardLinkSend } = require('./appointment-card-request');
  const stamp = new Date();
  const won = [];
  const CLAIMED = 'This card request is already being sent, or was already texted — the customer gets one card request per appointment. Remove the link before sending.';
  for (const card of cards) {
    if (!await claimCardLinkSend(card.scheduledServiceId, stamp, card.token)) {
      await releaseCardRequestSends({ stamp, cards: won });
      return { ok: false, error: CLAIMED };
    }
    won.push(card);
    // The claim stamps the VISIT; the request row is re-read under it
    // (pre-push Codex P1): a capture completed, a row rotated to another
    // token, or a text that went out between the seam's check and this
    // claim would otherwise ride a stale payment-adjacent link out under a
    // claim nobody finalizes.
    let row;
    try {
      row = await db('appointment_card_requests')
        .where({ scheduled_service_id: card.scheduledServiceId })
        .first('status', 'token', 'sent_at');
    } catch (err) {
      // A read that fails after the stamp landed: hand every claim back
      // before surfacing, or the visit sits claimed with nobody to finalize
      // it until the stale lease (GH Codex #3851 r3 P2).
      await releaseCardRequestSends({ stamp, cards: won });
      throw err;
    }
    if (!row || row.status !== 'pending' || row.sent_at || row.token !== card.token) {
      await releaseCardRequestSends({ stamp, cards: won });
      return { ok: false, error: row?.sent_at ? CLAIMED : 'This card request link is no longer live — remove it and insert a fresh one.' };
    }
  }
  return { ok: true, claim: { stamp, cards: won } };
}

async function releaseCardRequestSends(claim) {
  for (const { scheduledServiceId } of claim.cards) {
    await db('scheduled_services')
      .where({ id: scheduledServiceId, card_link_sent_at: claim.stamp })
      .update({ card_link_sent_at: null, updated_at: new Date() });
  }
}

async function markCardRequestSends(claim, { emailTwin = true } = {}) {
  const card = require('./appointment-card-request');
  let allMarked = true;
  // Every claimed visit finalizes on its own (GH Codex #3851 r1 P1): the
  // text already carried every link, so a marker that throws — or the
  // best-effort visit read for one email twin — must never leave a LATER
  // claim with neither sent_at nor a park, where the stale-claim lease
  // would let a later trigger text the same link again.
  for (const { scheduledServiceId } of claim.cards) {
    try {
      if (!await card.markCardLinkSendOutcome(scheduledServiceId, claim.stamp)) allMarked = false;
    } catch (err) {
      allMarked = false;
      logger.warn(`[composer-links] card request sent marker threw for visit ${scheduledServiceId}: ${err.message}`);
    }
  }
  if (!emailTwin) return allMarked;
  for (const { scheduledServiceId, token, planChoice } of claim.cards) {
    try {
      const visit = await db('scheduled_services')
        .where({ id: scheduledServiceId })
        .first('id', 'customer_id', 'service_type', 'scheduled_date');
      if (visit) card.startInvitationEmailLeg({ visit, secureUrl: `${publicPortalUrl()}/secure/${token}`, planChoice: !!planChoice });
    } catch (err) {
      logger.warn(`[composer-links] card request email twin did not start for visit ${scheduledServiceId}: ${err.message}`);
    }
  }
  return allMarked;
}

// The funnel's own copy-variant rule (requestCardForAppointment's SMS path:
// usedTemplateKey === PLAN_TEMPLATE_KEY): the plan-choice copy only when the
// link will open the plan picker for THIS request AND the variant template
// is active — else null, and the base copy stands. One rule for the inserted
// text and for the email twin's variant at the send (GH Codex #3851 r2 P1).
async function cardRequestPlanVariant(visitId, request, vars) {
  const card = require('./appointment-card-request');
  if (!await card.planInviteApplies(visitId, request || null)) return null;
  return card.renderTemplate({ first_name: 'there', service_type: 'service', date_line: '', cancel_fee_line: '', ...vars }, card.PLAN_TEMPLATE_KEY);
}

// ---------------------------------------------------------------------------
// Step 2 rows (Adam's rulings 2026-09-03): appointment page, card request,
// prep guide, latest service report, contract signing, payer statement.
// Every builder is MINT-ONLY — the operator's composer send is the only
// delivery — and each one is dark wherever its owning system's gate is off
// (the reason names the gate). The visit-anchored builders take the row the
// route already picked (soonestUpcomingVisit — the reschedule link's pick)
// so there is exactly one "next visit" definition across the sheet.
// ---------------------------------------------------------------------------

// Date-only columns (scheduled_date, service_date) read as their calendar
// day through the canonical helper — never via toISOString, which would
// shift an Eastern wall-clock timestamp a day (pre-push Codex P1).
const dateOnly = (value) => (value ? etCalendarDayOf(value) : null);

const NO_UPCOMING_VISIT = 'No upcoming appointment for this customer';

/**
 * Appointment page — delegates to appointment-link's builder (the one the
 * confirmation and 24h reminder texts use): reuses reschedule_token, one
 * short code per visit, mints nothing while GATE_APPOINTMENT_PAGE is off.
 */
async function buildAppointmentPageLink(visit) {
  if (!visit) return { url: null, line: '', reason: NO_UPCOMING_VISIT };
  if (process.env.GATE_APPOINTMENT_PAGE !== 'true') {
    return { url: null, line: '', reason: 'Appointment pages are switched off (GATE_APPOINTMENT_PAGE)' };
  }
  const { buildAppointmentLink } = require('./appointment-link');
  const { url, line } = await buildAppointmentLink(visit.id, { customerId: visit.customer_id });
  if (!url) return { url: null, line: '', reason: 'This appointment has no appointment link yet' };
  return {
    url,
    line,
    // Immediate sends only — the gate is re-read on /sms alone (r2 P1).
    immediateOnly: true,
    appointment: { id: visit.id, scheduledDate: dateOnly(visit.scheduled_date), serviceType: visit.service_type || null },
  };
}

// requestCardForAppointment's skip vocabulary, phrased for the composer.
// Unknown reasons stay visible (never pretend a link exists).
const CARD_REQUEST_SKIP_REASONS = {
  gate_off: 'Appointment card requests are switched off (APPOINTMENT_CARD_REQUEST)',
  visit_not_found: 'That appointment could not be found',
  no_customer: 'That appointment has no customer on it',
  visit_in_past: 'That appointment is in the past',
  unpriced_visit: 'This appointment has no price yet — price it before asking for a card',
  zero_price_visit: 'This appointment is $0 — nothing to secure with a card',
  template_inactive: 'The card request text is inactive in Templates — activate it before texting a card link',
  payer_billed: 'This customer bills to a third-party payer — no card request',
  payer_check_uncertain: 'Could not confirm who this customer bills to — try again in a moment',
  card_hold_lane: 'This appointment already holds a card through its estimate',
  hold_lookup_failed: 'Could not check the card-hold lane — try again in a moment',
  existing_customer: 'Card requests are for first-time customers only — this customer has completed history',
  existing_recurring_customer: 'Card requests are for first-time customers only — this customer is already on a plan',
  existing_plan_member: 'Card requests are for first-time customers only — this customer is already on a plan',
  saved_card_on_file: 'This customer already has a saved card. The office can secure this appointment with it',
  request_exists: 'A card request for this appointment was already completed',
  rodent_setup_staff_review: 'This rodent setup needs staff review before a card request',
  commercial_rodent_setup_staff_review: 'Commercial rodent setups are billed by staff — no card request',
  rodent_setup_undisclosed: 'This rodent setup has no disclosure yet — no card request',
};

function cardRequestSkipReason(reason) {
  const key = String(reason || '');
  if (CARD_REQUEST_SKIP_REASONS[key]) return CARD_REQUEST_SKIP_REASONS[key];
  if (key.startsWith('visit_not_live')) return 'This appointment is not confirmed yet — confirm it before asking for a card';
  return `Could not build a card request link (${key || 'unknown'})`;
}

/**
 * Card request (the "secure your appointment" /secure/:token visit lane) —
 * delegates to requestCardForAppointment with inline delivery: every gate
 * (env + template levers, priced visit, first-time customer, payer
 * exemption, hold-rail exclusion, saved-card auto-secure, dedup) stays in
 * that one entry point; nothing is texted. The inserted copy is the
 * reviewed secure_appointment_card SMS template rendered with the real
 * link (same rule as Auto Pay: never a second hand-written copy).
 * options.skipAutoSecure: a saved card is left alone, and no link is made.
 */
async function buildCardRequestLink(visit, options) {
  if (!visit) return { url: null, line: '', reason: NO_UPCOMING_VISIT };
  const card = require('./appointment-card-request');
  const result = await card.requestCardForAppointment({ scheduledServiceId: visit.id, trigger: 'admin', delivery: 'inline', ...options });
  if (result?.action === 'auto_secured') return { url: null, line: '', autoSecured: true };
  if (result?.action !== 'link_created' || !result.secureUrl) {
    return { url: null, line: '', reason: cardRequestSkipReason(result?.reason) };
  }
  const profile = await db('customers').where({ id: visit.customer_id }).first('first_name');
  const templateVars = {
    first_name: profile?.first_name || 'there',
    service_type: visit.service_type || 'service',
    date_line: card.dateLineFor(visit.scheduled_date),
    secure_link: result.secureUrl,
    // The funnel's own fee clause ('' on a recurring-plan visit).
    cancel_fee_line: result.cancelFeeLine || '',
  };
  // The base render is the live kill-switch check, exactly as in the
  // funnel; only then the plan-choice overlay, honoring the EXISTING
  // request's own selection (a reused /book link that already picked
  // prepay opens the prepay_selected page — the base "only charged after
  // service" copy is false there; GH Codex #3851 r2 P1).
  const base = await card.renderTemplate(templateVars);
  if (!base) return { url: null, line: '', reason: CARD_REQUEST_SKIP_REASONS.template_inactive };
  const request = await db('appointment_card_requests')
    .where({ token: result.secureUrl.slice(result.secureUrl.lastIndexOf('/') + 1) })
    .first('id', 'status', 'token', 'selected_plan', 'annual_prepay_term_id');
  const body = (await cardRequestPlanVariant(visit.id, request, templateVars)) || base;
  const { stripSmsUrlScheme } = require('./messaging/sms-link-policy');
  if (!String(body).includes(stripSmsUrlScheme(result.secureUrl))) {
    return { url: null, line: '', reason: 'The card request text in Templates has no {secure_link} placeholder — add it before texting a card link' };
  }
  return {
    url: result.secureUrl,
    line: `${String(body).replace(/\s*\n+\s*/g, ' ').trim()}\n\n`,
    standalone: true,
    // Immediate sends only — the delivery seam that consumes the one-text
    // claim runs on /sms alone (immediateOnlyLinkSendCheck is the server fence).
    immediateOnly: true,
    appointment: { id: visit.id, scheduledDate: dateOnly(visit.scheduled_date), serviceType: visit.service_type || null },
  };
}

/**
 * Prep guide — insert-only: mints (or reuses) the /prep/:token page for the
 * soonest upcoming visit of a prep-supported family on the recipient's OWN
 * row (the route passes the phone owner only — the page shows that
 * customer's name and address, and the /sms send requires the recipient to
 * own it), using the prep sender's own visit pick and token mint. The tracker's
 * prep_sent_at proof is NOT stamped: that marks a confirmed guide-email
 * delivery, and this text is the operator's own send. Raw URL — the prep
 * sender never shortens prep links either.
 */
// The composer's prep line. The send fence (checkPrepLinks) parses this
// exact shape back out of the body: the guide it NAMES must be the guide
// the page RENDERS.
const PREP_LINE_RE = /prep checklist for the upcoming (.+?) is here: (\S+)/gi;
function prepGuideLine(label, url) {
  return `Your prep checklist for the upcoming ${label} is here: ${url}\n\n`;
}

async function buildPrepGuideLink(customerIds, serviceId) {
  const { PREP_CONFIG, nextUpcomingVisit } = require('./prep-guide-sender');
  const { ensureServicePrepToken } = require('./project-email');
  // Soonest across families by date THEN arrival window (two same-day
  // visits of different families must not pick arbitrarily), id last.
  // A NULL window sorts LAST ('~' > any digit), as each family's SQL
  // orders it — a windowless same-day visit must not beat a timed one
  // (GH Codex #3844 r12 P2).
  const sortKey = (v) => `${dateOnly(v.scheduled_date)} ${v.window_start ? String(v.window_start).padStart(8, '0') : '~'} ${v.id}`;
  let pick = null;
  for (const [pestType, config] of Object.entries(PREP_CONFIG)) {
    // A standalone guide (sprinkler_timer) hangs on no visit and carries no
    // service family — nothing for this scan to find (GH Codex #3953 r1 P1).
    if (config.guide) continue;
    const visit = await nextUpcomingVisit(customerIds, config.serviceKeywords[0]);
    if (!visit) continue;
    if (!pick || sortKey(visit) < sortKey(pick.visit)) pick = { visit, config, pestType };
  }
  if (!pick) {
    return { url: null, line: '', reason: 'No upcoming visit of a prep-guide service on this account' };
  }
  // The stop menu names ONE visit (owner 2026-12-03): no visit named, or the pick is that visit. Else refuse
  // before ensureServicePrepToken below writes a token, and name the guide that is next instead.
  if (![undefined, pick.visit.id].includes(serviceId)) {
    const day = formatETDayDate(parseETDateTime(`${dateOnly(pick.visit.scheduled_date)}T12:00`));
    return { url: null, line: '', reason: `This visit has no prep guide to send. The next one is the ${pick.config.label} guide for ${day}.` };
  }
  let { config, pestType } = pick;
  const { visit } = pick;
  // ensureServicePrepToken deliberately keeps an existing token's stored
  // prep_template_key (it is what the last DELIVERED guide rendered), so
  // the page shows the STORED guide, not the keyword-inferred one. Label
  // the text with the guide the link will actually open, or refuse when
  // the stored key is one the composer cannot name (pre-push Codex P1).
  if (visit.prep_template_key && visit.prep_template_key !== config.emailTemplateKey) {
    const stored = Object.entries(PREP_CONFIG).find(([, c]) => c.emailTemplateKey === visit.prep_template_key);
    if (!stored) {
      return { url: null, line: '', reason: 'This appointment\'s prep page is set to a guide the composer cannot name — send it from Send prep guide instead' };
    }
    [pestType, config] = stored;
  }
  // The page 404s past prep_expires_at and the mint would hand back the
  // same expired token — refuse rather than insert a dead link.
  if (visit.prep_expires_at && new Date(visit.prep_expires_at).getTime() <= Date.now()) {
    return { url: null, line: '', reason: 'The prep guide link for this appointment has expired' };
  }
  // prep-public renders the guide from the template's ACTIVE version and
  // 404s without one (renderGuideForSource) — a deactivated guide would
  // mint a link that cannot render (GH Codex #3844 r1 P1). Same predicate.
  const loaded = await require('./email-template-library').loadTemplateByKey(config.emailTemplateKey);
  if (!loaded?.activeVersion) {
    return { url: null, line: '', reason: `The ${config.label} prep guide has no active version in Email Templates — activate it before texting a prep link` };
  }
  const token = await ensureServicePrepToken(visit.id, config.emailTemplateKey);
  // The mint is not locked against a concurrent manual send or automation
  // claiming this unkeyed visit for ANOTHER guide: the losing mint still
  // returns the winning token, whose page renders that other guide. Re-read
  // the key the row actually carries and name THAT guide in the line — or
  // refuse when it is one the composer cannot name (GH Codex #3856 r27 P0).
  const keyed = await db('scheduled_services').where({ id: visit.id }).first('prep_template_key');
  if (keyed?.prep_template_key && keyed.prep_template_key !== config.emailTemplateKey) {
    const stored = Object.entries(PREP_CONFIG).find(([, c]) => c.emailTemplateKey === keyed.prep_template_key);
    if (!stored) {
      return { url: null, line: '', reason: 'This appointment\'s prep page is set to a guide the composer cannot name — send it from Send prep guide instead' };
    }
    [pestType, config] = stored;
  }
  const url = `${publicPortalUrl()}/prep/${token}`;
  return {
    url,
    line: prepGuideLine(config.label, url),
    // Immediate sends only — /sms binds the page to the recipient.
    immediateOnly: true,
    prep: { pestType, label: config.label, scheduledDate: dateOnly(visit.scheduled_date) },
    expiresAt: visit.prep_expires_at || null,
  };
}

/**
 * Latest service report — the newest completed visit that already carries
 * a public report token. Never mints: a completed record with no token is
 * one whose typed delivery was disabled (admin-dispatch mints on closeout
 * only while the mode is not 'disabled'), and an internal_only/disabled
 * typed report 404s publicly, so those are skipped too (reports-public's
 * own predicate). Short-wrapped with the closeout text's idiom.
 */
// The React report page reads /:token/data, which answers only for
// service_report_v1 records — a legacy-template row with a token would
// insert a link that 404s (pre-push Codex P1). Shared with the send seam.
const PUBLIC_REPORT_WHERE = { status: 'completed', report_template_version: 'service_report_v1' };

// The one report the link opens: the newest the public page serves. Also read by message-trail.js.
async function latestPublicReport(customerIds) {
  const { suppressedTypedReport } = require('../routes/reports-public');
  const PAGE = 15;
  let record = null;
  for (let offset = 0; ; offset += PAGE) {
    const rows = await db('service_records')
      .whereIn('customer_id', customerIds)
      .where(PUBLIC_REPORT_WHERE)
      .whereNotNull('report_view_token')
      // Unique tie-breaker last: bulk/backfilled records share a service_date
      // AND created_at, and OFFSET pages over a tie have no stable order
      // without it (GH Codex #3844 r6 P2).
      .orderBy([{ column: 'service_date', order: 'desc' }, { column: 'created_at', order: 'desc' }, { column: 'id', order: 'desc' }])
      .offset(offset)
      .limit(PAGE);
    record = rows.find((row) => !suppressedTypedReport(row)) || null;
    if (record || rows.length < PAGE) break;
  }
  return record;
}

async function buildServiceReportLink(customerIds) {
  const record = await latestPublicReport(customerIds);
  if (!record) return { url: null, line: '', reason: 'No service report on this account yet' };
  const url = await shortenOrPassthrough(`${publicPortalUrl()}/report/${record.report_view_token}`, {
    kind: 'service_report',
    entityType: 'service_records',
    entityId: record.id,
    customerId: record.customer_id,
    channel: 'sms',
    purpose: 'composer_insert',
    codePrefix: 'report',
  });
  return {
    url,
    line: `Here is your latest service report: ${url}\n\n`,
    // Immediate sends only — /sms binds the report to the recipient's account.
    immediateOnly: true,
    report: { id: record.id, serviceDate: dateOnly(record.service_date), serviceType: record.service_type || null },
  };
}

// A contract a signing link can still be minted for — the share-link
// route's own status allow-list (expired only re-opens for document
// requests, which re-issue on a fresh window).
const CONTRACT_LINKABLE_STATUSES = ['draft', 'sent', 'viewed'];

// The customer_contracts columns the marketing-guide predicate reads (plus
// the template id its joined columns come from).
const CONTRACT_GUIDE_COLUMNS = ['contract_type', 'document_template_id', 'document_render_summary', 'requires_signature_snapshot'];
const THIRD_PARTY_CONTRACT_REFUSAL = 'Third-party contracts are email-only — send them from the Contracts page instead of customer SMS.';

// payment_method_id feeds the public sign handler's eligibility re-read
// (unsignableContractReason, the share-link writer's — GH Codex #3851 r2 P2).
const CONTRACT_SIGN_COLUMNS = ['payment_method_id', 'recipient_type'];

async function unsignableContractRefusal(contract) {
  const reason = await require('../routes/admin-contracts').unsignableContractReason(contract);
  return reason ? refuseSend(reason) : null;
}
const MARKETING_GUIDE_REFUSAL = 'This is a customer guide — it goes out from Document Templates (marketing opt-in and opt-out footer), never the composer. Remove the link before sending.';

/**
 * A marketing customer guide (a bulk product-safety send, or a marketing
 * customer_guide template needing no signature) is the Document Templates
 * delivery's alone: the seasonal_tips opt-in, the marketing_seasonal policy
 * and the opt-out footer live there (document-contract-delivery.js). The
 * composer sends conversationally, so the contract row never picks one and
 * the send seam refuses one however it got into the body (GH Codex #3844
 * r4 P1). The delivery's own predicate, fed the template columns it joins.
 */
async function isMarketingGuideContract(row) {
  if (!row || row.contract_type !== 'document_template') return false;
  const template = row.document_template_id
    ? await db('document_templates').where({ id: row.document_template_id }).first('category', 'document_type', 'requires_signature')
    : null;
  return require('./document-contract-delivery').isMarketingCustomerGuide({
    ...row,
    document_template_category: template?.category ?? null,
    document_template_document_type: template?.document_type ?? null,
    document_template_requires_signature: template?.requires_signature ?? null,
  });
}

/**
 * Contract signing link — the phone-owning customer's newest contract
 * still awaiting a signature (the route passes that ONE row, never account
 * siblings — a signable bearer follows the document delivery's own
 * recipient rule). The insert mints the token IN MEMORY and writes nothing:
 * a bearer nobody can use exists only once the /sms send ACTIVATES it
 * (bearerLinkSendCheck → activatePreparedShareLinks, the composer naming
 * the contract and the token proving it was minted here for it — an HMAC
 * over the contract id, a per-insert nonce and a 12-hour expiry,
 * composer-contract-token.js),
 * which writes the hash with status sent and a window
 * opened from the send — the document delivery's prepare → activate →
 * send shape, spread across the insert and the send (GH Codex #3844 r3 P1
 * + pre-push P0: nothing is publicly live before delivery, an abandoned
 * insert leaves nothing behind). A link the customer may still hold
 * (delivered, window open) refuses here as a courtesy and again under the
 * row lock at the send — never rotated (pre-push Codex P0); re-sending a
 * live link stays the Contracts page's deliberate action. The recipient-
 * phone trust the document delivery enforces (SMS_RECIPIENT_UNTRUSTED)
 * already holds: /customer-link only resolves a customer whose phone is
 * the recipient, and the send re-checks ownership. Marketing customer
 * guides are skipped — never the composer's to send (isMarketingGuideContract).
 */
async function buildContractSigningLink(customerIds) {
  const PAGE = 15;
  let row = null;
  for (let offset = 0; ; offset += PAGE) {
    const rows = await db('customer_contracts')
      .whereIn('customer_id', customerIds)
      .where((qb) => qb
        .whereIn('status', CONTRACT_LINKABLE_STATUSES)
        .orWhere({ status: 'expired', contract_type: 'document_template' }))
      // A unique final key: bulk-created document requests share created_at,
      // and an OFFSET page over a non-unique order may repeat and skip rows
      // (GH Codex #3851 r3 P2).
      .orderBy([{ column: 'created_at', order: 'desc' }, { column: 'id', order: 'desc' }])
      .offset(offset)
      .limit(PAGE);
    for (const candidate of rows) {
      if (require('../config/contract-third-party').isNonCustomerContract(candidate)) continue;
      if (!(await isMarketingGuideContract(candidate))) { row = candidate; break; }
    }
    if (row || rows.length < PAGE) break;
  }
  if (!row) return { url: null, line: '', reason: 'No contract awaiting signature on this account' };
  const title = String(row.title || '').trim() || 'agreement';
  if (require('../routes/admin-contracts').deliveredLiveShareLink(row)) {
    return {
      url: null,
      line: '',
      reason: `A signing link for ${title} was already sent and is still live — the customer can use it, or resend it from the Contracts page`,
    };
  }
  // Server-minted, contract-bound, short-lived (composer-contract-token.js):
  // the send proves the token is this insert's before it writes the hash —
  // the caller can never choose the bearer (pre-push Codex P0).
  const token = require('../utils/composer-contract-token').mintComposerContractToken(row.id);
  if (!token) return { url: null, line: '', reason: 'Contract signing links are not configured on this server (no signing secret)' };
  const { publicContractUrl, documentRequiresSignature } = require('./contracts');
  const url = publicContractUrl(token);
  // A document request whose template needs no signature is review-only —
  // the text must not ask for one (pre-push Codex P1). contracts.js's own
  // predicate: the creation-time snapshot, defaulting to signature required.
  const needsSignature = documentRequiresSignature(row);
  return {
    url,
    line: `Please review${needsSignature ? ' and sign' : ''} your ${title} here: ${url}\n\n`,
    // Immediate sends only — /sms is the one path that activates the link
    // (immediateOnlyLinkSendCheck is the server fence).
    immediateOnly: true,
    contract: { id: row.id, title, requiresSignature: needsSignature },
  };
}

// Receipts are records, not actions: /receipt/:token reuses the permanent
// invoice token with no TTL (receipt-v2.js). The viewer renders a receipt
// for exactly two invoice statuses — 'paid', and 'refunded' (the PDF route's
// own allow-list; a partial refund is a derived state of a 'paid' row). A
// 'prepaid' close-out renders as "Payment not completed" and its PDF 409s
// (pre-push Codex P1), an in-flight ACH ('processing') has no receipt yet,
// and an open invoice is the pay link's business (buildPayBalanceLink).
const RECEIPT_INVOICE_STATUSES = ['paid', 'refunded'];

/**
 * Receipt link — the account's most recently settled SELF-PAY invoice (a
 * household shares its bills, like the pay link). A third-party payer-billed
 * invoice (payer_id) is the payer's AP inbox's alone: its receipt shows the
 * payer's billing address, AP email and payment method, and receipt delivery
 * already suppresses the homeowner text for it (pre-push Codex P0) — never
 * selected here. Receipts the lifecycle already texted only. Raw permanent
 * URL, nothing minted.
 */
// When the invoice settled — the PAYMENT event, from the linked payment the
// receipt viewer renders: the refund webhook NULLs paid_at on a full refund,
// so the row's own stamps alone misorder a refunded invoice against a
// later-created one paid earlier (GH Codex #3893 r7 P2). Nothing durable
// records the refund itself (payments.refunded_at is never written —
// pnl-report.js — and updated_at moves on unrelated edits), and a receipt
// documents the payment that occurred, so a refund does not make it newer
// (r9 P2).
function receiptSettledAt(invoice, payment) {
  return new Date(invoice.paid_at || payment.created_at || invoice.created_at || 0).getTime();
}

// Receipt texts carry their own consent — the payment_receipt /
// payment_confirmation_sms toggles, the payment_receipt_channel email-only
// preference, STOP and the suppression list — which InvoiceService.sendReceipt
// runs through the messaging policy, while the composer's /sms dispatches
// as 'conversational'. receipt_sent_at is stamped after an email-only
// delivery too, so it proves nothing about texts. Same validators, same
// policy, same input shape (hasEmailLeg: the receipt path pairs an email),
// evaluated before the link is offered (GH Codex #3893 r9 P1).
const RECEIPT_TEXT_BLOCKED_COPY = {
  CHANNEL_EMAIL_ONLY: 'This customer receives receipts by email only',
  PURPOSE_OPTED_OUT: 'This customer has opted out of receipt texts',
};
async function receiptTextBlockedReason(customerId) {
  const { PURPOSE_POLICY } = require('./messaging/policy');
  const { loadContactState, checkConsentForPurpose } = require('./messaging/validators/consent');
  const { loadSuppressionState, checkSuppression } = require('./messaging/validators/suppression');
  let contactState = await loadContactState({ customerId });
  const input = { customerId, to: contactState.customer?.phone || null, channel: 'sms', audience: 'customer', purpose: 'payment_receipt', hasEmailLeg: true };
  contactState = await loadSuppressionState(input, contactState);
  for (const check of [checkSuppression, checkConsentForPurpose]) {
    const result = await check(input, PURPOSE_POLICY.payment_receipt, contactState);
    if (!result.ok) return RECEIPT_TEXT_BLOCKED_COPY[result.code] || 'This customer cannot receive receipt texts';
  }
  return null;
}

async function buildReceiptLink(customerIds, recipientId = null) {
  if (!require('../config/feature-gates').isEnabled('composerReceiptLinks')) {
    return { url: null, line: '', reason: 'Receipt Quick Links are not enabled' };
  }
  const rows = await db('invoices')
    .whereIn('customer_id', customerIds)
    .whereIn('status', RECEIPT_INVOICE_STATUSES)
    .whereNull('payer_id')
    .whereNotNull('token')
    // A re-share only — first receipt delivery is InvoiceService.sendReceipt's.
    .whereNotNull('receipt_sms_sent_at')
    // Every texted receipt on the account, not a window: a fully refunded
    // invoice's paid_at is cleared, so the row alone under-orders it and a
    // cap here could drop the true newest settlement before the pick below
    // can see its payment (r10 P2). Paid rows carry their own event.
    .orderByRaw('COALESCE(paid_at, created_at) DESC, id DESC')
    .select('id', 'customer_id', 'token', 'invoice_number', 'status', 'total', 'paid_at', 'created_at', 'stripe_payment_intent_id', 'stripe_charge_id');
  // The receipt route's own payment resolution (metadata, PI / charge id,
  // manual-payment description) where the row cannot date itself: a
  // refunded invoice whose refund record cannot be resolved has no receipt
  // — its PDF answers 409 rather than render a 'paid' receipt for a
  // refunded invoice — so it is skipped, not sent, and cannot shadow an
  // older valid one (r7 P2).
  const { loadPaymentForInvoice } = require('./receipt-payment');
  let invoice = null;
  let settledAt = -Infinity;
  for (const row of rows) {
    const payment = row.status === 'refunded' || !row.paid_at
      ? await loadPaymentForInvoice(row.id, row.customer_id, {
        stripePaymentIntentId: row.stripe_payment_intent_id,
        stripeChargeId: row.stripe_charge_id,
        invoiceNumber: row.invoice_number,
      })
      : null;
    if (row.status === 'refunded' && !payment) continue;
    const at = receiptSettledAt(row, payment || {});
    if (at > settledAt) { invoice = row; settledAt = at; }
  }
  if (!invoice) return { url: null, line: '', reason: 'No previously texted receipt is available on this account' };
  // The RECIPIENT's consent, not the invoice owner's — a household shares
  // its bills, and the text goes to the phone's resolved owner (pre-push
  // Codex P1 on r9); a direct call without one falls to the owner.
  const blocked = await receiptTextBlockedReason(recipientId || invoice.customer_id);
  if (blocked) return { url: null, line: '', reason: blocked };
  const url = `${publicPortalUrl()}/receipt/${invoice.token}`;
  const number = invoice.invoice_number ? `invoice ${invoice.invoice_number}` : 'your payment';
  return {
    url,
    line: `Here is your receipt for ${number}: ${url}\n\n`,
    // Immediate sends only — the send seam re-checks the recipient's
    // receipt-text consent, and scheduled / draft dispatch does not run it.
    immediateOnly: true,
    receipt: { id: invoice.id, invoiceNumber: invoice.invoice_number || null, status: invoice.status, total: Number(invoice.total) || 0, paidAt: dateOnly(invoice.paid_at) },
  };
}

// Reports that have been issued: the same status set project-report-links
// numbers vanity paths over — AND delivery evidence: completing a project-
// backed visit mints report_token and closes the project even when the
// report was never sent (project-completion.js report_not_sent), and the
// public viewer has no status gate past the token, so a closed row alone is
// not an issued report; the project send flow stamps sent_at (GH Codex
// #3893 r3 P1).
// Owner ruling (2026-09-05, GH Codex #3893 r17): the project report takes
// the SERVICE REPORT's bar, not the price notice's. The report email is the
// delivery; a composer text of the same public page is a deliberate
// operator re-share, exactly as a service report link is — so no per-leg
// SMS evidence is required (the r15–r17 rounds each narrowed "was it
// texted" and each opened the next gap: email-only stamps, queued
// after-hours texts, kill-switch sentinels). A migrated 'legacy_sent'
// delivery stays out (owner ruling, same day): its delivery_status is its
// only issuance record, and the send claim below must never overwrite it.
const PROJECT_REPORT_STATUSES = ['sent', 'closed'];
const PROJECT_REPORT_LEGACY_DELIVERY = 'legacy_sent';
const PROJECT_REPORT_NOT_LEGACY_SQL = "delivery_status IS DISTINCT FROM 'legacy_sent'";
const issuedProjectReport = (project) => Boolean(project)
  && PROJECT_REPORT_STATUSES.includes(String(project.status || ''))
  && Boolean(project.sent_at)
  && project.delivery_status !== PROJECT_REPORT_LEGACY_DELIVERY;
// The columns the eligibility predicates read — never `*`: projects carries
// multi-MB blobs (wdo_signature, property_profile, wdo_history) that the
// list route also skips, and a Quick Link scan may touch 15 rows (r16 P2).
const PROJECT_REPORT_LINK_COLUMNS = ['id', 'customer_id', 'status', 'sent_at', 'delivery_status', 'report_token'];
// What the line and toast read for the ONE chosen project: the title scrub
// (projectTitle — findings' and archived filings' recorded fees) and the
// vanity path (report_token, customer_id, id).
const PROJECT_REPORT_TITLE_COLUMNS = ['id', 'customer_id', 'title', 'project_type', 'project_date', 'report_token', 'findings', 'wdo_sent_filings'];

/**
 * The project send flow's duplicate-delivery claim (admin-projects /send):
 * a resend of an issued report holds delivery_status 'sending' — status and
 * sent_at unchanged — for its provider window, and treats a claim older
 * than ten minutes as a crashed send it may take over. A composer text of
 * the report link is the duplicate that claim exists to stop, and a
 * read-only look at 'sending' cannot close the check-to-dispatch race (GH
 * Codex #3893 r10 + r11 P1) — so the composer send takes the SAME claim,
 * exactly as it takes the card request claim:
 *   claimProjectReportSends — BEFORE dispatch: the flow's own conditional
 *     UPDATE (not 'sending', or a stale claim), keyed to the delivery state
 *     the seam saw so the hand-back is exact; a lost claim means the flow
 *     is sending right now (or the state moved) — every claim this call won
 *     is handed back and the send refuses.
 *   releaseProjectReportSends — after the provider answered, sent or not:
 *     the composer's text is a re-share, not a delivery, so the row's
 *     delivery state is restored, token-guarded (only THIS claim is
 *     cleared). A stale claim taken over restores to 'failed', as the flow
 *     itself normalizes a crashed send.
 * A migrated 'legacy_sent' row never reaches here (issuedProjectReport
 * excludes it), so its delivery_status — its only issuance evidence — is
 * never overwritten by a claim.
 */
async function claimProjectReportSends(projectReports) {
  const crypto = require('crypto');
  const won = [];
  const CLAIMED = 'This project report is being re-sent right now — give it a moment, then send again.';
  // One claim per project: the same report linked twice (vanity and full
  // form, or a repeated URL) is one send, and a second claim against the
  // state the first replaced would refuse a message with no competitor
  // (pre-push Codex P1).
  const unique = [...new Map(projectReports.map((p) => [p.id, p])).values()];
  for (const { id, deliveryStatus } of unique) {
    const token = crypto.randomBytes(12).toString('hex');
    const seenSending = deliveryStatus === 'sending';
    const q = db('projects').where({ id });
    if (seenSending) q.whereRaw("delivery_status = 'sending' AND updated_at < now() - interval '10 minutes'");
    else if (deliveryStatus == null) q.whereNull('delivery_status');
    else q.where({ delivery_status: deliveryStatus });
    let claimed;
    try {
      claimed = await q.update({ delivery_status: 'sending', delivery_claim_token: token, updated_at: db.fn.now() });
    } catch (err) {
      await releaseProjectReportSends({ projects: won });
      throw err;
    }
    if (!claimed) {
      await releaseProjectReportSends({ projects: won });
      return { ok: false, error: CLAIMED };
    }
    won.push({ id, token, previousStatus: seenSending ? 'failed' : deliveryStatus });
  }
  return { ok: true, claim: { projects: won } };
}

async function releaseProjectReportSends(claim) {
  for (const { id, token, previousStatus } of claim.projects) {
    await db('projects')
      .where({ id, delivery_status: 'sending', delivery_claim_token: token })
      .update({ delivery_status: previousStatus, delivery_claim_token: null, updated_at: db.fn.now() });
  }
}

// The project a public report segment opens, exactly as the viewer resolves
// it (reports-public loadProjectForReport): a full token matches its row; a
// vanity prefix must match exactly one.
async function linkableProjectReport(lookup) {
  if (lookup.type === 'full') return db('projects').where({ report_token: lookup.value }).first(...PROJECT_REPORT_LINK_COLUMNS);
  const rows = await db('projects').select(PROJECT_REPORT_LINK_COLUMNS).where('report_token', 'like', `${lookup.value}%`).limit(2);
  return rows.length === 1 ? rows[0] : null;
}

/**
 * Project report link — the account's newest issued project report (WDO /
 * specialty; a household shares them like service reports). The
 * vanity path the report emails use (projectReportPathForProject); the
 * token is the project's permanent report_token, nothing minted.
 */
async function buildProjectReportLink(customerIds) {
  // The eligibility scan carries only what the pick needs; the chosen
  // project's title fields are loaded once below (r16 P2).
  const pick = await db('projects')
    .select('id', 'customer_id')
    .whereIn('customer_id', customerIds)
    .whereIn('status', PROJECT_REPORT_STATUSES)
    .whereNotNull('sent_at')
    .whereRaw(PROJECT_REPORT_NOT_LEGACY_SQL)
    .whereNotNull('report_token')
    // Newest issued first; ties by creation — projects.id is a random
    // UUID, not a chronological key (r8 P2).
    .orderByRaw('sent_at DESC, created_at DESC, id DESC')
    .first();
  if (!pick) return { url: null, line: '', reason: 'No project report on this account yet' };
  const project = await db('projects').where({ id: pick.id }).first(...PROJECT_REPORT_TITLE_COLUMNS);
  if (!project) return { url: null, line: '', reason: 'No project report on this account yet' };
  const customer = await db('customers').where({ id: project.customer_id }).first('first_name', 'last_name');
  const path = await require('./project-report-links').projectReportPathForProject(db, project, customer || {});
  if (!path) return { url: null, line: '', reason: 'No project report on this account yet' };
  const url = `${publicPortalUrl()}${path}`;
  // The email path's own customer-facing title: a legacy or deploy-window
  // title can carry the inspection fee literally or as a bare amount, and
  // projectTitle runs the same type-gated cue + recorded-amount scrub the
  // public /data headline does (GH Codex #3893 r4 P1). Reads findings.
  const title = require('./project-email').projectTitle(project);
  return {
    url,
    line: `Here is your ${title} report: ${url}\n\n`,
    // Immediate sends only — /sms binds the report to the recipient's
    // account.
    immediateOnly: true,
    projectReport: { id: project.id, title, projectType: project.project_type || null, projectDate: dateOnly(project.project_date) },
  };
}

/**
 * Payer statement pay link — FAIL CLOSED on identity: a statement covers
 * the bill-to's whole book and its pay page charges the PAYER's Stripe
 * customer, so the link only ever goes to the payer's own AP phone. The
 * recipient is resolved as a PAYER, not a customer (GH Codex #3844 r2 P1 —
 * the AP phone is normally no customer's phone at all): every active payer
 * whose AP phone is the number, newest payable statement (finalized/sent/
 * viewed — the settle module's own status set) across all of them. A
 * homeowner's number never qualifies. Raw URL, same as the follow-up emails.
 */
async function buildStatementLink(recipientLast10) {
  if (!require('../config/feature-gates').isEnabled('payerStatements')) {
    return { url: null, line: '', reason: 'Payer statements are switched off (GATE_PAYER_STATEMENTS)' };
  }
  if (!/^\d{10}$/.test(String(recipientLast10 || ''))) {
    return { url: null, line: '', reason: 'Enter a full 10-digit phone number first' };
  }
  const matching = await db('payers')
    .where({ active: true })
    .whereRaw("right(regexp_replace(COALESCE(ap_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [recipientLast10])
    .select('id', 'display_name');
  if (!matching.length) {
    return { url: null, line: '', reason: "This number is not a payer's AP phone on file — statement links go to the bill-to contact only" };
  }
  // Payability filtered in SQL (the settle module's own status set), so an
  // older payable statement behind a run of paid ones is still found.
  const { PAYABLE_STATEMENT_STATUSES } = require('./payer-statement-settle');
  const stmt = await db('payer_statements')
    .whereIn('payer_id', matching.map((p) => p.id))
    .whereIn('status', [...PAYABLE_STATEMENT_STATUSES])
    .whereNotNull('token')
    .orderBy('created_at', 'desc')
    .first();
  const names = matching.map((p) => p.display_name).join(' / ');
  if (!stmt) return { url: null, line: '', reason: `No payable statement for ${names}` };
  const payer = matching.find((p) => String(p.id) === String(stmt.payer_id)) || matching[0];
  const url = `${publicPortalUrl()}/pay/statement/${stmt.token}`;
  const number = `S-${stmt.id}`;
  return {
    url,
    line: `You can view and pay statement ${number} securely here: ${url}\n\n`,
    // Immediate sends only — payability + the gate are re-checked on /sms alone.
    immediateOnly: true,
    statement: { id: stmt.id, number, total: Number(stmt.total) || 0, payerName: payer.display_name },
  };
}

// Every VISIT a message body links to, resolved SERVER-SIDE from the text itself (street-level address hold:
// no client-supplied metadata is trusted or required, so a pasted link, a restored draft, a scheduled replay
// and an old composer tab are all judged the same). Five visit-keyed bearer shapes, each in its long form and
// its /l/<code> short form (expandedView resolves the wrapper to its target; appointment short rows carry the
// token themselves):
//   /reschedule/<scheduled_services.reschedule_token>     (the reschedule link)
//   /appointment/<scheduled_services.reschedule_token>    (the appointment page — the same token column)
//   /track/<scheduled_services.track_view_token>          (the tracking link)
//   /prep/<scheduled_services.prep_token>                 (a visit's prep page)
//   /secure/<appointment_card_requests.token>             (a visit-lane card request -> its scheduled_service_id)
// Each run is judged by the same canonical host / path parse the bearer fences use (an owned host, https or
// plain http, trailing slash tolerated). A body with no such link answers [] without a database read beyond
// the short-code lookups expandedView already does for /l/ wrappers. Returns [{ id, status, rescheduleLink }];
// rescheduleLink is true when the visit was reached through a /reschedule/ link (the one whose click-time
// status gate the stale-link check below reuses). THROWS on a lookup error — the caller fails closed.
const RESCHEDULE_PATH_RE = /^\/reschedule\/([A-Za-z0-9_-]{16,})$/i;
const TRACK_PATH_RE = /^\/track\/([A-Za-z0-9_-]{16,})$/i;
const PREP_PATH_RE = /^\/prep\/([A-Za-z0-9_-]{16,})$/i;
async function visitsLinkedInBody(body) {
  const text = String(body || '');
  if (!text) return [];
  const runs = await expandedRuns(text);
  const hosts = ownedPortalHosts();
  const tokensFor = (fragment, pathRe) => [...new Set(linkRuns(runs, fragment)
    .map((run) => canonicalPortalToken(run, hosts, pathRe, ANY_SCHEME)).filter(Boolean))];
  const reschedule = tokensFor(/\/reschedule\//i, RESCHEDULE_PATH_RE);
  const appointment = tokensFor(/\/appointment\//i, APPOINTMENT_TOKEN_RE);
  const track = tokensFor(/\/track\//i, TRACK_PATH_RE);
  const prep = tokensFor(/\/prep\//i, PREP_PATH_RE);
  const secure = tokensFor(/\/secure\//i, SECURE_PATH_RE);
  // Appointment short links keep their wrapper (expandedView): the short row carries the page's token.
  for (const row of await shortCodeRows(runs, ANY_SCHEME)) {
    if (row.kind === 'appointment' && row.token) appointment.push(row.token);
  }
  const rescheduleKeyed = [...new Set([...reschedule, ...appointment])];
  if (!rescheduleKeyed.length && !track.length && !prep.length && !secure.length) return [];
  const found = new Map();
  if (rescheduleKeyed.length || track.length || prep.length) {
    const visitRows = await db('scheduled_services')
      .where((q) => {
        if (rescheduleKeyed.length) q.orWhereIn('reschedule_token', rescheduleKeyed);
        if (track.length) q.orWhereIn('track_view_token', track);
        if (prep.length) q.orWhereIn('prep_token', prep);
      })
      .select('id', 'status', 'reschedule_token');
    for (const r of visitRows) {
      found.set(String(r.id), { id: String(r.id), status: r.status, rescheduleLink: reschedule.includes(r.reschedule_token) });
    }
  }
  if (secure.length) {
    const cards = await db('appointment_card_requests').whereIn('token', secure).where({ kind: 'visit' }).select('scheduled_service_id');
    for (const c of cards) {
      if (c.scheduled_service_id && !found.has(String(c.scheduled_service_id))) {
        found.set(String(c.scheduled_service_id), { id: String(c.scheduled_service_id), status: null, rescheduleLink: false });
      }
    }
  }
  return [...found.values()];
}

module.exports = {
  visitsLinkedInBody,
  ownedPortalLinkSpans,
  ownedPortalHosts,
  OPEN_ESTIMATE_STATUSES,
  REVIEW_GATE_REASONS,
  buildReviewRequestLink,
  buildPayBalanceLink,
  buildLatestEstimateLink,
  findLatestOpenEstimate,
  findLatestOpenEstimateForLead,
  buildLeadEstimateLink,
  mintEstimateLink,
  resolveConfirmationEstimate,
  appendEstimateAcceptLine,
  buildReferralLink,
  buildConsultationLink,
  AUTOPAY_SKIP_REASONS,
  buildAutopaySetupLink,
  autopayLinkSendCheck,
  immediateOnlyLinkSendCheck,
  bearerLinkSendCheck,
  composerOnlyLinkPresence,
  linkOwnersInBody,
  nestedOwnedLinkRuns,
  linkTextUnstable,
  wrappedOwnedLinkIn,
  checkConsultationLinkSend,
  bodyCarriesConsultationLink,
  consultationLinkRows,
  markStatementsSent,
  markPrepGuidesSent,
  recheckPrepLinks,
  claimCardRequestSends,
  releaseCardRequestSends,
  markCardRequestSends,
  claimProjectReportSends,
  releaseProjectReportSends,
  buildAppointmentPageLink,
  CARD_REQUEST_SKIP_REASONS,
  buildCardRequestLink,
  buildPrepGuideLink,
  buildServiceReportLink,
  latestPublicReport,
  buildContractSigningLink,
  buildStatementLink,
  buildReceiptLink,
  buildProjectReportLink,
};
