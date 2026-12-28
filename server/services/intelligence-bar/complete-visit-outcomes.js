/**
 * Intelligence Bar — a visit that did not simply go as normal
 * server/services/intelligence-bar/complete-visit-outcomes.js
 *
 * Owner "Yes, add 3 through 8" 2026-12-28, dark behind GATE_IB_COMPLETE_OUTCOMES. The five other outcomes of the Complete sheet,
 * saved through the same completion with the fields the sheet sends. Two are finished work with a mark on it: products, bill and
 * report stay as they are, and the office gets an alert. Three close the visit with no product used:
 *   incomplete        the completion sends the customer nothing and makes no bill; the office gets an alert with the reason
 *   customer_declined the customer gets the fixed "not completed" report; a visit that would bill all the same goes to its sheet
 *   inspection_only   the "No treatment needed" closeout (closeout-waivers.js): his words are the report, never a bill
 * An outcome whose bill or text can't be told beforehand, or would thank the customer for a paid visit, goes to its own sheet.
 */
const { dateOnlyString } = require('../../utils/date-only');
const { customerCopyViolations } = require('../service-report/technician-report-copy');
const { deterministicRecap, sanitizeRecap } = require('../completion-recap');
const { PEST } = require('./complete-visit-lines');

const NOTE_MAX = 220; // the report's "What you flagged" card cuts a longer quote
const NOT_BACK = 'It does not come back on the schedule by itself';
// The text for a visit that is paid for thanks the customer for the payment or says the work is done.
const TEXT_DOES_NOT_FIT = ['covered_by_monthly_dues', 'covered_by_annual_prepay', 'covered_by_prepayment', 'held_for_manual_billing'];

const OUTCOMES = {
  follow_up_needed: {
    marks: 'follow-up needed',
    asks: 'what still needs a follow-up',
    body: (note) => ({ officeNote: note }),
    says: (note) => [`The office gets an alert, and your note: “${note}”`],
  },
  customer_concern: {
    marks: 'customer concern',
    asks: 'what the customer was concerned about, in their words',
    quoted: true,
    noReview: true,
    body: (note) => ({ customerInteraction: 'customer_specific_concern', customerConcernText: note }),
    says: (note) => ['The office gets an alert', `The report shows what the customer said: “${note}”`, 'No review ask'],
  },
  incomplete: {
    closes: 'not finished',
    asks: 'why it was not finished',
    sends: false,
    body: (note) => ({ incompleteReason: note, sendCompletionSms: false }),
    says: (note) => [`The office gets an alert: “${note}”`, NOT_BACK],
  },
  customer_declined: {
    closes: 'customer declined',
    // The other sheets owe a form on a declined visit.
    lines: [PEST],
    sends: true,
    report: (_said, service) => sanitizeRecap(deterministicRecap({ visitOutcome: 'customer_declined', serviceType: service.serviceType })),
    // The completion's own words, always the same: the card shows them in full.
    reportAloud: 'The report says the service was not completed, and to reply to reschedule.',
    body: (note) => (note ? { officeNote: note } : {}),
    says: (note) => [note && `Your note for the office: “${note}”`, NOT_BACK],
  },
  inspection_only: {
    closes: 'inspection only, nothing treated',
    sends: true,
    neverBills: true,
    ownReport: true,
    report: (said) => said,
    body: (note, report) => ({ noTreatmentNeeded: true, customerRecap: report, technicianNotes: report, ...(note ? { officeNote: note } : {}) }),
    says: (note) => [note && `Your note for the office: “${note}”`],
  },
};

const refusal = (error, code, extra = {}) => ({ error, code, ...extra });
const ownSheet = (why, code) => refusal(`${why} Complete it from its own sheet.`, code);
const ask = (missing) => refusal(`Ask the operator: ${missing.join('; ')}.`, 'missing_details', { missing });

/** What he said the visit ended as: null for a normal one, else its rules with his note, or a refusal. */
function outcomeOf(input, line) {
  const key = input.outcome;
  if (!key || key === 'completed') return null;
  const rules = Object.hasOwn(OUTCOMES, key) && require('../../config/feature-gates').ibCompleteOutcomesLive() ? OUTCOMES[key] : null;
  if (!rules || (rules.lines && !rules.lines.includes(line))) return ownSheet('That outcome can’t be saved from the bar on this visit.', 'outcome_on_sheet');
  const note = String(input.outcome_note || '').replace(/\s+/g, ' ').trim();
  if (note.length > NOTE_MAX) return refusal(`Ask the operator to say it shorter: ${NOTE_MAX} characters at most.`, 'note_too_long');
  if (rules.quoted && customerCopyViolations(note).includes('access_code')) return refusal('What the customer said holds an entry code, and the report would show it. Ask for it without the code.', 'report_wording');
  if (rules.asks && !note) return ask([rules.asks]);
  return { key, rules, note };
}

