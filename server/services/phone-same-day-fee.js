/**
 * The $75 same-day fee on a dead rodent job booked by phone for the day of the call (owner 2026-12-24). The fee goes on only
 * when staff said it on the call, and only onto a price it is known to belong to: the customer is told before booking. Any
 * other same-day job books at the price said, with a note for the office. Never a silent charge.
 */
const { SAME_DAY_FEE, deadRodentKeyForText } = require('./pricing-engine/dead-rodent-lines');
const { deadAnimalRemovalLive } = require('../config/feature-gates');
const { speakerTurns } = require('./call-cadence-intent');
const { dateOnlyString } = require('../utils/date-only');
const { etDateString } = require('../utils/datetime-et');

const FEE_AMOUNT_RE = /(?:^|[^\d,.])75(?:\.00)?(?![\d,]|\.\d)|\bseventy[- ]?five\b/i;
const FEE_REASON_RE = /\bsame[- ]day\b|\bemergency\b/i;
const EXTRA_TODAY_RE = /^(?=.*\btoday\b)(?=.*\b(?:extra|additional|more|fee|charge|on top)\b)/i;
const FEE_WAIVED_RE = /\b(?:waiv\w+|won'?t charge|not (?:going to |gonna )?charg\w+|no (?:extra|additional|same[- ]day|emergency)|(?:leave|leaving|take|taking|knock\w*) (?:\w+ ){1,4}off|without (?:the|that|an?) (?:fee|charge|extra))\b/i;
const FEE_REFUSED_RE = /\b(?:not paying|won'?t pay|don'?t want to pay|too much|too expensive|waive|without (?:the|that) (?:fee|charge|extra))\b/i;

const cents = (value) => Math.round(Number(value || 0) * 100);
const sentences = (text) => text.replace(/^\s*[A-Za-z][A-Za-z0-9 ]{0,20}?\s*:/, '').split(/(?<=[.?!])\s+|\n+/);

// Staff's own words on the fee: the amount, with what it is for in the same sentence or the next. Null when it was never
// said, or when anyone on the call took it back.
function staffFeeWords(transcript) {
  const turns = speakerTurns(String(transcript || '').replace(/[\u2018\u2019]/g, "'"));
  const staff = turns.filter((turn) => /^agent$/i.test(turn.label)).map((turn) => sentences(turn.text));
  const refused = staff.flat().some((line) => FEE_WAIVED_RE.test(line))
    || turns.some((turn) => turn.speaker === 'caller' && FEE_REFUSED_RE.test(turn.text));
  const said = staff.flatMap((lines) => lines
    .map((line, i) => (FEE_REASON_RE.test(line) || EXTRA_TODAY_RE.test(line) ? line : `${line} ${lines[i + 1] || ''}`))
    .filter((words, i) => FEE_AMOUNT_RE.test(lines[i]) && (FEE_REASON_RE.test(words) || EXTRA_TODAY_RE.test(words))));
  return said.length && !refused ? said.join(' ') : null;
}

// What this service costs without the fee, by the price table.
function listPrices(serviceKey) {
  // The gate stops new quotes, and the price table refuses to answer with it off. A phone booking still books, with the note.
  if (!deadAnimalRemovalLive()) return [];
  const { priceDeadAnimalRemoval } = require('./pricing-engine/service-pricing');
  const sanitation = serviceKey === 'rodent_dead_animal_sanitation' ? 'light' : undefined;
  return ['reachable', 'attic'].map((tier) => cents(priceDeadAnimalRemoval({ tier, sanitation }).price));
}

// The visit's total with the fee, in cents, or null when the price said on the call does not settle it.
function totalWithFee(price, serviceKey, words) {
  const list = listPrices(serviceKey);
  if (list.includes(price - cents(SAME_DAY_FEE))) return price;
  // "$594, the $75 same-day fee is included" is a price of its own, not $594 plus the fee.
  return list.includes(price) && !/\binclud/i.test(words) ? price + cents(SAME_DAY_FEE) : null;
}

/**
 * The price a phone booking is saved with, plus what the visit and the office need about the fee: `visitFields` for the visit
 * row, `officeNote` for its internal note. "$594, plus $75 for same day" books $669, and "$669 with the fee" stays $669.
 */
function phoneSameDayPrice(priceInfo, { serviceType, scheduledDate, callAt, transcript }) {
  const serviceKey = deadRodentKeyForText(serviceType || '');
  if (!serviceKey || !callAt || dateOnlyString(scheduledDate) !== etDateString(new Date(callAt))) return priceInfo;
  const words = staffFeeWords(transcript);
  const total = words && priceInfo.source === 'transcript' ? totalWithFee(cents(priceInfo.price), serviceKey, words) : null;
  if (total) return { ...priceInfo, price: total / 100, visitFields: { same_day_fee: SAME_DAY_FEE } };
  return {
    ...priceInfo,
    officeNote: words
      ? `Same-day dead rodent job: staff said the $${SAME_DAY_FEE} same-day fee on the call, but the price said does not show whether it is included. It was NOT added; check the price.`
      : `Same-day dead rodent job: the $${SAME_DAY_FEE} same-day fee is NOT on this visit. Add it only if the customer was told before booking, and never on a free recheck.`,
  };
}

module.exports = { phoneSameDayPrice };
