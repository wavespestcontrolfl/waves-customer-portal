/**
 * Admin basic payroll (layers 1b-2a and 1b-2b), dark behind GATE_PAYROLL.
 *
 * GET  /status                       { enabled }. Works while dark and reads nothing else.
 * GET  /technicians                  W-2 technicians (active or prospective) with pay
 *                                    rate, pay method, the W-4 in force today and the SIMPLE IRA
 *                                    election in force today (currentSimple, null if none).
 * GET  /technicians/:id/w4           that technician's W-4 history, newest first.
 * POST /technicians/:id/w4           enter an election typed from the signed paper W-4
 *                                    (201 with the new row). A correction is a new row.
 * GET  /technicians/:id/simple-ira  that technician's SIMPLE IRA elections, newest first.
 * POST /technicians/:id/simple-ira  enter an election typed from the signed SIMPLE IRA agreement
 *                                    { participant, deferralPercent | deferralDollars, signedOn,
 *                                    effectiveOn?, note? } (201 with the new row). A correction is a
 *                                    new row. No gate of its own: no row, no change to any pay run.
 * GET  /technicians/:id/rate-steps  that technician's pay rate steps, newest first, each with a status
 *                                    (scheduled, applied, cancelled), and suggestedDay90Monday (the first
 *                                    Monday after day 90 from the hire date; null without one).
 * POST /technicians/:id/rate-steps  { effectiveOn (a future Monday), hourlyRate, note? } record a future
 *                                    rate (201 with the step). The portal changes the pay rate on that
 *                                    Monday by itself; a pay run for an earlier week keeps the old rate.
 *                                    409 on a second step for the same date. No gate: no step, no change.
 * DELETE /rate-steps/:stepId         cancel a step that has not been applied (409 once it has).
 * PUT  /technicians/:id/pay-method   { payMethod: 'check' | 'bank_transfer', consentOn }
 *                                    bank_transfer needs the date the employee's written
 *                                    OK was received (Florida law).
 *
 * Pay runs (layer 1b-2b). The portal works out each paycheck from the approved
 * weekly hours. The owner pays the technician and makes every tax payment.
 * GET  /runs                         runs, newest week first, with totals. With GATE_PAYROLL_AUTO_PAY on or `shadow`, also
 *                                    autoPay: { mode, stopped, limits, problems, week, payees }.
 * POST /runs                         { weekStart, payDate? } draft a run (201). weekStart is
 *                                    the Monday of a finished staff week; payDate defaults to
 *                                    the Friday after. Response: the run with its checks,
 *                                    blocked and waiting lists, totals and a review token.
 * GET  /runs/:id                     one run in the same shape.
 * POST /runs/:id/recompute           replace a draft's checks from current data.
 * POST /runs/:id/finalize            { token } refuses (409) while anyone is blocked or
 *                                    waiting, or when the numbers moved since the token.
 * POST /runs/:id/void                { reason } a draft or finalized run.
 * GET  /runs/:id/export.csv          one row per check.
 * PUT  /checks/:id/check-number      { checkNumber } on a finalized paper check.
 * GET  /checks/:id/stub              the printable pay stub (employee view, no employer taxes).
 *
 * Tax form figures (layer 3a, GATE_PAYROLL_FORM_FIGURES, also dark).
 * GET  /forms?year=YYYY&quarter=N    { year, quarter, f941, rt6, f940, w2, w3 }: the line-by-line
 *                                    figures for Form 941 and RT-6 (the quarter), Form 940 and
 *                                    W-2/W-3 (the year) from finalized, not-voided checks.
 *                                    400 on a bad year or quarter. Off answers 404.
 *
 * Paid time off and holidays (GATE_PAYROLL_TIME_OFF, also dark; off answers 404 { enabled: false }).
 * GET    /time-off?from=&to=         entries in the range (at most 400 days), with technician name.
 * POST   /time-off                   { technicianId, workDate, kind: 'pto' | 'holiday', hours, note }
 *                                    201 { entry, warning } (409 on a second entry for the date).
 * PUT    /time-off/:id               { kind, hours, note } -> { entry, warning }
 * DELETE /time-off/:id               remove an entry.
 *                                    Create, change and delete answer 409 once the pay run for the
 *                                    week that holds the date is final (whichever technician it
 *                                    paid): void the pay run first.
 * GET    /time-off/balance?technicianId=&year=   allowance, hours booked, hours paid, holidays.
 * PUT    /technicians/:id/pto-allowance          { hoursPerYear | null } the yearly allowance.
 * PUT    /technicians/:id/week-minimum           { hours | null } the minimum paid hours of a full workweek (owner account).
 * GET    /production-share/preview?technicianId=&weekStart=   the week's production share credit, stop by stop (owner account; pays nothing).
 * PUT    /production-share/settings              { technicianId | null, fromWeek?, rateBps, barType, barCents, callbackStopValueCents, tier1CapCents?, tier2RateBps?, tier2CapCents?, tier3RateBps?, singleStopCapCents?, singleStopExcessRateBps? } (owner account).
 * PUT    /production-share/stop-override         { technicianId, visitId, weekStart, creditCents, reason } the owner's credit for a stop (owner account; 409 once the week is paid).
 * DELETE /production-share/stop-override         { technicianId, visitId, weekStart } (body or query) the stop goes back to the rules.
 *                                    The allowance only warns; it never blocks an entry.
 * PUT    /technicians/:id/pto-payout-week        { weekStart | null, shownWeekStart | null, shownState }
 *                                    "Pay out the bank": the pay run for that week pays every hour the time-off
 *                                    bank holds; null takes it back. shownWeekStart and shownState ('none', 'set',
 *                                    'paid', 'missed') = the payout the page showed: 409 when the payout is
 *                                    another one now, or in another state (changed in another tab). Owner account
 *                                    only (403 for any other admin). Setting a week: 409 for an employee with no
 *                                    bank, and for a week whose pay run is final. Taking back: 409 once a final
 *                                    pay run has paid it.
 *
 * Pay lines (GATE_PAYROLL_PAY_LINES, also dark; off answers 404 { enabled: false }).
 * GET    /pay-lines?technicianId=&status=   lines, newest week first (status open, paid or voided).
 * GET    /pay-lines/technicians             every W-2 employee a line can be for, one who has left too.
 * POST   /pay-lines                         { kind: 'review_bonus' | 'commission' | 'health_allowance' |
 *                                    'hsa_employer', technicianId, amountCents, earnedWeekStart (a Monday),
 *                                    coversFrom?, coversTo?, note? } 201 { payLine }. The next pay run
 *                                    that reaches the week pays it. A span (coversFrom, coversTo) is for
 *                                    a commission or monthly allowance that covers several weeks.
 * DELETE /pay-lines/:id                     remove a line that is not paid yet (409 once a final run paid it).
 * PUT    /technicians/:id/flsa-coverage     { covered: true | false | null } whether federal overtime law
 *                                    covers the employee; W-2 box 12 code TT is filled only for true.
 *
 * Family employee (GATE_PAYROLL_FAMILY_EMPLOYEE, also dark; off answers 404 { enabled: false }).
 * PUT    /technicians/:id/family-employment { relationship: 'parent' | 'spouse', entity:
 *                                    'sole_proprietorship' | 'single_member_llc', exemptFrom (YYYY-MM-DD) },
 *                                    or { relationship: null } to clear all three. W-2 employees only (409
 *                                    otherwise). A pay run dated on or after exemptFrom skips federal and
 *                                    Florida unemployment tax for that employee and nothing else.
 *
 * Mercury paychecks (owner plan A, 2026-10-30; GATE_PAYROLL_MERCURY_STATUS and GATE_PAYROLL_MERCURY_PAY, both
 * dark; off answers 404 { enabled: false }). Mercury sends a paycheck only after the owner approves the request in
 * the Mercury app. No route here calls Mercury's direct send: only the automatic paychecks job does (payroll-direct-pay.js).
 * PUT  /technicians/:id/mercury-recipient  { recipientId | null } (status gate) the technician's Mercury recipient
 *                                    id. With a key set it reads the recipient and returns the NAME only (404 from
 *                                    Mercury answers 400).
 * GET  /runs/:id/send-preview        (status gate) the three warnings before a send: funding, key health, approve-by.
 * POST /runs/:id/send                (pay gate) request payment for each bank-transfer check with no payment yet.
 *                                    Answers { results: [{ checkId, name, outcome, reason?, message? }], run }.
 * POST /checks/:id/send-again        (pay gate) { confirmNothingWaiting? } a new attempt after failed, rejected,
 *                                    cancelled or returned, or after unknown when the owner confirms.
 * POST /payments/:id/link-request   (status gate, moves no money) { requestId } names the Mercury request that belongs
 *                                    to a payment whose outcome is unknown; refused unless it matches the attempt.
 * POST /checks/:id/paper             (status gate) { checkNumber } paid by paper check instead.
 *
 * Automatic paychecks (GATE_PAYROLL_AUTO_PAY on or `shadow`; off answers 404). Each answers { autoPay } as it is after the change.
 * PUT  /auto-pay/limits              { check, week } the most one paycheck and one week may pay, in dollars.
 * PUT  /auto-pay/stop                { stopped } stops every automatic payment, or starts them again.
 * POST /auto-pay/weeks/:weekStart/hold      stops what has not gone out yet; alreadyOut = payments already sent.
 * POST /auto-pay/weeks/:weekStart/release   { token } lets the numbers on screen go (409 when they changed).
 * GET  /auto-pay/payees/:id          { payee: { recipientId, mercuryName } } read from Mercury. No account number.
 * POST /auto-pay/payees/:id/ok       { recipientId, mercuryName } the owner's OK of that payee (409 when it changed).
 *
 * Admin only. Off answers 404 { enabled: false } on every route but /status,
 * before any query. The portal never stores an SSN or a bank account number:
 * this router returns and logs neither. Responses are no-store.
 */
