'use strict';

/** Unified read-only cross-channel context builder for rich SMS drafting. */

const db = require('../models/db');
const TWILIO_NUMBERS = require('../config/twilio-numbers');
const { isEnabled } = require('../config/feature-gates');
const ContextAggregator = require('./context-aggregator');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
const { notStandaloneSmsSql, notStandaloneCallSql } = require('../utils/call-link-override');
const { KNOWN_CALLER_PHONE_COLS } = require('../utils/known-caller-phone');
const { phoneMatchDigits, phoneIdentityKey, toE164 } = require('../utils/phone');
const { applyOpenLeadPredicate } = require('./lead-statuses');
const { extractEstimateLeadIds } = require('./composer-lead-estimate-link');
const { isRecruitingPhone } = require('../utils/recruiting-thread-scope');
const { addETDays, etDateString, formatETDayDate } = require('../utils/datetime-et');
const { extractTopReplyText, htmlReplyToText } = require('./newsletter-proof');
const { renderPaymentStatusSentences, renderPaymentStatusLines } = require('./payment-status-contract');
const { renderCompanyFactsSection, renderLivePaymentPolicySection, renderSmsBankFactsSection } = require('./sms-company-facts');
const { searchCustomerSafeKnowledge } = require('./customer-knowledge-bridge');
const { resolveCachedCustomerPin, formatAvailableArrivalWindows, resolveOpenTimesServiceKey } = require('./email/email-draft-parity');
const { inferEstimateServiceLines, SERVICE_LINE_LABELS } = require('./estimate-service-lines');
const labelFactsLib = require('./sms-label-facts');
const { EXEMPLAR_INJECTION_RE, hasBannedCustomerCopy } = require('./sms-shadow-drafter');

const LEAD_LOOKBACK_DAYS = 90;
const KNOWLEDGE_TIMEOUT_MS = 800;
const OPEN_TIMES_TIMEOUT_MS = 1000;
const LINK_RE = /(?:https?:\/\/|www\.)[^\s<>()]+|(?<![@\w])(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:com|net|org|io|co|us|gov|edu|app|ly|me|link|info|biz|ai|dev|page|site|gl)\/[^\s<>()]+/gi;
const CARD_PAN_RE = /\b(?:\d[ -]*?){13,19}\b/g;
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/g;
const EMAIL_ADDR_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
const HUB_DOMAIN_RE = /(^|\.)wavespestcontrol\.com$/i;
const RECRUITING_TEXT_RE = /\b(?:job\s+application|job_applicant|interview|applicant|resume|hiring|indeed|career)\b/i;
const MISSED_CALL_RE = /^(?:missed|no[-_ ]?answer|voicemail)$/i;
const HOLDER_PHONE_COLS = ['phone', 'secondary_phone'];
const ESTIMATE_COLS = ['id', 'token', 'customer_id', 'customer_phone', 'estimate_slug', 'status', 'address', 'service_interest', 'estimate_data', 'monthly_total', 'onetime_total', 'expires_at', 'archived_at', 'created_at', 'pricing_authority', 'price_locked_at', 'estimate_group_id'];
const CUSTOMER_SAFE_COLS = [
  'id', 'account_id', 'first_name', 'last_name', 'email', 'city', 'state', 'zip', 'address_line1', 'waveguard_tier', 'active',
  'billing_mode', 'monthly_rate', 'autopay_enabled', 'autopay_payment_method_id', 'autopay_paused_until', 'next_charge_date',
  'latitude', 'longitude', 'property_type', ...KNOWN_CALLER_PHONE_COLS,
];
const SENT_EMAIL_STATUSES = ['sent', 'delivered', 'opened', 'clicked', 'bounced'];
const DELIVERED_OUTBOUND_STATUSES = ['sent', 'delivered', 'read'];
const OPEN_EST_STATUSES = new Set(['sent', 'viewed']);
const MULTI_PROP_SC_NOTE = 'SERVICE CONTACT NOTE: This phone belongs to a service contact on a multi-property account whose property cannot be confirmed. Do not share addresses, schedule, visit history, billing, or holder emails.';
// Said about a phone no active customer account carries. Never says "never been a customer": a former account, or one under another phone, is still possible.
const leadIdentityFact = (emailOnFile) => `WHO IS TEXTING: a new lead, not a current Waves customer (we checked: no active customer account has this phone number). We already have their phone number, it is the one they are texting from. Email on file: ${emailOnFile ? 'yes' : 'no'}.`;
const SINGLE_PROP_SC_NOTE = 'SERVICE CONTACT NOTE: This phone belongs to a service contact (tenant/site contact), not the account holder. Do not share billing, invoices, account-holder emails, or pricing.';

function exactPhoneSql(col, n, isIntl) {
  const prefix = isIntl
    ? `LTRIM(COALESCE(${col}, '')) LIKE '+%'`
    : `NOT (LTRIM(COALESCE(${col}, '')) LIKE '+%' AND LTRIM(COALESCE(${col}, '')) NOT LIKE '+1%')`;
  return `(${prefix} AND REGEXP_REPLACE(COALESCE(${col}, ''), '[^0-9]', '', 'g') IN (${Array(n).fill('?').join(', ')}))`;
}
const byExactPhonePair = (p) => function matchPair() {
  this.whereRaw(exactPhoneSql('from_phone', p.variants.length, p.isIntl), p.variants)
    .orWhereRaw(exactPhoneSql('to_phone', p.variants.length, p.isIntl), p.variants);
};
const byExactPhoneAndLine = (p, lv) => function matchLinePair() {
  this.where(function inb() { this.whereRaw(exactPhoneSql('from_phone', p.variants.length, p.isIntl), p.variants).whereRaw(exactPhoneSql('to_phone', lv.length, false), lv); })
    .orWhere(function outb() { this.whereRaw(exactPhoneSql('from_phone', lv.length, false), lv).whereRaw(exactPhoneSql('to_phone', p.variants.length, p.isIntl), p.variants); });
};
const byExternalCallPhone = (p) => function matchExternal() {
  this.where(function inb() { this.whereRaw("COALESCE(direction, '') ILIKE 'inbound%'").whereRaw(exactPhoneSql('from_phone', p.variants.length, p.isIntl), p.variants); })
    .orWhere(function outb() { this.whereRaw("COALESCE(direction, '') NOT ILIKE 'inbound%'").whereRaw(exactPhoneSql('to_phone', p.variants.length, p.isIntl), p.variants); });
};
function keepDeliveredSms() {
  this.whereNot('direction', 'outbound').orWhereIn('status', DELIVERED_OUTBOUND_STATUSES);
}
const safeRows = (p) => Promise.resolve(p).catch(() => []);
const renderListSection = (title, lines) => (lines.length ? `${title}:\n${lines.join('\n')}` : '');
const parseJsonObject = (val) => { if (typeof val === 'string') { try { return JSON.parse(val); } catch { return null; } } return val && typeof val === 'object' ? val : null; };
const extractEmailAddrs = (raw) => (String(raw || '').toLowerCase().match(EMAIL_ADDR_RE) || []);

