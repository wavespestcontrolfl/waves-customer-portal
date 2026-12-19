'use strict';

// Card #3 live payment-policy matchers (owner 2026-12-19):
// - Unverified card-surcharge / percentage-fee claims (digits or spelled-out words)
// - Card-fee and saved-card Zelle policy inbound scoping (excluding generic service-fee
//   questions and payment-status / invoice-specific Zelle questions)
// - Live policy sentence table computed on every call from sms-company-facts.livePaymentPolicyLines()

const ZELLE_WORD_RE = /\bzelle\b/i;
const CONTACT_RESIDUAL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}|(?:\+?1[-.\s]?)?(?:\(\d{3}\)|\d{3})[-.\s]?\d{3}[-.\s]?\d{4}/i;
const EXISTING_INVOICE_REF_RE = /\b(?:my|our|the|this|that|current|open|last|latest|recent|today'?s|unpaid|outstanding)\s+(?:open\s+|unpaid\s+|current\s+|last\s+|recent\s+)?(?:invoice|bill|balance|charge|statement)\b/i;

const PERCENT_NUMBER_WORD_SRC = '(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|half|quarter)(?:\\s+(?:point\\s+(?:zero|one|two|three|four|five|six|seven|eight|nine)|and\\s+a\\s+half))?';
const PERCENT_AMOUNT_SRC = `(?:\\d+(?:\\.\\d+)?\\s*(?:%|percent\\b)|${PERCENT_NUMBER_WORD_SRC}\\s+percent\\b)`;
const BARE_PERCENT_RE = new RegExp(`\\b${PERCENT_AMOUNT_SRC}`, 'i');
const CARD_FEE_CLAIM_RE = new RegExp(
  `\\bsurcharg\\w*|\\b${PERCENT_AMOUNT_SRC}[^.?!]{0,45}\\b(?:fee|fees|card|cards|credit|debit|charge|charges|processing|convenience|transaction|add|added|extra)\\b|\\b(?:card|cards|credit|debit|processing|convenience|transaction)\\b[^.?!]{0,45}\\b${PERCENT_AMOUNT_SRC}|\\b(?:credit|debit|prepaid)\\s+cards?\\b[^.?!]{0,30}\\b(?:are\\s+free|is\\s+free|no\\s+(?:extra\\s+|added\\s+)?fees?|fee[-\\s]?free|cost(?:s)?\\s+(?:extra|more)|(?:extra|added|additional)\\s+(?:fee|fees|charge|charges)|charge(?:s|d)?\\s+extra)\\b|\\b(?:no\\s+(?:extra\\s+|added\\s+)?fees?|fee[-\\s]?free|(?:extra|added|additional)\\s+(?:fee|fees|charge|charges))\\b[^.?!]{0,30}\\b(?:credit|debit|prepaid)\\s+cards?\\b`,
  'i',
);

const PAYMENT_METHOD_CTX_SRC = '(?:credit|debit|prepaid|cards?|pay|paying|payment|checkout|processing|convenience|transaction|surcharg\\w*|apple\\s+pay|google\\s+pay|ach|bank|zelle)';
const CARD_FEE_QUESTION_RE = new RegExp(
  `\\b(?:surcharg\\w*|(?:credit|debit|card|processing|convenience|transaction)\\s+fees?|fee[-\\s]?free|(?:avoid|skip|without|no)\\s+(?:the\\s+|a\\s+|any\\s+)?(?:credit\\s+|card\\s+|processing\\s+|convenience\\s+|transaction\\s+)fees?|(?:extra|added|additional|avoid|skip|without|no)\\s+(?:the\\s+|a\\s+|any\\s+)?(?:added\\s+|extra\\s+)?fees?\\b[^.?!]{0,35}\\b${PAYMENT_METHOD_CTX_SRC}\\b|\\b${PAYMENT_METHOD_CTX_SRC}\\b[^.?!]{0,35}\\b(?:(?:extra|added|additional)\\s+fees?|(?:avoid|skip|without|no)\\s+(?:the\\s+|a\\s+|any\\s+)?(?:added\\s+|extra\\s+)?fees?|charge(?:s|d)?\\s+extra|extra\\s+charge|cost(?:s)?\\s+more)|(?:charge|add|cost|pay)(?:s|ing)?\\s+(?:extra|more)\\b[^.?!]{0,35}\\b${PAYMENT_METHOD_CTX_SRC}\\b|(?:credit|debit|prepaid)\\s+cards?\\b[^.?!]{0,30}\\b(?:fees?|surcharg\\w*)|fees?\\b[^.?!]{0,30}\\b(?:credit|debit|prepaid|cards?|apple\\s+pay|google\\s+pay|ach|bank))\\b|\\b(?:2\\.9|3)\\s*(?:%|percent\\b)|\\b(?:two\\s+point\\s+nine|three)\\s+percent\\b`,
  'i',
);

const ZELLE_STATUS_QUESTION_RE = /\b(?:did\s+(?:you\s+(?:get|receive)|my\s+zelle|the\s+zelle|it)|was\s+(?:my\s+|the\s+)?zelle\b|got\s+my\s+zelle|receiv(?:e|ed)\s+(?:my\s+|the\s+)?zelle|go\s+through|went\s+through|come\s+through|came\s+through|clear(?:ed)?|post(?:ed)?|land(?:ed)?|arriv(?:e|ed)|my\s+zelle\s+work)\b/i;
const ZELLE_POLICY_INTENT_RE = /\b(?:(?:can|could|may|do|how\s+(?:do|can|would))\s+(?:i|we|you)\b[^.?!]{0,35}\b(?:pay|paying|use|using|send|switch|take|accept|offer)\b[^.?!]{0,30}\bzelle\b|(?:want|prefer|rather|like|switch|change|hoping|looking)\b[^.?!]{0,30}\b(?:pay|paying|use|using|switch|change|send)?\b[^.?!]{0,20}\bzelle\b|\bzelle\b[^.?!]{0,35}\b(?:instead|rather\s+than|card\s+on\s+file|saved\s+card|autopay|auto-pay|auto\s+pay|automatic|avoid\s+(?:the\s+)?(?:card\s+)?fee|skip\s+(?:the\s+)?(?:card\s+)?fee)|(?:turn\s+off|pause|stop|hold|skip)\b[^.?!]{0,35}\b(?:autopay|auto-pay|auto\s+pay|automatic\s+card|saved\s+card|card\s+on\s+file)\b[^.?!]{0,35}\bzelle\b)/i;

const hasPercentFigure = (text) => BARE_PERCENT_RE.test(String(text ?? ''));
const hasResidualContactInfo = (text) => CONTACT_RESIDUAL_RE.test(String(text ?? ''));
const referencesExistingInvoice = (inbound) => (
  require('./zelle-target-invoice').explicitInvoiceReference(inbound) || EXISTING_INVOICE_REF_RE.test(String(inbound ?? ''))
);

function wrapLivePolicyQuestion(baseQuestion, text) {
  if (!ZELLE_WORD_RE.test(text)) return baseQuestion;
  // Any live policy sentence that mentions Zelle (including the fee-free methods list when
  // ZELLE_RECIPIENT is set) must never bypass invoice-specific Zelle eligibility checks.
  return (inbound) => {
    const ok = typeof baseQuestion === 'function' ? baseQuestion(inbound) : baseQuestion.test(inbound);
    return ok && !referencesExistingInvoice(inbound);
  };
}

function buildMatchesZellePolicyQuestion(inboundAsksPaymentStatus) {
  return function matchesZellePolicyQuestion(inbound) {
    const text = String(inbound ?? '');
    if (!text) return false;
    if (ZELLE_STATUS_QUESTION_RE.test(text) || inboundAsksPaymentStatus(text)) return false;
    if (referencesExistingInvoice(text)) return false;
    return ZELLE_POLICY_INTENT_RE.test(text);
  };
}

function buildFeeFreeMethodsQuestionRe(payingQuestionRe) {
  return new RegExp(`${CARD_FEE_QUESTION_RE.source}|${payingQuestionRe.source}`, 'i');
}

function buildLivePaymentPolicySentences({ feeFreeMethodsQuestionRe, inboundAsksPaymentStatus }) {
  const matchesZellePolicyQuestion = buildMatchesZellePolicyQuestion(inboundAsksPaymentStatus);
  return function livePaymentPolicySentences() {
    const { livePaymentPolicyLines } = require('./sms-company-facts');
    const out = new Map();
    for (const fact of livePaymentPolicyLines()) {
      const isZelleCardPolicy = fact.startsWith('Paying by Zelle with a card on file:');
      const isCardFees = fact.startsWith('Card fees:');
      if (!isZelleCardPolicy && !isCardFees) continue;
      const question = isZelleCardPolicy ? matchesZellePolicyQuestion : CARD_FEE_QUESTION_RE;
      const put = (text, q) => {
        if (text && !out.has(text)) out.set(text, { question: wrapLivePolicyQuestion(q, text), isPaying: true });
      };
      put(fact, question);
      const fullBody = /^[A-Z][^:.]{0,45}:\s+(.+)$/.exec(fact);
      if (fullBody) put(fullBody[1], question);
      for (const sentence of fact.split(/(?<=[.!?])\s+/)) {
        const q = isCardFees && /have no added fee\.$/.test(sentence) ? feeFreeMethodsQuestionRe : question;
        put(sentence, q);
        const body = /^[A-Z][^:.]{0,45}:\s+(.+)$/.exec(sentence);
        if (body) put(body[1], q);
      }
    }
    return [...out];
  };
}

module.exports = {
  BARE_PERCENT_RE,
  CARD_FEE_CLAIM_RE,
  CARD_FEE_QUESTION_RE,
  ZELLE_STATUS_QUESTION_RE,
  ZELLE_POLICY_INTENT_RE,
  hasPercentFigure,
  hasResidualContactInfo,
  buildFeeFreeMethodsQuestionRe,
  buildLivePaymentPolicySentences,
};
