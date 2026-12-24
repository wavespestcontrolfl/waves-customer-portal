'use strict';

/**
 * Staff edits to a card report (assessment-staff-edits.js owns where they are kept
 * and when they reach the customer). Staff may reword the headline, the intro and
 * each card's three lines, and hide a card. Their words pass the same fixed checks
 * as the model's. What we do on the visit stays code's own list.
 *
 *   edits  { headline, intro, hidden_cards: [id], cards: { id: { title, see, could_be } } }
 */

const { LIMITS, lineViolations } = require('./checks');
const { visitLines } = require('./page');

const PAGE_LINES = ['headline', 'intro'];
const CARD_LINES = ['title', 'see', 'could_be'];
const LINE_NAMES = { headline: 'the headline', intro: 'the opening lines', title: 'the title', see: '“What we see”', could_be: '“What it could be”' };

// Why a line is refused, in the words staff read. A code not listed reads as the general one.
const REASONS = {
  too_long: 'it is too long',
  not_hedged: 'say it as a possibility, with “could be” or “may”',
  named_cause: 'move the cause to “What it could be”',
  named_plant: 'move the plant name to “What it could be”',
  service_promise: 'leave out what we will do; “On your first visit” already says it',
  treatment: 'leave out treatments and products',
  watering_advice: 'leave out watering advice',
  promise: 'leave out what will happen or be treated; the visit line says it',
  advice: 'leave out advice; “What you can do now” gives it',
  treatment_words: 'leave out treatments and products',
  result_timing: 'leave out when it will get better',
  sod_not_on_file: 'it mentions sod, and this assessment has no sod date',
  dollar_amount: 'leave out prices',
  product_name: 'leave out product and company names',
  empty: 'it is blank',
};

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const trimmed = (value) => (typeof value === 'string' ? value.trim() : '');
const linesOf = (source, names) => Object.fromEntries(names.map((name) => [name, trimmed(source?.[name])]).filter(([, value]) => value));

// The stored cards that can be edited. One missing its id or any of its lines is left out here, as it is on the page.
const editable = (finding) => isObject(finding) && ['id', ...CARD_LINES].every((key) => trimmed(finding[key]));
const storedCards = (contract) => (Array.isArray(contract.cards.findings) ? contract.cards.findings : []).filter(editable);

/** Card edits in their stored form, or null when there is nothing to apply. */
function cardEdits(raw) {
  const source = isObject(raw) ? raw : {};
  const hidden = [...new Set((Array.isArray(source.hidden_cards) ? source.hidden_cards : []).filter((id) => id && typeof id === 'string'))].sort();
  const cards = Object.fromEntries(Object.entries(isObject(source.cards) ? source.cards : {})
    .map(([id, lines]) => [id, linesOf(lines, CARD_LINES)]).filter(([, lines]) => Object.keys(lines).length).sort());
  const edits = { ...linesOf(source, PAGE_LINES), ...(hidden.length ? { hidden_cards: hidden } : {}), ...(Object.keys(cards).length ? { cards } : {}) };
  return Object.keys(edits).length ? edits : null;
}

/** The contract with card edits applied. */
function contractWithCardEdits(contract, raw) {
  const edits = cardEdits(raw);
  if (!edits) return contract;
  const hidden = new Set(edits.hidden_cards);
  const { cards } = contract;
  return {
    ...contract,
    cards: {
      ...cards,
      ...linesOf(edits, PAGE_LINES),
      findings: storedCards(contract).filter((finding) => !hidden.has(finding.id)).map((finding) => ({ ...finding, ...edits.cards?.[finding.id] })),
    },
  };
}

function refusedLine(contract, edits) {
  const ctx = { grass: contract.cards.grass, hasSod: Boolean(contract.new_sod) };
  const lines = [
    ...PAGE_LINES.map((field) => [field, edits[field], '']),
    ...storedCards(contract).flatMap((finding, index) => CARD_LINES.map((field) => [field, edits.cards?.[finding.id]?.[field], ` on card ${index + 1}`])),
  ].filter(([, value]) => value);
  for (const [field, value, where] of lines) {
    const [code] = lineViolations(field, value, ctx);
    if (code) return `Reword ${LINE_NAMES[field]}${where}: ${REASONS[code] || 'that wording cannot go to a customer'}.`;
  }
  return null;
}

/** { draft } (null clears the edits) or { error }, for a posted card edit. */
function planCardDraft(contract, body) {
  const draft = cardEdits(body);
  if (!draft) return { draft: null };
  const findings = storedCards(contract);
  const known = new Set(findings.map((finding) => finding.id));
  if ([...(draft.hidden_cards || []), ...Object.keys(draft.cards || {})].some((id) => !known.has(id))) {
    return { error: 'That card is no longer on this assessment. Reload and try again.' };
  }
  const refused = refusedLine(contract, draft);
  return refused ? { error: refused } : { draft };
}

/** What the review screen needs to offer card edits: every card, hidden or not, as the draft words it. */
function describeCardEdits(contract, raw) {
  const edits = cardEdits(raw) || {};
  const hidden = new Set(edits.hidden_cards);
  const visitOf = visitLines(contract);
  return {
    kind: 'cards',
    limits: LIMITS,
    headline: edits.headline || contract.cards.headline || '',
    intro: edits.intro || contract.cards.intro || '',
    cards: storedCards(contract).map((finding) => ({
      id: finding.id,
      ...Object.fromEntries(CARD_LINES.map((field) => [field, edits.cards?.[finding.id]?.[field] || finding[field]])),
      visit: visitOf(finding),
      hidden: hidden.has(finding.id),
    })),
    // The report's own words, so the screen posts only what staff changed.
    original: {
      ...Object.fromEntries(PAGE_LINES.map((field) => [field, contract.cards[field] || ''])),
      cards: Object.fromEntries(storedCards(contract).map((finding) => [finding.id, linesOf(finding, CARD_LINES)])),
    },
  };
}

module.exports = { cardEdits, contractWithCardEdits, planCardDraft, describeCardEdits };