const express = require('express');
const logger = require('../services/logger');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const { requireFullAccess } = require('../services/intelligence-bar/ib-access');
const {
  payrollLive, payrollFormFiguresLive, payrollTimeOffLive, payrollPayLinesLive, payrollFamilyEmployeeLive,
  payrollMercuryStatusLive, payrollMercuryPayLive, payrollProductionShareLive, payrollAutoPayMode,
} = require('../config/feature-gates');
const payrollW4 = require('../services/payroll-w4');
const payrollSimple = require('../services/payroll-simple');
const payrollRateSteps = require('../services/payroll-rate-steps');
const payrollRuns = require('../services/payroll-runs');
const payrollFormFigures = require('../services/payroll-form-figures');
const payrollTimeOff = require('../services/payroll-time-off');
const payrollPayLines = require('../services/payroll-pay-lines');
const payrollFamilyEmployee = require('../services/payroll-family-employee');
const payrollMercury = require('../services/payroll-mercury');
const autoPay = require('../services/payroll-auto-pay-settings');
const productionShare = require('../services/production-share');
const printTechSlots = require('../services/print-tech-slots');

const router = express.Router();
router.use(adminAuthenticate);
router.use(requireAdmin);
router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

router.get('/status', (req, res) => res.json({ enabled: payrollLive() }));

