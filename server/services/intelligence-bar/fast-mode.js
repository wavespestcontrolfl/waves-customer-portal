/**
 * Intelligence Bar effort helper and Anthropic /query message wrapper.
 *
 * INTELLIGENCE_BAR_EFFORT (low|medium|high|xhigh|max): the effort for this
 * call only. Unset or invalid = the global MODEL_ANTHROPIC_EFFORT pin applies.
 */
const { payForCall } = require('./voice-spend');
const { createStreamed } = require('./answer-stream');

const EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

// The IB-only effort override, or undefined (today's behavior).
function ibRequestedEffort(env = process.env) {
  const level = String(env.INTELLIGENCE_BAR_EFFORT || '').trim().toLowerCase();
  return EFFORT_LEVELS.has(level) ? level : undefined;
}

// `anthropic.messages.create(params, options)` for the Intelligence Bar and for its own tools. With `answer` (a client that
// shows the words as they are written, answer-stream.js) the same call is streamed; the message returned is the same.
async function createIbMessage(anthropic, params, options, answer = null) {
  // A command from the glasses pays inside its own monthly limit (voice-spend.js); any other request goes straight on.
  return payForCall(params, (paid) => {
    const callOptions = paid ? { ...options, ...paid } : options;
    return answer ? createStreamed(anthropic, params, callOptions, answer) : anthropic.messages.create(params, callOptions);
  });
}

module.exports = { createIbMessage, ibRequestedEffort, EFFORT_LEVELS };
