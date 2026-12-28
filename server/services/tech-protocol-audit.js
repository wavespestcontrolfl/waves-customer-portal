/**
 * The visits a protocol check looks at, and the owner's old hand marks on them (Tech Rewards Plan D5-3). The marks were made on
 * the Audit tab until 2026-12-28, when lawn-protocol-check.js took it over; the rows in tech_protocol_audits stay, and the
 * protocol-audit part of the season score (tech-rewards-scores.js readAudit) still reads them. Reads only.
 *
 * Eligible visit (the same visit the score's callbacks part counts): ONE visit per
 * scheduled_service_id, from its newest completed performed (shared list in visit-outcomes.js)
 * record that is not a callback, the technician on the record, service date in the days asked for,
 * not an internal test customer. Lawn and tree & shrub only: the record's frozen
 * service_line, else detectServiceLine (the completion report's own classifier) on its service type.
 *
 * A mark stores what the owner reviewed: reviewed_record_id (the visit's canonical record) and evidence_fingerprint
 * (sha256 of the evidence the board showed: photos, products and rates, counts, area, protocol version and window).
 * It counts only while both still match; an old row with NULLs keeps the earlier rule (markIsCurrent).
 */
const crypto = require('crypto');
const db = require('../models/db');
const { etMonthEnd, parseETDateTime } = require('../utils/datetime-et');
const { PERFORMED_OUTCOME_SQL, VISIT_IS_CALLBACK_SQL } = require('./callback-credit');
const { detectServiceLine } = require('./service-report/service-line-configs');
const { _private: { internalTestVisitSql } } = require('./completion-record-invariants');

const SAMPLE_SIZE = 5;
const AUDIT_LINES = Object.freeze(['lawn', 'tree_shrub']);
const MAX_PHOTOS_PER_VISIT = 12;
/**
 * Eligible visits (see the header) from day `from` to day `to`, both counted, optionally of one technician.
 * Rows carry line, and month = the visit's ET calendar month as 'YYYY-MM-01'.
 */
async function eligibleVisits({ from, to, technicianId = null }, conn = db) {
  // The visit's canonical record (the newest completed performed non-callback sibling) is chosen FIRST over the
  // whole visit; only then do the day and technician filters apply to it. A visit is a candidate when
  // any of its records is dated in the days asked for (the candidate list is bounded before the newest is picked).
  const { rows } = await conn.raw(`
    SELECT c.scheduled_service_id, c.id AS record_id, c.technician_id, c.customer_id,
           c.service_type, c.service_line, c.protocol_name, c.area_serviced_sqft,
           to_char(c.service_date, 'YYYY-MM-DD') AS service_date,
           to_char(date_trunc('month', c.service_date), 'YYYY-MM-DD') AS month, c.created_at AS record_created_at
      FROM (
        SELECT DISTINCT ON (sr.scheduled_service_id) sr.*
          FROM service_records sr
          JOIN scheduled_services ss ON ss.id = sr.scheduled_service_id
         WHERE sr.status = 'completed'
           AND NOT ${VISIT_IS_CALLBACK_SQL('sr')}
           AND ${PERFORMED_OUTCOME_SQL('sr')}
           AND NOT (${internalTestVisitSql('sr')})
           AND sr.scheduled_service_id IN (SELECT y.scheduled_service_id FROM service_records y WHERE y.scheduled_service_id IS NOT NULL
                                           AND y.service_date BETWEEN ?::date AND ?::date)
         ORDER BY sr.scheduled_service_id, sr.created_at DESC, sr.id DESC
      ) c
     WHERE c.technician_id IS NOT NULL AND c.service_date BETWEEN ?::date AND ?::date
       ${technicianId ? 'AND c.technician_id = ?' : ''}`, [from, to, from, to, ...(technicianId ? [technicianId] : [])]);
  // the technician check runs AFTER the newest record is picked: a newest record with no technician makes the
  // visit unauditable instead of letting an older assigned sibling put it in that technician's sample
  return rows.map((row) => ({ ...row, line: row.service_line || detectServiceLine(row.service_type) })).filter(({ line }) => AUDIT_LINES.includes(line));
}

const sampleRank = (technicianId, monthStart, visitId) => crypto.createHash('sha256')
  .update(`${technicianId}:${monthStart}:${visitId}`).digest('hex');

