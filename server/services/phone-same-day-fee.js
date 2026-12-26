/**
 * The $75 same-day fee on a dead rodent job booked by phone for the day of the call (owner 2026-12-24). This never changes a
 * price: the visit books at the total staff quoted and the customer accepted, as the call reading has it. When that total is
 * the list price plus $75 and staff said the fee is why, the visit records the $75 as the fee. Any other same-day job gets a
 * note for the office, who add it if the customer agreed. A script that adds $75 by what was said would charge people who
 * were told it is waived, conditional or already included: there are more ways to say that than it could know.
 */
const { SAME_DAY_FEE, deadRodentKeyForText } = require('./pricing-engine/dead-rodent-lines');
const { deadAnimalRemovalLive, isEnabled } = require('../config/feature-gates');
const { speakerTurns } = require('./call-cadence-intent');
const { speakersKnown } = require('./call-renter-booking');
const { dateOnlyString } = require('../utils/date-only');
const { etDateString } = require('../utils/datetime-et');

const FEE_NAMED_RE = /\b(?:same[- ]day|emergency) (?:service )?(?:fee|charge)/i;
const FEE_AMOUNT_RE = /(?<![\d.,])75(?:\.00)?(?!\d|[.,]\d)|\bseventy[- ]?five\b/i;
const FEE_REASON_RE = /\b(?:same[- ]day|emergency)\b|^(?=.*\btoday\b)(?=.*\b(?:extra|additional|plus)\b)/i;
const namesFee = (text) => FEE_NAMED_RE.test(text) || (FEE_AMOUNT_RE.test(text) && FEE_REASON_RE.test(text));
// Staff said the fee is charged when the sentence is made of these words only. One that says anything more ("won't",
// "without", another job) may be about not charging it.
const PLAIN_WORDS = new Set(`okay ok so alright all right and plus yes yeah yep sure perfect great now well it's it is that's that that'll it'll be
  will would the a an our your total price comes makes altogether bringing to with including includes included for removal removing remove
  sanitation cleanup dead rodent rat mouse animal there's there there'll we do charge have fee extra additional added add adding on top of
  same day same-day emergency service today dollar dollars bucks seventy five seventy-five if you want need us get come coming out since because
  this also`.split(/\s+/));

const cents = (value) => Math.round(Number(value || 0) * 100);
const dollars = (amount) => `$${Number(amount).toFixed(2)}`;
const amountsIn = (text) => (text.match(/\d[\d,]*(?:\.\d+)?/g) || []).map((n) => cents(n.replace(/,/g, '')));

function staffSentences(transcript) {
  return speakerTurns(String(transcript || '').replace(/[\u2018\u2019]/g, "'")).filter((turn) => /^agent$/i.test(turn.label))
    .flatMap((turn) => turn.text.replace(/^\s*[A-Za-z][A-Za-z0-9 ]{0,20}?\s*:/, '').split(/(?<=[.?!])\s+|\n+/));
}

// The list price in cents when `price` is that plus the fee, else null.
function listPriceUnderFee(price, serviceKey) {
  // The gate stops new quotes, and the price table refuses to answer with it off. A phone booking still books, with the note.
  if (!deadAnimalRemovalLive()) return null;
  const { priceDeadAnimalRemoval } = require('./pricing-engine/service-pricing');
  const sanitation = serviceKey === 'rodent_dead_animal_sanitation' ? 'light' : undefined;
  const list = ['reachable', 'attic'].map((tier) => cents(priceDeadAnimalRemoval({ tier, sanitation }).price));
  return list.find((amount) => amount === price - cents(SAME_DAY_FEE)) ?? null;
}

// Staff said this total and the fee together: in one sentence ("it's $594 plus $75 for same day, so $669"), or in two where the
// second gives the total or says what it includes. What they said next does not point back at it ("we can skip that"), every
// other time they named the fee was as plain, and nothing was about waiving.
function feeInPrice(price, serviceKey, staff) {
  const list = listPriceUnderFee(price, serviceKey);
  if (list === null || staff.some((text) => /\bwaiv/i.test(text))) return false;
  const plain = (text) => (text.toLowerCase().match(/[a-z][a-z'-]*/g) || []).every((word) => PLAIN_WORDS.has(word))
    && amountsIn(text).every((amount) => [list, cents(SAME_DAY_FEE), price].includes(amount));
  const hasTotal = (text = '') => amountsIn(text).includes(price);
  const pointsBack = (text = '') => /\b(?:that|this|it)\b/i.test(text) && !/\?\s*$/.test(text) && !(plain(text) && hasTotal(text));
  const together = (first, second = '') => plain(first) && plain(second)
    && ((namesFee(first) && hasTotal(second)) || (hasTotal(first) && namesFee(second) && /\binclud/i.test(second)));
  return staff.filter(namesFee).every(plain) && staff.some((text, i) => (
    (plain(text) && namesFee(text) && hasTotal(text) && !pointsBack(staff[i + 1])) || (together(text, staff[i + 1]) && !pointsBack(staff[i + 2]))));
}

/** The price a phone booking is saved with, unchanged, plus `visitFields` for the visit row or `officeNote` for its internal note. */
function phoneSameDayPrice(priceInfo, { serviceType, scheduledDate, callAt, transcript, outbound = false }) {
  const serviceKey = deadRodentKeyForText(serviceType || '');
  if (!serviceKey || !callAt || dateOnlyString(scheduledDate) !== etDateString(new Date(callAt))) return priceInfo;
  const staff = staffSentences(transcript);
  // Which words are staff's matters, so the speaker labels must be ones the other call booking rules would trust.
  const known = speakersKnown({ transcriptLabelsTrusted: isEnabled('callAgentCommitTrustedLabels'), callDirection: outbound ? 'outbound' : 'inbound', transcript });
  if (known && priceInfo.source === 'transcript' && feeInPrice(cents(priceInfo.price), serviceKey, staff)) {
    return { ...priceInfo, visitFields: { same_day_fee: SAME_DAY_FEE } };
  }
  const saved = priceInfo.price > 0 ? `This visit is saved at ${dollars(priceInfo.price)}` : 'This visit has no price yet';
  return {
    ...priceInfo,
    officeNote: `Same-day dead rodent job: the $${SAME_DAY_FEE} same-day fee was not confirmed from the call. ${saved}, and nothing was added. Check the call. Add the fee only if the customer agreed to it before booking and the price does not already include it, and never on a free recheck.`,
  };
}

module.exports = { phoneSameDayPrice };
