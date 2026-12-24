'use strict';

/**
 * The money of one long answer from the glasses while it runs (opened, settled and closed by voice-spend.js). Every paid
 * call that starts inside that run is seen here: the bar's own rounds pay one by one (voice-spend.js payForRound), a call
 * that one of its tools makes takes one of a few prepaid places. Outside such a run nothing here does anything.
 */
const { AsyncLocalStorage } = require('async_hooks');

const TOOL_CALLS = 4;
const TOOL_CALL_USD = 0.25;
const BAR_LANE = 'ib_admin';

const store = new AsyncLocalStorage();
const within = (wallet, work) => store.run(wallet, work);
const current = () => { const wallet = store.getStore(); return wallet?.open ? wallet : null; };

/** Before any provider call (spend-write-guard.js). Throws when a tool asks for more calls than were paid ahead. */
function beforeCall(laneId) {
  const wallet = current();
  if (!wallet || laneId === BAR_LANE) return;
  if (wallet.started >= TOOL_CALLS) throw Object.assign(new Error('No paid calls left for this spoken command'), { code: 'SPOKEN_TOOL_CALLS_USED' });
  wallet.started += 1;
}

/** After it (llm-dispatch-metrics.js), with the usage the provider reported. */
function afterCall({ laneId, provider, requestedModel, servedModel, usage }) {
  if (laneId !== BAR_LANE) current()?.toolCalls.push({ provider, model: servedModel || requestedModel, usage });
}

module.exports = { TOOL_CALLS, TOOL_CALL_USD, within, current, beforeCall, afterCall };
