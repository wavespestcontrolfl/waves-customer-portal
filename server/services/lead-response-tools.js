/**
 * Lead Response Agent — Tool Executor
 * Maps each tool call to existing lead/customer services.
 */

const db = require('../models/db');
const { randomUUID } = require('node:crypto');
const logger = require('./logger');
const { shortenOrPassthrough } = require('./short-url');
const { estimateDeliverableUnderGate } = require('./pricing-authority-gate');
const {
  blockIfAutomatedEstimateDuplicate,
  withAutomatedEstimatePhoneLock,
} = require('./estimate-automation-duplicates');

const { phoneMatchDigits } = require('../utils/phone');
const { lockCustomerComms, withSmsConsentLock } = require('../utils/customer-comms-lock');

const { stripTrailingSignature } = require('./messaging/sms-signoff');
const PRE_CONTACT_LEAD_STATUSES = ['new', 'pending', 'started'];
// Two-segment ceiling for the agent's text, STOP line included (policy.js
// maxSegments for customer SMS; the send pipeline itself only advises).
const LEAD_RESPONSE_MAX_SEGMENTS = 2;

// The same body normalization sendCustomerMessage applies to lead SMS before
// audit and dispatch (URL scheme stripped, typographic punctuation to GSM),
// so what the agent gets back and what the report saves match what Twilio
// received.
function asSentSmsText(text) {
  if (!text) return text;
  const { stripSmsUrlScheme } = require('./messaging/sms-link-policy');
  const { normalizeGsmPunctuation } = require('./messaging/gsm-normalize');
  return normalizeGsmPunctuation(stripSmsUrlScheme(text));
}

const {
  checkExistingEstimatesForLead,
  verifyLeadSmsQuotedPrices,
} = require('./lead-estimate-pricing');

async function verifyLeadSmsHandoff({ input, context, customer, preflightPriceCheck, message, trx, dispatch }) {
  const { hasRecentVoicemailText } = require('./lead-auto-reply');
  const current = await resolveLeadSubject(input, context, trx, 'send');
  if (current.error || current.customer.phone !== customer.phone) {
    return { ok: false, code: 'LEAD_SUBJECT_CHANGED', reason: 'Assigned lead or contact changed before dispatch' };
  }
  if (await hasRecentVoicemailText(customer.phone, trx)) {
    return { ok: false, code: 'RECENT_VOICEMAIL_TEXT', reason: 'Voicemail text-back already sent or claimed within 24h' };
  }
  const { hasHeldPartnerReferralLead } = require('./partner-referral-comms-hold');
  if (await hasHeldPartnerReferralLead(trx, {
    leadId: context.leadId,
    customerId: customer.id,
    phones: [customer.phone, current.lead?.phone],
  })) {
    return { ok: false, code: 'PARTNER_REFERRAL_COMMS_HOLD', reason: 'Partner-referred lead requires direct homeowner opt-in' };
  }
  if (preflightPriceCheck.hasPrice) {
    const livePriceCheck = await verifyLeadSmsQuotedPrices(message, trx, current, {
      estimateDeliverableUnderGate,
      lockQuotedEstimate: true,
    });
    if (!livePriceCheck.ok) {
      return { ok: false, code: 'PRICE_CHANGED_BEFORE_DISPATCH', reason: `Quoted price failed send-time verification (${livePriceCheck.reason})` };
    }
  }
  return dispatch(trx);
}

// Authority comes from the server's assigned session, never model arguments.
async function resolveLeadSubject(input, context, conn = db, lock = false) {
  if (!context?.leadId || !context?.customerId) return { error: 'Missing assigned lead context', validationError: true };
  if ((input.lead_id && input.lead_id !== context.leadId) ||
      (input.customer_id && input.customer_id !== context.customerId)) {
    return { error: 'Tool target does not match assigned lead', validationError: true };
  }
  // Booking and estimate acceptance hold this advisory key before rows.
  // Join their fence before either row lock, including legacy lead-first writers.
  if (lock) await lockCustomerComms(conn, context.customerId);
  // Customer 360 locks the customer before its lead fanout. Use the same
  // order so database mutations remain live and bound to that customer.
  const customerQuery = conn('customers').where('id', context.customerId).whereNull('deleted_at');
  if (lock) customerQuery.forNoKeyUpdate();
  const customer = await customerQuery.first();
  if (!customer) return { error: 'Assigned customer is unavailable', validationError: true };
  const query = conn('leads').where({ id: context.leadId, customer_id: context.customerId }).whereNull('deleted_at');
  if (lock === 'send') query.forNoKeyUpdate();
  else if (lock) query.forUpdate();
  const lead = await query.first();
  if (!lead) return { error: 'Assigned lead is unavailable', validationError: true };
  if (input.phone != null) {
    const variants = phoneMatchDigits(input.phone);
    const matches = [lead.phone, customer.phone].some(phone => phoneMatchDigits(phone).some(value => variants.includes(value)));
    if (!matches) return { error: 'Tool phone does not match assigned lead', validationError: true };
  }
  return { lead, customer };
}

