'use strict';

/**
 * One 72-hour and one 24-hour reminder for a customer's whole DAY (GATE_DAY_REMINDER_FIRST_STOP, owner 2026-12-24
 * "yes, build it"): one customer_id with 2+ visits on one ET day, at several homes or at one, whoever the technicians
 * are, gets the standard reminder about the FIRST stop. The appointment page it links to lists the day
 * (day-visits.js). Never across customer_id.
 *
 *  - The first stop goes through the ordinary per-visit send (same templates, text and email legs, fences). This module
 *    only decides which visit speaks, which ones wait for it, and what is closed after its TEXT was accepted.
 *  - A home that is quiet only by default may speak first when another visit that day has the reminder on. A toggle the
 *    customer turned off (on the home or on their own row) always wins, and a day where every home is quiet stays silent.
 *  - Quiet homes that do not speak keep their own rules everywhere: nothing is sent about them, nothing is closed for
 *    them, and every other reader of "will the 24-hour reminder go out" gets the same answer as before.
 *  - A visit that must speak for itself is never covered: a card-on-file fee notice, "we booked it for you", a number the
 *    caller disowned, a visit now at another hour than the customer was told, a grouped stop, an email or app reminder.
 *  - The text and its email say how many services it stands for, and when the first arrival is, in place of the first
 *    stop's service (owner 2026-12-28 "Yes.").
 *  - Only an account whose links reach the holder alone (linkReachesOnlyAccountHolder): the page opens with no sign-in.
 *    Everyone else keeps today's texts, the list text (same-day-reminder-digest.js) included.
 *  - Anything unreadable, a page link that is not in the rendered text, or a text that was not accepted: each visit is
 *    judged alone, as before. Over-notify, never silence.
 */
const db = require('../models/db');
const logger = require('./logger');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { RETAINED_HISTORY_STATUSES } = require('./visit-context/statuses');
const { countedServices } = require('./service-phrase');
const { sameReminderBucketExpr } = require('./same-slot-visits');
const { live, loadDayVisits, dayMayBeListed, toldToCustomer } = require('./day-visits');

const HOUR = 3600000;
// dueHours: the scan's own bands. releaseHours: a first stop still held this close to its visit no longer holds the others.
const TIERS = {
  '24h': { purpose: 'appointment_reminder_24h', sent: 'reminder_24h_sent', dueHours: 24.25, releaseHours: 22.25 },
  '72h': { purpose: 'appointment_reminder_72h', sent: 'reminder_72h_sent', dueHours: 72.25, releaseHours: 70.25 },
};
const TEXT_CHANNELS = ['sms', 'both'];
const HOLD_CODES = ['QUIET_HOURS_HOLD', 'MOVE_HOLD', 'PUSH_IN_FLIGHT', 'REMINDER_PREFERENCES_HOLD'];

const digest = () => require('./same-day-reminder-digest');
const hoursUntil = (m, now) => (m.apptTime.getTime() - now.getTime()) / HOUR;
const planKey = (plan) => plan && [plan.phone, plan.count, ...[plan.lead, ...plan.covered].map((m) => `${m.r.id}@${m.apptTime.getTime()}@${Boolean(m.dayOnly)}@${m.prefs.channel}`)].join('|');

// The visit's reminder settings, when a text would really carry this tier's reminder; else null.
async function textPrefs(r, tier, helpers, lend = null) {
  const prefs = await helpers.getReminderPrefs(r.customer_id, { scheduledServiceId: r.scheduled_service_id, lend });
  if (prefs.unavailable) throw new Error('notification preferences unreadable');
  if (!(tier === '72h' ? prefs.serviceReminder72h : helpers.reminder24hWillSend(prefs))) return null;
  const channel = tier === '72h'
    ? await helpers.resolve72hChannel(prefs.reminder72hChannel, r.scheduled_service_id, { explicitChoice: prefs.reminder72hChannelExplicit, emailEnabled: prefs.emailEnabled })
    : helpers.resolve24hChannelForPrefs(prefs);
  return prefs.smsEnabled && TEXT_CHANNELS.includes(channel) && prefs.raw?.appointment_notify_primary !== false ? { ...prefs, channel } : null;
}

