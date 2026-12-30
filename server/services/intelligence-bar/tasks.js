/** Durable request identity over the existing IB query/confirmation loop.
 * No execution authority is stored in prose. Pending actions remain the only
 * write approvals. A task response and its credentials are actor/session-bound.
 */
const crypto = require('crypto');
const db = require('../../models/db');
const { stableStringify } = require('./pending-actions');
const PendingActions = require('./pending-actions');
const { UUID_RE } = require('./task-context');
const REQUEST_KEY_RE = /^[a-zA-Z0-9._:-]{8,120}$/;
const STATES = new Set(['running', 'responded', 'awaiting_approval', 'needs_information', 'failed', 'outcome_unknown', 'canceled']);
// One lease for every round: it outlasts the longest model call (the OpenAI
// backup's 150 s timeout) plus margin, so a still-running round is never
// resumable mid-call, on either provider (Codex #6373 r5).
const LEASE_MS = 180 * 1000;
const leaseExpiry = () => new Date(Date.now() + LEASE_MS);
// Open for the operator: the receipt-derived states that still need attention.
const OPEN_STATES = new Set(['running', 'awaiting_approval', 'needs_information', 'outcome_unknown', 'partially_completed', 'ready_to_continue']);
const ATTACHMENTS_LOST = 'Attached images are not kept with a saved request, so it cannot continue without them. Reattach them in a new request.';

function requestHash(request) {
  return crypto.createHash('sha256').update(stableStringify(request)).digest('hex');
}

function withoutImages(messages) {
  return messages.map(message => ({ ...message, content: Array.isArray(message.content)
    ? message.content.map(block => block.type === 'image' ? { type: 'text', text: '[Image omitted from recovery; ask the operator to reattach if required]' } : block)
    : message.content }));
}

const LEGACY_SEARCH_TYPES = new Set(['server_tool_use', 'tool_search_tool_result']);
const isLegacyRef = block => block?.type === 'tool_reference';
const hasLegacySearchBlock = msg => msg?.role === 'assistant' && Array.isArray(msg.content) && msg.content.some(b => LEGACY_SEARCH_TYPES.has(b?.type));
const hasLegacyRefResult = msg => msg?.role === 'user' && Array.isArray(msg.content)
  && msg.content.some(b => b?.type === 'tool_result' && Array.isArray(b.content) && b.content.some(isLegacyRef));
const asLegacyBlocks = content => (typeof content === 'string' ? [{ type: 'text', text: content }] : content);

function hasLegacySearchAndThinking(messages) {
  return (Array.isArray(messages) ? messages : []).some(msg =>
    hasLegacySearchBlock(msg) && msg.content.some(b => b?.type === 'thinking' || b?.type === 'redacted_thinking'));
}

function stripLegacyRefBlock(block) {
  if (block?.type !== 'tool_result' || !Array.isArray(block.content) || !block.content.some(isLegacyRef)) return block;
  const rest = block.content.filter(part => !isLegacyRef(part));
  const names = block.content.filter(isLegacyRef).map(part => part.tool_name).filter(Boolean);
  if (rest.length === 0) {
    const found = { status: 'capabilities_found', capabilities: names.map(id => ({ id, availability: 'loaded' })) };
    return { ...block, content: names.length ? JSON.stringify(found) : 'The saved result had no text.' };
  }
  return { ...block, content: rest.length === 1 && rest[0].type === 'text' ? rest[0].text : rest };
}

function stripLegacySearchBlocks(messages) {
  if (!Array.isArray(messages) || !messages.some(m => hasLegacySearchBlock(m) || hasLegacyRefResult(m)) || hasLegacySearchAndThinking(messages)) {
    return messages;
  }
  const kept = [];
  for (const message of messages) {
    const content = hasLegacySearchBlock(message)
      ? message.content.filter(b => !LEGACY_SEARCH_TYPES.has(b?.type))
      : (hasLegacyRefResult(message) ? message.content.map(stripLegacyRefBlock) : message.content);
    if (Array.isArray(content) && content.length === 0) continue;
    const prev = kept[kept.length - 1];
    if (prev?.role === message.role) kept[kept.length - 1] = { ...prev, content: [...asLegacyBlocks(prev.content), ...asLegacyBlocks(content)] };
    else kept.push(content === message.content ? message : { ...message, content });
  }
  return kept;
}

