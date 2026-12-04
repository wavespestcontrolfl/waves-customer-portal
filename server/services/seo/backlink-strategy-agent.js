/**
 * Backlink Strategy Agent — Session Manager
 *
 * Runs a weekly autonomous SEO strategy cycle:
 * audit → competitor gaps → target discovery → queue prioritization → report
 *
 * Usage:
 *   const BacklinkStrategyAgent = require('./backlink-strategy-agent');
 *   const result = await BacklinkStrategyAgent.run();
 *   // or: await BacklinkStrategyAgent.run({ competitors: ['turnerpest.com'], skipScan: true });
 */

const logger = require('../logger');
const { executeBacklinkTool } = require('./backlink-strategy-tools');
const { BACKLINK_STRATEGY_AGENT_CONFIG } = require('./backlink-strategy-agent-config');
const { recordSessionUsage } = require('../llm-dispatch-metrics');
const { isSessionTerminal, streamFailureOf } = require('../agent-control/session-events');
const { sessionBudget, stopAbandonedSession } = require('../agent-control/session-guard');
const { readSessionFrames } = require('../agent-control/session-stream');

const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const BACKLINK_STRATEGY_AGENT_ID = process.env.BACKLINK_STRATEGY_AGENT_ID;
const BACKLINK_STRATEGY_AGENT_ENVIRONMENT_ID = process.env.BACKLINK_STRATEGY_AGENT_ENVIRONMENT_ID
  || process.env.MANAGED_AGENT_ENVIRONMENT_ID
  || process.env.ANTHROPIC_ENVIRONMENT_ID;
const API_BASE = 'https://api.anthropic.com/v1';
const BETA_HEADER = 'managed-agents-2026-04-01';
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
const REQUIRED_TOOL_NAMES = ['list_prospects', 'create_link_prospects'];
const STAGE_MAP = {
  get_backlink_dashboard: 'auditing',
  scan_backlinks: 'auditing',
  get_signup_agent_stats: 'auditing',
  get_citation_dashboard: 'auditing',
  scan_competitor_gaps: 'analyzing competitors',
  get_competitor_gap_opportunities: 'analyzing competitors',
  add_targets_to_queue: 'adding targets',
  get_queue_status: 'reviewing queue',
  get_completed_profiles: 'reviewing profiles',
  list_prospects: 'reviewing prospects',
  create_link_prospects: 'adding prospects',
  check_search_volume: 'checking keywords',
  check_llm_mentions: 'checking LLM visibility',
  save_strategy_report: 'saving report',
};

function buildBacklinkPrompt(opts) {
  let prompt = 'Run the weekly backlink strategy cycle. Follow your full workflow: audit → competitor gaps → target discovery → queue prioritization → editorial outreach → LLM visibility → report.';
  if (opts.competitors) prompt += `\n\nFocus competitor analysis on: ${opts.competitors.join(', ')}`;
  if (opts.skipScan) prompt += '\n\nSkip the fresh DataForSEO backlink scan — use the existing dashboard data to save credits.';
  if (opts.skipLLM) prompt += '\n\nSkip the LLM mentions check to save credits.';
  if (opts.focus) prompt += `\n\nPay special attention to: ${opts.focus}`;
  return `${prompt}\n\nAt the end, save your strategy report using the save_strategy_report tool.`;
}

function isTextFrame(frameType, event) {
  return frameType === 'agent.message' || event === 'assistant' || event === 'text';
}

function closeStream(stream) {
  if (!stream) return;
  clearTimeout(stream.timer);
  try { stream.controller.abort(); } catch { /* no-op */ }
}

function queueCustomToolUse(data, pendingCustomToolUses) {
  const toolUseId = toolUseIdFromEvent(data);
  if (!toolUseId) {
    logger.error(`[backlink-strategy] Tool ${data.name || '(unknown)'} missing tool use id: ${JSON.stringify(data).slice(0, 500)}`);
    return;
  }
  pendingCustomToolUses.set(toolUseId, { toolName: data.name, toolInput: data.input || {} });
}

