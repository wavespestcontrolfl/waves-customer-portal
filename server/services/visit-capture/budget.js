'use strict';
// What visit reads may cost in a month (GATE_VISIT_CAPTURE): a hard stop. The most a call can cost is booked on its row
// before it is sent, under one lock, so reads that run together can't pass the limit; the real cost replaces it after.
const db = require('../../models/db');
const llmCost = require('../llm-cost');
const { etDateString, parseETDateTime } = require('../../utils/datetime-et');

const TABLE = 'visit_captures';
const DEFAULT_CAP_CENTS = 2500; // $25 (owner 2026-12-29)
const MAX_OUTPUT_TOKENS = 8192;
const TOKENS_A_PICTURE = 1200;
const PROMPT_TOKENS = 12000;
// Hearing up to five minutes of talking, at about a third of a cent a minute.
const SOUND_CENTS = 2;

const capCents = () => {
  const set = Number(process.env.VISIT_CAPTURE_MONTH_CAP_CENTS);
  return process.env.VISIT_CAPTURE_MONTH_CAP_CENTS && Number.isFinite(set) && set >= 0 ? set : DEFAULT_CAP_CENTS;
};

const centsOf = (route, usage, prices) => {
  const usd = llmCost.costUsd(route.provider, usage, llmCost.priceFor(prices, route.model));
  return usd == null ? null : usd * 100;
};

/** The most one call to `route` with this many pictures can cost, or null when its price is not known: it is then not sent. */
async function mostFor(route, pictures) {
  const { map } = await llmCost.loadPrices();
  const input = { input_tokens: PROMPT_TOKENS + pictures * TOKENS_A_PICTURE };
  const costs = ['output_tokens', 'reasoning_tokens'].map((kind) => centsOf(route, { ...input, [kind]: MAX_OUTPUT_TOKENS }, map));
  return costs.includes(null) ? null : Math.max(...costs);
}

// A read counts, whole, in the month it last ran: a video filmed on the 31st may be read, or read again, on the 1st.
async function monthCents(conn, now = new Date()) {
  const start = parseETDateTime(`${etDateString(now).slice(0, 7)}-01T00:00`);
  const { cents } = await conn(TABLE).where('updated_at', '>=', start).sum({ cents: 'cost_cents' }).first();
  return Number(cents) || 0;
}

/** Books `cents` more on the row. False, and nothing booked, when the month has no room for it. */
function book(id, cents, conn = db) {
  if (cents == null) return Promise.resolve(false);
  return conn.transaction(async (trx) => {
    await trx.raw("SELECT pg_advisory_xact_lock(hashtext('visit-capture-budget'))");
    if (await monthCents(trx) + cents > capCents()) return false;
    await trx(TABLE).where({ id }).update({ cost_cents: trx.raw('cost_cents + ?', [cents]), updated_at: trx.fn.now() });
    return true;
  });
}

/** What the calls in `booked` really cost: [{ route, most, usage }]. A call that reported no usage keeps the most. */
async function spentOn(booked) {
  const { map } = await llmCost.loadPrices();
  return booked.reduce((sum, { route, most, usage }) => sum + ((usage && centsOf(route, usage, map)) ?? most), 0);
}

module.exports = { book, mostFor, spentOn, monthCents, capCents, MAX_OUTPUT_TOKENS, SOUND_CENTS };