function legacySearchReferencedNames(messages) {
  const blocks = (Array.isArray(messages) ? messages : []).flatMap(m => (Array.isArray(m?.content) ? m.content : []));
  const names = blocks.filter(b => b?.type === 'tool_search_tool_result')
    .flatMap(b => (Array.isArray(b.content?.tool_references) ? b.content.tool_references : []))
    .map(ref => ref?.tool_name).filter(name => typeof name === 'string' && name);
  return [...new Set(names)];
}

// identityRequest: what the request key is matched against, when it differs
// from the stored request (the idle-thread rollover stores the rolled-over
// request but a retry still sends the original). Defaults to `request`.
async function begin({ actorId, sessionId, requestKey, request, identityRequest = request, pageContext }) {
  if (!actorId || !UUID_RE.test(sessionId || '') || !REQUEST_KEY_RE.test(requestKey || '')) {
    return { error: 'A valid session and request key are required', code: 'invalid_request_identity' };
  }
  const hash = requestHash(identityRequest);
  // Images remain ephemeral, as in threads. Their hash still participates in
  // request identity so swapping an attachment cannot replay an old response.
  const { images, ...persistedRequest } = request;
  const row = {
    actor_id: String(actorId), session_id: sessionId, request_key: requestKey, request_hash: hash,
    runner_token: crypto.randomUUID(), lease_expires_at: leaseExpiry(),
    page_context: JSON.stringify(pageContext || {}), request: JSON.stringify({ ...persistedRequest, had_images: !!images?.length }),
    expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
  };
  const [created] = await db('ib_tasks').insert(row).onConflict(['actor_id', 'session_id', 'request_key']).ignore().returning('*');
  const task = created || await db('ib_tasks').where({ actor_id: String(actorId), session_id: sessionId, request_key: requestKey }).first();
  if (!task || task.request_hash !== hash
    || stableStringify(task.page_context || {}) !== stableStringify(pageContext || {})) return { error: 'This request key belongs to different request details', code: 'request_changed' };
  return { task, created: !!created };
}

async function checkpoint(id, actorId, { messages, target, state = 'running', response, runnerToken }) {
  if (!UUID_RE.test(runnerToken || '')) throw new Error('A valid task runner token is required');
  if (!STATES.has(state)) throw new Error('Invalid IB task state');
  const updates = { state, updated_at: db.fn.now(), lease_expires_at: leaseExpiry() };
  if (messages) updates.checkpoint = JSON.stringify(withoutImages(messages));
  if (target !== undefined) updates.target = JSON.stringify(target);
  if (response) updates.response = JSON.stringify(response);
  const query = db('ib_tasks').where({ id, actor_id: String(actorId), runner_token: runnerToken });
  if (!(await query.update(updates))) throw new Error('Task execution was superseded');
}

async function claimResume(id, actorId, sessionId, { selectedTarget } = {}) {
  const task = await get(id, actorId, sessionId);
  if (!task) return { error: 'Task not found', code: 'not_found' };
  if (selectedTarget && task.state !== 'needs_information') return { error: 'This task is not awaiting a target choice', code: 'not_awaiting_target' };
  const saved = await snapshot(task, actorId);
  const blocked = continuationError(task, saved.receipts, { selectedTarget });
  if (blocked) return blocked;
  const [claimed] = await db('ib_tasks').where({ id, actor_id: String(actorId), runner_token: task.runner_token })
    .where('state', task.state)
    .where(q => q.whereNot('state', 'running').orWhere('lease_expires_at', '<', db.fn.now()))
    .update({ state: 'running', runner_token: crypto.randomUUID(), lease_expires_at: leaseExpiry(), updated_at: db.fn.now(),
      ...(selectedTarget ? { request: JSON.stringify({ ...task.request, selectedTarget }) } : {}),
    }).returning('*');
  return claimed ? { task: claimed, receipts: saved.receipts.map(({ tool, outcome, result }) => ({ tool, outcome, result })) }
    : { error: 'This task is already running', code: 'already_running' };
}

// Outcomes a task can continue past. An expired step never ran and is not an
// unresolved outcome: continuing proposes it again inside the task (Codex
// #6111 r3), and nothing commits. One list for the continue check, the
// exposed state and the saved-task list, so they cannot disagree.
const CONTINUABLE_OUTCOMES = ['completed', 'provider_accepted', 'expired'];