router.use((req, res, next) => {
  if (!payrollLive()) return res.status(404).json({ enabled: false });
  return next();
});

// Single capability read so the Payroll UI does not have to fire 404-generating probes for every dark sub-gate.
router.get('/capabilities', (req, res) => {
  const on = (fn) => typeof fn === 'function' && fn();
  res.json({
    forms: on(payrollFormFiguresLive),
    timeOff: on(payrollTimeOffLive),
    payLines: on(payrollPayLinesLive),
    familyEmployee: on(payrollFamilyEmployeeLive),
    mercuryStatus: on(payrollMercuryStatusLive),
    mercuryPay: on(payrollMercuryPayLive),
    productionShare: on(payrollProductionShareLive),
  });
});

// Ids and error codes only: a database error can carry the bound values.
function fail(res, what, err) {
  if (err && err.name === 'PayrollError') return res.status(err.status).json({ error: err.message });
  logger.error(`[admin-payroll] ${what} failed (${(err && (err.code || err.name)) || 'error'})`);
  return res.status(500).json({ error: 'Payroll failed. Try again.' });
}

router.get('/forms', async (req, res) => {
  if (!payrollFormFiguresLive()) {
    res.status(404).json({ enabled: false });
    return;
  }
  try {
    res.json(await payrollFormFigures.readFormFigures(payrollFormFigures.parseFormPeriod(req.query)));
  } catch (err) { fail(res, 'read tax form figures', err); }
});

// GATE_PAYROLL_TIME_OFF off: the same answer the payroll routes give when their gate is off.
const timeOffOnly = (req, res, next) => {
  if (!(typeof payrollTimeOffLive === 'function' && payrollTimeOffLive())) return res.status(404).json({ enabled: false });
  return next();
};