async function withLockedLeadSubject(input, context, write) {
  return db.transaction(async trx => {
    const current = await resolveLeadSubject(input, context, trx, true);
    return current.error ? current : write(current, trx);
  });
}

// extracted_data keys that are staff-only: the Lead Response Agent writes the
// customer's texts, so it never sees them. sign_host is the neighbor page's
// "Which home had the sign?" answer (routes/lead-webhook.js), kept for the
// office's sign-host credit.
const AGENT_HIDDEN_EXTRACTED_KEYS = ['sign_host'];

function agentVisibleExtractedData(raw) {
  if (!raw) return null;
  const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  const visible = { ...data };
  for (const key of AGENT_HIDDEN_EXTRACTED_KEYS) delete visible[key];
  return visible;
}

// A held draft rings the Leads bell (owner 2026-10-31, "skip + fix"). It used to be a text
// to ADAM_PHONE, which twilio.js turns into an internal alert that the bell policy drops:
// every hold from Sep to Oct recorded 'suppressed' and reached no one. The agent's reason
// and draft are its own long notes (codes, emails, street names), so they ride in `detail`,
// redacted like every bell body.
const HELD_DRAFT_WHY = 'The AI wrote a reply but held it for you; its draft and reason are in the full text.';
const HELD_DRAFT_REPLY_WITHIN = { urgent: '15 minutes', normal: '1 hour', low: '4 hours' };

async function persistAndAlertHeldDraft(input, context, { draftResponse, reason, urgency, toolUseId }) {
  const effectiveToolUseId = toolUseId || context?.toolUseId;
  if (!context?.sessionId || !effectiveToolUseId) {
    return { error: 'Missing queue invocation identity', validationError: true };
  }
  const queued = await db.transaction(async trx => {
    const current = await resolveLeadSubject(input, context, trx, true);
    if (current.error) return current;
    const existing = await trx('lead_activities')
      .where({ lead_id: context.leadId, activity_type: 'draft_queued' })
      .whereRaw("metadata->>'sessionId' = ? AND metadata->>'toolUseId' = ?", [context.sessionId, effectiveToolUseId])
      .first();
    const metadata = existing
      ? (typeof existing.metadata === 'string' ? JSON.parse(existing.metadata) : existing.metadata)
      : { draftResponse, reason, urgency, sessionId: context.sessionId, toolUseId: effectiveToolUseId };
    if (existing && ['notified', 'sent', 'suppressed'].includes(metadata.alertStatus)) {
      return { id: existing.id, replayed: true, alertStatus: metadata.alertStatus };
    }
    if (existing && new Date(metadata.alertLeaseUntil).getTime() > Date.now()) {
      return { id: existing.id, replayed: true, alertStatus: 'pending', nextAllowedAt: metadata.alertLeaseUntil };
    }
    const [activity] = existing ? [existing] : await trx('lead_activities').insert({
      lead_id: context.leadId,
      activity_type: 'draft_queued',
      description: `Queued for Adam: ${reason}`,
      performed_by: 'lead_agent',
      metadata: JSON.stringify(metadata),
    }).returning('id');
    const alertClaimToken = randomUUID();
    await trx('lead_activities').where({ id: activity.id }).update({ metadata: JSON.stringify({
      ...metadata, alertClaimToken, alertLeaseUntil: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
    }) });
    return { id: activity.id, customer: current.customer, metadata, alertClaimToken, replayed: !!existing };
  });
  if (queued.error) return queued;
  if (!queued.alertClaimToken) {
    return {
      queued: true,
      activityId: queued.id,
      replayed: true,
      alertStatus: queued.alertStatus,
      ...(queued.alertStatus === 'pending' ? { retryable: true, nextAllowedAt: queued.nextAllowedAt } : {}),
    };
  }
  let alertStatus = 'failed';
  try {
    alertStatus = heldDraftAlertStatus(await ringHeldDraft(context.leadId, queued.customer, queued.metadata));
  } catch { /* stays 'failed': the draft is kept and a retry rings again */ }

  await db('lead_activities').where({ id: queued.id })
    .whereRaw("metadata->>'alertClaimToken' = ?", [queued.alertClaimToken])
    .update({ metadata: db.raw("(COALESCE(metadata, '{}'::jsonb) - 'alertClaimToken' - 'alertLeaseUntil') || jsonb_build_object('alertStatus', ?::text)", [alertStatus]) });

  logger.info('[lead-agent] Draft queued', { leadId: context.leadId, activityId: queued.id, alertStatus });
  return {
    queued: true,
    activityId: queued.id,
    alertStatus,
    replayed: queued.replayed,
    reason: queued.metadata.reason,
    urgency: queued.metadata.urgency || 'normal',
    ...(alertStatus === 'failed' ? { failed: true, retryable: true, error: 'Draft saved; owner alert delivery failed' } : {}),
  };
}

