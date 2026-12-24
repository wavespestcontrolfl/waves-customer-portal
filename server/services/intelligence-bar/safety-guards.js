/**
 * Intelligence Bar Pre-Jan-5 Safety Guards
 * server/services/intelligence-bar/safety-guards.js
 *
 * Pure deterministic guards shared across SMS drafting/sending, Gmail API email
 * replies, sole-phone customer edits (single + bulk), and Gap #31 priced-visit
 * billing refusals.
 */

const URL_RE = /(?:https?:\/\/\S+|\b(?:www\.)?wavespestcontrol\.com\S*)/gi;
const LEGACY_BRAND_RE = /\bwaves\s+(?:pest\s+control\s*(?:&|and)\s*lawn(?:\s+care)?|lawn\s*(?:&|and)\s*pest(?:\s+control)?)\b/i;
const FULL_NAME_SMS_RE = /\bwaves\s+pest\s+control\b/i;
// `[a-z]+ from Waves`: any staff first name. A bare unknown name is left alone: "Thanks George" is the customer.
const SMS_SIGNER_NAME = String.raw`(?:the\s+waves(?:\s+pest\s+control)?\s+team|[a-z]+\s+(?:from|with|at)\s+waves|waves(?:\s+pest\s+control)?(?:\s+team)?|adam(?:\s+benetti)?)`;
const SMS_TRAILING_PHONE = String.raw`(?:\s*(?:[\n,|/-]|\s)\s*(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4})?`;
const SMS_CLOSING_PHRASE = String.raw`(?:best\s+regards|kind\s+regards|warm\s+regards|best|regards|sincerely|thank\s+you|thanks)`;
const SMS_INLINE_SIGNOFF_RE = new RegExp(
  String.raw`(?:\s+-\s*|\s*[\u2013\u2014]\s*)${SMS_SIGNER_NAME}${SMS_TRAILING_PHONE}\s*[.!]?\s*$`,
  'i',
);
const SMS_CLOSING_SIGNOFF_RE = new RegExp(
  String.raw`(^|[.!?,\n])\s*${SMS_CLOSING_PHRASE}[,!]?\s+${SMS_SIGNER_NAME}${SMS_TRAILING_PHONE}\s*[.!]?\s*$`,
  'i',
);
const SMS_LINE_SIGNOFF_RE = new RegExp(
  String.raw`(?:^|\n)\s*(?:${SMS_CLOSING_PHRASE}[,!]?\s*\n\s*)?(?:[-\u2013\u2014]\s*)?${SMS_SIGNER_NAME}${SMS_TRAILING_PHONE}\s*[.!]?\s*$`,
  'i',
);
const EMAIL_HAND_SIGNOFF_RE = /\n{1,2}\s*(?:best|best regards|kind regards|warm regards|regards|sincerely|thank you|thanks)[,!]?\s*\n\s*(?:the\s+waves(?:\s+pest\s+control)?\s+team|waves\s+pest\s+control(?:\s+team)?|adam(?:\s+benetti)?(?:\s*\n[\s\S]{0,120})?)\s*$/i;
const SERVICE_CONTACT_PHONE_COLS = ['service_contact_phone', 'service_contact2_phone', 'service_contact3_phone'];

function stripUrlsForBrandCheck(text) {
  return String(text || '').replace(URL_RE, ' ');
}

function hasSmsSignOff(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return false;
  return SMS_INLINE_SIGNOFF_RE.test(trimmed) || SMS_CLOSING_SIGNOFF_RE.test(trimmed) || SMS_LINE_SIGNOFF_RE.test(trimmed);
}

function smsBrandRefusal(message) {
  const checked = stripUrlsForBrandCheck(message);
  if (!checked.trim()) return null;
  if (LEGACY_BRAND_RE.test(checked) || FULL_NAME_SMS_RE.test(checked) || hasSmsSignOff(checked)) {
    return {
      success: false,
      blocked: true,
      code: 'sms_brand_violation',
      error: 'Customer texts must refer to the company as "Waves" only (never "Waves Pest Control" or lawn-care variants) and stay unsigned. Revise the text and try again.',
    };
  }
  return null;
}

