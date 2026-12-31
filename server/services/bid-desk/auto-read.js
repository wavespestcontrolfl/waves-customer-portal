'use strict';

/**
 * The portal reads a new bid by itself (GATE_BID_AUTO_READ, dark; owner 2026-12-30: "I for sure think I should read the
 * bids. It's $20 a month."). It is the same read as Draft, so the bid opens with what is missing, the answers and the rules.
 *
 * One bid a run, once per bid, and only one a person has not read: an open bid filed in the last week, not past due, whose
 * words name our trade (trades.js) and that holds a file, or that a person wrote (their email can be the whole request). The most a call can cost is booked on the bid's row before
 * it is sent, so a month never passes its limit; the real cost replaces it after. A read a person taps is not counted here.
 * It sends nothing, sets no price, decides nothing, and starts no quote until a person marks the bid Bid.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { bidAutoReadLive } = require('../../config/feature-gates');
const { anthropicMaxTokens } = require('../llm/anthropic-wire');
const budget = require('../llm-budget');
const { errorTag } = require('../bid-kit-log');
const { MAX_OUTPUT_TOKENS } = require('./draft-reader');
const { tradesOf } = require('./trades');
const draft = require('./draft');

const TABLE = 'bid_drafts';
const DEFAULT_CAP_CENTS = 2000; // $20 (owner 2026-12-30)
const NEW_FOR_MS = 7 * 24 * 60 * 60 * 1000;
// The most a page is billed as: its words (up to 3,000 tokens) and its picture (up to about 4,800). Most pages are far less.
const TOKENS_A_PAGE = 8000;
const PROMPT_TOKENS = 12000;

const capCents = () => budget.capCents('BID_AUTO_READ_MONTH_CAP_CENTS', DEFAULT_CAP_CENTS);

// A read counts, whole, in the month it started.
async function monthCents(conn, now = new Date()) {
  const { cents } = await conn(TABLE).where('auto_read_at', '>=', budget.monthStart(now)).sum({ cents: 'auto_cost_cents' }).first();
  return Number(cents) || 0;
}

/** Books the bid's calls before they are sent and settles them after (draft-reader.js calls it). */
function meterFor(bidId) {
  const booked = [];
  return {
    /** False, and nothing booked, when the month has no room or the model's price is not known: the call is then not sent. */
    async reserve(route, pages) {
      const most = await budget.mostCents(route, { input: PROMPT_TOKENS + pages * TOKENS_A_PAGE, output: anthropicMaxTokens(route.model, MAX_OUTPUT_TOKENS) });
      if (most == null) return false;
      const ok = await db.transaction(async (trx) => {
        await trx.raw("SELECT pg_advisory_xact_lock(hashtext('bid-auto-read-budget'))");
        if (await monthCents(trx) + most > capCents()) return false;
        await trx(TABLE).where({ bid_id: bidId }).update({ auto_cost_cents: trx.raw('auto_cost_cents + ?', [most]) });
        return true;
      });
      if (ok) booked.push({ route, most });
      return ok;
    },
    /** A cost that cannot be worked out stays at the most, and never loses the read. */
    async settle(answer) {
      await budget.spentOn(budget.withUsage(booked, answer))
        .then((cents) => db(TABLE).where({ bid_id: bidId }).update({ auto_cost_cents: cents }))
        .catch((err) => logger.warn(`[bid-auto-read] cost not settled for ${bidId}: ${errorTag(err)}`));
    },
  };
}

// The bids it may read, soonest due first.
async function waitingBids(now) {
  const bids = await db('bid_opportunities as b').leftJoin('emails as e', 'e.id', 'b.first_email_id')
    .whereIn('b.status', ['new', 'bid']).where('b.historical', false)
    .where('b.created_at', '>', new Date(now.getTime() - NEW_FOR_MS))
    .where((q) => q.whereNull('b.due_at').orWhere('b.due_at', '>', now))
    .whereNotExists(db(`${TABLE} as d`).whereRaw('d.bid_id = b.id'))
    .orderByRaw('b.due_at ASC NULLS LAST, b.created_at ASC')
    .select('b.id', 'b.project_title', 'b.package_name', 'e.subject as first_subject');
  return bids.filter((bid) => tradesOf(bid).some((trade) => trade !== 'other'));
}

/** Reads the first waiting bid that has something to read. Answers its id, or null when there is nothing to read. */
async function runBidAutoRead({ now = new Date() } = {}) {
  if (!bidAutoReadLive()) return null;
  for (const { id } of await waitingBids(now)) if (await draft.readByItself(id, meterFor(id))) return id;
  return null;
}

module.exports = { runBidAutoRead, monthCents, meterFor };
