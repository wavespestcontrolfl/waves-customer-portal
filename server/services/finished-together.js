'use strict';

/**
 * A rodent bait station visit finished on the same sheet as the pest visit of the same stop
 * (GATE_FINISH_PEST_AND_BAIT, owner 2026-12-24).
 *
 * The two stay separate visits: each has its own completion, record, price and invoice. The pest visit is finished
 * first, as always. The bait station completion then names it (`finishedWith`), and its results join the pest report as
 * a section, so the customer gets one text and one report. The link is one pair of keys in the two records' notes:
 *   the pest record    joinedReportRecordId     -> the bait station record
 *   the bait record    reportedOnServiceRecordId -> the pest record
 * Reports read the link whatever the gate says, so turning the gate off never empties a report already sent.
 *
 * Every doubt (another customer, address, day or technician, a pest visit not finished or not performed, a bait
 * station visit the customer declined, a failed read) leaves the bait
 * station visit exactly as it is today, with its own text and its own report.
 */
const { validate: isUuid } = require('uuid');
const logger = require('./logger');
const { sameTextDay } = require('./one-text-per-day');
const { finishPestAndBaitLive } = require('../config/feature-gates');
const { parseJsonObject } = require('./job-costing');
const { CUSTOMER_DECLINED, visitWasPerformed } = require('./visit-outcomes');

const BAIT_TYPE = 'rodent_bait_station';
// 'deferred': the text waits for the morning on the scheduled rail, which then owns it.
const TOLD = ['sent', 'deferred'];

// A report staff keep from the customer (internal only, switched off, or held) neither joins nor takes a section.
const reachesCustomer = (notes) => notes.reportHeld !== true && (notes.typedReportDelivery || 'auto_send') === 'auto_send';

const visitRef = (conn, id) => conn('scheduled_services').where({ id })
  .first('id', 'customer_id', 'property_id', 'technician_id', conn.raw("to_char(scheduled_date, 'YYYY-MM-DD') as day"));

// The finished pest record this bait station record may join, or null. Locks it: one pest report takes one section.
async function hostRecord(trx, { finishedWith, record }) {
  const [host, own] = await Promise.all([visitRef(trx, finishedWith), visitRef(trx, record.scheduled_service_id)]);
  if (!sameTextDay(host, own, { sameTechnician: true })) return null;
  const row = await trx('service_records').where({ scheduled_service_id: host.id, status: 'completed', service_line: 'pest' })
    .whereNotNull('report_view_token').orderBy('created_at', 'desc').forUpdate().first('id', 'structured_notes', 'service_data');
  if (!row || parseJsonObject(row.service_data).typedReportSnapshot) return null;
  const notes = parseJsonObject(row.structured_notes);
  const free = !notes.joinedReportRecordId || notes.joinedReportRecordId === record.id;
  return free && visitWasPerformed(notes.visitOutcome) && reachesCustomer(notes) ? { id: row.id, told: TOLD.includes(notes.completionSmsStatus) } : null;
}

const mergeNotes = (trx, id, patch, extra = {}) => trx('service_records').where({ id }).update({
  structured_notes: trx.raw("COALESCE(structured_notes::jsonb, '{}'::jsonb) || ?::jsonb", [JSON.stringify(patch)]), ...extra,
});

/**
 * Joins the bait station record to the pest report and says whether the pest visit's text already told the customer.
 * `payLinkOwed`: this visit's own text would carry its pay link, so it still goes out. Mutates `record.structured_notes`
 * and `notes` (the completion's own copy, which its later text writes spread back). Never throws.
 */
