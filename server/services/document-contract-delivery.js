const db = require('../models/db');
const logger = require('./logger');
const sendgrid = require('./sendgrid-mail');
const EmailService = require('./email');
const { applyListSearch } = require('./list-search-sql');
const { renderCodeEmail } = require('./email-template-library');
const { sendCustomerMessage } = require('./messaging/send-customer-message');
const { toE164 } = require('../utils/phone');
const { googleMailboxIdentity } = require('../utils/customer-comms-lock');
const featureGates = require('../config/feature-gates');
const { isLegacyUnverifiedContract, isThirdPartyContract, isValidBareEmail } = require('../config/contract-third-party');
const { buildThirdPartyEmailPayload } = require('./document-third-party-email');
const {
  DOCUMENT_REQUEST_EMAIL,
  documentEmailSuppression,
  alertBlockedDocumentEmail,
  suppressionReason,
} = require('./document-email-suppression');
const { recordDocumentEmail } = require('./document-email-ledger');
const {
  BUSINESS_PHONE,
  documentContractExpiresAt,
  documentRequiresSignature,
  hashContractToken,
  mintContractToken,
  publicContractUrl,
  serializeContract,
} = require('./contracts');

const TERMINAL_STATUSES = new Set(['signed', 'cancelled', 'voided']);
const DELIVERY_EVENTS = ['email_sent', 'sms_sent', 'reminder_sent', 'delivery_failed'];
const REMINDER_CLAIM_EVENT = 'reminder_claimed';
const AUTOMATION_BATCH_LIMIT = 50;
const REMINDER_CLAIM_STALE_MS = 2 * 60 * 60 * 1000;

function clean(value) {
  return String(value || '').trim();
}

function escapeHtml(value) {
  return clean(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function firstName(customer = {}) {
  return clean(customer.first_name || customer.firstName).split(/\s+/)[0] || 'there';
}

function customerName(customer = {}) {
  return clean(`${customer.first_name || ''} ${customer.last_name || ''}`)
    || clean(customer.company_name)
    || clean(customer.email)
    || 'Customer';
}

function isoDate(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  return value;
}

function dateLabel(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'America/New_York',
  });
}

function requestStatus(contract = {}, now = new Date()) {
  const status = String(contract.status || 'draft').toLowerCase();
  if (TERMINAL_STATUSES.has(status)) return status;
  if (contract.share_token_expires_at && new Date(contract.share_token_expires_at) < now) return 'expired';
  return status || 'draft';
}

function statusFilter(query, status) {
  const value = String(status || 'open').toLowerCase();
  const now = new Date();
  if (value === 'all') return query;
  if (value === 'open') {
    return query
      .whereNotIn('cc.status', Array.from(TERMINAL_STATUSES))
      .where((builder) => {
        builder.whereNull('cc.share_token_expires_at').orWhere('cc.share_token_expires_at', '>=', now);
      });
  }
  if (value === 'expired') {
    return query
      .whereNotIn('cc.status', Array.from(TERMINAL_STATUSES))
      .whereNotNull('cc.share_token_expires_at')
      .where('cc.share_token_expires_at', '<', now);
  }
  return query.where('cc.status', value);
}

function requestBaseQuery() {
  return db('customer_contracts as cc')
    .leftJoin('customers as c', 'cc.customer_id', 'c.id')
    .leftJoin('document_templates as dt', 'cc.document_template_id', 'dt.id')
    .where('cc.contract_type', 'document_template')
    .whereNull('c.deleted_at');
}

function requestSelect(query) {
  return query.select(
    'cc.*',
    'c.first_name as customer_first_name',
    'c.last_name as customer_last_name',
    'c.company_name as customer_company_name',
    'c.email as customer_email',
    'c.phone as customer_phone',
    'c.address_line1 as customer_address_line1',
    'c.city as customer_city',
    'c.state as customer_state',
    'c.zip as customer_zip',
    'dt.default_delivery_channel as template_default_delivery_channel',
    'dt.reminder_schedule_days as template_reminder_schedule_days',
    'dt.expire_after_days as template_expire_after_days',
    'dt.requires_signature as document_template_requires_signature',
    'dt.category as document_template_category',
    'dt.document_type as document_template_document_type',
  );
}

const REQUEST_SEARCH = {
  nameGroups: [['c.first_name', 'c.last_name'], ['cc.recipient_name']],
  textExprs: [
    'cc.title',
    'cc.document_template_key',
    'cc.recipient_name',
    'cc.recipient_email',
    'cc.recipient_phone',
    'c.first_name',
    'c.last_name',
    'c.email',
    'c.phone',
    "CONCAT_WS(' ', c.first_name, c.last_name, c.company_name, c.address_line1, c.city, c.state, c.zip)",
  ],
  phoneExprs: ['cc.recipient_phone', 'c.phone'],
};

function customerFromRequestRow(row = {}) {
  return {
    id: row.customer_id,
    name: customerName({
      first_name: row.customer_first_name,
      last_name: row.customer_last_name,
      company_name: row.customer_company_name,
      email: row.customer_email,
    }),
    email: row.customer_email || null,
    phone: row.customer_phone || null,
    address: [
      row.customer_address_line1,
      [row.customer_city, row.customer_state].filter(Boolean).join(', '),
      row.customer_zip,
    ].filter(Boolean).join(' '),
  };
}

async function eventSummaryForContracts(contractIds = []) {
  if (!contractIds.length) return new Map();
  const events = await db('customer_contract_events')
    .whereIn('contract_id', contractIds)
    .whereIn('event_type', DELIVERY_EVENTS)
    .orderBy('created_at', 'asc');
  const byContract = new Map();
  for (const event of events) {
    const summary = byContract.get(event.contract_id) || {
      emailSent: 0,
      smsSent: 0,
      remindersSent: 0,
      deliveryFailures: 0,
      lastDeliveryEventAt: null,
      lastDeliveryEventType: null,
    };
    if (event.event_type === 'email_sent') summary.emailSent += 1;
    if (event.event_type === 'sms_sent') summary.smsSent += 1;
    if (event.event_type === 'reminder_sent') summary.remindersSent += 1;
    if (event.event_type === 'delivery_failed') summary.deliveryFailures += 1;
    summary.lastDeliveryEventAt = isoDate(event.created_at);
    summary.lastDeliveryEventType = event.event_type;
    byContract.set(event.contract_id, summary);
  }
  return byContract;
}

function serializeDocumentRequest(row, summary) {
  return {
    ...serializeContract(row),
    requestStatus: requestStatus(row),
    customer: customerFromRequestRow(row),
    deliverySummary: summary || {
      emailSent: 0,
      smsSent: 0,
      remindersSent: 0,
      deliveryFailures: 0,
      lastDeliveryEventAt: null,
      lastDeliveryEventType: null,
    },
  };
}

