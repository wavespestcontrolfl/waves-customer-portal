'use strict';

/**
 * Intelligence Bar: add words to "About this home" (owner 2026-12-21, commands from the glasses, part C). The words go
 * under the home's note on their own line, where "Speak note" on a visit saves them.
 *
 * The stored note is staff-only and never reaches a model (home-note.js): neither the preview nor the result shows it,
 * only whether these words fit. Always a card. Nothing goes to the customer. The words are added to whatever the note
 * says at that moment, so a note somebody changed meanwhile is never written over.
 */
const db = require('../../models/db');
const HomeNote = require('../home-note');
const { fold, digitRuns } = require('./voice-words');

const HOUSE_NOTE_TOOLS = [{
  name: 'add_house_note',
  description: `Put words in the house note ("About this home"), which every technician reads at the top of each visit. It is one note for each person, shared by all their homes. They go under the note that is there; nothing is replaced. Pass them exactly as the operator said them. It returns a PREVIEW first and saves nothing. The stored note cannot be read here.
Only when the operator calls it a house note or home note, whatever it is about, pets included. Without that word, pets, parking and the way in have their own fields. Never for codes, and not for a note on one visit only.
Use for: "house note for Jane Doe: the dog is friendly", "note about her home: the pump is on the left side".`,
  input_schema: {
    type: 'object',
    properties: {
      customer_id: { type: 'string', format: 'uuid' },
      note: { type: 'string', minLength: 1, maxLength: HomeNote.MAX_LENGTH, description: "The operator's own words" },
    },
    required: ['customer_id', 'note'],
  },
}];

// A code or a password has its own fields, which are kept from screens and models. The note has no such lock. So three digits
// in a row, said or typed, are a code wherever they stand, unless they plainly measure something ("1200 square feet").
const MEASURES = new RegExp([
  "\\b(?:\\d{1,2}\\s*(?:-|to|or|and)\\s*)?\\d{1,2}(?:[.:]\\d{1,2})?\\s*(?:am|pm|o'?clock|minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?|degrees?|percent)\\b",
  '\\b(?:\\d{1,2}\\s*(?:-|to|or|and)\\s*)?(?:\\d{1,3}(?:,\\d{3})+|\\d+(?:\\.\\d{1,2})?)\\s*(?:feet|foot|ft|inch(?:es)?|yards?|miles?|gallons?|gal|ounces?|oz|pounds|lbs?|pound (?=dog|bag|weight|limit)|sq(?:uare)?|acres?|dollars?)\\b',
  '\\b\\d{1,3}(?:st|nd|rd|th)\\b', '\\b(?:since|built(?: in)?) (?:19|20)\\d\\d\\b'].join('|'), 'gi');