function redactUntrustedText(raw, maxChars = 400) {
  const pre = String(raw || '').replace(CARD_PAN_RE, '[card redacted]').replace(SSN_RE, '[redacted]').replace(LINK_RE, '(link omitted)');
  const out = ContextAggregator.redactAccessCodes(pre).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim();
  return out.length > maxChars ? `${out.slice(0, maxChars - 1)}…` : out;
}

const screenUntrustedLine = (raw, maxChars = 400) => { const c = redactUntrustedText(raw, maxChars); return (!c || EXEMPLAR_INJECTION_RE.test(c) || hasBannedCustomerCopy(c)) ? '' : c; };

function withBudget(promise, ms, fallback) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; clearTimeout(t); resolve(v); } };
    const t = setTimeout(() => finish(fallback), ms);
    if (t.unref) t.unref();
    Promise.resolve(promise).then(finish, () => finish(fallback));
  });
}

function classifyActiveLine(lineNumber) {
  if (!lineNumber) return { eligible: true, number: TWILIO_NUMBERS.mainLine.number, label: TWILIO_NUMBERS.mainLine.label, brand: 'Waves' };
  const canonical = toE164(String(lineNumber)) || String(lineNumber);
  if (phoneIdentityKey(canonical) === phoneIdentityKey(TWILIO_NUMBERS.tollFree?.number || '')) {
    return { eligible: false, code: 'LINE_NOT_ELIGIBLE', reason: 'Rich AI drafts are disabled on the AI chat line.' };
  }
  const cfg = TWILIO_NUMBERS.findByNumber(canonical);
  if (!cfg || !TWILIO_NUMBERS.isCustomerFacingSmsLine(cfg, canonical)) {
    return { eligible: false, code: 'LINE_NOT_ELIGIBLE', reason: 'Rich AI drafts are disabled on internal or non-customer lines.' };
  }
  if (cfg.type === 'domain_tracking' && !HUB_DOMAIN_RE.test(String(cfg.domain || '').trim())) {
    return { eligible: false, code: 'SPOKE_LINE_HELD', reason: 'Rich AI drafts are held on spoke-brand lines until spoke brand isolation ships.' };
  }
  return { eligible: true, number: cfg.number || canonical, label: cfg.label || 'Waves', brand: 'Waves' };
}

function extractRowEndpoints(row) {
  const isIn = row.direction === 'inbound';
  return { ourLine: isIn ? row.to_phone : row.from_phone, external: isIn ? row.from_phone : row.to_phone };
}

async function resolveLinkedSmsLog(dbi, msg) {
  if (msg.twilio_sid) {
    const linked = await excludeUnresolvedSendReservations(
      dbi('sms_log').where({ twilio_sid: msg.twilio_sid, direction: msg.direction }),
    ).where(keepDeliveredSms).whereRaw("COALESCE(message_type, '') NOT LIKE 'job\\_%'")
      .first('direction', 'from_phone', 'to_phone');
    if (linked) return { status: 'ok', endpoints: extractRowEndpoints(linked) };
    const blocked = await dbi('sms_log').where({ twilio_sid: msg.twilio_sid, direction: msg.direction }).first('id');
    return blocked ? { status: 'blocked' } : { status: 'none' };
  }
  if (!msg.created_at) return { status: 'none' };
  const meta = (msg.metadata && typeof msg.metadata === 'object') ? msg.metadata : {};
  const endpointKey = phoneIdentityKey(String(meta.sms_our_endpoint_id || msg.our_endpoint_id || ''));
  const peerKey = phoneIdentityKey(String(msg.contact_phone || ''));
  const q = excludeUnresolvedSendReservations(
    dbi('sms_log').whereNull('twilio_sid').where({ direction: msg.direction, created_at: msg.created_at }),
  ).where(keepDeliveredSms).whereRaw("COALESCE(message_type, '') NOT LIKE 'job\\_%'")
    .whereRaw("NULLIF(message_body, '') IS NOT DISTINCT FROM ?", [msg.body || null]);
  const rows = await (msg.customer_id ? q.where('customer_id', msg.customer_id) : q.whereNull('customer_id'))
    .select('direction', 'from_phone', 'to_phone', 'message_body');
  const exact = rows.filter((r) => {
    const ep = extractRowEndpoints(r);
    if (String(r.message_body || '') !== String(msg.body || '')) return false;
    if (endpointKey && phoneIdentityKey(String(ep.ourLine || '')) !== endpointKey) return false;
    return Boolean(msg.customer_id) || !peerKey || phoneIdentityKey(String(ep.external || '')) === peerKey;
  });
  return exact.length === 1 ? { status: 'ok', endpoints: extractRowEndpoints(exact[0]) } : { status: 'none' };
}

async function resolveMessageAnchorRow(dbi, messageId) {
  const direct = await excludeUnresolvedSendReservations(dbi('sms_log').where({ id: messageId }))
    .where(keepDeliveredSms).whereRaw("COALESCE(message_type, '') NOT LIKE 'job\\_%'").whereRaw(notStandaloneSmsSql())
    .first('direction', 'from_phone', 'to_phone');
  if (direct) return extractRowEndpoints(direct);

  const msg = await dbi('messages')
    .leftJoin('conversations', 'messages.conversation_id', 'conversations.id')
    .leftJoin('customers', 'conversations.customer_id', 'customers.id')
    .where({ 'messages.id': messageId, 'messages.channel': 'sms' })
    .whereRaw("COALESCE(messages.message_type, '') NOT LIKE 'job\\_%'")
    .whereRaw(notStandaloneSmsSql('messages')).whereRaw(notStandaloneSmsSql('conversations'))
    .where(function deliveredMessage() {
      this.where('messages.direction', 'inbound').orWhereIn('messages.delivery_status', ['sent', 'delivered', 'read']);
    })
    .first(
      'messages.direction', 'messages.twilio_sid', 'messages.metadata', 'messages.created_at', 'messages.body',
      'conversations.customer_id', 'conversations.our_endpoint_id', 'conversations.contact_phone', 'customers.phone as customer_phone',
    );
  if (!msg) return null;
  const linked = await resolveLinkedSmsLog(dbi, msg);
  if (linked.status === 'ok') return linked.endpoints;
  if (linked.status === 'blocked') return null;
  const meta = (msg.metadata && typeof msg.metadata === 'object') ? msg.metadata : {};
  return {
    ourLine: meta.sms_our_endpoint_id || msg.our_endpoint_id || null,
    external: meta.sms_contact_phone || msg.contact_phone || msg.customer_phone || null,
  };
}

function enforceSelectedLineMatch(classified, fromNumber) {
  if (!classified.eligible || !fromNumber) return classified;
  if (phoneIdentityKey(String(fromNumber)) !== phoneIdentityKey(String(classified.number || ''))) {
    return { eligible: false, code: 'LINE_MISMATCH', reason: 'Selected sending line does not match this conversation thread.' };
  }
  return classified;
}