async function runBacklinkToolCall(state, toolName, toolInput, toolUseId) {
  if (!toolUseId || state.resolvedToolUseIds.has(toolUseId)) return null;
  if (--state.maxToolCalls <= 0) {
    logger.warn(`[backlink-strategy] Hit max tool calls for session ${state.sessionId}`);
    state.failure = 'max_tool_calls';
    return null;
  }
  remainingMs(state.sessionId, state.deadline);
  state.notify(STAGE_MAP[toolName] || 'working', `Executing: ${toolName}`);
  logger.info(`[backlink-strategy] Tool: ${toolName}(${JSON.stringify(toolInput).slice(0, 200)})`);

  let toolResult;
  try {
    toolResult = await executeBacklinkTool(toolName, toolInput);
    if (toolResult.added && (toolName === 'add_targets_to_queue' || toolName === 'create_link_prospects')) {
      state.targetsAdded += toolResult.added;
    }
    if (toolName === 'scan_competitor_gaps' && toolResult.gaps) state.gapsFound += toolResult.gaps;
  } catch (err) {
    toolResult = { error: `Tool failed: ${err.message}` };
    logger.error(`[backlink-strategy] Tool ${toolName} error: ${err.message}`);
  }

  state.resolvedToolUseIds.add(toolUseId);
  state.toolsExecuted.push({ tool: toolName, input: toolInput, result: toolResult });
  return toolResult;
}

async function collectToolResultEvents(stopReason, pendingCustomToolUses, executeToolUse) {
  const toolResultEvents = [];
  for (const toolUseId of stopReason.event_ids || []) {
    const pending = pendingCustomToolUses.get(toolUseId);
    if (!pending) {
      logger.error(`[backlink-strategy] Missing pending custom tool use for required event ${toolUseId}`);
      continue;
    }
    const toolResult = await executeToolUse(pending.toolName, pending.toolInput, toolUseId);
    if (!toolResult) break;
    pendingCustomToolUses.delete(toolUseId);
    toolResultEvents.push(buildToolResultEvent(toolUseId, toolResult));
  }
  return toolResultEvents;
}

async function consumeBacklinkStream(sessionId, stream, deadline, state) {
  const pendingCustomToolUses = new Map();
  const executeToolUse = (toolName, toolInput, toolUseId) => runBacklinkToolCall(state, toolName, toolInput, toolUseId);
  let sessionEnded = false;

  for await (const { event, data } of readBacklinkFrames(sessionId, stream, deadline)) {
    const frameType = data?.type || event;
    if (isTextFrame(frameType, event)) state.finalReport += extractFrameText(data);
    if (frameType === 'agent.custom_tool_use') queueCustomToolUse(data, pendingCustomToolUses);

    const stopReason = stopReasonFromEvent(data);
    if (frameType === 'session.status_idle' && stopReason?.type === 'requires_action') {
      const toolResultEvents = await collectToolResultEvents(stopReason, pendingCustomToolUses, executeToolUse);
      if (state.failure) break;
      if (toolResultEvents.length) await sendSessionEvents(sessionId, toolResultEvents, deadline);
      continue;
    }

    if (isSessionTerminal(event, data)) {
      sessionEnded = true;
      break;
    }

    const streamFailure = streamFailureOf(event, data);
    if (streamFailure) {
      logger.error(`[backlink-strategy] Agent ${streamFailure}: ${JSON.stringify(data)}`);
      state.failure = streamFailure;
      break;
    }
  }
  // The stream closed (or was left) before the session said it ended:
  // not a success, whatever the session GET reports later.
  if (!state.failure && !sessionEnded) {
    logger.error(`[backlink-strategy] Stream ended without a terminal event for session ${sessionId}`);
    state.failure = 'session_stream_eof';
  }
}

function resolveTimeoutMs() {
  const raw = process.env.BACKLINK_AGENT_TIMEOUT_MS;
  if (raw == null || String(raw).trim() === '') return DEFAULT_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TIMEOUT_MS;
}

function deadlineError(sessionId, deadline) {
  return Object.assign(new Error(`session ${sessionId} timed out at its ${new Date(deadline).toISOString()} deadline`), { code: 'session_timeout' });
}

function remainingMs(sessionId, deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw deadlineError(sessionId, deadline);
  return remaining;
}

function buildSessionCreateBody(agentId, environmentId) {
  return { agent: agentId, environment_id: environmentId, ...sessionBudget('agent_backlink') };
}