// One visit's part in the day, or null when it keeps its own path. `on`: its own rules send this reminder.
async function memberOf({ r, apptTime }, tier, helpers) {
  if (tier === '72h' && apptTime.getTime() - new Date(r.created_at).getTime() < 72 * HOUR) return null;
  if (!(await digest().loadLiveServiceForDigest(r.scheduled_service_id, r.customer_id, tier, helpers))) return null;
  if (await helpers.callbackNumberHoldActiveForVisit({ scheduledServiceId: r.scheduled_service_id })) return null;
  const own = await textPrefs(r, tier, helpers);
  const prefs = own || await textPrefs(r, tier, helpers, tier);
  return prefs && { r, apptTime, prefs, on: Boolean(own) };
}

// The visits the first stop's text may stand for: on by their own rules, no notice of their own, still at the hour told.
async function coveredBy(lead, members, tier, now, helpers) {
  const others = members.filter((m) => m !== lead && m.on);
  if (!others.length) return [];
  const told = await require('./auto-dispatch/told-visits').resolvePromises(db, others.map((m) => m.r.scheduled_service_id), now);
  const covered = [];
  for (const m of others) {
    const start = told.get(m.r.scheduled_service_id)?.start_at;
    if (start && new Date(start).getTime() !== m.apptTime.getTime()) continue;
    if (await helpers.heldCardForScheduledService(m.r.scheduled_service_id)) continue;
    m.dayOnly = tier === '72h' && await helpers.dayOnlyForSend({ id: m.r.scheduled_service_id, startAt: m.apptTime, reminder24hEnabled: helpers.reminder24hWillSend(m.prefs) });
    covered.push(m);
  }
  return covered;
}

// 'send' | 'wait' (the text window opens before the visit day) | null (not due, or too late in the evening: own rules).
function timing(tier, lead, now, helpers) {
  if (hoursUntil(lead, now) > TIERS[tier].dueHours) return null;
  if (!helpers.reminderSendWindowHold('sms', { smsEnabled: true })) return 'send';
  const opens = etDateString(require('./messaging/send-window').nextSendWindowOpenET(now));
  return tier === '72h' || opens < etDateString(lead.apptTime) ? 'wait' : null;
}

// How many of the page's visits the text stands for: the first stop, those it covers, and the visits saved under one of their
// reminders (same home, technician and hour), which theirs has always spoken for. A visit reminded on its own, one saved
// under a quiet home's reminder, and a placeholder with no hour yet (windows_preclosed) do not count.
async function spokenFor(listed, lead, covered) {
  if (!covered.length) return 1;
  const spoken = [lead, ...covered].map((m) => m.r.id);
  const saved = await db('appointment_reminders as own').join('scheduled_services as me', 'me.id', 'own.scheduled_service_id')
    .join('appointment_reminders as rider', function sameHour() { this.on('rider.customer_id', '=', 'own.customer_id').andOn('rider.appointment_time', '=', 'own.appointment_time'); })
    .join('scheduled_services as ss', 'ss.id', 'rider.scheduled_service_id')
    .whereIn('own.id', spoken).whereIn('ss.id', listed.map((v) => v.id))
    .where({ 'rider.suppressed_by_sibling': true, 'rider.windows_preclosed': false, 'rider.cancelled': false })
    .whereRaw(sameReminderBucketExpr('me', 'ss')).distinct('ss.id');
  return spoken.length + saved.length;
}

/** One customer's day for one tier: { tier, day, lead, covered, state, link }, or null when each visit is judged alone. */
async function planDay({ tier, entries, now, helpers }) {
  if (entries.length < 2) return null;
  const { r: { customer_id: customerId }, apptTime } = entries[0];
  const { customer } = await helpers.getCustomerAndTech(customerId, null);
  if (!customer || String(customer.line_type || '').toLowerCase() === 'landline') return null;
  const day = etDateString(apptTime);
  const visits = await loadDayVisits(db, customerId, day);
  if (!dayMayBeListed(customer, visits)) return null;
  // What the page lists, in its order: two visits at one hour go by the route, so text and page name the same first stop.
  const listed = visits.filter(toldToCustomer);
  const place = (e) => listed.findIndex((v) => String(v.id) === String(e.r.scheduled_service_id));
  const members = [];
  for (const entry of entries.filter((e) => place(e) >= 0).sort((a, b) => a.apptTime - b.apptTime || place(a) - place(b))) {
    const member = await memberOf(entry, tier, helpers);
    if (member) members.push(member);
  }
  const [lead] = members;
  if (members.length < 2) return null;
  const covered = await coveredBy(lead, members, tier, now, helpers);
  if (!lead.on && !covered.length) return null;
  const state = timing(tier, lead, now, helpers);
  if (!state) return null;
  const link = state === 'send' ? await helpers.buildAppointmentLink(lead.r.scheduled_service_id, { customerId, day }) : null;
  if (link && !link.url) return null;
  const count = await spokenFor(listed, lead, covered);
  return { tier, day, customerId, phone: customer.phone, lead, covered, count, state, link };
}