router.get('/time-off/balance', timeOffOnly, async (req, res) => {
  try {
    res.json({ balance: await payrollTimeOff.balance(req.query) });
  } catch (err) { fail(res, 'read time off balance', err); }
});

router.get('/time-off', timeOffOnly, async (req, res) => {
  try {
    res.json({ entries: await payrollTimeOff.listTimeOff(req.query) });
  } catch (err) { fail(res, 'list time off', err); }
});

router.post('/time-off', timeOffOnly, requireFullAccess, async (req, res) => {
  try {
    res.status(201).json(await payrollTimeOff.createTimeOff(req.body, req.technicianId));
  } catch (err) { fail(res, 'record time off', err); }
});

router.put('/time-off/:id', timeOffOnly, requireFullAccess, async (req, res) => {
  try {
    res.json(await payrollTimeOff.updateTimeOff(req.params.id, req.body, req.technicianId));
  } catch (err) { fail(res, 'change time off', err); }
});

router.delete('/time-off/:id', timeOffOnly, requireFullAccess, async (req, res) => {
  try {
    res.json(await payrollTimeOff.deleteTimeOff(req.params.id, req.technicianId));
  } catch (err) { fail(res, 'remove time off', err); }
});

router.put('/technicians/:id/pto-allowance', timeOffOnly, requireFullAccess, async (req, res) => {
  try {
    res.json({ technician: await payrollTimeOff.setPtoAllowance(req.params.id, req.body, req.technicianId) });
  } catch (err) { fail(res, 'set time off allowance', err); }
});

// The minimum paid week raises what a paycheck pays, so it is the owner account's alone, like a payout.
router.put('/technicians/:id/week-minimum', timeOffOnly, requireFullAccess, async (req, res) => {
  try {
    res.json({ technician: await payrollTimeOff.setWeekMinimum(req.params.id, req.body, req.technicianId) });
  } catch (err) { fail(res, 'set minimum paid week', err); }
});

// Production share (PR 1: the credit and its numbers; nothing is paid). Owner account only, like the other payroll
// money settings. No gate: a preview reads, and the numbers pay nothing until the pay line ships.
router.get('/production-share/preview', requireFullAccess, async (req, res) => {
  try {
    res.json(await productionShare.previewWeek(req.query.technicianId, req.query.weekStart, undefined, { raiseAlerts: true }));
  } catch (err) { fail(res, 'preview the production share', err); }
});

router.put('/production-share/settings', requireFullAccess, async (req, res) => {
  try {
    res.json({ settings: await productionShare.saveSettings(req.body, req.technicianId) });
  } catch (err) { fail(res, 'save the production share settings', err); }
});

// The owner sets the credit of a stop the rules cannot credit (a review row of the preview). 409 once the week is paid.
router.put('/production-share/stop-override', requireFullAccess, async (req, res) => {
  try {
    res.json({ override: await productionShare.setStopOverride(req.body, req.technicianId) });
  } catch (err) { fail(res, 'set the credit of a stop', err); }
});

router.delete('/production-share/stop-override', requireFullAccess, async (req, res) => {
  try {
    res.json({ cleared: await productionShare.clearStopOverride({ ...req.query, ...(req.body || {}) }, req.technicianId) });
  } catch (err) { fail(res, 'clear the credit of a stop', err); }
});

// The owner answers a refund on a PAID stop with the TOTAL credit to take back for it (the code never measures a refund). Owner account
// only. 409 when the check is not final or the refunds on the stop changed since the page loaded.
router.put('/production-share/refund-take-back', requireFullAccess, async (req, res) => {
  try {
    res.json({ takeBack: await productionShare.setRefundTakeBack(req.body, req.technicianId) });
  } catch (err) { fail(res, 'set the refund take-back', err); }
});

router.delete('/production-share/refund-take-back', requireFullAccess, async (req, res) => {
  try {
    res.json({ cleared: await productionShare.clearRefundTakeBack({ ...req.query, ...(req.body || {}) }, req.technicianId) });
  } catch (err) { fail(res, 'clear the refund take-back', err); }
});

// Reusable print technician slots (owner 2026-12-01, "build slots"): maps reusable card/hanger
// QR codes (tech2, tech3) to W-2 technicians by effective date. Writes seat mappings only; pays
// nothing until GATE_COMMISSION_SOLD_BY and GATE_PAYROLL_COMMISSION_LEDGER are enabled.
router.get('/print-slots', async (req, res) => {
  try {
    res.json(await printTechSlots.listSlots());
  } catch (err) { fail(res, 'list print technician slots', err); }
});