async function resolveThreadLine(dbi, phoneSpec, messageId = null, fromNumber = null) {
  if (messageId) {
    const anchor = await resolveMessageAnchorRow(dbi, messageId);
    if (!anchor) return { eligible: false, code: 'MESSAGE_NOT_FOUND', reason: 'Target SMS message was not found.' };
    if (phoneIdentityKey(String(anchor.external || '')) !== phoneSpec.identityKey) {
      return { eligible: false, code: 'MESSAGE_PHONE_MISMATCH', reason: 'Target SMS message does not match this phone.' };
    }
    if (!anchor.ourLine) return { eligible: false, code: 'LINE_UNKNOWN', reason: 'Target SMS message has no verified sending line.' };
    return enforceSelectedLineMatch(classifyActiveLine(anchor.ourLine), fromNumber);
  }
  const rows = await excludeUnresolvedSendReservations(dbi('sms_log').where(byExactPhonePair(phoneSpec)))
    .where(keepDeliveredSms).whereRaw("COALESCE(message_type, '') NOT LIKE 'job\\_%'").whereRaw(notStandaloneSmsSql())
    .orderBy('created_at', 'desc').limit(10).select('direction', 'from_phone', 'to_phone');
  if (!rows.length) {
    if (!fromNumber) return { eligible: false, code: 'LINE_UNKNOWN', reason: 'Select a sending line before drafting a first-contact reply.' };
    return classifyActiveLine(fromNumber);
  }
  const distinctKeys = new Set(rows.map((r) => phoneIdentityKey(String(extractRowEndpoints(r).ourLine || ''))).filter(Boolean));
  if (distinctKeys.size > 1) return { eligible: false, code: 'LINE_AMBIGUOUS', reason: 'Multiple Waves lines exist on this phone — pass messageId to pick the target thread.' };
  const threadLine = extractRowEndpoints(rows[0]).ourLine;
  if (!threadLine) return { eligible: false, code: 'LINE_UNKNOWN', reason: 'Conversation thread has no verified sending line.' };
  return enforceSelectedLineMatch(classifyActiveLine(threadLine), fromNumber);
}

const customerMatchesKey = (cust, key) => KNOWN_CALLER_PHONE_COLS.some((c) => phoneIdentityKey(String(cust[c] || '')) === key);
const resolvePhoneRole = (cust, key) => (HOLDER_PHONE_COLS.some((c) => phoneIdentityKey(String(cust[c] || '')) === key) ? 'account_holder' : 'service_contact');

function publicIdentity(status, customer, phoneRole, sharedCount) {
  const name = customer ? [customer.first_name, customer.last_name].filter(Boolean).join(' ').trim() : '';
  return { status, customerId: customer ? customer.id : null, customerName: name || null, city: (customer && customer.city) || null, phoneRole: phoneRole || null, sharedCount };
}

async function resolveThreadIdentity(dbi, phoneSpec, selectedCustomerId = null) {
  const slotMatch = KNOWN_CALLER_PHONE_COLS.map((col) => exactPhoneSql(col, phoneSpec.variants.length, phoneSpec.isIntl)).join(' OR ');
  const baseQuery = dbi('customers').whereNull('deleted_at').where({ active: true })
    .whereRaw(`(${slotMatch})`, KNOWN_CALLER_PHONE_COLS.flatMap(() => phoneSpec.variants)).select(...CUSTOMER_SAFE_COLS);
  if (selectedCustomerId) {
    const picked = await baseQuery.where('id', selectedCustomerId).first();
    if (!picked || !customerMatchesKey(picked, phoneSpec.identityKey)) return { status: 'identity_mismatch', customer: null, phoneRole: null, sharedCount: 0 };
    return { status: 'customer', customer: picked, phoneRole: resolvePhoneRole(picked, phoneSpec.identityKey), sharedCount: 1 };
  }
  const rows = await baseQuery.limit(5);
  const matches = rows.filter((c) => customerMatchesKey(c, phoneSpec.identityKey));
  if (matches.length === 1) return { status: 'customer', customer: matches[0], phoneRole: resolvePhoneRole(matches[0], phoneSpec.identityKey), sharedCount: 1 };
  if (matches.length > 1) return { status: 'ambiguous_shared_phone', customer: null, phoneRole: null, sharedCount: matches.length };
  return { status: 'lead', customer: null, phoneRole: null, sharedCount: 0 };
}

function buildEtCalendar(now = new Date()) {
  return Array.from({ length: 7 }, (_, i) => {
    const dt = addETDays(now, i);
    const label = `${formatETDayDate(dt)} (${etDateString(dt)})`;
    return i === 0 ? `Today: ${label}` : (i === 1 ? `Tomorrow: ${label}` : label);
  }).join(' | ');
}

function extractEstimateServiceNames(est) {
  const names = new Set();
  for (const line of inferEstimateServiceLines(est || {})) {
    if (!line || line.key === 'unknown') continue;
    const label = line.summaryLabel || SERVICE_LINE_LABELS[line.key] || line.key;
    if (label) names.add(String(label).trim());
  }
  if (!names.size && est && est.service_interest) names.add(String(est.service_interest).trim());
  return [...names].filter(Boolean);
}

async function estimateLinkableNow(dbi, est, now) {
  if (!est || !est.token) return false;
  const { isEstimateCustomerViewable } = require('../routes/estimate-public');
  const { estimateDeliverableUnderGate } = require('./pricing-authority-gate');
  if (!isEstimateCustomerViewable(est, now)) return false;
  try { return Boolean(await withBudget(estimateDeliverableUnderGate(dbi, est), 400, false)); } catch { return false; }
}

function resolveEstimateStatus(est, now) {
  const raw = String(est.status || '').toLowerCase();
  const expired = raw === 'expired' || Boolean(est.expires_at && new Date(est.expires_at) < (now || new Date()));
  return expired && raw !== 'accepted' ? 'expired' : raw;
}

function shapeEstimateSummary(est, now, linkable) {
  const status = resolveEstimateStatus(est, now);
  const priceAllowed = OPEN_EST_STATUSES.has(status);
  const onetime = Number(est.onetime_total);
  return {
    id: est.id, slug: est.estimate_slug || null, status, address: redactUntrustedText(est.address || '', 120) || null,
    services: extractEstimateServiceNames(est), createdAt: est.created_at || null, priceAllowed,
    linkable: priceAllowed && Boolean(linkable),
    onetimeTotal: priceAllowed && !(Number(est.monthly_total) > 0) && onetime > 0 ? onetime : null,
  };
}

async function shapeEstimatesWithLinkability(dbi, rows, now) {
  return Promise.all((rows || []).map(async (e) => shapeEstimateSummary(e, now, await estimateLinkableNow(dbi, e, now))));
}

function extractEmailRawBody(r) {
  if (String(r.body_text || '').trim()) return extractTopReplyText(r.body_text);
  if (String(r.body_html || '').trim()) return extractTopReplyText(htmlReplyToText(r.body_html));
  return String(r.snippet || '');
}

function formatInboxEmail(r) {
  const raw = extractEmailRawBody(r);
  const labels = Array.isArray(r.label_ids) ? r.label_ids : [];
  return { id: r.id, direction: labels.includes('SENT') ? 'outbound' : 'inbound', at: r.received_at, subject: screenUntrustedLine(r.subject || '', 120), body: screenUntrustedLine(raw, 450) };
}