function continuationError(task, receipts, { selectedTarget } = {}) {
  if (receipts.some(r => !CONTINUABLE_OUTCOMES.includes(r.outcome))) {
    return { error: 'Resolve the saved action outcomes before continuing', code: 'steps_unresolved' };
  }
  // Images are never persisted and a checkpoint holds only their text
  // placeholder, so a continuation could finish without the evidence the
  // operator attached. An image request is not resumable at any point.
  if (task.request?.had_images) return { error: ATTACHMENTS_LOST, code: 'attachments_required' };
  if (['responded', 'canceled'].includes(task.state)
      || (task.state === 'needs_information' && !selectedTarget)
      || (task.state === 'awaiting_approval' && !receipts.length)) {
    return { error: 'This task has no interrupted step to continue.', code: 'not_resumable' };
  }
  // Legacy in-flight checkpoints created while GATE_IB_TOOL_SEARCH was on
  // with both search and thinking blocks cannot be rewritten cleanly for resume.
  if (hasLegacySearchAndThinking(task.checkpoint)) {
    return { error: 'This saved request cannot be continued after a model change. Start the request again.', code: 'not_resumable' };
  }
  // A task marked by the retired OpenAI backup (none is saved in production) is never
  // sent to Anthropic half-way through its history.
  if (task.request?.model_provider === 'openai_backup') {
    return { error: 'This saved request was answered by the backup model, which is off. Start the request again.', code: 'not_resumable' };
  }
  if (task.state === 'running' && new Date(task.lease_expires_at).getTime() >= Date.now()) {
    return { error: 'This task is already running', code: 'already_running' };
  }
  return null;
}

async function snapshot(task, actorId) {
  const rows = await PendingActions.forTask(task.id, actorId);
  const receipts = [];
  const pendingActions = [];
  for (const row of rows) {
    const receipt = PendingActions.actionReceipt(row);
    receipts.push(receipt);
    if (receipt.outcome === 'awaiting_approval') pendingActions.push({
      id: row.id, tool: row.tool_name, summary: row.summary,
      contract: row.contract, contract_hash: row.contract_hash, params: {},
      expiresAt: row.expires_at,
      expiresInMs: Math.max(0, new Date(row.expires_at).getTime() - Date.now()),
    });
  }
  // A request rolled over to a new conversation (idle thread) replays that first
  // decision; the key is always present so the /query reply flag does not add its own.
  return { ...(task.response || {}), threadRolledOver: task.request?.thread_rolled_over ? true : undefined,
    taskId: task.id, taskState: exposedTaskState(task, receipts),
    taskTarget: task.target?.target || null, pendingActions, receipts,
    canContinue: !continuationError(task, receipts),
    response: task.response?.response || (task.request?.had_images ? ATTACHMENTS_LOST
      : 'This request has not returned a final answer. Its saved actions are shown below.'),
  };
}

function exposedTaskState(task, receipts) {
  // outcome_unknown is derived too (Codex r2 P2 on #5563): a direct commit
  // that saved a completed receipt, followed by a failed model round or
  // checkpoint, leaves the raw state unknown while the receipt knows the
  // answer; the receipts, not the interrupted run, state the outcome.
  if (!['awaiting_approval', 'outcome_unknown'].includes(task.state) || !receipts.length) return task.state;
  const outcomes = new Set(receipts.map(receipt => receipt.outcome));
  if (outcomes.has('awaiting_approval')) return 'awaiting_approval';
  if (outcomes.has('outcome_unknown')) return 'outcome_unknown';
  if ([...outcomes].every(outcome => CONTINUABLE_OUTCOMES.includes(outcome))) return 'ready_to_continue';
  if (outcomes.has('completed') || outcomes.has('provider_accepted') || outcomes.has('partially_completed')) return 'partially_completed';
  return outcomes.size === 1 && outcomes.has('canceled') ? 'canceled' : 'failed';
}

// When the request behind a task started, as epoch milliseconds. A resumed task
// (/tasks/:id/resume, /tasks/:id/select-target) keeps its ORIGINAL start (the
// task row's created_at), so a card it proposes late is still ordered as the
// older request it is; a fresh request starts now.
function requestStartedAt(resumedTask) {
  const created = resumedTask?.created_at ? new Date(resumedTask.created_at).getTime() : NaN;
  return Number.isNaN(created) ? Date.now() : created;
}

async function get(id, actorId, sessionId) {
  if (!UUID_RE.test(id || '') || !UUID_RE.test(sessionId || '')) return null;
  return db('ib_tasks').where({ id, actor_id: String(actorId), session_id: sessionId }).where('expires_at', '>', db.fn.now()).first();
}

