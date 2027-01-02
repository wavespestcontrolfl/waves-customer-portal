#!/usr/bin/env node
/**
 * Tells a chat once, when a turn ends, that it is about 80% full and should move its work to one fresh chat (docs/chats-move-in-time.md).
 * `.claude/settings.json` runs it. Chats are condensed near 92%, and a good handover has to be written before that.
 *
 * How full: the last answer's tokens in the transcript, against the size at which this chat is condensed. The hook's own
 * `context_window_size` says 1,000,000 for a chat that is condensed at 400,000, so 400,000 counts until a chat has grown past it.
 * The chat checks the size itself before it moves. It is not told while helper agents run: they would be lost.
 * Told once, and again only when it filled up after it was condensed, or proved larger than it seemed. On any error it lets the turn end.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const MOVE_AT = 80;
const USUAL_ROOM = 400000;
const LARGEST_ROOM = 1000000;
const HELPER = /agent|workflow|teammate/i;
const SPENT = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens'];

/** Tokens in the chat now: the last answer of the chat itself, not of a helper. Nothing is known right after it was condensed. */
function usedIn(transcript) {
  const lines = transcript.split('\n').filter((line) => /"usage"|"isCompactSummary"/.test(line));
  for (const line of lines.reverse()) {
    const { isSidechain, isCompactSummary, message } = JSON.parse(line);
    if (isCompactSummary) return 0;
    const used = isSidechain ? 0 : SPENT.reduce((sum, key) => sum + (message?.usage?.[key] || 0), 0);
    if (used) return used;
  }
  return 0;
}

function roomFor(used, { context_window: reported } = {}) {
  const largest = reported?.context_window_size || LARGEST_ROOM;
  const set = Number(process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
  if (set > 0) return Math.min(set, largest);
  return used > USUAL_ROOM ? largest : Math.min(USUAL_ROOM, largest);
}

/** How full the chat is, as a whole percentage. 0 when it is not known. */
function percentFull(input) {
  const used = usedIn(fs.readFileSync(input.transcript_path, 'utf8'));
  return Math.round((100 * used) / roomFor(used, input));
}

const moveText = (percent) => [
  `This chat is about ${percent}% full. Read docs/chats-move-in-time.md now, then decide:`,
  `- First check the size: \`get_session\` with no id shows \`autocompact_state.threshold\`, where the chat is condensed. Only if that is over 400,000 and the chat is under ${MOVE_AT}% of \`context_usage.max_tokens\`, go on as before.`,
  '- Only tests, a review or a release left to wait for: stay, and finish here.',
  '- In the middle of a fix, or helper agents are running: finish that step first, start nothing new, then move.',
  '- Otherwise move now: push, save the note, open ONE fresh chat, and stop when it confirms.',
  'You are told this once. If your last message asked Adam something, ask it again in full at the end of your reply. Do not mention this check.',
].join('\n');

/** The round this chat is in: how often it was condensed, and the size it counts against. Being told counts for one round only. */
function roundOf(input) {
  const transcript = fs.readFileSync(input.transcript_path, 'utf8');
  const condensed = transcript.split('\n').filter((line) => /"isCompactSummary":\s*true/.test(line)).length;
  return `${condensed} of ${roomFor(usedIn(transcript), input)}`;
}

function decision(input, toldFile) {
  const percent = percentFull(input);
  if (percent < MOVE_AT) {
    fs.rmSync(toldFile, { force: true });
    return '';
  }
  const helpers = (input.background_tasks || []).some(({ type }) => HELPER.test(type));
  const round = roundOf(input);
  const told = fs.existsSync(toldFile) && fs.readFileSync(toldFile, 'utf8') === round;
  if (input.stop_hook_active || helpers || told) return '';
  fs.writeFileSync(toldFile, round);
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'Stop', additionalContext: moveText(percent) } });
}

if (require.main === module) {
  try {
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    const told = path.join(os.tmpdir(), `agent-room-${String(input.session_id).replace(/[^\w-]/g, '')}`);
    process.stdout.write(decision(input, told));
  } catch {
    // Not knowing how full a chat is is never a reason to keep it from ending its turn.
  }
}

module.exports = { percentFull };