function emailParticipantVerified(row, contactEmailSet) {
  if (!contactEmailSet.size) return false;
  const isSent = Array.isArray(row.label_ids) && row.label_ids.includes('SENT');
  return extractEmailAddrs(isSent ? row.to_address : row.from_address).some((a) => contactEmailSet.has(a));
}

function verifiedEmailScope(customerWhere, leadIds) {
  return function applyScope() {
    if (customerWhere) this.where(customerWhere);
    if (leadIds.length) { if (customerWhere) this.orWhereIn('lead_id', leadIds); else this.whereIn('lead_id', leadIds); }
  };
}

async function loadVerifiedEmails(dbi, { customerId, leadIds = [], contactEmails = [], cutoff }) {
  const emailSet = new Set(contactEmails.flatMap(extractEmailAddrs));
  if ((!customerId && !leadIds.length) || !emailSet.size) return { inbox: [], transactional: [], rawInboundHoldTexts: [] };
  const [inboxRows, txRows] = await Promise.all([
    safeRows(dbi('emails').where(verifiedEmailScope(customerId ? { customer_id: customerId } : null, leadIds))
      .whereNull('quarantined_at').where('received_at', '>=', cutoff)
      .whereRaw("NOT jsonb_exists(COALESCE(label_ids, '[]'::jsonb), 'DRAFT')")
      .orderBy('received_at', 'desc').limit(8)
      .select('id', 'from_address', 'to_address', 'subject', 'body_text', 'body_html', 'snippet', 'label_ids', 'received_at', 'classification')),
    safeRows(dbi('email_messages')
      .where(verifiedEmailScope(customerId ? { recipient_type: 'customer', recipient_id: String(customerId) } : null, leadIds))
      .where('created_at', '>=', cutoff)
      .where(function hasSendEvidence() { this.whereNotNull('sent_at').orWhereNotNull('delivered_at').orWhereNotNull('bounced_at').orWhereIn('status', SENT_EMAIL_STATUSES); })
      .orderBy('created_at', 'desc').limit(8)
      .select('id', 'template_key', 'recipient_email_snapshot', 'subject_snapshot', 'status', 'sent_at', 'delivered_at', 'bounced_at', 'opened_at', 'created_at')),
  ]);
  const verifiedInboxRows = inboxRows
    .filter((r) => emailParticipantVerified(r, emailSet) && !RECRUITING_TEXT_RE.test(`${r.subject || ''} ${r.classification || ''}`))
    .slice(0, 5);
  const rawInboundHoldTexts = verifiedInboxRows
    .filter((r) => !(Array.isArray(r.label_ids) && r.label_ids.includes('SENT')))
    .map((r) => ContextAggregator.redactAccessCodes(`${r.subject || ''} ${extractEmailRawBody(r)}`.trim()))
    .filter(Boolean);
  const inbox = verifiedInboxRows.map(formatInboxEmail).filter((r) => r.subject || r.body);
  const transactional = txRows
    .filter((r) => extractEmailAddrs(r.recipient_email_snapshot).some((a) => emailSet.has(a)))
    .slice(0, 5).map((r) => ({
      id: r.id, template: r.template_key || 'email', subject: redactUntrustedText(r.subject_snapshot || '', 120),
      status: (r.bounced_at || r.status === 'bounced') ? 'bounced' : (r.opened_at ? 'opened' : (r.status || 'sent')),
      at: r.sent_at || r.delivered_at || r.created_at,
    }));
  return { inbox, transactional, rawInboundHoldTexts };
}

async function loadThreadSms(dbi, phoneSpec, activeLineNumber, cutoff) {
  const lineVars = phoneMatchDigits(String(activeLineNumber || ''));
  const rows = await excludeUnresolvedSendReservations(dbi('sms_log').where(lineVars.length ? byExactPhoneAndLine(phoneSpec, lineVars) : byExactPhonePair(phoneSpec)))
    .where('created_at', '>=', cutoff).where(keepDeliveredSms)
    .whereRaw(notStandaloneSmsSql())
    .whereRaw("COALESCE(message_type, '') NOT LIKE 'job\\_%'")
    .whereRaw("NULLIF(TRIM(COALESCE(message_body, '')), '') IS NOT NULL")
    .orderBy('created_at', 'desc').limit(15).select('id', 'direction', 'message_body', 'created_at');
  return rows.reverse().map((r) => ({
    id: r.id, direction: r.direction === 'outbound' ? 'outbound' : 'inbound', at: r.created_at,
    body: redactUntrustedText(r.message_body, 500),
    fullText: ContextAggregator.redactAccessCodes(String(r.message_body || '')).trim(),
  }));
}

function isIneligibleCall(c) {
  if (ContextAggregator.isExcludedCall(c)) return true;
  if (String(c.nature || c.enriched_nature || '').trim().toLowerCase() === 'job_applicant') return true;
  if (RECRUITING_TEXT_RE.test(`${c.classification || ''} ${c.summary || c.call_summary || ''}`)) return true;
  const enriched = parseJsonObject(c.ai_extraction_enriched);
  return String((enriched && enriched.call_nature) || '').trim().toLowerCase() === 'job_applicant';
}

function shapeLeadCall(c, idx) {
  const summary = screenUntrustedLine(c.call_summary || '', 360);
  const transcript = idx === 0 ? screenUntrustedLine(c.transcription || '', 1200) : '';
  const missed = MISSED_CALL_RE.test(String(c.call_outcome || '')) || MISSED_CALL_RE.test(String(c.status || ''));
  if (!summary && !transcript && !missed) return null;
  return { id: c.id, date: c.created_at, direction: c.direction, summary: summary || (missed ? `Missed / ${c.call_outcome || c.status} call` : 'Recorded call'), transcript };
}

async function loadCustomerOpenTimes(customer, inboundText, dbi) {
  if (!isEnabled('selfBooking')) return '';
  const work = (async () => {
    const serviceKey = await resolveOpenTimesServiceKey(customer.id, inboundText, dbi);
    const pin = serviceKey ? await resolveCachedCustomerPin(customer.id, dbi) : null;
    if (!pin) return '';
    const booking = require('../routes/booking')._internals;
    const avail = await booking.availabilityForPin({ lat: pin.lat, lng: pin.lng, serviceKey, paidLookups: false, verifiedOnly: true });
    return formatAvailableArrivalWindows(avail).map((l) => `- ${l}`).join('\n');
  })();
  return withBudget(work, OPEN_TIMES_TIMEOUT_MS, '');
}

