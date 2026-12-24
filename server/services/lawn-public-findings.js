'use strict';

/**
 * What the customer's lawn report shows once: findings that read the same, and
 * the watering line (owner 2026-12-24 "fix it").
 *
 * The photo read can store several findings that reach the customer under the
 * same words, because the egress maps every stored name to a fixed label
 * (safeConditionLabel). Those are one finding to the customer. The stored
 * contract keeps every finding with its evidence, for staff.
 *
 * Applied where the page is built, so a report already stored reads right too.
 * Pure: no I/O, no clock.
 */

// Labels with different words and the same meaning to a customer. Any other
// label repeats only itself.
const SAME_READING = new Map([
  ['color stress', 'color'],
  ['color and nutrient stress', 'color'],
  ['general lawn stress', 'generic'],
  ['a lawn condition we are monitoring', 'generic'],
]);
const SEVERITY_RANK = { mild: 1, moderate: 2, severe: 3 };
const CONFIDENCE_RANK = { low: 1, moderate: 2, high: 3 };
const rank = (ranks, value) => ranks[value] || 0;

// The one reading of a stored confidence for the customer's report and the edit
// box: one of ours, or null. Null never names a cause.
const CONFIDENCES = new Set(['low', 'moderate', 'high', 'unknown']);
const SEVERITIES = new Set(['mild', 'moderate', 'severe']);
const oneOf = (allowed, value) => {
  const given = typeof value === 'string' ? value.toLowerCase() : null;
  return allowed.has(given) ? given : null;
};
const publicConfidence = (value) => oneOf(CONFIDENCES, value);

/**
 * Each stored finding with the customer label it may carry. A confidence that
 * is missing or not one of ours is null, and its label never names a cause. Its
 * severity prints only when it is one of ours, and ranks (weight) as the builder
 * reads it, so one stored in older words still counts.
 */
function labeledFindings(diagnosis) {
  const stored = (diagnosis || {}).findings;
  return (Array.isArray(stored) ? stored.filter(Boolean) : []).map((finding) => {
    // Read at call time: lawn-diagnostic-report requires this module.
    const { normalizeSeverity, safeConditionLabel } = require('./lawn-diagnostic-report');
    const confidence = publicConfidence(finding.confidence);
    return {
      ...finding,
      confidence,
      severity: oneOf(SEVERITIES, finding.severity),
      weight: normalizeSeverity(finding.severity),
      label: safeConditionLabel(finding.name, confidence || 'unknown'),
    };
  }).filter((finding) => finding.label);
}

// The order buildDiagnosis picks the main finding by: severity, then confidence.
function stronger(a, b) {
  return (rank(SEVERITY_RANK, a.weight) - rank(SEVERITY_RANK, b.weight)
    || rank(CONFIDENCE_RANK, a.confidence) - rank(CONFIDENCE_RANK, b.confidence)) > 0;
}

/**
 * Labeled findings (labeledFindings) grouped by how they read, in
 * first-seen order: [{ lead, members }]. The lead is the strongest one and
 * speaks for the group with its OWN confidence, so a severe finding the photos
 * only hint at never borrows the certainty of a milder one.
 */
function groupByReading(findings) {
  const groups = new Map();
  for (const finding of findings) {
    const key = SAME_READING.get(finding.label) || finding.label;
    const group = groups.get(key);
    if (!group) {
      groups.set(key, { lead: finding, members: [finding] });
      continue;
    }
    group.members.push(finding);
    if (stronger(finding, group.lead)) group.lead = finding;
  }
  return [...groups.values()];
}

const isEmptyList = (value) => Array.isArray(value) && value.length === 0;

// True only when the contract itself says that no product was applied: one that
// does not say keeps its line. Used when a contract is built and again where the
// page is built, since contracts stored before 2026-12-24 tell the customer to
// wait on label directions with nothing applied.
function appliedNothing(contract) {
  const constraints = (contract.watering || {}).product_label_constraints;
  return isEmptyList(contract.treatment_rationale) && (constraints === undefined || isEmptyList(constraints));
}

/** The stored watering line, or null when no product was applied and no watering restriction is on file. */
function wateringSequenceInForce(contract) {
  const watering = contract.watering || {};
  const restriction = (watering.ongoing_irrigation || {}).restriction_summary_customer;
  return !restriction && appliedNothing(contract) ? null : watering.customer_sequence;
}

/**
 * The customer's one line about new sod, from the fact a staff-created
 * assessment stored (contract.new_sod): fixed text, no promise. Null when none
 * was recorded or it is no longer rooting. Coverage nobody recorded, and the
 * area staff named, are never stated.
 */
function newSodLine(contract) {
  const sod = contract.new_sod;
  if (!sod || sod.still_rooting !== true) return null;
  const line = 'New sod can brown in spots while it roots.';
  return sod.covers === 'part' ? `Part of this lawn is new sod. ${line}` : line;
}

module.exports = { groupByReading, labeledFindings, newSodLine, publicConfidence, wateringSequenceInForce };