function sanitizeSmsDraft(text) {
  const raw = String(text || '').trim();
  if (!raw) return raw;
  const urls = [];
  const tokenized = raw.replace(URL_RE, (m) => {
    urls.push(m);
    return `__WAVES_URL_${urls.length - 1}__`;
  });
  const cleaned = tokenized
    .replace(new RegExp(LEGACY_BRAND_RE.source, 'gi'), 'Waves')
    .replace(new RegExp(FULL_NAME_SMS_RE.source, 'gi'), 'Waves')
    .replace(SMS_LINE_SIGNOFF_RE, '')
    .replace(SMS_CLOSING_SIGNOFF_RE, (_, lead) => (lead === ',' ? '' : lead))
    .replace(SMS_INLINE_SIGNOFF_RE, '')
    .trim();
  return cleaned.replace(/__WAVES_URL_(\d+)__/g, (_, i) => urls[Number(i)] || '');
}

function stripHandTypedEmailSignOff(text) {
  const raw = String(text || '').trim();
  if (!raw) return raw;
  return raw.replace(EMAIL_HAND_SIGNOFF_RE, '').trim();
}

const { appendSavedGmailSignatureHtml } = require('../email/send-message');
const { phoneIdentityKey, phoneMatchDigits } = require('../../utils/phone');
const { dateOnlyString } = require('../../utils/date-only');

function isUsableReplacementPhone(raw) {
  const text = String(raw || '').trim();
  return Boolean(text && /^[\d\s().+-]+$/.test(text) && phoneMatchDigits(text).length > 0);
}

function nameFieldChanges(currentRow, updates, key) {
  if (!Object.prototype.hasOwnProperty.call(updates, key)) return false;
  const before = String(currentRow?.[key] || '').trim().toLowerCase();
  const after = String(updates[key] ?? '').trim().toLowerCase();
  return Boolean(before && after !== before);
}

function solePhoneLossRefusal(currentRow, updates) {
  if (!currentRow || !updates || !Object.prototype.hasOwnProperty.call(updates, 'phone')) return null;
  const oldKey = phoneIdentityKey(currentRow.phone);
  if (!oldKey) return null;
  const newKey = phoneIdentityKey(updates.phone);
  if (newKey === oldKey && isUsableReplacementPhone(updates.phone)) return null;

  const slotKeys = SERVICE_CONTACT_PHONE_COLS.map((c) => phoneIdentityKey(currentRow[c])).filter(Boolean);
  if (slotKeys.includes(oldKey)) return null;

  let reason = null;
  if (!newKey || !isUsableReplacementPhone(updates.phone)) {
    reason = 'clearing or replacing the primary phone with an incomplete number leaves no usable copy on the account';
  } else if (nameFieldChanges(currentRow, updates, 'first_name') || nameFieldChanges(currentRow, updates, 'last_name')) {
    reason = 'swapping the account holder without saving their phone to a service contact slot';
  } else if (slotKeys.includes(newKey)) {
    reason = 'promoting an existing service contact number over the sole copy of the account holder phone';
  }
  if (!reason) return null;

  return {
    code: 'sole_phone_loss_blocked',
    error: `Changing this customer's phone would erase the only copy of ${currentRow.phone} on file (${reason}). Save ${currentRow.phone} as a service contact first or swap contacts on the Customers page so no phone number is lost. Nothing was changed.`,
  };
}

function formatMoneyAmount(val) {
  const n = Number(val);
  return Number.isFinite(n) ? `$${n.toFixed(2)}` : null;
}

function visitPriceLabel(visit) {
  if (Number(visit.estimated_price) > 0) return `price ${formatMoneyAmount(visit.estimated_price)}`;
  if (Number(visit.primary_line_price) > 0) return `line price ${formatMoneyAmount(visit.primary_line_price)}`;
  const isZeroStamp = visit.estimated_price != null && visit.estimated_price !== '' && Number(visit.estimated_price) === 0;
  return isZeroStamp && !visit.is_callback ? '$0.00 price override' : null;
}