router.put('/print-slots/:slotCode/assignments', requireFullAccess, async (req, res) => {
  try {
    res.json({ assignment: await printTechSlots.assignSlot(req.params.slotCode, req.body, req.technicianId) });
  } catch (err) { fail(res, 'assign print technician slot', err); }
});

router.delete('/print-slots/assignments/:id', requireFullAccess, async (req, res) => {
  try {
    res.json(await printTechSlots.deleteSlotAssignment(req.params.id, req.technicianId));
  } catch (err) { fail(res, 'remove print technician slot assignment', err); }
});

// A payout decides an employee's last wages (the handbook's two exceptions need the owner's judgment), so it
// is the owner account's alone: the predicate every owner-only money action uses (ib-access.js).
router.put('/technicians/:id/pto-payout-week', timeOffOnly, requireFullAccess, async (req, res) => {
  try {
    res.json({ technician: await payrollTimeOff.setPtoPayoutWeek(req.params.id, req.body, req.technicianId) });
  } catch (err) { fail(res, 'set time off bank payout', err); }
});

// GATE_PAYROLL_PAY_LINES off: the same answer the payroll routes give when their gate is off.
const payLinesOnly = (req, res, next) => {
  if (!(typeof payrollPayLinesLive === 'function' && payrollPayLinesLive())) return res.status(404).json({ enabled: false });
  return next();
};

router.get('/pay-lines', payLinesOnly, async (req, res) => {
  try {
    res.json({ payLines: await payrollPayLines.listPayLines(req.query) });
  } catch (err) { fail(res, 'list pay lines', err); }
});

router.get('/pay-lines/technicians', payLinesOnly, async (req, res) => {
  try {
    res.json({ technicians: await payrollPayLines.listPayLineTechnicians() });
  } catch (err) { fail(res, 'list pay line employees', err); }
});

router.post('/pay-lines', payLinesOnly, requireFullAccess, async (req, res) => {
  try {
    res.status(201).json({ payLine: await payrollPayLines.createPayLine(req.body, req.technicianId) });
  } catch (err) { fail(res, 'add pay line', err); }
});

router.put('/pay-lines/:id', payLinesOnly, requireFullAccess, async (req, res) => {
  try {
    res.json({ payLine: await payrollPayLines.updatePayLine(req.params.id, req.body, req.technicianId) });
  } catch (err) { fail(res, 'change pay line', err); }
});
router.delete('/pay-lines/:id', payLinesOnly, requireFullAccess, async (req, res) => {
  try {
    res.json(await payrollPayLines.deletePayLine(req.params.id, req.technicianId));
  } catch (err) { fail(res, 'remove pay line', err); }
});

// The overtime coverage of an employee is needed by the pay lines and by the production share (its overtime is qualified only for a
// covered employee), so either gate opens it.
const coverageOnly = (req, res, next) => {
  const live = (gate) => typeof gate === 'function' && gate();
  if (!(live(payrollPayLinesLive) || live(payrollProductionShareLive))) return res.status(404).json({ enabled: false });
  return next();
};

router.put('/technicians/:id/flsa-coverage', coverageOnly, requireFullAccess, async (req, res) => {
  try {
    res.json({ technician: await payrollPayLines.setFlsaCoverage(req.params.id, req.body, req.technicianId) });
  } catch (err) { fail(res, 'set overtime coverage', err); }
});

// GATE_PAYROLL_FAMILY_EMPLOYEE off: the same answer the payroll routes give when their gate is off.
const familyEmployeeOnly = (req, res, next) => {
  if (!(typeof payrollFamilyEmployeeLive === 'function' && payrollFamilyEmployeeLive())) return res.status(404).json({ enabled: false });
  return next();
};

router.put('/technicians/:id/family-employment', familyEmployeeOnly, requireFullAccess, async (req, res) => {
  try {
    res.json({ technician: await payrollFamilyEmployee.setFamilyEmployment(req.params.id, req.body, req.technicianId) });
  } catch (err) { fail(res, 'set family employee', err); }
});

