'use strict';

// The sentences Waves says in the glasses (services/spoken-alerts.js), from its items. Pure: nothing is read, stored or
// logged here. An item is { id, code, customer, who, body?, say? }; `who` is the name to say.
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

function clip(value, max) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  const cut = text.slice(0, max + 1);
  return cut.slice(0, cut.lastIndexOf(' ') > 0 ? cut.lastIndexOf(' ') : max);
}

const aboutOf = (item) => (item.code === 'way_in' && /\bgates?\b/i.test(item.body || '') ? 'about the gate' : ABOUT[item.code]);

function textSentence(texts) {
  const last = texts[texts.length - 1];
  const about = aboutOf(last);
  const bodies = texts.map((text) => text.body).filter(Boolean);
  const more = bodies.length ? { more: `${last.who} wrote: ${bodies.join(' Next text: ')}` } : {};
  if (texts.length === 1) {
    if (last.code === 'photo') return { say: `${last.who} sent a photo.`, ...more };
    return { say: about ? `${last.who} texted ${about}.` : `${last.who} texted. Press twice to hear it.`, ...more };
  }
  const start = `${last.who} sent ${texts.length} texts.`;
  if (last.code === 'photo') return { say: `${start} The last is a photo.`, ...more };
  return { say: about ? `${start} The last is ${about}.` : `${start} Press twice to hear them.`, ...more };
}

const SENTENCE = {
  text: textSentence,
  call: ([call, ...others]) => ({ say: others.length ? `You missed ${others.length + 1} calls from ${call.who}.` : `You missed a call from ${call.who}.` }),
  report: ([report]) => ({ say: `The report for ${report.who} is not sent yet.` }),
  house: ([fact]) => ({ say: `${fact.say.replace(/[.\s]+$/, '')}.` }),
};

// In the order given; the texts of one person, and their calls, share the first one's place.
function groupItems(items) {
  const groups = new Map();
  for (const item of items) {
    const kind = kindOf(item);
    let key = kind === 'text' || kind === 'call' ? `${kind}:${item.customer}:${item.who}` : item.id;
    while (groups.get(key)?.length === GROUP_MAX_ITEMS) key += '+';
    groups.set(key, [...(groups.get(key) || []), item]);
  }
  return [...groups.values()];
}

// { sentences, items, dropped }: what fits in one message. The first sentence always does.
function composeMessage(items) {
  const sentences = [];
  const kept = [];
  let words = 0;
  let bytes = 2;
  for (const group of groupItems(items)) {
    const { say, more } = SENTENCE[kindOf(group[0])](group);
    const spoken = clip(say, SAY_MAX_CHARS);
    const ids = group.map((item) => item.id);
    words += spoken.split(' ').length;
    bytes += Buffer.byteLength(JSON.stringify({ ids, say: spoken })) + 1;
    if (sentences.length && (words > MESSAGE_MAX_WORDS || bytes > SENTENCES_MAX_BYTES)) break;
    kept.push(...group);
    sentences.push({ ids, say: spoken, ...(more ? { more: clip(more, MORE_MAX_CHARS) } : {}) });
  }
  return { sentences, items: kept, dropped: items.length - kept.length };
}

// Long texts give way first, so the push always fits.
function fitPush(sentences) {
  const fitted = sentences.map((sentence) => ({ ...sentence }));
  while (Buffer.byteLength(JSON.stringify(fitted)) > SENTENCES_MAX_BYTES) {
    const [longest] = fitted.filter((sentence) => sentence.more).sort((a, b) => b.more.length - a.more.length);
    if (!longest) break;
    if (longest.more.length < 40) delete longest.more;
    else longest.more = clip(longest.more, Math.floor(longest.more.length * 0.8));
  }
  return fitted;
}

// The quiet line on the phone's screen: how many of each, and never a name or a word of them.
function countLine(items) {
  const counts = new Map();
  for (const item of items) counts.set(kindOf(item), (counts.get(kindOf(item)) || 0) + 1);
  return [...counts].map(([kind, n]) => `${n} ${COUNTED[kind][n === 1 ? 0 : 1]}`).join(', ');
}

module.exports = { composeMessage, fitPush, countLine };