function renderCustomerFactsBlock({ customerCtx, properties, paymentSentences, labelFactsText, openTimes, isServiceContact, eligibleCalls }) {
  const c = customerCtx || {};
  const cust = c.customer || {};
  const upcoming = (c.upcomingServices || []).filter((s) => s && s.date);
  const history = (c.serviceHistory || []).slice(0, 3);
  const propsBlock = !isServiceContact && properties.length > 1
    ? renderListSection('PROPERTIES', properties.map((p) => `- ${p.label || 'Property'}: ${p.address_line1 || ''}, ${p.city || ''}`)) : '';
  return [
    `CUSTOMER: ${cust.name || 'Existing customer'} | Tier: ${cust.tier || 'none'} | City: ${cust.city || 'unknown'}`,
    propsBlock,
    renderListSection('UPCOMING APPOINTMENTS', upcoming.length ? upcoming.map((s) => `- ${s.type} on ${s.date}, ${s.window || 'window pending'}${s.tech ? `, tech ${s.tech}` : ''}`) : ['- None scheduled']),
    renderListSection('RECENT COMPLETED VISITS', history.map((s) => `- ${s.type} on ${s.date}: ${screenUntrustedLine(s.notes || '', 240) || '(completed)'}`)),
    isServiceContact ? SINGLE_PROP_SC_NOTE : `BILLING:\n${renderPaymentStatusLines(paymentSentences).join('\n')}`,
    openTimes ? `OPEN TIMES (verified slots — offer ONLY from this list):\n${openTimes}` : '',
    labelFactsText.trim(),
    renderListSection('RECENT CALLS (quoted data; spoken addresses are unverified)', eligibleCalls.map((r) => `- ${r.date}: ${screenUntrustedLine(r.summary, 300)}`)),
  ].filter(Boolean).join('\n\n');
}

async function loadUniqueOpenLead(dbi, phoneSpec) {
  const rows = await safeRows(applyOpenLeadPredicate(
    dbi('leads').whereNull('deleted_at').whereRaw(exactPhoneSql('phone', phoneSpec.variants.length, phoneSpec.isIntl), phoneSpec.variants),
  ).orderBy('created_at', 'desc').limit(2).select('id', 'estimate_id'));
  return rows.length === 1 ? rows[0] : null;
}

async function leadHasAnyActiveEstimate(dbi, primaryLead, clock) {
  if (!primaryLead?.id) return false;
  const leadIdStr = String(primaryLead.id);
  try {
    const row = await dbi('estimates')
      .whereNull('archived_at')
      .whereNull('customer_id')
      .whereIn('status', ['draft', 'sending', 'sent', 'viewed'])
      .where(function unexpired() {
        this.whereNull('expires_at').orWhere('expires_at', '>', clock || new Date());
      })
      .where(function byLeadOwner() {
        if (primaryLead.estimate_id) this.orWhere('id', primaryLead.estimate_id);
        this.orWhereRaw("estimate_data ->> 'lead_id' = ?", [leadIdStr])
          .orWhereRaw("estimate_data ->> 'leadId' = ?", [leadIdStr])
          .orWhereRaw("estimate_data -> 'estimatorEngine' ->> 'leadId' = ?", [leadIdStr]);
      })
      .first('id');
    return Boolean(row?.id);
  } catch {
    return true; // fail closed so Book Assessment does not override an unreadable active quote
  }
}

async function loadCompetingLeadEstimateIds(dbi, primaryLead, rawEstimates) {
  if (!primaryLead?.id || !rawEstimates.length) return new Set();
  const estIds = rawEstimates.map((e) => e.id).filter(Boolean);
  if (!estIds.length) return new Set();
  try {
    const rows = await dbi('leads')
      .whereNull('deleted_at')
      .whereIn('estimate_id', estIds)
      .whereNot('id', primaryLead.id)
      .select('estimate_id');
    return new Set((rows || []).map((r) => String(r.estimate_id)));
  } catch {
    return new Set(estIds.map(String)); // fail closed on lookup error
  }
}

function isLeadEstimateExplicitlyOwned(est, primaryLead, disputedEstIds, phoneSpec) {
  if (!est || !primaryLead || est.customer_id != null) return false;
  if (disputedEstIds && disputedEstIds.has(String(est.id))) return false;
  const leadIdStr = String(primaryLead.id);
  const recordedIds = extractEstimateLeadIds(est);
  if (recordedIds.some((id) => id !== leadIdStr)) return false;
  const direct = Boolean(primaryLead.estimate_id && String(est.id) === String(primaryLead.estimate_id));
  if (!direct && !recordedIds.includes(leadIdStr)) return false;
  return !est.customer_phone || !phoneSpec || phoneIdentityKey(String(est.customer_phone)) === phoneSpec.identityKey;
}

async function loadLeadScope(dbi, phoneSpec, activeLineNumber, cutoff, clock) {
  const [sms, calls, leads, primaryLead] = await Promise.all([
    loadThreadSms(dbi, phoneSpec, activeLineNumber, cutoff),
    safeRows(whereNotSandboxCall(dbi('call_log')).whereRaw(notStandaloneCallSql()).where(byExternalCallPhone(phoneSpec)).where('created_at', '>=', cutoff)
      .where(function keepNonSpam() { this.whereNull('call_outcome').orWhereNotIn('call_outcome', ['wrong_number', 'spam']); })
      .orderBy('created_at', 'desc').limit(10)
      .select('id', 'direction', 'status', 'call_outcome', 'classification', 'call_summary', 'transcription', 'ai_extraction', 'processing_status', 'ai_extraction_enriched', 'v2_extraction_status', 'created_at')),
    safeRows(dbi('leads').whereNull('deleted_at').where('created_at', '>=', cutoff).whereRaw(exactPhoneSql('phone', phoneSpec.variants.length, phoneSpec.isIntl), phoneSpec.variants)
      .orderBy('created_at', 'desc').limit(3)
      // Strict column allowlist: never read raw leads.notes mixed with free text.
      .select('id', 'email', 'status', 'converted_at', 'service_interest', 'city', 'zip', 'first_contact_channel', 'estimate_id', 'created_at')),
    loadUniqueOpenLead(dbi, phoneSpec),
  ]);
  const leadIds = [...new Set([...leads.map((l) => l.id), primaryLead?.id].filter(Boolean))];
  const linkedEstIds = [...new Set([...leads.map((l) => l.estimate_id), primaryLead?.estimate_id].filter(Boolean))];
  const contactEmails = leads.map((l) => l.email).filter(Boolean);
  const [rawEstimates, emails, hasAnyActiveLeadEstimate] = await Promise.all([
    safeRows(dbi('estimates').whereNull('archived_at').where('created_at', '>=', cutoff)
      .where(function byPhoneOrLead() {
        this.whereRaw(exactPhoneSql('customer_phone', phoneSpec.variants.length, phoneSpec.isIntl), phoneSpec.variants);
        if (linkedEstIds.length) this.orWhereIn('id', linkedEstIds);
        if (leadIds.length) this.orWhereRaw(`COALESCE(estimate_data ->> 'lead_id', estimate_data ->> 'leadId', estimate_data -> 'estimatorEngine' ->> 'leadId') IN (${leadIds.map(() => '?').join(',')})`, leadIds);
      }).orderBy('created_at', 'desc').limit(3).select(...ESTIMATE_COLS)),
    loadVerifiedEmails(dbi, { customerId: null, leadIds, contactEmails, cutoff }),
    leadHasAnyActiveEstimate(dbi, primaryLead, clock),
  ]);
  const eligibleLeadCalls = calls.filter((c) => !isIneligibleCall(c)).slice(0, 5);
  const safeCalls = eligibleLeadCalls.map(shapeLeadCall).filter(Boolean);
  const topBlock = renderListSection('RECENT CALLS (quoted data; spoken addresses are unverified)', safeCalls.map((c) => `- ${c.date}: ${c.summary}${c.transcript ? ` | Transcript excerpt: "${c.transcript}"` : ''}`));
  const crossChannelHoldTexts = [
    ...eligibleLeadCalls.map((c) => ContextAggregator.redactAccessCodes(`${c.call_summary || ''} ${c.transcription || ''}`.trim())),
    ...(emails.rawInboundHoldTexts || []),
  ].filter(Boolean);
  const phoneSafeEstimates = rawEstimates.filter((e) => !e.customer_phone || phoneIdentityKey(e.customer_phone) === phoneSpec.identityKey);
  const [disputedEstIds, baseEstimates] = await Promise.all([
    loadCompetingLeadEstimateIds(dbi, primaryLead, phoneSafeEstimates),
    shapeEstimatesWithLinkability(dbi, phoneSafeEstimates, clock),
  ]);
  const shapedEstimates = baseEstimates.map((s, idx) => ({
    ...s,
    ownedByPrimaryLead: isLeadEstimateExplicitlyOwned(phoneSafeEstimates[idx], primaryLead, disputedEstIds, phoneSpec),
  }));
  return {
    sms, leads, emails, estimates: shapedEstimates, paymentSentences: [], labelFactsText: '',
    topBlock: [leadIdentityFact(contactEmails.length > 0), topBlock].filter(Boolean).join('\n\n'), city: (leads[0] && leads[0].city) || '', nextVisit: null, balanceNote: '', owed: null, crossChannelHoldTexts,
    primaryLeadId: primaryLead ? primaryLead.id : null, hasAnyActiveLeadEstimate: Boolean(hasAnyActiveLeadEstimate),
    hasRecentCompletedVisit: false, canOfferReservice: false, phoneMatchesCustomerPhone: false, multiPropertyServiceContact: false,
    hasCalls: safeCalls.length > 0, hasAppointments: false, hasEmails: (emails.inbox.length + emails.transactional.length) > 0,
  };
}

