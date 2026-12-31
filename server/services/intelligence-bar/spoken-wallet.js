'use strict';

/**
 * The money of one long answer from the glasses while it runs (opened, paid and closed by voice-spend.js). The bar's
 * rounds and the calls of its own tools each reserve their full cost first (payForCall). A call from deeper down (a
 * service that a tool uses) is checked here, before it goes out, against a dollar paid ahead. A call that does not state
 * its size, or costs more than what is left of it, is not made. The same for work that is still running when the answer
 * has ended. Outside such an answer nothing here does anything.
 */
const { AsyncLocalStorage } = require('async_hooks');

const PAID_AHEAD_USD = 1;
const ATTEMPTS = { anthropic: 3 }; // its SDK tries twice more by itself, unless the call has its own time limit, and each try can be billed
const PAY_FOR_THEMSELVES = new Set(['ib_admin', 'ib_tech', 'ib_tools']);
const SHORT_PATH = new Set(['ib_voice_fast']); // reserves for itself, before there is a wallet to open

const store = new AsyncLocalStorage();
const within = (wallet, work) => store.run(wallet, work);
// Its state is none, 'opening', 'open', then 'closed'; only 'open' pays.
const current = () => store.getStore() || null;
// Nothing was sent, so no cost row is written either (`notSent`): one with no usage would switch off its lane's spike check for a week.
// A tool may catch it and answer with a plain error: takeNo() tells recordToolOutcome() (outcomes.js) that this tool is not broken.
function unpaid(why, code = 'SPOKEN_CALL_UNPAID') {
  if (current()) current().saidNo = true;
  return Object.assign(new Error(why), { code, notSent: true });
}

/** True when a call was refused since this was last asked: one refusal excuses one tool. */
function takeNo() {
  const wallet = current();
  const saidNo = Boolean(wallet?.saidNo);
  if (saidNo) wallet.saidNo = false;
  return saidNo;
}

// What the phone says when a run stopped before its next round: at the limit of the month, or on our own error or a call that is only for the phone.
const LIMIT_REACHED = 'This one needs your phone: long answers from the glasses reached their limit for this month. Ask it here.';
const whyStopped = (err) => (err.code === 'SPOKEN_LIMIT' ? LIMIT_REACHED : 'This one was not finished from the glasses. Ask it here.');

/** A card made while a spoken command runs: it still waits when the money runs out (glasses-commands.js). */
const noteCard = (id) => { current()?.cards?.push(id); };

/** What a web search reads is billed too, and nobody knows it before: such a call is for the phone. */
const searchesWeb = (request) => Boolean(request.tools?.some((tool) => /^web_/.test(tool.type || '')));

/** Before any provider call (spend-write-guard.js), whose callers may give a lane's name and nothing else. `request` = everything that is sent. */
function beforeCall(route, payload) {
  const wallet = current();
  const { laneId, request, maxTokens, timeoutMs } = payload || {};
  if (!wallet || (wallet.state ? PAY_FOR_THEMSELVES : SHORT_PATH).has(laneId)) return;
  const { provider, model } = route || {};
  const sized = wallet.state === 'open' && request && maxTokens && !searchesWeb(request);
  const most = sized ? wallet.mostFor({ provider, model, request, maxTokens }) : null;
  const cost = most == null ? Infinity : most * (timeoutMs ? 1 : ATTEMPTS[provider] || 1);
  if (!(cost <= wallet.left)) throw unpaid('This spoken command has no money for that call');
  wallet.left -= cost; // a wallet that ended before it opened has no `left`, and pays for nothing
}

module.exports = { PAID_AHEAD_USD, within, current, beforeCall, searchesWeb, unpaid, takeNo, LIMIT_REACHED, whyStopped, noteCard };