function visitBillingLabel(visit) {
  if (visit.invoice_id) return 'invoice attached';
  if (visit.sibling_invoice_id) return 'linked estimate invoice';
  return visit.create_invoice_on_complete === true ? 'set to invoice on completion' : null;
}

function blockingVisitReason(visit) {
  const parts = [
    visitPriceLabel(visit),
    Number(visit.prepaid_amount) > 0 ? `prepaid ${formatMoneyAmount(visit.prepaid_amount)}` : null,
    visitBillingLabel(visit),
  ].filter(Boolean);
  return parts.join(', ') || 'priced visit';
}

function formatBlockingPricedVisits(visits, isBlockingVisit) {
  const blocking = (visits || []).filter(isBlockingVisit);
  const items = blocking.slice(0, 10).map((v) => ({
    id: v.id,
    service_type: v.service_type || 'visit',
    scheduled_date: dateOnlyString(v.scheduled_date) || 'unscheduled',
    status: v.status || null,
    source_estimate_id: v.source_estimate_id || null,
    reason: blockingVisitReason(v),
  }));
  const shown = items.slice(0, 3).map((v) => `${v.service_type} on ${v.scheduled_date} (id ${String(v.id || '').slice(0, 8)}, ${v.reason})`);
  const extra = blocking.length > 3 ? ` and ${blocking.length - 3} more` : '';
  const summaryText = shown.length ? `${shown.join('; ')}${extra}` : '';
  return {
    summaryText,
    detailClause: summaryText ? ` Blocking: ${summaryText}. Open the customer page to adjust billing or clear/complete the blocking visit first.` : '',
    blockingVisits: items,
  };
}

function assertLockedPhoneGuards(lockedBefore, clean, phonePin) {
  if (phonePin && clean.phone !== undefined && (lockedBefore.phone ?? null) !== (phonePin.value ?? null)) {
    throw Object.assign(new Error('This customer\'s phone number changed since this action was prepared. Review a fresh proposal.'), { previewChanged: true });
  }
  const solePhoneLoss = solePhoneLossRefusal(lockedBefore, clean);
  if (solePhoneLoss) {
    throw Object.assign(new Error(solePhoneLoss.error), { solePhoneLoss });
  }
}

function filterBulkPhoneBlockedRows(liveRows, clean, targetIds, skipped) {
  if (clean.phone === undefined) return targetIds;
  const blockedIds = new Set();
  for (const row of liveRows) {
    const refusal = solePhoneLossRefusal(row, clean);
    if (refusal) {
      const id = String(row.id);
      blockedIds.add(id);
      skipped.push({ customer_id: id, error: refusal.error, phone_blocked: true });
    }
  }
  return blockedIds.size ? targetIds.filter((id) => !blockedIds.has(String(id))) : targetIds;
}

async function loadAndCheckPhoneReplaceProposal(db, params) {
  let current;
  try {
    current = await db('customers').where('id', params.customer_id).first(
      'phone', 'first_name', 'last_name', ...SERVICE_CONTACT_PHONE_COLS,
    );
  } catch {
    return { failed: true, modelResult: { error: 'Could not read this customer\'s current phone number — nothing was proposed. Try again in a moment.' } };
  }
  if (!current) return { failed: true, modelResult: { error: 'Customer no longer exists' } };
  const phoneLoss = solePhoneLossRefusal(current, params.updates);
  if (phoneLoss) return { failed: true, modelResult: phoneLoss };
  return { failed: false, phoneBefore: current.phone ?? null };
}

function mapUpdateCustomerLockError(err) {
  if (err?.solePhoneLoss) return err.solePhoneLoss;
  if (err?.previewChanged) return { error: err.message, preview_changed: true };
  if (err?.customerNoLongerLive) {
    return { error: 'This customer record is no longer live (deleted or merged since the card was shown) — nothing was updated.', preview_changed: true };
  }
  if (err?.code === '23505') {
    return { error: 'That address already exists as another property on this customer.' };
  }
  return null;
}

