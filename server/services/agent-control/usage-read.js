// Agent-control usage read: the window's calls, failures, tokens and estimated
// cost as one flat list, one row per lane × model × ET bucket. Every Agents
// chart (by area, by model, by lane, by day) adds up the same rows, so no two
// charts can disagree. Read-only.
//
// `model` is the model that did the work (the ledger's served model), which is
// not always the one the lane is set to: a fallback leg counts under its own
// model. Cost comes from services/llm-cost.js and is null while
// GATE_LLM_COST_TRACKING is off, no price has been pulled, or the price read fails.
// `creditUsd` and `mainUsd` are the parts of it on the free-credit and main keys;
// the rest is calls recorded before the key was.

const db = require('../../models/db');
const logger = require('../logger');
const { MODEL_CATALOG } = require('../../config/models');
const { gateEnvValue, llmCostTrackingLive } = require('../../config/feature-gates');
const { laneModelRows, loadPrices, rowCost, totalTokens } = require('../llm-cost');
const { resolveWindow, WINDOWS } = require('./hub-read');

// The switchboard's id for a served model: a fast-speed call and a dated
// snapshot count under the plain model when the catalog lists only that one.
function catalogId(model) {
  const id = String(model || 'unknown').replace(/-fast$/, '');
  if (MODEL_CATALOG[id]) return id;
  const alias = id.replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, '');
  return MODEL_CATALOG[alias] ? alias : id;
}

async function pricesOrNull(conn) {
  if (!llmCostTrackingLive()) return null;
  try {
    const prices = await loadPrices(conn);
    return prices.map.size ? prices : null;
  } catch (err) {
    logger.warn(`[agent-control] usage read: cost unavailable: ${err.message}`);
    return null;
  }
}

const cents = (v) => Number(v.toFixed(6));

// Pure: ledger rows → usage rows, adding up rows that share lane, model and bucket.
function foldUsage(rows, prices) {
  const out = new Map();
  for (const r of rows) {
    const model = catalogId(r.model);
    const key = JSON.stringify([r.lane_id, model, r.bucket]);
    const row = out.get(key) || { lane: r.lane_id, model, provider: r.provider, t: r.bucket, calls: 0, errors: 0, tokens: 0, usd: prices ? 0 : null, creditUsd: 0, mainUsd: 0, unpricedCalls: 0 };
    row.calls += Number(r.calls);
    row.errors += Number(r.errors);
    row.tokens += totalTokens(r.provider, r);
    if (prices) {
      const cost = rowCost(r, prices.map);
      row.usd += cost.usd;
      if (r.billed_key === 'credit') row.creditUsd += cost.usd;
      if (r.billed_key === 'main') row.mainUsd += cost.usd;
      row.unpricedCalls += cost.unpricedCalls;
    }
    out.set(key, row);
  }
  return [...out.values()].map((r) => (r.usd == null ? r : { ...r, usd: cents(r.usd), creditUsd: cents(r.creditUsd), mainUsd: cents(r.mainUsd) }));
}

/** GET /control/usage */
async function readUsage({ window: preset = '7d', now = new Date(), conn = db } = {}) {
  const window = resolveWindow(preset, now);
  if (!window) throw Object.assign(new Error(`window must be one of ${Object.keys(WINDOWS).join(', ')}`), { status: 400 });
  const prices = await pricesOrNull(conn);
  const rows = await laneModelRows(window.from, window.to, conn, { tierFloor: prices?.tierFloor ?? null, unit: window.unit });
  return {
    generatedAt: now.toISOString(),
    window: { key: window.key, unit: window.unit, buckets: window.buckets },
    // false = no new calls are being written, so what is shown is history
    recording: gateEnvValue('GATE_LLM_CALL_LEDGER'),
    costed: Boolean(prices),
    rows: foldUsage(rows, prices),
  };
}

module.exports = { readUsage };
