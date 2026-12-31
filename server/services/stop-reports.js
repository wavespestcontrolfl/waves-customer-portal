'use strict';

/**
 * One finished-visit text per stop (GATE_ONE_TEXT_PER_STOP, owner 2026-12-26).
 *
 * A stop often has two or more services, each its own visit. The first one finished sends its text (with
 * GATE_HOLD_STOP_TEXT it waits until the last one is done, stop-text-hold.js); the ones finished after it send none,
 * and every report of the stop lists the others with a link to each. The visits stay separate: each keeps its own
 * completion, record, report, price and invoice.
 *
 * A stop is one customer, saved address, ET day and technician (sameTextDay). A visit that sent no text of its own
 * keeps `stopTextOnServiceRecordId` in its record's notes: the record whose text told the customer. Reports read that
 * link whatever the gate says, so turning the gate off never hides a report nobody else was told about.
 *
 * Every doubt (an unlisted service, a re-service, a visit not performed, a report kept from the customer, no text sent
 * yet, a failed read) leaves the visit as it is today, with its own text. So does a bill whose pay link rides that text.
 */
const logger = require('./logger');
const { sameTextDay } = require('./one-text-per-day');
const { oneTextPerStopLive } = require('../config/feature-gates');
const { parseJsonObject } = require('./job-costing');
const { visitWasPerformed } = require('./visit-outcomes');
const { JOIN_INELIGIBLE_STATUSES } = require('./visit-context/statuses');
const { etDateString } = require('../utils/datetime-et');

// The services that share a text, by catalog key. New Appointment also books each kind (one line here) as its own visit. Left out on purpose: WDO and pretreatment paperwork, inspections,
// assessments, re-services, honey bees, wildlife, dead animal removal, soil tests and billing-only rows.
const SHARED = [
  /^(pest_(general|initial)|one_time_pest_control$|cockroach_control$|german_roach|vehicle_|area_addon_)/,
  /^(lawn_(care|pest_knockdown)|plugging$)/,
  /^(tree_shrub|palm_injection)/,
  /^mosquito/,
  /^termite_(bait|active_|cartridge_|monitoring$)/,
  /^(termite_(liquid|trenching|spot_treatment)$|foam_|bora_care$)/,
  /^rodent_(bait(?!_setup)|monitoring$)/,
  /^(rodent_trap|trap_only_retainer)/,
  /^rodent_(sanitation|exclusion|wire_mesh|bird_box)/,
  /^(bed_bug_treatment|bed_bug_heat_treatment|bee_wasp_removal|flea_tick|tick_control|fire_ant|mud_dauber_removal)$/,
];
const sharesText = (visit) => visit?.is_callback !== true && SHARED.some((keys) => keys.test(visit?.service_key || ''));
// 'deferred': the text waits for the morning on the scheduled rail, which then owns it.
const TOLD = ['sent', 'deferred'];
const LINK = 'stopTextOnServiceRecordId';
// Its text is saved until the stop's last job is done (stop-text-hold.js): nobody was told yet.
const WAITS = 'completionSmsWaitsForStop';
const toldCustomer = (notes) => TOLD.includes(notes.completionSmsStatus) && notes[WAITS] !== true;

const customerReport = (notes) => visitWasPerformed(notes.visitOutcome) && notes.reportHeld !== true
  && (notes.typedReportDelivery || 'auto_send') === 'auto_send';

const visits = (conn) => conn('scheduled_services as ss').leftJoin('services as s', 's.id', 'ss.service_id')
  .select('ss.id', 'ss.customer_id', 'ss.property_id', 'ss.technician_id', 'ss.status', 'ss.service_type', 'ss.is_callback', 'ss.held_at', 's.service_key',
    'ss.window_start', 'ss.customer_pick_by', 'ss.recurring_dispatch_due_date',
    conn.raw("to_char(ss.scheduled_date, 'YYYY-MM-DD') as day"));

