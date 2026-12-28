'use strict';

// "This step is wrong": a technician's report about one step of the SOP on a visit. It rings one bell and stays open until the
// office closes it. It never edits an SOP: SOP wording changes only in config/protocols.json, by a person.
const db = require('../models/db');
const { raiseAdminAlert } = require('./admin-alert-compose');
const { closeAdminAlertKeys } = require('./admin-alert-episodes');
const { fitAction } = require('./admin-alert-names');
const { stepCardOf } = require('./step-cards');
const { loadVisitSop, keepRevision } = require('./visit-sop');

const AREA = 'System';
const LINK = '/admin/dispatch?tab=protocols';
const OUTCOMES = ['sop_changed', 'no_change'];
const MAX_NOTE = 1000;
const keyFor = (id) => `sop-step:${id}`;
const refuse = (statusCode, error) => ({ statusCode, error });
// The steps on the screen: the parts of a step card, else the written lines.
const stepsOf = (sop) => stepCardOf(sop)?.parts || [...sop.safetyRules, ...sop.primaryLines, ...sop.secondaryLines, ...sop.notes];

async function ring(trx, report, serviceName, technicianName) {
  await raiseAdminAlert('system', {
    area: AREA,
    action: fitAction(AREA, serviceName, [(name) => `check a step in the ${name} SOP`, () => 'check a step in an SOP']),
    why: `${technicianName || 'A technician'} marked one step as wrong on a visit.`,
    severity: 'needs-you',
    link: LINK,
    subject: { type: 'visit', id: String(report.scheduled_service_id) },
    doneWhen: 'step_report_closed',
    who: 'person',
  }, { bell: true, dedupeKey: keyFor(report.id), trx });
}

async function reportStep({ visitId, technicianId, revision, step, note }) {
  const words = typeof note === 'string' ? note.trim() : '';
  if (!words || words.length > MAX_NOTE) return refuse(400, `Say what is wrong (${MAX_NOTE} characters or fewer)`);
  const sop = await loadVisitSop(visitId);
  if (!sop?.available) return refuse(404, 'SOP not found');
  if (sop.revision !== revision) return refuse(409, 'This SOP changed since you opened it. Open it again.');
  if (!stepsOf(sop).includes(step)) return refuse(400, 'Choose a step');
  // Both or neither: a report the office was never told about would look sent.
  return db.transaction(async (trx) => {
    // Sent again after a lost reply: the same open report, not a second one.
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`sop-step-report:${visitId}`]);
    const same = { technician_id: technicianId, scheduled_service_id: visitId, revision, step, note: words };
    const sent = await trx('sop_step_reports').where(same).whereNull('closed_at').first('id');
    if (sent) return { statusCode: 200, id: sent.id };
    await keepRevision(trx, sop);
    const [report] = await trx('sop_step_reports')
      .insert(same)
      .returning(['id', 'scheduled_service_id']);
    const technician = technicianId && await trx('technicians').where({ id: technicianId }).first('name');
    await ring(trx, report, sop.service.name, technician?.name);
    return { statusCode: 201, id: report.id };
  });
}

const openReports = () => db('sop_step_reports as r')
  .join('sop_revisions as s', 's.revision', 'r.revision')
  .leftJoin('technicians as t', 't.id', 'r.technician_id')
  .leftJoin('scheduled_services as v', 'v.id', 'r.scheduled_service_id')
  .whereNull('r.closed_at')
  .orderBy('r.created_at')
  .select('r.id', 'r.revision', 'r.step', 'r.note', 'r.created_at', 's.service_name', 't.name as technician_name',
    db.raw("to_char(v.scheduled_date, 'YYYY-MM-DD') as visit_date"));

async function closeReport({ id, outcome, closedBy }) {
  if (!OUTCOMES.includes(outcome)) return refuse(400, 'Unknown outcome');
  // Both or neither: a report closed with its bell still open could not be closed again.
  return db.transaction(async (trx) => {
    const closed = await trx('sop_step_reports').where({ id }).whereNull('closed_at')
      .update({ closed_at: trx.fn.now(), closed_by: closedBy, outcome });
    if (!closed) return refuse(404, 'This report is already closed');
    await closeAdminAlertKeys(trx, [keyFor(id)], 'step_report_closed');
    return { statusCode: 200, success: true };
  });
}

module.exports = { reportStep, openReports, closeReport };
