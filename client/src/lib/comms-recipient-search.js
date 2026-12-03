import {
  INVISIBLE_CHARS_RE,
  cleanSearchInput,
  digitsOnly,
  matchesPhoneDigits,
  stripLeadingUsOne,
} from '@search-query';

const PHONE_LIKE_RE = /^[+\d\s().\-]+$/;

export function normalizeDirectPhoneInput(value) {
  return String(value ?? '')
    .replace(/\u00A0/g, ' ')
    .replace(INVISIBLE_CHARS_RE, '')
    .normalize('NFKC');
}

export function isPhoneLikeRecipient(value) {
  const cleaned = cleanSearchInput(value);
  return Boolean(cleaned) && PHONE_LIKE_RE.test(cleaned);
}

export function recipientSearchQuery(value) {
  const cleaned = cleanSearchInput(value);
  if (!cleaned) return '';
  if (isPhoneLikeRecipient(cleaned)) {
    return digitsOnly(cleaned).length >= 3 ? cleaned : '';
  }
  return cleaned.length >= 2 ? cleaned : '';
}

function formatSlotLabel(base, name) {
  const cleanName = cleanSearchInput(name);
  return cleanName ? `${base} (${cleanName})` : base;
}

const ALT_CONTACT_SPECS = [
  { phoneKeys: ['secondaryPhone', 'secondary_phone'], nameKeys: ['secondaryContactName', 'secondary_contact_name'], base: 'Secondary phone' },
  { phoneKeys: ['serviceContactPhone', 'service_contact_phone'], nameKeys: ['serviceContactName', 'service_contact_name'], base: 'Service contact' },
  { phoneKeys: ['serviceContact2Phone', 'service_contact2_phone'], nameKeys: ['serviceContact2Name', 'service_contact2_name'], base: 'Service contact' },
  { phoneKeys: ['serviceContact3Phone', 'service_contact3_phone'], nameKeys: ['serviceContact3Name', 'service_contact3_name'], base: 'Service contact' },
];

function firstField(obj, keys) {
  if (!obj) return '';
  for (const key of keys) {
    if (obj[key]) return obj[key];
  }
  return '';
}

function matchAlternateSlot(customer, queryDigits) {
  for (const spec of ALT_CONTACT_SPECS) {
    const phone = firstField(customer, spec.phoneKeys);
    if (matchesPhoneDigits(phone, queryDigits)) {
      return {
        phone,
        label: formatSlotLabel(spec.base, firstField(customer, spec.nameKeys)),
        isAlternate: true,
      };
    }
  }
  return null;
}

export function describeMatchedRecipient(customer, typedInput = '') {
  const mc = customer?.matchedContact;
  if (mc) {
    const isAlternate = Boolean(mc.kind && mc.kind !== 'primary');
    return {
      // Never fall back to customer.phone when an alternate contact matched without a phone.
      phone: isAlternate ? (mc.phone || '') : (mc.phone || customer?.phone || ''),
      label: isAlternate ? (mc.label || '') : '',
      isAlternate,
    };
  }

  const cleaned = cleanSearchInput(typedInput);
  const queryDigits = isPhoneLikeRecipient(cleaned) ? stripLeadingUsOne(digitsOnly(cleaned)) : '';
  if (queryDigits.length >= 3 && !matchesPhoneDigits(customer?.phone, queryDigits)) {
    const alt = matchAlternateSlot(customer, queryDigits);
    if (alt) return alt;
  }

  return { phone: customer?.phone || '', label: '', isAlternate: false };
}

/**
 * Resolves the target phone number when an operator selects a customer match
 * in SMS "To" or Call "To".
 *
 * Owner ruling (2026-12-02): when a full phone number was typed, ALWAYS route
 * to the exact typed number (never silently substitute customer.phone). When a
 * partial phone or name matched an alternate contact (secondary/service
 * contact), route to that matched contact's phone (or '' if it lacks one).
 */
export function resolveRecipientOnPick(customer, typedInput = '') {
  const cleaned = cleanSearchInput(typedInput);
  const typedDigits = isPhoneLikeRecipient(cleaned) ? stripLeadingUsOne(digitsOnly(cleaned)) : '';
  if (typedDigits.length >= 10) return cleaned;
  const matched = describeMatchedRecipient(customer, cleaned);
  if (matched.isAlternate) return matched.phone || '';
  return customer?.phone || matched.phone || '';
}

export function resolveRecipientSelection(customer, typedInput = '') {
  const phone = resolveRecipientOnPick(customer, typedInput);
  const targetDigits = stripLeadingUsOne(digitsOnly(phone));
  const primaryDigits = stripLeadingUsOne(digitsOnly(customer?.phone));
  const isPrimaryPhone = Boolean(targetDigits && primaryDigits && targetDigits === primaryDigits);
  return {
    phone,
    isPrimaryPhone,
    customerId: isPrimaryPhone ? (customer?.id || null) : null,
    customerIdHint: !isPrimaryPhone && phone ? (customer?.id || null) : null,
  };
}

export async function fetchRecipientMatches({ apiBase, query, signal }) {
  const r = await fetch(
    `${apiBase}/admin/customers?search=${encodeURIComponent(query)}&limit=8&suggest=1`,
    {
      headers: {
        Authorization: `Bearer ${localStorage.getItem('waves_admin_token')}`,
      },
      signal,
    },
  );
  if (!r.ok) return null;
  const d = await r.json();
  return d?.customers || [];
}
