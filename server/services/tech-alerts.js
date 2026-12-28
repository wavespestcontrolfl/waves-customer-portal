'use strict';

/**
 * Technician alerts, on or off (GATE_TECH_ALERTS; owner 2026-12-26, "techs get nothing, only alerts are admin alerts for
 * now"). One switch for every technician: their cards (alert-choice-scope.js), banners (push-notifications.js) and spoken
 * alerts (spoken-alert-push.js), and the bell a technician login reads (notification-service.js). Off unless exactly `true`.
 *
 * Off, the card rows are still written: the late-visit, left-stop and once-a-day rules read them. What the office would
 * not hear any other way is raised here, once per event. Messages from the office are not alerts and always go out.
 */
const logger = require('./logger');
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const SCHEDULE_URL = '/admin/dispatch?tab=schedule';
const OFFICE_KIND = 'tech_alert_office';

const techAlertsOn = () => process.env.GATE_TECH_ALERTS === 'true';

/** A push of this kind stays off the phone. `adminAlert`: the person gets it as an admin, not as a technician. */
const silenced = ({ techAlert, adminAlert }) => Boolean(techAlert) && techAlert !== 'tech_office_message' && !adminAlert && !techAlertsOn();

/** Do technicians get this alert of the shared list (notification-triggers.js), on their phone and in their bell? */
const ringsTechnicians = (trigger, adminOnly) => Boolean(trigger.techVisible) && !trigger.ownerOnly && !adminOnly && techAlertsOn();

const firstName = (tech) => String(tech?.name || '').trim().split(/\s+/)[0] || 'the technician';
const technician = (id, conn = require('../models/db')) => conn('technicians').where({ id }).first('id', 'name', 'role', 'email');

/**
 * One admin notification for what a technician would have been told. `say(who, tech)` is the headline after "Schedule — ",
 * `why(tech)` the line under it. `banner: false` for what never rang a phone, `expiresAt` when a banner is too old
 * to show, `bannerMeta` for one that rings at any hour.
 * `textSid`: about this text, so it is filed with the texts and reading the conversation marks it read (inbound-sms-read.js).
 * `trx`: saved with the caller's own row. True when it is on record; never throws. Most of these happen once, so a write that
 * fails is tried twice more (the caller's transaction is not: it is over).
 */
async function tellOffice(notice) {
  for (const wait of notice.trx ? [0] : [0, 300, 1500]) {
    if (wait) await new Promise((resolve) => { setTimeout(resolve, wait); });
    if (await writeNotice(notice)) return true;
  }
  return false;
}

async function writeNotice({ technicianId, customer = '', customerId, say, why, detail, link = SCHEDULE_URL, key, subject, banner = true, bannerMeta, expiresAt, trx, textSid }) {
  try {
    const { cutAtWord, MAX_WHY_CHARS, raiseAdminAlert } = require('./admin-alert-compose');
    const tech = firstName(await technician(technicianId, trx || undefined));
    const spec = {
      area: 'Schedule', severity: 'fyi', who: 'person', doneWhen: 'admin_reviewed', link,
      action: require('./admin-alert-names').fitAction('Schedule', customer, [(who) => say(who, tech)]),
      why: cutAtWord(why(tech), MAX_WHY_CHARS),
      subject: subject || { type: 'check', id: key },
    };
    const opts = {
      bell: true, fyiRow: true, dedupeKey: key, detail, ...(trx && { trx }), ...(banner && { bannerKind: OFFICE_KIND }),
      metadata: {
        technicianId, choiceKey: OFFICE_KIND, ...(customerId && { customerId }), ...(expiresAt && { bannerExpiresAt: expiresAt }), ...bannerMeta,
        ...(textSid && { payload: { twilioSid: textSid } }),
      },
    };
    const row = textSid ? await raiseAdminAlert('inbound_sms', spec, opts) : await raiseAdminAlert('schedule', spec, opts);
    return Boolean(row);
  } catch (err) {
    logger.warn(`[tech-alerts] admin notification failed for technician ${technicianId} (${err.code || err.name || 'error'})`);
    return false;
  }
}

