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

const FEE_NAMED_RE = /\b(?:same[- ]day|emergency) (?:service )?(?:fee|charge)|\bfees?\b/i;
const FEE_AMOUNT_RE = /(?<![\d.,])75(?:\.00)?(?!\d|[.,]\d)/;
const FEE_REASON_RE = /\b(?:same[- ]day|emergency)\b|^(?=.*\btoday\b)(?=.*\b(?:extra|additional|plus)\b)/i;
const namesFee = (text) => FEE_NAMED_RE.test(text) || (FEE_AMOUNT_RE.test(text) && FEE_REASON_RE.test(text));
const PRICE_TALK_RE = /\$|\b(?:fees?|\w*charg\w*|extra|additional|same[- ]day|emergency|prices?|cost\w*|total|75|hundred|dollars?|bucks)\b/i;
// A price said with no dollar sign. A house number has a street name after it, a phone number more digits.
const BARE_PRICE_RE = /(?<![\d,.-])\d{3}(?:\.\d\d)?(?!\d|-|\) ?\d|[.,]\d|\s+(?:\d|[A-Z][a-z]))/;
const talksPrice = (text) => PRICE_TALK_RE.test(text) || BARE_PRICE_RE.test(text);
const mayMeanPrice = (text) => talksPrice(text) || /\b(?:that|this|it)\b/i.test(text);
const asks = (text) => /\?\s*$/.test(text);
const TIME_QUESTION_RE = /^(?:(?:and|so|okay|ok|great),? )?(?:(?:what time|how soon|how long)\b|when\b(?!.*\b(?:that|this|it)\b))/i;
// Staff asking for something the visit needs, which the customer's next sentence answers.
const VISIT_QUESTION_RE = /\b(?:address|street|city|zip|name|spell|phone|number|gate|code)\b/i;
// The only ways to say the $75 is the same-day fee, that a total includes it, and that a total is what it adds up to.
const FEE_75_RE = /\$?75(?:\.00)?(?: dollars?| bucks)?(?: for)?(?: the)? (?:same[- ]day|emergency)(?: service)?(?: fee| charge)?(?=[,.;?!]|$| so\b| for a total\b)|(?:same[- ]day|emergency) (?:service )?(?:fee|charge) (?:is|of) \$?75\b/i;
const INCLUDES_FEE_RE = /\b(?:includ(?:es?|ing|ed) (?:(?:the|a|our) )?(?:\$?75(?:\.00)?(?: dollars?| bucks)? )?|with (?:(?:the|our) )?)(?:same[- ]day|emergency) (?:service )?(?:fee|charge)(?=[,.;?!]|$)|\b(?:same[- ]day|emergency) (?:service )?(?:fee|charge) (?:is )?included(?=[,.;?!]|$)/i;
const ADDS_RE = /\b(?:plus|extra|additional|add\w*|top)\b/i;
const LINKS_TOTAL_RE = /\b(?:so|that's|that is|that'll be|comes? to|makes|bringing|altogether|total)\b/i;
// What comes right before the $75 when it is the fee: "plus", "there's an extra", "the same-day fee is". Any other word there
// ("for sanitation we charge $75 for same day") may make it the price of something else.
const SAME_DAY_FEE_IS_RE = /\b(?:same[- ]day|emergency) (?:service )?(?:fee|charge) (?:is|of)\b/gi;
const LEAD_WORDS = new Set("there's there is a an the our extra additional add adding also then it's".split(' '));
const ADDS_UP_TO_RE = /\b(?:bringing (?:that|it) to|that comes to|that makes (?:it|that)) \$?\d/i;
// Staff said the fee is charged when the sentence is made of these words only. One that says anything more ("won't",
// "without", another job) may be about not charging it.
const PLAIN_WORDS = new Set(`okay ok so alright all right and plus yes yeah yep sure perfect great now well it's it is that's that that'll it'll be
  will the a an our your total price comes makes altogether bringing to with including includes included for removal
  sanitation cleanup dead rodent rat mouse animal there's there there'll we do charge have fee extra additional added add adding of
  same day same-day emergency service today dollar dollars bucks you us get come coming out since because
  this also`.split(/\s+/));
