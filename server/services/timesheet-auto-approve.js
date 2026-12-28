/**
 * Approves a signed timesheet week that has no problems (owner 2026-12-27: "approved signed weeks to have no
 * problems"), behind GATE_TIMESHEET_AUTO_APPROVE. It runs once, right after the technician signs.
 *
 * It goes through approveWeek, so every check on the Approve button still applies, and an admin can unlock the week
 * the same way. A week with anything to look at is left exactly as it is, waiting on the Approvals screen. A failure
 * here never undoes or blocks the signature.
 */
const db = require('../models/db');
const logger = require('./logger');
const approval = require('./timesheet-approval');
const { openAdminAlertMetadata } = require('./admin-alert-episodes');
const { timesheetAutoApproveLive } = require('../config/feature-gates');
const { dateOnlyString } = require('../utils/date-only');

// Shown on the Approvals screen in place of "Approved" (client staff/ApprovalsTab.jsx).
const AUTO_NOTE = 'Approved automatically';
const LONG_SHIFT_MINUTES = 12 * 60;

/** Why a person should look at this week, or null when nothing needs one. Pure. */
function reasonToWait({ weekly, entries, missedTime }) {
  if (!weekly?.tech_signed_at) return 'not signed';
  if (weekly.status !== 'pending') return `week is ${weekly.status}`;
  if (missedTime) return 'missed time reported';
  if (Number(weekly.overtime_minutes) > 0) return 'overtime';
  if (entries.some((entry) => entry.auto_closed_at && !entry.auto_close_reviewed_at)) return 'automatic clock-out not reviewed';
  if (entries.some((entry) => entry.entry_type === 'shift' && Number(entry.duration_minutes) > LONG_SHIFT_MINUTES)) return 'shift over 12 hours';
  return null;
}

// Whether the technician reported missed time for this week that nobody has handled (routes/tech-timetracking.js).
async function missedTimeOpen(technicianId, weekly) {
  const [start, end] = [dateOnlyString(weekly.week_start), dateOnlyString(weekly.week_end)];
  const reports = await openAdminAlertMetadata(db, `missed-time:${technicianId}:`, { undone: true });
  return reports.some(({ workDate }) => !workDate || (workDate >= start && workDate <= end));
}

/** Returns true when the week was approved. Never throws. */
async function autoApproveSignedWeek({ technicianId, weekStart }) {
  if (!timesheetAutoApproveLive()) return false;
  try {
    const { weekly, entries, reviewToken } = await approval.getWeekDetail(technicianId, weekStart);
    const missedTime = Boolean(weekly) && await missedTimeOpen(technicianId, weekly);
    const wait = reasonToWait({ weekly, entries, missedTime });
    if (wait) {
      logger.info(`[timesheet-auto-approve] Week ${weekStart} left for an admin: ${wait}`);
      return false;
    }
    // The token holds the week to exactly what was checked above: any change since then refuses the approval.
    await approval.approveWeek({ technicianId, weekStart, adminId: null, notes: AUTO_NOTE, reviewToken });
    return true;
  } catch (err) {
    logger.warn(`[timesheet-auto-approve] Week ${weekStart} left for an admin: ${err.message}`);
    return false;
  }
}

module.exports = { autoApproveSignedWeek, reasonToWait, AUTO_NOTE };