/** The same items with each visit's `customerId`, without our own test accounts' visits. Throws when they cannot be read. */
async function realVisits(items) {
  const ids = items.map((item) => String(item.visitId)).filter((id) => UUID_RE.test(id));
  const rows = await require('../models/db')('scheduled_services').whereIn('id', ids).select('id', 'customer_id');
  const customers = new Map(rows.map((row) => [String(row.id), row.customer_id]));
  const { isInternalTestCustomerId } = require('./internal-test-customers');
  return items.map((item) => ({ ...item, customerId: customers.get(String(item.visitId)) })).filter((item) => !isInternalTestCustomerId(item.customerId));
}

/** One key for one set of cards: the same set again is not said twice, and a set with a new card is. */
const keyOfCards = (ids) => `tech-visit:${require('node:crypto').createHash('sha256').update([...ids].map(String).sort().join()).digest('hex').slice(0, 32)}`;

const VISIT_SAID = {
  assigned: (who, tech) => `${who}'s visit is now on ${tech}'s route`,
  unassigned: (who, tech) => `${who}'s visit left ${tech}'s route`,
  rescheduled: (who) => `${who}'s visit moved`,
  cancelled: (who) => `${who}'s visit was cancelled`,
};
const HAPPENED = { assigned: 'added', unassigned: 'moved off', rescheduled: 'moved', cancelled: 'cancelled' };
const happenedTo = (kinds) => (new Set(kinds).size === 1 ? HAPPENED[kinds[0]] : 'changed');

// The self-reschedule alert for this visit, written in the last 15 minutes. A failed read tells: twice beats never.
const SAME_MOVE_MS = 15 * 60000;
async function customerMoveToldAlready(visitId) {
  const told = await require('../models/db')('notifications').where({ recipient_type: 'admin' })
    .where('created_at', '>', new Date(Date.now() - SAME_MOVE_MS))
    .whereRaw("starts_with(metadata->>'dedupeKey', ?)", [`owner-alert:self-rescheduled:${visitId}:`]).first('id').catch(() => null);
  return Boolean(told);
}

/** Visit changes for one technician: `changes` = [{ visitId, customerId, kind, parts, url }], `detail` the lines the banner had. */
async function tellOfficeOfVisits(technicianId, changes, { key, detail, banner }) {
  const [{ visitId, customerId, kind, parts, url }] = changes;
  if (changes.length === 1) {
    // The customer moved it themselves: that alert already says so, with the new day (reschedule-public.js).
    if (kind === 'rescheduled' && await customerMoveToldAlready(visitId)) return true;
    return tellOffice({
      technicianId, customerId, customer: parts.name || 'A customer', say: VISIT_SAID[kind], detail, link: url, key, banner, subject: { type: 'visit', id: String(visitId) },
      why: (tech) => [`${tech}'s route`, parts.service, parts.when, parts.previousWhen && `was ${parts.previousWhen}`].filter(Boolean).join(', '),
    });
  }
  return tellOffice({
    technicianId, say: (_who, tech) => `${changes.length} visits ${happenedTo(changes.map((c) => c.kind))}, ${tech}'s route`, detail, key, banner,
    why: () => namesOf(changes),
  });
}

function namesOf(changes) {
  const names = [...new Set(changes.map((c) => c.parts.name).filter(Boolean))];
  const more = names.length > 3 ? ` and ${names.length - 3} more` : '';
  return names.length ? `${names.slice(0, 3).join(', ')}${more}` : 'Open the schedule to see them';
}

/** An auto-dispatch run: one notification for all of it, whoever's route the visits (`technicianId`, `parts`) were on. */
function tellOfficeOfRun(visits, { key, detail }) {
  const n = visits.length;
  return tellOffice({
    technicianId: visits[0].technicianId, key, detail, say: () => `auto-dispatch moved ${n} visit${n === 1 ? '' : 's'}`,
    why: () => namesOf(visits),
  });
}

const lateStopKey = (cardId) => `tech-late-stop:${cardId}`;
// A phone that was off must not say "leave now" long after he left.
const LATE_STOP_LIFE_MS = 30 * 60000;

