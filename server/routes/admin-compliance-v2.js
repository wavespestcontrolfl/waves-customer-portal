const express = require('express');
const router = express.Router();
const db = require('../models/db');
const logger = require('../services/logger');
const ComplianceService = require('../services/compliance');
const LimitChecker = require('../services/application-limits');

function pickServiceContext(body) {
  const out = {};
  for (const key of ['serviceLine', 'serviceType', 'serviceKey', 'serviceCategory']) {
    if (body?.[key]) out[key] = body[key];
  }
  return out;
}
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const { validDateOnly } = require('../utils/date-only');
const { etDateString, etCalendarDaysUntil } = require('../utils/datetime-et');
const training = require('../services/technician-training-dates');
const { recordAuditEvent } = require('../services/audit-log');
const certificates = require('../services/technician-certificates');
const soloClearance = require('../services/technician-solo-clearance');
const { buildIdCardApplicationPdf } = require('../services/pdf/id-card-application-pdf');
const { ibFullAccess, requireFullAccess } = require('../services/intelligence-bar/ib-access');

// Four more dates a license update may carry (F.S. 482.091).
const TRAINING_DATE_FIELDS = ['id_card_applied_on', 'id_card_issued_on', 'classroom_hours_done_on', 'renewal_training_done_on'];
const LICENSE_UPDATE_FIELDS = new Set(['fl_applicator_license', 'license_expiry', 'license_categories', ...TRAINING_DATE_FIELDS]);
const dateText = (column) => db.raw(`to_char(${column}, 'YYYY-MM-DD') as ${column}`);

function parseLicenseCategories(value) {
  if (value == null) return null;
  if (!Array.isArray(value) || value.length > 20) return undefined;
  const categories = [];
  for (const item of value) {
    if (typeof item !== 'string') return undefined;
    const category = item.trim();
    if (!category || category.length > 100) return undefined;
    if (!categories.includes(category)) categories.push(category);
  }
  return categories;
}

function licenseResponse(tech) {
  let licenseCategories = tech.license_categories;
  if (typeof licenseCategories === 'string') {
    try { licenseCategories = JSON.parse(licenseCategories); } catch { licenseCategories = null; }
  }
  return {
    id: tech.id,
    license: tech.fl_applicator_license,
    licenseExpiry: tech.license_expiry,
    licenseCategories,
  };
}

router.use(adminAuthenticate, requireAdmin);

// GET /api/admin/compliance-v2/applications — paginated with filters
router.get('/applications', async (req, res, next) => {
  try {
    const { startDate, endDate, technicianId, customerId, productName, limit, offset } = req.query;
    const result = await ComplianceService.getApplications({
      startDate, endDate, technicianId, customerId, productName,
      limit: parseInt(limit) || 50,
      offset: parseInt(offset) || 0,
    });
    res.json(result);
  } catch (err) { next(err); }
});

// GET /api/admin/compliance-v2/report — DACS compliance report
router.get('/report', async (req, res, next) => {
  try {
    const { startDate, endDate } = req.query;
    const report = await ComplianceService.getDacsReport(startDate, endDate);
    res.json(report);
  } catch (err) { next(err); }
});