// What may link the $75 to the total it adds up to ("for same day, so", "same-day fee. That comes to").
const SUM_WORDS = new Set("for the same day same-day emergency service fee charge dollars bucks so that's that that'll is it it's your total price comes come makes to altogether bringing will be today a of".split(' '));
// What may be said once the total is given: agreeing, asking whether it works, saying it again, booking it, goodbyes.
const AGREED_WORDS = new Set(`okay ok so alright all right yes yeah yep sure perfect great now well it's it is that's that this be the a our your total price
  and for today you we i fine good sounds sound works work does do thanks thank let's go ahead see at schedule scheduled book booked dollars bucks
  me us that'll then please absolutely definitely awesome correct sir ma'am oh um uh hmm any questions
  bye goodbye nice have night soon later can there here between by around tech technician with very appreciate
  to day you'll we'll will they got text you're welcome i'll i'm we're agree accept set appointment visit confirm confirmed are come coming arrive calling waves pest control noon minutes hour hours`.split(/\s+/));
// An address, a name or a phone number: words from here, and names, which are written with a capital. The first word of a
// sentence always has one, so it is never taken for a name.
const ANSWER_WORDS = new Set([...AGREED_WORDS, ...'my number address name phone code gate zip in on of street lane drive road court avenue unit apartment north south east west'.split(' ')]);
const inSmallWords = (words, text) => [...text.matchAll(/[a-z][a-z'-]*/gi)].every(({ 0: word, index }) => (index > 0 && /^[A-Z]/.test(word)) || words.has(word.toLowerCase()));
// Asking for one of those, or for the time.
const QUESTION_WORDS = new Set([...ANSWER_WORDS, ..."what what's when how long time make arrive come someone could may give last first best get".split(' ')]);

const cents = (value) => Math.round(Number(value || 0) * 100);
const dollars = (amount) => `$${Number(amount).toFixed(2)}`;
const amountsIn = (text) => (text.match(/\d[\d,]*(?:\.\d+)?/g) || []).map((n) => cents(n.replace(/,/g, '')));

// "at 5:30 pm", "see you between three and five": a time of day, which is not an amount. A bare "at six" is one only in a
// sentence about somebody arriving, or right after "what time?"; "let's do it at six" could be an offer. A number word anywhere else is not plain talk.
const HOUR = String.raw`(?:(?:1[0-2]|[1-9])(?::[0-5]\d)?(?: ?[ap]\.?m\b)?(?![\d,.:]*\d)|(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b(?![ -](?:one|two|three|four|five|six|seven|eight|nine|\d|\w+teen|\w+ty|hundred|dollar|buck)))`;
const CLOCK_RE = new RegExp(String.raw`\b(?:(?:between|from) ${HOUR} (?:and|to) ${HOUR}|(?:at|by|around|for(?= \d[\d:]* ?[ap]\.?m\b)) ${HOUR})`, 'gi');
const ARRIVAL_RE = /\b(?:arriv\w*|be (?:there|here|out)|see you|schedul\w*|tech\w*|(?:we|i|he|she|they)(?:'ll| will| can) come(?: out)? (?:at|by|around|between|from))\b/i;
const withoutTimes = (said, before = '') => {
  const arriving = !PRICE_TALK_RE.test(said) && (ARRIVAL_RE.test(said) || (asks(before) && TIME_QUESTION_RE.test(before)));
  return said.replace(CLOCK_RE, (time) => (arriving || /:\d|\d ?[ap]\.?m\b/i.test(time) ? '' : time)).replace(/\b(be|come) out\b/gi, '$1');
};

// Whole phrases that are never about the price, though a word in them could be ("that is too much"). Any other "if" is a condition.
const COURTESY_RE = /\b(?:(?:thank you|thanks) (?:so|very) much|(?:thank you|thanks) for (?:your|the|all your) help|have a (?:good|great|nice) one|you too|(?:i'll|i will|i can) pay(?= \$?\d)|(?:is there )?anything else(?: (?:i|we) can (?:help you with|do for you))?(?: today)?(?=\?)|if you (?:want|need) us (?:to (?:come|get)(?: out)?(?: there)? )?(?:today|out today|there today)|in (?:about |around )?(?:an|one|two|\d) hours?|in (?:about |around )?(?:\d\d|ten|fifteen|twenty|thirty|forty|sixty) minutes)\b/gi;

const HOUSE_75_RE = /(?<!\$)\b75(?=(?: [A-Z][a-z]+){1,3} (?:Street|St|Lane|Ln|Drive|Dr|Road|Rd|Court|Ct|Avenue|Ave|Way|Circle|Cir|Place|Pl|Boulevard|Blvd|Terrace|Trail)\b)/g;

// Every sentence of the call in order, with who said it.
function sentencesOf(transcript) {
  return speakerTurns(String(transcript || '').replace(/[\u2018\u2019]/g, "'")).flatMap(({ label, text }) => text
    .replace(/^\s*[A-Za-z][A-Za-z0-9 ]{0,20}?\s*:/, '').replace(/\bseventy[- ]?five\b/gi, '75').replace(HOUSE_75_RE, '#').replace(COURTESY_RE, '').split(/(?<=[.?!])\s+|\n+/)
    .map((said) => ({ text: said.trim(), staff: /^agent$/i.test(label) })))
    .map((one, i, all) => ({ ...one, text: withoutTimes(one.text, all[i - 1]?.text).trim() }));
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

const madeOf = (words, text, amounts) => (text.toLowerCase().match(/[a-z][a-z'-]*/g) || []).every((word) => words.has(word))
  && amountsIn(text).every((amount) => amounts.includes(amount));

// One to three staff sentences in a row that say the total holds the fee: "$594 plus $75 for same day, so $669", "$669
// including the same-day fee", or "the same-day fee is $75, bringing that to $669". "$669 plus $75" says no such thing.
const saysIncluded = (text) => INCLUDES_FEE_RE.test(text) && !ADDS_RE.test(text);
function saysTotalHoldsFee(run, [list, fee, price]) {
  const said = run.map((one) => one.text).join(' ');
  const amounts = amountsIn(said).join();
  const [between, tail] = said.split(/\d[\d,]*(?:\.\d+)?/).slice(-2);
  const sum = amounts === [list, fee, price].join() || (amounts === [fee, price].join() && ADDS_UP_TO_RE.test(said));
  const ledIn = said.split(/\d[\d,]*(?:\.\d+)?/)[amounts.split(',').indexOf(String(fee))] || '';
  if (sum && madeOf(LEAD_WORDS, ledIn.split(/[.?!;]\s|\band\b|\bplus\b/i).pop().replace(SAME_DAY_FEE_IS_RE, ''), []) && FEE_75_RE.test(said) && !INCLUDES_FEE_RE.test(said) && LINKS_TOTAL_RE.test(between) && madeOf(SUM_WORDS, between, []) && !ADDS_RE.test(tail)) return true;
  // Included in the price of its own sentence, or "that includes" the one right before it, with no other price in either.
  const pricedAt = (one) => Boolean(one) && amountsIn(one.text).includes(price);
  return run.some((one, i) => INCLUDES_FEE_RE.test(one.text) && (pricedAt(one) || (pricedAt(run[i - 1]) && /^(?:(?:and|so) )?(?:that|this|it)\b/i.test(one.text))))
    && !ADDS_RE.test(said) && amountsIn(said.replace(INCLUDES_FEE_RE, '')).join() === String(price);
}

// "Sam Example." after staff ask for a name: nothing but two or three words written as names.
const isName = (text, asked) => /\bname\b/i.test(asked) && /^[A-Z][a-z'-]+(?: [A-Z][a-z'-]+){1,2}\.?$/.test(text);
const isVisitQuestion = (text) => asks(text) && !mayMeanPrice(text) && VISIT_QUESTION_RE.test(text) && inSmallWords(QUESTION_WORDS, text);

const NO_WORDS = new Set(['no', 'nope', ...AGREED_WORDS]);
// The customer answering what staff just asked: an address, name or number, or "no" to "any questions?" ("anything else?" is taken out above).
const answers = (text, asked) => (isVisitQuestion(asked) ? inSmallWords(ANSWER_WORDS, text) || isName(text, asked)
  : /^(?:any questions)?\?$/i.test(asked) && madeOf(NO_WORDS, text, []));

// Waived, or a price that would have been charged: no mark, whoever said it and whenever.
const NOT_CHARGED_RE = /\bwaiv|\bwould(?:'ve| (?:[a-z]+ ){0,3}have)\b|\bwould\b.*\bif\b|\bif\b.*\bwould\b/i;
const NORMALLY_RE = /\b(?:normal(?:ly)?|usual(?:ly)?|original(?:ly)?|otherwise|regular(?:ly)?)\b/i;
const notCharged = (text) => NOT_CHARGED_RE.test(text) || (NORMALLY_RE.test(text) && (asks(text) || talksPrice(text)));
// Bringing the fee up, by name or not, and a customer only asking whether there is one or what it is.
const ASKS_PRICE_RE = /^(?:[a-z]+,? ){0,2}(?:how much|what) (?:do|would|will) you (?:guys )?charge(?: for (?!.*\b(?:same|today|tonight|emergency|rush|extra|fee|coming)\b)[^?]*)?\?$/i;
// Staff offering same-day service, in words that say nothing about what it costs ("on us today" does not pass).
const OFFER_WORDS = new Set([...AGREED_WORDS, ...'same same-day day service emergency offer available able could come out have today tonight for'.split(' ')]);
const raisesFee = ({ text, staff }) => namesFee(text) || (staff && /\b(?:same[- ]day|emergency)\b/i.test(text) && !madeOf(OFFER_WORDS, text, [])) || (/\b\w*charg/i.test(text) && !ASKS_PRICE_RE.test(text)) || (/\b(?:same[- ]day|emergency)\b/i.test(text) && /\$|\b(?:cost|pay|price|free)/i.test(text)) || amountsIn(text).includes(cents(SAME_DAY_FEE)) || /\b(?:rush|surcharge|upcharge|extra|additional)\b/i.test(text);
const FEE_QUESTION_RE = /^(?:(?:and|so|okay|ok),? )?(?:is there|do you (?:have|charge)|what is|what's|how much is) (?:an?|the|any|your) (?:(?:extra|additional|rush|same[- ]day|emergency|service) )*(?:fee|charge)(?: for (?:the )?same[- ]day(?: service)?)?(?: today)?\?$/i;

// Staff saying again that the total holds the fee.
const saysItAgain = (text, amounts) => !asks(text) && madeOf(PLAIN_WORDS, text, amounts)
  && (saysTotalHoldsFee([{ text }], amounts) || (saysIncluded(text) && !amountsIn(text.replace(INCLUDES_FEE_RE, '')).length));

// Does this sentence, said after the total was given, leave the fee in it? Everything said from there on is on a closed list, by
// staff and customer alike: agreeing, the arrival time and goodbyes in everyday words, staff saying again that the total holds the
// fee, staff asking for an address, name or number or whether there are questions and the customer's answer, and the customer asking what time. Anything more
// may be about not paying the fee, however it is put.
function leavesItIn({ text, staff }, before, amounts) {
  const agrees = !namesFee(text) && !ADDS_RE.test(text) && madeOf(AGREED_WORDS, text, [amounts[2]]);
  if (staff) return agrees || saysItAgain(text, amounts) || isVisitQuestion(text);
  if (asks(text)) return !talksPrice(text) && TIME_QUESTION_RE.test(text) && inSmallWords(QUESTION_WORDS, text);
  const last = before[before.length - 1];
  return agrees || (!talksPrice(text) && last?.staff && answers(text, last.text));
}

// Staff said the agreed total holds the fee, in plain words, and nothing said about the price since is in any doubt.
function feeInPrice(price, serviceKey, sentences) {
  const list = listPriceUnderFee(price, serviceKey);
  const staff = sentences.filter((one) => one.staff);
  if (list === null || sentences.some((one) => notCharged(one.text))) return false;
  const amounts = [list, cents(SAME_DAY_FEE), price];
  const plain = (one) => madeOf(PLAIN_WORDS, one.text, amounts);
  const states = (one) => plain(one) && !asks(one.text);
  if (!staff.filter((one) => namesFee(one.text)).every(plain)) return false;
  // The shortest one that ends first, so what was said before the quote is not taken for an answer to it.
  const run = staff.flatMap((_, end) => [0, 1, 2].map((more) => staff.slice(Math.max(0, end - more), end + 1)))
    .find((some) => some.every(states) && saysTotalHoldsFee(some, amounts));
  if (!run) return false;
  // From the first time anyone brought up the fee, by name or as the $75: what staff gave up before the quote, they may still have given up.
  const quoted = sentences.indexOf(run[0]);
  const named = sentences.findIndex(raisesFee);
  // Said in halves ("plus $75" / "for same day"), no one sentence names it.
  const from = named < 0 ? quoted : Math.min(quoted, named);
  return sentences.slice(from).every((one, i, rest) => run.includes(one) || (from + i < quoted && (one.staff ? states(one) : FEE_QUESTION_RE.test(one.text))) || leavesItIn(one, rest.slice(0, i), amounts));
}

const savedAt = (price) => (price == null ? 'This visit has no price yet' : `This visit is saved at ${dollars(price)}`);
const CHECK_THE_CALL = 'Check the call. Add the fee only if the customer agreed to it before booking and the price does not already include it, and never on a free recheck.';

/** The price a phone booking is saved with, unchanged, plus `visitFields` for the visit row or `officeNote` for its internal note. */
function phoneSameDayPrice(priceInfo, { serviceType, scheduledDate, callAt, transcript, outbound = false }) {
  const serviceKey = deadRodentKeyForText(serviceType || '');
  if (!serviceKey || !callAt || dateOnlyString(scheduledDate) !== etDateString(new Date(callAt))) return priceInfo;
  const sentences = sentencesOf(transcript);
  // Which words are staff's matters, so the speaker labels must be ones the other call booking rules would trust.
  const known = speakersKnown({ transcriptLabelsTrusted: isEnabled('callAgentCommitTrustedLabels'), callDirection: outbound ? 'outbound' : 'inbound', transcript });
  if (known && priceInfo.source === 'transcript' && feeInPrice(cents(priceInfo.price), serviceKey, sentences)) {
    return { ...priceInfo, visitFields: { same_day_fee: SAME_DAY_FEE } };
  }
  return {
    ...priceInfo,
    officeNote: `Same-day dead rodent job: the $${SAME_DAY_FEE} same-day fee was not confirmed from the call. ${savedAt(priceInfo.price)}, and nothing was added. ${CHECK_THE_CALL}`,
  };
}

const ALREADY_BOOKED_LEAD = `This same-day dead rodent job was already on the schedule when its call was read: the $${SAME_DAY_FEE} same-day fee may be missing.`;

/**
 * The call belongs to a visit it did not book, one staff typed in themselves: the office gets a note, once, and the visit keeps
 * its price. One statement, so what it checks and the price it quotes are the visit's as saved, whoever edited it meanwhile. A
 * visit typed in before the day of the call is not a same-day job.
 */
async function noteFeeOnStaffVisit(trx, row, { call, startedAt }) {
  const callAt = startedAt || call.created_at;
  // Lazy: that module loads the database, which the price rules above do without.
  const { TERMINAL_BOOKING_STATUSES } = require('./call-realtor-buyer');
  const ours = row?.booking_source !== 'phone_call' && (!row?.source_call_log_id || String(row.source_call_log_id) === String(call.id));
  if (!ours || !callAt || dateOnlyString(row.scheduled_date) !== etDateString(new Date(callAt))) return row;
  // By its catalog key too: the office can rename a service, and a new caller's visit carries only the catalog id.
  const key = row.service_key_snapshot || (row.service_id && (await trx('services').where({ id: row.service_id }).first('service_key'))?.service_key);
  if (!deadRodentKeyForText([key, row.service_type].join(' '))) return row;
  const callDay = etDateString(new Date(callAt));
  const [updated] = await trx('scheduled_services').where({ id: row.id, scheduled_date: callDay, service_type: row.service_type })
    .whereNull('same_day_fee').whereNotIn('status', [...TERMINAL_BOOKING_STATUSES])
    .whereRaw("(created_at AT TIME ZONE 'America/New_York')::date = ?::date", [callDay])
    .whereRaw("position(? in COALESCE(internal_notes, '')) = 0", [ALREADY_BOOKED_LEAD])
    .update({
      internal_notes: trx.raw(`CONCAT_WS(' ', NULLIF(BTRIM(internal_notes), ''), ?::text,
        COALESCE('This visit is saved at $' || to_char(estimated_price, 'FM999999990.00'), 'This visit has no price yet') || ', and the app added nothing.', ?::text)`, [ALREADY_BOOKED_LEAD, CHECK_THE_CALL]),
      updated_at: new Date(),
    })
    .returning('*');
  return updated || row;
}

module.exports = { phoneSameDayPrice, noteFeeOnStaffVisit };
