'use strict';

/**
 * Staff edits to a photo assessment's customer report (owner 2026-12-20: hide
 * a finding, reword the summary, correct a pest ID; nothing else is editable).
 *
 * Kept in <table>.staff_edits beside the model's output, which is never
 * rewritten: { draft, released, edited_by, edited_at }.
 *   draft     the working copy. The staff review shows the report built from it.
 *   released  the copy on the customer's link. Send report and Get link copy
 *             draft to released in the same update that releases the link
 *             (mintReportToken in routes/admin-photo-assessments.js), and so
 *             does sending an estimate that carries the assessment
 *             (services/estimate-photo-assessment.js), so an
 *             edit reaches a customer only through a send staff control, and
 *             a later edit does not change a page the customer already has
 *             until staff send again.
 * The report builders apply `released` and nothing else: lawnReportInForce
 * here, reportInForce in pest-identification.js (which owns the pest library).
 *
 *   lawn edits  { hidden_findings: [stored finding name], summary: text }
 *   pest edits  { species_slug: a PEST_LIBRARY slug }
 *   card edits  a lawn report made of photo cards (report_contract.cards): lawn-cards/edits.js
 *
 * The summary is the one free-text edit. It goes through the customer-copy
 * screen (customerCopyViolations, the screen every report free-text path
 * runs) when it is saved and again when a page is built from it: wording that
 * fails is refused before it is stored, and a stored summary that fails is
 * left off the page.
 */

const { buildDiagnosis } = require('./lawn-diagnostic-report');
const { groupByReading, labeledFindings, publicConfidence } = require('./lawn-public-findings');
const { deriveOverallScore } = require('./lawn-diagnostic-analyze');
const { PEST_LIBRARY } = require('./pest-identification');
const { customerCopyViolations } = require('./service-report/technician-report-copy');
const { cardEdits, contractWithCardEdits, planCardDraft, describeCardEdits } = require('./lawn-cards/edits');

const SUMMARY_MAX = 1000;
const WORDING_REFUSED = 'That wording cannot go to a customer. Reword the summary.';
const NOTHING_LEFT = 'Hiding every finding leaves nothing to report. Send the estimate on its own instead.';

// The release itself, as SQL: the working draft becomes the copy on the customer's link (NULL stays NULL: no edits).
// Run by a send staff control: Get link and Send report, and the send of an estimate that carries the assessment.
const RELEASE_DRAFT_SQL = "jsonb_set(staff_edits, '{released}', COALESCE(staff_edits->'draft', 'null'::jsonb))";

// The same release for a report of photo cards, which may carry its customer's live quote (lawn-cards/quote.js). The link
// never changes, so whoever got it first keeps it: the customer of the FIRST release is kept for good, null when there was none.
const RELEASE_CARDS_SQL = `jsonb_set(COALESCE(${RELEASE_DRAFT_SQL}, '{}'::jsonb), '{first_released_to}', COALESCE(staff_edits->'first_released_to', to_jsonb(customer_id::text), 'null'::jsonb))`;

const releaseSqlFor = (row) => (parseObject(row.report_contract).cards ? RELEASE_CARDS_SQL : RELEASE_DRAFT_SQL);

/** May this card report carry its customer's quote? Only the customer its link was first released to; `preview` may also ask before that. */
function quoteCustomerId(row, { preview = false } = {}) {
  const { first_released_to: first } = staffEdits(row);
  if (first === undefined) return (preview && !row.report_token && row.customer_id) || null;
  return first && first === row.customer_id ? first : null;
}

