'use strict';

// A technician's certificates and course hours: what is on file, the hours each renewal needs, and the renewal status.
// The math is pure: dates are calendar text ('YYYY-MM-DD', Eastern) and `today` is passed in.
//
// Where the numbers come from (re-read 2026-12-21, 2026 statutes):
//  - F.S. 482.111(10): a certified operator needs 2 core hours and 2 hours in EACH category for the yearly renewal.
//  - F.S. 482.111(4): not renewed within 60 days after it expires = a new exam. The older rule text (5E-14.132) says 180
//    days; the statute wins.
//  - F.S. 482.1562: a fertilizer certificate runs 4 years; the renewal needs 4 hours, at least 2 of them on fertilizer.
//  - F.S. 482.091(10): a certified operator is exempt from the ID card's 4 classroom hours and 2 yearly hours. The ID card
//    itself and the 5 field days still apply.
// A date nobody entered stays unknown. Nothing here fills one in.
const { addMonthsSameDay, dateOnlyString } = require('../utils/date-only');
const { TRAINING_CATEGORIES, addDays, daysBetween } = require('./technician-training-dates');

const CERTIFICATE_KINDS = Object.freeze(['certified_operator', 'fertilizer', 'county_fertilizer', 'wdo_training']);
const COUNTIES = Object.freeze(['Manatee', 'Sarasota', 'Charlotte']);
const COURSE_CREDITS = Object.freeze(['Core', ...TRAINING_CATEGORIES, 'Fertilizer']);
const CYCLE_MONTHS = Object.freeze({ certified_operator: 12, fertilizer: 48 });
const OPERATOR_HOURS_EACH = 2;
const FERTILIZER_HOURS = 4;
const FERTILIZER_TOPIC_HOURS = 2;
const OPERATOR_RENEW_DAYS = 60;
const DUE_SOON_DAYS = 60;

const round = (hours) => Math.round(hours * 100) / 100;

// Hours count for one renewal only: those after the later of the cycle start and the day the certificate was last issued or
// renewed. A course taken in the 60 days after an expiry pays for that late renewal, not for the next one too.
function cycleStart(cert) {
  const start = addMonthsSameDay(cert.expires_on, -CYCLE_MONTHS[cert.kind]);
  const issued = dateOnlyString(cert.issued_on);
  return issued && issued > start ? issued : start;
}

// The hours this renewal needs: [{ label, need, have }], how many are still missing, and whether all are met. Null when the kind needs no hours or the
// expiry is unknown. An operator certificate with no categories entered is never "met": its need is unknown.
function renewalHours(cert, courses) {
  if (!CYCLE_MONTHS[cert.kind] || !dateOnlyString(cert.expires_on)) return null;
  const start = cycleStart(cert);
  const counted = (courses || []).filter((course) => dateOnlyString(course.course_date) > start);
  const have = (...credits) => round(counted.filter((c) => credits.includes(c.credit)).reduce((sum, c) => sum + Number(c.hours), 0));
  const categories = cert.categories || [];
  const lines = cert.kind === 'certified_operator'
    ? ['Core', ...categories].map((credit) => ({ label: credit, need: OPERATOR_HOURS_EACH, have: have(credit) }))
    : [
      { label: 'Fertilizer', need: FERTILIZER_TOPIC_HOURS, have: have('Fertilizer') },
      { label: 'Core and fertilizer', need: FERTILIZER_HOURS, have: have('Core', 'Fertilizer') },
    ];
  const needKnown = cert.kind !== 'certified_operator' || categories.length > 0;
  // Operator lines are separate needs and add up; a missing fertilizer hour also fills the 4-hour total, so the larger gap counts.
  const gaps = lines.map((line) => Math.max(0, line.need - line.have));
  const missing = round(cert.kind === 'certified_operator' ? gaps.reduce((sum, gap) => sum + gap, 0) : Math.max(...gaps));
  return { countsAfter: start, needKnown, lines, missing, met: needKnown && missing === 0 };
}

// active | due_soon (60 days or fewer) | expired | new_exam_required (operator, over 60 days late). Null: no expiry entered.
function certificateStatus(cert, today) {
  const left = daysBetween(today, cert.expires_on);
  if (left === null) return null;
  if (left < 0) return cert.kind === 'certified_operator' && left < -OPERATOR_RENEW_DAYS ? 'new_exam_required' : 'expired';
  return left <= DUE_SOON_DAYS ? 'due_soon' : 'active';
}

const operatorRenewBy = (cert) => (cert.kind === 'certified_operator' ? addDays(cert.expires_on, OPERATOR_RENEW_DAYS) : null);

// Exempt only while an operator certificate is known to be current: no expiry entered, or an expired one, keeps the classes due.
function hasCurrentOperatorCertificate(certificates, today) {
  return (certificates || []).some((cert) => cert.kind === 'certified_operator'
    && ['active', 'due_soon'].includes(certificateStatus(cert, today)));
}

function certificateView(cert, courses, today) {
  return {
    id: cert.id,
    kind: cert.kind,
    county: cert.county || null,
    categories: cert.categories || [],
    issuedOn: cert.issued_on || null,
    expiresOn: cert.expires_on || null,
    renewBy: operatorRenewBy(cert),
    status: certificateStatus(cert, today),
    hours: renewalHours(cert, courses),
    proofDocumentId: cert.proof_document_id || null,
  };
}

const courseView = (course) => ({
  id: course.id,
  courseDate: course.course_date,
  provider: course.provider,
  subject: course.subject,
  credit: course.credit,
  hours: Number(course.hours),
  proofDocumentId: course.proof_document_id || null,
});

// Certificates and courses for these technicians: (technicianId) => { certificates, courses }.
async function certificateRecords(conn, technicianIds) {
  if (!technicianIds.length) return () => ({ certificates: [], courses: [] });
  const day = (column) => conn.raw(`to_char(${column}, 'YYYY-MM-DD') as ${column}`);
  // Read back under the rule it was saved with: a file later moved to another person or archived is no longer this one's proof.
  const ownProof = (table) => conn.raw(`(SELECT d.id FROM company_documents d WHERE d.id = ${table}.proof_document_id
    AND d.technician_id = ${table}.technician_id AND d.is_archived = false) AS proof_document_id`);
  const certificates = await conn('technician_certificates').whereIn('technician_id', technicianIds)
    .select('id', 'technician_id', 'kind', 'county', 'categories', ownProof('technician_certificates'), day('issued_on'), day('expires_on'))
    .orderBy([{ column: 'kind' }, { column: 'county' }]);
  const courses = await conn('technician_course_hours').whereIn('technician_id', technicianIds)
    .select('id', 'technician_id', 'provider', 'subject', 'credit', 'hours', ownProof('technician_course_hours'), day('course_date'))
    .orderBy([{ column: 'course_date', order: 'desc' }, { column: 'credit' }]);
  const of = (rows, id) => rows.filter((row) => row.technician_id === id);
  return (id) => ({ certificates: of(certificates, id), courses: of(courses, id) });
}

module.exports = {
  CERTIFICATE_KINDS,
  COUNTIES,
  COURSE_CREDITS,
  OPERATOR_RENEW_DAYS,
  renewalHours,
  certificateStatus,
  operatorRenewBy,
  hasCurrentOperatorCertificate,
  certificateView,
  courseView,
  certificateRecords,
};
