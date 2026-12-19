'use strict';

// Reschedule guard helpers (Phase 0): visit-scoped newerMove, specialty filter & shared-phone check.
const { statesNewAddress } = require('./call-triage-flags');
const { lineOfV2Category, lineOfServiceName } = require('./call-estimate-service-match');
const { addressKey } = require('./customer-properties');
const { phoneMatchDigits } = require('../utils/phone');
const { KNOWN_CALLER_PHONE_COLS } = require('../utils/known-caller-phone');

const NON_SPECIFIC_V2_CATEGORIES = new Set(['', 'other', 'unknown', 'none']);
const ONE_TO_ONE_RECURRING_CATEGORIES = new Set(['pest_general', 'mosquito', 'lawn_care']);
const CORE_RECURRING_LINES = new Set(['pest', 'lawn', 'mosquito']);
const RESCHEDULE_COMPATIBLE_INTENTS = new Set(['', 'follow_up_existing_service']);
const SPECIALTY_OR_ONETIME_SERVICE_RE = /\b(?:bed\s*bug|flea|tick|stinging|wasp|hornet|bee|yellow\s*jacket|german\s*roach|roach\s+cleanout|fire\s*ant|termite|wdo|rodent|rat|mice|mouse|wildlife|exclusion|bat|mole|vole|carpet\s*beetle|silverfish|moth|drain\s*fl(?:y|ies)|gnat|bird|inspection|assessment|one[\s-]*time)\b/i;

function newerMoveForVisit(conn, plan, settled) {
  const q = conn('reschedule_log').where('created_at', '>', settled.created_at);
  if (plan.seriesMove && settled.customer_id) {
    return q.where({ customer_id: settled.customer_id }).first('id');
  }
  const visitId = plan.visitId;
  const originalDate = plan.movedDate || (plan.from && plan.from.date) || null;
  if (settled.customer_id && originalDate) {
    q.where((qb) => qb.where({ scheduled_service_id: visitId }).orWhere({ customer_id: settled.customer_id, original_date: originalDate }));
  } else {
    q.where({ scheduled_service_id: visitId });
  }
  return q.first('id');
}

function unnamedCategoryAllowsVisit(row, serviceRequest, authoritativeServiceName) {
  const sr = serviceRequest && typeof serviceRequest === 'object' ? serviceRequest : { primary_service_category: serviceRequest };
  const intent = String(sr.service_intent || '').trim().toLowerCase();
  if (!RESCHEDULE_COMPATIBLE_INTENTS.has(intent)) return false;
  if (row.is_recurring !== true) return false;
  const serviceName = authoritativeServiceName(row);
  if (!serviceName || SPECIALTY_OR_ONETIME_SERVICE_RE.test(serviceName)) return false;
  const visitLine = lineOfServiceName(serviceName);
  if (!visitLine || !CORE_RECURRING_LINES.has(visitLine)) return false;
  const raw = String(sr.primary_service_category || '').trim().toLowerCase();
  if (NON_SPECIFIC_V2_CATEGORIES.has(raw)) return true;
  if (!ONE_TO_ONE_RECURRING_CATEGORIES.has(raw)) return false;
  const askedLine = lineOfV2Category(raw);
  return Boolean(askedLine) && visitLine === askedLine;
}

function selectUnnamedMovedDateCandidates(futureAtProperty, movedDate, serviceRequest, dateOnly, authoritativeServiceName) {
  const onDay = futureAtProperty.filter((row) => dateOnly(row.scheduled_date) === movedDate);
  if (onDay.length === 1 && !unnamedCategoryAllowsVisit(onDay[0], serviceRequest, authoritativeServiceName)) return [];
  return onDay;
}

function callSharedPhoneAmbiguous(call) {
  const raw = call && call.ai_validation;
  if (!raw) return false;
  if (typeof raw === 'string') {
    try { return JSON.parse(raw)?.known_caller_shared_phone === true; } catch { return false; }
  }
  return raw.known_caller_shared_phone === true;
}

async function otherCustomerSharesCallPhone(conn, settled, counterpartPhone) {
  if (callSharedPhoneAmbiguous(settled)) return true;
  const keys = phoneMatchDigits(counterpartPhone(settled));
  if (!keys.length) return false;
  try {
    const ph = keys.map(() => '?').join(', ');
    const frag = KNOWN_CALLER_PHONE_COLS
      .map((col) => `regexp_replace(COALESCE(${col}, ''), '[^0-9]', '', 'g') IN (${ph})`)
      .join(' OR ');
    const other = await conn('customers')
      .whereNull('deleted_at')
      .where('id', '!=', settled.customer_id)
      .whereRaw(`(${frag})`, KNOWN_CALLER_PHONE_COLS.flatMap(() => keys))
      .first('id');
    return Boolean(other && String(other.id) !== String(settled.customer_id));
  } catch {
    return true;
  }
}

function resolveReschedulePropertyKey(v2, customer, knownKeys, call = null, sharedPhoneAmbiguous = false) {
  const single = knownKeys.size === 1;
  const knownCustomerForAddress = single
    ? {
      hasAddress: Boolean(customer.address_line1),
      addressLine1: customer.address_line1 ?? null,
      addressLine2: customer.address_line2 ?? null,
      addressCity: customer.city ?? null,
      addressZip: customer.zip ?? null,
      propertyCount: 1,
      sharedPhoneAmbiguous: Boolean(sharedPhoneAmbiguous) || callSharedPhoneAmbiguous(call),
    }
    : null;
  if (!statesNewAddress(v2, knownCustomerForAddress)) return single ? [...knownKeys][0] : null;
  const stated = (v2.property && v2.property.service_address) || {};
  return stated.street_line_1
    ? addressKey({ address_line1: stated.street_line_1, address_line2: stated.street_line_2, city: stated.city, zip: stated.postal_code })
    : null;
}

module.exports = {
  newerMoveForVisit,
  unnamedCategoryAllowsVisit,
  selectUnnamedMovedDateCandidates,
  callSharedPhoneAmbiguous,
  otherCustomerSharesCallPhone,
  resolveReschedulePropertyKey,
};