const compareRank = (x, y) => (x.rank < y.rank ? -1 : x.rank > y.rank ? 1 : 0);

/**
 * A mark counts only while it matches its visit's CURRENT eligible record (the ONE eligibility, eligibleVisits):
 * the same technician and ET month; the record the owner reviewed (reviewed_record_id) is still the canonical one,
 * or, on an old row with none stored, no record was made after the mark; and the evidence the owner saw is unchanged
 * (evidence_fingerprint, when stored; a v1 or v2 digest, see fingerprintMatches). A moved visit leaves the old technician's score; a replaced record or a
 * changed photo set asks for a new mark. A row whose visit was deleted (scheduled_service_id NULL) keeps counting:
 * nothing is left to compare it with. Pure.
 */
function markIsCurrent(mark, visit, evidence) {
  if (!mark.scheduled_service_id) return true;
  if (!visit || mark.technician_id !== visit.technician_id || mark.month !== visit.month) return false;
  if (mark.reviewed_record_id) {
    if (mark.reviewed_record_id !== visit.record_id) return false;
  } else if (new Date(visit.record_created_at).getTime() > new Date(mark.audited_at).getTime()) {
    return false;
  }
  return !mark.evidence_fingerprint || fingerprintMatches(mark.evidence_fingerprint, evidence);
}

/**
 * The marks of a technician that count toward the score, for audit months fromMonth..toMonth ('YYYY-MM-01'): the current ones
 * (markIsCurrent), at most SAMPLE_SIZE per month, the lowest sample ranks first, so a visit that returns to a technician can
 * never make a sixth counted mark. In sample-rank order per month.
 */
async function countedMarks(technicianId, { fromMonth, toMonth }, conn = db) {
  const { rows } = await conn.raw(
    `SELECT id, scheduled_service_id, technician_id, result, audited_at, reviewed_record_id, evidence_fingerprint,
            to_char(audit_month, 'YYYY-MM-DD') AS month
       FROM tech_protocol_audits
      WHERE technician_id = ? AND audit_month >= ?::date AND audit_month <= ?::date`,
    [technicianId, fromMonth, toMonth],
  );
  const counted = [];
  for (const month of [...new Set(rows.map((r) => r.month))]) {
    const own = await eligibleVisits({ from: month, to: etMonthEnd(parseETDateTime(`${month}T12:00`)), technicianId }, conn);
    const visits = new Map(own.map((v) => [v.scheduled_service_id, v]));
    const monthRows = rows.filter((r) => r.month === month);
    // the evidence is read only for visits whose mark stored a fingerprint
    const evidence = await loadEvidence(
      monthRows.filter((r) => r.evidence_fingerprint && visits.has(r.scheduled_service_id)).map((r) => visits.get(r.scheduled_service_id)), conn);
    counted.push(...monthRows
      .map((mark) => ({ mark, rank: sampleRank(technicianId, month, mark.scheduled_service_id || mark.id) }))
      .sort(compareRank)
      .filter(({ mark }) => markIsCurrent(mark, visits.get(mark.scheduled_service_id), evidence.get(mark.scheduled_service_id)))
      .slice(0, SAMPLE_SIZE).map(({ mark }) => mark));
  }
  return counted;
}

// The frozen lawn protocol assignment of each visit (version and window) from the report module's own batched reader
// (service-report/report-data.js resolveRecordedProtocolAssignments: the ledger row, else the visit's pin). null = not recorded.
async function protocolAssignments(rows, conn) {
  const { resolveRecordedProtocolAssignments } = require('./service-report/report-data');
  const found = await resolveRecordedProtocolAssignments(conn, rows.map((r) => ({ id: r.record_id, scheduled_service_id: r.scheduled_service_id })));
  return new Map(rows.map((r) => {
    const a = found.get(r.record_id);
    return [r.scheduled_service_id, a.version || a.windowKey || a.windowTitle ? a : null];
  }));
}