async function listDocumentRequests({ status = 'open', search = '', limit = 100, page = 1 } = {}) {
  const safeLimit = Math.max(1, Math.min(250, Number(limit) || 100));
  const safePage = Math.max(1, Number(page) || 1);
  const offset = (safePage - 1) * safeLimit;
  const filteredBase = applyListSearch(statusFilter(requestBaseQuery(), status), search, REQUEST_SEARCH);
  const countRow = await filteredBase.clone().countDistinct('cc.id as count').first();
  const rows = await requestSelect(filteredBase.clone())
    .orderBy('cc.created_at', 'desc')
    .limit(safeLimit)
    .offset(offset);
  const summary = await eventSummaryForContracts(rows.map((row) => row.id));
  return {
    requests: rows.map((row) => serializeDocumentRequest(row, summary.get(row.id))),
    total: Number(countRow?.count || 0),
    page: safePage,
    limit: safeLimit,
    totalPages: Math.max(1, Math.ceil(Number(countRow?.count || 0) / safeLimit)),
  };
}

async function documentRequestStats(now = new Date()) {
  const weekStart = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const soon = new Date(now.getTime() + 48 * 60 * 60 * 1000);
  const [
    openRow,
    viewedRow,
    expiringRow,
    failedRow,
    signedRow,
  ] = await Promise.all([
    requestBaseQuery()
      .whereNotIn('cc.status', Array.from(TERMINAL_STATUSES))
      .where((builder) => {
        builder.whereNull('cc.share_token_expires_at').orWhere('cc.share_token_expires_at', '>=', now);
      })
      .countDistinct('cc.id as count')
      .first(),
    requestBaseQuery()
      .where('cc.status', 'viewed')
      .countDistinct('cc.id as count')
      .first(),
    requestBaseQuery()
      .whereNotIn('cc.status', Array.from(TERMINAL_STATUSES))
      .whereNotNull('cc.share_token_expires_at')
      .where('cc.share_token_expires_at', '>=', now)
      .where('cc.share_token_expires_at', '<=', soon)
      .countDistinct('cc.id as count')
      .first(),
    requestBaseQuery()
      .join('customer_contract_events as ce', 'cc.id', 'ce.contract_id')
      .where('ce.event_type', 'delivery_failed')
      .where('ce.created_at', '>=', weekStart)
      .countDistinct('cc.id as count')
      .first(),
    requestBaseQuery()
      .where('cc.status', 'signed')
      .where('cc.signed_at', '>=', weekStart)
      .countDistinct('cc.id as count')
      .first(),
  ]);
  return {
    open: Number(openRow?.count || 0),
    viewedUnsigned: Number(viewedRow?.count || 0),
    expiringSoon: Number(expiringRow?.count || 0),
    failedDelivery: Number(failedRow?.count || 0),
    signedThisWeek: Number(signedRow?.count || 0),
  };
}

function publicCustomer(row = {}) {
  return {
    id: row.customer_id,
    first_name: row.customer_first_name,
    last_name: row.customer_last_name,
    company_name: row.customer_company_name,
    email: row.customer_email,
    phone: row.customer_phone,
  };
}

async function insertContractEvent(conn, contract, eventType, req = {}, metadata = {}) {
  await conn('customer_contract_events').insert({
    contract_id: contract.id,
    customer_id: contract.customer_id,
    event_type: eventType,
    actor_type: req.actorType || 'admin',
    actor_id: req.technicianId || null,
    ip: req.ip || null,
    user_agent: typeof req.get === 'function' ? req.get('user-agent') || null : null,
    metadata: JSON.stringify(metadata),
  });
}

