/**
 * The $75 same-day fee on a dead rodent job booked by phone for the day of the call (owner 2026-12-24). The fee goes on only
 * when staff plainly said it comes on top, and only onto a price it is known to belong to: the customer is told before
 * booking. Any other same-day job books at the price said, with a note for the office. Never a silent charge.
 */
const { SAME_DAY_FEE, deadRodentKeyForText } = require('./pricing-engine/dead-rodent-lines');
const { deadAnimalRemovalLive, isEnabled } = require('../config/feature-gates');
const { speakerTurns } = require('./call-cadence-intent');
const { speakersKnown } = require('./call-renter-booking');
const { dateOnlyString } = require('../utils/date-only');
const { etDateString } = require('../utils/datetime-et');

// $75 as a whole amount: not $175, $75.50, "one hundred seventy-five" or "seventy-five hundred".
const FEE = String.raw`(?<!\d|\d[.,]|\b(?:hundred|hundred and|thousand|one|two|three|four|five|six|seven|eight|nine)[\s-])(?:\$?75(?:\.00)?(?!\d|[.,]\d)|seventy[- ]?five\b(?! hundred| thousand))(?: dollars| bucks)?`;
const SAME_DAY = String.raw`(?:same[- ]day|emergency)`;
const EXTRA = '(?:extra|additional|plus|added|adding|add)';
// The only words allowed between the amount and what it is for, so "$75 for the trap check, and same-day" is not the fee.
const LINK = String.raw`(?:[\s,]+(?:for|to|the|a|an|it|it's|is|since|because|you|we|we're|us|come|coming|get|getting|have|out|there|do|doing|that|this|on|of|top|our|fee|charge|extra|additional|more)){0,8}[\s,]+`;
// Staff telling the customer that $75 is charged on top for coming the same day.
const FEE_ADDED = [
  String.raw`\b${EXTRA}(?: an?| the| our)?(?: extra| additional)? ${FEE}${LINK}(?:${SAME_DAY}|today)\b`,
  String.raw`\b(?:there(?:'s| is|'ll be| will be| would be)|we(?: do)? (?:charge|have)) (?:also )?(?:an?|the|our)? ?${FEE}${LINK}?\s*${SAME_DAY}\b`,
  String.raw`${FEE} (?:extra|more|additional|on top)${LINK}(?:${SAME_DAY}|today)\b`,
  String.raw`\b${SAME_DAY} (?:fee|charge)(?: is| would be| will be|'s)(?: an?)?(?: extra| additional)? ${FEE}`,
].map((source) => new RegExp(source, 'i'));
const FEE_AMOUNT_RE = new RegExp(FEE, 'i');
const FEE_REASON_RE = new RegExp(String.raw`\b${SAME_DAY}\b`, 'i');
const FEE_NAMED_RE = new RegExp(String.raw`\b${SAME_DAY} (?:service )?(?:fee|charge)`, 'i');
const WORK_RE = /\b(?:removal|removing|remove|sanitation|cleanup|job)\b/i;
// A sentence that adds the fee is made of these words only, so one that says anything more (another service, a condition, who
// it is for, "not", "included") is not read as a charge. People take a fee back in more ways than a list of those could hold.
const PLAIN_WORDS = new Set(`okay ok so alright all right and plus yes yeah yep sure perfect great now well it's it is that's that that'll it'll be
  will would the a an our your total price comes makes altogether bringing to for removal removing remove sanitation cleanup dead rodent
  rat mouse animal job there's there there'll we we're do charge have can fee extra additional added add adding more on
  top same day same-day emergency today dollars bucks seventy five seventy-five you us get come coming out since because this also`.split(/\s+/));
const CHECK_IN_RE = /^(?:(?:is|does|would|will) that (?:be )?(?:okay|ok|work|fine|all right|alright|good)(?: (?:for|with) you)?|okay|ok|sound good|all right|alright)\s*\?$/i;
// A yes and nothing else; a question about the time may follow it.
const YES = String.raw`(?:okay|ok|yes|yeah|yep|yup|sure|perfect|great|absolutely|definitely|please|all right|alright|fine|sounds good|go ahead|let's do it|let's do that|(?:that's|that is|that'll be|that will be) (?:fine|okay|ok|good|great|perfect)|that works(?: for me)?)`;
const SAYS_YES_RE = new RegExp(String.raw`^\s*${YES}(?:[\s,.!]+${YES})*[\s,.!]*$`, 'i');
const ASKS_TIME_RE = /^(?:and |so )?(?:when|what time|how soon) (?:can|could|will|would) (?:you|you guys|they|someone|the tech|the technician)(?: be able to)? (?:come|get|be|make it|arrive)(?: (?:out|over|here|there|by|today))*\s*\?$/i;
// Once the customer has said yes, money coming up again reopens it. A restated total with the fee in it does not.
const MONEY_AGAIN_RE = /[$]|\b(?:fees?|charg\w+|charge|surcharge|price|total|cost\w*|extra|discount\w*|waiv\w*|includ\w*|free|drop\w*|skip\w*|off|afford|budget|expensive|deal|knock\w*|split|difference|hundred|seventy\w*|on us|on me|all in|eat|zero|refund\w*|credit\w*|cover\w*|exception|forget|instead|tomorrow|never ?mind|agree\w*|refuse|too much|too high|can't do (?:that|it))\b|\b(?:not|never|\w+n't)\b[^.?!]*\bpay/i;
// Staff's words are read closer still: "I'll take care of that for you" may be about the fee.
const POINTS_BACK_RE = /\b(?:that|that's|this|these|those|it|it's|actually|sorry|only|anymore|still)\b/i;

