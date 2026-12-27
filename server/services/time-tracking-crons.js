const cron = require('../utils/scheduled-cron');
const db = require('../models/db');
const logger = require('./logger');
const timeTracking = require('./time-tracking');
const timesheetBells = require('./timesheet-approval-bells');
const TwilioService = require('./twilio');
const {
  STAFF_WORK_DATE_SQL,
  addStaffWorkDays,
  staffWeekRange,
  staffWeekStartForWorkDate,
  staffWorkDate,
} = require('../utils/staff-time-work-date');
const { runExclusive } = require('../utils/cron-lock');
const { shiftCloseReviewLive } = require('../config/feature-gates');
const { isStaffMaintenanceEnabled } = require('../middleware/staff-maintenance');
const { usableCell } = require('./tech-line');
const { techAlertsOn, tellOffice } = require('./tech-alerts');
const { endOfETDay, etDateString, etParts, formatETTime } = require('../utils/datetime-et');

const REMINDER_CARD_TYPE = 'tech_clock_out_reminder';
const CLOCK_CARD_TYPE = 'tech_clock_notice';
const TIMESHEETS_URL = '/admin/timetracking?tab=entries';
// The truck job may still start the shift in the first minutes of a stop.
const CLOCK_IN_GRACE_MIN = 10;
const AUTO_CLOSE_CARD_TYPE = 'tech_auto_clock_out';

// Log tag for a caught error: never err.message, which can carry a recipient
// number or the message body.
function errTag(err) {
  return err?.code || err?.name || 'error';
}

/**
 * One staff notice for a technician (GATE_SHIFT_CLOSE_REVIEW on), the same
 * routing as the evening open-visit nudge (tech-open-visit-nudge.js): the owner
 * gets an internal text on their own cell (technicians.phone is the office
 * line, so it goes to ADAM_PHONE); every other technician gets a Today card
 * kept until "Got it" plus a best-effort push, and no SMS, because sendSMS
 * writes a customer-inbox thread for any number that is not an owner phone.
 * The card row carries a unique dedupe_key, so a re-run never doubles it.
 * With technician alerts off (tech-alerts.js) everyone's notice, the owner's text too, is one admin notification: `office`.
 * Returns true when something was delivered.
 */
async function sendStaffNotice(tech, { type, dedupeKey, headline, message, payload = {}, expiresAt, techAlert, office }) {
  const toOffice = !techAlertsOn();
  if (!toOffice && tech.phone && TwilioService.isKnownOwnerPhone(tech.phone)) {
    const cell = usableCell(tech) || usableCell({ id: tech.id, phone: process.env.ADAM_PHONE });
    if (!cell) return false;
    await TwilioService.sendSMS(cell, message, { messageType: 'internal_alert', allowOwnerSms: true });
    return true;
  }
  // The office first, then the card that says it was told: the notification's own key stops a repeat, so a stop between the
  // two, or a write that failed, only means the next run does it again.
  if (toOffice) {
    if (await db('tech_notifications').where({ dedupe_key: dedupeKey }).first('id')) return false;
    if (!(await tellOffice({ technicianId: tech.id, key: dedupeKey, link: TIMESHEETS_URL, expiresAt, ...office }))) return false;
  }
  const inserted = await db('tech_notifications')
    .insert({
      technician_id: tech.id,
      type,
      dedupe_key: dedupeKey,
      message,
      payload: JSON.stringify({ headline, ...payload }),
    })
    .onConflict('dedupe_key')
    .ignore()
    .returning('id');
  if (!inserted.length || toOffice) return inserted.length > 0;
  try {
    const PushService = require('./push-notifications');
    await PushService.sendToAdminUser(tech.id, {
      title: headline,
      body: 'Open Waves for details.',
      url: require('./field-links').NOTICES_URL,
      tag: dedupeKey,
      alertRef: require('./shown-alerts').alertRef('card', inserted[0].id),
      expiresAt,
      techAlert,
    });
  } catch (err) {
    logger.warn(`[time-tracking-cron] push failed for ${tech.id} (card already written): ${errTag(err)}`);
  }
  return true;
}

// The 11 PM close as the office reads it.
const closedForOffice = (closed, hours) => ({
  say: (_who, name) => `${name}'s shift was closed at 11 PM`,
  why: () => (closed.trimmed ? `Ended at ${formatETTime(new Date(closed.closedAt))}, the last recorded activity, ${hours} hours` : `${hours} hours, so check when the day really ended`),
});