function deliveryError(message, status = 400, code = 'DOCUMENT_DELIVERY_ERROR') {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function parseJsonObject(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function recipientFor(contract, customer, channel) {
  if (isThirdPartyContract(contract)) {
    if (channel === 'email') return clean(contract.recipient_email).toLowerCase();
    return '';
  }
  if (channel === 'email') return clean(contract.recipient_email || customer.email).toLowerCase();
  if (channel === 'sms') return clean(contract.recipient_phone || customer.phone);
  return '';
}

function trustedPhone(value) {
  const normalized = toE164(value);
  return /^\+\d{8,15}$/.test(normalized || '') ? normalized : null;
}

function requiresSignature(contract = {}) {
  return documentRequiresSignature(contract);
}

function isMarketingCustomerGuide(contract = {}) {
  if (contract.contract_type !== 'document_template') return false;
  const renderSummary = parseJsonObject(contract.document_render_summary);
  return renderSummary.bulkSend === true
    || (
      contract.document_template_category === 'marketing'
      && contract.document_template_document_type === 'customer_guide'
      && requiresSignature(contract) === false
    );
}

async function marketingSmsConsentBasisForContract(contract = {}) {
  const prefs = await db('notification_prefs')
    .where({ customer_id: contract.customer_id })
    .first('sms_enabled', 'seasonal_tips', 'created_at', 'updated_at')
    .catch(() => null);
  // Customer guides are seasonal/educational content — OWNER RULING 08-25:
  // seasonal_tips === true specifically (toggles are independent; a
  // promotions-only opt-in does not authorize this lane).
  if (!prefs || prefs.sms_enabled === false || prefs.seasonal_tips !== true) return null;
  return {
    status: 'opted_in',
    source: 'notification_prefs.seasonal_tips',
    capturedAt: prefs.updated_at || prefs.created_at || undefined,
  };
}

async function deliveryOptionsForContract(contract = {}, {
  channel,
  action = 'send',
  smsPurpose,
  smsConsentBasis,
  smsEntryPoint,
  smsMetadata,
} = {}) {
  if (!isMarketingCustomerGuide(contract)) {
    return { smsPurpose, smsConsentBasis, smsEntryPoint, smsMetadata };
  }

  if (channel === 'email') {
    throw deliveryError(
      'Bulk product safety guides are SMS-only until marketing email unsubscribe handling is available.',
      409,
      'MARKETING_GUIDE_EMAIL_DISABLED',
    );
  }

  const consentBasis = smsConsentBasis || await marketingSmsConsentBasisForContract(contract);
  if (!consentBasis) {
    throw deliveryError(
      'Recipient has not opted in to marketing SMS for product safety guides.',
      422,
      'MARKETING_SMS_OPT_IN_REQUIRED',
    );
  }

  return {
    smsPurpose: 'marketing_seasonal',
    smsConsentBasis: consentBasis,
    smsEntryPoint: smsEntryPoint || (action === 'reminder'
      ? 'bulk_product_safety_guide_manual_reminder'
      : 'bulk_product_safety_guide_manual_send'),
    smsMetadata: {
      original_message_type: 'bulk_product_safety_guide',
      guardedMarketingGuide: true,
      ...(smsMetadata || {}),
    },
  };
}

// Sweep #7765 B2: the local suppression list (a do_not_email row, a manual unsubscribe) blocks the document email
// the way it blocks a template send. A failed read sends nothing: the operator retries, and the reminder tick
// releases its claim and tries again on its next run.
async function assertEmailNotSuppressed(contract, recipient, { alert = true } = {}) {
  let suppression;
  try {
    suppression = await documentEmailSuppression(DOCUMENT_REQUEST_EMAIL, recipient);
  } catch (err) {
    // Never err.message: a knex error carries the query with its bindings, the recipient address among them.
    logger.warn(`[document-delivery] suppression check failed for contract ${contract.id} (${err.code || err.name || 'error'})`);
    throw deliveryError('Could not check the email suppression list. Nothing was sent; try again.', 503, 'EMAIL_PREFLIGHT_UNAVAILABLE');
  }
  if (!suppression) return;
  if (alert) await alertBlockedDocumentEmail(DOCUMENT_REQUEST_EMAIL, recipient, suppression);
  throw deliveryError(`Recipient email is suppressed (${suppressionReason(suppression)}).`, 422, 'EMAIL_SUPPRESSED');
}

function assertThirdPartyGateLive(contract) {
  if (isLegacyUnverifiedContract(contract)) {
    throw deliveryError(
      'This older document request has an unverified alternate recipient. Create a fresh request in Contracts before sending.',
      409,
      'LEGACY_RECIPIENT_UNVERIFIED',
    );
  }
  if (isThirdPartyContract(contract) && featureGates.contractThirdPartySendLive?.() !== true) {
    throw deliveryError('Third-party contract sending is currently disabled.', 403, 'THIRD_PARTY_SEND_DISABLED');
  }
}

function assertThirdPartyDeliveryAllowed(contract, channel) {
  if (!isThirdPartyContract(contract)) return false;
  if (channel === 'sms') {
    throw deliveryError('Third-party contract sending is email-only for now.', 422, 'THIRD_PARTY_SMS_UNAVAILABLE');
  }
  assertThirdPartyGateLive(contract);
  return true;
}

function isSameCustomerMailbox(recipient, customerEmail) {
  if (!recipient || !customerEmail) return false;
  if (recipient === customerEmail) return true;
  const recipientGoogle = googleMailboxIdentity?.(recipient);
  const customerGoogle = googleMailboxIdentity?.(customerEmail);
  return Boolean(recipientGoogle && customerGoogle && recipientGoogle === customerGoogle);
}

async function assertEmailRecipientAllowed(prepared, recipient, thirdParty, options) {
  if (thirdParty && !isValidBareEmail(recipient)) {
    throw deliveryError('Third-party recipient email must be a valid bare email address.', 422, 'THIRD_PARTY_EMAIL_REQUIRED');
  }
  const customerEmail = clean(prepared.customer?.email).toLowerCase();
  if (!thirdParty || isSameCustomerMailbox(recipient, customerEmail)) {
    let prefs;
    try {
      prefs = await db('notification_prefs').where({ customer_id: prepared.contract.customer_id }).first();
    } catch (err) {
      logger.warn(`[document-delivery] notification_prefs lookup failed for contract ${prepared.contract.id} (${err.code || err.name || 'error'})`);
      throw deliveryError('Could not verify recipient email preferences. Please try again.', 503, 'EMAIL_PREFS_UNAVAILABLE');
    }
    if (prefs?.email_enabled === false) {
      throw deliveryError('Recipient has email notifications disabled.', 422, 'EMAIL_OPTED_OUT');
    }
  }
  await assertEmailNotSuppressed(prepared.contract, recipient, options);
}

async function validatePreparedChannel(prepared, channel, options) {
  const thirdParty = assertThirdPartyDeliveryAllowed(prepared.contract, channel);
  const recipient = recipientFor(prepared.contract, prepared.customer, channel);
  if (!recipient) {
    throw deliveryError(channel === 'email' ? 'No recipient email is available for this document request.' : 'No recipient phone is available for this document request.', 400, 'DOCUMENT_RECIPIENT_MISSING');
  }
  if (channel === 'email') await assertEmailRecipientAllowed(prepared, recipient, thirdParty, options);
  if (channel === 'sms') {
    const recipientPhone = trustedPhone(recipient);
    const customerPhone = trustedPhone(prepared.customer.phone);
    if (!recipientPhone || !customerPhone || recipientPhone !== customerPhone) {
      throw deliveryError('SMS document links can only be sent to the customer phone on file.', 422, 'SMS_RECIPIENT_UNTRUSTED');
    }
  }
  return recipient;
}

function isExpiredContractRow(row = {}, now = new Date()) {
  if (String(row.status || '').toLowerCase() === 'expired') return true;
  if (!row.share_token_expires_at) return false;
  const exp = new Date(row.share_token_expires_at);
  return !Number.isNaN(exp.getTime()) && exp < now;
}

async function prepareDelivery(contractId, req, { channel, action, disallowExpired = false }) {
  const token = mintContractToken();
  const signingUrl = publicContractUrl(token);
  const row = await requestSelect(requestBaseQuery().where('cc.id', contractId)).first();

  if (!row) throw deliveryError('Document request not found', 404, 'DOCUMENT_REQUEST_NOT_FOUND');
  if (row.contract_type !== 'document_template') throw deliveryError('Only template-backed document requests can be delivered this way.', 409, 'NOT_DOCUMENT_TEMPLATE');
  assertThirdPartyGateLive(row);
  if (TERMINAL_STATUSES.has(String(row.status || '').toLowerCase())) {
    throw deliveryError(`Cannot deliver a ${row.status} document request.`, 409, 'DOCUMENT_REQUEST_TERMINAL');
  }
  if (disallowExpired && isExpiredContractRow(row)) {
    throw deliveryError('This expired document request cannot be sent. Create a new request instead.', 409, 'DOCUMENT_REQUEST_EXPIRED');
  }
  const expiresAt = documentContractExpiresAt(new Date(), row.template_expire_after_days || 14, row);

  return {
    contract: row,
    customer: publicCustomer(row),
    signingUrl,
    tokenHash: hashContractToken(token),
    expiresAt,
    action,
    channel,
  };
}

function assertExpectedDeliveryTarget({ customerId, recipientEmail, expectedCustomerId, expectedRecipientEmail, requireLiveUnexpired, status, shareTokenExpiresAt, now }) {
  if (expectedCustomerId && String(customerId) !== String(expectedCustomerId)) throw deliveryError('Document request customer changed before delivery.', 409, 'DOCUMENT_REQUEST_RECIPIENT_MISMATCH');
  if (expectedRecipientEmail && clean(recipientEmail).toLowerCase() !== clean(expectedRecipientEmail).toLowerCase()) throw deliveryError('Document request recipient changed before delivery.', 409, 'DOCUMENT_REQUEST_RECIPIENT_MISMATCH');
  if (!requireLiveUnexpired) return;
  const st = String(status || '').toLowerCase();
  const exp = shareTokenExpiresAt ? new Date(shareTokenExpiresAt) : null;
  if (!['sent', 'viewed'].includes(st) || (exp && !Number.isNaN(exp.getTime()) && exp <= (now || new Date()))) throw deliveryError('Document request is no longer live for reminder delivery.', 409, 'DOCUMENT_REQUEST_NOT_LIVE');
}
async function lockActiveTargetCustomer(trx, { requireLiveUnexpired, expectedCustomerId }) {
  if (!requireLiveUnexpired || !expectedCustomerId) return;
  const cust = await trx('customers').where({ id: expectedCustomerId }).forUpdate().first('id', 'active', 'deleted_at');
  if (!cust || cust.active === false || cust.deleted_at) throw deliveryError('Document request customer is inactive.', 409, 'DOCUMENT_REQUEST_CUSTOMER_INACTIVE');
}

async function activatePreparedDelivery(prepared, req, options, trx) {
  const { channel, action, expectedCustomerId, expectedRecipientEmail, requireLiveUnexpired, disallowExpired } = options;
  await lockActiveTargetCustomer(trx, options);
  const locked = await trx('customer_contracts')
    .where({ id: prepared.contract.id })
    .forUpdate()
    .first();
  if (!locked) throw deliveryError('Document request not found', 404, 'DOCUMENT_REQUEST_NOT_FOUND');
  if (TERMINAL_STATUSES.has(String(locked.status || '').toLowerCase())) {
    throw deliveryError(`Cannot deliver a ${locked.status} document request.`, 409, 'DOCUMENT_REQUEST_TERMINAL');
  }
  const sharedAt = new Date();
  if (disallowExpired && isExpiredContractRow(locked, sharedAt)) {
    throw deliveryError('This expired document request cannot be sent. Create a new request instead.', 409, 'DOCUMENT_REQUEST_EXPIRED');
  }
  assertExpectedDeliveryTarget({
    customerId: locked.customer_id, recipientEmail: locked.recipient_email, expectedCustomerId, expectedRecipientEmail,
    requireLiveUnexpired, status: locked.status, shareTokenExpiresAt: locked.share_token_expires_at, now: sharedAt,
  });
  const previousDeliveryState = {
    status: locked.status,
    share_token_hash: locked.share_token_hash,
    share_token_expires_at: locked.share_token_expires_at,
    shared_at: locked.shared_at,
  };
  const nextStatus = String(locked.status || '').toLowerCase() === 'viewed' ? 'viewed' : 'sent';
  const existingExpiresAt = locked.share_token_expires_at ? new Date(locked.share_token_expires_at) : null;
  const hasLiveExistingWindow = existingExpiresAt && !Number.isNaN(existingExpiresAt.getTime()) && existingExpiresAt > sharedAt;
  const preservesExistingWindow = action === 'reminder' && hasLiveExistingWindow;
  const nextExpiresAt = preservesExistingWindow ? locked.share_token_expires_at : prepared.expiresAt;
  const nextSharedAt = preservesExistingWindow && locked.shared_at ? locked.shared_at : sharedAt;
  await trx('customer_contracts').where({ id: locked.id }).update({
    status: nextStatus,
    share_token_hash: prepared.tokenHash,
    share_token_expires_at: nextExpiresAt,
    shared_at: nextSharedAt,
    updated_at: sharedAt,
  });
  const updated = {
    ...prepared.contract,
    ...locked,
    status: nextStatus,
    share_token_hash: prepared.tokenHash,
    share_token_expires_at: nextExpiresAt,
    shared_at: nextSharedAt,
    updated_at: sharedAt,
  };
  await insertContractEvent(trx, updated, 'share_link_created', req, {
    expiresAt: new Date(nextExpiresAt).toISOString(),
    channel,
    action,
    deliveryGenerated: true,
    preservedExistingWindow: !!preservesExistingWindow,
  });
  return { ...prepared, contract: updated, previousDeliveryState };
}

async function restoreActivatedDelivery(activated) {
  const previous = activated.previousDeliveryState;
  if (!previous) return activated.contract;
  const restoredAt = new Date();
  const restored = {
    ...activated.contract,
    status: previous.status,
    share_token_hash: previous.share_token_hash,
    share_token_expires_at: previous.share_token_expires_at,
    shared_at: previous.shared_at,
    updated_at: restoredAt,
  };
  const updated = await db('customer_contracts')
    .where({ id: activated.contract.id, share_token_hash: activated.tokenHash })
    .update({
      status: previous.status,
      share_token_hash: previous.share_token_hash,
      share_token_expires_at: previous.share_token_expires_at,
      shared_at: previous.shared_at,
      updated_at: restoredAt,
    });
  return updated === 1 ? restored : activated.contract;
}

async function sendPreparedChannel(prepared, req, {
  channel,
  action,
  recipient,
  smsPurpose,
  smsConsentBasis,
  smsEntryPoint,
  smsMetadata,
}) {
  const safeRecipient = recipient || await validatePreparedChannel(prepared, channel);
  return channel === 'email'
    ? sendEmailDelivery({ ...prepared, recipient: safeRecipient })
    : sendSmsDelivery({
      ...prepared,
      recipient: safeRecipient,
      smsPurpose,
      smsConsentBasis,
      smsEntryPoint,
      smsMetadata,
      // 'system' = the reminder cron (fenced, defers its holds); anything
      // else reached here through an authenticated admin route.
      operatorInitiated: req?.actorType !== 'system',
      deferOnHold: req?.actorType === 'system',
    });
}

function customerEmailPayload({ contract, customer, signingUrl, action }) {
  const reminder = action === 'reminder';
  const needsSignature = requiresSignature(contract);
  const title = clean(contract.title) || 'Waves document';
  const subject = reminder ? `Reminder: ${title} from Waves` : `${title} from Waves`;
  const heading = `${reminder ? 'Reminder: document' : 'Document'} ready to ${needsSignature ? 'sign' : 'view'}`;
  const email = renderCodeEmail({
    preheader: `${title} is ready to ${needsSignature ? 'sign' : 'view'}.`,
    blocks: [
      { type: 'heading', content: heading },
      { type: 'paragraph', content: `Hi {{first_name}}, please review${needsSignature ? ' and sign' : ''} your {{document_title}}.` },
      { type: 'details', rows: [{ label: 'Link expires', value: '{{expires_on}}' }] },
      { type: 'cta', label: needsSignature ? 'Review and sign' : 'View document', url_variable: 'signing_url' },
      { type: 'small_note', content: `Questions? Reply to this email or call ${BUSINESS_PHONE}.` },
    ],
    payload: { first_name: firstName(customer), document_title: title, expires_on: dateLabel(contract.share_token_expires_at) || '', signing_url: signingUrl },
  });
  // The staff approval card shows this text before the link, and so its expiry date, exists.
  const text = email.text.replace(/^Link expires: .*\n+/m, '');
  return { subject, heading, html: email.html, text };
}

function emailPayload(args) {
  return isThirdPartyContract(args.contract)
    ? buildThirdPartyEmailPayload({ ...args, customerName, dateLabel })
    : customerEmailPayload(args);
}

async function sendEmailDelivery({ contract, customer, recipient, signingUrl, action }) {
  const payload = emailPayload({ contract, customer, signingUrl, action });
  if (sendgrid.isConfigured()) {
    try {
      const result = await sendgrid.sendOne({
        to: recipient,
        fromEmail: 'contact@wavespestcontrol.com',
        fromName: 'Waves Pest Control',
        replyTo: 'contact@wavespestcontrol.com',
        subject: payload.subject,
        html: payload.html,
        text: payload.text,
        categories: ['document_request', action === 'reminder' ? 'document_reminder' : 'document_send'],
        asmGroupId: sendgrid.serviceGroupId(),
        suppressErrorLog: true,
      });
      await recordDocumentEmail({ template: DOCUMENT_REQUEST_EMAIL, contract, to: recipient, subject: payload.subject, messageId: result.messageId });
      return { ok: true, provider: 'sendgrid', providerMessageId: result.messageId || null };
    } catch (err) {
      throw deliveryError(`Email delivery failed (status ${err.status || 'unknown'}).`, 422, 'EMAIL_DELIVERY_FAILED');
    }
  }
  const fallback = await EmailService.send({
    to: recipient,
    subject: payload.subject,
    heading: payload.heading,
    body: `<p>${escapeHtml(payload.text).replace(/\n{2,}/g, '</p><p>').replace(/\n/g, '<br>')}</p>`,
    ctaUrl: signingUrl,
    ctaLabel: requiresSignature(contract) ? 'Review and sign' : 'View document',
  });
  if (!fallback.ok) throw deliveryError('Email could not be sent.', 422, 'EMAIL_DELIVERY_FAILED');
  return { ok: true, provider: 'smtp_fallback', providerMessageId: null };
}

function smsBody({ contract, customer, signingUrl, action, smsPurpose = 'document_request' }) {
  const title = clean(contract.title) || 'Waves document';
  const needsSignature = requiresSignature(contract);
  const prefix = action === 'reminder'
    ? `Hi ${firstName(customer)}, reminder from Waves: ${title} is still ready for ${needsSignature ? 'review and signature' : 'review'}.`
    : `Hi ${firstName(customer)}, Waves has a document ready for your ${needsSignature ? 'review and signature' : 'review'}: ${title}.`;
  if (smsPurpose === 'marketing' || smsPurpose === 'marketing_seasonal' || isMarketingCustomerGuide(contract)) {
    return `${prefix} ${signingUrl} Reply STOP to opt out. Msg & data rates may apply.`;
  }
  return `${prefix} ${signingUrl} Reply with any questions.`;
}

async function sendSmsDelivery({
  contract,
  customer,
  recipient,
  signingUrl,
  action,
  smsPurpose = 'document_request',
  smsConsentBasis = null,
  smsEntryPoint = null,
  smsMetadata = null,
  operatorInitiated = false,
  deferOnHold = false,
}) {
  const originalMessageType = action === 'reminder' ? 'document_request_reminder' : 'document_request';
  const renderedBody = smsBody({ contract, customer, signingUrl, action, smsPurpose });
  const result = await sendCustomerMessage({
    to: recipient,
    body: renderedBody,
    channel: 'sms',
    audience: 'customer',
    purpose: smsPurpose,
    customerId: contract.customer_id,
    identityTrustLevel: 'phone_matches_customer',
    consentBasis: smsConsentBasis || undefined,
    entryPoint: smsEntryPoint || (action === 'reminder' ? 'document_request_manual_reminder' : 'document_request_manual_send'),
    // Send-window operator marker — derived from the caller's actor: an
    // authenticated admin clicking "send for signature" after 8 PM means
    // now; the 6:10 AM reminder cron passes actorType 'system' and stays
    // fenced (its held texts defer below instead).
    ...(operatorInitiated ? { operatorInitiated: true } : {}),
    metadata: {
      original_message_type: smsMetadata?.original_message_type || originalMessageType,
      contractId: contract.id,
      documentTemplateKey: contract.document_template_key || undefined,
      action,
      ...(smsMetadata || {}),
    },
  });
  if (!result.sent) {
    // Send-window hold on the cron path: the 6:10 AM ET reminder cron runs
    // OUTSIDE the window, so without a rail every SMS e-sign reminder
    // would be held — lost when the email leg landed, or re-held forever
    // for SMS-only recipients. Queue the rendered reminder for the window
    // open and report delivered-shape success (the queued row owns it).
    if (deferOnHold
      && result.code === 'QUIET_HOURS_HOLD'
      && result.deferred
      && result.nextAllowedAt) {
      const TWILIO_NUMBERS = require('../config/twilio-numbers');
      await db('sms_log').insert({
        customer_id: contract.customer_id || null,
        direction: 'outbound',
        from_phone: TWILIO_NUMBERS.getOutboundNumber(),
        to_phone: recipient,
        message_body: renderedBody,
        status: 'scheduled',
        scheduled_for: new Date(result.nextAllowedAt),
        message_type: originalMessageType,
        metadata: JSON.stringify({
          entry_point: 'document_request_reminder_deferred',
          contract_id: contract.id,
          // The signing URL frozen in the body above is a BEARER token
          // (codex r22): an admin re-send between this hold and 8 AM runs
          // activatePreparedDelivery, which mints a new token and replaces
          // share_token_hash — the queued link then resolves to nothing at
          // contracts-public. Persist the hash this body was rendered for
          // so the replay can detect the rotation and suppress instead of
          // texting a dead link.
          share_token_hash: contract.share_token_hash || null,
          original_block_code: result.code,
          replay_purpose: smsPurpose,
          // The send that queued it: the replay recheck holds a gated send's text when its gate is off by then.
          ...(smsEntryPoint ? { origin_entry_point: smsEntryPoint } : {}),
          ...(smsConsentBasis ? { consent_basis: smsConsentBasis } : {}),
          refresh_customer_phone: !!contract.customer_id,
          resolve_from_by_customer: !!contract.customer_id,
        }),
      });
      logger.info(`[document-delivery] SMS ${action} for contract ${contract.id} held outside the 8AM-8PM ET send window — queued for ${result.nextAllowedAt}`);
      return {
        ok: true,
        provider: 'scheduled',
        scheduled: true,
        providerMessageId: null,
        auditLogId: result.auditLogId || null,
        segmentCount: result.segmentCount,
      };
    }
    const err = deliveryError(result.reason || result.code || 'SMS could not be sent.', 422, result.code || 'SMS_DELIVERY_FAILED');
    err.deliveryResult = result;
    throw err;
  }
  return {
    ok: true,
    provider: 'twilio',
    providerMessageId: result.providerMessageId || null,
    auditLogId: result.auditLogId || null,
    segmentCount: result.segmentCount,
  };
}

async function recordDeliveryFailure(contract, req, { channel, action, err }, conn = db) {
  await insertContractEvent(conn, contract, 'delivery_failed', req, {
    channel,
    action,
    code: err.code || 'DELIVERY_FAILED',
    reason: err.message,
    providerResult: err.deliveryResult || null,
  });
}

async function recordDeliverySuccess(contract, req, { channel, action, recipient, result, reminderOffsetDays = null, source = null }, conn = db) {
  const metadata = {
    channel,
    action,
    recipient,
    reminderOffsetDays,
    ...(source ? { source } : {}),
    provider: result.provider,
    providerMessageId: result.providerMessageId || null,
    auditLogId: result.auditLogId || null,
    segmentCount: result.segmentCount || null,
  };
  await insertContractEvent(conn, contract, channel === 'email' ? 'email_sent' : 'sms_sent', req, metadata);
  if (action === 'reminder') {
    await insertContractEvent(conn, contract, 'reminder_sent', req, metadata);
  }
}

async function safeRecordDeliveryFailure(contract, req, options) {
  try {
    await recordDeliveryFailure(contract, req, options);
  } catch (err) {
    logger.warn(`[document-delivery] delivery failure event failed for contract ${contract.id}: ${err.message}`);
  }
}

async function safeRecordDeliverySuccess(contract, req, options) {
  try {
    await recordDeliverySuccess(contract, req, options);
  } catch (err) {
    logger.warn(`[document-delivery] delivery success event failed for contract ${contract.id}: ${err.message}`);
  }
}

async function activateCommittedDelivery(prepared, req, options) {
  return db.transaction((trx) => activatePreparedDelivery(prepared, req, options, trx));
}

async function deliverDocumentRequest(contractId, req = {}, {
  channel, action = 'send', smsPurpose, smsConsentBasis, smsEntryPoint, smsMetadata, expectedCustomerId, expectedRecipientEmail, requireLiveUnexpired, deliverySource,
} = {}) {
  if (!['email', 'sms'].includes(channel)) throw deliveryError('channel must be email or sms', 400, 'INVALID_CHANNEL');
  if (!['send', 'reminder'].includes(action)) throw deliveryError('action must be send or reminder', 400, 'INVALID_ACTION');

  const prepared = await prepareDelivery(contractId, req, { channel, action });
  let effectiveOptions;
  try {
    effectiveOptions = await deliveryOptionsForContract(prepared.contract, {
      channel,
      action,
      smsPurpose,
      smsConsentBasis,
      smsEntryPoint,
      smsMetadata,
    });
  } catch (err) {
    await safeRecordDeliveryFailure(prepared.contract, req, { channel, action, err });
    return {
      ok: false,
      error: err.message,
      code: err.code || 'DELIVERY_FAILED',
      signingUrl: null,
      contract: serializeContract(prepared.contract),
      delivery: {
        channel,
        action,
        status: 'failed',
      },
    };
  }
  let recipient;
  try {
    recipient = await validatePreparedChannel(prepared, channel);
    assertExpectedDeliveryTarget({ customerId: prepared.contract.customer_id, recipientEmail: recipient, expectedCustomerId, expectedRecipientEmail, requireLiveUnexpired, status: prepared.contract.status, shareTokenExpiresAt: prepared.contract.share_token_expires_at });
  } catch (err) {
    await safeRecordDeliveryFailure(prepared.contract, req, { channel, action, err });
    logger.warn(`[document-delivery] ${channel} ${action} failed for contract ${contractId}: ${err.message}`);
    return {
      ok: false,
      error: err.message,
      code: err.code || 'DELIVERY_FAILED',
      signingUrl: null,
      contract: serializeContract(prepared.contract),
      delivery: {
        channel,
        action,
        status: 'failed',
      },
    };
  }

  const activated = await activateCommittedDelivery(prepared, req, { channel, action, expectedCustomerId, expectedRecipientEmail, requireLiveUnexpired });
  try {
    const result = await sendPreparedChannel(activated, req, {
      channel,
      action,
      recipient,
      ...effectiveOptions,
    });
    await safeRecordDeliverySuccess(activated.contract, req, {
      channel,
      action,
      recipient,
      result,
      reminderOffsetDays: req?.reminderOffsetDays ?? null,
      source: deliverySource,
    });

    return {
      ok: true,
      signingUrl: activated.signingUrl,
      contract: serializeContract(activated.contract, { signingUrl: activated.signingUrl }),
      delivery: {
        channel,
        action,
        status: 'sent',
        provider: result.provider,
        providerMessageId: result.providerMessageId || null,
      },
    };
  } catch (err) {
    await safeRecordDeliveryFailure(activated.contract, req, { channel, action, err });
    logger.warn(`[document-delivery] ${channel} ${action} failed for contract ${contractId}: ${err.message}`);
    const restored = await restoreActivatedDelivery(activated);
    return {
      ok: false,
      error: err.message,
      code: err.code || 'DELIVERY_FAILED',
      signingUrl: null,
      contract: serializeContract(restored),
      delivery: {
        channel,
        action,
        status: 'failed',
      },
    };
  }
}

// No keys (every caller but the carded consumer notice): nothing to check.
function assertConfirmedRecipient(expectedRecipientKeys, channel, recipient) {
  if (!expectedRecipientKeys) return;
  const { recipientKey } = require('./estimate-accept-effects');
  const expectedKey = expectedRecipientKeys[channel] ?? null;
  if (!expectedKey || recipientKey(recipient) !== expectedKey) {
    throw deliveryError('The recipient changed after it was confirmed.', 409, 'RECIPIENT_CHANGED');
  }
}

// `expectedRecipientKeys` ({ email, sms }: recipientKey hashes, or null for a channel that must not go out) is for a
// caller that confirmed the recipients earlier (the Mark accepted consumer notice card): a channel whose prepared
// recipient no longer matches is refused as RECIPIENT_CHANGED before the link is activated or sent.
async function deliverDocumentRequestChannels(contractId, req = {}, {
  channels = ['email'],
  action = 'send',
  disallowExpired,
  smsPurpose,
  smsConsentBasis,
  smsEntryPoint,
  smsMetadata,
  expectedRecipientKeys,
} = {}) {
  const safeChannels = [...new Set(channels)].filter(channel => ['email', 'sms'].includes(channel));
  if (!safeChannels.length) throw deliveryError('channels must include email or sms', 400, 'INVALID_CHANNEL');
  if (!['send', 'reminder'].includes(action)) throw deliveryError('action must be send or reminder', 400, 'INVALID_ACTION');
  const prepared = await prepareDelivery(contractId, req, { channel: safeChannels[0], action, disallowExpired });
  const deliveries = [];
  for (const channel of safeChannels) {
    try {
      const effectiveOptions = await deliveryOptionsForContract(prepared.contract, {
        channel,
        action,
        smsPurpose,
        smsConsentBasis,
        smsEntryPoint,
        smsMetadata,
      });
      const recipient = await validatePreparedChannel(prepared, channel);
      assertConfirmedRecipient(expectedRecipientKeys, channel, recipient);
      deliveries.push({ channel, recipient, valid: true, effectiveOptions });
    } catch (err) {
      await safeRecordDeliveryFailure(prepared.contract, req, { channel, action, err });
      logger.warn(`[document-delivery] ${channel} ${action} failed for contract ${contractId}: ${err.message}`);
      deliveries.push({ channel, ok: false, error: err.message, code: err.code || 'DELIVERY_FAILED' });
    }
  }
  const validDeliveries = deliveries.filter(delivery => delivery.valid);
  if (!validDeliveries.length) {
    return {
      ok: false,
      signingUrl: null,
      contract: serializeContract(prepared.contract),
      deliveries: deliveries.map(({ valid, recipient, effectiveOptions, ...delivery }) => delivery),
    };
  }

  const activated = await activateCommittedDelivery(prepared, req, { channel: validDeliveries[0].channel, action, disallowExpired });
  for (const delivery of validDeliveries) {
    try {
      const result = await sendPreparedChannel(activated, req, {
        channel: delivery.channel,
        action,
        recipient: delivery.recipient,
        ...delivery.effectiveOptions,
      });
      await safeRecordDeliverySuccess(activated.contract, req, {
        channel: delivery.channel,
        action,
        recipient: delivery.recipient,
        result,
        reminderOffsetDays: req?.reminderOffsetDays ?? null,
      });
      Object.assign(delivery, { ok: true, provider: result.provider, providerMessageId: result.providerMessageId || null });
    } catch (err) {
      await safeRecordDeliveryFailure(activated.contract, req, { channel: delivery.channel, action, err });
      logger.warn(`[document-delivery] ${delivery.channel} ${action} failed for contract ${contractId}: ${err.message}`);
      Object.assign(delivery, { ok: false, error: err.message, code: err.code || 'DELIVERY_FAILED' });
    }
  }
  const ok = validDeliveries.some(delivery => delivery.ok);
  const responseContract = ok ? activated.contract : await restoreActivatedDelivery(activated);
  return {
    ok,
    signingUrl: ok ? activated.signingUrl : null,
    contract: serializeContract(responseContract, ok ? { signingUrl: activated.signingUrl } : undefined),
    deliveries: deliveries.map(({ valid, recipient, effectiveOptions, ...delivery }) => delivery),
  };
}

// What a send or a reminder would deliver right now, for a caller that shows it before anyone approves it (the Intelligence
// Bar's send_contract card). The delivery's own checks and wording; it saves nothing, sends nothing and alerts nobody.
async function previewDocumentDelivery(contractId, { channel, action }) {
  return previewPrepared(await prepareDelivery(contractId, {}, { channel, action }), { channel, action });
}

// The same for a document that is not made yet (new_contract). `row` is what its request row will hold.
async function previewNewDocumentDelivery(row, { channel }) {
  return previewPrepared({ contract: row, customer: publicCustomer(row) }, { channel, action: 'send' });
}

async function previewPrepared(prepared, { channel, action }) {
  const { contract, customer } = prepared;
  const { smsPurpose } = await deliveryOptionsForContract(contract, { channel, action });
  const recipient = await validatePreparedChannel(prepared, channel, { alert: false });
  const args = { contract, customer, action, signingUrl: '[link]' };
  const email = channel === 'email' ? emailPayload(args) : null;
  return { contract, customer, recipient, subject: email?.subject || null, text: email ? email.text : smsBody({ ...args, smsPurpose }) };
}

async function expireDocumentRequests({ now = new Date(), limit = AUTOMATION_BATCH_LIMIT } = {}) {
  const rows = await db('customer_contracts')
    .where({ contract_type: 'document_template' })
    .whereNotIn('status', ['signed', 'cancelled', 'voided', 'expired'])
    .whereNotNull('share_token_expires_at')
    .where('share_token_expires_at', '<', now)
    .orderBy('share_token_expires_at', 'asc')
    .limit(Math.max(1, Math.min(250, Number(limit) || AUTOMATION_BATCH_LIMIT)));
  let expired = 0;
  for (const row of rows) {
    await db.transaction(async (trx) => {
      // Lock order: CUSTOMER row first, then the contract — the order
      // /:token/sign, /:id/cancel, createShareLink and the termite annual
      // close-out hold. The event insert below takes a key lock on the
      // customer, so contract-first cycled with them (Codex #4922 r3 P2).
      if (row.customer_id) await trx('customers').where({ id: row.customer_id }).forUpdate().first('id');
      const locked = await trx('customer_contracts').where({ id: row.id }).forUpdate().first();
      if (!locked || ['signed', 'cancelled', 'voided', 'expired'].includes(String(locked.status || '').toLowerCase())) return;
      // Repointed to another customer while we waited (a merge) — the next
      // sweep retries under the right lock.
      if (String(locked.customer_id || '') !== String(row.customer_id || '')) return;
      if (!locked.share_token_expires_at || new Date(locked.share_token_expires_at) >= now) return;
      const existing = await trx('customer_contract_events')
        .where({ contract_id: locked.id, event_type: 'expired' })
        .first('id');
      await trx('customer_contracts').where({ id: locked.id }).update({
        status: 'expired',
        updated_at: now,
      });
      if (!existing) {
        await trx('customer_contract_events').insert({
          contract_id: locked.id,
          customer_id: locked.customer_id,
          event_type: 'expired',
          actor_type: 'system',
          metadata: JSON.stringify({ expiredAt: now.toISOString(), shareTokenExpiresAt: isoDate(locked.share_token_expires_at) }),
          created_at: now,
        });
      }
      expired += 1;
    });
  }
  return { expired };
}

function parseReminderSchedule(value) {
  const raw = Array.isArray(value) ? value : (() => {
    try { return JSON.parse(value || '[]'); } catch { return []; }
  })();
  return [...new Set((raw || [])
    .map(item => Number(item))
    .filter(number => Number.isInteger(number) && number !== 0 && number >= -30 && number <= 365))]
    .sort((a, b) => {
      if (a < 0 && b >= 0) return 1;
      if (a >= 0 && b < 0) return -1;
      return Math.abs(a) - Math.abs(b);
    });
}

function channelsFor(value) {
  const channel = clean(value || 'email').toLowerCase();
  if (channel === 'both') return ['email', 'sms'];
  if (channel === 'sms') return ['sms'];
  return ['email'];
}

function dueAtForOffset(contract, offsetDays) {
  const anchorValue = offsetDays > 0
    ? (contract.shared_at || contract.created_at)
    : contract.share_token_expires_at;
  if (!anchorValue) return null;
  const anchor = new Date(anchorValue);
  if (Number.isNaN(anchor.getTime())) return null;
  return new Date(anchor.getTime() + offsetDays * 24 * 60 * 60 * 1000);
}

async function reminderEventExists(contractId, offsetDays, conn = db) {
  const row = await conn('customer_contract_events')
    .where({ contract_id: contractId, event_type: 'reminder_sent' })
    .whereRaw("COALESCE(metadata->>'reminderOffsetDays', '') = ?", [String(offsetDays)])
    .first('id');
  return !!row;
}

async function hasRecentCloseoutReminder(trx, contractId, now) {
  const row = await trx('customer_contract_events').where({ contract_id: contractId })
    .where((b) => b.where({ event_type: 'closeout_reminder_sent' }).andWhere('created_at', '>=', new Date(now.getTime() - 12 * 60 * 60 * 1000))
      .orWhere((o) => o.where({ event_type: 'closeout_reminder_claim' }).andWhere('created_at', '>=', new Date(now.getTime() - 5 * 60 * 1000))))
    .first('id');
  return !!row;
}

// The link is made in the last database write before the email or text is handed off (activatePreparedDelivery). A
// reminder link made after the claim means the customer may already have that reminder, so the claim is never retaken.
async function reminderMayHaveGoneOut(contractId, claimedAt, conn) {
  const row = await conn('customer_contract_events')
    .where({ contract_id: contractId, event_type: 'share_link_created' })
    .where('created_at', '>=', claimedAt)
    .whereRaw("metadata->>'action' = 'reminder'")
    .first('id');
  return !!row;
}

async function claimReminderOffset(contract, offsetDays, req, now) {
  return db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['closeout_agreement_send', String(contract.id)]);
    if (await hasRecentCloseoutReminder(trx, contract.id, now)) return false;
    const existing = await trx('customer_contract_events').where({ contract_id: contract.id, event_type: REMINDER_CLAIM_EVENT })
      .whereRaw("COALESCE(metadata->>'reminderOffsetDays', '') = ?", [String(offsetDays)]).first('id', 'created_at');
    if (existing) {
      const createdAt = existing.created_at ? new Date(existing.created_at) : null;
      const stale = createdAt && !Number.isNaN(createdAt.getTime()) && now.getTime() - createdAt.getTime() > REMINDER_CLAIM_STALE_MS;
      if (!stale || await reminderEventExists(contract.id, offsetDays, trx)) return false;
      if (await reminderMayHaveGoneOut(contract.id, createdAt, trx)) return false;
      await trx('customer_contract_events').where({ id: existing.id }).del();
    } else if (await reminderEventExists(contract.id, offsetDays, trx)) return false;
    await insertContractEvent(trx, contract, REMINDER_CLAIM_EVENT, req, { reminderOffsetDays: offsetDays, claimedAt: now.toISOString() });
    return true;
  });
}

