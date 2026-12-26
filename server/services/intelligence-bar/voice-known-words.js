'use strict';

// Which words send a command to today's path (voice-fast.js).
// A question: there are endless ways to ask when somebody is next, so only words that ask for something else stop it: another
// person, the past, a condition, a second request, money. The answer says whose stop and which day it is.
// A cancellation removes something and may text the customer: there every word must be known, or it is lost without a word.

const Words = require('./voice-words');

const set = (text) => new Set(text.split(/\s+/));
// Words that make a question about the calendar another one. The past, a count over more than a day, a fact the answer does not give,
// something to do, a condition.
const ASKS_MORE = `yesterday last previous earlier did was were ago already ever before after except without until till since between
  week weeks weekend month months year all every each both everyone everybody anyone anybody whole average usually
  if unless whether or but instead not never cancel move reschedule push change swap switch skip add book put text texts tell call email send remind order assign make
  long far drive miles minutes hours traffic weather rain late early finish finished
  price cost pay paid owe owes bill invoice balance code gate garage lockbox pet pets dog dogs cat notes note phone number product products gallons ounces spray mix
  why should supposed january february march april may june july august september october november december history happened complain complained callback callbacks
  clear money making make new confirmed unconfirmed confirm confirms expire expires renew renews refill payment inspection warranty contract plan`;
const OF_HIS_DAY = 'his her their he she they him them with second third fourth final first';
// "Tell me", "all right", "at all": how he asks, nothing to do.
const ONLY_ASKING = /\b(?:(?:tell|remind|give|show) me|let me know|go (?:ahead|on) and|all right|at all)\b/gi;
// How he says that one visit goes, and nothing else.
const TO_CANCEL = set(`a an the this that it its s i m we re us me my you ya your he she they them him her his their and so for of on in at to from with up down is are be do will
  has have had got gotta get gets need needs want wants wanna gonna going go ahead can could would let lets just please thanks thank uh um hey oh okay ok alright yeah yes well man waves actually right now here d ll ve
  customer client one looking know what control care treatment visit visits appointment appt stop service job slot next upcoming coming booked scheduled schedule calendar book books board list lineup screen
  cancel canceled cancelled canceling cancelling called open come comes off out over take taken taking remove drop dropped scratch kill nix axe yank pull pulled cross knock wipe clear scrap ditch dump strike delete cut rid not happening`);
const STOPS = {
  next_stop: set(`${ASKS_MORE} ${OF_HIS_DAY} pest lawn mosquito termite rodent`),
  my_schedule: set(`${ASKS_MORE} ${OF_HIS_DAY} next once pest lawn lawns mosquito termite rodent`),
  next_visit: set(`${ASKS_MORE} second third fourth final much who whose home done turf pest bug bugs lawn grass yard mosquito mosquitoes termite termites rodent rodents tree shrub palm flea roach`),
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

// A name in the middle of a sentence is written with a capital: "is Miguel on the books tomorrow" is not about his own day.
const NAMES = /(?<=[a-z,;0-9] )(?!I\b|I(?:ve|m|ll|d)\b|OK\b|Waves\b)[A-Z][a-z]+/g;
const CALENDAR_NAME = /^(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day|january|february|march|april|may|june|july|august|september|october|november|december|christmas|new|years?|eve|day)$/;

// "What does miguel have tomorrow", "where is miguel headed": somebody else's day, also when his name has no capital.
const SOMEBODY = /\b(?:does|is|has) (?!(?:my|the|there|it|this|that|today|tomorrow|next|on|up|left|in|a|after|coming)\b)([a-z]+) (?:have|has|got|headed|heading|going|working|booked|scheduled|on|do|doing|go|up)\b/;

// The same without a capital: "miguel's schedule", "my schedule in venice", "her next visit with miguel".
const NOT_A_NAME = set(`a an the this that these my me mine our us i myself you his her him he she they them their today todays tomorrow tomorrows tonight day days now all any total order line front store
  work whole full entire own real quick coming upcoming next first open actual current daily rest anything something service services treatment christmas new years eve for on in at up of and is s it here there one
  where what when who so has comes come due booked scheduled the morning afternoon evening noon`);
const WHOSE_DAY = /\b([a-z]+)(?:(?:['’]?s)? (?:schedule|calendar|route|day|sheet)|['’]s (?:stops?|run|list|board|next|first|last))\b/gi;
const NEXT_WHAT = /\bnext ([a-z]+) (?:stop|house|job|place|yard)\b/gi; // "my next venice stop"
const WHERE_OR_WITH = /\b(?:in|near|around|by|with|for) (?:the )?([a-z]+)/gi;
const wordsAfter = (pattern, text) => [...text.matchAll(pattern)].flatMap(([, word]) => plain(word)).filter((word) => !NOT_A_NAME.has(word) && !CALENDAR_NAME.test(word));

/** The words of a question that make it another one than the three that code answers. */
function stopWords(action, { rest, words, fields, customer }) {
  const his = new Set([fields.person, fields.service, fields.street, customer.name].flatMap(plain));
  const other = customer.name ? null : SOMEBODY.exec(rest);
  const named = (words.match(NAMES) || []).flatMap(plain).filter((word) => !CALENDAR_NAME.test(word));
  if (other) return [other[1]];
  if (action === 'next_stop' && /\bhow many\b/.test(rest)) return ['many'];
  const unnamed = [...wordsAfter(WHERE_OR_WITH, rest), ...(customer.name ? [] : [WHOSE_DAY, NEXT_WHAT].flatMap((pattern) => wordsAfter(pattern, rest)))];
  if (customer.name) unnamed.push(...plain(rest).filter((word) => /^\d{2,}$/.test(word))); // "at 123 Oak": a house number that is not hers
  return [...plain(rest).filter((word) => STOPS[action].has(word)), ...[...named, ...unnamed].filter((word) => !saysWhere(word, customer))]
    .filter((word) => !his.has(word) && !his.has(word.replace(/s$/, '')));
}

/** The words of the command that nothing accounts for. `fields` = what the model heard; the days and times said were compared with it before. */
function unknownWords(action, { words, fields, customer = {}, now }) {
  const day = Words.daysIn(Words.fold(words.replace(TOLD_WHOLE, ' ')), now);
  const rest = Words.timesIn(day.rest).times.reduceRight((left, { index, end }) => `${left.slice(0, index)} ${left.slice(end)}`, day.rest);
  if (action === 'cancel_visit') {
    const his = new Set([fields.person, fields.service, customer.name].flatMap(plain));
    return plain(rest).filter((word) => !TO_CANCEL.has(word) && !saysWhere(word, customer) && !his.has(word) && !his.has(word.replace(/s$/, '')) && word !== '1');
  }
  return stopWords(action, { rest: rest.replace(ONLY_ASKING, ' '), words, fields, customer });
}

module.exports = { unknownWords, saysWhere, streetType };
