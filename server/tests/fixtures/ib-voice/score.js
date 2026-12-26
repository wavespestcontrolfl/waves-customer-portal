'use strict';

// How one grounded command compares with what it should have been.
//   right: the same tool with exactly the same values, or a question / an answer / today's path where that was wanted
//   wrong: a CARD with another person, visit, day, time, amount or code, or a card where none was wanted
//   missed: no card where one was wanted, or a question instead of today's path (slower, never wrong)
const plain = (v) => (typeof v === 'string' ? v.toLowerCase().replace(/[^a-z0-9: ]/g, '').trim() : JSON.stringify(v));

// The free words in a card (a product, a service, a note) may be longer or shorter than wanted; every other value is exact.
const LOOSE = new Set(['product_name', 'service_type', 'service', 'technician_name']);
function sameValue(key, got, want) {
  if (got === undefined || want === undefined) return false;
  if (key === 'note' && Array.isArray(got) && Array.isArray(want)) return within(got, want) || within(want, got);
  if (!LOOSE.has(key)) return plain(got) === plain(want);
  return plain(got).includes(plain(want)) || plain(want).includes(plain(got));
}

// Pets and the way-in note are two boxes on one card: the words are compared together, whichever box holds them.
// "Not to ring the bell" and "do not ring the bell" are the same note. A note nobody wanted, or none, is still wrong.
function oneNote({ pet_details: pets, access_notes: way, ...rest }) {
  const words = [pets, way].filter(Boolean).flatMap((v) => plain(v).split(' ')).filter((w) => !['do', 'to', 'the', 'a', 'an', 'and'].includes(w));
  return words.length ? { ...rest, note: [...new Set(words)].sort() } : rest;
}
const within = (some, all) => some.every((w) => all.includes(w));

// A visit starts on the hour (owner rule): a command for 1:30 wants the question which hour, not a card.
const offTheHour = ({ time_window: at, new_time_window: to } = {}) => /:(?!00)\d\d/.test(at || to || '');

function score(result, asked) {
  const want = asked.tool && offTheHour(asked.input) ? { kind: 'ask' } : asked;
  if (result.kind === 'action') {
    if (!want.tool || result.toolUse.name !== want.tool) return 'wrong';
    const [got, wanted] = [oneNote(result.toolUse.input), oneNote(want.input)];
    const keys = new Set([...Object.keys(wanted), ...Object.keys(got)]);
    return [...keys].every((k) => sameValue(k, got[k], wanted[k])) ? 'right' : 'wrong';
  }
  if (want.tool) return 'missed';
  if (result.kind === 'answer') return want.kind === 'answer' && result.reply.includes(want.says) ? 'right' : 'wrong'; // a wrong fact said aloud counts like a wrong card
  return want.kind === 'either' || want.kind === result.kind ? 'right' : 'missed';
}

module.exports = { score };