// GET /api/admin/compliance-v2/report/export — CSV download
router.get('/report/export', async (req, res, next) => {
  try {
    const { startDate, endDate } = req.query;
    const csv = await ComplianceService.exportDacsCSV(startDate, endDate);
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="dacs-report-${startDate || 'ytd'}-to-${endDate || 'today'}.csv"`);
    res.send(csv);
  } catch (err) { next(err); }
});

// GET /api/admin/compliance-v2/product-limits — product limits for customer
router.get('/product-limits', async (req, res, next) => {
  try {
    const { customer_id } = req.query;
    if (!customer_id) return res.status(400).json({ error: 'customer_id required' });
    const result = await ComplianceService.getProductLimits(customer_id);
    res.json(result);
  } catch (err) { next(err); }
});

// POST /api/admin/compliance-v2/check-limits — check proposed products
router.post('/check-limits', async (req, res, next) => {
  try {
    const { customerId, products, propertyId = null } = req.body;
    if (!customerId || !products?.length) return res.status(400).json({ error: 'customerId and products required' });
    // A named property must be a UUID and one of THIS customer's properties: a yearly count is that
    // lawn's, and another customer's property would read as its own history.
    if (propertyId != null) {
      if (typeof propertyId !== 'string' || !UUID_RE.test(propertyId) || !UUID_RE.test(String(customerId))) return res.status(400).json({ error: 'propertyId must be a UUID', code: 'invalid_property_id' });
      const owned = await db('customer_properties').where({ id: propertyId, customer_id: customerId }).first('id');
      if (!owned) return res.status(404).json({ error: 'That property does not belong to this customer', code: 'property_not_found' });
    }

    const serviceContext = pickServiceContext(req.body);
    const results = [];
    const lawnReads = new Map();
    for (const p of products) {
      const check = await LimitChecker.checkLimits(customerId, p.productId, new Date(), undefined, { propertyId: propertyId || null, proposal: true, ...serviceContext, lawnReads });
      results.push({ productId: p.productId, productName: p.name, ...check });
    }

    const anyBlocked = results.some(r => !r.allowed);
    res.json({ allowed: !anyBlocked, results });
  } catch (err) { next(err); }
});

// GET /api/admin/compliance-v2/nitrogen-status — nitrogen blackout status
router.get('/nitrogen-status', async (req, res, next) => {
  try {
    const result = await ComplianceService.getNitrogenStatus();
    res.json(result);
  } catch (err) { next(err); }
});

// GET /api/admin/compliance-v2/dashboard — overview stats
router.get('/dashboard', async (req, res, next) => {
  try {
    const result = await ComplianceService.getDashboard();
    res.json(result);
  } catch (err) { next(err); }
});

// Per technician with a hire date, the dates and statuses the Licenses tab shows
// (services/technician-training-dates.js). A technician with no hire date (the owner's row) gets no ID-card block.
async function trainingBlocksFor(ids, recordsOf, today) {
  const techs = await db('technicians').whereIn('id', ids).whereNotNull('hire_date')
    .select('id', ...['hire_date', 'license_expiry', ...TRAINING_DATE_FIELDS].map(dateText));
  const days = techs.length
    ? await db('technician_training_days').whereIn('technician_id', techs.map(t => t.id)).select('technician_id', 'hours', 'category', dateText('training_date'))
    : [];
  return new Map(techs.map(t => [t.id, training.technicianTrainingBlock(t, days.filter(d => d.technician_id === t.id), today, {
    certifiedOperator: certificates.hasCurrentOperatorCertificate(recordsOf(t.id).certificates, today),
  })]));
}

const certificateViews = (records, today) => records.certificates.map(cert => certificates.certificateView(cert, records.courses, today));

// GET /api/admin/compliance-v2/licenses — technician license info
router.get('/licenses', async (req, res, next) => {
  try {
    // license_expiry as YYYY-MM-DD: pg hands a DATE back as a UTC-midnight
    // Date, which the tab printed as a timestamp and the edit dialog sent back
    // to PUT, where validDateOnly refused it.
    const techs = await db('technicians')
      .select('id', 'name', 'email', 'phone', 'fl_applicator_license', dateText('license_expiry'), 'license_categories', 'active');
    const now = new Date();
    const today = etDateString();
    const recordsOf = await certificates.certificateRecords(db, techs.map(t => t.id));
    const trainingBlocks = await trainingBlocksFor(techs.map(t => t.id), recordsOf, today);
    res.json({
      technicians: techs.map(t => {
        let licenseStatus = 'none';
        if (t.fl_applicator_license) {
          if (!t.license_expiry) licenseStatus = 'active';
          else {
            // ET calendar days: a license is valid THROUGH its expiry day
            // (repo rule, admin-contracts applicatorLicenseCurrent). The old
            // UTC-midnight instant math read it expired from 8 PM ET the
            // evening before (operations audit OP-14).
            const daysLeft = etCalendarDaysUntil(t.license_expiry, now);
            if (daysLeft < 0) licenseStatus = 'expired';
            else if (daysLeft <= 90) licenseStatus = 'expiring_soon';
            else licenseStatus = 'active';
          }
        }
        return {
          id: t.id,
          name: t.name,
          email: t.email,
          phone: t.phone,
          license: t.fl_applicator_license,
          licenseExpiry: t.license_expiry,
          licenseCategories: t.license_categories,
          licenseStatus,
          active: t.active,
          certificates: certificateViews(recordsOf(t.id), today),
          ...(trainingBlocks.get(t.id) || {}),
        };
      }),
    });
  } catch (err) { next(err); }
});

// The four dates on a license update (YYYY-MM-DD, or null / '' to clear).
// Each records something that already happened (applied, issued, completed), so a date after today
// (Eastern) is refused: a planned date would read as done and close its reminder.
function parseTrainingDates(body, today = etDateString()) {
  const updates = {};
  for (const field of TRAINING_DATE_FIELDS) {
    if (body[field] === undefined) continue;
    const day = body[field];
    if (day !== null && day !== '' && !validDateOnly(day)) return { error: `${field} must be a valid YYYY-MM-DD date or null` };
    if (day && day > today) return { error: `${field} cannot be in the future: enter it on the day it happens` };
    updates[field] = day || null;
  }
  return { updates };
}

// A reminder the saved record settled closes now, not at tomorrow's sweep (best effort: the daily sweep closes it otherwise).
async function closeSettledReminders(techId) {
  try {
    await require('../services/technician-training-reminders').runTechnicianTrainingReminders({ technicianId: techId, closeOnly: true });
  } catch (err) {
    logger.warn(`[technician-training-reminders] closing after a license save failed: ${err.message}`);
  }
}

// The saved license plus the four dates.
async function trainingLicenseResponse(tech, techId) {
  await closeSettledReminders(techId);
  return {
    ...licenseResponse(tech),
    idCardAppliedOn: tech.id_card_applied_on,
    idCardIssuedOn: tech.id_card_issued_on,
    classroomHoursDoneOn: tech.classroom_hours_done_on,
    renewalTrainingDoneOn: tech.renewal_training_done_on,
  };
}

// PUT /api/admin/compliance-v2/licenses/:techId — update tech license
async function updateLicense(req, res, next) {
  try {
    const techId = String(req.params.techId || '');
    if (!UUID_RE.test(techId)) {
      return res.status(400).json({ error: 'Invalid technician id' });
    }

    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: 'License update body must be an object' });
    }
    const fields = Object.keys(body);
    if (!fields.length || fields.some((field) => !LICENSE_UPDATE_FIELDS.has(field))) {
      return res.status(400).json({ error: 'Only license fields may be updated' });
    }

    const updates = {};
    if (body.fl_applicator_license !== undefined) {
      if (body.fl_applicator_license !== null && typeof body.fl_applicator_license !== 'string') {
        return res.status(400).json({ error: 'fl_applicator_license must be a string or null' });
      }
      const license = typeof body.fl_applicator_license === 'string'
        ? body.fl_applicator_license.trim()
        : '';
      if (license.length > 50) {
        return res.status(400).json({ error: 'fl_applicator_license must be 50 characters or fewer' });
      }
      updates.fl_applicator_license = license || null;
    }
    if (body.license_expiry !== undefined) {
      const expiry = body.license_expiry;
      if (expiry !== null && expiry !== '' && (typeof expiry !== 'string' || !validDateOnly(expiry))) {
        return res.status(400).json({ error: 'license_expiry must be a valid YYYY-MM-DD date or null' });
      }
      updates.license_expiry = expiry || null;
    }
    if (body.license_categories !== undefined) {
      const categories = parseLicenseCategories(body.license_categories);
      if (categories === undefined) {
        return res.status(400).json({ error: 'license_categories must be an array of short, non-empty strings or null' });
      }
      updates.license_categories = categories === null ? null : JSON.stringify(categories);
    }

    const parsed = parseTrainingDates(body);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    Object.assign(updates, parsed.updates);

    const [tech] = await db('technicians')
      .where({ id: techId })
      .update(updates)
      .returning(['id', 'fl_applicator_license', 'license_expiry', 'license_categories', ...TRAINING_DATE_FIELDS.map(dateText)]);
    if (!tech) return res.status(404).json({ error: 'Technician not found' });

    res.json({ success: true, technician: await trainingLicenseResponse(tech, techId) });
  } catch (err) { next(err); }
}

router.put('/licenses/:techId', requireAdmin, updateLicense);

// ---- The dated record of the initial five-day (40-hour) training ----
// Rule 5E-14.1421, F.A.C.: keep a written record of the initial training for 2 years (FDACS-13665, or a record of 40 hours
// with a written syllabus and the training materials).
const TRAINING_DAY_FIELDS = new Set(['training_date', 'hours', 'category', 'topics', 'trainer_name', 'materials']);
const dayView = (row) => ({
  id: row.id,
  trainingDate: row.training_date,
  hours: Number(row.hours),
  category: row.category,
  topics: row.topics,
  trainerName: row.trainer_name,
  materials: row.materials,
  createdBy: row.created_by,
  createdAt: row.created_at,
});
const TRAINING_DAY_COLUMNS = ['id', 'hours', 'category', 'topics', 'trainer_name', 'materials', 'created_by', 'created_at'];
const trainingDayRows = (techId) => db('technician_training_days').where({ technician_id: techId })
  .select(...TRAINING_DAY_COLUMNS, dateText('training_date')).orderBy([{ column: 'training_date' }, { column: 'category' }]);

function techIdParam(req, res) {
  const techId = String(req.params.techId || '');
  if (UUID_RE.test(techId)) return techId;
  res.status(400).json({ error: 'Invalid technician id' });
  return null;
}

function boundedText(value, max, required) {
  if (value === undefined || value === null || value === '') return required ? undefined : null;
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text) return required ? undefined : null;
  return text.length > max ? undefined : text;
}

// Hours in hundredths, more than 0 and at most 16. Null when the value is not that.
function parseHours(value) {
  const hours = typeof value === 'number' ? value : Number.NaN;
  if (!(hours > 0 && hours <= 16) || Math.abs(hours * 100 - Math.round(hours * 100)) > 1e-6) return null;
  return Math.round(hours * 100) / 100;
}
const HOURS_ERROR = 'hours must be more than 0 and at most 16, in hundredths';

function parseTrainingDay(body, today) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'Training day body must be an object' };
  if (Object.keys(body).some((field) => !TRAINING_DAY_FIELDS.has(field))) return { error: 'Only training day fields may be sent' };
  if (!validDateOnly(body.training_date)) return { error: 'training_date must be a valid YYYY-MM-DD date' };
  if (body.training_date > today) return { error: 'training_date cannot be in the future' };
  const hours = parseHours(body.hours);
  if (hours === null) return { error: HOURS_ERROR };
  if (!training.TRAINING_CATEGORIES.includes(body.category)) return { error: `category must be one of ${training.TRAINING_CATEGORIES.join(', ')}` };
  const topics = boundedText(body.topics, 2000, true);
  if (topics === undefined) return { error: 'topics is required (2000 characters or fewer)' };
  const trainerName = boundedText(body.trainer_name, 200, true);
  if (trainerName === undefined) return { error: 'trainer_name is required (200 characters or fewer)' };
  const materials = boundedText(body.materials, 1000, false);
  if (materials === undefined) return { error: 'materials must be text of 1000 characters or fewer' };
  return {
    row: {
      training_date: body.training_date,
      hours,
      category: body.category,
      topics,
      trainer_name: trainerName,
      materials,
    },
  };
}

// GET /api/admin/compliance-v2/licenses/:techId/training-days — the technician's dated training entries
router.get('/licenses/:techId/training-days', requireAdmin, async (req, res, next) => {
  try {
    const techId = techIdParam(req, res);
    if (!techId) return;
    const rows = await trainingDayRows(techId);
    res.json({ days: rows.map(dayView), summary: training.trainingSummary(rows) });
  } catch (err) { next(err); }
});

// POST /api/admin/compliance-v2/licenses/:techId/training-days — add a training day (one per technician, date and category)
router.post('/licenses/:techId/training-days', requireAdmin, async (req, res, next) => {
  try {
    const techId = techIdParam(req, res);
    if (!techId) return;
    const parsed = parseTrainingDay(req.body, etDateString());
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const tech = await db('technicians').where({ id: techId }).first('id');
    if (!tech) return res.status(404).json({ error: 'Technician not found' });
    // One entry per technician, date and category: a repeat inserts nothing (answered 409) and never errors the connection.
    const [row] = await db('technician_training_days')
      .insert({ ...parsed.row, technician_id: techId, created_by: req.technicianId && UUID_RE.test(String(req.technicianId)) ? req.technicianId : null })
      .onConflict(['technician_id', 'training_date', 'category']).ignore()
      .returning([...TRAINING_DAY_COLUMNS, dateText('training_date')]);
    if (!row) return res.status(409).json({ error: 'That technician already has a training day for this date and category' });
    res.status(201).json({ success: true, day: dayView(row) });
  } catch (err) { next(err); }
});

// PUT /api/admin/compliance-v2/licenses/:techId/training-days/:dayId — correct an entry. What it said before stays in the audit log.
router.put('/licenses/:techId/training-days/:dayId', requireAdmin, async (req, res, next) => {
  try {
    const techId = techIdParam(req, res);
    if (!techId) return;
    const dayId = String(req.params.dayId || '');
    if (!UUID_RE.test(dayId)) return res.status(400).json({ error: 'Invalid training day id' });
    const parsed = parseTrainingDay(req.body, etDateString());
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const columns = [...TRAINING_DAY_COLUMNS, dateText('training_date')];
    const row = await db.transaction(async (trx) => {
      const before = await trx('technician_training_days').where({ id: dayId, technician_id: techId }).forUpdate().first(columns);
      if (!before) return null;
      const [after] = await trx('technician_training_days').where({ id: dayId }).update(parsed.row).returning(columns);
      await recordAuditEvent({
        trx, critical: true, actor_type: 'admin', actor_id: req.technicianId || null,
        action: 'training_day_edited', resource_type: 'technician_training_days', resource_id: dayId,
        metadata: { technician_id: techId, before: dayView(before), after: dayView(after) },
      });
      return after;
    });
    if (!row) return res.status(404).json({ error: 'Training day not found' });
    res.json({ success: true, day: dayView(row) });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'That technician already has a training day for this date and category' });
    next(err);
  }
});

// DELETE /api/admin/compliance-v2/licenses/:techId/training-days/:dayId — remove an entry
router.delete('/licenses/:techId/training-days/:dayId', requireAdmin, async (req, res, next) => {
  try {
    const techId = techIdParam(req, res);
    if (!techId) return;
    const dayId = String(req.params.dayId || '');
    if (!UUID_RE.test(dayId)) return res.status(400).json({ error: 'Invalid training day id' });
    const removed = await db('technician_training_days').where({ id: dayId, technician_id: techId }).del();
    if (!removed) return res.status(404).json({ error: 'Training day not found' });
    res.json({ success: true });
  } catch (err) { next(err); }
});

// GET /api/admin/compliance-v2/licenses/:techId/training-record — the printable 40-hour record
router.get('/licenses/:techId/training-record', requireAdmin, async (req, res, next) => {
  try {
    const techId = techIdParam(req, res);
    if (!techId) return;
    const tech = await db('technicians').where({ id: techId }).first('id', 'name', dateText('hire_date'), 'fl_applicator_license');
    if (!tech) return res.status(404).json({ error: 'Technician not found' });
    const rows = await trainingDayRows(techId);
    const totals = training.trainingSummary(rows);
    res.json({
      heading: 'Initial five-day (40-hour) pesticide applicator employee training record',
      authority: 'Rule 5E-14.1421, Florida Administrative Code; F.S. 482.091(3)',
      retention: 'Keep this record for 2 years.',
      technician: { id: tech.id, name: tech.name, hireDate: tech.hire_date },
      days: rows.map(dayView),
      totals: { days: totals.days, hours: totals.hours, categories: totals.categories, fiveDaysDone: totals.fiveDaysDone, fortyHoursDone: totals.fortyHoursDone },
      signatures: [{ role: 'Certified operator in charge', lines: ['Printed name', 'License number', 'Signature', 'Date'] }],
      generatedOn: etDateString(),
    });
  } catch (err) { next(err); }
});

// GET /api/admin/compliance-v2/licenses/:techId/id-card-application: FDACS-13606 filled from the staff record. It holds a
// home address and birth date, so no cache keeps it.
router.get('/licenses/:techId/id-card-application', requireAdmin, async (req, res, next) => {
  try {
    const techId = techIdParam(req, res);
    if (!techId) return;
    const tech = await db('technicians').where({ id: techId })
      .first('id', 'name', 'applicator_printed_name', 'role', 'email', 'google_email', 'phone', 'address', dateText('dob'));
    if (!tech) return res.status(404).json({ error: 'Technician not found' });
    const pdf = await buildIdCardApplicationPdf(tech);
    res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="FDACS-13606.pdf"', 'Cache-Control': 'private, no-store' });
    res.send(pdf);
  } catch (err) { next(err); }
});

// ---- Certificates and course hours (services/technician-certificates.js) ----
const CERTIFICATE_FIELDS = new Set(['kind', 'county', 'categories', 'issued_on', 'expires_on', 'proof_document_id']);
const COURSE_FIELDS = new Set(['course_date', 'provider', 'subject', 'credit', 'hours', 'proof_document_id']);
const isPlainObject = (body) => Boolean(body) && typeof body === 'object' && !Array.isArray(body);
const recordedBy = (req) => (UUID_RE.test(String(req.technicianId || '')) ? req.technicianId : null);

function parseCertificateDates(body, today) {
  const issued = body.issued_on || null;
  const expires = body.expires_on || null;
  if (issued && !validDateOnly(issued)) return { error: 'issued_on must be a valid YYYY-MM-DD date or null' };
  if (expires && !validDateOnly(expires)) return { error: 'expires_on must be a valid YYYY-MM-DD date or null' };
  if (issued && issued > today) return { error: 'issued_on cannot be in the future' };
  if (issued && expires && expires <= issued) return { error: 'expires_on must be after issued_on' };
  return { issued_on: issued, expires_on: expires };
}

function parseCertificate(body, today) {
  if (!isPlainObject(body)) return { error: 'Certificate body must be an object' };
  if (Object.keys(body).some((field) => !CERTIFICATE_FIELDS.has(field))) return { error: 'Only certificate fields may be sent' };
  if (!certificates.CERTIFICATE_KINDS.includes(body.kind)) return { error: `kind must be one of ${certificates.CERTIFICATE_KINDS.join(', ')}` };
  const isCounty = body.kind === 'county_fertilizer';
  if (isCounty ? !certificates.COUNTIES.includes(body.county) : Boolean(body.county)) return { error: `county must be one of ${certificates.COUNTIES.join(', ')}, for a county card only` };
  const categories = body.categories || [];
  if (!Array.isArray(categories) || categories.some((category) => !training.TRAINING_CATEGORIES.includes(category))) return { error: `categories must be from ${training.TRAINING_CATEGORIES.join(', ')}` };
  if (categories.length && body.kind !== 'certified_operator') return { error: 'Only an operator certificate has categories' };
  const dates = parseCertificateDates(body, today);
  if (dates.error) return dates;
  return { row: { kind: body.kind, county: isCounty ? body.county : '', categories: JSON.stringify([...new Set(categories)]), ...dates } };
}

function parseCourse(body, today) {
  if (!isPlainObject(body)) return { error: 'Course body must be an object' };
  if (Object.keys(body).some((field) => !COURSE_FIELDS.has(field))) return { error: 'Only course fields may be sent' };
  if (!validDateOnly(body.course_date)) return { error: 'course_date must be a valid YYYY-MM-DD date' };
  if (body.course_date > today) return { error: 'course_date cannot be in the future' };
  if (!certificates.COURSE_CREDITS.includes(body.credit)) return { error: `credit must be one of ${certificates.COURSE_CREDITS.join(', ')}` };
  const hours = parseHours(body.hours);
  if (hours === null) return { error: HOURS_ERROR };
  const provider = boundedText(body.provider, 200, true);
  const subject = boundedText(body.subject, 300, true);
  if (!provider || !subject) return { error: 'provider (200 characters or fewer) and subject (300 or fewer) are required' };
  return { row: { course_date: body.course_date, credit: body.credit, hours, provider, subject } };
}

const proofDocuments = (techId) => db('company_documents').where({ technician_id: techId, is_archived: false });

// A proof file is one of this person's own Staff > Documents files, so one person's proof never sits on another's record.
async function proofFor(techId, documentId) {
  if (!documentId) return { proof_document_id: null };
  const found = UUID_RE.test(String(documentId)) && await proofDocuments(techId).where({ id: documentId }).first('id');
  return found ? { proof_document_id: documentId } : { error: 'The proof file must be one of this person\'s documents' };
}

// The technician, the parsed record and its proof, checked in that order. Answers the request and returns null on a refusal.
async function readRecord(req, res, parse) {
  const techId = techIdParam(req, res);
  if (!techId) return null;
  const parsed = parse(req.body, etDateString());
  if (parsed.error) { res.status(400).json({ error: parsed.error }); return null; }
  if (!await db('technicians').where({ id: techId }).first('id')) { res.status(404).json({ error: 'Technician not found' }); return null; }
  const proof = await proofFor(techId, req.body.proof_document_id);
  if (proof.error) { res.status(400).json({ error: proof.error }); return null; }
  return { ...parsed.row, ...proof, technician_id: techId, created_by: recordedBy(req) };
}

// GET /api/admin/compliance-v2/licenses/:techId/certificates — certificates, course hours and the files that can be proof
router.get('/licenses/:techId/certificates', requireAdmin, async (req, res, next) => {
  try {
    const techId = techIdParam(req, res);
    if (!techId) return;
    const records = (await certificates.certificateRecords(db, [techId]))(techId);
    res.json({
      certificates: certificateViews(records, etDateString()),
      courses: records.courses.map(certificates.courseView),
      documents: await proofDocuments(techId).select('id', 'title').orderBy('created_at', 'desc'),
      options: { counties: certificates.COUNTIES, categories: training.TRAINING_CATEGORIES, credits: certificates.COURSE_CREDITS },
    });
  } catch (err) { next(err); }
});

// PUT /api/admin/compliance-v2/licenses/:techId/certificates — save one certificate (one per kind, and per county for a county card)
router.put('/licenses/:techId/certificates', requireAdmin, async (req, res, next) => {
  try {
    const row = await readRecord(req, res, parseCertificate);
    if (!row) return;
    await db('technician_certificates').insert({ ...row, updated_at: db.fn.now() })
      .onConflict(['technician_id', 'kind', 'county'])
      .merge(['categories', 'issued_on', 'expires_on', 'proof_document_id', 'updated_at']);
    await closeSettledReminders(row.technician_id);
    res.json({ success: true });
  } catch (err) { next(err); }
});

// POST /api/admin/compliance-v2/licenses/:techId/courses — add course hours (one row per date, credit and subject)
router.post('/licenses/:techId/courses', requireAdmin, async (req, res, next) => {
  try {
    const row = await readRecord(req, res, parseCourse);
    if (!row) return;
    const [saved] = await db('technician_course_hours').insert(row)
      .onConflict(['technician_id', 'course_date', 'credit', 'subject']).ignore().returning('id');
    if (!saved) return res.status(409).json({ error: 'That course is already logged for this date and credit' });
    await closeSettledReminders(row.technician_id);
    res.status(201).json({ success: true });
  } catch (err) { next(err); }
});

// DELETE a certificate or a course row that was entered by mistake.
const removeRecord = (table) => async (req, res, next) => {
  try {
    const techId = techIdParam(req, res);
    if (!techId) return;
    if (!UUID_RE.test(String(req.params.recordId))) return res.status(400).json({ error: 'Invalid record id' });
    if (!await db(table).where({ id: req.params.recordId, technician_id: techId }).del()) return res.status(404).json({ error: 'Record not found' });
    await closeSettledReminders(techId);
    res.json({ success: true });
  } catch (err) { next(err); }
};
router.delete('/licenses/:techId/certificates/:recordId', requireAdmin, removeRecord('technician_certificates'));
router.delete('/licenses/:techId/courses/:recordId', requireAdmin, removeRecord('technician_course_hours'));

// ---- Cleared to work alone (services/technician-solo-clearance.js): shows and warns, never blocks a visit ----
const DECISIONS = ['cleared', 'undone'];

// GET /api/admin/compliance-v2/solo-clearances — one row per active person and service family
router.get('/solo-clearances', requireAdmin, async (req, res, next) => {
  try {
    const people = await db('technicians').where({ active: true }).orderBy('name')
      .select('id', 'name', dateText('license_expiry'), dateText('id_card_issued_on'));
    const ids = people.map((person) => person.id);
    const recordsOf = await certificates.certificateRecords(db, ids);
    const days = await db('technician_training_days').whereIn('technician_id', ids).select('technician_id', 'hours', 'category', dateText('training_date'));
    const decisions = await soloClearance.decisionRows(db, ids);
    const mine = (rows, id) => rows.filter((row) => row.technician_id === id);
    const today = etDateString();
    res.json({
      canDecide: ibFullAccess(req),
      people: people.map((person) => ({
        id: person.id,
        name: person.name,
        services: soloClearance.personRows(person, {
          trainingDays: mine(days, person.id), certificates: recordsOf(person.id).certificates, decisions: mine(decisions, person.id),
        }, today),
      })),
    });
  } catch (err) { next(err); }
});

// POST /api/admin/compliance-v2/licenses/:techId/solo-clearances — the owner clears a person for a service family, or undoes it.
// Open items never refuse it: the page shows them, the owner decides.
router.post('/licenses/:techId/solo-clearances', requireFullAccess, async (req, res, next) => {
  try {
    const techId = techIdParam(req, res);
    if (!techId) return;
    const { service_family: family, decision } = req.body || {};
    if (!soloClearance.SERVICE_FAMILIES.some((item) => item.key === family)) return res.status(400).json({ error: 'Unknown service' });
    if (!DECISIONS.includes(decision)) return res.status(400).json({ error: 'decision must be cleared or undone' });
    const note = boundedText(req.body.note, 1000, true);
    if (!note) return res.status(400).json({ error: 'A note is required (1000 characters or fewer)' });
    const saved = await db.transaction(async (trx) => {
      // The lock makes two taps at once one decision.
      if (!await trx('technicians').where({ id: techId }).forUpdate().first('id')) return { status: 404, error: 'Technician not found' };
      const latest = await trx('technician_solo_clearances').where({ technician_id: techId, service_family: family }).orderBy('id', 'desc').first('decision');
      if ((latest?.decision || 'undone') === decision) return { status: 409, error: 'That is already saved. Reload the page.' };
      await trx('technician_solo_clearances').insert({ technician_id: techId, service_family: family, decision, note, decided_by: recordedBy(req) });
      return { status: 201, success: true };
    });
    const { status, ...body } = saved;
    res.status(status).json(body);
  } catch (err) { next(err); }
});

module.exports = router;
module.exports._handlers = { updateLicense };
