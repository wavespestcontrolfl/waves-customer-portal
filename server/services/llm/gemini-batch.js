'use strict';

// One request through Gemini's batch API: half the price of a direct call, answered within minutes to a day.
// The caller owns the wait, the monthly cap and "never send twice" (services/station-placement.js).
const { ledgerCall } = require('../llm-dispatch-metrics');

const API = 'https://generativelanguage.googleapis.com/v1beta/';
const OVER = /SUCCEEDED|FAILED|CANCELLED|EXPIRED/;

const geminiBatchKey = () => process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';

async function send(path, body) {
  const res = await fetch(API + path, {
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiBatchKey() },
    signal: AbortSignal.timeout(60000),
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) throw Object.assign(new Error(`gemini batch ${res.status}`), { status: res.status });
  return res.json();
}

/** Sends the request and returns the batch's name. An error with a 4xx `status` was refused before any work: not billed. */
async function submitGeminiBatch(model, request, { name, key }) {
  const batch = await send(`models/${model}:batchGenerateContent`, {
    batch: { display_name: name, input_config: { requests: { requests: [{ request, metadata: { key } }] } } },
  });
  return batch.name;
}

/** { done: false } while it runs, else { done: true, response } with the model's own response, or null when it gave none. */
async function readGeminiBatch(batchName, model, { laneId, policyLabel }) {
  const batch = await send(batchName);
  if (!batch.done && !OVER.test(batch.metadata?.state || '')) return { done: false };
  const response = batch.response?.inlinedResponses?.inlinedResponses?.[0]?.response || null;
  // The usage log's row for the call, written when the answer is in hand.
  if (response) await ledgerCall('gemini', model, async () => response, { laneId, policyLabel });
  return { done: true, response };
}

module.exports = { geminiBatchKey, submitGeminiBatch, readGeminiBatch };
