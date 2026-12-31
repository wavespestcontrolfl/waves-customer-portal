'use strict';
// What visit reads may cost in a month (GATE_VISIT_CAPTURE): a hard stop. The most a call can cost is booked on its row
// before it is sent, under one lock, so reads that run together can't pass the limit; the real cost replaces it after.
const db = require('../../models/db');
const shared = require('../llm-budget');

const TABLE = 'visit_captures';
const DEFAULT_CAP_CENTS = 2500; // $25 (owner 2026-12-29)
const MAX_OUTPUT_TOKENS = 8192;
const TOKENS_A_PICTURE = 1200;
const PROMPT_TOKENS = 12000;
// Hearing up to five minutes of talking, at about a third of a cent a minute.
const SOUND_CENTS = 2;

const capCents = () => shared.capCents('VISIT_CAPTURE_MONTH_CAP_CENTS', DEFAULT_CAP_CENTS);

/** The most one call to `route` with this many pictures can cost, or null when its price is not known: it is then not sent. */
const mostFor = (route, pictures) => shared.mostCents(route, { input: PROMPT_TOKENS + pictures * TOKENS_A_PICTURE, output: MAX_OUTPUT_TOKENS });

// A read counts, whole, in the month it last ran: a video filmed on the 31st may be read, or read again, on the 1st.
async function monthCents(conn, now = new Date()) {
  const { cents } = await conn(TABLE).where('updated_at', '>=', shared.monthStart(now)).sum({ cents: 'cost_cents' }).first();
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

module.exports = { book, mostFor, monthCents, capCents, MAX_OUTPUT_TOKENS, SOUND_CENTS };
