'use strict';

/**
 * A rodent or termite bait station visit finished on the same sheet as the pest visit of the same stop
 * (GATE_FINISH_PEST_AND_BAIT, owner 2026-12-24; GATE_FINISH_PEST_AND_TERMITE, owner 2026-12-26). With both gates on, a
 * stop with all three is finished on one sheet.
 *
 * They stay separate visits: each has its own completion, record, price and invoice. The pest visit is finished
 * first, as always. The bait station completion then names it (`finishedWith`), and its results join the pest report as
 * a section, so the customer gets one text and one report. The pest report takes one section of each kind. The link is
 * one pair of keys in the two records' notes:
 *   the pest record    joinedReportRecordId     -> the rodent bait station record
 *                      joinedTermiteRecordId    -> the termite bait station record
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
const { finishPestAndBaitLive, finishPestAndTermiteLive } = require('../config/feature-gates');
const { parseJsonObject } = require('./job-costing');
const { CUSTOMER_DECLINED, visitWasPerformed } = require('./visit-outcomes');

// The visits a pest report takes a section from, in the order it prints them: the key their record is kept under, and
// the gate that lets a new one join.
const SECTIONS = {
  termite_bait_station: { key: 'joinedTermiteRecordId', live: finishPestAndTermiteLive },
  rodent_bait_station: { key: 'joinedReportRecordId', live: finishPestAndBaitLive },
};
const sectionLive = (type) => Object.hasOwn(SECTIONS, type) && SECTIONS[type].live();
// 'deferred': the text waits for the morning on the scheduled rail, which then owns it.
const TOLD = ['sent', 'deferred'];

// A report staff keep from the customer (internal only, switched off, or held) neither joins nor takes a section.
const reachesCustomer = (notes) => notes.reportHeld !== true && (notes.typedReportDelivery || 'auto_send') === 'auto_send';

const visitRef = (conn, id) => conn('scheduled_services').where({ id })
  .first('id', 'customer_id', 'property_id', 'technician_id', conn.raw("to_char(scheduled_date, 'YYYY-MM-DD') as day"));

// The finished pest record this bait station record may join, or null. Locks it: one pest report takes one section of a kind.
async function hostRecord(trx, { finishedWith, record, key }) {
  const [host, own] = await Promise.all([visitRef(trx, finishedWith), visitRef(trx, record.scheduled_service_id)]);
  if (!sameTextDay(host, own, { sameTechnician: true })) return null;
  const row = await trx('service_records').where({ scheduled_service_id: host.id, status: 'completed', service_line: 'pest' })
    .whereNotNull('report_view_token').orderBy('created_at', 'desc').forUpdate().first('id', 'structured_notes', 'service_data');
  if (!row || parseJsonObject(row.service_data).typedReportSnapshot) return null;
  const notes = parseJsonObject(row.structured_notes);
  const free = !notes[key] || notes[key] === record.id;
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
  if (!sectionLive(findingsType) || !isUuid(finishedWith) || record.status !== 'completed'
    || notes.visitOutcome === CUSTOMER_DECLINED || !reachesCustomer(notes)) return alreadyTold;
  const { key } = SECTIONS[findingsType];
  try {
    const joined = await conn.transaction(async (trx) => {
      const host = await hostRecord(trx, { finishedWith, record, key });
      if (!host) return null;
      await mergeNotes(trx, host.id, { [key]: record.id }, { pdf_storage_key: null });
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

/** Joins a finished visit to the stop's reports: a bait station section on the pest report, then the stop's one text. */
async function joinReports(input, conn) {
  const alreadyTold = await joinPestReport(input, conn);
  return require('./stop-reports').joinStop({ ...input, alreadyTold }, conn);
}

// Every section's record a pest report names, in the order it prints them.
function joinedSections(service) {
  const notes = parseJsonObject(service?.structured_notes);
  return Object.entries(SECTIONS).map(([type, { key }]) => ({ type, recordId: notes[key] })).filter(({ recordId }) => isUuid(recordId));
}