async function list(actorId, sessionId) {
  if (!UUID_RE.test(sessionId || '')) return [];
  const scoped = () => db('ib_tasks').where({ actor_id: String(actorId), session_id: sessionId }).where('expires_at', '>', db.fn.now());
  const latest = (await scoped().orderBy('created_at', 'desc').limit(20).select('id')).map(task => task.id);
  // The latest twenty plus every task still open for the operator, judged by
  // the same receipt-derived state the client shows: a settled approval
  // beyond the cap drops out while an older interruption stays reachable.
  // A raw failed task with no unresolved receipts is resumable (a pre-model
  // failure such as an unavailable integration), so failed rows stay in the
  // query and the receipt-derived filter below decides.
  const tasks = await scoped().where(query => query.whereIn('id', latest).orWhereNotIn('state', ['responded', 'canceled']))
    .orderBy('created_at', 'desc').select('id', 'state', 'target', 'page_context', 'created_at', 'updated_at',
      db.raw("(request->>'had_images')::boolean AS had_images"), db.raw("request->>'model_provider' AS model_provider"));
  if (!tasks.length) return tasks;
  const actions = PendingActions.taskSteps(await db('ib_pending_actions').where('requested_by', String(actorId)).whereIn('task_id', tasks.map(task => task.id)));
  const recent = new Set(latest);
  return tasks.map(task => {
    const receipts = actions.filter(action => action.task_id === task.id).map(PendingActions.actionReceipt);
    const resumableFailure = task.state === 'failed' && !continuationError({ ...task, request: { had_images: task.had_images === true, model_provider: task.model_provider || undefined } }, receipts);
    return { ...task, state: exposedTaskState(task, receipts), resumableFailure };
  }).filter(task => recent.has(task.id) || OPEN_STATES.has(task.state) || task.resumableFailure)
    .map(({ resumableFailure, had_images, model_provider, ...task }) => task);
}

// Run from the existing IB retention sweep even while the platform gate is off.
// Keep an active runner until its lease ends. Pending-action receipts survive
// through their existing FK SET NULL and remain actor-bound for reconciliation.
async function purgeExpiredTasks() {
  // Legacy proposals stored the whole resolution context in params. Never
  // rewrite an approval that can still be claimed; after expiry remove only
  // that private evidence while retaining params, result and the receipt IDs.
  // This also reaches orphaned receipts whose task FK has already been nulled.
  await db('ib_pending_actions').where('expires_at', '<=', db.fn.now())
    .whereRaw("params->'_ib_task_context' IS NOT NULL")
    .update({ params: db.raw("params - '_ib_task_context'") });
  // What Claude asked for waits until the owner decides it (voice-waiting.js), however long that takes. One that cleared itself
  // stays two weeks more, so he can put it back.
  return db('ib_tasks').where('expires_at', '<=', db.fn.now())
    .where('lease_expires_at', '<=', db.fn.now())
    .whereRaw(`NOT (COALESCE(request->>'asked_by', '') = 'claude' AND EXISTS (
      SELECT 1 FROM ib_pending_actions card WHERE card.task_id = ib_tasks.id AND (card.status = 'pending'
        OR (card.result->>'already_true' IS NOT NULL AND card.updated_at > now() - interval '14 days'))))`).del();
}

/** An answer that ran without a task, kept so that its actor can open it later with its cards (a technician's spoken command,
 * services/glasses-commands.js). It is finished: nothing of it can be continued. */
async function keep({ actorId, sessionId, requestKey, request, response }) {
  const { task, created, error } = await begin({ actorId, sessionId, requestKey, request });
  if (error || !created) return null;
  await checkpoint(task.id, actorId, { runnerToken: task.runner_token, state: 'responded', response: { ...response, pendingActions: [] } });
  const cards = (response.pendingActions || []).map(({ id }) => id);
  if (cards.length) await db('ib_pending_actions').where({ requested_by: String(actorId) }).whereIn('id', cards).whereNull('task_id').update({ task_id: task.id });
  return task.id;
}

module.exports = { continuationError, keep, REQUEST_KEY_RE, begin, checkpoint, claimResume, get, list, requestStartedAt, snapshot, requestHash, withoutImages, purgeExpiredTasks, hasLegacySearchAndThinking, stripLegacySearchBlocks, legacySearchReferencedNames };
