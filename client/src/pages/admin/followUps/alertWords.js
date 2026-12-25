// admin-ui-standard: v1
// What an alert says in words: the kinds the server raises, and any kind this file does not know yet.

const KIND = {
  customer_concern: 'Customer concern',
  application_limit: 'Product limit',
  moa_violation: 'Product rotation conflict',
  visit_closeout_review: 'Closeout needs review',
  setup_fee_office_billing: 'Setup fee needs billing',
  collection_hold_invoice_queue_failed: 'Held invoice not queued',
  track_transition_failed: 'Visit status did not save',
  service_photo_reconciliation_required: 'Photos need a check',
  tree_shrub_assessment_partial_photos: 'Photos need a check',
  schedule_route_quality: 'Route needs review',
  tech_out_overflow: 'Technician out',
};

// What a kind says besides its sentences. A kind that is not here says every plain fact it has.
const ALSO = {
  customer_concern: [], track_transition_failed: [], tech_out_overflow: [], collection_hold_invoice_queue_failed: [],
  service_photo_reconciliation_required: [], tree_shrub_assessment_partial_photos: [], schedule_route_quality: [],
  application_limit: ['product_name'], moa_violation: ['product_name'],
  setup_fee_office_billing: ['amount', 'existingSetupCharges'],
  visit_closeout_review: ['payment', 'reason', 'delivery', 'code', 'setupFeeParked'],
};

// Codes that are a sentence of their own.
const CODE_SENTENCE = {
  mark_en_route: 'It should say en route.', mark_on_property: 'It should say on site.',
  mark_complete: 'It should say completed.', cancel: 'It should say cancelled.',
  office_required: 'The payment needs a check.', payer_assigned: 'The bill moved to another payer.', invoice_voided: 'The invoice was voided.',
  delivery_review: 'The summary may not have arrived.', summary_email_bounced: 'The summary email bounced.',
  service_reassigned: 'The service went to another technician.', member_effects_rejected: 'One service did not save.',
};

// Fields the server writes as sentences for the office, in reading order.
const SENTENCE_KEYS = ['message', 'detail', 'action', 'bump_reason', 'note', 'issues'];
const RECORD_ID_KEY = /(?:^id|_ids?|Ids?)$/;
const UUID_VALUE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE_VALUE = /^[a-z0-9]+(?:_[a-z0-9]+)+$/;
const MONEY_KEY = /^(?:amount|feeAmount)$/;
// Setup-fee money the office must bill by hand, and what is already billed (setup-fee-obligation.js): one line each.
const MONEY_LIST_LABEL = { setupFeeParked: 'Setup fee to bill', existingSetupCharges: 'Setup fee already billed' };

// "review_enrollment_unrecorded" / "limitType" -> "Review enrollment unrecorded" / "Limit type".
export function plainWords(code) {
  const words = String(code || '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/_/g, ' ').trim().toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const inWords = (text) => CODE_SENTENCE[text] || (CODE_VALUE.test(text) ? plainWords(text) : String(text));
export const invoiceHref = (id) => `/admin/invoices?invoice=${encodeURIComponent(id)}`;
export const alertKind = (type) => KIND[type] || plainWords(type);

function isReadableKey(key, value) {
  if (key === 'source' || SENTENCE_KEYS.includes(key) || RECORD_ID_KEY.test(key)) return false;
  return value !== null && value !== undefined && value !== '' && !UUID_VALUE.test(String(value));
}

// One payload value in words: dollars for an amount, plain words for a code, and a nested value's own readable parts.
function factText(key, value) {
  if (Array.isArray(value)) return value.filter((v) => isReadableKey('', v)).map((v) => factText(key, v)).filter(Boolean).join('; ');
  if (value && typeof value === 'object') {
    return Object.entries(value).filter(([k, v]) => isReadableKey(k, v))
      .map(([k, v]) => `${plainWords(k)} ${factText(k, v)}`).join(', ');
  }
  return MONEY_KEY.test(key) && Number.isFinite(Number(value)) ? `$${Number(value).toFixed(2)}` : inWords(value);
}

export function payloadFacts(payload) {
  return Object.entries(payload).filter(([key, value]) => isReadableKey(key, value)).flatMap(([key, value]) => {
    if (MONEY_LIST_LABEL[key] && Array.isArray(value)) {
      return value.map((row) => ({
        key, label: MONEY_LIST_LABEL[key], text: factText('amount', row?.amount), href: row?.invoiceId ? invoiceHref(row.invoiceId) : null,
      }));
    }
    return [{ key, label: plainWords(key), text: factText(key, value) }];
  }).filter(({ text }) => text);
}

export function payloadSentences(payload) {
  return SENTENCE_KEYS.flatMap((key) => payload[key]).filter((text) => typeof text === 'string' && text.trim()).map(inWords);
}

// A sentence, a product's name and what to bill need no label.
const lineOf = ({ key, label, text }) => (
  ['product_name', 'amount'].includes(key) || Object.values(CODE_SENTENCE).includes(text) ? text : `${label}: ${text}`
);

/**
 * What an alert says: `lines` to read, `invoice` when it is about just one, and `links` to any others. A `detail` from the server says
 * it all by itself.
 */
export function alertSays(type, payload) {
  const also = payload.detail ? [] : ALSO[type] || Object.keys(payload);
  const sentences = payloadSentences(payload);
  const facts = payloadFacts(Object.fromEntries(also.map((key) => [key, payload[key]])))
    .filter(({ text }) => !sentences.some((sentence) => sentence.includes(text)));
  const invoices = [...new Set([payload.invoiceId].concat(payload.invoiceIds).filter(Boolean))].map(invoiceHref);
  const one = invoices.length === 1;
  return {
    lines: [...new Set([...sentences, ...facts.filter(({ href }) => !href).map(lineOf)])],
    invoice: one ? invoices[0] : null,
    links: [
      ...(one ? [] : invoices.map((href, at) => ({ href, label: `Invoice ${at + 1}` }))),
      ...facts.filter(({ href }) => href).map((fact) => ({ href: fact.href, label: lineOf(fact) })),
    ],
  };
}
