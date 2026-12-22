/**
 * Booked lead calls, part 2b (lead-call-text-followup.js). Owner 2026-10-24, wording approved:
 *
 *   15 minutes before: the lead gets "Hi {First}, Adam from Waves here. I'll
 *     call you in about 15 minutes." and the owner gets a bell "Leads — call
 *     {Name} at 10:00 AM".
 *   At the time: Adam's cell rings with the press-1 bridge (the CALL ring's
 *     own placeRing); a missed ring raises its "Missed call request" bell.
 *   8 AM: a night CALL whose time question was never answered raises one
 *     bell, "Leads — call {Name} back". No ring at a time the lead did not pick.
 *
 * Runs every minute (scheduler.js, runExclusive). Each step claims its row
 * with a stamp before its side effect, so an overlapping tick never repeats
 * one. One ring at a time: while another lead ring is still live, the next
 * waits for the following tick. A ring more than 30 minutes late goes to the
 * owner instead. The lead reminder never goes before 8 AM (an 8:00 slot gets
 * the owner bell only).
 */
const db = require('../models/db');
const logger = require('./logger');
const { inRingHours, customerBlocker, resolveAdamPhone } = require('./lead-call-reply-ring');
const { isForwardNumberPaused } = require('./staff-call-ring');
const { etParts, etDateString, formatETTime } = require('../utils/datetime-et');

const REMINDER_LEAD_MS = 15 * 60 * 1000;
const RING_LATE_LIMIT_MS = 30 * 60 * 1000;
// A lead ring still not terminal blocks the next one: a long call keeps Adam
// busy. Two hours bounds a row whose final status never arrived.
const ACTIVE_RING_WINDOW_MS = 2 * 60 * 60 * 1000;
// A ring claim this old never reached placeRing's own claim (that moves the
// booking to done): the process stopped in between, so it is taken again.
const STALE_RING_CLAIM_MS = 5 * 60 * 1000;
const BATCH = 25;
const TERMINAL_CALL_STATUSES = ['completed', 'busy', 'failed', 'no-answer', 'canceled'];
const RETRY_RING_REASONS = new Set(['call_live', 'staff_paused']);

const errCode = (err) => String(err?.code || err?.name || 'error');
const phoneDigits = (phone) => String(phone || '').replace(/\D/g, '').slice(-10);
const adamPhone = () => (typeof resolveAdamPhone === 'function' ? resolveAdamPhone() : (process.env.ADAM_PHONE || '+19415993489'));

function shared() {
  return require('./lead-call-text-followup')._shared;
}

async function loadCustomer(id) {
  return db('customers').where({ id }).whereNull('deleted_at').first();
}

// Stamps `column` on the row iff it is still unset and the row still has
// `state`; true when this tick won the claim.
async function claim(row, column, state, now) {
  const updated = await db('lead_callback_requests').where({ id: row.id, state }).whereNull(column)
    .update({ [column]: now, updated_at: now });
  return updated > 0;
}

function reminderBody(customer) {
  const first = String(customer.first_name || '').trim();
  return `Hi ${first || 'there'}, Adam from Waves here. I'll call you in about 15 minutes.`;
}

