'use strict';

// Detects provably obsolete SMS/email call_commitments so the refresh loops
// auto-dismiss them cleanly (closing their open bell) instead of re-ringing
// indefinitely on:
//   1. Inbound visit-scheduling requests for a currently inactive customer
//      with a strict post-commitment churn DATE and zero upcoming active or
//      pending-rescheduled visits.
//   2. Whole-reply competitor switches or explicit estimate/quote declines
//      (never bare affirmations like "Yes"/"Ok", preserving alert-clear-agent's
//      bare-yes safeguard) where property scope is unambiguous across full
//      property history, EVERY owned unarchived estimate is terminal, a
//      delivered estimate (handedOffWithin) was explicitly declined on or after
//      the reply, and the customer has no active or rescheduled recurring visits.
const { etDateString } = require('../utils/datetime-et');
const { dateOnlyString, validDateOnly } = require('../utils/date-only');
const { classifyEstimateReplyDecline, extractSenderProse } = require('./estimate-reply-decline');
const { whereEstimateCustomerOwnership, handedOffWithin } = require('./call-commitments');

const INACTIVE_OBSOLETE_KINDS = new Set([
  'schedule_visit',
  'send_appointment_confirmation',
  'send_reschedule_link',
]);
// 'rescheduled' is a pending rebooking request in Waves — never terminal, even past-dated.
const TERMINAL_VISIT_STATUSES = ['cancelled', 'canceled', 'completed', 'no_show', 'skipped'];
const TERMINAL_ESTIMATE_STATUSES = ['declined', 'expired', 'accepted', 'cancelled', 'canceled', 'superseded', 'void'];
const DECLINE_ELIGIBLE_KINDS = new Set(['other', 'send_estimate']);
const EXPLICIT_ESTIMATE_WORD_RE = /\b(?:estimate|quote|proposal)\b/i;
// Block service/money asks, Twilio opt-out keywords, follow-up requests,
// question marks, and any quote/footer divider that estimate-reply-decline's
// extractSenderProse would truncate (so mixed SMS/email text is never dropped).
const DECLINE_BLOCK_PATTERNS = [
  /\b(?:service|services|account|plan|subscription|membership|autopay|auto[\s-]?pay|billing|invoice|refund|charge|payment|receipt|visit|visits|spray|treatment)\b/i,
  /\b(?:stop|stopall|unsubscribe|opt[\s-]?out|cancel|end|quit|revoke|remove me|do not (?:text|call|email|contact)|send (?:me |us )?(?:a )?(?:new )?(?:quote|estimate|receipt)|call me|text me|email me|reschedule|schedule)\b/i,
  /(?:^|\n)\s*(?:--+|__+|—+|>|On .+ (?:wrote|escribió):|From:\s|-----Original Message-----|Begin forwarded message|Sent from\b)/im,
  /\?/,
];
const STANDALONE_QUOTE_HEADER_RE = /^On\s.{0,150}?\s(?:wrote|escribió):\s*$/i;
const ENTITY_MAP = { '&lt;': '<', '&gt;': '>', '&amp;': '&', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ', '&#45;': '-', '&#x2d;': '-', '&#95;': '_' };

function decodeSimpleEntities(text) {
  return String(text || '').replace(/&(?:lt|gt|amp|quot|#39|nbsp|#45|#x2d|#95);/gi, (m) => ENTITY_MAP[m.toLowerCase()] || m);
}

// Fail closed unless rawSourceText either matches sourceText verbatim (nothing
// stripped) OR splits cleanly at a standalone "On ... wrote:" line with every
// preceding line equal to sourceText and every trailing non-empty line `>`-quoted.
function hasAmbiguousRawTail(sourceText, rawSourceText) {
  if (!rawSourceText) return false;
  const cleanSource = String(sourceText || '').trim();
  const decoded = decodeSimpleEntities(rawSourceText).replace(/\r\n/g, '\n').trim();
  if (decoded === cleanSource) return false;
  const lines = decoded.split('\n');
  const qIdx = lines.findIndex((line) => STANDALONE_QUOTE_HEADER_RE.test(line.trim()));
  if (qIdx < 0) return true;
  if (lines.slice(0, qIdx).join('\n').trim() !== cleanSource) return true;
  return lines.slice(qIdx + 1).some((line) => line.trim() && !/^[ \t]*>/.test(line));
}

function hasTruncatedTail(fullText, sourceText, rawSourceText) {
  const norm = fullText
    .replace(/[\u2018\u2019\u2032]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[\u034F\u200B-\u200F\u00AD\uFEFF]+/g, '')
    .replace(/\u00A0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (extractSenderProse(fullText) !== norm) return true;
  return hasAmbiguousRawTail(sourceText, rawSourceText);
}

function sourceDateOf(row) {
  const raw = row?.sms_context?.source_at || row?.created_at || null;
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

function isInboundRequestRow(row, direction) {
  if (!row || row.sms_context?.basis === 'promise') return false;
  return direction !== 'outbound';
}

function combinedSourceText({ sourceText = null, ownSubject = null } = {}) {
  return [String(ownSubject || '').trim(), String(sourceText || '').trim()].filter(Boolean).join('\n');
}

function matchesWholeReplyEstimateDecline(row, opts = {}) {
  const { sourceText, rawSourceText, ownSubject, channel, direction } = opts;
  if (!isInboundRequestRow(row, direction) || !DECLINE_ELIGIBLE_KINDS.has(row.kind)) return false;
  const fullText = combinedSourceText({ sourceText, ownSubject });
  if (!fullText || fullText.length > 240 || DECLINE_BLOCK_PATTERNS.some((re) => re.test(fullText))) return false;
  if (hasTruncatedTail(fullText, sourceText, rawSourceText)) return false;
  const verdict = classifyEstimateReplyDecline({
    channel: channel === 'sms' ? 'sms' : 'email',
    bodyText: fullText,
    subject: ownSubject || '',
    authOk: true,
  });
  if (!verdict?.disposition) return false;
  return verdict.disposition === 'declined_competitor' || EXPLICIT_ESTIMATE_WORD_RE.test(fullText);
}

async function hasUpcomingVisits(conn, customerId, today, { recurringOnly = false } = {}) {
  const row = await conn('scheduled_services')
    .where({ customer_id: customerId })
    .where((q) => {
      if (recurringOnly) {
        // Any non-terminal recurring visit (including past-dated overdue ones) blocks estimate dismissal.
        q.whereNull('status').orWhereNotIn('status', TERMINAL_VISIT_STATUSES);
      } else {
        q.where((u) => u.where('scheduled_date', '>=', today)
          .where((sq) => sq.whereNull('status').orWhereNotIn('status', TERMINAL_VISIT_STATUSES)))
          .orWhere({ status: 'rescheduled' });
      }
    })
    .modify((q) => {
      if (recurringOnly) q.where((rq) => rq.where({ is_recurring: true }).orWhereNotNull('recurring_parent_id'));
    })
    .first('id');
  return Boolean(row);
}

function hasPostCommitmentChurn(customer, sourceDate) {
  if (!sourceDate) return false;
  const churnDay = dateOnlyString(customer?.churned_at);
  return validDateOnly(churnDay) && churnDay > etDateString(sourceDate);
}

// Always check ALL customer_properties (active and deactivated) before trusting
// any intake or adopted property_id so a multi-property customer can never have
// an ambiguous competitor reply closed against another property's estimate.
async function resolveUnambiguousPropertyScope(conn, customerId, row) {
  const ctx = row?.sms_context || {};
  if (ctx.property_ambiguous === true || Number(ctx.properties_at_intake) > 1) return { ambiguous: true };
  const props = await conn('customer_properties')
    .where({ customer_id: customerId })
    .limit(2)
    .select('id');
  if (!Array.isArray(props) || props.length > 1) return { ambiguous: true };
  if (ctx.property_id && props.length === 1 && String(ctx.property_id) !== String(props[0].id)) {
    return { ambiguous: true };
  }
  return { ambiguous: false, propertyId: ctx.property_id || props[0]?.id || null };
}

async function isDeclinedEstimateSettled(conn, customerId, today, sourceDate, row) {
  if (!sourceDate) return false;
  const scope = await resolveUnambiguousPropertyScope(conn, customerId, row);
  if (scope.ambiguous) return false;
  // Fail closed across all estimates owned directly or through a live lead:
  // any unarchived non-terminal proposal blocks dismissal.
  const openEstimate = await whereEstimateCustomerOwnership(conn('estimates'), customerId)
    .whereNull('archived_at')
    .where((q) => q.whereNull('status').orWhereNotIn('status', TERMINAL_ESTIMATE_STATUSES))
    .first('id');
  if (openEstimate) return false;

  // Require an estimate owned by this customer with a real delivery handoff on
  // or before the reply (not bare sent_at) that strictly matches the resolved
  // property scope (never NULL property_id when a property exists, since
  // deleting another property nulls its FK) and was explicitly marked declined
  // on or after the reply.
  const settledQ = handedOffWithin(
    whereEstimateCustomerOwnership(conn('estimates'), customerId)
      .where({ status: 'declined' })
      .modify((q) => {
        if (scope.propertyId) q.where({ property_id: scope.propertyId });
        else q.whereNull('property_id');
      })
      .where('declined_at', '>=', sourceDate),
    new Date(0),
    sourceDate,
  );
  const settledEstimate = await settledQ.first('id');
  if (!settledEstimate) return false;

  return !(await hasUpcomingVisits(conn, customerId, today, { recurringOnly: true }));
}

async function loadCustomerActivity(conn, customer, customerId) {
  if (customer && Object.prototype.hasOwnProperty.call(customer, 'active')) return customer;
  if (!customerId) return null;
  return conn('customers')
    .where({ id: customerId })
    .whereNull('deleted_at')
    .first('id', 'active', 'churned_at');
}

function isOpenUnreviewedWaves(row) {
  return Boolean(row && row.status === 'open' && row.party === 'waves' && row.human_state == null);
}

function isInactiveCustomer(cust) {
  return Boolean(cust && cust.active === false);
}

async function checkInactiveCustomerObsolete(conn, row, customer, cid, today, sourceDate, direction) {
  if (!isInboundRequestRow(row, direction) || !INACTIVE_OBSOLETE_KINDS.has(row.kind)) return null;
  const cust = await loadCustomerActivity(conn, customer, cid);
  if (!isInactiveCustomer(cust)) return null;
  if (!hasPostCommitmentChurn(cust, sourceDate)) return null;
  if (await hasUpcomingVisits(conn, cid, today)) return null;
  return {
    kind: 'obsolete_inactive_customer',
    basis: 'customer_inactive_no_upcoming_visits',
    resolution: 'Customer account became inactive after the request with no upcoming visits',
  };
}

async function checkDeclinedEstimateObsolete(conn, row, cid, today, sourceDate, opts) {
  if (!matchesWholeReplyEstimateDecline(row, opts)) return null;
  if (!(await isDeclinedEstimateSettled(conn, cid, today, sourceDate, row))) return null;
  return {
    kind: 'obsolete_estimate_declined',
    basis: 'estimate_already_declined',
    resolution: 'Estimate was already declined or closed',
  };
}

function resolveCommitmentCustomerId(row, customer, customerId) {
  return customer?.id || customerId || row.email_customer_id || row.sms_context?.customer_id || null;
}

async function evaluateObsoleteCommitment(conn, {
  row, customer = null, customerId = null, sourceText = null, rawSourceText = null, ownSubject = null, channel = 'email', direction = 'inbound', now = new Date(),
} = {}) {
  if (!isOpenUnreviewedWaves(row) || !isInboundRequestRow(row, direction)) return null;
  const cid = resolveCommitmentCustomerId(row, customer, customerId);
  if (!cid || typeof conn !== 'function') return null;
  const today = etDateString(now);
  const sourceDate = sourceDateOf(row);
  return (await checkInactiveCustomerObsolete(conn, row, customer, cid, today, sourceDate, direction))
    || checkDeclinedEstimateObsolete(conn, row, cid, today, sourceDate, { sourceText, rawSourceText, ownSubject, channel, direction });
}

function buildObsoleteFulfillment(reason, now) {
  return {
    kind: reason.kind,
    basis: reason.basis,
    closed_by: 'commitment_obsolete_guard',
    closed_at: now.toISOString(),
  };
}

module.exports = {
  INACTIVE_OBSOLETE_KINDS,
  TERMINAL_VISIT_STATUSES,
  TERMINAL_ESTIMATE_STATUSES,
  matchesWholeReplyEstimateDecline,
  evaluateObsoleteCommitment,
  buildObsoleteFulfillment,
};
