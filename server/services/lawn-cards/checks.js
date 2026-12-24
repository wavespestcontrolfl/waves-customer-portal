'use strict';

/**
 * Lawn assessment cards, step 6: the fixed checks every customer-facing line
 * passes, whoever wrote it (a model or staff), when it is saved and again when
 * the page is built. The estimate walkthrough screen and the report scrubber
 * are reused; the rules here are the ones only this page needs.
 */

const { findDisallowedWalkthroughReason } = require('../estimate-walkthrough-sanitizer');
const { SUMMARY_CAUSE_RE, scrubCustomerText } = require('../lawn-diagnostic-report');
const { lawnResultTimingViolation } = require('../service-report/report-writer-rules');

const LIMITS = Object.freeze({ headline: 80, intro: 260, title: 70, see: 320, could_be: 320 });

const RULES = Object.freeze([
  ['measurement', /\d\s*(?:%|percent\b|sq\b|square\b|acres?\b|inch(?:es)?\b|feet\b|ft\b|oz\b|ounces?\b|lbs?\b|pounds?\b|gal(?:lons?)?\b)|\d+\s*\/\s*100\b/i],
  ['guarantee', /\b(?:warrant(?:y|ies|ed)|guarante\w*|eliminat\w*|eradicat\w*|cure[sd]?\b|free\s+(?:re|call|treat|serv|visit)\w*|promise\w*)\b/i],
  ['score_or_confidence', /\b(?:score[sd]?|certainty|confidence|rating|grade[sd]?)\b/i],
  // What we do comes from the action list, never from a sentence.
  ['service_promise', /\b(?:we|our (?:tech\w*|team|crew)|your technician|waves)\b[^.!?]{0,40}\b(?:will|can|['’]ll|treat|apply|spray|fertili[sz]e|feed|inspect|check|test|return|come back|visit|recommend|repair|replace|install)\w*\b|\bwe['’]ll\b/i],
  ['treatment', /\b(?:herbicide|fungicide|insecticide|pesticide|pre-?emergent|post-?emergent|fertili[sz]\w*|weed[- ]and[- ]feed|treatments?|re-?sod(?:ding)?|aerat\w+|nitrogen|dethatch\w*)\b/i],
  // Advice about watering can conflict with new sod or a county rule, so no line gives any.
  ['watering_advice', /\b(?:water|irrigate|soak|run)\s+(?:it|them|your|the|this|more|less|deeply|daily|twice|once|every|only|early|in the)\b|\b(?:more|less|extra|lighter|deeper|frequent|daily)\s+(?:water(?:ing)?|irrigation)\b|\b(?:over|under)-?water\w*|\b(?:increase|reduce|cut back|adjust|stop)\b[^.!?]{0,20}\b(?:water|irrigat|sprinkler)\w*/i],
  ['blame', /\b(?:your fault|neglect\w*|poorly|badly (?:installed|laid|mowed)|careless\w*|installer)\b/i],
]);

const CAUSES = /\b(?:chinch|sod webworms?|armyworms?|webworms?|caterpillars?|grubs?|mole crickets?|mealybugs?|nematodes?|insects?|pests?|fung(?:us|al|i)|disease[sd]?|large patch|brown patch|gr[ae]y leaf spot|take-?all|root rot|pythium|rhizoctonia|dollar spot|fairy ring|rust|virus|mosaic|chlorosis|deficien\w*|drought|dormant|dormancy)\b/i;
const namesCause = (line) => CAUSES.test(line) || SUMMARY_CAUSE_RE.test(line);
const NAMED_PLANTS = /\b(?:bermuda(?:grass)?|zoysia|bahia(?:grass)?|centipede(?:grass)?|torpedo ?grass|crab ?grass|goose ?grass|nut ?sedge|sedges?|kyllinga|dollarweed|pennywort|clover|spurge|doveweed|chamberbitter|oxalis)\b/gi;
const HEDGE = /\b(?:could|may|might|can|possibl\w*|perhaps|sometimes|often|not sure|hard to tell)\b/i;
const MENTIONS_SOD = /\b(?:re)?sod(?:ded)?\b(?!\s*webworm)/i;

const plantKey = (name) => String(name).toLowerCase().replace(/[^a-z]/g, '').replace(/grass$/, '');

/** Why a line may not go to a customer, as rule codes. `ctx`: { grass, hasSod }. */
function lineViolations(field, value, ctx = {}) {
  const line = String(value || '').trim();
  if (!line) return ['empty'];
  const found = [];
  if (line.length > LIMITS[field]) found.push('too_long');
  const screened = findDisallowedWalkthroughReason(line, { serviceKey: 'lawn_care', estimateScope: 'none' });
  if (!screened.ok) found.push(screened.code);
  // The scrubber rewrites product names, contact details, addresses and "confirmed" claims: a line it would change fails.
  if (scrubCustomerText(line) !== line.replace(/\s{2,}/g, ' ')) found.push('scrubbed');
  RULES.forEach(([code, rule]) => { if (rule.test(line)) found.push(code); });
  if (lawnResultTimingViolation(line, { carePlanExempt: false })) found.push('result_timing');
  if (!ctx.hasSod && MENTIONS_SOD.test(line)) found.push('sod_not_on_file');
  return [...found, ...causeViolations(field, line, ctx)];
}

// A cause, and a plant only a close look can name, belong in "What it could be", each in a sentence that hedges it.
// The lawn's own grass is a fact.
function causeViolations(field, line, { grass }) {
  const plants = (text) => (text.match(NAMED_PLANTS) || []).some((name) => plantKey(name) !== grass);
  if (field === 'could_be') {
    const flat = line.split(/(?<=[.!?;])\s+/).some((sentence) => !HEDGE.test(sentence) && (namesCause(sentence) || plants(sentence)));
    return HEDGE.test(line) && !flat ? [] : ['not_hedged'];
  }
  return [...(namesCause(line) ? ['named_cause'] : []), ...(plants(line) ? ['named_plant'] : [])];
}

/** { field: [codes] } for a finding's three lines; {} when it is clean. */
function findingViolations(finding, ctx) {
  return Object.fromEntries(['title', 'see', 'could_be']
    .map((field) => [field, lineViolations(field, finding[field], ctx)])
    .filter(([, codes]) => codes.length));
}

module.exports = { LIMITS, lineViolations, findingViolations };