async function holdUnverifiedPriceDraft(input, context, customer, message, code, blockReason) {
  const queueReason = `Price check held draft for review (${code})`;
  let queued = null;
  if (context?.sessionId && context?.toolUseId) {
    try {
      queued = await persistAndAlertHeldDraft(input, context, {
        draftResponse: message,
        reason: queueReason,
        urgency: 'normal',
        toolUseId: `${context.toolUseId}:price_review`,
      });
    } catch (err) {
      logger.warn('[lead-agent] Failed to queue held price draft', { leadId: context?.leadId, error: err.message });
      return {
        sent: false,
        blocked: true,
        queuedForReview: false,
        failed: true,
        retryable: true,
        error: 'Outgoing price was blocked, and queuing the draft for review failed.',
        code,
        reason: blockReason,
        name: customer.first_name,
      };
    }
  }
  const saved = queued?.queued === true;
  return {
    sent: false,
    blocked: true,
    ...(saved ? {
      queued: true,
      queuedForReview: true,
      activityId: queued.activityId,
      alertStatus: queued.alertStatus,
      replayed: queued.replayed,
      urgency: queued.urgency || 'normal',
    } : {
      queuedForReview: false,
      queueRequired: true,
    }),
    ...(queued?.failed ? { failed: true, retryable: !!queued.retryable, error: queued.error } : {}),
    ...(queued?.error && !saved ? { failed: true, error: queued.error } : {}),
    code,
    reason: blockReason,
    name: customer.first_name,
  };
}

async function ringHeldDraft(leadId, customer, metadata) {
  const { raiseAdminAlert } = require('./admin-alert-compose');
  const { fullName, fitAction, redactedWords } = require('./admin-alert-names');
  const urgency = HELD_DRAFT_REPLY_WITHIN[metadata.urgency] ? metadata.urgency : 'normal';
  const draft = redactedWords(metadata.draftResponse);
  return raiseAdminAlert('lead', {
    area: 'Leads',
    action: fitAction('Leads', fullName(customer) || 'a new web lead', [(who) => `reply to ${who}`]),
    why: HELD_DRAFT_WHY,
    severity: 'needs-you',
    link: `/admin/leads?lead=${leadId}`,
    subject: { type: 'lead', id: String(leadId) },
    doneWhen: 'lead_contacted',
    who: 'person',
  }, {
    bell: true,
    // One open row per lead. A replayed hold carries the same text and finds it unchanged; a
    // new draft rewrites it and rings it again at the top; a hold after it was closed rings a
    // fresh row. A ringing rewrite stamps rungAt, so the lead_contacted close judges contact
    // after the newest draft.
    dedupeKey: `lead-agent-hold:${leadId}`,
    dedupeOpenOnly: true,
    refreshOnDedupe: true,
    bumpOnRefresh: true,
    detail: [
      `Why the AI held it: ${redactedWords(metadata.reason) || 'no reason given'}`,
      draft ? `Its draft reply: "${draft}"` : 'The AI saved no draft.',
      `The AI marked it ${urgency}: reply within ${HELD_DRAFT_REPLY_WITHIN[urgency]}.`,
    ].join('\n'),
    metadata: { leadId, hold: 'lead_agent' },
  });
}

// raiseAdminAlert answers a row (a new one, or this lead's standing one), a policy skip
// ({ id: null, suppressed: true }), or null when nothing was written.
function heldDraftAlertStatus(result) {
  if (result?.id) return 'notified';
  return result?.suppressed ? 'suppressed' : 'failed';
}