/** The other visits of this visit's stop that share its text, each with its customer report ({ id, token, notes }) or null. */
async function stopVisits(visitId, conn) {
  const own = visitId ? await visits(conn).where('ss.id', visitId).first() : null;
  if (!own?.technician_id || !sharesText(own)) return { own: null, others: [] };
  const rows = await visits(conn).where({ 'ss.customer_id': own.customer_id, 'ss.scheduled_date': own.day }).whereNot('ss.id', own.id)
    .orderBy(['ss.window_start', 'ss.id']);
  const others = rows.filter((row) => sharesText(row) && sameTextDay(own, row, { sameTechnician: true }));
  const records = others.length ? await conn('service_records').whereIn('scheduled_service_id', [own, ...others].map(({ id }) => id))
    .where({ status: 'completed', report_template_version: 'service_report_v1' }).whereNotNull('report_view_token')
    .orderBy('created_at').select('id', 'scheduled_service_id', 'report_view_token', 'structured_notes') : [];
  const byVisit = new Map(records.map((row) => [row.scheduled_service_id, { id: row.id, token: row.report_view_token, notes: parseJsonObject(row.structured_notes) }]));
  const withReport = (row) => ({ ...row, report: byVisit.get(row.id) || null });
  return { own: withReport(own), others: others.map(withReport) };
}

/**
 * Whether the customer already knows about this visit: an earlier visit of the stop sent its text. Records which one.
 * `payLinkOwed`: this visit's own text would carry its pay link, so it still goes out. Mutates `record.structured_notes`
 * and `notes` (the completion's own copy, which its later text writes spread back). Never throws.
 */
async function joinStop({ record, notes, payLinkOwed, alreadyTold }, conn) {
  if (!oneTextPerStopLive() || record.status !== 'completed' || !customerReport(notes)) return alreadyTold;
  try {
    // No report link of its own (its token was not made): the other reports cannot list it, so its text and retry stay as they are.
    const listable = await conn('service_records').where({ id: record.id, report_template_version: 'service_report_v1' }).whereNotNull('report_view_token').first('id');
    if (!listable) return alreadyTold;
    const { others } = await stopVisits(record.scheduled_service_id, conn);
    const told = others.find(({ report }) => report && customerReport(report.notes) && toldCustomer(report.notes));
    if (!told) return alreadyTold;
    // The stop's first text, also when this one was found through a later text of the same stop (a bill with its pay link).
    const patch = { [LINK]: told.report.notes[LINK] || told.report.id };
    await conn('service_records').where({ id: record.id })
      .update({ structured_notes: conn.raw("COALESCE(structured_notes::jsonb, '{}'::jsonb) || ?::jsonb", [JSON.stringify(patch)]) });
    record.structured_notes = { ...parseJsonObject(record.structured_notes), ...patch };
    Object.assign(notes, patch);
    return alreadyTold || !payLinkOwed;
  } catch (err) {
    logger.warn(`[stop-reports] service record ${record.id} sends its own text: ${err.message}`);
    return alreadyTold;
  }
}

/**
 * The stop's other services, for this visit's report: [{ name, reportPath }], or `reportPath: null` while one is still
 * to be finished today. A section already printed on this report is not listed again. Never throws.
 */
async function otherServices(service, conn) {
  try {
    const notes = parseJsonObject(service.structured_notes);
    const { others } = await stopVisits(service.scheduled_service_id, conn);
    const printed = [notes.joinedReportRecordId, notes.joinedTermiteRecordId];
    const teller = notes[LINK] || service.id;
    const live = oneTextPerStopLive();
    return others.filter(({ report, status, day }) => {
      if (report) return customerReport(report.notes) && !printed.includes(report.id) && (live || (report.notes[LINK] || report.id) === teller);
      return live && day === etDateString(new Date()) && !JOIN_INELIGIBLE_STATUSES.includes(status);
    }).map(({ service_type: name, report }) => ({ name, reportPath: report ? `/report/${report.token}` : null }));
  } catch (err) {
    logger.warn(`[stop-reports] other services left off report ${service.id}: ${err.message}`);
    return [];
  }
}

/** The report payload's `sameStopServices` key, or nothing: an internal-only report and a stop of one service carry none. */
async function sameStopPayload(service, reportData, conn) {
  const sameStopServices = reportData.internalOnly ? [] : await otherServices(service, conn);
  return sameStopServices.length ? { sameStopServices } : {};
}

module.exports = { LINK, SHARED, WAITS, customerReport, joinStop, otherServices, sameStopPayload, sharesText, stopVisits, toldCustomer };