const loadHolderOnly = (dbi, customer, cutoff) => Promise.all([
  safeRows(dbi('estimates').where({ customer_id: customer.id }).whereNull('archived_at').where('created_at', '>=', cutoff).orderBy('created_at', 'desc').limit(5).select(...ESTIMATE_COLS)),
  loadVerifiedEmails(dbi, { customerId: customer.id, leadIds: [], contactEmails: customer.email ? [customer.email] : [], cutoff }),
]);

function extractHolderFields(isSC, customerCtx, shapedEstimates, emails) {
  if (isSC) return { estimates: [], emails: { inbox: [], transactional: [] }, paymentSentences: [], balanceNote: '', eligibleCalls: [], hasCalls: false };
  const ctx = customerCtx || {};
  const paymentSentences = renderPaymentStatusSentences(customerCtx) || [];
  const bal = paymentSentences.find((s) => s.kind === 'balance');
  const eligibleCalls = (ctx.recentCalls || []).filter((r) => r && r.summary && !isIneligibleCall(r)).slice(0, 3);
  const crossChannelHoldTexts = [
    ...eligibleCalls.map((r) => ContextAggregator.redactAccessCodes(`${r.summary || ''} ${r.transcript || ''}`.trim())),
    ...(emails.rawInboundHoldTexts || []),
  ].filter(Boolean);
  return {
    estimates: shapedEstimates, emails, paymentSentences,
    balanceNote: bal ? bal.text : '', eligibleCalls, hasCalls: eligibleCalls.length > 0, crossChannelHoldTexts,
  };
}

function scopeLabelFactsForThread(labelFacts, rawQueryText, sms, clock) {
  if (!labelFacts) return '';
  const inboundRows = sms.filter((m) => m.direction === 'inbound').reverse();
  const texts = rawQueryText ? [rawQueryText, ...inboundRows.map((m) => m.fullText)] : inboundRows.map((m) => m.fullText);
  const dates = rawQueryText ? [clock, ...inboundRows.map((m) => m.at)] : inboundRows.map((m) => m.at);
  const rendered = sms.map((m) => ({ text: m.fullText, date: m.at }));
  const scoped = labelFactsLib.labelFactsForInbound(labelFacts, texts, etDateString(clock), rendered, dates);
  return scoped ? labelFactsLib.renderLabelFactsSection(scoped) : '';
}

async function loadAccountCustomerIds(customer, phoneMatchesPrimary, dbi) {
  if (!phoneMatchesPrimary || !customer?.id) return [];
  const { customerIdsForAccount } = require('../routes/admin-communications');
  try {
    const ids = await customerIdsForAccount(customer.account_id || customer.id, dbi);
    return [customer.id, ...(ids || []).filter((id) => id && id !== customer.id).sort()];
  } catch { return []; }
}
async function loadCustomerReserviceEligibility(phoneMatchesPrimary, accountIds, dbi) {
  if (!phoneMatchesPrimary || !accountIds.length) return false;
  const { reserviceSelfServeEnabled, loadEligibleReserviceLanesStrict } = require('./reservice-scheduler');
  if (!reserviceSelfServeEnabled()) return false;
  for (const id of accountIds) {
    const lanes = await withBudget(loadEligibleReserviceLanesStrict(id, dbi), 400, null);
    if (lanes === null) return false;
    if (Array.isArray(lanes) && lanes.length > 0) return true;
  }
  return false;
}
async function loadCustomerRescheduleEligibility(phoneMatchesPrimary, accountIds, dbi, clock) {
  if (!phoneMatchesPrimary || !accountIds.length) return false;
  const { soonestUpcomingVisit } = require('../routes/admin-communications');
  try {
    const svc = await withBudget(soonestUpcomingVisit(accountIds, { dbi, now: clock }), 400, null);
    return Boolean(svc && svc.id);
  } catch { return false; }
}

const multiPropServiceContactScope = (sms) => ({
  sms, leads: [], estimates: [], emails: { inbox: [], transactional: [] }, paymentSentences: [], labelFactsText: '',
  topBlock: MULTI_PROP_SC_NOTE, city: '', nextVisit: null, balanceNote: '', owed: null,
  primaryLeadId: null, hasReschedulableVisit: false, hasRecentCompletedVisit: false, canOfferReservice: false,
  phoneMatchesCustomerPhone: false, multiPropertyServiceContact: true,
  hasCalls: false, hasAppointments: false, hasEmails: false,
});

function resolveLatestInboundText(sms, rawQueryText) {
  if (rawQueryText) return rawQueryText;
  const lastIn = sms.filter((m) => m.direction === 'inbound').slice(-1)[0];
  return lastIn ? lastIn.fullText : '';
}