async function executeLeadTool(toolName, input, context) {
  const subject = await resolveLeadSubject(input, context);
  if (subject.error) return subject;
  input = { ...input, lead_id: context.leadId, customer_id: context.customerId };
  switch (toolName) {

    // ── Lead data ───────────────────────────────────────────────

    case 'get_lead_details': {
      const { lead } = subject;

      // Pull AI triage if available
      const triageActivity = await db('lead_activities')
        .where({ lead_id: lead.id, activity_type: 'ai_triage' })
        .orderBy('created_at', 'desc')
        .first();

      let triageData = null;
      if (triageActivity?.metadata) {
        triageData = typeof triageActivity.metadata === 'string'
          ? JSON.parse(triageActivity.metadata) : triageActivity.metadata;
      }

      return {
        found: true,
        id: lead.id,
        name: `${lead.first_name} ${lead.last_name}`,
        firstName: lead.first_name,
        phone: lead.phone,
        email: lead.email,
        address: lead.address,
        city: lead.city,
        serviceInterest: lead.service_interest,
        urgency: lead.urgency,
        leadType: lead.lead_type,
        status: lead.status,
        leadSource: lead.lead_source_detail || lead.lead_type,
        customerId: lead.customer_id,
        firstContactAt: lead.first_contact_at,
        responseTimeMin: lead.response_time_minutes,
        extractedData: agentVisibleExtractedData(lead.extracted_data),
        triage: triageData,
        gclid: lead.gclid,
      };
    }

    case 'triage_lead': {
      const { aiTriageLead } = require('./lead-triage');
      const result = await aiTriageLead({
        name: input.name,
        phone: input.phone,
        message: input.message,
        address: input.address,
        pageUrl: input.page_url,
        formName: input.form_name,
      });

      return result || { error: 'Triage returned no results' };
    }

    case 'score_lead': {
      const LeadScorer = require('./lead-scorer');
      const score = await LeadScorer.calculateScore(input.customer_id);
      return { customerId: input.customer_id, score };
    }

    // ── Customer context ────────────────────────────────────────

    case 'get_customer_context': {
      const ContextAggregator = require('./context-aggregator');
      return ContextAggregator.getContextForCustomer(subject.customer);
    }

    case 'check_existing_estimates': {
      return checkExistingEstimatesForLead(db, subject, {
        estimateDeliverableUnderGate,
        shortenOrPassthrough,
      });
    }

    // ── Availability & pest context ─────────────────────────────

    case 'check_next_availability': {
      // GATE_MULTI_TECH_TEXT_TIMES (multi-tech booking PR 4): the website booking
      // engine (per technician, route-aware) placed at the middle of the lead's
      // city — a hint for the reply, never a booking. Off = the old by-city
      // engine, unchanged.
      const result = require('../config/feature-gates').multiTechTextTimesLive()
        ? (await require('./scheduling/text-offer-times').textOfferDays({ city: input.city })) || { days: [] }
        : await require('./availability').getAvailableSlots(input.city);

      // Return just the first 3 days with slots
      const days = (result.days || []).slice(0, 3).map(d => ({
        date: d.date,
        dayOfWeek: d.dayOfWeek,
        firstSlot: d.slots?.[0]?.display || d.slots?.[0]?.start,
        slotCount: d.slots?.length || 0,
      }));

      return {
        city: input.city,
        nextAvailable: days[0] || null,
        options: days,
      };
    }

    case 'get_pest_context': {
      const month = new Date().getMonth() + 1;

      // Pest pressure
      const pressure = await db('seasonal_pest_index')
        .where({ month })
        .where(function () {
          const topic = (input.topic || '').toLowerCase();
          this.whereRaw('LOWER(pest_name) LIKE ?', [`%${topic}%`])
            .orWhereRaw('LOWER(service_line) LIKE ?', [`%${topic}%`]);
        })
        .limit(5);

      // Knowledge base
      let kbAnswer = null;
      try {
        const WikiQA = require('./knowledge/wiki-qa');
        const kb = await WikiQA.query(input.topic, { source: 'lead_agent' });
        kbAnswer = kb.answer;
      } catch { /* KB unavailable */ }

      return {
        pestPressure: pressure.map(p => ({
          pest: p.pest_name,
          level: p.pressure_level,
          description: p.description,
        })),
        knowledgeBase: kbAnswer ? kbAnswer.substring(0, 500) : null,
        month,
      };
    }

    // ── Response actions ────────────────────────────────────────

    case 'send_lead_response': {
      const customer = subject.customer;
      if (!customer.phone) return { error: 'Customer has no phone number', validationError: true };
      // An empty draft would send the STOP line alone and spend the phone's
      // one automated text on it.
      if (typeof input.message !== 'string' || !input.message.trim()) {
        return { error: 'Message is empty. Write the reply and call send_lead_response again.', validationError: true };
      }
      // Customer texts are never signed (owner ruling 2026-09-26).
      const message = stripTrailingSignature(input.message, { addresseeFirstName: customer.first_name });
      if (!message) return { error: 'Message is empty once the sign-off is removed', validationError: true };

      // Dispatch-boundary price verification: any price in an automated lead
      // text must match a current server-verified amount, unit, and service on
      // a delivered estimate bound to this lead. Mismatches are queued for
      // Adam's review without spending the phone's first-touch claim.
      const preflightPriceCheck = await verifyLeadSmsQuotedPrices(message, db, subject, { estimateDeliverableUnderGate });
      if (!preflightPriceCheck.ok) {
        return holdUnverifiedPriceDraft(
          input,
          context,
          customer,
          message,
          'UNVERIFIED_PRICE_IN_MESSAGE',
          `Outgoing price could not be verified (${preflightPriceCheck.reason}); call queue_for_adam or wait for staff review.`,
        );
      }

      // Owner ruling 2026-09-26: exactly one automated text ever reaches a
      // new website lead — the agent's reply replaces the standard
      // lead_auto_reply_biz reply, and inherits its once-per-person-ever
      // rule (owner ruling 2026-08-05). Both share ONE first-touch claim on
      // the phone. Winning it means this is provably the customer's first
      // automated text: it carries the first-touch opt-out line. Losing it
      // (an earlier automated reply, a concurrent run, a repeated call, or a
      // dedup lookup that could not be read — fail closed) means NO send:
      // the lead goes to the owner instead.
      const { claimLeadFirstTouch, resolveLeadAutoReplyClaim, isDeliveredSms, clearServiceMenuIntakeState } = require('./lead-auto-reply');
      // Customer texts stay within two SMS segments, and the STOP line below
      // is added after the agent drafts. Measure the composed text before
      // taking the claim, so the agent can shorten and retry.
      // The unsigned text plus the first-touch opt-out line.
      const messageBody = `${message}\n\nReply STOP to opt out.`;
      const { countSegments } = require('./messaging/segment-counter');
      const { normalizeGsmPunctuation } = require('./messaging/gsm-normalize');
      // Measured as it will go out: the send pipeline swaps typographic
      // punctuation (em dash, curly quotes) for GSM before dispatch.
      const { segmentCount, encoding, perSegmentLimit } = countSegments(normalizeGsmPunctuation(messageBody));
      if (segmentCount > LEAD_RESPONSE_MAX_SEGMENTS) {
        const footerLength = '\n\nReply STOP to opt out.'.length;
        const maxChars = perSegmentLimit * LEAD_RESPONSE_MAX_SEGMENTS - footerLength;
        return {
          error: `Message too long: with the required "Reply STOP to opt out." line it is ${segmentCount} SMS segments (max ${LEAD_RESPONSE_MAX_SEGMENTS}). Keep it under ${maxChars} characters${encoding === 'UCS_2' ? ' and drop the emoji or special characters (they shrink every segment)' : ''}, then call send_lead_response again.`,
          validationError: true,
        };
      }
      const firstTouch = await claimLeadFirstTouch(customer.phone, customer.id);
      if (!firstTouch.claimed) {
        return {
          sent: false,
          blocked: true,
          code: 'FIRST_TOUCH_ALREADY_SENT',
          reason: 'This number already had its one automated text (or it could not be verified). Queue the lead for the owner instead of texting.',
          name: customer.first_name,
        };
      }

      // Routed through the customer-message middleware so consent /
      // suppression / identity / voice / segment checks all apply, and
      // every attempt lands in messaging_audit_log. Behavior change to
      // be aware of: a lead whose notification_prefs.sms_enabled is
      // false (e.g. they previously sent STOP) WILL NOT receive the
      // auto-reply — the wrapper blocks the send and the agent's
      // tool-use loop sees the block. Pipeline updates + activity log
      // entries still record so the lead doesn't disappear; we just
      // don't auto-text someone who opted out.
      const { sendCustomerMessage } = require('./messaging/send-customer-message');
      // Canonical preparation runs without a pinned transaction. The provider
      // invokes this local guard around only the actual SDK request, then
      // releases its locks before global-database audit and bookkeeping.
      const sendResult = await sendCustomerMessage({
        to: customer.phone,
        body: messageBody,
        channel: 'sms',
        audience: 'lead',
        purpose: 'conversational',
        customerId: customer.id,
        leadId: context.leadId,
        entryPoint: 'lead_response_auto_reply',
        metadata: { original_message_type: 'lead_response' },
        withSmsHandoff: dispatch => withSmsConsentLock(db, { phone: customer.phone, customerId: context.customerId }, trx => (
          verifyLeadSmsHandoff({ input, context, customer, preflightPriceCheck, message, trx, dispatch })
        )),
      }).catch(async (err) => {
        if (!err.providerOutcome?.sent) {
          // Settle (keep/release) the first-touch claim on the SAME
          // fail-closed rules resolveLeadAutoReplyClaim always applies —
          // an unknown/thrown outcome is ambiguous and keeps the claim.
          await resolveLeadAutoReplyClaim(firstTouch.phoneDigits, err.providerOutcome || null);
          throw err;
        }
        logger.warn('[lead-agent] Response audit failed after provider acceptance', { leadId: context.leadId });
        return err.providerOutcome;
      });

      await resolveLeadAutoReplyClaim(firstTouch.phoneDigits, sendResult);
      // A success-shaped sentinel (template disabled, gate, owner silence)
      // reached nobody: record it as a block, so the lead is not marked
      // contacted, the agent does not report auto_sent, and the standard
      // reply can still go out (the claim was released just above).
      const result = sendResult.sent && !isDeliveredSms(sendResult)
        ? { ...sendResult, sent: false, blocked: true, code: sendResult.code || 'NOT_DELIVERED' }
        : sendResult;
      if (result.sent) await clearServiceMenuIntakeState(customer.id);

      // No quiet-hours requeue: lead_response_auto_reply is a
      // customer-action entry point (owner ruling 2026-08-29) — the agent
      // is replying to the lead's own fresh estimate request, so the reply
      // sends immediately, at any hour, and QUIET_HOURS_HOLD cannot
      // surface here.

      // Activity log captures EVERY attempt (sent / blocked / failed) for
      // operator triage. But the lead-status / pipeline transition only
      // advances on an actual successful send — a wrapper-policy block
      // (opt-out) or provider failure should NOT mark the lead "contacted"
      // or fire the first_contact pipeline event, otherwise the response-
      // time SLA metric and the funnel both record a phantom contact.
      // Codex P1 follow-up to #538.
      await withLockedLeadSubject(input, context, async (current, trx) => {
        // Distinguish wrapper-policy blocks from provider failures so
        // incident triage doesn't see "blocked by middleware" when
        // Twilio actually had a network error. activity_type:
        //   sms_sent     → provider accepted the send
        //   sms_blocked  → wrapper policy refused (opt-out, emoji, etc.)
        //   sms_failed   → provider failure (Twilio threw, gateway timeout)
        const activityType = result.sent
          ? 'sms_sent'
          : (result.blocked ? 'sms_blocked' : 'sms_failed');
        // Description is operator-facing — keep it stable code-only, no
        // result.reason (upstream provider error strings can include
        // recipient phone or message body). audit_log_id in metadata is
        // the cross-reference for full failure context.
        const activityDescription = result.sent
          ? 'Auto-response sent by lead agent'
          : (result.blocked
              ? `Auto-response blocked by middleware (${result.code || 'unknown'})`
              : `Auto-response provider failure (${result.code || 'unknown'})`);
        await trx.transaction(sp => sp('lead_activities').insert({
          lead_id: input.lead_id,
          activity_type: activityType,
          description: activityDescription,
          performed_by: 'lead_agent',
          metadata: JSON.stringify({ audit_log_id: result.auditLogId }),
        })).catch(() => {});

        // Pipeline + response-time only advance on real send — and only on
        // a still-live lead (a mid-flight delete must not be overwritten).
        if (result.sent) {
          const { lead } = current;
          if (lead?.first_contact_at) {
            const responseMinutes = Math.round((Date.now() - new Date(lead.first_contact_at).getTime()) / 60000);
            await trx('leads')
              .where({ id: context.leadId, customer_id: context.customerId })
              .whereNull('deleted_at')
              // Match deferred-delivery settlement: a later auto-reply may
              // record its send, but it cannot regress an advanced/closed
              // lead or replace the SLA captured by the first response.
              .where((q) => q.whereIn('status', PRE_CONTACT_LEAD_STATUSES).orWhereNull('status'))
              .update({
                response_time_minutes: trx.raw('COALESCE(response_time_minutes, ?)', [responseMinutes]),
                status: 'contacted',
                updated_at: new Date(),
              });
            // Funnel-row mirror (monotonic in SQL — can never downgrade a row
            // that already advanced past 'contacted'; best-effort inside).
            const { bridgeLeadFunnelStage } = require('./lead-funnel-bridge');
            await bridgeLeadFunnelStage(input.lead_id, 'contacted', trx);
          }
        }
        if (result.sent) {
          const PipelineManager = require('./pipeline-manager');
          await PipelineManager.onEvent(context.customerId, 'first_contact', {}, { database: trx });
        }
      }).catch(() => logger.warn('[lead-agent] Response bookkeeping failed', { leadId: context.leadId }));

      if (result.sent) {
        // PII: ID-only logging per AGENTS.md. Customer name + phone live
        // in the customer record + audit log; the log line just needs an
        // ID for cross-reference.
        logger.info(`[lead-agent] Auto-sent response (customerId=${customer.id} leadId=${input.lead_id || 'n/a'} auditLogId=${result.auditLogId || 'n/a'})`);
        return {
          sent: true,
          // The text actually sent: sign-off stripped, then the send
          // pipeline's own SMS normalization. Save this, not the draft.
          message: asSentSmsText(message),
          to: customer.phone,
          name: customer.first_name,
          providerMessageId: result.providerMessageId,
          segmentCount: result.segmentCount,
          encoding: result.encoding,
        };
      }
      // PII: ID + code only; result.reason can include recipient phone
      // or body if upstream provider/guard error strings propagate.
      // Full context lives on messaging_audit_log keyed on auditLogId.
      logger.warn(`[lead-agent] Auto-response BLOCKED (customerId=${customer.id} leadId=${input.lead_id || 'n/a'} auditLogId=${result.auditLogId || 'n/a'} code=${result.code})`);
      // Two distinct unsent outcomes — must be signaled differently so the
      // lead-response-agent's circuit breaker doesn't treat consent/opt-out
      // blocks as system failures (5 in 60s would trip the breaker and
      // fast-fail every lead tool for 30s).
      //
      //   POLICY BLOCK (consent, suppression, emoji, price-leak, identity,
      //   segment cap):  expected outcome. Return { sent: false, blocked:
      //   true } WITHOUT `failed`/`error`. The agent's auto_sent telemetry
      //   gates on `result.sent === true` (paired change in
      //   lead-response-agent.js) so a non-sent block isn't tagged as
      //   auto_sent — but the breaker is NOT bumped.
      //
      //   Retryable authority/database blocks are infrastructure failures too.
      //   PROVIDER FAILURE (Twilio/network error): real failure. Return
      //   `failed: true` + `error` so isToolFailure() catches it AND the
      //   breaker bumps.
      if (result.blocked) {
        if (result.code === 'PRICE_CHANGED_BEFORE_DISPATCH') {
          return holdUnverifiedPriceDraft(input, context, customer, message, result.code, result.reason);
        }
        return {
          sent: false,
          blocked: true,
          code: result.code,
          reason: result.reason,
          ...(result.retryable ? { retryable: true, failed: true, error: result.reason || result.code || 'SMS authority unavailable' } : {}),
          name: customer.first_name,
        };
      }
      return {
        sent: false,
        failed: true,
        error: result.reason || result.code || 'provider failure',
        blocked: false,
        code: result.code,
        reason: result.reason,
        name: customer.first_name,
      };
    }

    case 'queue_for_adam': {
      return persistAndAlertHeldDraft(input, context, {
        draftResponse: input.draft_response,
        reason: input.reason,
        urgency: input.urgency,
        toolUseId: context.toolUseId,
      });
    }

    // ── Pipeline & follow-up ────────────────────────────────────

    case 'update_lead_pipeline': {
      const PipelineManager = require('./pipeline-manager');

      // Map stage names to pipeline events
      const eventMap = {
        estimate_viewed: 'estimate_viewed',
        contacted: 'first_contact',
        estimate_sent: 'estimate_sent',
        follow_up: 'estimate_followup_sent',
        won: 'estimate_accepted',
        lost: 'estimate_declined',
      };

      const event = Object.hasOwn(eventMap, input.stage) ? eventMap[input.stage] : null;
      if (!event) return { error: 'Unsupported lead pipeline stage', validationError: true };
      return withLockedLeadSubject(input, context, async (_current, trx) => {
        await PipelineManager.onEvent(context.customerId, event, {}, { database: trx });

        if (input.note) {
          await trx('lead_activities').insert({
            lead_id: input.lead_id,
            activity_type: 'pipeline_update',
            description: input.note,
            performed_by: 'lead_agent',
          });
        }
        return { updated: true, stage: input.stage };
      });
    }

    case 'flag_for_estimate': {
      // Check if estimate already exists. Archived rows keep sent/viewed
      // status but are closed courtships — they must not block a new one.
      const existing = await db('estimates')
        .where({ customer_id: input.customer_id })
        .whereIn('status', ['draft', 'sent', 'viewed'])
        .whereNull('archived_at')
        .first();

      if (existing) {
        return { flagged: false, reason: 'Estimate already exists', estimateId: existing.id, status: existing.status };
      }

      const customer = await db('customers').where('id', input.customer_id).first();
      const crypto = require('crypto');

      const result = await db.transaction(database => withAutomatedEstimatePhoneLock(customer?.phone, async (trx) => {
        const current = await resolveLeadSubject(input, context, trx, true);
        if (current.error) return current;
        if (current.customer.phone !== customer?.phone) return { error: 'Assigned contact changed before estimate creation', validationError: true };
        const duplicateBlock = await blockIfAutomatedEstimateDuplicate(customer?.phone, { database: trx });
        if (duplicateBlock) {
          logger.info(`[lead-agent] Estimate flag blocked by duplicate estimate ${duplicateBlock.existingEstimateId} for customer ${input.customer_id}`);
          return {
            blocked: true,
            reason: duplicateBlock.reason,
            message: duplicateBlock.message,
            estimateId: duplicateBlock.existingEstimateId,
            status: duplicateBlock.existingStatus,
            source: duplicateBlock.existingSource,
          };
        }

        const [estimate] = await trx('estimates').insert({
          customer_id: input.customer_id,
          customer_name: `${current.customer.first_name} ${current.customer.last_name}`,
          customer_phone: current.customer.phone,
          customer_email: current.customer.email,
          address: input.address || current.customer.address_line1 || '',
          status: 'draft',
          source: 'lead_agent',
          service_interest: input.service_interest,
          notes: `${input.urgency ? `Urgency: ${input.urgency}. ` : ''}${input.notes || ''}`,
          token: crypto.randomBytes(16).toString('hex'),
        }).returning('*');

        return { estimate };
      }, { database }));

      if (result.error) return result;
      if (result.blocked) {
        return { flagged: false, ...result };
      }

      logger.info(`[lead-agent] Flagged for estimate: ${input.service_interest} for customer ${input.customer_id}`);
      return { flagged: true, estimateId: result.estimate.id };
    }

    case 'save_lead_response_report': {
      try {
        const result = await withLockedLeadSubject(input, context, async (_current, trx) => {
          await trx('lead_agent_responses').insert({
            lead_id: input.lead_id,
            customer_id: input.customer_id,
            action_taken: input.action_taken,
            // Same addressee as the send, so the saved text matches what went out.
            response_message: asSentSmsText(stripTrailingSignature(input.response_message, { addresseeFirstName: subject.customer?.first_name })) || null,
            response_time_seconds: input.response_time_seconds,
            triage_summary: input.triage_summary,
            follow_up_scheduled: input.follow_up_scheduled || false,
            created_at: new Date(),
          });
          return { saved: true };
        });
        return result.error ? { saved: false, ...result } : result;
      } catch {
        logger.warn('[lead-agent] Report save failed', { leadId: context.leadId });
        return { saved: false, error: 'Lead response report could not be saved' };
      }
    }

    default:
      return { error: `Unknown lead tool: ${toolName}` };
  }
}

