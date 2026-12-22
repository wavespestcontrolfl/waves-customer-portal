'use strict';

// Saves the reply of the short path for spoken commands (voice-fast.js), exactly where the long path saves its own.
// `userText` and `assistantText` carry the route's marker for customer details; `prompt` is the words as said.

const db = require('../../models/db');
const logger = require('../logger');
const IbTasks = require('./tasks');
const IbThreads = require('./threads');
const PendingActions = require('./pending-actions');

// The conversation gets the spoken exchange, and its card is tied to it. Best effort: the answer stands without it.
async function saveSpokenThread({ actorId, context, historyBase, priorThread, userText, assistantText, cardIds }) {
  try {
    const { threadId, lastSeq: threadSeq } = await IbThreads.appendExchange({ actorId, context, userText, assistantText,
      threadId: priorThread.threadId, expectedSeq: priorThread.threadSeq, seedTurns: historyBase.slice(-8) }) || {};
    await PendingActions.attachThread(cardIds, threadId, threadSeq, actorId);
    return { threadId, threadSeq };
  } catch (err) {
    logger.error(`[intelligence-bar] spoken command: thread not saved (code=${err?.code || 'unknown'})`); // never the bindings: they hold the words
    return {};
  }
}

// The reply of the short path, saved as the long path saves its own: the task's checkpoint, the conversation, the history.
async function saveSpokenReply({ context, activeTask, actorId, reply, turn, historyBase, priorThread, prompt, userText, assistantText }) {
  const cardIds = reply.pendingActions.map((card) => card.id);
  const [taskState, note] = cardIds.length
    ? ['awaiting_approval', "\n[This reply proposed 1 pending action(s). Check the task's current confirmation cards and receipts; this historical proposal text is not evidence of execution.]"]
    : ['responded', ''];
  const threadsEnabled = IbThreads.threadsEnabled();
  const thread = threadsEnabled
    ? await saveSpokenThread({ actorId, context, historyBase, priorThread, userText, assistantText: assistantText + note, cardIds }) : {};
  await db('intelligence_bar_queries').insert({ prompt: '[redacted — PII-bearing tools used]', response: '[redacted — PII-bearing tools used]',
    tool_calls: JSON.stringify(reply.toolActivity.map(({ tool }) => ({ name: tool, fields: [] }))), operator_id: actorId || null, created_at: new Date() })
    .catch(() => {});
  const payload = { ...reply, ...thread, threadsEnabled, voiceFast: true, taskId: activeTask.id, taskState,
    conversationHistory: [...historyBase.slice(-8), { role: 'user', content: userText }, { role: 'assistant', content: assistantText }] };
  await IbTasks.checkpoint(activeTask.id, actorId, { runnerToken: activeTask.runner_token, state: taskState, response: payload,
    messages: [{ role: 'user', content: prompt }, ...turn, { role: 'assistant', content: reply.response }] });
  return IbTasks.snapshot(await IbTasks.get(activeTask.id, actorId, activeTask.session_id), actorId);
}

module.exports = { saveSpokenReply };