// Longer ways to say the same thing. "If", "another" and "service" mean something else anywhere but here.
const SAME_THING = [
  [/\bon top of\b/gi, 'on top'], [/\banother (?=\$?75\b|seventy)/gi, 'extra '], [/\b(same[- ]day|emergency) service\b/gi, '$1'],
  [/\bif you(?:'d like| want| need| like) (?:it|us|us out|us to come|us to come out)(?: for)? (?=today\b|same[- ]day\b)/gi, 'to come '],
];
// "Extra" goes with the $75, never with more work ("an extra job").
const EXTRA_WORK_RE = /\b(?:extra|additional|added|more) (?!\$?75\b|seventy|(?:fee|charge|for|since|because|to|today|on)\b)[a-z]/i;

const cents = (value) => Math.round(Number(value || 0) * 100);
const sentencesOf = (turn) => turn.text.replace(/^\s*[A-Za-z][A-Za-z0-9 ]{0,20}?\s*:/, '').split(/(?<=[.?!])\s+|\n+/)
  .map((text) => SAME_THING.reduce((words, [re, plain]) => words.replace(re, plain), text.trim())).filter(Boolean);
const numbersIn = (text) => (text.match(/\d[\d,]*(?:\.\d+)?/g) || []).map((n) => cents(n.replace(/,/g, '')));

// Only plain words, no dollar amount but this price, the fee and their sum, and a "total" that is the sum.
function plainlySaid(text, price, alsoPlain = []) {
  const sum = price + cents(SAME_DAY_FEE);
  const amounts = numbersIn(text);
  const words = text.toLowerCase().match(/[a-z][a-z'-]*/g) || [];
  return words.every((word) => PLAIN_WORDS.has(word) || alsoPlain.includes(word)) && !EXTRA_WORK_RE.test(text) && amounts.every((n) => [price, cents(SAME_DAY_FEE), sum].includes(n))
    && (!/\b(?:total|altogether|bringing|makes|comes)\b/i.test(text) || amounts.includes(sum));
}

const restatesTotal = (text, price) => plainlySaid(text, price) && numbersIn(text).includes(price + cents(SAME_DAY_FEE));

// "$594 plus $75 for same day", "there's a $75 same-day fee". Not "that's the removal plus a $75 same-day fee", which is what a
// price is made of.
function addsFee(text, price) {
  const match = FEE_ADDED.map((re) => re.exec(text)).find(Boolean);
  if (!match || !plainlySaid(text, price)) return false;
  const before = text.slice(0, match.index);
  return numbersIn(before).includes(price) || !WORK_RE.test(before);
}

// One staff turn that quotes the price and the fee together and says nothing else, except the total and "is that okay?". The
// fee without the price in the same turn may be the answer to a question about some other visit.
function turnAddsFee(sentences, price) {
  const at = sentences.findIndex((text) => addsFee(text, price));
  const quoted = sentences.slice(0, at + 1);
  return at >= 0 && quoted.every((text) => plainlySaid(text, price)) && quoted.some((text) => numbersIn(text).includes(price))
    && sentences.slice(at + 1).every((text) => CHECK_IN_RE.test(text) || restatesTotal(text, price));
}

// Only for the office note.
function staffNamedFee(turns) {
  const staff = turns.filter((turn) => turn.staff).flatMap((turn) => turn.sentences);
  return staff.some((text, i) => FEE_NAMED_RE.test(text)
    || (FEE_AMOUNT_RE.test(text) && FEE_REASON_RE.test(`${text} ${staff[i + 1] || ''}`)));
}

// The customer was told the fee comes on top of `price` and said yes, and nothing after that puts it in doubt. When staff say
// the total again, only what follows that counts: "The total is $669" settles whatever was discussed before it.
function feeAgreed(turns, price) {
  return turns.some((turn, i) => {
    if (!turn.staff || !turnAddsFee(turn.sentences, price)) return false;
    const [answer, ...asks] = turns[i + 1]?.caller ? turns[i + 1].sentences : [];
    if (!answer || !SAYS_YES_RE.test(answer) || !asks.every((text) => SAYS_YES_RE.test(text) || ASKS_TIME_RE.test(text))) return false;
    const rest = turns.slice(i + 2);
    const settled = rest.findLastIndex((next) => next.staff && next.sentences.some((text) => restatesTotal(text, price)));
    return rest.slice(Math.max(settled, 0)).every((next) => next.sentences.every((text) => restatesTotal(text, price)
      || !(MONEY_AGAIN_RE.test(text) || numbersIn(text).some((n) => [price, cents(SAME_DAY_FEE)].includes(n)) || (next.staff && POINTS_BACK_RE.test(text)))));
  });
}

// Staff gave one total that has the fee in it ("$669 with the same-day fee"), and never spoke of the fee any other way.
const IN_TOTAL_WORDS = ['with', 'including', 'includes', 'included', 'that'];
function feeInTotal(turns, price) {
  const plain = (text) => plainlySaid(text, price, IN_TOTAL_WORDS);
  const ofFee = (text) => FEE_NAMED_RE.test(text) || FEE_AMOUNT_RE.test(text);
  const staff = turns.filter((turn) => turn.staff);
  return staff.flatMap((turn) => turn.sentences).filter(ofFee).every(plain)
    && staff.some(({ sentences }) => sentences.some(ofFee)
      && sentences.some((text) => plain(text) && numbersIn(text).includes(price + cents(SAME_DAY_FEE))));
}

// What this service costs without the fee, by the price table.
function listPrices(serviceKey) {
  // The gate stops new quotes, and the price table refuses to answer with it off. A phone booking still books, with the note.
  if (!deadAnimalRemovalLive()) return [];
  const { priceDeadAnimalRemoval } = require('./pricing-engine/service-pricing');
  const sanitation = serviceKey === 'rodent_dead_animal_sanitation' ? 'light' : undefined;
  return ['reachable', 'attic'].map((tier) => cents(priceDeadAnimalRemoval({ tier, sanitation }).price));
}

/**
 * The visit's total with the fee, in cents, or null when the call does not settle it: a missed $75 is the office's to add, one
 * nobody agreed to is not ours to take. The price said is either the list price, or the list price with the fee in it.
 */
function totalWithFee(price, serviceKey, turns) {
  const list = listPrices(serviceKey);
  const without = [price, price - cents(SAME_DAY_FEE)].find((amount) => list.includes(amount));
  if (!without) return null;
  const settled = feeAgreed(turns, without) || (without !== price && feeInTotal(turns, without));
  return settled ? without + cents(SAME_DAY_FEE) : null;
}

/**
 * The price a phone booking is saved with, plus what the visit and the office need about the fee: `visitFields` for the visit
 * row, `officeNote` for its internal note. "$594, plus $75 for same day" books $669, and "$669 with the fee" stays $669.
 */
function phoneSameDayPrice(priceInfo, { serviceType, scheduledDate, callAt, transcript, outbound = false }) {
  const serviceKey = deadRodentKeyForText(serviceType || '');
  if (!serviceKey || !callAt || dateOnlyString(scheduledDate) !== etDateString(new Date(callAt))) return priceInfo;
  const turns = speakerTurns(String(transcript || '').replace(/[\u2018\u2019]/g, "'"))
    .map((turn) => ({ staff: /^agent$/i.test(turn.label), caller: turn.speaker === 'caller', sentences: sentencesOf(turn) }));
  // Who said it decides a charge, so the speaker labels must be ones the other call booking rules would trust.
  const known = speakersKnown({ transcriptLabelsTrusted: isEnabled('callAgentCommitTrustedLabels'), callDirection: outbound ? 'outbound' : 'inbound', transcript });
  const total = known && priceInfo.source === 'transcript' ? totalWithFee(cents(priceInfo.price), serviceKey, turns) : null;
  if (total) return { ...priceInfo, price: total / 100, visitFields: { same_day_fee: SAME_DAY_FEE } };
  return {
    ...priceInfo,
    officeNote: staffNamedFee(turns)
      ? `Same-day dead rodent job: the $${SAME_DAY_FEE} same-day fee came up on the call, but not clearly enough to charge it. It was NOT added; check the price.`
      : `Same-day dead rodent job: the $${SAME_DAY_FEE} same-day fee is NOT on this visit. Add it only if the customer was told before booking, and never on a free recheck.`,
  };
}

module.exports = { phoneSameDayPrice };