// GATE_PAYROLL_MERCURY_STATUS / _PAY off: the same answer the payroll routes give when their gate is off.
const mercuryStatusOnly = (req, res, next) => {
  if (!(typeof payrollMercuryStatusLive === 'function' && payrollMercuryStatusLive())) return res.status(404).json({ enabled: false });
  return next();
};
const mercuryPayOnly = (req, res, next) => {
  if (!(typeof payrollMercuryPayLive === 'function' && payrollMercuryPayLive())) return res.status(404).json({ enabled: false });
  return next();
};

router.put('/technicians/:id/mercury-recipient', mercuryStatusOnly, requireFullAccess, async (req, res) => {
  try {
    res.json({ technician: await payrollMercury.setMercuryRecipient(req.params.id, req.body, req.technicianId) });
  } catch (err) { fail(res, 'set Mercury recipient', err); }
});

router.get('/runs/:id/send-preview', mercuryStatusOnly, async (req, res) => {
  try {
    res.json({ preview: await payrollMercury.sendPreview(req.params.id) });
  } catch (err) { fail(res, 'read Mercury send preview', err); }
});

router.post('/runs/:id/send', mercuryPayOnly, requireFullAccess, async (req, res) => {
  try {
    const results = await payrollMercury.sendRun(req.params.id, req.technicianId);
    // The requests are made and saved. A failed re-read must not hide what happened.
    const run = await payrollRuns.getRun(req.params.id).catch(() => null);
    res.json({ results, run });
  } catch (err) { fail(res, 'send pay run to Mercury', err); }
});

router.post('/checks/:id/send-again', mercuryPayOnly, requireFullAccess, async (req, res) => {
  try {
    res.json({ result: await payrollMercury.sendAgain(req.params.id, req.body, req.technicianId) });
  } catch (err) { fail(res, 'send paycheck to Mercury again', err); }
});

router.post('/payments/:id/link-request', mercuryStatusOnly, requireFullAccess, async (req, res) => {
  try {
    res.json({ result: await payrollMercury.linkRequest(req.params.id, req.body, req.technicianId) });
  } catch (err) { fail(res, 'link Mercury request', err); }
});

router.post('/checks/:id/paper', mercuryStatusOnly, requireFullAccess, async (req, res) => {
  try {
    res.json({ result: await payrollMercury.recordPaper(req.params.id, req.body, req.technicianId) });
  } catch (err) { fail(res, 'record paper check', err); }
});

// GATE_PAYROLL_AUTO_PAY: off answers as the other payroll gates do. Each change answers with the screen as it is now.
const autoPayOn = () => typeof payrollAutoPayMode === 'function' && payrollAutoPayMode() !== 'off';
router.use('/auto-pay', requireFullAccess, (req, res, next) => (autoPayOn() ? next() : res.status(404).json({ enabled: false })));
const autoPayRoute = (what, work) => async (req, res) => {
  try {
    const extra = await work(req);
    res.json({ ...extra, ...(req.method === 'GET' ? {} : { autoPay: await autoPay.overview() }) });
  } catch (err) { fail(res, what, err); }
};
router.put('/auto-pay/limits', autoPayRoute('set pay limits', (req) => autoPay.setLimits(req.body, req.technicianId)));
router.put('/auto-pay/stop', autoPayRoute('stop automatic pay', (req) => autoPay.setStopped(req.body, req.technicianId)));
router.post('/auto-pay/weeks/:weekStart/hold', autoPayRoute('hold pay', (req) => autoPay.holdShown(req.params.weekStart, req.technicianId)));
router.post('/auto-pay/weeks/:weekStart/release', autoPayRoute('release pay', (req) => autoPay.releaseWeek(req.params.weekStart, req.body, req.technicianId)));
router.get('/auto-pay/payees/:id', autoPayRoute('read where pay goes', async (req) => ({ payee: await autoPay.getPayee(req.params.id) })));
router.post('/auto-pay/payees/:id/ok', autoPayRoute('OK where pay goes', (req) => autoPay.okPayee(req.params.id, req.body, req.technicianId)));

router.get('/technicians', async (req, res) => {
  try {
    // ?formerBank=1 (the Time off panel, behind its gate): also an employee who has left and still has a
    // time-off bank setting.
    const formerWithBank = req.query.formerBank === '1' && typeof payrollTimeOffLive === 'function' && payrollTimeOffLive();
    res.json({ technicians: await payrollSimple.withCurrentSimple(await payrollW4.listPayrollTechnicians(undefined, formerWithBank)) });
  } catch (err) { fail(res, 'list technicians', err); }
});