// Is the plan still true, read fresh at the send? Same first stop, same covered visits, same hours, promises and channels, same phone number for the
// signed link. Read from all the customer's rows, so a visit added to the day since then counts too.
async function stillHolds(plan, now, helpers) {
  try {
    const rows = await db('appointment_reminders').where({ customer_id: plan.customerId, cancelled: false, confirmation_sent: true, windows_preclosed: false })
      .whereNotIn('id', plan.elsewhere)
      .where((q) => q.whereNull('move_hold_until').orWhere('move_hold_until', '<', now));
    const entries = digest().groupCandidatesByCustomerDay(rows, plan.tier, now, etDateString(addETDays(now, 1)), helpers.holdFreshCallBookedRow)
      .get(`${plan.customerId}|${plan.day}`) || [];
    return planKey(await planDay({ tier: plan.tier, entries, now, helpers })) === planKey(plan);
  } catch (err) {
    logger.warn(`[reminder-day] ${plan.tier} plan recheck failed for customer ${plan.customerId}: ${err.message}`);
    return false;
  }
}

// Closes one covered row at its unchanged hour. `coveredAt` is on the message's audit row too: reopenLostDays undoes exactly
// these closes. A 24-hour text about tomorrow also ends a 72-hour reminder still owed for tomorrow. People named for that one
// visit still hear about it, as they do after the list text: before the close, so a crash in between tells them on the next
// pass (each at most once per visit and hour). Not when it moved meanwhile: its own reminder, at the new hour, tells them.
async function closeCovered(tier, { r, dayOnly }, coveredAt, servedPhones, helpers) {
  const { sent } = TIERS[tier];
  const open = () => db('appointment_reminders').where({ id: r.id, customer_id: r.customer_id, [sent]: false, appointment_time: r.appointment_time });
  await helpers.dispatchVisitOnlyLeg({ kind: tier, customerId: r.customer_id, scheduledServiceId: r.scheduled_service_id, dayOnly, servedPhones: [...servedPhones],
    stillOwnsClaim: async () => Boolean(await open().first('id')) });
  await open().update({ [sent]: true, [`${sent}_at`]: coveredAt, ...(tier === '24h' ? { reminder_72h_sent: true } : {}) });
}

// What a visit that speaks for itself alone gets from leadOf: nothing lent, nothing stamped, nothing to close.
const ALONE = { lend: null, link: null, pageLine: null, label: (own) => own, window: (own) => own, coveredIds: [], stillHolds: async () => true, preDispatchCheck: null, stamp: () => {}, settle: async () => {} };

// A text a phone company really took: a muted template or a gated send is also reported as sent, with no message id.
const REAL_TEXT = "provider_message_id ~ '^(SM|MM)'";

async function auditRowExists(plan) {
  try {
    return Boolean(await db('messaging_audit_log').where({ appointment_id: String(plan.lead.r.scheduled_service_id), purpose: TIERS[plan.tier].purpose })
      .whereNotNull('sent_at').whereRaw(REAL_TEXT).whereRaw("metadata->'day_reminder'->>'covered_at' = ?", [plan.coveredAt.toISOString()]).first('id'));
  } catch (err) {
    logger.error(`[reminder-day] ${plan.tier} audit row unreadable for customer ${plan.customerId}: ${err.message}`);
    return false;
  }
}