// ── 15 minutes before ────────────────────────────────────────────────────
async function sendReminders(now) {
  const { sendFollowup, raiseLeadBell, removeCallbackReminderBlocks } = shared();
  const rows = await db('lead_callback_requests')
    .where({ state: 'scheduled' }).whereNull('reminded_at')
    .where('scheduled_for', '>', now)
    .where('scheduled_for', '<=', new Date(now.getTime() + REMINDER_LEAD_MS))
    .orderBy('scheduled_for').limit(BATCH);
  let sent = 0;
  for (const row of rows) {
    // The lead is read before the claim: a failed read leaves the row as it was.
    const customer = await loadCustomer(row.customer_id);
    if (!customer) continue;
    // A lead who became a customer since booking gets no promise of a call;
    // a customer who booked it answering our current-customer quote text does.
    if (await customerBlocker({ customer, digits: phoneDigits(row.phone), asOf: row.created_at })) {
      await db('lead_callback_requests').where({ id: row.id, state: 'scheduled' }).update({ state: 'cancelled', updated_at: now });
      await removeCallbackReminderBlocks([row.id]);
      continue;
    }
    const adamPaused = await isForwardNumberPaused(adamPhone(), db);
    if (!(await claim(row, 'reminded_at', 'scheduled', now))) continue;
    const time = formatETTime(new Date(row.scheduled_for));
    const rung = await raiseLeadBell({
      customer, leadId: row.lead_id, requestId: row.id, key: 'lead-callback-reminder',
      bannerKind: 'lead_callback_reminder',
      actions: [(who) => `call ${who} at ${time}`, (who) => `call ${who}`],
      why: adamPaused
        ? 'Booked call in 15 minutes; your incoming call ring is paused, so no reminder text went out.'
        : `Booked call in 15 minutes; your cell rings at ${time} with press 1.`,
    });
    if (!rung) {
      // The owner bell never landed: the next tick tries both again.
      await db('lead_callback_requests').where({ id: row.id, state: 'scheduled' }).update({ reminded_at: null, updated_at: now });
      continue;
    }
    if (!adamPaused && etParts(now).hour >= 8) {
      await sendFollowup({ customer, phone: row.phone, body: reminderBody(customer), kind: 'call_reminder', requestId: row.id, requireState: 'scheduled' });
    }
    sent += 1;
  }
  return sent;
}

// A ring row that never got a CallSid within 5 minutes never rang: the
// process stopped between the claim and the Twilio request (either ring
// path), or a refusal's bell never landed. It closes as failed with its
// "Missed call request" bell, tried each tick until the bell is written.
async function settleStrandedRings(now) {
  const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
  const { LEAD_CALL_REPLY_RING_SOURCE, settleUnstartedRing } = require('./lead-call-reply-ring');
  const rows = await db('call_log')
    .where({ source: LEAD_CALL_REPLY_RING_SOURCE, direction: 'outbound' })
    // 'failed' too: a settle whose bell never landed released its claim and
    // is tried again here until the bell is written.
    .whereIn('status', ['initiated', 'failed'])
    .whereRaw("NOT jsonb_exists(COALESCE(metadata, '{}'::jsonb), 'missed_bell_at')")
    .whereRaw("NOT jsonb_exists(COALESCE(metadata, '{}'::jsonb), 'virginia_fallback_at')")
    .whereRaw("NOT jsonb_exists(COALESCE(metadata, '{}'::jsonb), 'text_superseded_at')")
    .whereRaw("NOT jsonb_exists(COALESCE(metadata, '{}'::jsonb), 'competing_call_superseded_at')")
    .modify((q) => whereNotSandboxCall(q))
    .whereNull('twilio_call_sid')
    .where('created_at', '<', new Date(now.getTime() - STALE_RING_CLAIM_MS))
    .where('created_at', '>', new Date(now.getTime() - 24 * 60 * 60 * 1000))
    .orderBy('created_at').limit(BATCH)
    .select('id');
  let settled = 0;
  for (const row of rows) {
    if (await settleUnstartedRing(row.id)) settled += 1;
  }
  return settled;
}

// ── At the booked time ───────────────────────────────────────────────────
// Adam's cell takes one lead ring at a time.
async function ringIsLive(now) {
  const { LEAD_CALL_REPLY_RING_SOURCE } = require('./lead-call-reply-ring');
  const live = await db('call_log')
    .where({ source: LEAD_CALL_REPLY_RING_SOURCE, direction: 'outbound' })
    .whereNotIn('status', TERMINAL_CALL_STATUSES)
    .where('created_at', '>', new Date(now.getTime() - ACTIVE_RING_WINDOW_MS))
    .first('id');
  return !!live;
}

