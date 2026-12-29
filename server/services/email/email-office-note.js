'use strict';

/**
 * The line an email draft leaves for the office: what the customer asked that our records do not answer (owner 2026-12-28). The model
 * writes it under the reply; it is cut off here before anything reaches Gmail and shown beside the draft in the portal.
 */
const ANSWER_RULES = [
  'Find every question and request in the newest email first, then answer each one, in the order they asked. When the facts do not answer one, say plainly that we still need to confirm it: name it, and never say when.',
  'Prices: state a price, fee, balance or total only when the facts below give that exact figure, in the same words ("per application", "a year"). Never add, multiply, discount or estimate one.',
  'After the reply, on a new last line, write "OFFICE NOTE:" and the questions you could not answer from the facts, in a few plain words, or "OFFICE NOTE: none". The customer never sees that line.',
].join('\n');

const NOTE_RE = /(?:^|\n)[ \t*_#>-]*office\s+note\b[ \t*_]*:?[ \t*_]*/i;
const NOTHING_RE = /^(?:none|nothing|n\/a|no)?[.\s]*$/i;
const MAX_NOTE_CHARS = 400;

function splitOfficeNote(text) {
  const raw = String(text || '');
  const found = NOTE_RE.exec(raw);
  if (!found) return { reply: raw, note: null };
  const note = raw.slice(found.index + found[0].length).replace(/[*_\s]+/g, ' ').trim().slice(0, MAX_NOTE_CHARS);
  return { reply: raw.slice(0, found.index).trimEnd(), note: NOTHING_RE.test(note) ? null : note };
}

const cents = (figure) => Math.round(Number(figure.replace(/,/g, '')) * 100);
const MONEY_RE = /\$\s?(\d+(?:,\d{3})*(?:\.\d{1,2})?)/g;
// The account facts hold amounts as bare numbers, under these names only (email-reply-context.js accountBillingFacts and billingLaneFact).
// Any other number there is a date, a count or a street address, never a price.
const JSON_AMOUNT_RE = /(?:"(?:amountDue|amount|base|surcharge|total)":"?|\boutstanding_balance \[present\] = )(\d+(?:\.\d+)?)/g;

/** The dollar figures in a reply that are nowhere in what the model was given. No `given` = this draft is not checked. */
function unknownPrices(reply, given) {
  if (!given) return [];
  const known = new Set([...given.matchAll(MONEY_RE), ...given.matchAll(JSON_AMOUNT_RE)].map((found) => cents(found[1])));
  return [...String(reply).matchAll(MONEY_RE)].filter((found) => !known.has(cents(found[1]))).map((found) => found[0]);
}

module.exports = { ANSWER_RULES, splitOfficeNote, unknownPrices };