function buildUserMessageEvent(text) {
  return { type: 'user.message', content: [{ type: 'text', text }] };
}

function buildToolResultEvent(toolUseId, toolResult) {
  return {
    type: 'user.custom_tool_result',
    custom_tool_use_id: toolUseId,
    content: [{ type: 'text', text: JSON.stringify(toolResult) }],
    ...(toolResult?.error ? { is_error: true } : {}),
  };
}

function toolUseIdFromEvent(data = {}) {
  return data.id || data.custom_tool_use_id || data.tool_use_id;
}

function stopReasonFromEvent(data = {}) {
  return typeof data.stop_reason === 'string' ? { type: data.stop_reason } : data.stop_reason;
}

async function apiCall(method, path, body, signal) {
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': BETA_HEADER,
      'content-type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
    signal,
  });
  if (!res.ok) {
    const err = await res.text();
    throw Object.assign(new Error(`Anthropic API ${res.status}: ${err}`), { status: res.status, code: `anthropic_${res.status}` });
  }
  return res.json();
}

async function apiCallWithinDeadline(method, path, body, sessionId, deadline) {
  const signal = AbortSignal.timeout(remainingMs(sessionId, deadline));
  try {
    return await apiCall(method, path, body, signal);
  } catch (err) {
    if (err?.name === 'AbortError' || signal.aborted) throw deadlineError(sessionId, deadline);
    throw err;
  }
}

function sendSessionEvents(sessionId, events, deadline) {
  return apiCallWithinDeadline('POST', `/sessions/${sessionId}/events`, { events }, sessionId, deadline);
}