const NO_CODE = /\b(?:no|without(?: a| the)?) (?:[a-z]+ )?(?:codes?|pin|password)\b(?: (?:is |are )?(?:needed|required|necessary))?|\b(?:codes?|pin|password)(?: is| are)?(?: not|n[’']?t) (?:needed|required|necessary)\b/gi;
const KEY_SAID = /(?<=\d)\s*\b(?:pound|star|hash|asterisk)\b|\b(?:pound|star|hash|asterisk)\s*(?=\d)/gi;
const BETWEEN_DIGITS = /(?<=\d)[\s,.#*/-]*(?:(?:and )?then|followed by|dash)?[\s,.#*/-]*(?=\d)/gi;
const SECRET_SAID = /\b(?:codes?|pin|passwords?|passcode|combo|combination)(?: is\b|:)/i;
const SAID_TWICE = /\b(?:double|triple|treble|quadruple)[\s-]+(?:\d|o\b|oh\b|zero\b)|\d\s*(?:twice|(?:two|three|four|2|3|4) times)\b/i;
// With a word for the way in, a key ("12#") or letters and digits in one ("A1234") are enough.
const WAY_IN = /\b(?:codes?|pin|passwords?|passcode|combo|combination|keypad|\w*lock(?: ?box)?|gate|garage|alarm|door|entry|entrance|enter|access|get in|getting in|let yourself in|punch|key in|type in|press|dial)\b/i;
const KEY_OR_MIXED = /\d\s?[#*]|[#*]\s?\d{2}|\b(?=[a-z]*\d)(?=\d*[a-z])[a-z\d]{3,}\b/i;
function holdsCode(words) {
  const said = fold(words).replace(NO_CODE, ' ').replace(MEASURES, ' ').replace(KEY_SAID, '#');
  if (SECRET_SAID.test(said) || SAID_TWICE.test(said) || (WAY_IN.test(said) && KEY_OR_MIXED.test(said))) return true;
  if (digitRuns(said.replace(BETWEEN_DIGITS, ' ')).some((run) => run.length >= 3)) return true;
  const { redactFreeTextAccessCodes } = require('../technician-visit-scope'); // what a visit screen masks is a code here too
  const shown = words.replace(NO_CODE, ' ').replace(MEASURES, ' ');
  return redactFreeTextAccessCodes(shown) !== shown;
}

const refusal = (error, code, extra = {}) => ({ error, code, ...extra });
const REFUSED = {
  too_long: `That home's note is full (${HomeNote.MAX_LENGTH} characters). Shorten it on a visit, then add these words.`,
  note_changed: 'Somebody was changing this note at the same moment. Nothing was saved. Try again.',
};

async function plan(input) {
  const customer = await db('customers').where({ id: input.customer_id }).whereNull('deleted_at').first('id', 'first_name', 'last_name');
  if (!customer) return refusal('That customer was not found.', 'not_found');
  const words = String(input.note || '').replace(/\s+/g, ' ').trim();
  if (!words) return refusal('There are no words to add.', 'no_words');
  if (holdsCode(words)) return refusal('That sounds like a code. Codes have their own fields on the customer (gate, garage, lockbox), not the house note.', 'a_code');
  const { note } = await HomeNote.readHomeNote({ customer_id: customer.id });
  const body = HomeNote.underNote(note?.body, words);
  if (body.length > HomeNote.MAX_LENGTH) return refusal(REFUSED.too_long, 'too_long');
  return { customer, words, note, body };
}

async function save({ customer, words, note, body }, { technicianId }) {
  const done = { success: true, customer_id: customer.id, customer_name: nameOf(customer), added: words };
  // The note ends with these words already: not a second time. An older line is said again ("use the side door" after "use the
  // front door"). Only here, after his tap, and it is not said: the preview goes to a model, and would tell it what the note holds.
  if (note?.body.split('\n').pop() === words) return done;
  const saved = await HomeNote.saveHomeNote({ customer_id: customer.id }, { body, expectedNoteId: note?.id || null, expectedRevision: note?.revision || null,
    expectedCustomerId: customer.id, actor: { type: 'admin', id: technicianId || null } });
  if (saved.status !== 200) return refusal(REFUSED[saved.code] || 'The note was not saved.', saved.code || 'not_saved', { failed: true });
  return done;
}

const nameOf = (customer) => [customer.first_name, customer.last_name].filter(Boolean).join(' ');

async function executeHouseNoteTool(toolName, input = {}, actionContext = {}) {
  if (toolName !== 'add_house_note') return { error: `Unknown tool: ${toolName}` };
  const planned = await plan(input);
  if (planned.error) return planned;
  if (input.confirmed === true) return save(planned, actionContext);
  return { preview: true, tool: 'add_house_note', customer_id: planned.customer.id, customer_name: nameOf(planned.customer), adds: planned.words, note: 'PREVIEW ONLY: nothing was saved.' };
}

/** What the card says will happen (authorization-contract.js OWN_CARD_LINES). */
const cardLines = (preview) => (preview?.tool === 'add_house_note' ? [
  { kind: 'customer', text: `Adds to the house note of ${preview.customer_name}: "${preview.adds}"` },
  { kind: 'operational', text: 'Technicians read it at the top of every visit to this customer, at every address. Nothing that is in the note is replaced' },
] : []);

module.exports = { holdsCode, HOUSE_NOTE_TOOLS, executeHouseNoteTool, cardLines };
