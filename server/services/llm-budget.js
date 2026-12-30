'use strict';
// The arithmetic of a monthly limit on a paid AI job, shared by every job that has one. The job books the most a call can
// cost on its own row before the call is sent, and replaces it with the real cost after.
const llmCost = require('./llm-cost');
const { etDateString, parseETDateTime } = require('../utils/datetime-et');

// A long prompt bills at the model's long-prompt rate, so the rate follows the prompt.
const centsOf = (route, usage, prices) => {
  const price = llmCost.priceFor(prices, route.model);
  const usd = llmCost.costUsd(route.provider, usage, price && llmCost.ratesForCall(price, llmCost.promptTokens(route.provider, usage)));
  return usd == null ? null : usd * 100;
};

/** The limit in cents: the env var when it is a number of 0 or more, else the default. */
function capCents(name, fallback) {
  const set = Number(process.env[name]);
  return process.env[name] && Number.isFinite(set) && set >= 0 ? set : fallback;
}

/** The most one call can cost, or null when the model's price is not known: it is then not sent. */
async function mostCents(route, { input, output }) {
  const { map } = await llmCost.loadPrices();
  const costs = ['output_tokens', 'reasoning_tokens'].map((kind) => centsOf(route, { input_tokens: input, [kind]: output }, map));
  return costs.includes(null) ? null : Math.max(...costs);
}

/** What the calls in `booked` really cost: [{ route, most, usage }]. A call that reported no usage keeps the most. */
async function spentOn(booked) {
  const { map } = await llmCost.loadPrices();
  return booked.reduce((sum, { route, most, usage }) => sum + ((usage && centsOf(route, usage, map)) ?? most), 0);
}

/** Gives each booked call the usage its leg of `answer` (llm/call.js dispatchWithFallback) reported. */
function withUsage(booked, answer) {
  const legs = [...(answer.failures || []), ...(answer.ok ? [answer] : [])];
  return booked.map((call) => ({ ...call, usage: legs.find((leg) => leg.provider === call.route.provider)?.usage }));
}

/** Midnight Eastern on the first of the month `now` is in. */
const monthStart = (now = new Date()) => parseETDateTime(`${etDateString(now).slice(0, 7)}-01T00:00`);

module.exports = { capCents, mostCents, spentOn, withUsage, monthStart };
