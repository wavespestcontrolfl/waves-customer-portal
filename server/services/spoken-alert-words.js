'use strict';

// The sentences Waves says in the glasses (services/spoken-alerts.js), from its items. Pure: nothing is read, stored or
// logged here. An item is { id, code, customer, who, body?, private?, say? }; `who` is the name to say. A private text has no
// `body`: its words are only on the phone.
//
// Two texts from one person are one sentence, and so are two missed calls. `say` is what is spoken, `more` is what
// pressing twice reads out: the texts themselves.
const SAY_MAX_CHARS = 120;
const MORE_MAX_CHARS = 600;
// One message is at most 20 seconds. The end is dropped, and what was dropped stays unheard.
const MESSAGE_MAX_WORDS = 50;
// Apple takes 4 KB for a whole push. The rest of it needs well under 1 KB.
const SENTENCES_MAX_BYTES = 3000;
// More from one person than this is a sentence of its own.
const GROUP_MAX_ITEMS = 10;

const ABOUT = {
  way_in: 'about getting in', bill: 'about a bill or a price', pet: 'about a pet', work: 'about the work', time: 'about the time',
  about_photo: 'about a photo',
};
const COUNTED = {
  text: ['text', 'texts'], call: ['missed call', 'missed calls'], house: ['house note', 'house notes'], report: ['open report', 'open reports'],
};

const kindOf = (item) => item.id.slice(0, item.id.indexOf(':'));

const oneLine = (value) => String(value || '').replace(/[\s\p{Cc}]+/gu, ' ').trim();

function clip(value, max) {
  const text = oneLine(value);
  if (text.length <= max) return text;
  const cut = text.slice(0, max + 1);
  return cut.slice(0, cut.lastIndexOf(' ') > 0 ? cut.lastIndexOf(' ') : max);
}

const aboutOf = (item) => (item.code === 'way_in' && /\bgates?\b/i.test(item.body || '') ? 'about the gate' : ABOUT[item.code]);

const REST = ' The rest is on your phone.';

// The texts of one group in full, as pressing twice reads them.
function wholeOf(texts) {
  const bodies = texts.map((text) => oneLine(text.body)).filter(Boolean);
  return bodies.length ? `${texts[0].who} wrote: ${bodies.join(' Next text: ')}` : '';
}

function textSentence(texts) {
  const last = texts[texts.length - 1];
  const about = aboutOf(last);
  const whole = wholeOf(texts);
  const more = whole ? { more: whole.length <= MORE_MAX_CHARS ? whole : `${clip(whole, MORE_MAX_CHARS - REST.length)}${REST}` } : {};
  const hear = last.private ? 'Read it on your phone.' : 'Press twice to hear it.';
  if (texts.length === 1) {
    if (last.code === 'photo') return { say: `${last.who} sent a photo.`, ...more };
    return { say: about ? `${last.who} texted ${about}.` : `${last.who} texted. ${hear}`, ...more };
  }
  const start = `${last.who} sent ${texts.length} texts.`;
  if (last.code === 'photo') return { say: `${start} The last is a photo.`, ...more };
  return { say: about ? `${start} The last is ${about}.` : `${start} ${last.private ? 'Read them on your phone.' : 'Press twice to hear them.'}`, ...more };
}

const SENTENCE = {
  text: textSentence,
  call: ([call, ...others]) => ({ say: others.length ? `You missed ${others.length + 1} calls from ${call.who}.` : `You missed a call from ${call.who}.` }),
  report: ([report]) => ({ say: `The report for ${report.who} is not sent yet.` }),
  house: ([fact]) => ({ say: `${fact.say.replace(/[.\s]+$/, '')}.` }),
};

// In the order given; the texts of one person, and their calls, share the first one's place. A group holds only what
// pressing twice can read out in full, so no text counts as heard with its words left out. A new text only joins that
// person's latest group: a correction is never read before what it corrects. Nor one that was sent before (`sentIn`): the
// phone knows whether it said that one, and skips it whole.
function groupItems(items) {
  const groups = [];
  const latest = new Map();
  const hasRoom = (group, item) => group.length < GROUP_MAX_ITEMS && group[0].sentIn === item.sentIn && Boolean(group[0].private) === Boolean(item.private)
    && !(item.body && wholeOf([...group, item]).length > MORE_MAX_CHARS);
  for (const item of items) {
    const kind = kindOf(item);
    const sender = kind === 'text' || kind === 'call' ? `${kind}:${item.customer}:${item.who}` : item.id;
    if (latest.has(sender) && hasRoom(latest.get(sender), item)) {
      latest.get(sender).push(item);
    } else {
      latest.set(sender, [item]);
      groups.push(latest.get(sender));
    }
  }
  return groups;
}

// { sentences, items, dropped }: what fits in one message and in one push. The first sentence always does.
function composeMessage(items) {
  const sentences = [];
  const kept = [];
  let words = 0;
  let bytes = 2;
  for (const group of groupItems(items)) {
    const { say, more } = SENTENCE[kindOf(group[0])](group);
    const sentence = { ids: group.map((item) => item.id), say: clip(say, SAY_MAX_CHARS), ...(more ? { more } : {}) };
    words += sentence.say.split(' ').length;
    bytes += Buffer.byteLength(JSON.stringify(sentence)) + 1;
    if (sentences.length && (words > MESSAGE_MAX_WORDS || bytes > SENTENCES_MAX_BYTES)) break;
    kept.push(...group);
    sentences.push(sentence);
  }
  return { sentences, items: kept, dropped: items.length - kept.length };
}

// The quiet line on the phone's screen: how many of each, and never a name or a word of them.
function countLine(items) {
  const counts = new Map();
  for (const item of items) counts.set(kindOf(item), (counts.get(kindOf(item)) || 0) + 1);
  return [...counts].map(([kind, n]) => `${n} ${COUNTED[kind][n === 1 ? 0 : 1]}`).join(', ');
}

module.exports = { composeMessage, countLine };