// Everything the board showed for the canonical records of `rows`, except names and signed photo links:
// products with rate, area and targets, every photo (id, type, caption, key), counts, area and the protocol assignment.
async function loadEvidence(rows, conn = db) {
  const out = new Map();
  if (!rows.length) return out;
  const recordIds = rows.map((row) => row.record_id);
  const [products, photos, protocols] = await Promise.all([
    conn('service_products').whereIn('service_record_id', recordIds).orderBy('applied_at')
      .select('service_record_id', 'product_name', 'application_rate', 'rate_unit', 'total_amount', 'amount_unit',
        'application_area', 'area_value', 'area_unit', 'targets'),
    conn('service_photos').whereIn('service_record_id', recordIds).orderBy([{ column: 'sort_order' }, { column: 'created_at' }, { column: 'id' }])
      .select('id', 'service_record_id', 'photo_type', 's3_key', 'caption'),
    protocolAssignments(rows, conn),
  ]);
  for (const row of rows) {
    const own = products.filter((p) => p.service_record_id === row.record_id);
    const ownPhotos = photos.filter((p) => p.service_record_id === row.record_id);
    const photosByType = {};
    for (const p of ownPhotos) photosByType[p.photo_type] = (photosByType[p.photo_type] || 0) + 1;
    out.set(row.scheduled_service_id, {
      recordId: row.record_id,
      serviceDate: row.service_date,
      serviceType: row.service_type,
      serviceLine: row.line,
      protocolName: row.protocol_name || null,
      protocol: protocols.get(row.scheduled_service_id),
      areaSqft: row.area_serviced_sqft ?? null,
      products: own.map((p) => ({
        name: p.product_name,
        rate: p.application_rate == null ? null : Number(p.application_rate),
        rateUnit: p.rate_unit || null,
        totalAmount: p.total_amount == null ? null : Number(p.total_amount),
        amountUnit: p.amount_unit || null,
        area: p.area_value == null ? (p.application_area || null) : `${Number(p.area_value)} ${p.area_unit || ''}`.trim(),
        targets: p.targets || [],
      })),
      counts: { products: own.length, photos: ownPhotos.length, photosByType },
      photoRows: ownPhotos.map((p) => ({ id: p.id, type: p.photo_type, caption: p.caption || null, key: p.s3_key || null })),
    });
  }
  return out;
}

/**
 * The v1 fingerprint (the format of the first protocol-audit marks, #8168): sha256 of the evidence in a fixed order:
 * photos sorted by id, products by name then rate (targets sorted), then the counts, area, protocol version and window.
 * Kept EXACTLY as it was so a mark stored without a prefix still compares. Pure.
 */
function evidenceFingerprintV1(evidence) {
  const text = (value) => String(value ?? '');
  const products = evidence.products
    .map((p) => [p.name, p.rate, p.rateUnit, p.totalAmount, p.amountUnit, p.area, [...p.targets].sort()])
    .sort((a, b) => text(JSON.stringify(a)).localeCompare(text(JSON.stringify(b))));
  const photos = evidence.photoRows.map((p) => [p.id, p.type, p.caption, p.key]).sort((a, b) => text(a[0]).localeCompare(text(b[0])));
  const protocol = evidence.protocol ? [evidence.protocol.version, evidence.protocol.windowKey, evidence.protocol.windowTitle] : null;
  return crypto.createHash('sha256').update(JSON.stringify({
    v: 1,
    record: evidence.recordId,
    date: evidence.serviceDate,
    type: evidence.serviceType,
    line: evidence.serviceLine,
    protocolName: evidence.protocolName,
    protocol,
    area: evidence.areaSqft,
    counts: [evidence.counts.products, evidence.counts.photos, Object.entries(evidence.counts.photosByType).sort()],
    products,
    photos,
  })).digest('hex');
}

/**
 * The v2 fingerprint, 'v2:<sha256>': the v1 digest plus the photos the board showed, in the order it showed them
 * (the first MAX_PHOTOS_PER_VISIT). Pure.
 */
const evidenceFingerprintV2 = (evidence) => `v2:${crypto.createHash('sha256').update(JSON.stringify({
  v: 2,
  base: evidenceFingerprintV1(evidence),
  shown: evidence.photoRows.slice(0, MAX_PHOTOS_PER_VISIT).map((p) => p.id),
})).digest('hex')}`;

/** Whether a stored or submitted fingerprint matches the evidence: a 'v2:' one by the v2 rule, an unprefixed one (a v1 mark) by v1. Pure. */
const fingerprintMatches = (stored, evidence) => stored === (String(stored).startsWith('v2:') ? evidenceFingerprintV2(evidence) : evidenceFingerprintV1(evidence));

module.exports = { _private: { evidenceFingerprintV1, evidenceFingerprintV2, loadEvidence }, eligibleVisits, countedMarks };
