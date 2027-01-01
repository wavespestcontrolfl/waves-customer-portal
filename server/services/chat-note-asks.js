'use strict';

/**
 * The lines of a note (chat-notes.js): each thing he asked for, open until it was checked live or he dropped it, and each question
 * put to him, open until he answered (owner "Yes." 2027-01-01, steps 5 and 6 of eight). Chats lost items of a long request, said
 * "done" early, and asked him in one chat what he had answered in another.
 *
 * A line stays once it is saved: a save changes it or adds one, and leaving it out keeps it as it was.
 */
const MAX_LINES = 40;
const MAX_WHAT = 300;
const MAX_SAID = 600;
const MAX_KEPT = 30000; // characters of one note's lines: find_notes shows five notes, and its answer may hold 220,000
const STATES = { asked_for: ['open', 'built', 'live', 'dropped'], question: ['open', 'answered', 'dropped'] };
const OVER = new Set(['live', 'answered', 'dropped']);
const MAX_BEFORE = 5;
const COMMON = new Set(['should', 'would', 'could', 'does', 'want', 'this', 'that', 'them', 'they', 'with', 'from', 'have', 'when', 'what', 'which', 'your', 'make', 'into', 'there', 'build', 'adam']);

const wordsOf = (text) => String(text || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
const keyOf = ({ kind, what }) => `${kind} ${wordsOf(what).join(' ')}`;
const isText = (value, max) => typeof value === 'string' && value.trim().length <= max;

function lineProblem({ kind, what, state, said = '' } = {}) {
  if (!STATES[kind]?.includes(state)) return 'Each line of "asks" has a kind and one of its states. asked_for: open, built, live, dropped. question: open, answered, dropped.';
  if (!isText(what, MAX_WHAT) || !wordsOf(what).length || !isText(said, MAX_SAID)) return `In "asks", what takes ${MAX_WHAT} characters and said ${MAX_SAID}.`;
  return OVER.has(state) && !said.trim() ? `"${what.trim().slice(0, 60)}" is ${state}: say in "said" how you checked it live, or his exact words.` : null;
}

/** What is wrong with the lines of one save, or null. */
function problemWith(asks) {
  return Array.isArray(asks) && asks.length <= MAX_LINES ? asks.map(lineProblem).find(Boolean) || null : `"asks" takes up to ${MAX_LINES} lines.`;
}

/** The lines kept before, with the given ones changed or added. */
function merge(before, given) {
  const lines = new Map(before.map((line) => [keyOf(line), line]));
  for (const { kind, what, state, said = '' } of given) lines.set(keyOf({ kind, what }), { kind, what: what.trim(), state, said: said.trim() });
  return [...lines.values()];
}

const tooLong = (asks) => JSON.stringify(asks).length > MAX_KEPT;
const stillOpen = (asks) => asks.filter(({ state }) => !OVER.has(state));

const tellingWords = (text) => new Set(wordsOf(text).filter((word) => word.length > 3 && !COMMON.has(word)).map((word) => word.replace(/(ies|ing|ed|es|s)$/, '')));

/** Two questions are likely one when most telling words of the shorter are in the other, and at least two are. */
function alike(one, other) {
  const [few, many] = [tellingWords(one), tellingWords(other)].sort((a, b) => a.size - b.size);
  const shared = [...few].filter((word) => many.has(word)).length;
  return shared >= 2 && shared / few.size >= 0.6;
}

/** Questions of other notes like the ones this save asks: answered ones first, each with the note it is in. */
function askedBefore(asking, others) {
  const found = others.flatMap(({ name, links, asks }) => asks.filter(({ kind, state, what }) => kind === 'question' && state !== 'dropped' && asking.some((mine) => alike(mine.what, what)))
    .map(({ what, state, said }) => ({ question: what, state, his_words: said, note: name, links })));
  return found.sort((a, b) => (a.state === 'open') - (b.state === 'open')).slice(0, MAX_BEFORE);
}

const SCHEMA = {
  type: 'array', maxItems: MAX_LINES,
  description: 'Every single thing he asked for in this work, and every question you put to him, one line each. Send only new or changed lines: the others stay. finished needs each one live, answered or dropped.',
  items: {
    type: 'object', required: ['kind', 'what', 'state'], additionalProperties: false,
    properties: {
      kind: { type: 'string', enum: Object.keys(STATES) },
      what: { type: 'string', maxLength: MAX_WHAT, description: 'The thing in his words, or the question as he reads it. The same words are the same line.' },
      state: { type: 'string', enum: [...new Set(Object.values(STATES).flat())], description: 'asked_for: open, built (not checked live yet), live, or dropped by him. question: open, answered, or dropped.' },
      said: { type: 'string', maxLength: MAX_SAID, description: 'live: how you checked it. answered or dropped: his exact words.' },
    },
  },
};

module.exports = { problemWith, merge, tooLong, stillOpen, askedBefore, SCHEMA };