/** He arrived, or the visit is done or no longer his: the office's notice for this card (''= every card) goes with it. */
async function closeOfficeLateStop(conn, cardId, now = new Date()) {
  const { openAdminAlertKeys, closeAdminAlertKeys } = require('./admin-alert-episodes');
  await closeAdminAlertKeys(conn, await openAdminAlertKeys(conn, lateStopKey(cardId)), 'late_stop_over', { now, resolution: 'Arrived, or no longer on this route' });
}

/**
 * The "leave now" notice. For the owner's own stop only: another technician's late stop rings the office by itself, at
 * most once a morning or afternoon, and the owner's own rings no second one (owner 2026-12-18, no-show-tracking-rules.js).
 * Not on record, or not rechecked (`checkCurrent`): the card goes too, so the next check of the stop writes both again.
 */
async function tellOfficeOfLateStop(notice, checkCurrent = null) {
  const settled = await tellLateStop(notice, checkCurrent).catch(() => false);
  if (!settled) await require('../models/db')('tech_notifications').where({ id: notice.cardId }).del();
}

// False = it could not be saved. A stop nobody is to hear of is settled.
async function tellLateStop(notice, checkCurrent) {
  if (checkCurrent && (await checkCurrent(require('../models/db'))) === false) return true;
  const { technicianId, visitId } = notice;
  if (!require('./no-show-tracking-rules').isOwnerTechnician(await technician(technicianId))) return true;
  const [stop] = await realVisits([notice]);
  if (!stop) return true;
  const conn = require('../models/db');
  // One stop, one "leave now": a stop with three services has three cards within seconds (owner 2026-12-27).
  return conn.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['tech-late-stop', `${technicianId}:${stop.customerId}`]);
    if (await stopToldAlready(trx, { technicianId, visitId })) return true;
    return tellOffice({ ...lateStopNotice(notice, stop), trx });
  });
}

// Another visit of the same stop (this customer, day and address, on this route) has its "leave now", open or just rung.
async function stopToldAlready(trx, { technicianId, visitId }) {
  const told = await trx('scheduled_services as here')
    .join('scheduled_services as other', function sameStop() {
      this.on('other.customer_id', 'here.customer_id').on('other.scheduled_date', 'here.scheduled_date').on('other.id', '<>', 'here.id');
    })
    .join('notifications as n', trx.raw("n.metadata->'subject'->>'id' = other.id::text"))
    .where({ 'here.id': visitId, 'n.recipient_type': 'admin' })
    .whereRaw('other.property_id IS NOT DISTINCT FROM here.property_id')
    .whereRaw("lower(COALESCE(other.service_address_line1, '')) = lower(COALESCE(here.service_address_line1, ''))")
    .whereRaw("starts_with(n.metadata->>'dedupeKey', 'tech-late-stop:')").whereRaw("n.metadata->>'technicianId' = ?", [String(technicianId)])
    .where((q) => q.whereNull('n.done_at').orWhere('n.created_at', '>', new Date(Date.now() - LATE_STOP_LIFE_MS))).first('n.id');
  return Boolean(told);
}

function lateStopNotice({ technicianId, visitId, cardId, revivedAt, customer, pushBody, promisedWindow, url }, stop) {
  return {
    technicianId, customerId: stop.customerId, customer: customer || 'the next visit', say: (who) => (Date.parse(promisedWindow?.end_at) > Date.now() ? `leave now for ${who}` : `arrival window passed for ${who}`),
    why: () => pushBody || 'The arrival window is almost over',
    link: url, subject: { type: 'visit', id: String(visitId) },
    // The same card comes back when the visit returns to this route: that is a new late stop.
    key: [lateStopKey(cardId), revivedAt && new Date(revivedAt).getTime()].filter(Boolean).join(':'),
    // Minutes matter, also before 7 AM.
    bannerMeta: { bannerAnyHour: true }, expiresAt: new Date(Date.now() + LATE_STOP_LIFE_MS).toISOString(),
  };
}

module.exports = { OFFICE_KIND, SCHEDULE_URL, techAlertsOn, silenced, ringsTechnicians, realVisits, keyOfCards, tellOffice, tellOfficeOfVisits, tellOfficeOfRun, tellOfficeOfLateStop, closeOfficeLateStop };
