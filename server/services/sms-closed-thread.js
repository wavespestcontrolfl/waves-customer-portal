'use strict';

/**
 * Texts that leave the OFFICE nothing to answer (owner 2026-12-27, "close finished ones"). Read by the alert closer and
 * the text-request checks only. sms-intent.js isCourtesyOnly and outboundAsksForReply also decide which customers get the
 * automatic "Our pleasure!" text, so they stay as they are: a wider reading here never sends or holds back a text.
 */

const {
  isCourtesyOnly, outboundAsksForReply, hasSchedulingIntent, hasRescheduleOrAwayIntent,
  KNOWN_ADDRESSEES, COURTESY_TAIL_MAX_CHARS, COURTESY_TAIL_REJECT_CHARS_RE, COURTESY_TAIL_BLOCK_RE,
} = require('./sms-intent');

const MAX_CHARS = 60;
// "Thank you Adam sooo much": the name inside the thanks, a known addressee only.
const THANKED_BY_NAME_RE = /\b(thanks|thank\s+you)\s+([a-z]+)(?=\s+(?:so+|very)\s+much\b)/gi;
const SEE_YOU_RE = /\b(?:(?:i|we)(?:'ll|\s+will)\s+)?see\s+(?:you|ya)\s+(?:then|soon|there)\b/gi;
// An offer, not a question: "Let us know if you want to reschedule" needs no answer from a customer who does not.
const OPTIONAL_OFFER_RE = /\blet (?:us|me) know if you (?:want|need|would like|'d like) (?:to reschedule|another (?:day|time)|anything(?: else)?)\b(?![^.!?\n]*\b(?:works?|confirm)\b)(?:(?!\b(?:and|reply|respond|text)\b)[^.!?\n,;])*/gi;

// "Let us know if any more show up", "... if you see any more ants": a report we would want, not an answer we wait for. The
// whole clause must be one of these; any other ending ("if any of the proposed times suit you") is still a question.
const PEST_WORDS = '(?:bugs?|insects?|pests?|ants?|(?:cock)?roach(?:es)?|spiders?|mosquito(?:e?s)?|rodents?|mice|rats?|wasps?|bees?|fleas?|ticks?|termites?|critters?|guests?|weeds?|activity)';
const SIGHTING = `(?:any|more|another|some)(?: (?:more|new|live|other|uninvited|unwanted))*(?: ${PEST_WORDS})?`;
const IF_IT_HAPPENS_RE = new RegExp(`\\b(?:please )?let (?:us|me) know if (?:${SIGHTING} (?:shows? up|pops? up|comes? back|returns?)|you (?:see|notice|spot) ${SIGHTING})(?: again)?(?=\\s*(?:[.!\\n]|$))`, 'gi');
// "Have a merry Christmas as well": a holiday wish and nothing else.
const FESTIVE_WISH_RE = /\b(?:(?:have|and) an? |wishing you an? )?(?:very )?(?:merry (?:christmas|xmas)|happy (?:holidays|new year|thanksgiving|easter|hanukkah))(?: to you(?: and your family)?| and your family)?(?: (?:as well|too|also))?/gi;

// "Talk to you next year", "we hope you have a fantastic 2027!": a goodbye and nothing else (owner 2026-12-30).
const TALK_LATER_RE = /\b(?:(?:i|we)(?:'ll|\s+will)\s+)?(?:talk|speak)\s+to\s+you\s+(?:soon|then|later|next\s+year)\b/gi;
const GOOD_YEAR_RE = /(?:^|[,.!\s]+)(?:and\s+)?(?:(?:i|we)\s+)?hope\s+you\s+(?:all\s+)?have\s+an?\s+(?:great|good|wonderful|fantastic|happy|healthy|blessed)\s+(?:new\s+year|20\d\d)(?=\s*(?:[,.!]|$))/gi;

// "Thank you for stopping by": thanks for a visit that is over. "Any sign of a bug we will call you": they will write if it
// comes back (owner 2027-01-01). The whole clause must be one of these.
const THANKS_FOR_COMING_RE = /\b(thanks|thank\s+you)(?:\s+(?:so|very)\s+much)?\s+for\s+(?:stopping|coming|dropping)\s+(?:by|out|over)(?:\s+(?:today|again))?(?=\s*(?:[,.!]|$))/gi;
const GREETED_THANKS_RE = /^(?:hey|hi|hello|(?:good\s+)?(?:morning|afternoon|evening))[,.!\s]+(?=(?:thanks|thank\s+you)\b)/i;
const WILL_WRITE_RE = new RegExp(`(?:^|(?<=[.!,])\\s*)(?:and\\s+)?(?:(?:if|when)\\s+(?:i|we)\\s+(?:see|notice|spot)\\s+${SIGHTING}|(?:at\\s+)?any\\s+signs?\\s+of\\s+(?:an?\\s+)?${PEST_WORDS})\\s*,?\\s+(?:i|we)(?:'ll|\\s+will)\\s+(?:call|text|contact)\\s+you(?:\\s+(?:right\\s+away|again|expeditiously|immediately))?(?=\\s*(?:[,.!]|$))`, 'gi');
// "No, it's all good" to an apology that asks nothing else. After any other text a "no" may turn a visit down.
const APOLOGY_RE = /\b(?:sorry|apolog(?:y|ies|i[sz]e))\b/i;
const HOW_CAN_I_HELP_RE = /\b(?:please\s+)?let (?:us|me) know how (?:i|we) can (?:help|accommodate|make (?:it|this) right)(?: you)?(?: in the future| next time| going forward)?(?=\s*(?:[.!\n]|$))/gi;
const NO_HARM_RE = /^(?:no|nah|oh no)?[,.!\s]*(?:it'?s|that'?s|we'?re|i'?m)?\s*(?:all\s+good|no\s+(?:problem|worries))[.!\s]*$/i;

// "Interesting, ok thanks!", "Thank you! Happy Sunday": a pleasantry beside the thanks (owner 2027-01-02).
const INTERESTING_RE = /^(?:very\s+)?interesting[,.!\s]+(?=(?:ok(?:ay)?[,.!\s]+)?(?:thanks|thank\s+you)\b)/i;
const HAPPY_DAY_RE = /\bhappy\s+(?:mon|tues|wednes|thurs|fri|satur|sun)day\b(?=\s*(?:[,.!]|$))/gi;

const straight = (body) => String(body ?? '').replace(/[\u2018\u2019]/g, "'").trim();

// The same words as the courtesy grammar knows them; anything else in the text still has to pass it.
const plainer = (body) => straight(body).replace(/[\u2600\u{1F31E}\u{1F388}]\ufe0f?/gu, ' ').replace(GREETED_THANKS_RE, '').replace(INTERESTING_RE, '').replace(HAPPY_DAY_RE, 'thanks').replace(/\s+and\s+(?=(?:a\s+)?(?:happy|merry)\b)/gi, ', ')
  .replace(THANKED_BY_NAME_RE, (all, thanks, name) => (KNOWN_ADDRESSEES.has(name.toLowerCase()) ? thanks : all))
  
  .replace(THANKS_FOR_COMING_RE, 'thanks').replace(WILL_WRITE_RE, 'thanks')
  .replace(SEE_YOU_RE, 'thanks').replace(TALK_LATER_RE, 'thanks').replace(GOOD_YEAR_RE, (wish, at) => (at ? '' : 'thanks')).replace(FESTIVE_WISH_RE, 'thanks').replace(/\bso+\s+much\b/gi, 'so much').replace(/\b(i|we)\s+really\s+appreciate\b/gi, '$1 appreciate')
  .replace(/\s+/g, ' ').trim();

function closesThread(body, { awaitingAnswer = true } = {}) {
  if (isCourtesyOnly(body, { awaitingAnswer })) return true;
  // "See you then" may be the yes to a time we asked about.
  const plain = plainer(body);
  if (awaitingAnswer || plain.length > MAX_CHARS) return false;
  return isCourtesyOnly(plain, { awaitingAnswer });
}

const acceptsApology = (body, prior) => NO_HARM_RE.test(straight(body)) && APOLOGY_RE.test(prior) && !asksForAnswer(String(prior).replace(HOW_CAN_I_HELP_RE, ' '));

const asksForAnswer = (body) => outboundAsksForReply(String(body || '').replace(OPTIONAL_OFFER_RE, ' ').replace(IF_IT_HAPPENS_RE, ' '));

// A customer's text that says they did the thing themselves ("I was able to copy and paste. DONE!"). It must end on its own
// "done" or "all set", or take the ask back; a question, a digit, a link, or any request, contrast or problem word leaves it
// with a person.
const SELF_DONE_RE = /^(?:i\s+(?:was\s+able\s+to|managed\s+to|figured\s+(?:it|that)\s+out|got\s+it\s+to\s+work)\b[^.!?]{0,40}[.!]\s*(?:it'?s\s+|i'?m\s+)?(?:all\s+)?(?:done|set)|never\s?mind[,.!\s]+i\s+(?:found|got|figured)\s+(?:it|that)(?:\s+out)?)[.!\s]*$/i;
const SELF_DONE_TROUBLE_RE = /\b(?:and|now|then|error|fail\w*|wrong|problem|issue|broken|only|part\w*|half|not|never(?!\s?mind)|n't)\b/i;
function isSelfDone(body) {
  const raw = straight(body);
  return raw.length <= COURTESY_TAIL_MAX_CHARS && SELF_DONE_RE.test(raw) && !SELF_DONE_TROUBLE_RE.test(raw.replace(/\bcopy and paste\b/i, ''))
    && !COURTESY_TAIL_REJECT_CHARS_RE.test(raw) && !COURTESY_TAIL_BLOCK_RE.test(raw) && !hasSchedulingIntent(raw) && !hasRescheduleOrAwayIntent(raw);
}

// What a customer can do without us: open a link, log in. Never a refund, a cancellation, a change we make for them, work
// at the home, or a link meant for someone else ("send it to my tenant").
const SELF_SERVICE_RE = /\b(?:link|log ?in|sign ?in|password)\b/i;
const NOT_SELF_SERVICE_RE = /\b(?:refund|cancel|charge|chang|updat|remov|delet|add|bill|credit|correct|fix|wrong)|\bto (?:(?:my|our) (?!e-?mail|phone|cell|number|account|portal)|(?:his|her|their|him|them)\b|the (?:tenant|renter|owner|buyer|realtor))/i;
const SELF_DONE_WINDOW_MS = 2 * 3600000;
const isSelfService = (words) => SELF_SERVICE_RE.test(words) && !NOT_SELF_SERVICE_RE.test(words) && !hasSchedulingIntent(words);

// The ask that their next text says they did themselves ("Can you resend the link?", then "... DONE!").
// One ask only: "resend the link and call me" still wants a call.
const ONE_ASK_RE = /^(?!.*\b(?:and|also|plus|call)\b)[^.!?\n]*[.!?]*$/i;
const hasPicture = (row) => (Array.isArray(row.media) && row.media.length > 0) || (row.metadata?.media || []).length > 0;
const doneByThem = (row, next) => Boolean(next) && isSelfDone(next.message_body) && isSelfService(row.message_body)
  && ONE_ASK_RE.test(straight(row.message_body)) && !hasPicture(row) && new Date(next.created_at) - new Date(row.created_at) <= SELF_DONE_WINDOW_MS;

// A row of loadPendingSmsConversations: does its newest text still want a person? A picture always does.
function leavesNothingToAnswer(row) {
  if (hasPicture(row)) return false;
  if (isSelfDone(row.message_body)) return true;
  if (row.prior_outbound_body == null) return false;
  return closesThread(row.message_body, { awaitingAnswer: asksForAnswer(row.prior_outbound_body) }) || acceptsApology(row.message_body, row.prior_outbound_body);
}

// Whose conversations still wait, for the alert closer. `pending` holds each line's newest text; when that one closes the
// thread, `loadEvery(peers)` reads the older unanswered ones too: "see you then" never hides a question before it.
async function peersStillWaiting(pending, loadEvery) {
  const waiting = new Set(pending.filter((row) => !leavesNothingToAnswer(row)).map((row) => row.peer));
  const closed = [...new Set(pending.map((row) => row.peer))].filter((peer) => !waiting.has(peer));
  const every = (closed.length ? await loadEvery(closed) : []).sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
  for (const [i, row] of every.entries()) {
    const next = every.slice(i + 1).find((later) => later.peer === row.peer && later.endpoint === row.endpoint);
    if (!leavesNothingToAnswer(row) && !doneByThem(row, next)) waiting.add(row.peer);
  }
  return waiting;
}

module.exports = { peersStillWaiting, closesThread, asksForAnswer, isSelfDone, isSelfService, SELF_DONE_WINDOW_MS, leavesNothingToAnswer };