async function openSessionStream(sessionId, deadline) {
  const controller = new AbortController();
  const timeoutMs = remainingMs(sessionId, deadline);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(`${API_BASE}/sessions/${sessionId}/events/stream`, {
      headers: {
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': BETA_HEADER,
        'accept': 'text/event-stream',
      },
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (err?.name === 'AbortError' || controller.signal.aborted) throw deadlineError(sessionId, deadline);
    throw err;
  }
  if (!res.ok || !res.body) {
    let errText = '';
    try {
      errText = res.body ? await res.text() : '';
    } catch (err) {
      if (err?.name === 'AbortError' || controller.signal.aborted) throw deadlineError(sessionId, deadline);
      throw err;
    } finally {
      clearTimeout(timer);
    }
    throw Object.assign(new Error(`Stream error ${res.status}: ${errText}`), { status: res.status, code: `anthropic_${res.status}` });
  }
  return { res, timer, controller };
}

async function* readBacklinkFrames(sessionId, stream, deadline) {
  const { res, controller } = stream;
  try {
    for await (const { event, data } of readSessionFrames(res.body)) {
      if (controller.signal.aborted || Date.now() >= deadline) throw deadlineError(sessionId, deadline);
      let parsed;
      try { parsed = JSON.parse(data); } catch { continue; }
      yield { event, data: parsed };
    }
    if (controller.signal.aborted || Date.now() >= deadline) throw deadlineError(sessionId, deadline);
  } catch (err) {
    if (err?.name === 'AbortError' || controller.signal.aborted) throw deadlineError(sessionId, deadline);
    throw err;
  }
}

function extractFrameText(data) {
  let out = data?.text || '';
  if (Array.isArray(data?.content)) {
    for (const block of data.content) {
      if (block?.type === 'text' && block.text) out += block.text;
    }
  }
  return out;
}

const BacklinkStrategyAgent = {
  async assertAgentConfigSynced(deadline = Date.now() + resolveTimeoutMs()) {
    const agent = await apiCallWithinDeadline('GET', `/agents/${BACKLINK_STRATEGY_AGENT_ID}`, undefined, 'agent_config_check', deadline);
    const configuredTools = new Set((agent.tools || []).map((tool) => tool && tool.name).filter(Boolean));
    const missingTools = REQUIRED_TOOL_NAMES.filter((name) => !configuredTools.has(name));
    if (missingTools.length) {
      throw new Error(
        `BACKLINK_STRATEGY_AGENT_ID=${BACKLINK_STRATEGY_AGENT_ID} is missing required M2 tools: ${missingTools.join(', ')}. `
        + 'Run `npm run backlink:sync-strategy-agent` with ANTHROPIC_API_KEY before running the strategist.'
      );
    }
    return { ok: true, agentId: agent.id, requiredTools: REQUIRED_TOOL_NAMES };
  },

  /**
   * Run the weekly backlink strategy cycle.
   *
   * @param {object} [opts]
   * @param {string[]} [opts.competitors] — Override competitor list
   * @param {boolean} [opts.skipScan=false] — Skip the DataForSEO backlink scan (saves credits)
   * @param {boolean} [opts.skipLLM=false] — Skip LLM mentions check (saves credits)
   * @param {string} [opts.focus] — Specific focus area (e.g., "editorial outreach", "citation cleanup")
   * @param {function} [opts.onProgress] — Progress callback: (stage, detail) => void
   *
   * @returns {object} { sessionId, report, targetsAdded, gapsFound, durationSeconds }
   */
  async run(opts = {}) {
    if (!ANTHROPIC_API_KEY || !BACKLINK_STRATEGY_AGENT_ID || !BACKLINK_STRATEGY_AGENT_ENVIRONMENT_ID) {
      throw new Error('Missing ANTHROPIC_API_KEY, BACKLINK_STRATEGY_AGENT_ID, or BACKLINK_STRATEGY_AGENT_ENVIRONMENT_ID/MANAGED_AGENT_ENVIRONMENT_ID');
    }

    const startTime = Date.now();
    const deadline = startTime + resolveTimeoutMs();
    const notify = opts.onProgress || (() => {});

    // Build prompt
    const prompt = buildBacklinkPrompt(opts);

    notify('starting', 'Creating backlink strategy session...');
    await this.assertAgentConfigSynced(deadline);

    const session = await apiCallWithinDeadline('POST', '/sessions', buildSessionCreateBody(
      BACKLINK_STRATEGY_AGENT_ID,
      BACKLINK_STRATEGY_AGENT_ENVIRONMENT_ID
    ), 'new session', deadline);

    const sessionId = session.id;
    logger.info(`[backlink-strategy] Session created: ${sessionId}`);
    const state = {
      sessionId,
      deadline,
      notify,
      maxToolCalls: 60,
      resolvedToolUseIds: new Set(),
      toolsExecuted: [],
      targetsAdded: 0,
      gapsFound: 0,
      finalReport: '',
      failure: null,
    };
    let runEndedAt = null;
    let stream = null;
    try {
      // Open SSE stream BEFORE posting kickoff user.message (managed-agents-2026-04-01 does not replay earlier events).
      stream = await openSessionStream(sessionId, deadline);
      await sendSessionEvents(sessionId, [buildUserMessageEvent(prompt)], deadline);
      notify('auditing', 'Agent is auditing the backlink profile...');
      await consumeBacklinkStream(sessionId, stream, deadline, state);
    } catch (err) {
      state.failure = err;
      throw err;
    } finally {
      closeStream(stream);
      runEndedAt = Date.now();
      if (state.failure) await stopAbandonedSession({ laneId: 'agent_backlink', sessionId, failure: state.failure });
      await recordSessionUsage({ laneId: 'agent_backlink', sessionId, agentId: BACKLINK_STRATEGY_AGENT_ID, model: BACKLINK_STRATEGY_AGENT_CONFIG.model, startedAt: startTime, failure: state.failure });
    }

    const durationSeconds = Math.round((runEndedAt - startTime) / 1000);
    notify('complete', `Finished in ${durationSeconds}s`);

    const result = {
      sessionId,
      targetsAdded: state.targetsAdded,
      gapsFound: state.gapsFound,
      toolsExecuted: state.toolsExecuted.map(t => t.tool),
      durationSeconds,
      report: state.finalReport,
    };

    logger.info(`[backlink-strategy] Complete: ${result.targetsAdded} targets added, ${result.gapsFound} gaps found, ${durationSeconds}s`);
    return result;
  },
};

module.exports = BacklinkStrategyAgent;
module.exports._test = {
  buildSessionCreateBody,
  buildUserMessageEvent,
  buildToolResultEvent,
  toolUseIdFromEvent,
  stopReasonFromEvent,
};