async function loadCustomerScope(dbi, customer, phoneRole, phoneSpec, activeLineNumber, rawQueryText, cutoff, clock) {
  const isSC = phoneRole === 'service_contact';
  const phoneMatchesCustomerPhone = Boolean(!isSC && phoneIdentityKey(String(customer.phone || '')) === phoneSpec.identityKey);
  const [customerCtx, sms, [rawEstimates, rawEmails], properties, accountIds] = await Promise.all([
    ContextAggregator.getContextForCustomer(customer, { includeLiveEta: false, includeVisitLoops: true, includeSmsStaffFacts: true, includeRouteStatus: true }),
    loadThreadSms(dbi, phoneSpec, activeLineNumber, cutoff),
    isSC ? [[], { inbox: [], transactional: [] }] : loadHolderOnly(dbi, customer, cutoff),
    safeRows(dbi('customer_properties').where({ customer_id: customer.id, active: true }).select('id', 'label', 'address_line1', 'city', 'zip', 'is_primary').limit(5)),
    loadAccountCustomerIds(customer, phoneMatchesCustomerPhone, dbi),
  ]);
  if (isSC && properties.length !== 1) return multiPropServiceContactScope(sms);
  const fullInbound = resolveLatestInboundText(sms, rawQueryText);
  const [labelFacts, openTimes, canOfferReservice, hasReschedulableVisit, shapedEstimates] = await Promise.all([
    withBudget(labelFactsLib.readLastVisitLabelFacts({ customerId: customer.id, conn: dbi, inbound: fullInbound }), 800, null),
    loadCustomerOpenTimes(customer, fullInbound, dbi),
    loadCustomerReserviceEligibility(phoneMatchesCustomerPhone, accountIds, dbi),
    loadCustomerRescheduleEligibility(phoneMatchesCustomerPhone, accountIds, dbi, clock),
    shapeEstimatesWithLinkability(dbi, isSC ? [] : rawEstimates, clock),
  ]);
  const holder = extractHolderFields(isSC, customerCtx, shapedEstimates, rawEmails);
  const labelFactsText = scopeLabelFactsForThread(labelFacts, rawQueryText, sms, clock);
  const { upcomingServices = [], serviceHistory = [], visitLoops } = customerCtx || {};
  const weOwe = (visitLoops && visitLoops.weOwe) || [];
  return {
    sms, leads: [], ...holder, labelFactsText,
    topBlock: renderCustomerFactsBlock({ customerCtx, properties, paymentSentences: holder.paymentSentences, labelFactsText, openTimes, isServiceContact: isSC, eligibleCalls: holder.eligibleCalls }),
    city: customer.city || '', nextVisit: upcomingServices[0] || null, hasReschedulableVisit: Boolean(hasReschedulableVisit), owed: weOwe[0] || null,
    primaryLeadId: null, hasRecentCompletedVisit: serviceHistory.length > 0, canOfferReservice: Boolean(canOfferReservice),
    phoneMatchesCustomerPhone, multiPropertyServiceContact: false,
    hasAppointments: (upcomingServices.length + serviceHistory.length) > 0, hasEmails: (holder.emails.inbox.length + holder.emails.transactional.length) > 0,
  };
}

function buildOwnerContextNotes({ status, phoneRole, estimates, nextVisit, balanceNote, owed, lineLabel }) {
  if (status === 'ambiguous_shared_phone') return ['Two or more customers share this number. Pick the right customer first before relying on account facts.'];
  const estId = (e) => e.slug || e.id.slice(0, 8);
  const draftEst = estimates.find((e) => e.status === 'draft');
  const openEst = estimates.find((e) => e.priceAllowed);
  const notes = [];
  if (lineLabel) notes.push(`Line: ${lineLabel}`);
  if (status === 'lead') notes.push('Not a current customer (no active account has this number).');
  if (phoneRole === 'service_contact') notes.push('Service contact phone (not account holder) — billing and holder emails withheld.');
  if (draftEst) notes.push(`Draft quote ${estId(draftEst)} on file (not sent — review before quoting prices).`);
  if (openEst) notes.push(`Open quote ${estId(openEst)} (${openEst.status}) on file.`);
  if (nextVisit && nextVisit.date) notes.push(`Next visit: ${nextVisit.type} on ${nextVisit.date}${nextVisit.window ? ` (${nextVisit.window})` : ''}.`);
  if (balanceNote) notes.push(balanceNote);
  if (owed) notes.push(`Open promise owed: ${owed.description || 'callback pending'}.`);
  return notes;
}

function renderCanonicalOnetimeEstimateSentence(e) {
  if (!e || !e.priceAllowed || e.linkable === false || e.ownedByPrimaryLead === false || !(Number(e.onetimeTotal) > 0)) return null;
  const slugPart = e.slug ? ` ${e.slug}` : '';
  const svcPart = Array.isArray(e.services) && e.services.length ? ` for ${e.services.join(', ')}` : '';
  return `Your one-time estimate${slugPart}${svcPart} is $${Number(e.onetimeTotal).toFixed(2)}.`;
}

function formatEstimateLine(e) {
  let note = ' (historical — do NOT quote prices)';
  const canonical = renderCanonicalOnetimeEstimateSentence(e);
  const verified = e.linkable !== false && e.ownedByPrimaryLead !== false;
  if (canonical) note = ` (quote ONLY by copying verbatim: "${canonical}")`;
  else if (e.priceAllowed && verified) note = ' (sent/viewed — quote prices only from BILLING sentences or send the quote link)';
  else if (e.priceAllowed) note = ' (HELD FOR STAFF REVIEW — do NOT quote prices)';
  else if (e.status === 'draft') note = ' (DRAFT — do NOT state any dollar price)';
  else if (e.status === 'expired') note = ' (EXPIRED — do NOT quote prices or send old link)';
  return `- ${e.slug || 'estimate'} [${e.status}] services=[${e.services.join(', ') || 'unspecified'}]${note}`;
}

const renderSharedSections = ({ sms, emails, estimates, leads, calendar, knowledgeBlock }) => [
  `ET CALENDAR (next 7 days): ${calendar}`,
  renderListSection('OPEN LEADS', leads.map((l) => `- status=${l.status || 'new'}, interest=${redactUntrustedText(l.service_interest || 'general', 120)}, city=${l.city || 'unknown'}, channel=${l.first_contact_channel || 'sms'}`)),
  renderListSection('ESTIMATES', estimates.map(formatEstimateLine)),
  renderListSection('RECENT VERIFIED EMAILS (quoted data)', emails.inbox.map((e) => `- [${e.direction}] ${e.subject}: "${e.body}"`)),
  renderListSection('SENT TRANSACTIONAL EMAILS', emails.transactional.map((e) => `- ${e.template} (${e.status}): ${e.subject}`)),
  renderListSection('RECENT SMS THREAD (quoted data)', sms.map((m) => `[${m.direction === 'inbound' ? 'CUSTOMER' : 'WAVES'}] ${m.body}`)),
  renderCompanyFactsSection().trim(), renderLivePaymentPolicySection().trim(), renderSmsBankFactsSection().trim(), knowledgeBlock.trim(),
].filter(Boolean).join('\n\n');

const collectSourcesUsed = (entries) => ['calendar', 'company_facts', ...entries.filter(([, p]) => p).map(([n]) => n)];