// The 9 PM reminder with GATE_SHIFT_CLOSE_REVIEW on: owner text or Today card.
async function remindToClockOut(shift, hoursIn) {
  if (hoursIn < 8) return;
  try {
    // The evening open-visits card already said it: one card, not two (owner 2026-12-24).
    if (techAlertsOn() && await require('./tech-open-visit-nudge').toldToClockOut(shift.technician_id, etDateString(new Date()))) return;
    const delivered = await sendStaffNotice(
      { id: shift.technician_id, name: shift.tech_name, phone: shift.tech_phone },
      {
        type: REMINDER_CARD_TYPE,
        techAlert: 'tech_evening',
        dedupeKey: `${REMINDER_CARD_TYPE}:${shift.technician_id}:${etDateString(new Date())}`,
        headline: 'Clock out when you are done',
        // The card drops the sentence that is its headline (TechNoticeCards.jsx); the owner's text has no headline.
        message: `You have been clocked in for ${Math.round(hoursIn)} hours. Clock out when you are done. Your shift closes by itself at 11 PM.`,
        office: { say: (_who, name) => `${name} is still clocked in`, why: () => `Clocked in for ${Math.round(hoursIn)} hours, and the shift closes by itself at 11 PM` },
      },
    );
    if (delivered) logger.info(`[time-tracking-cron] Sent clock-out reminder to technician ${shift.technician_id}`);
  } catch (noticeErr) {
    logger.error(`[time-tracking-cron] Failed to send reminder to technician ${shift.technician_id}: ${errTag(noticeErr)}`);
  }
}

// A shift that counts today: one still running (also from before midnight), or one that ended today. A voided entry is none.
const hasShiftSql = (technician) => `EXISTS (SELECT 1 FROM time_entries WHERE technician_id = ${technician} AND entry_type = 'shift'
  AND (status = 'active' OR (status <> 'voided' AND ${STAFF_WORK_DATE_SQL} = ?)))`;

// Technicians at work with no shift today (owner 2026-12-21): a stop of theirs has been under way for 10 minutes, or their
// shift start on one of their own work days passed 10 to 70 minutes ago (a ride-along day has no stop of its own).
// Employees only: the test login has no hire date. No work-days list means every day (Team tab). A day on the time-off list,
// a day the office marked them out (Dispatch) and a day the company is closed are not work days. Shift start and work days
// count only while their Team tab switches are on, as everywhere else (technician-eligibility.js).
function techniciansNotClockedIn(now, closedToday) {
  const { techShiftHoursLive, techWorkDaysLive } = require('../config/feature-gates');
  const startCounts = Boolean(techShiftHoursLive?.()) && !closedToday;
  const everyDay = !techWorkDaysLive?.();
  const today = etDateString(now);
  const { hour, minute, dayOfWeek } = etParts(now);
  const sinceStart = '(? - EXTRACT(HOUR FROM t.shift_start) * 60 - EXTRACT(MINUTE FROM t.shift_start))';
  return db('technicians as t')
    .where({ 't.role': 'technician', 't.active': true })
    .where('t.hire_date', '<=', today)
    .whereRaw(`NOT ${hasShiftSql('t.id')}`, [today])
    .whereRaw(`(EXISTS (SELECT 1 FROM scheduled_services s WHERE s.technician_id = t.id AND s.scheduled_date = ?
        AND s.status IN ('en_route', 'on_site') AND COALESCE(s.en_route_at, s.arrived_at) <= ?)
      OR (?::boolean AND (?::boolean OR t.work_days IS NULL OR ? = ANY(t.work_days)) AND ${sinceStart} BETWEEN ? AND ?
        AND NOT EXISTS (SELECT 1 FROM payroll_time_off o WHERE o.technician_id = t.id AND o.work_date = ?)
        AND NOT EXISTS (SELECT 1 FROM technician_absences a WHERE a.technician_id = t.id AND a.absence_date = ? AND a.cleared_at IS NULL)))`,
    [today, new Date(now.getTime() - CLOCK_IN_GRACE_MIN * 60000), startCounts, everyDay, dayOfWeek, hour * 60 + minute, CLOCK_IN_GRACE_MIN, CLOCK_IN_GRACE_MIN + 60, today, today])
    .select('t.id');
}

