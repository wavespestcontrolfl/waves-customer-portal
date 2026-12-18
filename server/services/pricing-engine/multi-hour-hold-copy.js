/**
 * Whole-hour rounding and customer/admin hold copy for multi-hour (>2h) and
 * termite bait installation office-scheduled estimates.
 */
const TERMITE_BAIT_INSTALL_OFFICE_REASON = 'termite_bait_install_office_schedule';
const MULTI_HOUR_MANUAL_SCHEDULE_MESSAGE = 'Because this service takes over 2 hours, approve online and our office will call to schedule your dedicated time block.';
const BAIT_INSTALL_MANUAL_SCHEDULE_MESSAGE = 'Approve online and our office will confirm station inventory and call to schedule your termite bait installation.';
const MULTI_HOUR_HOLD_REASON_LABEL = Object.freeze({
  [TERMITE_BAIT_INSTALL_OFFICE_REASON]: 'termite bait install — confirm station stock',
});

function positiveNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// Owner ruling 2026-12-18: >60m blocks round to nearest whole hour (:01-:29 down, :30-:59 up; min 60m).
function roundToNearestHour(minutes) {
  const n = positiveNumber(minutes);
  return n ? Math.max(60, Math.round(n / 60) * 60) : null;
}

function multiHourMetadataFields(check = {}) {
  const minutes = positiveNumber(check.slotMinutes) ?? positiveNumber(check.onSiteMinutes) ?? positiveNumber(check.estimatedMinutes);
  return {
    ...(minutes ? { estimatedMinutes: Math.round(minutes) } : {}),
    ...(check.multiDay === true ? { multiDay: true } : {}),
    ...(check.officeScheduleReason ? { reason: check.officeScheduleReason } : {}),
  };
}

function multiHourHoldMessage(check = {}) {
  return check?.officeScheduleReason === TERMITE_BAIT_INSTALL_OFFICE_REASON
    ? BAIT_INSTALL_MANUAL_SCHEDULE_MESSAGE
    : MULTI_HOUR_MANUAL_SCHEDULE_MESSAGE;
}

function buildMultiHourHoldRefusalBody(check = {}) {
  return { error: multiHourHoldMessage(check), multiHourManualScheduling: true, ...multiHourMetadataFields(check) };
}

function formatMultiHourLabel(minutes) {
  const hours = minutes ? Math.round((Number(minutes) / 60) * 10) / 10 : null;
  return hours ? `${hours} hr${hours === 1 ? '' : 's'}` : 'multi-hour';
}

function buildMultiHourAcceptNotification(opts = {}) {
  const treatAsOneTime = Boolean(opts.treatAsOneTime);
  const serviceLabel = opts.serviceLabel || 'One-time service';
  const tier = opts.waveguardTier || 'Bronze';
  const planLabel = treatAsOneTime ? serviceLabel : `${tier} WaveGuard ${opts.monthlyText || ''}${opts.proposedNote || ''}`;
  const customerPlanLabel = treatAsOneTime ? serviceLabel : `${tier} WaveGuard plan`;
  const hoursLabel = formatMultiHourLabel(opts.multiHourMinutes);
  const multiDayTag = opts.multiHourMultiDay ? ', multi-day' : '';
  const holdReason = MULTI_HOUR_HOLD_REASON_LABEL[opts.multiHourReason] || '>2h';
  return {
    adminTitle: `${treatAsOneTime ? 'One-time estimate' : 'Estimate'} accepted (schedule block): ${opts.customerName || ''}`,
    adminBody: `${planLabel} approved (est. ${hoursLabel}${multiDayTag}). Held from self-booking (${holdReason}) — call to schedule a dedicated block.`,
    adminNext: `Next: call to schedule this ${hoursLabel} job`,
    adminDoneWhen: 'visit_booked',
    customerTitle: treatAsOneTime ? 'One-time service approved' : 'Estimate approved',
    customerBody: `Your ${customerPlanLabel} estimate is approved. A Waves team member will call to schedule a dedicated time block for your service.`,
    customerLink: '/?tab=schedule',
  };
}

module.exports = {
  TERMITE_BAIT_INSTALL_OFFICE_REASON,
  roundToNearestHour,
  multiHourMetadataFields,
  multiHourHoldMessage,
  buildMultiHourHoldRefusalBody,
  buildMultiHourAcceptNotification,
};
