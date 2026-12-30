'use strict';

/** Takes card, bank account, routing and Social Security numbers out of an answer: Claude's (claude-access.js) and the bar's (admin-read-tools.js). */
const { maskCardNumbers } = require('./note-secret-scrubber');

const HIDDEN = '[removed]';
const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
// A field that names a bank account, routing or Social Security number. Its last four stay, and so does a bank's name.
const BANK_FIELD_RE = /routing_?(number|no|num)|aba_?number|bank_?account_?(number|no|num)|^iban$|^(ssn|social_?security(_?number)?)$/i;
// The same said in words: "routing number is 063100277", "acct # 000123456789", "123-45-6789".
const BANK_WORDS_RE = /\b((?:routing|aba|account|acct)(?:\s*(?:number|num|no\.?|#))?\s*(?:is|:|=|-)?\s*)\d(?:[ -]?\d){7,16}\b/gi;
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/g;

function hideNumbers(text) {
  if (UUID_RE.test(text)) return text;
  return (maskCardNumbers(text) ?? text).replace(BANK_WORDS_RE, `$1${HIDDEN}`).replace(SSN_RE, HIDDEN);
}

// A record's own id can look like a card number; it stays, or the next look-up could not name the record.
function hideMoneyNumbers(value, key = '') {
  if (value === null || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map((item) => hideMoneyNumbers(item, key));
  if (typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, hideMoneyNumbers(item, name)]));
  if (BANK_FIELD_RE.test(key)) return HIDDEN;
  if (/(^|_)ids?$|Ids?$/.test(key)) return value;
  const text = String(value);
  const clean = hideNumbers(text);
  return clean === text ? value : clean;
}

module.exports = { hideMoneyNumbers };
