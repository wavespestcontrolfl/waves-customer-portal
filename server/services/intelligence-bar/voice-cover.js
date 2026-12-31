'use strict';

// The second look at a spoken Intelligence Bar command (voice-fast.js, owner "Yes." 2026-12-28 to the paid check). A card about a
// visit or a price that code held back only because it does not know every word is shown, beside the words, to the same small
// model: does the card do all he asked? Only a plain yes makes the card. A no, an error or the monthly limit is today's path.
// It gets his own words and the visit's service, day and time: no name or address from a customer record.

const { etDateString } = require('../../utils/datetime-et');
const { longDay } = require('./voice-fields');

const SCHEMA = { type: 'object', additionalProperties: false, required: ['missing', 'covers'], properties: {
  missing: { type: 'string', description: 'The words of a request the card does not carry out, or empty.' },
  covers: { type: 'boolean', description: 'True only when the card is everything he asked.' },
} };

const SYSTEM = `The owner of a pest control company spoke one command. A program made one card from it, and he will confirm the card. Say whether the card does everything he asked and nothing else.
The program already made sure that the customer is the one he named or the one on his screen, so never object to that. A visit whose new time is not on the card keeps its time. "Reprice future visits" changes the price of every coming visit of that service.
covers is false when the words also hold a second request, a condition, a limit, or a wish the card does not show (who comes, when it suits, how long, whom to tell or not to tell, a fee, a price, a refund, a note about the house or a pet); when they end a plan or a service, or everything the customer has; when they ask a question, or tell what already happened or may happen; when he says not to do it; when another visit, day or home may be meant; and when you are not sure.
A reason ("she's sick", "nobody will be home", "I'm busy that day"), small talk, a false start he corrected himself, another person he only mentions and an old value are no second request: with only those, covers is true.`;

// Never left to a model: words that end a plan, bring in a new home, say when it suits or how long it takes, tell what is done already, limit the card, or are about money or a message.
const NEVER = /\b(?:switch(?:ed|ing)? (?:to|companies)|quit\w*|leav(?:e|es|ing)|for good|permanently|new (?:house|home|place|address|owners?)|mov(?:ed|ing) (?:in|into|out|away)|(?:morning|afternoon|evening|weekend|(?:mon|tues|wednes|thurs|fri|satur|sun)day)s|only|already|ask(?:ed|ing) about|sold|(?:other|another) (?:address|house|home|place|property)|hours? (?:job|visit|long|stop)|without|if|unless|except|don t|dont|no charge|free|half (?:off|price)|discount|waive|fees?|refund|invoice|text|email|remind|and (?:then|also))\b/;

const plain = (text) => String(text || '').toLowerCase().replace(/[’']s\b/g, '').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
const mayAsk = (words) => !NEVER.test(plain(words));

/** What the model reads: his words, and the card in plain lines. `person` = the name as he said it. */
function input(words, { toolUse, visit, person }, now) {
  const lines = Object.entries(toolUse.input).filter(([key]) => !/_ids?$/.test(key)).map(([key, value]) => `${key.replace(/_/g, ' ')}: ${value}`);
  const today = etDateString(now);
  return [`Today: ${longDay(today)}, ${today}`, `Words: ${words}`, '', `Card: ${toolUse.name.replace(/_/g, ' ')}`, `customer: ${person || 'the one on his screen'}`,
    ...(visit ? [`visit now: ${visit.service_type}, ${longDay(visit.date)}, ${visit.date}${visit.time ? ` at ${visit.time}` : ''}`] : []), ...lines].join('\n');
}

module.exports = { SCHEMA, SYSTEM, mayAsk, input };
