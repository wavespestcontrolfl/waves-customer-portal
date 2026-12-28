'use strict';

// The words of a cancellation (voice-fast.js). It removes something and may text the customer, so every word must be known: an
// unknown one ("without sending her a text", "in Sarasota") would be lost, and today's path takes the command.

const Words = require('./voice-words');

const set = (text) => new Set(text.split(/\s+/));
// How he says that one visit goes, and nothing else.
const TO_CANCEL = set(`a an the this that it its s i m we re us me my you ya your he she they them him her his their so for of on in at to from with up down is are be do will
  has have had got gotta get gets need needs want wants wanna gonna going go ahead can could would let lets just please thanks thank uh um hey oh okay ok alright yeah yes well man waves actually right now here d ll ve like id
  customer client one looking control care treatment visit visits appointment appt stop service job slot next upcoming coming booked scheduled calendar books board list lineup screen
  cancel canceled cancelled canceling cancelling called open come comes off out over take taken taking remove drop dropped scratch kill nix axe yank pull pulled cross knock wipe clear scrap ditch dump strike delete cut rid`);
// The same for the other commands about a visit. A new way to say it goes the slower way; it never makes a wrong card.
const ANY_COMMAND = `a an the this that it its s i m d ll re we us me my you ya your he she they him them her his their our and so for of on in at to by with up be is has have get gets got gotta
  need needs want wants wanna gonna going go goes ahead can could would should will let lets just please thanks thank uh um hey oh okay ok alright yeah yes well man actually right now here there
  customer client one visit visits appointment appointments appt stop stops service services job next upcoming coming scheduled make do are like id thing morning afternoon evening noon p o clock called mind favor`;
const TO_CHANGE = {
  move_visit: set(`${ANY_COMMAND} move moved moving push pushed pushing bump bumped slide shift shifted scoot switch change reschedule rescheduled rebook bring kick bounce roll flip drag put set stick pull knock take keep
    over back down out from until till instead same time slot day date rather works better another new later earlier onto forward was asking done come happen first sorry`),
  book_visit: set(`${ANY_COMMAND} book booked schedule add put set pencil throw stick down over new calendar books another give sorry`),
  assign_technician: set(`${ANY_COMMAND} assign assigned reassign give hand put stick send throw switch swap take taking handle run running doing off sure over out tech technician`),
  visit_price: set(`${ANY_COMMAND} price prices pricing rate charge billed cost set raise lower bump drop bring change update reprice take lock start starting forward future onward from only all each every per apiece flat even new down out too guy guys
    dollar dollars buck bucks cent cents zero two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty thirty forty fifty sixty seventy eighty ninety hundred thousand oh half`),
};
// "Cancel her visit and book her for March 22" is two things; "go ahead and cancel" is one.
const ONE_THING = /\b(?:go(?:ing)? (?:ahead|on)|call|please|okay|ok|hey|yeah) and\b|^and\b|\b(?:you|ya|y) know what\b|\b(?:see|check) if (?:you|we|i) (?:can|could)\b/gi;
const THE_CALENDAR = /\b(?:the|my|your|our|his|her|their|today|tomorrow)(?:[’']?s)? (?:schedule|book)\b/gi; // "schedule her", "book her" is a second request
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
function unknownWords(action, { words, fields, customer = {}, now, smallTalk = '' }) {
  const day = Words.daysIn(Words.fold(words.replace(TOLD_WHOLE, ' ')), now);
  const rest = Words.timesIn(day.rest).times.reduceRight((left, { index, end }) => `${left.slice(0, index)} ${left.slice(end)}`, day.rest);
  const his = new Set([fields.person, fields.service, fields.technician, customer.name].flatMap(plain));
  const known = TO_CHANGE[action] || TO_CANCEL;
  const said = plain(rest).join(' ').replace(ONE_THING, ' ').replace(THE_CALENDAR, ' ').replace(action === 'cancel_visit' ? '' : plain(smallTalk).join(' '), ' ');
  return plain(said).filter((word) => !known.has(word) && !saysWhere(word, customer) && !his.has(word) && !his.has(word.replace(/s$/, '')) && !(action === 'visit_price' ? /^\d+$/.test(word) : word === '1'));
}

module.exports = { TO_CHANGE, unknownWords, saysWhere, streetType };
