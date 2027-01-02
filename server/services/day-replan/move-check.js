/**
 * The AI move check on the 4:40 AM day re-plan (owner 2027-01-02, "Yes." to about 3 cents a visit, about $8 a month).
 *
 * The 4:10 run's proofreader (auto-dispatch/proofreader/nightly.js) reads the customer's record before each new hour:
 * same model, same rules, same switch (GATE_AUTO_DISPATCH_PROOFREADER; off = no check, as before). Apply mode only.
 * A day is one plan, so a visit that is not allowed is fixed at its hour and the day is planned again (settlePlan);
 * a visit whose new hour changed in that second plan is asked about again. Nothing unchecked is ever written
 * (assertMovesApproved, in the day's own transaction). A held or unsure answer is kept in day_replan_plans.fixed as
 * codes and a hash, never a customer's words, so the same question is not paid for again the next night.
 */
const moveCheck = require('../auto-dispatch/proofreader/nightly');
const { getAutoDispatchConfig } = require('../auto-dispatch/config');
const { dateOnlyString } = require('../../utils/date-only');

const PLAN_TABLE = 'day_replan_plans';
// The most paid reads one night makes (the busiest night before this re-timed 27 visits); past it a visit stays put.
const MAX_CALLS = 30;
const AT_ONCE = 4;
const KEPT_WHY = { hold: 'kept_hold', unknown: 'kept_unsure' };

const hhmm = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
const keyOf = (id, toMin) => `${id}|${toMin}`;

/** One night's check, or null when the switch is off. `held`: id -> the stored answer. `approved`: id|hour -> what was read. */
function newMoveCheck() {
  const config = getAutoDispatchConfig();
  if (config.proofreaderEnabled !== true) return null;
  return {
    run: {
      config: { proofreaderMaxCalls: MAX_CALLS },
      proofreader: moveCheck.newRunState({ startedAt: Date.now(), deadlineSeconds: config.proofreaderDeadlineSeconds }),
    },
    held: new Map(),
    approved: new Map(),
  };
}

/** The stored answer to the very same question, from an earlier night's plan of this date. A failed read holds the visit. */
async function keptAnswer(conn, service, question) {
  const row = await conn(PLAN_TABLE)
    .where({ service_date: dateOnlyString(service.scheduled_date), mode: 'apply' })
    .whereRaw('fixed @> ?::jsonb', [JSON.stringify([{ id: service.id, check: { question } }])])
    .orderBy('created_at', 'desc')
    .first('fixed');
  const was = ((row && row.fixed) || []).find((f) => String(f.id) === String(service.id))?.check;
  const why = was && KEPT_WHY[was.verdict];
  return why ? { verdict: was.verdict, why, question } : null;
}

async function askOne(conn, check, { service, toMin, dateStr }) {
  const best = { date: dateStr, start_time: hhmm(toMin), end_time: null, technician_id: service.technician_id };
  const answer = await moveCheck.checkMove({ service, best, run: check.run }, { conn, keptAnswer });
  if (answer.allowed) {
    check.approved.set(keyOf(service.id, toMin), { service, recordPrint: answer.recordPrint });
    return;
  }
  const { verdict, why, question } = answer.audit;
  check.held.set(String(service.id), { verdict, why, ...(question ? { question } : {}) });
}

/**
 * The day's plan once every new hour in it is allowed, or a plan that is not written. Each round fixes at least one
 * more visit, so it ends. `worthAsking`: false for a plan the writer would skip anyway, so no read is paid for.
 */
async function settlePlan(conn, check, { plan, dateStr, rows, replan, worthAsking }) {
  const byId = new Map(rows.map((r) => [String(r.id), r]));
  let settled = plan;
  while (!settled.skip && settled.verdict.accepted && worthAsking(settled)) {
    const asks = settled.result.changes.filter((c) => !check.approved.has(keyOf(c.id, c.toMin)));
    const heldBefore = check.held.size;
    while (asks.length) {
      // Never more at once than the night has reads left: each read is counted only once its record is built.
      const left = Math.max(1, MAX_CALLS - check.run.proofreader.calls);
      await Promise.all(asks.splice(0, Math.min(AT_ONCE, left))
        .map((c) => askOne(conn, check, { service: byId.get(String(c.id)), toMin: c.toMin, dateStr })));
    }
    if (check.held.size === heldBefore) return settled;
    settled = await replan();
  }
  return settled;
}

/** The visits that keep their hour: the 4:10 run's holds and tonight's. */
function withHeld(ids, check) {
  return check && check.held.size ? new Set([...(ids || []), ...check.held.keys()]) : ids;
}

/** In the day's transaction, before any write: each new hour was allowed, on a record that still reads the same. */
async function assertMovesApproved(trx, check, { moves, rows }) {
  if (!check) return;
  const refuse = (id, text, why = 'changed_during_check') => Object.assign(new Error(`visit ${id} ${text}`), { code: 'NOT_MOVABLE', why });
  const byId = new Map(rows.map((r) => [String(r.id), r]));
  for (const move of moves) {
    const ok = check.approved.get(keyOf(move.id, move.toStart));
    if (!ok) throw refuse(move.id, 'was not checked at this hour', 'not_checked');
    await moveCheck.assertStillApproved(trx, ok.service, { proofread: true, approvedRecordPrint: ok.recordPrint }, refuse, byId.get(String(move.id)));
  }
}

/** The run's log line: calls/allowed/held/unsure/grouped/held by a person/broke. */
const tallyLine = (check) => moveCheck.tallyOf(check && check.run.proofreader);

module.exports = { MAX_CALLS, tallyLine, newMoveCheck, keptAnswer, settlePlan, withHeld, assertMovesApproved };