// One joined bait station record, or null.
async function joinedRecord(service, { type, recordId }, conn) {
  const row = await conn('service_records').where({ id: recordId, customer_id: service.customer_id }).first();
  const snapshot = parseJsonObject(row?.service_data).typedReportSnapshot;
  if (snapshot?.type !== type || !reachesCustomer(parseJsonObject(row.structured_notes))) return null;
  return { row, serviceName: row.service_type, snapshot: { ...snapshot, delivery: 'auto_send', recordId: row.id } };
}

const frozenProductFacts = (...identities) => {
  const facts = identities.map((identity) => identity?.productFacts).filter(Boolean);
  return facts.length ? Object.assign({}, ...facts) : null;
};

/**
 * What a report prints beside its own service: `companions` (its companion snapshots, then the joined bait station
 * visits'), `serviceNames` (the joined visits' names), `stationChecks` (which station checks its maps
 * show), `extraMapTypes` (a joined form past the first, whose stations get a map of their own), `productRows` (whose
 * applied products it lists), `productFacts` (their label facts, frozen by each completion) and `visitOf` (the visit a
 * companion belongs to: the joined visit's outcome, notes and scores are its own record's).
 */
async function reportSections(service, serviceData, conn) {
  const { readReportIdentitySnapshot } = require('./service-report/report-identity-snapshot');
  const own = Array.isArray(serviceData.companionReportSnapshots) ? serviceData.companionReportSnapshots : [];
  const joined = (await Promise.all(joinedSections(service).map((section) => joinedRecord(service, section, conn)))).filter(Boolean);
  const rows = new Map(joined.map(({ row }) => [row.id, row]));
  return {
    companions: [...own, ...joined.map(({ snapshot }) => snapshot)].filter((snapshot) => snapshot && typeof snapshot === 'object' && snapshot.type),
    serviceNames: joined.map(({ serviceName }) => serviceName),
    stationChecks: joined.length ? (query) => query.whereIn('service_record_id', [...rows.keys()]) : { service_record_id: service.id },
    // With two joined, each map reads its own visit's checks: a visit that saved none must read as not checked.
    stationChecksFor: (checks, shows) => (joined.length > 1
      ? checks.filter((check) => joined.some(({ row, snapshot }) => row.id === check.service_record_id && shows(snapshot.type))) : checks),
    extraMapTypes: joined.slice(1).map(({ snapshot }) => snapshot.type),
    productRows: joined.length ? (query) => query.whereIn('service_record_id', [service.id, ...rows.keys()]) : { service_record_id: service.id },
    // Each visit's own late products are left off, by its own notes, read after the products: one added in between is on them.
    withoutLateLines: async (products) => {
      // Only a product recorded minutes ago can be newer than the notes this report started from.
      const justAdded = products.some((row) => Date.now() - new Date(row.created_at || 0) < 10 * 60 * 1000);
      const loaded = (id) => (rows.get(id) || service).structured_notes;
      const read = async (id) => [id, justAdded ? (await conn('service_records').where({ id }).first('structured_notes'))?.structured_notes : loaded(id)];
      const notes = new Map(await Promise.all([service.id, ...rows.keys()].map(read)));
      return products.filter((row) => (
        require('./lawn-weed-mix').withoutLateLines([row], notes.get(row.service_record_id) || service.structured_notes).length > 0));
    },
    productFacts: frozenProductFacts(service.report_identity_snapshot, ...joined.map(({ row }) => readReportIdentitySnapshot(row))),
    visitOf: (snapshot) => (snapshot.recordId ? { ...service, ...rows.get(snapshot.recordId) } : service),
  };
}

// The station maps a report prints, for its PDF cache key: whose checks, and the joined forms' types.
function joinedStationMap(service) {
  const sections = joinedSections(service);
  return { recordIds: sections.length ? sections.map(({ recordId }) => recordId) : [service.id], types: sections.map(({ type }) => type) };
}

// The schedule row's `finishWithPestEnabled`: this bait station visit may be finished on the same stop's pest sheet.
const finishWithPestOffered = (profile) => sectionLive(profile?.findingsType)
  && require('./visit-station-facts').stationFastCompleteEnabled(profile);

module.exports = { joinReports, joinPestReport, reportSections, joinedSections, joinedStationMap, finishWithPestOffered };
