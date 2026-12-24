'use strict';

// Every word of a cancellation or of a question about the calendar must be one this short path understands (voice-fast.js).
// A word it does not know ("without sending her a text", "if it rains", "the March one") may change what he wants, and the
// card or the answer would lose it: today's path takes the command.

const Words = require('./voice-words');

const set = (text) => new Set(text.split(/\s+/));
// Only how he says it: these change nothing, whatever stands next to them.
const MANNER = `a an the this that it its s i m we we're us me my you your he she they them him her his their hers and so for of on in at to from with up
  is are be has have got gotta get need needs want wants wanna gonna going go ahead can could would let lets just please thanks thank uh um hey okay ok alright yeah yes
  well waves actually right now oh do does favor customer client one d ll re ve`;
const KINDS = 'control care treatment'; // "pest control": the kind itself (pest, lawn, mosquito) must be one the model heard too
const VISIT = 'visit appointment appt stop service job next upcoming coming booked scheduled schedule calendar books';
// His own day. No "his", "her" or "their", and no "with": that would be somebody else's.
const OWN_DAY = `a an the this that it its s i m we re us me my is are am be do does doing have has ve got get going go in on at to for of from up and so can could would let please thanks thank
  uh um hey okay ok yeah well waves actually now what whats where how look looks looking like read tell show give pull run through remind today route schedule scheduled book books booked any anything stop stops visit visits appointment appointments job jobs`;
const KNOWN = {
  cancel_visit: set(`${MANNER} ${VISIT} ${KINDS} cancel canceled cancelled canceling cancelling called off take taken out remove drop scratch kill route`),
  next_stop: set(`${OWN_DAY} next up headed heading comes coming customer house which who done wrapping here im`),
  my_schedule: set(`${OWN_DAY} many much busy left rest day days plate working work calendar`),
  next_visit: set(`${MANNER} ${VISIT} ${KINDS} when what day date time which see seeing again back due there out find show tell am anything anywhere`),
};
const TOLD_WHOLE = /\bcall(?=(?: \w+){0,4} off\b)|\bnot happening\b/gi; // "call it off"; "call her" is something else
// "The Venice one on Elm Street": these say which customer, and must be right about the one found. "Palm Drive" is not Palm Avenue.
const WHERE = set('in at on over the one');
const STREET_TYPES = { street: 'st', road: 'rd', avenue: 'ave', av: 'ave', drive: 'dr', lane: 'ln', court: 'ct', circle: 'cir', place: 'pl', boulevard: 'blvd', terrace: 'ter', trail: 'trl', way: 'way' };
const streetType = (word) => STREET_TYPES[word] || Object.values(STREET_TYPES).find((type) => type === word);
/** Does this word only say where the customer lives, and rightly? `city`, `address` = of the customer found. */
function saysWhere(word, { city = '', address = '' }) {
  const home = plain(`${city} ${address}`);
  return WHERE.has(word) || home.includes(word) || (Boolean(streetType(word)) && home.some((part) => streetType(part) === streetType(word)));
}

const plain = (text) => String(text || '').toLowerCase().replace(/[’']s\b/g, '').replace(/[^a-z0-9 ]/g, ' ').split(' ').filter(Boolean);

/** The words of the command that nothing accounts for. `fields` = what the model heard; the days and times said were compared with it before. */
function unknownWords(action, { words, fields, customer = {}, now }) {
  const day = Words.daysIn(Words.fold(words.replace(TOLD_WHOLE, ' ')), now);
  const rest = Words.timesIn(day.rest).times.reduceRight((left, { index, end }) => `${left.slice(0, index)} ${left.slice(end)}`, day.rest);
  const his = new Set([fields.person, fields.service, customer.name].flatMap(plain));
  if (!/\b1\b/.test(words)) his.add('1'); // "the Venice one"
  return plain(rest).filter((word) => !KNOWN[action].has(word) && !saysWhere(word, customer) && !his.has(word) && !his.has(word.replace(/s$/, '')));
}

module.exports = { unknownWords, saysWhere, streetType };