// pg returns jsonb parsed; a fixture or an older caller may hand over text.
function parseObject(value) {
  if (value && typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function staffEdits(row) {
  return parseObject(row && row.staff_edits);
}

// The page the next send would produce: the working draft, read as released.
function asIfReleased(row) {
  const edits = staffEdits(row);
  return { ...row, staff_edits: { ...edits, released: edits.draft || null } };
}

// One comparable form for a draft and a released copy, either type.
function canonical(edits) {
  const source = edits && typeof edits === 'object' ? edits : {};
  return JSON.stringify([[...(source.hidden_findings || [])].sort(), source.summary || '', source.species_slug || '', cardEdits(source)]);
}

function storedFindings(contract) {
  const findings = (contract.diagnosis || {}).findings;
  return Array.isArray(findings) ? findings.filter(Boolean) : [];
}

// Lawn edits in their stored form, or null when there is nothing to apply.
function lawnEdits(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const names = Array.isArray(source.hidden_findings) ? source.hidden_findings : [];
  const hidden = [...new Set(names.filter((name) => name && typeof name === 'string'))];
  const summary = typeof source.summary === 'string' ? source.summary.trim() : '';
  if (!hidden.length && !summary) return null;
  return { ...(hidden.length ? { hidden_findings: hidden } : {}), ...(summary ? { summary } : {}) };
}

function lawnContractWith(contract, edits) {
  const hidden = new Set(edits.hidden_findings);
  const diagnosis = contract.diagnosis || {};
  const mainHidden = hidden.has(diagnosis.primary_finding);
  const kept = storedFindings(contract).filter((finding) => !hidden.has(finding.name));
  // Screened again here, where the page is built: the screen can tighten
  // after a summary was stored. One that fails reads as if staff wrote none.
  const staffSummary = edits.summary && !customerCopyViolations(edits.summary).length ? edits.summary : null;
  return {
    ...contract,
    // Hiding the main finding promotes the next one, by the ranking that
    // picked the main finding in the first place. A confidence the page would
    // not accept stays unknown: rebuilding must not turn it into a usable one.
    // The findings themselves stay as stored, so the lines left do not change.
    diagnosis: {
      ...(mainHidden
        ? buildDiagnosis(kept.map((finding) => ({ ...finding, confidence: publicConfidence(finding.confidence) || 'unknown' })))
        : diagnosis),
      findings: kept,
    },
    // The model wrote its summary around the main finding, so that summary
    // goes when the finding is hidden. Staff's own wording always wins.
    customer_summary: staffSummary || (mainHidden ? null : contract.customer_summary),
  };
}

/**
 * The stored lawn contract with the edits on the customer's link applied, and
 * the overall score that goes with it. Hidden findings leave the contract
 * BEFORE the public report is built from it, so everything the builder derives
 * from the findings follows: the list, the watch items, the cause-gated
 * expectations, and the main finding with its confidence gate. A reworded
 * summary takes the model summary's place and so passes the same egress filter.
 */
function lawnReportInForce(diagnostic = {}) {
  const stored = parseObject(diagnostic.report_contract);
  if (stored.cards) return { contract: contractWithCardEdits(stored, staffEdits(diagnostic).released), overallScore: diagnostic.overall_score };
  const edits = lawnEdits(staffEdits(diagnostic).released);
  if (!edits) return { contract: stored, overallScore: diagnostic.overall_score };
  const contract = lawnContractWith(stored, edits);
  const storedScore = diagnostic.overall_score;
  if (!edits.hidden_findings) return { contract, overallScore: storedScore };
  // The stored score was derived from every finding the model reported. With
  // one hidden, the findings left are scored by the same rule, and hiding a
  // finding never makes the status line worse than the one stored.
  // Scored in the builder's terms: a severity stored in older words still counts.
  const rescored = deriveOverallScore({ ...contract, diagnosis: buildDiagnosis(storedFindings(contract)) }, null);
  return { contract, overallScore: rescored == null || storedScore == null ? rescored : Math.max(Number(storedScore), rescored) };
}

function planLawnDraft(row, body) {
  const stored = parseObject(row.report_contract);
  if (stored.cards) return planCardDraft(stored, body);
  const hidden = body.hidden_findings === undefined ? [] : body.hidden_findings;
  if (!Array.isArray(hidden) || hidden.some((name) => typeof name !== 'string')) {
    return { error: 'hidden_findings must be a list of finding names.' };
  }
  if (body.summary != null && typeof body.summary !== 'string') return { error: 'summary must be text.' };
  const draft = lawnEdits({ hidden_findings: hidden, summary: body.summary });
  if (!draft) return { draft: null };
  const names = storedFindings(parseObject(row.report_contract)).map((finding) => finding.name);
  if (hidden.some((name) => !names.includes(name))) {
    return { error: 'That finding is no longer on this assessment. Reload and try again.' };
  }
  if (String(draft.summary || '').length > SUMMARY_MAX) return { error: `Keep the summary under ${SUMMARY_MAX} characters.` };
  if (draft.summary && customerCopyViolations(draft.summary).length) return { error: WORDING_REFUSED };
  return { draft };
}

// A corrected ID is a pest from the existing library, never free text.
function planPestDraft(row, body) {
  const slug = body.species_slug;
  if (slug == null || slug === '') return { draft: null };
  if (!PEST_LIBRARY.some((entry) => entry.slug === slug)) return { error: 'Pick a pest from the list.' };
  return { draft: { species_slug: slug } };
}

// The findings as the customer's page lists them. Stored findings that read the
// same are one line there, so they are one box here: `names` is every stored
// name behind it, and hiding the line hides them all. Hiding is by stored name,
// so a name that sits on two lines (one finding read at two confidences) is a
// box of its own. A box is named by its findings that are not already hidden.
function editableFindings(row, hiddenNames) {
  const hidden = new Set(hiddenNames);
  const labeled = labeledFindings(parseObject(row.report_contract).diagnosis);
  const lines = groupByReading(labeled).map((line) => line.members);
  const onTwoLines = [...new Set(labeled.map((finding) => finding.name))]
    .filter((name) => lines.filter((members) => members.some((member) => member.name === name)).length > 1);
  return [
    ...lines.map((members) => members.filter((member) => !onTwoLines.includes(member.name))),
    ...onTwoLines.map((name) => labeled.filter((finding) => finding.name === name)),
  ].filter((members) => members.length).map((members) => {
    const shown = members.filter((member) => !hidden.has(member.name));
    return {
      name: groupByReading(members)[0].lead.name,
      label: groupByReading(shown.length ? shown : members).map(({ lead }) => lead.label).join(', '),
      names: [...new Set(members.map((member) => member.name))],
    };
  });
}

const EDITORS = {
  lawn: {
    plan: planLawnDraft,
    // Judged on the page the edit would produce: a finding must be left on it.
    refusal: (draft, preview) => (draft && (draft.hidden_findings || draft.hidden_cards) && !(preview.cards || preview).findings.length ? NOTHING_LEFT : null),
    describe: (row, draft) => (parseObject(row.report_contract).cards ? describeCardEdits(parseObject(row.report_contract), draft) : {
      hidden_findings: draft.hidden_findings || [],
      summary: draft.summary || '',
      summary_max: SUMMARY_MAX,
      findings: editableFindings(row, draft.hidden_findings),
    }),
  },
  pest: {
    plan: planPestDraft,
    refusal: () => null,
    describe: (row, draft) => ({
      species_slug: draft.species_slug || null,
      options: PEST_LIBRARY.map(({ slug, label }) => ({ slug, label })),
    }),
  },
};

/**
 * Check a posted edit against one assessment. Returns { draft } (a null draft
 * clears the edits) or { error }. `buildPreview` is the type's customer
 * report builder, so a refusal is judged on the page the edit would produce.
 */
function planDraft({ type, row, body, buildPreview }) {
  const editor = EDITORS[type];
  if (!editor) return { error: 'This assessment has no customer report to edit.' };
  const planned = editor.plan(row, body && typeof body === 'object' ? body : {});
  if (planned.error) return planned;
  const preview = buildPreview(asIfReleased({ ...row, staff_edits: { draft: planned.draft } }));
  const refusal = editor.refusal(planned.draft, preview);
  return refusal ? { error: refusal } : planned;
}

/**
 * What the review screen needs to offer the edits: the working draft, what
 * can be edited, and whether the customer's link is behind the draft. Null
 * for a type with no customer report.
 */
function describeEdits(type, row) {
  const editor = EDITORS[type];
  if (!editor) return null;
  const { draft, released, edited_at: editedAt } = staffEdits(row);
  return {
    ...editor.describe(row, draft || {}),
    unreleased: canonical(draft) !== canonical(released),
    edited_at: editedAt || null,
  };
}

module.exports = {
  RELEASE_DRAFT_SQL,
  releaseSqlFor,
  quoteCustomerId,
  asIfReleased,
  describeEdits,
  lawnReportInForce,
  planDraft,
};