async function releaseReminderClaim(contractId, offsetDays) {
  try {
    await db('customer_contract_events')
      .where({ contract_id: contractId, event_type: REMINDER_CLAIM_EVENT })
      .whereRaw("COALESCE(metadata->>'reminderOffsetDays', '') = ?", [String(offsetDays)])
      .del();
  } catch (err) {
    logger.warn(`[document-delivery] reminder claim release failed for contract ${contractId}: ${err.message}`);
  }
}

async function hasPriorDelivery(contractId) {
  const row = await db('customer_contract_events')
    .where({ contract_id: contractId })
    .whereIn('event_type', ['email_sent', 'sms_sent'])
    .whereRaw("COALESCE(metadata->>'source', '') <> 'closeout_reminder'")
    .first('id');
  return !!row;
}

function reminderScheduleForContract(contract) {
  if (isThirdPartyContract(contract) || isLegacyUnverifiedContract(contract)) return [];
  return parseReminderSchedule(contract.template_reminder_schedule_days);
}

async function processDueDocumentReminders({ now = new Date(), limit = 25 } = {}) {
  const sendLimit = Math.max(1, Math.min(100, Number(limit) || 25));
  const pageSize = Math.max(sendLimit, 25);
  let sent = 0;
  let failed = 0;
  let skipped = 0;
  let offset = 0;

  while (sent + failed < sendLimit) {
    const rows = await requestSelect(requestBaseQuery())
      .whereRaw("COALESCE(cc.recipient_type, 'customer') = 'customer'")
      .whereIn('cc.status', ['sent', 'viewed'])
      .where((builder) => {
        builder.whereNull('cc.share_token_expires_at').orWhere('cc.share_token_expires_at', '>', now);
      })
      .orderBy('cc.created_at', 'asc')
      .limit(pageSize)
      .offset(offset);
    if (!rows.length) break;

    for (const contract of rows) {
      if (sent + failed >= sendLimit) break;
      const schedule = reminderScheduleForContract(contract);
      if (!schedule.length) {
        skipped += 1;
        continue;
      }
      if (!(await hasPriorDelivery(contract.id))) {
        skipped += 1;
        continue;
      }
      let dueOffset = null;
      let reminderReq = null;
      for (const offsetDays of schedule) {
        const dueAt = dueAtForOffset(contract, offsetDays);
        if (dueAt && dueAt <= now && !(await reminderEventExists(contract.id, offsetDays))) {
          const candidateReq = {
            actorType: 'system',
            reminderOffsetDays: offsetDays,
            ip: null,
            get: () => null,
          };
          const claimed = await claimReminderOffset(contract, offsetDays, candidateReq, now);
          if (claimed) {
            dueOffset = offsetDays;
            reminderReq = candidateReq;
            break;
          }
        }
      }
      if (!dueOffset) {
        skipped += 1;
        continue;
      }
      const reminderChannels = channelsFor(contract.template_default_delivery_channel);
      let result;
      try {
        result = await deliverDocumentRequestChannels(contract.id, reminderReq, {
          channels: reminderChannels,
          action: 'reminder',
        });
      } catch (err) {
        await releaseReminderClaim(contract.id, dueOffset);
        logger.warn(`[document-delivery] reminder failed for contract ${contract.id}: ${err.message}`);
        failed += reminderChannels.length;
        continue;
      }
      if (!result.deliveries.some(delivery => delivery.ok)) {
        await releaseReminderClaim(contract.id, dueOffset);
      }
      sent += result.deliveries.filter(delivery => delivery.ok).length;
      failed += result.deliveries.filter(delivery => !delivery.ok).length;
    }

    if (rows.length < pageSize) break;
    offset += rows.length;
  }

  return { sent, failed, skipped };
}