// The clock card's own rule (TechTimeTrackingCard clockSteps): the truck starts the shift on arrival at the first stop, so a
// technician it tracks is reminded only after 10 minutes at a stop with no shift, or on a day with no stop of their own.
async function truckWillStartShift(technicianId, now) {
  if (!await require('./truck-clock-in').truckStartsShiftFor(technicianId)) return false;
  // All of today's open stops, without held visits, unconfirmed addresses and slot holds.
  const stops = await require('./tech-open-visit-nudge').findOpenVisitsToday(endOfETDay(now), technicianId);
  const missed = (s) => s.status === 'on_site' && now - new Date(s.arrived_at) >= CLOCK_IN_GRACE_MIN * 60000;
  return stops.length > 0 && !stops.some(missed);
}

// A clock-in moved by more than 30 minutes rings the office from truck-start-apply.js.
const officeAlreadyRang = (tech) => require('./truck-start-apply').needsBell(tech.applied_action, tech.applied_detail);

// Shifts the truck started or moved today: the technician is told once. The pay write itself is truck-start-apply.js.
function truckStartsToday(now) {
  return db('truck_clock_in_shadow as s').join('technicians as t', 't.id', 's.technician_id')
    .where({ 's.work_date': etDateString(now), 't.role': 'technician', 't.active': true })
    .whereIn('s.applied_action', ['clocked_in', 'moved_earlier'])
    .select('t.id', 's.event_at', 's.applied_action', 's.applied_detail');
}

// A clock card goes by itself when it stops being true: today's reminder once a shift starts, both once their day (the end
// of the key) is over.
async function clearOldClockCards(now, day) {
  await db.transaction(async (trx) => {
    const cleared = await trx('tech_notifications as n').where('n.type', CLOCK_CARD_TYPE).whereNull('n.dismissed_at')
      .whereRaw(`(RIGHT(n.dedupe_key, 10) < ? OR (RIGHT(n.dedupe_key, 10) = ? AND n.dedupe_key LIKE 'tech_clock_in:%' AND ${hasShiftSql('n.technician_id')}))`, [day, day, day])
      .update({ dismissed_at: now }, ['n.dedupe_key']);
    // The office's "is not clocked in" goes the same way.
    const over = cleared.map((card) => card.dedupe_key).filter((key) => key.startsWith('tech_clock_in:'));
    await require('./admin-alert-episodes').closeAdminAlertKeys(trx, over, 'clock_in_over', { now, resolution: 'The shift started, or the day is over' });
  });
}

// One card and one banner a day for each. The unique dedupe_key makes every later tick a no-op. Silent in staff maintenance,
// like the rest of the tick: nobody can clock in then, and the day's one reminder would be used up.
async function sendClockNotices(now = new Date()) {
  if (isStaffMaintenanceEnabled()) return;
  const day = etDateString(now);
  await clearOldClockCards(now, day);
  // A phone that was off must not say "You are not clocked in" hours later. The card stays.
  const expiresAt = new Date(now.getTime() + 60 * 60000).toISOString();
  for (const tech of await truckStartsToday(now)) {
    if (!techAlertsOn() && officeAlreadyRang(tech)) continue;
    const at = formatETTime(new Date(tech.event_at));
    await sendStaffNotice({ id: tech.id }, {
      type: CLOCK_CARD_TYPE,
      dedupeKey: `tech_truck_start:${tech.id}:${day}`,
      headline: tech.applied_action === 'clocked_in' ? `The truck clocked you in at ${at}` : `Your clock-in is now ${at}`,
      message: 'The time comes from the truck. Tell the office if it is wrong.',
      payload: { kind: 'truck_start' },
      office: { say: (_who, name) => (tech.applied_action === 'clocked_in' ? `the truck clocked ${name} in at ${at}` : `${name}'s clock-in is now ${at}`), why: () => 'The time comes from the truck, so check it if it looks wrong' },
      techAlert: 'tech_truck_clock',
      expiresAt,
    });
  }
  const closedToday = await require('./scheduling/blackout-dates').isBlackoutDate(day);
  for (const tech of await techniciansNotClockedIn(now, closedToday)) {
    if (await truckWillStartShift(tech.id, now)) continue;
    // Clocked in while the lookups and sends above ran: nothing to say.
    if (!(await techniciansNotClockedIn(now, closedToday).where('t.id', tech.id)).length) continue;
    await sendStaffNotice({ id: tech.id }, {
      type: CLOCK_CARD_TYPE,
      dedupeKey: `tech_clock_in:${tech.id}:${day}`,
      headline: 'You are not clocked in',
      message: 'Tap Clock in to start your shift.',
      payload: { kind: 'not_clocked_in' },
      office: { say: (_who, name) => `${name} is not clocked in`, why: () => 'At a stop, or past the start of the shift, with no shift running' },
      techAlert: 'tech_clock_in',
      expiresAt,
    });
  }
}