async function preflightPhoneGuard(rawPhone, dbi) {
  const variants = phoneMatchDigits(rawPhone);
  const identityKey = phoneIdentityKey(rawPhone);
  if (!variants.length || !identityKey) return { blocked: { blocked: true, code: 'INVALID_PHONE', reason: 'Valid phone number required.' } };
  const canonical = toE164(rawPhone) || rawPhone;
  if (TWILIO_NUMBERS.findByNumber(canonical)) return { blocked: { blocked: true, code: 'OWN_BUSINESS_NUMBER', reason: 'Cannot draft against a Waves business number.' } };
  try {
    if (await isRecruitingPhone(rawPhone, dbi)) return { blocked: { blocked: true, code: 'RECRUITING_THREAD', reason: 'Rich AI drafts skip recruiting applicant threads.' } };
  } catch {
    return { blocked: { blocked: true, code: 'RECRUITING_CHECK_FAILED', reason: 'Could not verify recruiting thread boundary.' } };
  }
  return { phoneSpec: { variants, identityKey, isIntl: identityKey.startsWith('+') } };
}

function buildFullInboundTexts(rawQueryText, recentInboundRows) {
  const newest = recentInboundRows.slice().reverse().map((m) => m.fullText).filter(Boolean);
  if (rawQueryText && rawQueryText !== newest[0]) newest.unshift(rawQueryText);
  return newest;
}

function summarizeInboundSms(sms, queryText, rawQueryText) {
  const allInbound = sms.filter((m) => m.direction === 'inbound');
  const recentInboundTexts = allInbound.slice(-3).map((m) => m.body);
  const fullInboundTexts = buildFullInboundTexts(rawQueryText, allInbound);
  const latestInbound = queryText || recentInboundTexts[recentInboundTexts.length - 1] || '';
  return { recentInboundTexts, fullInboundTexts, latestInbound };
}

async function buildRichSmsContext(opts = {}) {
  const { phone, customerId, lastMessage, messageId, fromNumber, db: dbi = db, now } = opts;
  const clock = now || new Date();
  const pre = await preflightPhoneGuard(String(phone ?? '').trim(), dbi);
  if (pre.blocked) return pre.blocked;
  const { phoneSpec } = pre;
  const activeLine = await resolveThreadLine(dbi, phoneSpec, messageId, fromNumber);
  if (!activeLine.eligible) return { blocked: true, code: activeLine.code, reason: activeLine.reason };

  const idMatch = await resolveThreadIdentity(dbi, phoneSpec, customerId);
  if (idMatch.status === 'identity_mismatch') return { blocked: true, code: 'CUSTOMER_MISMATCH', reason: 'Selected customer does not match this phone number.' };
  const identity = publicIdentity(idMatch.status, idMatch.customer, idMatch.phoneRole, idMatch.sharedCount);
  const calendar = buildEtCalendar(clock);
  const rawQueryText = ContextAggregator.redactAccessCodes(String(lastMessage ?? '')).trim();
  const queryText = redactUntrustedText(lastMessage, 400);
  const cutoff = new Date(clock.getTime() - LEAD_LOOKBACK_DAYS * 86400000);
  if (idMatch.status === 'ambiguous_shared_phone') {
    const sms = await loadThreadSms(dbi, phoneSpec, activeLine.number, cutoff);
    const { recentInboundTexts, fullInboundTexts, latestInbound } = summarizeInboundSms(sms, queryText, rawQueryText);
    return {
      blocked: false, ambiguousSharedPhone: true, identity, activeLine, inboundText: latestInbound, recentInboundTexts, fullInboundTexts,
      ownerContext: buildOwnerContextNotes({ status: idMatch.status, estimates: [] }),
      estimates: [], paymentSentences: [], labelFactsText: '',
      hasUpcomingVisit: false, hasRecentCompletedVisit: false, canOfferReservice: false, phoneMatchesCustomerPhone: false, multiPropertyServiceContact: false, primaryLeadId: null, hasAnyActiveLeadEstimate: false,
      factsBlock: `ET CALENDAR (next 7 days): ${calendar}\n\nNOTE: Multiple customers share this phone. Do not state any account-specific billing, schedule, or visit details.\n\n${renderCompanyFactsSection().trim()}\n\n${renderLivePaymentPolicySection().trim()}`,
      sourcesUsed: ['calendar', 'company_facts'],
    };
  }

  const scope = idMatch.status === 'customer'
    ? await loadCustomerScope(dbi, idMatch.customer, idMatch.phoneRole, phoneSpec, activeLine.number, rawQueryText, cutoff, clock)
    : await loadLeadScope(dbi, phoneSpec, activeLine.number, cutoff, clock);
  const { recentInboundTexts, fullInboundTexts, latestInbound } = summarizeInboundSms(scope.sms, queryText, rawQueryText);
  const knowledge = latestInbound
    ? await withBudget(searchCustomerSafeKnowledge({ query: latestInbound, locationHint: scope.city, db: dbi }), KNOWLEDGE_TIMEOUT_MS, { block: '' })
    : { block: '' };
  const knowledgeBlock = knowledge.block || '';
  const sharedBlock = renderSharedSections({ sms: scope.sms, emails: scope.emails, estimates: scope.estimates, leads: scope.leads, calendar, knowledgeBlock });

  return {
    blocked: false, ambiguousSharedPhone: false, identity, activeLine, inboundText: latestInbound, recentInboundTexts, fullInboundTexts,
    isInternationalPhone: Boolean(phoneSpec.isIntl),
    crossChannelHoldTexts: scope.crossChannelHoldTexts || [],
    hasUpcomingVisit: Boolean(scope.hasReschedulableVisit),
    hasRecentCompletedVisit: Boolean(scope.hasRecentCompletedVisit),
    canOfferReservice: Boolean(scope.canOfferReservice),
    phoneMatchesCustomerPhone: Boolean(scope.phoneMatchesCustomerPhone),
    multiPropertyServiceContact: Boolean(scope.multiPropertyServiceContact),
    primaryLeadId: scope.primaryLeadId || null,
    hasAnyActiveLeadEstimate: Boolean(scope.hasAnyActiveLeadEstimate),
    ownerContext: buildOwnerContextNotes({ status: idMatch.status, phoneRole: idMatch.phoneRole, estimates: scope.estimates, nextVisit: scope.nextVisit, balanceNote: scope.balanceNote, owed: scope.owed, lineLabel: activeLine.label }),
    estimates: scope.estimates, paymentSentences: scope.paymentSentences, labelFactsText: scope.labelFactsText,
    factsBlock: [scope.topBlock, sharedBlock].filter(Boolean).join('\n\n'),
    sourcesUsed: collectSourcesUsed([
      ['sms', scope.sms.length > 0], ['calls', scope.hasCalls], ['emails', scope.hasEmails],
      ['appointments', scope.hasAppointments], ['billing', scope.paymentSentences.length > 0],
      ['estimates', scope.estimates.length > 0], ['leads', scope.leads.length > 0], ['knowledge', Boolean(knowledgeBlock)],
    ]),
  };
}

module.exports = {
  buildRichSmsContext, classifyActiveLine, redactUntrustedText, buildEtCalendar,
  loadVerifiedEmails, resolveEstimateStatus, screenUntrustedLine,
  shapeEstimateSummary, extractEstimateServiceNames, renderCanonicalOnetimeEstimateSentence,
};