async function joinPestReport({ body, record, notes, findingsType, payLinkOwed, alreadyTold }, conn) {
  const finishedWith = body?.finishedWith;
  if (!finishPestAndBaitLive() || findingsType !== BAIT_TYPE || !isUuid(finishedWith) || record.status !== 'completed'
    || notes.visitOutcome === CUSTOMER_DECLINED || !reachesCustomer(notes)) return alreadyTold;
  try {
    const joined = await conn.transaction(async (trx) => {
      const host = await hostRecord(trx, { finishedWith, record });
      if (!host) return null;
      await mergeNotes(trx, host.id, { joinedReportRecordId: record.id }, { pdf_storage_key: null });
      const patch = { reportedOnServiceRecordId: host.id };
      // The report email attaches the PDF as it is when the worker sends it: one still waiting carries this section too.
      // Locked until the join commits: the worker skips a locked row, and one it already claimed is no longer waiting.
      const waiting = await trx('service_report_deliveries').where({ service_record_id: host.id, channel: 'email', status: 'queued' })
        .forUpdate().first('id');
      if (waiting) patch.serviceReportV1EmailStatus = 'skipped';
      await mergeNotes(trx, record.id, patch);
      return { patch, told: host.told };
    });
    if (!joined) return alreadyTold;
    record.structured_notes = { ...parseJsonObject(record.structured_notes), ...joined.patch };
    Object.assign(notes, joined.patch);
    return alreadyTold || (joined.told && !payLinkOwed);
  } catch (err) {
    logger.warn(`[finished-together] bait station record ${record.id} keeps its own report: ${err.message}`);
    return alreadyTold;
  }
}

// The bait station record joined to this pest report, or null.
async function joinedBaitRecord(service, conn) {
  const recordId = parseJsonObject(service.structured_notes).joinedReportRecordId;
  if (!isUuid(recordId)) return null;
  const row = await conn('service_records').where({ id: recordId, customer_id: service.customer_id }).first();
  const snapshot = parseJsonObject(row?.service_data).typedReportSnapshot;
  if (snapshot?.type !== BAIT_TYPE || !reachesCustomer(parseJsonObject(row.structured_notes))) return null;
  return { row, serviceName: row.service_type, snapshot: { ...snapshot, delivery: 'auto_send', recordId: row.id } };
}

const frozenProductFacts = (...identities) => {
  const facts = identities.map((identity) => identity?.productFacts).filter(Boolean);
  return facts.length ? Object.assign({}, ...facts) : null;
};

/**
 * What a report prints beside its own service: `companions` (its companion snapshots, then the joined bait station
 * visit's), `serviceNames` (the joined visit's name), `stationRecordId` and `stationVisitId` (the record and visit whose station checks its map shows),
 * `productRows` (whose applied products it lists), `productFacts` (their label facts, frozen by each completion) and
 * `visitOf` (the visit a companion belongs to: the joined visit's outcome, notes and scores are its own record's).
 */
async function reportSections(service, serviceData, conn) {
  const { readReportIdentitySnapshot } = require('./service-report/report-identity-snapshot');
  const own = Array.isArray(serviceData.companionReportSnapshots) ? serviceData.companionReportSnapshots : [];
  const joined = await joinedBaitRecord(service, conn);
  return {
    companions: [...own, joined?.snapshot].filter((snapshot) => snapshot && typeof snapshot === 'object' && snapshot.type),
    serviceNames: joined ? [joined.serviceName] : [],
    stationRecordId: joined ? joined.row.id : service.id,
    stationVisitId: (joined?.row || service).scheduled_service_id,
    productRows: joined ? (query) => query.whereIn('service_record_id', [service.id, joined.row.id]) : { service_record_id: service.id },
    productFacts: frozenProductFacts(service.report_identity_snapshot, joined && readReportIdentitySnapshot(joined.row)),
    visitOf: (snapshot) => (snapshot.recordId ? { ...service, ...joined.row } : service),
  };
}

// The station map a report prints, for its PDF cache key: whose checks, and the joined form's type.
function joinedStationMap(service) {
  const { joinedReportRecordId } = parseJsonObject(service.structured_notes);
  return { recordId: joinedReportRecordId || service.id, types: joinedReportRecordId ? [BAIT_TYPE] : [] };
}

// The schedule row's `finishWithPestEnabled`: this bait station visit may be finished on the same stop's pest sheet.
const finishWithPestOffered = (profile) => finishPestAndBaitLive() && profile?.findingsType === BAIT_TYPE
  && require('./visit-station-facts').stationFastCompleteEnabled(profile);

module.exports = { joinPestReport, reportSections, joinedStationMap, finishWithPestOffered };