async function runTruckClockTick() {
  try {
    const { applyTruckStarts } = require('./truck-start-apply');
    const result = await applyTruckStarts();
    if (result.applied || result.skipped || result.bells || result.errors) {
      logger.info(`[time-tracking-cron] truck start tick: ${JSON.stringify(result)}`);
    }
  } catch (err) {
    logger.error(`[time-tracking-cron] truck start tick failed: ${errTag(err)}`);
  }
  try {
    const { applyTruckClockOuts } = require('./truck-end-apply');
    const outResult = await applyTruckClockOuts();
    if (outResult.applied || outResult.shadow || outResult.skipped || outResult.bells || outResult.errors) {
      logger.info(`[time-tracking-cron] truck clock-out tick: ${JSON.stringify(outResult)}`);
    }
  } catch (err) {
    logger.error(`[time-tracking-cron] truck clock-out tick failed: ${errTag(err)}`);
  }
  await sendClockNotices().catch((err) => logger.error(`[time-tracking-cron] clock notices failed: ${errTag(err)}`));
  await remindAboutOpenVisits().catch((err) => logger.error(`[time-tracking-cron] open-visit nudge failed: ${errTag(err)}`));
  // Trucks not started, driven outside work hours, or stopped off the route (owner 2026-12-27). It never throws.
  await require('./truck-watch').runTruckWatch();
}

// The evening reminder waits for the truck to park, so it is asked on this tick (owner 2026-12-23). Held during staff
// maintenance: nobody can close out then, and the day's one reminder would be used up.
async function remindAboutOpenVisits(now = new Date()) {
  if (isStaffMaintenanceEnabled()) return;
  const result = await require('./tech-open-visit-nudge').runTechOpenVisitNudge({ now });
  if (result.sent) logger.info(`[time-tracking-cron] open-visit nudge: ${JSON.stringify(result)}`);
}

/**
 * Initialize all time-tracking cron jobs.
 * Call this from your main scheduler / index.js setup.
 */
