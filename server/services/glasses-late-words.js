'use strict';

/**
 * A command that had no signal and came later (GATE_GLASSES_LATE_COMMANDS, off). The iPhone keeps the words with the time
 * and the visit of the moment he said them, and sends them once there is signal.
 *
 * Only three things may run late (owner "Yes." 2026-12-28): a house note, the finish of the visit he was at, and a look-up.
 * It is a list of what may, never of what may not, and it is checked twice: the words have to start like one of the three,
 * and the bar may propose no other change for them (`refusal`, in the bar's proposeForModel).
 * They also have to mean the same still: the same day in Florida, and no word that points at the moment he said it ("next",
 * "now", "20 minutes") or, when no visit was open, at the place. Else nothing runs and he hears his own words again.
 * What does run still makes a card that is read back and needs its own two presses.
 */
const { etDateString, formatETDay, formatETTime } = require('../utils/datetime-et');
const { readSos } = require('./glasses-sos');

const LONGEST_REPEATED = 200;

const MAY_RUN = [
  /^(?:(?:add|make|save|put|leave|write|take)(?: down)? )?(?:(?:a|an|another|this|the) )?(?:(?:house|home) )?notes?\b/i,
  /^(?:finish|complete|close out|wrap up)\b|^(?:i['’]?m|i am|we['’]?re|we are) (?:done|finished)\b|^mark .*\b(?:done|completed?|finished)\b/i,
  /^(?:what|which|who|whose|when|where|why|how|is|are|was|were|does|did|show|read|find|look up|check)\b/i,
];
const CALLED = /^(?:(?:hey |ok |okay )?waves[, ]+)?(?:please )?/i;
const NOT_LATER = [
  /\b(?:now|later|soon|ago|currently|current|immediately|right away|asap|yet|remaining|(?<!\bthe )left(?! (?:side|hand)\b))\b/i,
  // "next Tuesday" and "last month" mean the same all day; "next" and "last" alone move with the route.
  /\b(?:next|last|previous|following|upcoming)\b(?! (?:(?:mon|tues|wednes|thurs|fri|satur|sun)day|week|weekend|month|year)\b)/i,
  // Any length of time, whatever stands before it: "in 30 seconds", "ten minutes away", "in a bit".
  /\b(?:sec(?:ond)?s?|min(?:ute)?s?|h(?:ou)?rs?|moments?|momentarily|shortly|a (?:bit|while|sec)|eta)\b/i,
  /\b(?:on my way|on the way|heading|leaving|arriv(?:e|es|ing)|running (?:late|behind|early)|almost|about to)\b/i,
  // Two things in one breath, and the second one is for somebody: he says all of it again.
  /\b(?:text|tell|message|notify|inform|e-?mail|sms|call|send|let (?:[\w'-]+ ){1,4}know)\b/i,
];
const PLACE_WORDS = [
  /\b(?:here|there|he|she|him|her|hers|his|they|them|their|theirs)\b/i,
  /\b(?:this|that|the|my) (?:\w+ )?(?:visit|stop|job|service|appointment|customer|client|house|home|property|yard|lawn|place|address|one|photo|picture)\b/i,
];

/** True when these words may run now, said at `at`; or when they are from now (no `at`). */
function mayRun({ words, visitId, at }) {
  if (!at) return true;
  if (etDateString(new Date(at)) !== etDateString() || readSos(words)) return false;
  const said = words.trim().replace(CALLED, '');
  return MAY_RUN.some((pattern) => pattern.test(said)) && ![...NOT_LATER, ...(visitId ? [] : PLACE_WORDS)].some((pattern) => pattern.test(said));
}

/** The changes that may be proposed for late words. A finish: only a normal one, and only of the visit he was at. */
const CHANGES = {
  add_house_note: () => true,
  complete_visit: ({ appointment_id: id, outcome }, visitId) => Boolean(visitId) && String(id).toLowerCase() === visitId && !outcome,
};
const REFUSED = { code: 'said_earlier', error: 'The operator said this earlier, with no signal. Only a house note, a normal finish of the visit they were at and look-ups may run late. Prepare nothing else.' };

/** Why this change may not be proposed, or null. `earlier` = { at, visitId } of the words, with no `at` when they are from now. It
 * remembers that something was refused: then nothing of the command is kept (glasses-commands.js). */
function refusal(earlier, { name, input }) {
  if (!earlier?.at || (Object.hasOwn(CHANGES, name) && CHANGES[name](input || {}, earlier.visitId))) return null;
  earlier.refused = true;
  return REFUSED;
}

/** Every tool the model asks for, before the bar's other checks: one that they stop first was asked for all the same. */
function noted(earlier, toolUses) {
  if (earlier?.at) toolUses.filter(({ name }) => require('./intelligence-bar/action-registry').actions.get(name)?.approval).forEach((toolUse) => refusal(earlier, toolUse));
  return toolUses;
}

const since = (at) => `${etDateString(new Date(at)) === etDateString() ? '' : `${formatETDay(new Date(at))}, `}${formatETTime(new Date(at))}`;

/** Said before the answer of a late command, so he knows which one it is. */
const fromEarlier = (at, say) => (at ? `From ${since(at)}, with no signal. ${say}` : say);

/** Said when it did not run. Long words are not read back, and never cut. */
function sayAgain({ words, at }) {
  const what = words.length > LONGEST_REPEATED ? `From ${since(at)}, with no signal. Nothing was done with that command.`
    : `From ${since(at)}, with no signal. You said: ${words.replace(/[.!?\s]*$/, '.')} Nothing was done.`;
  return `${what} Say it again if you still want it.`;
}

module.exports = { mayRun, refusal, noted, fromEarlier, sayAgain };