router.get('/technicians/:id/w4', async (req, res) => {
  try {
    res.json({ elections: await payrollW4.listW4(req.params.id) });
  } catch (err) { fail(res, 'list W-4', err); }
});

router.post('/technicians/:id/w4', requireFullAccess, async (req, res) => {
  try {
    const election = await payrollW4.recordW4(req.params.id, req.body, req.technicianId);
    res.status(201).json({ election });
  } catch (err) { fail(res, 'record W-4', err); }
});

router.get('/technicians/:id/simple-ira', async (req, res) => {
  try {
    res.json({ elections: await payrollSimple.listSimple(req.params.id) });
  } catch (err) { fail(res, 'list SIMPLE IRA', err); }
});

router.post('/technicians/:id/simple-ira', requireFullAccess, async (req, res) => {
  try {
    const election = await payrollSimple.recordSimple(req.params.id, req.body, req.technicianId);
    res.status(201).json({ election });
  } catch (err) { fail(res, 'record SIMPLE IRA', err); }
});

router.get('/technicians/:id/rate-steps', async (req, res) => {
  try {
    res.json(await payrollRateSteps.listSteps(req.params.id));
  } catch (err) { fail(res, 'list pay rate steps', err); }
});

router.post('/technicians/:id/rate-steps', requireFullAccess, async (req, res) => {
  try {
    const step = await payrollRateSteps.createStep(req.params.id, req.body, req.technicianId);
    res.status(201).json({ step });
  } catch (err) { fail(res, 'record pay rate step', err); }
});

router.delete('/rate-steps/:stepId', requireFullAccess, async (req, res) => {
  try {
    res.json({ step: await payrollRateSteps.cancelStep(req.params.stepId, req.technicianId) });
  } catch (err) { fail(res, 'cancel pay rate step', err); }
});

router.put('/technicians/:id/pay-method', requireFullAccess, async (req, res) => {
  try {
    res.json({ technician: await payrollW4.setPayMethod(req.params.id, req.body, req.technicianId) });
  } catch (err) { fail(res, 'set pay method', err); }
});

router.get('/runs', async (req, res) => {
  try {
    const [runs, auto] = await Promise.all([payrollRuns.listRuns(), autoPayOn() ? autoPay.overview() : null]);
    res.json({ runs, ...(auto ? { autoPay: auto } : {}) });
  } catch (err) { fail(res, 'list pay runs', err); }
});

router.post('/runs', requireFullAccess, async (req, res) => {
  try {
    res.status(201).json({ run: await payrollRuns.draftRun(req.body, req.technicianId) });
  } catch (err) { fail(res, 'draft pay run', err); }
});

router.get('/runs/:id', async (req, res) => {
  try {
    res.json({ run: await payrollRuns.getRun(req.params.id) });
  } catch (err) { fail(res, 'read pay run', err); }
});

router.post('/runs/:id/recompute', requireFullAccess, async (req, res) => {
  try {
    res.json({ run: await payrollRuns.recomputeRun(req.params.id, req.technicianId) });
  } catch (err) { fail(res, 'recompute pay run', err); }
});

router.post('/runs/:id/finalize', requireFullAccess, async (req, res) => {
  try {
    res.json({ run: await payrollRuns.finalizeRun(req.params.id, req.body, req.technicianId) });
  } catch (err) { fail(res, 'finalize pay run', err); }
});

router.post('/runs/:id/void', requireFullAccess, async (req, res) => {
  try {
    res.json({ run: await payrollRuns.voidRun(req.params.id, req.body, req.technicianId) });
  } catch (err) { fail(res, 'void pay run', err); }
});

router.get('/runs/:id/export.csv', async (req, res) => {
  try {
    const { filename, csv } = await payrollRuns.exportCsv(req.params.id);
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(csv);
  } catch (err) { fail(res, 'export pay run', err); }
});

router.put('/checks/:id/check-number', requireFullAccess, async (req, res) => {
  try {
    res.json({ check: await payrollRuns.setCheckNumber(req.params.id, req.body, req.technicianId) });
  } catch (err) { fail(res, 'set check number', err); }
});

router.get('/checks/:id/stub', async (req, res) => {
  try {
    res.json({ stub: await payrollRuns.getStub(req.params.id) });
  } catch (err) { fail(res, 'read pay stub', err); }
});

module.exports = router;
