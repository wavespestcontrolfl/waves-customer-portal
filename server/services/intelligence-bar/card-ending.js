/**
 * A confirm card that says it all ends the question, with no closing AI turn (owner 2026-12-24).
 * server/services/intelligence-bar/card-ending.js
 *
 * Only the model knows whether the cards finish what was asked, so it says so with MARK in the turn that prepares them.
 * The server then checks what really happened: every call of that turn became a card, and no preview carries a warning
 * the operator has to read. Anything else runs the closing turn as before. Every card still waits for its tap.
 */
const MARK = 'CARDS_FINISH_THIS';

const PROMPT = `

WHEN THE CARDS ARE THE WHOLE ANSWER:
If the cards you prepare in this turn finish everything the operator asked, write ${MARK} as this turn's only text, before the calls. The operator then sees the cards at once and you get no closing turn. Prepare every card the message asks for in that same turn.
Leave it out when anything is left: a question to answer, another change, something to look up, a warning or a doubt to mention. Never write it in a turn that prepares no card.`;

// `choose`: a card that asks for a product first has no Confirm yet.
// What a card itself warns about (contract.plain.warnings) is on the card, above its Confirm; no closing turn repeats it.
const WARNS = /choose|warn|caution|conflict|duplicate|problem|missing|blocked|unresolved/i;
const carriesWarning = value => Boolean(value) && typeof value === 'object'
  && Object.entries(value).some(([key, inner]) => (WARNS.test(key) && ![null, false, 0, ''].includes(inner) && !(Array.isArray(inner) && !inner.length))
    || carriesWarning(inner));

/** Did this round's cards answer the whole question? `activity` = the request's activity lines, `results` = the round's tool results. */
function saysItAll({ text, round, activity, results, readBack }) {
  const calls = activity.filter(call => call.round === round);
  return !readBack && text.map(block => block.text).join('').trim() === MARK && calls.length > 0 && calls.every(call => call.status === 'proposed')
    && !results.some(result => carriesWarning(JSON.parse(result.content)));
}

const words = cards => (cards === 1 ? 'Check the card, then tap Confirm.' : `Check the ${cards} cards, then tap Confirm on each one.`);

/** The mark is for the server only; it never reaches the operator. */
const withoutMark = text => (text.includes(MARK) ? text.replaceAll(MARK, '').trim() : text);

/** After a round of tools: the fixed closing words when its cards say it all (the question ends), or null to go on. */
function closingWords(limits, cards, round) {
  if (!saysItAll(round)) return null;
  limits.noteReply(words(cards));
  return words(cards);
}

module.exports = { MARK, PROMPT, saysItAll, closingWords, withoutMark };