// A crash between a day's text and its closes left covered rows open: close them from the latest text that named the visit at
// this hour, with that text's own close time, so reopenLostDays still finds them. Answers the ids closed.
async function repairDelivered(tier, groups, now, helpers) {
  const closed = new Set();
  const entries = [...groups.values()].flat();
  const texts = await db('messaging_audit_log').whereIn('customer_id', entries.map((e) => e.r.customer_id)).where({ purpose: TIERS[tier].purpose })
    .where('sent_at', '>=', new Date(now.getTime() - 5 * 24 * HOUR)).whereRaw(REAL_TEXT)
    .whereRaw("jsonb_exists(metadata, 'day_reminder') AND jsonb_exists(metadata, 'digest_members')").orderBy('sent_at', 'desc').select('customer_id', 'sent_at', 'metadata');
  for (const { r, apptTime } of entries) {
    const memberIn = (text) => text.metadata.digest_members.find((m) => m.scheduled_service_id === r.scheduled_service_id && Number(m.rendered_slot_ms ?? m.guard_slot_ms) === apptTime.getTime());
    const text = texts.find((t) => t.customer_id === r.customer_id && new Date(t.sent_at).getTime() >= digest().reminderFloorMs(r) && memberIn(t));
    if (!text) continue;
    const { customer } = await helpers.getCustomerAndTech(r.customer_id, null);
    await closeCovered(tier, { r, dayOnly: memberIn(text).promise_level === 'day' }, new Date(text.metadata.day_reminder.covered_at), [customer?.phone].filter(Boolean), helpers);
    closed.add(r.id);
  }
  for (const [key, list] of groups) groups.set(key, list.filter((e) => !closed.has(e.r.id)));
  return closed;
}

/** What the scan asks about one reminder row. A row with no plan answers as if this module did not exist. */
class DayPlans {
  constructor(now, helpers) {
    // closed: rows a day text already covered, left open by a crash and closed at the start of this pass.
    Object.assign(this, { now, helpers, plans: [], byRow: new Map(), closed: new Set() });
  }

  add(plan) {
    // elsewhere: rows another plan already speaks for.
    Object.assign(plan, { elsewhere: [...this.byRow.keys()], coveredAt: new Date(), outcome: null });
    this.plans.push(plan);
    for (const m of [plan.lead, ...plan.covered]) this.byRow.set(m.r.id, plan);
  }

  /** The scan's rows with each first stop ahead of the visits it speaks for. */
  order(rows) {
    const isLead = (r) => this.byRow.get(r.id)?.lead.r.id === r.id;
    return this.plans.length ? [...rows.filter(isLead), ...rows.filter((r) => !isLead(r))] : rows;
  }

  /** Leave this row alone in this pass: the day waits for the text window, or its first stop was sent or is held. */
  skips(r) {
    if (this.closed.has(r.id)) return true;
    const plan = this.byRow.get(r.id);
    if (!plan) return false;
    return plan.state === 'wait' || (plan.lead.r.id !== r.id && ['sent', 'held'].includes(plan.outcome));
  }

  /** The rows still to judge, asked one by one: what a first stop's send came to decides about the visits after it. */
  * due(rows) {
    for (const r of rows) if (!this.skips(r)) yield r;
  }

  /** The plan this row speaks for in this tier, or ALONE. */
  leadOf(r, tier) {
    const plan = this.byRow.get(r.id);
    if (plan?.lead.r.id !== r.id || plan.tier !== tier) return ALONE;
    return {
      lend: plan.lead.on ? null : tier,
      link: plan.link,
      pageLine: plan.link.line,
      // A text that speaks for one visit names it, as any reminder does.
      label: (own) => (plan.count > 1 ? countedServices(plan.count) : own),
      window: (own) => (plan.count > 1 ? own.replace(/^between (.+) and (.+)$/, 'first arrival $1-$2') : own),
      coveredIds: plan.covered.map((m) => m.r.scheduled_service_id),
      stillHolds: () => stillHolds(plan, this.now, this.helpers),
      // Asked once more at the handoff to the phone company: the day may change while the text is written.
      preDispatchCheck: async () => (await stillHolds(plan, this.now, this.helpers) ? { ok: true }
        : { ok: false, code: 'REMINDER_PREFERENCES_HOLD', reason: 'The day changed before the provider handoff' }),
      stamp: (meta, body) => this.stamp(plan, meta, body),
      settle: (smsOutcome, reached) => this.settle(plan, smsOutcome, reached),
    };
  }