async function processDocumentWorkflow(options = {}) {
  const expired = await expireDocumentRequests(options);
  const reminders = await processDueDocumentReminders(options);
  return { expired: expired.expired, reminders };
}

module.exports = {
  listDocumentRequests,
  documentRequestStats,
  deliverDocumentRequest,
  deliverDocumentRequestChannels,
  previewDocumentDelivery,
  previewNewDocumentDelivery,
  expireDocumentRequests,
  processDueDocumentReminders,
  processDocumentWorkflow,
  requestStatus,
  // The one predicate for "this contract is a marketing customer guide" —
  // shared with the composer's contract seam, which must never carry one
  // (the consent + opt-out footer live in this module's delivery).
  isMarketingCustomerGuide,
  // The one derivation of a seasonal-guide SMS consent basis (owner ruling
  // 08-25: seasonal_tips === true) — shared with the sprinkler timer guide's
  // standalone text (prep-guide-sender.js), which runs under the same
  // marketing_seasonal policy.
  marketingSmsConsentBasisForContract,
  _internals: {
    deliveryOptionsForContract,
    emailPayload,
    isMarketingCustomerGuide,
    marketingSmsConsentBasisForContract,
    parseReminderSchedule,
    smsBody,
    requiresSignature,
    requestStatus,
  },
};
