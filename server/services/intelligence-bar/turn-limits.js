/**
 * When one Intelligence Bar question must end, and what it says when the model gave no answer (owner 2026-12-24).
 * server/services/intelligence-bar/turn-limits.js
 *
 * A question ends on: every step used, 60 seconds, the same call failing twice, or an empty reply. Each limit is
 * judged only BEFORE the next model turn, so a write that started always finishes and is recorded. From
 * WRAP_UP_AT_MS on, the next turn is the last one: tools are off and the model answers with what it has.
 *
 * An empty reply gets one more try. Once a tool has run, that try has tools off, so a card or a saved change can
 * never happen twice.
 *
 * Only a real limit may say that a limit was hit. "Too many steps" used to be printed for an empty reply too.
 */
const TIME_LIMIT_MS = 60 * 1000;
const WRAP_UP_AT_MS = 48 * 1000;
const SAME_FAILURE_LIMIT = 2;

const ANSWER_NOW = 'Do not call a tool. Answer now: say what you found, what you changed or proposed, and what is still left to do.';
const NOTES = {
  steps: `[Step limit reached. ${ANSWER_NOW}]`,
  time: `[Time limit reached. ${ANSWER_NOW}]`,
  repeated: `[The same call failed twice. ${ANSWER_NOW} Give the reason it failed.]`,
  empty: `[Your last reply was empty. ${ANSWER_NOW} If you offered choices, ask the question they answer.]`,
};
const TOOLS_OFF = { tool_choice: { type: 'none' } };

function withTurnEndingText(messages, text) {
  const last = messages[messages.length - 1];
  if (!last || last.role !== 'user' || !Array.isArray(last.content)) return messages;
  return [...messages.slice(0, -1), { ...last, content: [...last.content, { type: 'text', text }] }];
}

const count = (n, one, many) => (n === 1 ? `1 ${one}` : `${n} ${many}`);

// What the request left behind, from the server's own record of it.
function whatWasDone({ cards, saved, uncertain, partial }) {
  const done = [];
  if (saved) done.push(`${count(saved, 'change was', 'changes were')} saved.`);
  if (uncertain || partial) done.push('A change may be only partly saved. Check it before you ask again.');
  if (cards) done.push(`${count(cards, 'card waits', 'cards wait')} for your Confirm.`);
  return done.length ? done.join(' ') : 'Nothing was changed.';
}

function create({ maxRounds, startedAt, now = Date.now }) {
  const failures = new Map();
  let repeatedLabel = null; // the call that failed twice
  let ranTool = false;
  let emptyRetry = null; // null, 'due' (the next turn is the second try) or 'used'
  let reason = null; // why the turn about to run is the last: steps, time, repeated
  let ended = false;
  let answered = false;
  let stepLimitReached = false;

  const lastTurnReason = (round) => {
    if (round >= maxRounds - 1) return 'steps';
    if (repeatedLabel) return 'repeated';
    return now() - startedAt >= WRAP_UP_AT_MS ? 'time' : null;
  };

  function mayStart(round) {
    // A tools-off turn that still gave no answer is not followed by another, except the one retry of an empty reply.
    if (answered || (ended && emptyRetry !== 'due')) return false;
    if (round >= maxRounds) return false;
    if (round > 0 && now() - startedAt >= TIME_LIMIT_MS) { reason = 'time'; return false; }
    reason = lastTurnReason(round);
    stepLimitReached = reason === 'steps';
    ended = reason !== null;
    return true;
  }

  /** How the turn that is about to run is sent. */
  function turn() {
    const retrying = emptyRetry === 'due';
    if (retrying) emptyRetry = 'used';
    const toolsOff = reason !== null || (retrying && ranTool);
    const note = reason || (toolsOff ? 'empty' : null);
    return { toolsOff, toolChoice: toolsOff ? TOOLS_OFF : {},
      messages: history => (note ? withTurnEndingText(history, NOTES[note]) : history) };
  }

  /** A turn that called no tool: its text ends the question. An empty one is asked again once. */
  function noteReply(text) {
    answered = Boolean(text.trim());
    if (answered) return;
    if (emptyRetry) ended = true;
    emptyRetry = emptyRetry ? 'used' : 'due';
  }

  function noteCall(key, label, failed) {
    ranTool = true;
    if (!failed) return;
    const times = (failures.get(key) || 0) + 1;
    failures.set(key, times);
    if (times >= SAME_FAILURE_LIMIT) repeatedLabel = label;
  }

  const why = () => ({
    steps: `I used all ${maxRounds} steps and still had no answer. Try a smaller question.`,
    time: 'I stopped at the 60 second limit, before I had an answer.',
    repeated: `I stopped because the same step failed twice: ${repeatedLabel}.`,
  }[reason] || 'The AI sent back an empty reply twice. Ask again.');

  /** For the gap list (agent-gap-reports.js): what ended a question that got no answer, or null. Buttons on screen are one; `acted`: cards or saves hide them. */
  const ending = (choices, acted) => (answered || (choices?.length && !acted) ? null : ({ steps: 'tool_loop_exhausted', time: 'answer_time_limit', repeated: 'same_step_failed' }[reason] || 'empty_reply'));

  /** The text when the model gave none. Buttons it had offered stay, under a plain question (the route never shows
   *  buttons beside a card or a saved change). */
  const closing = ({ choices, ...left }) => (choices?.length && !left.cards && !left.saved ? 'Which one do you want?' : `${why()} ${whatWasDone(left)}`);

  return { mayStart, turn, noteReply, noteCall, closing, get stepLimitReached() { return stepLimitReached; }, get noReply() { return !answered; }, ending };
}

module.exports = { create, TIME_LIMIT_MS, WRAP_UP_AT_MS };