  // Adds the audit fields of the rendered text to its message metadata. Nothing when an edited template dropped the page
  // link: then it covers nothing. The rendered text has no "https://" on its links (messaging/sms-link-policy.js).
  // `meta` already says whether the text promised only the day (noteDayRender): the first stop's member row says the same.
  stamp(plan, meta, body) {
    if (!body?.includes(plan.link.url.replace(/^https?:\/\//i, ''))) return;
    Object.assign(meta, { day_reminder: { day: plan.day, covered_at: plan.coveredAt.toISOString() } }, plan.lead.on ? {} : { reminder_lent: plan.tier });
    if (!plan.covered.length) return;
    const lead = { ...plan.lead, dayOnly: meta.promise_level === 'day' };
    const { digest_members: members, digest_service_ids: ids } = digest().buildDigestAuditMeta(plan.tier, [lead, ...plan.covered]);
    Object.assign(meta, { digest_members: members, digest_service_ids: ids, linked_scheduled_service_ids: ids });
  }

  // The covered visits are closed only on an accepted text whose stamped audit row was really written: repair, bounce recovery and
  // the give-back below all work from that row. Without it each visit gets its own reminder.
  async settle(plan, smsOutcome, reached) {
    const served = smsOutcome.servedPhones || [];
    if (served.length && await auditRowExists(plan)) {
      plan.outcome = 'sent';
      try {
        for (const m of plan.covered) await closeCovered(plan.tier, m, plan.coveredAt, served, this.helpers);
      } catch (err) {
        // The text is out. The next scan closes the rest from its audit row (repairDelivered).
        logger.error(`[reminder-day] ${plan.tier} covered rows not all closed for customer ${plan.customerId}: ${err.message}`);
      }
      return;
    }
    const held = !reached && HOLD_CODES.includes(smsOutcome.blockedCode);
    plan.outcome = held && hoursUntil(plan.lead, this.now) > TIERS[plan.tier].releaseHours ? 'held' : 'alone';
  }
}

/** The scan's pre-pass. Gate off: no read, no plan. */
async function planReminderDays(rows, now, helpers) {
  const plans = new DayPlans(now, helpers);
  if (!live() || !rows.length) return plans;
  const tomorrow = etDateString(addETDays(now, 1));
  for (const tier of Object.keys(TIERS)) {
    const groups = digest().groupCandidatesByCustomerDay(rows.filter((r) => !plans.byRow.has(r.id)), tier, now, tomorrow, helpers.holdFreshCallBookedRow);
    const repaired = await repairDelivered(tier, groups, now, helpers)
      .catch((err) => { logger.warn(`[reminder-day] ${tier} repair of already delivered days skipped: ${err.message}`); return []; });
    repaired.forEach((id) => plans.closed.add(id));
    for (const [key, entries] of groups) {
      const plan = await planDay({ tier, entries, now, helpers }).catch((err) => {
        logger.warn(`[reminder-day] ${tier} day ${key} not planned, each visit is judged alone: ${err.message}`);
      });
      if (plan) plans.add(plan);
    }
  }
  return plans;
}

// The phone company reported a moved text back as not delivered (twilio-webhook.js keeps that on sms_log). A reminder that bounces
// has its own recovery (same-day-reminder-digest.js).
const BOUNCED_MOVE = `(jsonb_exists(a.metadata, 'day_move') AND EXISTS (
  SELECT 1 FROM sms_log l WHERE l.twilio_sid = a.provider_message_id AND l.status IN ('failed', 'undelivered'))) as bounced`;

async function dayStillListed({ customer_id: customerId, told_customer_id: toldCustomerId, day }) {
  // The first stop went to another account: the link was for that customer's day alone.
  return customerId === toldCustomerId && dayMayBeListed(await db('customers').where({ id: customerId }).first(), await loadDayVisits(db, customerId, day));
}

// Gives the visits one text stood for (`rows`: the closes it made) their reminder of this tier back. The visit the text went
// out on keeps its own, unless the text never arrived.
async function reopen(tier, rows, text, { now, past72h }) {
  const { sent } = TIERS[tier];
  const query = rows(db('appointment_reminders').where({ cancelled: false, suppressed_by_sibling: false, windows_preclosed: false, [sent]: true })
    .whereIn('scheduled_service_id', text.metadata.digest_service_ids.filter((id) => (text.bounced || id !== text.appointment_id) && !(tier === '72h' && past72h.has(`${id}@${dayToldBy(text)}`)))));
  if (tier === '72h') query.where('appointment_time', '>', new Date(now.getTime() + 24.25 * HOUR));
  else query.whereRaw("(appointment_time AT TIME ZONE 'America/New_York')::date = ?::date", [etDateString(addETDays(now, 1))]);
  // updated_at moves past the text's sent_at, so the crash repair does not close them again.
  const reopened = await query.update({ [sent]: false, [`${sent}_at`]: null, updated_at: new Date() });
  if (reopened) logger.info(`[reminder-day] ${tier}: the first stop left the day, its page lists it no more, its text bounced, or the gate is off: ${reopened} reminder(s) reopened`);
}

// A moved text about several stops (customer-day-move.js) closed the reminders it came inside of: reminder flags set by the
// route's sync within CLOSED_WITHIN of the send, at the hour the text gave. Read only once that text is SETTLED old, so a
// reminder sent after a reopen is never inside that span and nothing is reopened twice.
const CLOSED_WITHIN = 3 * 60000;
const SETTLED = 5 * 60000;
const dayToldBy = (text) => (text.metadata.day_reminder || text.metadata.day_move).day;

// The closes one text made, by tier: [{ tier, rows: (query) => query }].
function closesOf(text) {
  if (text.metadata.day_reminder) {
    const [tier, { sent }] = Object.entries(TIERS).find(([, t]) => t.purpose === text.purpose);
    return [{ tier, rows: (query) => query.where(`${sent}_at`, new Date(text.metadata.day_reminder.covered_at)) }];
  }
  const at = new Date(text.sent_at).getTime();
  // Each visit at the hour the text gave it: one moved since has a notice of its own.
  const told = (query) => text.metadata.digest_members.forEach((m) => query
    .orWhere({ scheduled_service_id: m.scheduled_service_id, appointment_time: new Date(Number(m.rendered_slot_ms ?? m.guard_slot_ms)) }));
  return Object.entries(TIERS).map(([tier, { sent }]) => ({
    tier, rows: (query) => query.where(told).whereBetween(`${sent}_at`, [new Date(at - 60000), new Date(at + CLOSED_WITHIN)]),
  }));
}

/**
 * Before the scan reads its rows: a first stop that left the day after its text, or a day its page may no longer list (a
 * service contact, a payer or a grouped stop came since; or a moved text that bounced; or the gate was switched off, which closes the list), gives the visits it stood for their reminder back, once (only
 * closes made by that text, a reminder's or a moved text's). Never throws. Gate off: nothing.
 */
async function reopenLostDays(now) {
  try {
    const told = await db('messaging_audit_log as a').join('scheduled_services as s', db.raw('s.id::text'), 'a.appointment_id')
      .where((q) => q.where((reminder) => reminder.whereIn('a.purpose', Object.values(TIERS).map((t) => t.purpose)).whereRaw("jsonb_exists(a.metadata, 'day_reminder')"))
        .orWhere((moved) => moved.where('a.purpose', 'appointment').where('a.sent_at', '<=', new Date(now.getTime() - SETTLED)).whereRaw("jsonb_exists(a.metadata, 'day_move')")))
      .where('a.sent_at', '>=', new Date(now.getTime() - 5 * 24 * HOUR)).whereRaw(REAL_TEXT)
      .whereRaw("jsonb_exists(a.metadata, 'digest_members')")
      .select('a.purpose', 'a.appointment_id', 'a.metadata', 'a.sent_at', 'a.customer_id as told_customer_id', 's.customer_id', 's.status', db.raw("to_char(s.scheduled_date, 'YYYY-MM-DD') as day"), db.raw(BOUNCED_MOVE));
    // A visit a 24-hour text stood for is past its 72-hour reminder: only the 24-hour one comes back.
    const past72h = new Set(told.filter((t) => t.purpose === TIERS['24h'].purpose).flatMap((t) => t.metadata.digest_service_ids.map((id) => `${id}@${dayToldBy(t)}`)));
    for (const row of told) {
      if (live() && !row.bounced && !RETAINED_HISTORY_STATUSES.includes(row.status) && row.day === dayToldBy(row) && await dayStillListed(row)) continue;
      for (const { tier, rows } of closesOf(row)) await reopen(tier, rows, row, { now, past72h });
    }
  } catch (err) {
    logger.warn(`[reminder-day] reopen pass skipped: ${err.message}`);
  }
}

module.exports = { planReminderDays, reopenLostDays };