// Delivery-time bookkeeping for a quiet-hours-deferred auto-reply, invoked
// by the deferred-replay registry after the scheduled executor's provider
// accept — the same lifecycle stamps the immediate sent path runs inline:
// activity log, contacted status + response-time metric, funnel bridge,
// pipeline first_contact. Guarded on a still-live lead throughout.
async function recordLeadAutoReplyDelivered({ leadId = null, customerId = null } = {}) {
  if (leadId) {
    await db('lead_activities').insert({
      lead_id: leadId,
      activity_type: 'sms_sent',
      description: 'Auto-response sent by lead agent (deferred replay)',
      performed_by: 'lead_agent',
      metadata: JSON.stringify({ deferred_replay: true }),
    }).catch(() => {});
    const lead = await db('leads').where('id', leadId).whereNull('deleted_at').first();
    if (lead?.first_contact_at) {
      // MONOTONIC: the replay lands hours after enqueue, and the lead may
      // have advanced overnight (estimated/booked/won via other channels) —
      // 'contacted' must only ever move a lead FORWARD from a pre-contact
      // state, never overwrite an advanced one. The funnel bridge is
      // already monotonic in SQL, so it runs regardless.
      const responseMinutes = Math.round((Date.now() - new Date(lead.first_contact_at).getTime()) / 60000);
      await db('leads')
        .where('id', leadId)
        .whereNull('deleted_at')
        // Pre-contact states ONLY — an existing 'contacted' stamp belongs
        // to whoever contacted first (their response_time must not be
        // overwritten by a replay landing seconds later).
        .where((q) => q.whereIn('status', PRE_CONTACT_LEAD_STATUSES).orWhereNull('status'))
        .update({
          response_time_minutes: db.raw('COALESCE(response_time_minutes, ?)', [responseMinutes]),
          status: 'contacted',
          updated_at: new Date(),
        });
      const { bridgeLeadFunnelStage } = require('./lead-funnel-bridge');
      await bridgeLeadFunnelStage(leadId, 'contacted');
    }
  }
  if (customerId) {
    const PipelineManager = require('./pipeline-manager');
    await PipelineManager.onEvent(customerId, 'first_contact');
  }
}

module.exports = { executeLeadTool, recordLeadAutoReplyDelivered };
