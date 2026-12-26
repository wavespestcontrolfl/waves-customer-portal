'use strict';

// The words of a cancellation (voice-fast.js). It removes something and may text the customer, so every word must be known: an
// unknown one ("without sending her a text", "in Sarasota") would be lost, and today's path takes the command.

const Words = require('./voice-words');

const set = (text) => new Set(text.split(/\s+/));
// How he says that one visit goes, and nothing else.
const TO_CANCEL = set(`a an the this that it its s i m we re us me my you ya your he she they them him her his their and so for of on in at to from with up down is are be do will
  has have had got gotta get gets need needs want wants wanna gonna going go ahead can could would let lets just please thanks thank uh um hey oh okay ok alright yeah yes well man waves actually right now here d ll ve
  customer client one looking know what control care treatment visit visits appointment appt stop service job slot next upcoming coming booked scheduled schedule calendar book books board list lineup screen
  cancel canceled cancelled canceling cancelling called open come comes off out over take taken taking remove drop dropped scratch kill nix axe yank pull pulled cross knock wipe clear scrap ditch dump strike delete cut rid not happening`);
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
function unknownWords({ words, fields, customer = {}, now }) {
  const day = Words.daysIn(Words.fold(words.replace(TOLD_WHOLE, ' ')), now);
  const rest = Words.timesIn(day.rest).times.reduceRight((left, { index, end }) => `${left.slice(0, index)} ${left.slice(end)}`, day.rest);
  const his = new Set([fields.person, fields.service, customer.name].flatMap(plain));
  return plain(rest).filter((word) => !TO_CANCEL.has(word) && !saysWhere(word, customer) && !his.has(word) && !his.has(word.replace(/s$/, '')) && word !== '1');
}

module.exports = { unknownWords, saysWhere, streetType };