/** What an outcome adds to a finished visit: the body fields the sheet sends, and what the card says. */
function markOf(outcome) {
  if (!outcome) return { body: {}, preview: {} };
  const { key, rules, note } = outcome;
  return {
    body: { visitOutcome: key, ...rules.body(note), ...(rules.noReview ? { requestReview: false, reviewSuppression: key } : {}) },
    preview: { marked: rules.marks, outcome_lines: rules.says(note), ...(rules.noReview ? { no_review: true } : {}) },
  };
}

// ── Closed with no product used ──

const usedSomething = (input) => (Array.isArray(input.products) && input.products.length > 0)
  || ['tank_gallons', 'traps', 'termite', 'lawn'].some((key) => input[key] != null);

function readReport(input, { rules }, service) {
  const said = String(input.report || '').trim();
  if (rules.ownReport && !said) return ask(['what was looked at and found, for the customer’s report']);
  const banned = rules.ownReport ? customerCopyViolations(said) : [];
  if (banned.length || said.length > 1000) return refusal(`The report can’t go to a customer as written (${banned.join(', ') || 'too long'}). Reword it.`, 'report_wording');
  return { report: rules.report ? rules.report(said, service) : null };
}

// No work, no bill: only a visit the completion itself would leave unbilled gets a card.
async function noBill(id, rules) {
  const bill = await require('../closeout-bill-preview').previewCloseoutBill(id, { visitPerformed: false });
  if (bill.existing_invoice) return ownSheet('That visit is already invoiced.', 'already_invoiced');
  if (!bill.found || bill.prediction !== 'confident') return ownSheet('What that visit will bill can’t be told beforehand.', 'bill_uncertain');
  if (rules.sends && bill.will_invoice && !rules.neverBills) return ownSheet('That visit is set to bill even when nothing was done.', 'bills_anyway');
  if (rules.sends && TEXT_DOES_NOT_FIT.includes(bill.reason_code)) return ownSheet('That visit is paid for already, and the customer’s text would not fit.', 'text_does_not_fit');
  return { invoice: null, reason: 'nothing was treated' };
}

/** The card for a visit that closes with no product used. */
async function closePlan({ input, outcome, service, identity }) {
  const { key, rules, note } = outcome;
  if (usedSomething(input)) return ownSheet('A visit where something was used can’t be closed that way from the bar.', 'work_was_done');
  const read = readReport(input, outcome, service);
  if (read.error) return read;
  const bill = await noBill(service.id, rules);
  if (bill.error) return bill;
  const body = {
    visitOutcome: key, expectedVisit: identity, products: [], areasServiced: [], sendCompletionSms: true, includePayLink: false,
    requestReview: false, reviewSuppression: key, ...rules.body(note, read.report),
  };
  return {
    preview: true, tool: 'complete_visit', appointment_id: service.id, customer_name: service.customerName, service: service.serviceType,
    date: dateOnlyString(service.scheduledDate), products: [], counted: [], areas: [], pests: [], answers: [],
    closed: rules.closes, outcome_lines: rules.says(note).filter(Boolean), report: read.report, ...(rules.reportAloud ? { report_aloud: rules.reportAloud } : {}), sends_nothing: rules.sends === false,
    has_phone: service.hasPhone, pay_link: false, bill,
    _version: { body, bill, report: read.report },
    note: 'PREVIEW ONLY: nothing was changed.',
  };
}

const goesOut = (preview) => {
  if (preview.sends_nothing) return 'Nothing is sent to the customer';
  return preview.has_phone ? 'Texts the customer their report. It may also be emailed' : 'No phone number on file, so no text goes out. The report may still be emailed';
};

const closedLines = (preview) => [
  { kind: 'operational', text: `Closes ${preview.service} for ${preview.customer_name} on ${preview.date} as ${preview.closed}. It can’t be reopened from here` },
  ...preview.outcome_lines.map((text) => ({ kind: 'operational', text })),
  ...(preview.report ? [{ kind: 'comms', text: `Report the customer reads: “${preview.report}”` }] : []),
  { kind: 'comms', text: goesOut(preview) },
  ...(preview.sends_nothing ? [] : [{ kind: 'comms', text: 'No review ask' }]),
  { kind: 'billing', text: `No invoice or charge: ${preview.bill.reason}` },
];

const stop = (text) => String(text).trim().replace(/[.!?]*(”?)$/, '$1.');

const closedAloud = (preview) => [
  `Close ${preview.service} for ${preview.customer_name} as ${preview.closed}.`,
  ...preview.outcome_lines.map(stop),
  preview.report && (preview.report_aloud || `The report says: ${stop(preview.report)}`),
  stop(goesOut(preview)),
  'No bill.',
  preview.sends_nothing ? 'Press twice to close it.' : 'Press twice to finish and send.',
];

module.exports = { OUTCOMES, NOTE_MAX, outcomeOf, markOf, closePlan, closedLines, closedAloud, stop };
