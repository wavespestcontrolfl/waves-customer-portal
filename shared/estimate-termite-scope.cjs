'use strict';

const { verticalGalPerFtPerFtDepth } = require('./termite-pretreat-rates.json');

const TERMITE_SCOPE = Object.freeze({
  WDO: 'wdo_inspection',
  PRE_SLAB: 'pre_slab_termiticide',
  FOAM: 'termite_foam',
  RECURRING_FOAM: 'foam_recurring',
  TERMITE: 'termite',
});

function classifyTermiteScope(value) {
  const text = String(value || '').toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[_-]+/g, ' ');
  if (!text.trim()) return null;

  if (/\bwdo\b|wood\s+destroying/.test(text)) return TERMITE_SCOPE.WDO;
  if (/\bpre\s*slab\b|\bslab\s+pre\s*treat/.test(text)) return TERMITE_SCOPE.PRE_SLAB;

  // "termidor" and "foam" tolerate a missing separator ("TermidorFoam"), the
  // legacy engine label forms the replaced regexes accepted (Codex #5195 r1).
  const explicitTermite = /\btermites?\b|\btermiticide\b|\btermidor|\bbora\s*care\b|\bboracare\b|\bborates?\b|\btrelona\b/.test(text);
  // Termite foam is the ADJACENT form the schedule keeps verbatim ("Termite
  // Foam Treatment", "Termidor Foam", "TermidorFoam", "Termite Foaming"):
  // the same adjacency the replaced foam-label regex required, so "Termite
  // Treatment (Foam)" still normalizes like any termite treatment.
  if (/\b(?:termites?|termidor)\s*foam(?:ing)?/.test(text)) return TERMITE_SCOPE.FOAM;

  // Drill/recurring foam product names, checked BEFORE the generic termite
  // scope so "Drill-and-Foam Termite Treatment (Quarterly)" keeps the foam
  // scope the schedule preserves verbatim (pre-push audit P1 on ac72a01eab).
  // Historical forms omit "termite"; a rodent word rules those out (foam
  // sealant is rodent-exclusion material), while the forms themselves are
  // specific enough that "sealing" alone is not excluded ("Drill & Foam
  // Treatment – Seal Holes" stays termite work). Separators are optional:
  // "FoamRecurring", "RecurringFoam", "FoamDrill" and "DrillAndFoam" are
  // legacy engine-backed labels (Codex #5195 r1).
  const drillOrRecurringFoam = /\bfoam(?:ing)?\s*drill\b|\bdrill\s*(?:and\s*)?foam(?:ing)?\b|\brecurring\s*foam(?:ing)?\b|\bfoam(?:ing)?(?:\s+treatment)?\s*recurring\b/.test(text);
  const rodentWord = /\brodents?\b|\brats?\b|\bmice\b|\bmouse\b/.test(text);
  if (drillOrRecurringFoam && (explicitTermite || !rodentWord)) return TERMITE_SCOPE.RECURRING_FOAM;
  if (explicitTermite) return TERMITE_SCOPE.TERMITE;
  return null;
}

// A pre-treat of footers only, no slab (owner 2026-12-28): its feet, depth and sides, and the gallons the labels call for
// (4 gal per 10 ft for each ft of depth, each side). Null until all three are known, so a missing one is never priced.
function footerJob({ linearFt, depthFt, sides } = {}) {
  const job = { linearFt: Number(linearFt), depthFt: Number(depthFt), sides: Number(sides) };
  if (!(job.linearFt > 0 && job.depthFt > 0 && Number.isFinite(job.linearFt * job.depthFt)) || ![1, 2].includes(job.sides)) return null;
  return {
    ...job,
    gallons: Math.round(job.linearFt * verticalGalPerFtPerFtDepth * job.depthFt * job.sides * 10) / 10,
    text: `${job.linearFt.toLocaleString('en-US')} ft of footer, ${job.depthFt} ft deep, ${job.sides === 2 ? 'both sides' : 'one side'}`,
  };
}

module.exports = { TERMITE_SCOPE, classifyTermiteScope, footerJob };