function initTimeTrackingCrons() {
  // -------------------------------------------------------------------------
  // 1. Midnight ET — compute daily summaries for the previous day
  // -------------------------------------------------------------------------
  cron.schedule('0 0 * * *', async () => {
    logger.info('[time-tracking-cron] Running nightly daily summary computation');
    try {
      await runExclusive('time-tracking-midnight-daily', async () => {
        const dateStr = addStaffWorkDays(staffWorkDate(new Date()), -1);

        // Discover every technician with non-voided entries yesterday (including
        // technicians deactivated mid-day who still earned those hours).
        const entryTechs = await db('time_entries')
          .where('status', '!=', 'voided')
          .whereRaw(`${STAFF_WORK_DATE_SQL} = ?::date`, [dateStr])
          .distinct('technician_id')
          .select('technician_id');
        let computed = 0;

        for (const row of entryTechs) {
          try {
            await timeTracking.computeDailySummary(row.technician_id, dateStr);
            computed++;
          } catch (err) {
            logger.error(`[time-tracking-cron] Daily summary failed for tech id=${row.technician_id} (${errTag(err)})`);
          }
        }

        logger.info(`[time-tracking-cron] Daily summaries computed: ${computed} techs for ${dateStr}`);
      });
    } catch (err) {
      logger.error(`[time-tracking-cron] Nightly daily summary job failed (${errTag(err)})`);
    }
  }, { timezone: 'America/New_York' });

  // -------------------------------------------------------------------------
  // 2. Monday 5 AM ET — compute weekly summaries + raise the approval bell
  // -------------------------------------------------------------------------
  cron.schedule('0 5 * * 1', async () => {
    logger.info('[time-tracking-cron] Running weekly summary + approval bell');
    try {
      await runExclusive('time-tracking-monday-weekly', async () => {
        // Previous week's Monday (ET calendar)
        const previousWeekDate = addStaffWorkDays(staffWorkDate(new Date()), -7);
        const weekStartStr = staffWeekStartForWorkDate(previousWeekDate);
        const { end: weekEndStr } = staffWeekRange(weekStartStr);

        // Include every technician who worked during the week (even if deactivated
        // mid-week) so their final payroll week is always summarized.
        const [dailyTechs, entryTechs] = await Promise.all([
          db('time_entry_daily_summary')
            .where('work_date', '>=', weekStartStr)
            .where('work_date', '<=', weekEndStr)
            .distinct('technician_id')
            .select('technician_id'),
          db('time_entries')
            .where('status', '!=', 'voided')
            .whereRaw(`${STAFF_WORK_DATE_SQL} BETWEEN ?::date AND ?::date`, [weekStartStr, weekEndStr])
            .distinct('technician_id')
            .select('technician_id'),
        ]);
        const technicianIds = [...new Set([...dailyTechs, ...entryTechs].map((r) => r.technician_id))];
        let computed = 0;
        let pendingCount = 0;

        for (const techId of technicianIds) {
          try {
            const weekly = await timeTracking.computeWeeklySummary(techId, weekStartStr);
            computed++;
            if (weekly && weekly.status !== 'approved') pendingCount++;
          } catch (err) {
            logger.error(`[time-tracking-cron] Weekly summary failed for tech id=${techId} (${errTag(err)})`);
          }
        }

        logger.info(`[time-tracking-cron] Weekly summaries computed: ${computed} techs for week of ${weekStartStr}`);

        // One admin bell while the Approvals page lists a week that waits (every technician with worked time, deactivated
        // ones too); none, and an open one closes, when it lists none. pendingCount is only the fallback if that read fails.
        await timesheetBells.reconcileWeekBell(weekStartStr, { fallbackCount: pendingCount });
      });
    } catch (err) {
      logger.error(`[time-tracking-cron] Weekly summary job failed (${errTag(err)})`);
    }
  }, { timezone: 'America/New_York' });

  // -------------------------------------------------------------------------
  // 3. 9 PM ET — reminder to clock out (SMS via TwilioService)
  // -------------------------------------------------------------------------
  cron.schedule('0 21 * * *', async () => {
    logger.info('[time-tracking-cron] Running 9 PM clock-out reminder check');
    try {
      await runExclusive('time-tracking-9pm-reminder', async () => {
      const activeShifts = await db('time_entries')
        .where({ entry_type: 'shift', status: 'active' })
        .leftJoin('technicians', 'time_entries.technician_id', 'technicians.id')
        .select('time_entries.*', 'technicians.name as tech_name', 'technicians.phone as tech_phone');

      for (const shift of activeShifts) {
        const hoursIn = (Date.now() - new Date(shift.clock_in).getTime()) / 3600000;
        if (shiftCloseReviewLive() || !techAlertsOn()) {
          await remindToClockOut(shift, hoursIn);
          continue;
        }
        if (hoursIn >= 8 && shift.tech_phone) {
          try {
            await TwilioService.sendSMS(shift.tech_phone,
              `Hey ${shift.tech_name}, you've been clocked in for ${Math.round(hoursIn)} hours. ` +
              `Don't forget to clock out when you're done! Your shift will auto-close at 11 PM if still active.`
            );
            logger.info(`[time-tracking-cron] Sent clock-out reminder to ${shift.tech_name}`);
          } catch (smsErr) {
            logger.error(`[time-tracking-cron] Failed to send reminder SMS to ${shift.tech_name}`, { error: smsErr.message });
          }
        }
      }
      });
    } catch (err) {
      logger.error('[time-tracking-cron] 9 PM reminder job failed', { error: err.message });
    }
  }, { timezone: 'America/New_York' });

  // -------------------------------------------------------------------------
  // 4. 11 PM ET — force auto-clock-out for anyone still clocked in
  // -------------------------------------------------------------------------
  cron.schedule('0 23 * * *', async () => {
    logger.info('[time-tracking-cron] Running 11 PM force auto-clock-out');
    try {
      await runExclusive('time-tracking-11pm-autoclose', async () => {
      // A truck-set shift (truck-start-apply) that passed its clock check before 11 PM is committed
      // before this scan lists the open shifts; one that starts later reads a clock past 11 PM and
      // writes nothing. A barrier that cannot be taken never stops the close.
      try {
        await require('./truck-start-apply').waitForTruckStartWrites();
      } catch (err) {
        logger.error(`[time-tracking-cron] truck start barrier failed: ${errTag(err)}`);
      }
      const activeShifts = await db('time_entries')
        .where({ entry_type: 'shift', status: 'active' })
        .leftJoin('technicians', 'time_entries.technician_id', 'technicians.id')
        .select('time_entries.*', 'technicians.name as tech_name', 'technicians.phone as tech_phone');

      for (const shift of activeShifts) {
        try {
          const closed = await timeTracking.closeActiveShiftAtomically(shift.technician_id, {
            shiftId: shift.id,
            childNoteSuffix: ' [auto-closed 11PM]',
            shiftNote: 'AUTO CLOCK-OUT: 11 PM cron',
            autoCloseReason: 'cron_11pm',
          });
          if (!closed) continue;

          await timeTracking.computeDailySummary(shift.technician_id, closed.workDate);

          // Notify tech
          if (closed.autoClosed || !techAlertsOn()) {
            // Gate on: the close was marked for review, and the notice goes
            // to the staff channel (owner text or Today card), not a customer thread.
            const hours = (closed.duration / 60).toFixed(1);
            const message = closed.trimmed
              ? `Hi ${shift.tech_name}, you were still clocked in at 11 PM, so your shift was closed automatically at ` +
                `${formatETTime(new Date(closed.closedAt))}, your last recorded activity. Total: ${hours} hours. ` +
                `The office will review it. If this is incorrect, contact admin.`
              : `Hi ${shift.tech_name}, your shift has been automatically closed at 11 PM. ` +
                `Total: ${hours} hours. The office will review it. If this is incorrect, contact admin.`;
            try {
              await sendStaffNotice(
                { id: shift.technician_id, name: shift.tech_name, phone: shift.tech_phone },
                {
                  type: AUTO_CLOSE_CARD_TYPE, techAlert: 'tech_evening',
                  dedupeKey: `${AUTO_CLOSE_CARD_TYPE}:${shift.id}`,
                  headline: 'Your shift was closed automatically',
                  message,
                  payload: { shift_id: shift.id, hours, work_date: closed.workDate }, office: closedForOffice(closed, hours),
                },
              );
            } catch (noticeErr) {
              logger.error(`[time-tracking-cron] Failed to send auto-close notice: ${errTag(noticeErr)}`);
            }
          } else if (shift.tech_phone) {
            try {
              await TwilioService.sendSMS(shift.tech_phone,
                `Hi ${shift.tech_name}, your shift has been automatically closed at 11 PM. ` +
                `Total: ${(closed.duration / 60).toFixed(1)} hours. If this is incorrect, contact admin.`
              );
            } catch (smsErr) {
              logger.error(`[time-tracking-cron] Failed to send auto-close SMS`, { error: smsErr.message });
            }
          }

          logger.info(`[time-tracking-cron] Force clocked out ${shift.tech_name}`, {
            duration: Math.round(closed.duration),
          });
        } catch (entryErr) {
          logger.error(`[time-tracking-cron] Failed to force clock-out shift ${shift.id}`, { error: entryErr.message });
        }
      }
      });
    } catch (err) {
      logger.error('[time-tracking-cron] 11 PM force clock-out job failed', { error: err.message });
    }
  }, { timezone: 'America/New_York' });

  // -------------------------------------------------------------------------
  // 5. Every 2 minutes — the truck sets the shift start (GATE_TRUCK_CLOCK_IN=start,
  //    owner 2026-11-26). Reads the truck_clock_in_shadow rows of today's Eastern work day
  //    and writes the shift (services/truck-start-apply.js). The tick does nothing unless
  //    the gate reads exactly `start`, and nothing while staff maintenance mode is on. No
  //    runExclusive: each row is claimed with FOR UPDATE SKIP LOCKED, so an overlapping tick
  //    (a deploy overlap, a second instance) never takes the same row twice.
  // -------------------------------------------------------------------------
  cron.schedule('*/2 * * * *', runTruckClockTick, { timezone: 'America/New_York' });

  logger.info('[time-tracking-cron] All time tracking cron jobs initialized');
}

module.exports = { initTimeTrackingCrons, sendClockNotices };