// Runs under placeRing's per-phone lock, for one booked request. The request
// row is locked and moved to done in the same transaction that claims the
// ring, so a TEXT that cancels it either lands first (no ring) or finds it
// done (the ring already started). Never a cancelled call that rings.
function bookedRingBlocker(requestId) {
  return async ({ customer, digits, now }, conn) => {
    const request = await conn('lead_callback_requests').where({ id: requestId }).forUpdate().first('state', 'created_at');
    if (request?.state !== 'scheduled') return 'request_changed';
    if (await customerBlocker({ customer, digits, asOf: request.created_at }, conn)) {
      await conn('lead_callback_requests').where({ id: requestId }).update({ state: 'cancelled', updated_at: now });
      return 'existing_customer';
    }
    // A call still live to them waits for the next tick; a finished attempt
    // (failed, busy, no answer) changes nothing: the booked ring still goes.
    const live = await conn('call_log')
      .where({ direction: 'outbound' })
      .whereNotIn('status', TERMINAL_CALL_STATUSES)
      // Any call, any source, still live to them: a long staff call keeps
      // the booked ring waiting (the same 2 h bound as a live lead ring).
      .where('created_at', '>=', new Date(now.getTime() - ACTIVE_RING_WINDOW_MS))
      .where(function toThisPhone() {
        this.whereRaw("RIGHT(regexp_replace(COALESCE(to_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [digits])
          .orWhereRaw("RIGHT(regexp_replace(COALESCE(metadata->>'leadPhone', ''), '[^0-9]', '', 'g'), 10) = ?", [digits]);
      })
      .first('id');
    if (live) return 'call_live';
    await conn('lead_callback_requests').where({ id: requestId }).update({ state: 'done', updated_at: now });
    return null;
  };
}

// Puts a claimed booking back so the next tick takes it again.
async function releaseRingClaim(id, fromState, now) {
  await db('lead_callback_requests').where({ id, state: fromState })
    .update({ state: 'scheduled', ring_claimed_at: null, updated_at: now });
}

async function recordRingOutcome(row, result, now, removeCallbackReminderBlocks) {
  if (result?.reason === 'existing_customer') {
    await removeCallbackReminderBlocks([row.id]);
    return false;
  }
  if (RETRY_RING_REASONS.has(result.reason)) {
    await releaseRingClaim(row.id, 'scheduled', now);
    return false;
  }
  if (result.callLogId) {
    await db('lead_callback_requests').where({ id: row.id }).update({ ring_call_log_id: result.callLogId, updated_at: now });
  }
  return Boolean(result.rang);
}

async function ringDue(now) {
  const { raiseLeadBell, removeCallbackReminderBlocks } = shared();
  const { placeRing } = require('./lead-call-reply-ring');
  const stale = new Date(now.getTime() - STALE_RING_CLAIM_MS);
  const unclaimed = (q) => q.whereNull('ring_claimed_at').orWhere('ring_claimed_at', '<', stale);
  const rows = await db('lead_callback_requests')
    .where({ state: 'scheduled' }).where(unclaimed)
    .where('scheduled_for', '<=', now)
    .orderBy('scheduled_for').limit(BATCH);
  let rang = 0;
  for (const row of rows) {
    const time = formatETTime(new Date(row.scheduled_for));
    const late = now.getTime() - new Date(row.scheduled_for).getTime() > RING_LATE_LIMIT_MS;
    // Calls ring 8 AM-8 PM only: a slot delayed past 8 PM is the owner's.
    const handOff = late || !inRingHours(now);
    if (!handOff && await ringIsLive(now)) break; // the next tick rings it
    const won = await db('lead_callback_requests').where({ id: row.id, state: 'scheduled' }).where(unclaimed)
      .update({ ring_claimed_at: now, updated_at: now });
    if (!won) continue;
    try {
      const customer = await loadCustomer(row.customer_id);
      if (!customer) {
        await db('lead_callback_requests').where({ id: row.id }).update({ state: 'cancelled', updated_at: now });
        await removeCallbackReminderBlocks([row.id]);
        continue;
      }
      if (handOff) {
        const moved = await db('lead_callback_requests').where({ id: row.id, state: 'scheduled' }).update({ state: 'needs_owner', updated_at: now });
        const rung = moved && await raiseLeadBell({ customer, leadId: row.lead_id, requestId: row.id, why: `Booked for ${time}; the ring could not start in time.` });
        // A bell that never landed: back to scheduled, and the next tick tries again.
        if (moved && !rung) await releaseRingClaim(row.id, 'needs_owner', now);
        continue;
      }
      const result = await placeRing({ customer, fromPhone: row.phone, now, blocker: bookedRingBlocker(row.id) });
      if (await recordRingOutcome(row, result, now, removeCallbackReminderBlocks)) rang += 1;
    } catch (err) {
      // Nothing rang (placeRing throws only before any call exists): free the
      // claim so the next tick tries again, or hands the call off once late.
      logger.error(`[lead-callback-scheduler] ring step failed for request ${row.id} (${errCode(err)})`);
      await releaseRingClaim(row.id, 'scheduled', now)
        .catch((releaseErr) => logger.warn(`[lead-callback-scheduler] ring claim release failed for ${row.id} (${errCode(releaseErr)})`));
    }
  }
  return rang;
}

// ── 8 AM: the time question was never answered ───────────────────────────
async function noAnswerBells(now) {
  if (etParts(now).hour < 8) return 0;
  const { raiseLeadBell } = shared();
  const rows = await db('lead_callback_requests')
    .where({ state: 'asked', kind: 'call_request' })
    .whereNull('answer_text').whereNull('no_answer_at')
    .where('target_date', '<=', etDateString(now))
    .whereRaw("COALESCE(send_outcome, '') <> 'not_sent'")
    .orderBy('created_at').limit(BATCH);
  let rung = 0;
  for (const row of rows) {
    // One statement: still asked AND still unanswered, so an answer that
    // lands at 8 AM keeps its booking.
    // The lead is read first: a failed read leaves the row as it was.
    const customer = await loadCustomer(row.customer_id);
    if (!customer) continue;
    const moved = await db('lead_callback_requests').where({ id: row.id, state: 'asked' })
      .whereNull('answer_text').whereNull('no_answer_at')
      .update({ state: 'needs_owner', no_answer_at: now, updated_at: now });
    if (!moved) continue;
    const settled = await raiseLeadBell({ customer, leadId: row.lead_id, requestId: row.id, why: 'Asked for a call after hours and never sent a time.' });
    if (!settled) {
      // A bell that never landed: back to asked, and the next tick tries again.
      await db('lead_callback_requests').where({ id: row.id, state: 'needs_owner' })
        .update({ state: 'asked', no_answer_at: null, updated_at: now });
      continue;
    }
    rung += 1;
  }
  return rung;
}

// The website quote tool's waiting texts (GATE_WIZARD_PRICE_TEXT_SINCE; off = nothing read).
const quoteTexts = (now) => require('./wizard-price-text').processWizardTexts(now);

/**
 * One scheduler tick. Each step runs on its own, so one failing step never
 * stops the others. Returns the counts. After every step has run, it throws
 * when any step failed, so job_health records the tick as failed.
 */
// The first text after a website quote form (GATE_FORM_FIRST_TEXT_SINCE; off = nothing read).
const formFirstTexts = (now) => require('./form-first-text').processFormFirstTexts(now);

async function runLeadCallbackTick({ now = new Date() } = {}) {
  const out = {};
  const failed = [];
  for (const [name, step] of [['reminded', sendReminders], ['rang', ringDue], ['stranded', settleStrandedRings], ['noAnswer', noAnswerBells], ['quoteTexts', quoteTexts], ['formTexts', formFirstTexts]]) {
    try {
      out[name] = await step(now);
    } catch (err) {
      logger.error(`[lead-callback-scheduler] ${name} step failed (${errCode(err)})`);
      out[name] = 'error';
      failed.push(name);
    }
  }
  if (failed.length > 0) throw new Error(`lead-callback-scheduler: ${failed.length} step(s) failed (${failed.join(', ')})`);
  return out;
}

module.exports = {
  runLeadCallbackTick,
  _test: { reminderBody, bookedRingBlocker, phoneDigits },
};