function mapBulkRowLockError(customerId, err) {
  if (err?.customerNoLongerLive) return { customer_id: customerId, error: 'Customer record is no longer live (deleted or merged)' };
  if (err?.rateBlocked) return { customer_id: customerId, error: err.message, rate_blocked: true };
  if (err?.churnBlocked) return { customer_id: customerId, error: err.message, churn_blocked: true };
  if (err?.solePhoneLoss) return { customer_id: customerId, error: err.solePhoneLoss.error, phone_blocked: true };
  if (err?.code === '23505') {
    return {
      customer_id: customerId,
      error: 'That address already exists as another property on this customer.',
      address_conflict: true,
    };
  }
  return null;
}

function partitionBulkSkips(rows) {
  const phoneBlocked = rows.filter((r) => r.phone_blocked);
  const churnBlocked = rows.filter((r) => r.churn_blocked && !r.phone_blocked);
  const rateBlocked = rows.filter((r) => r.rate_blocked && !r.phone_blocked && !r.churn_blocked);
  const addressConflicts = rows.filter((r) => r.address_conflict && !r.phone_blocked && !r.churn_blocked && !r.rate_blocked);
  const other = rows.length - phoneBlocked.length - churnBlocked.length - rateBlocked.length - addressConflicts.length;
  return { phoneBlocked, churnBlocked, rateBlocked, addressConflicts, other };
}

function formatBulkAllSkippedError(rows, bulkRateError) {
  const { phoneBlocked, churnBlocked, rateBlocked, addressConflicts, other } = partitionBulkSkips(rows);
  if (phoneBlocked.length === rows.length) {
    return `None of the approved customers were updated: ${phoneBlocked.map((r) => r.error).join('; ')}`;
  }
  if (rateBlocked.length === rows.length) {
    return `None of the approved customers were updated: every one ${bulkRateError}.`;
  }
  if (addressConflicts.length === rows.length) {
    return `None of the approved customers were updated: ${addressConflicts.map((r) => r.error).join('; ')}`;
  }
  const parts = [];
  if (phoneBlocked.length) parts.push(`${phoneBlocked.length} refused to prevent sole phone loss (${phoneBlocked.map((r) => r.error).join('; ')})`);
  if (churnBlocked.length) parts.push(`${churnBlocked.length} refused (${churnBlocked.map((r) => r.error).join('; ')})`);
  if (rateBlocked.length) parts.push(`${rateBlocked.length} ${bulkRateError}`);
  if (addressConflicts.length) parts.push(`${addressConflicts.length} address conflict (${addressConflicts.map((r) => r.error).join('; ')})`);
  if (other) parts.push(`${other} deleted/merged since the card was pending`);
  return `None of the approved customers could be updated (${parts.join('; ')}) — nothing was updated.`;
}

function formatBulkSkipWarning(rows, { bulkRateError, otherLabel, prefix, suffix = '', woundDownMessage = null }) {
  const { phoneBlocked, churnBlocked, rateBlocked, addressConflicts, other } = partitionBulkSkips(rows);
  const parts = [];
  if (phoneBlocked.length) parts.push(`${phoneBlocked.length} refused (${phoneBlocked.map((r) => r.error).join('; ')})`);
  if (churnBlocked.length) parts.push(`${churnBlocked.length} refused (${churnBlocked.map((r) => r.error).join('; ')})`);
  if (rateBlocked.length) parts.push(`${rateBlocked.length} ${bulkRateError}`);
  if (addressConflicts.length) parts.push(`${addressConflicts.length} refused (${addressConflicts.map((r) => r.error).join('; ')})`);
  if (other) parts.push(`${other} ${otherLabel}`);
  return `${prefix} — ${parts.join('; ')}${suffix}.${woundDownMessage ? ` ${woundDownMessage}` : ''}`;
}

module.exports = {
  SERVICE_CONTACT_PHONE_COLS,
  smsBrandRefusal,
  sanitizeSmsDraft,
  stripHandTypedEmailSignOff,
  appendSavedGmailSignatureHtml,
  solePhoneLossRefusal,
  formatBlockingPricedVisits,
  assertLockedPhoneGuards,
  filterBulkPhoneBlockedRows,
  loadAndCheckPhoneReplaceProposal,
  mapUpdateCustomerLockError,
  mapBulkRowLockError,
  formatBulkAllSkippedError,
  formatBulkSkipWarning,
};
