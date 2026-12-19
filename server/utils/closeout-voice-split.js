'use strict';

/**
 * Deterministic ($0, 0ms) One-Breath Stop Closeout splitter and estimate-intent
 * detector.
 *
 * Security & compliance invariants:
 * - Explicit spoken/typed internal markers ("office note", "internal note",
 *   "note to office", "dispatch note" — with or without colon) always route
 *   their segment to `officeNote` and strip it from `customerNote`.
 * - Bare "for the office" is NOT a marker (commercial stops say "sprayed for
 *   the office kitchen").
 * - Unmarked internal-looking topics (billing, loose dogs, access codes) raise
 *   `internalChecks` instead of auto-moving unpunctuated clauses.
 * - Estimate intent requires explicit request wording + a closed-catalog service
 *   in the SAME sentence, ignores negated requests and re-service visits,
 *   excludes `ownedServiceKeys`, and preserves FL WDO neutrality (no raw heard
 *   text persisted as a termite note).
 */

const { COMPLETION_ACCESS_CODE_RE } = require('./../services/completion-access-code');

const EXPLICIT_OFFICE_MARKER_RE = /(?:^|(?<=[\s.!?,;:\-–—(\[]))(?:(?:office|internal|dispatch)\s*(?:notes?\s*[:\-–—]|:\s*)\s*|note\s+(?:to|for)(?:\s+the)?\s+(?:office|dispatch)\s*[:\-–—]\s*|tell\s+(?:the\s+)?(?:office|dispatch)(?:\s+that\b|\s*[:.,\-–—]\s*|\s+|$)|(?:(?:office|internal|dispatch)\s+note|note\s+(?:to|for)(?:\s+the)?\s+(?:office|dispatch))(?:\s*[.,]\s*|\s+|$))/gi;
const PROSE_BEFORE_OFFICE_RE = /\b(?:the|a|an|my|our|your|their|this|that|per|from|in|on|of|see|saw|read|check|checked|left|leave|leaving|previous|prior|last|old)\s*$/i;

const UNMARKED_INTERNAL_RE = /\b(?:invoices?|invoiced|billing|card\s+on\s+file|balance|refunds?|disput\w*|didn'?t\s+pay|did\s+not\s+pay|refused\s+to\s+pay|gate\s+(?:was|is)\s+(?:locked|closed|shut)|locked\s+gate|lockbox|codebox|(?:loose|aggressive|barking|mean|unfriendly)\s+dogs?|dogs?\s+(?:was|were|is|got)\s+(?:loose|out|aggressive|barking)|could(?:n'?t|\s+not)\s+get\s+in)\b/i;

const SENTENCE_SPLIT_RE = /(?<=[.!?])\s+|\n+/;

const ESTIMATE_INTENT_RE = /\b(?:wants?\s+(?:an?\s+|to\s+get\s+an?\s+)?(?:[a-z&]+\s+){0,3}(?:estimate|quote|pricing)|would\s+like\s+(?:an?\s+)?(?:[a-z&]+\s+){0,3}(?:estimate|quote|pricing)|send\s+(?:an?\s+)?(?:[a-z&]+\s+){0,3}(?:estimate|quote)|needs?\s+(?:an?\s+)?(?:[a-z&]+\s+){0,3}(?:estimate|quote)|asked\s+(?:us\s+to\s+send\s+|for|about)\s+(?:an?\s+)?(?:[a-z&]+\s+){0,3}(?:estimate|quote|pricing)|requested\s+(?:an?\s+)?(?:[a-z&]+\s+){0,3}(?:estimate|quote|pricing)|(?:prepare|create|stage|give|get)\s+(?:them\s+|her\s+|him\s+|the\s+customer\s+)?(?:an?\s+)?(?:[a-z&]+\s+){0,3}(?:estimate|quote)|looking\s+for\s+(?:an?\s+)?(?:[a-z&]+\s+){0,3}(?:estimate|quote|pricing)|interested\s+in\s+(?:getting\s+|adding\s+)?(?:an?\s+)?(?:[a-z&]+\s+){0,2}(?:estimate|quote|service|treatment|plan|control|care))\b/i;

const ESTIMATE_NEGATION_RE = /\b(?:does(?:n't|\s+not)\s+(?:want|need)|did(?:n't|\s+not)\s+(?:want|need|ask)|do(?:n't|\s+not)\s+(?:want|need|send|quote|estimate|add|create|stage)|no\s+longer\s+(?:wants?|needs?|interested|looking)|changed\s+(?:their|his|her|its|the)?\s*mind|cancel\s+(?:the\s+|that\s+)?(?:estimate|quote)|never\s*mind|asked\s+(?:us\s+|me\s+)?not\s+to|told\s+(?:us\s+|me\s+)?not\s+to|said\s+(?:not\s+to|no\b)|prefer(?:s|red)?\s+not\s+to|\bnot\s+to\s+(?:send|quote|estimate|add|create|stage)|no\s+(?:estimate|quote|pricing)|not\s+(?:interested|looking)|never\s+(?:send|quote|estimate)|declined|refused|skip\s+(?:the\s+)?(?:[a-z&]+\s+){0,2}(?:estimate|quote)|already\s+(?:has|have|had|got|received|sent|quoted|estimated|signed|approved)|previous(?:ly)?\s+(?:quoted|estimated|received|sent)|received\s+(?:an?|the)\s+(?:[a-z&]+\s+){0,2}(?:quote|estimate)|last\s+(?:visit|time|week|month|year)\s+(?:we\s+)?(?:quoted|sent|gave))\b/i;
const LOCAL_SERVICE_NEGATION_RE = /\b(?:not|no|without|except|never|don't\s+need|do\s+not\s+need|already\s+have|skip)\s+(?:a\s+|an\s+|the\s+|any\s+|for\s+)?$/i;
const NEGATED_CLAUSE_SPLIT_RE = /(?:,\s*|\s+(?:and|but|then)\s+)(?=(?:not|no|except|without|but\s+(?:not|no)|(?:also\s+|then\s+|i\s+|we\s+)?(?:treated|sprayed|applied|placed|baited|swept|checked|observed|saw|found|finished|completed|cleaned|dusted|fogged|broadcast|spot[- ]treated))\b)/i;

const SERVICE_MATCHERS = Object.freeze([
  { key: 'mosquito', ownedKeys: ['mosquito', 'mosquito_misting'], label: 'Mosquito Control', re: /\b(?:mosquito(?:es)?|misting|fogging)\b/i },
  { key: 'lawn_care', ownedKeys: ['lawn_care', 'lawn'], label: 'Lawn Care', re: /\b(?:lawn\s*(?:care|service|treatment|fertiliz\w*|weeds?)?|turf|st\.?\s*augustine|zoysia|crabgrass|chinch\s*bugs?)\b/i },
  { key: 'rodent', ownedKeys: ['rodent', 'rodent_bait'], label: 'Rodent Control', re: /\b(?:rodents?|rats?|mice|mouse|(?<!termite\s)bait\s*stations?|exclusion)\b/i },
  { key: 'termite', ownedKeys: ['termite', 'termite_bait', 'termite_foam'], label: 'Termite Control', re: /\b(?:termites?|wdo|swarmers?|mud\s*tubes?|sentricon|termidor)\b/i },
  { key: 'tree_shrub', ownedKeys: ['tree_shrub'], label: 'Tree & Shrub', re: /\b(?:trees?\s*(?:&|and)\s*shrubs?|ornamentals?|palms?|shrubs?|hedges?|ficus)\b/i },
  { key: 'pest_control', ownedKeys: ['pest_control', 'pest'], label: 'Pest Control', re: /\b(?:general\s+pest|pest\s+control|interior\s+pest|quarterly\s+pest)\b/i },
]);

const WDO_NEUTRAL_KEYS = new Set(['termite', 'other']);
const OFFICE_NOTE_MAX_CHARS = 800;

function trimClause(str) {
  return String(str || '')
    .replace(/^[\s,;:-]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function findExplicitOfficeMarker(segment) {
  EXPLICIT_OFFICE_MARKER_RE.lastIndex = 0;
  let match = EXPLICIT_OFFICE_MARKER_RE.exec(segment);
  while (match) {
    const hasPunct = /[:\-–—]/.test(match[0]);
    const before = segment.slice(0, match.index).trimEnd();
    if (hasPunct || !PROSE_BEFORE_OFFICE_RE.test(before)) return match;
    match = EXPLICIT_OFFICE_MARKER_RE.exec(segment);
  }
  return null;
}

const CUSTOMER_SECTION_HEADING_RE = /^(?:(?:what\s+we\s+(?:did(?:\s+and\s+why)?|found)|what\s+to\s+expect|what['’]s\s+next)(?::(?:\s+\S.*)?|\s*)$|(?:next\s+steps|recommendations|observations)\s*:?\s*$|\[(?:protocol|found|next)\](?:\s|$))/i;

function splitSegmentByMarker(segment) {
  const rest = String(segment || '').trim();
  if (!rest) return { customer: '', office: '', matched: false };
  const match = findExplicitOfficeMarker(rest);
  if (!match) return { customer: rest, office: '', matched: false };
  const customer = rest.slice(0, match.index).replace(/[\s,;:\-–—(\[]+$/, '').trim();
  const office = trimClause(rest.slice(match.index + match[0].length)).replace(/[)\]]+$/, '').trim();
  return { customer, office, matched: true };
}

function findUnmarkedInternalChecks(customerText) {
  if (!customerText) return [];
  const checks = [];
  const seen = new Set();
  for (const rawSentence of customerText.split(SENTENCE_SPLIT_RE)) {
    const sentence = rawSentence.trim();
    if (!sentence) continue;
    const isCode = COMPLETION_ACCESS_CODE_RE.test(sentence);
    const isInternal = UNMARKED_INTERNAL_RE.test(sentence);
    if (!isCode && !isInternal) continue;
    const key = sentence.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    checks.push({
      reason: isCode ? 'possible_access_code' : 'possible_office_note',
      heard: sentence.slice(0, 140),
      text: isCode
        ? 'Check customer note: looks like a gate or access code (move to office note if internal).'
        : 'Check customer note: sounds like an office/internal detail (move to office note if not for customer).',
    });
  }
  return checks.slice(0, 3);
}

function consumeOfficeContinuation(seg, officeParts) {
  const nested = splitSegmentByMarker(seg);
  if (!nested.matched) {
    officeParts.push(seg);
    return;
  }
  if (nested.customer) officeParts.push(nested.customer);
  if (nested.office) officeParts.push(nested.office);
}

/**
 * Splits explicit internal markers ("office note ...", "internal note ...")
 * segment-by-segment into `officeNote` while keeping customer-safe segments in
 * `customerNote` and flagging unmarked internal topics as `internalChecks`.
 *
 * Fail-closed: once an explicit office marker begins, every following clause
 * and line stays private in `officeNote` until an explicit customer report
 * section heading (e.g. WHAT WE DID, WHAT WE FOUND, NEXT STEPS, [Found]).
 */
function splitExplicitOfficeNote(rawNote) {
  const text = String(rawNote || '').trim();
  if (!text) return { customerNote: '', officeNote: '', hasExplicitMarker: false, internalChecks: [] };

  const segments = text.split(/\n+/).map((s) => s.trim()).filter(Boolean);
  const customerParts = [];
  const officeParts = [];
  let hasExplicitMarker = false;
  let inOfficeBlock = false;

  for (const seg of segments) {
    if (inOfficeBlock && !CUSTOMER_SECTION_HEADING_RE.test(seg)) {
      consumeOfficeContinuation(seg, officeParts);
      continue;
    }
    inOfficeBlock = false;
    const part = splitSegmentByMarker(seg);
    if (part.matched) {
      hasExplicitMarker = true;
      inOfficeBlock = true;
    }
    if (part.customer) customerParts.push(part.customer);
    if (part.office) officeParts.push(part.office);
  }

  const customerNote = customerParts.join('\n').trim();
  const officeNote = officeParts.join('\n').trim();
  const internalChecks = findUnmarkedInternalChecks(customerNote);

  return { customerNote, officeNote, hasExplicitMarker, internalChecks };
}

function matchSentenceServices(sentence, intentIndex, owned, seenKeys) {
  const requestedText = sentence.slice(Math.max(0, intentIndex));
  const positiveClause = requestedText.split(NEGATED_CLAUSE_SPLIT_RE)[0] || '';
  const hits = [];
  for (const svc of SERVICE_MATCHERS) {
    if (seenKeys.has(svc.key) || svc.ownedKeys.some((k) => owned.has(k))) continue;
    const match = svc.re.exec(positiveClause);
    if (!match) continue;
    const before = positiveClause.slice(Math.max(0, match.index - 32), match.index);
    if (LOCAL_SERVICE_NEGATION_RE.test(before)) continue;
    hits.push({ index: match.index, svc });
  }
  hits.sort((a, b) => a.index - b.index);
  return hits.map(({ svc }) => {
    seenKeys.add(svc.key);
    const neutralOnly = WDO_NEUTRAL_KEYS.has(svc.key);
    return {
      serviceKey: svc.key,
      label: svc.label,
      observationKey: '',
      heard: neutralOnly ? '' : sentence.slice(0, 140),
      safeNote: '',
    };
  });
}

function applyEstimateWithdrawal(sentence, matched, seenKeys) {
  if (!matched.length) return;
  const named = new Set(SERVICE_MATCHERS.filter((svc) => svc.re.test(sentence)).map((svc) => svc.key));
  if (!named.size) {
    matched.length = 0;
    seenKeys.clear();
    return;
  }
  for (let i = matched.length - 1; i >= 0; i -= 1) {
    if (named.has(matched[i].serviceKey)) {
      seenKeys.delete(matched[i].serviceKey);
      matched.splice(i, 1);
    }
  }
}

/**
 * Detects explicit spoken estimate/quote requests against the closed
 * SPOT_FLAG_CHOICES set, enforcing re-service exclusion, owned-service
 * exclusion, negation checks, and FL WDO neutrality.
 */
function extractSpokenEstimateIntent(rawNote, { ownedServiceKeys = [], isReservice = false } = {}) {
  const text = isReservice === true ? '' : String(rawNote || '').replace(/[\u2018\u2019]/g, "'").trim();
  if (!text) return { primary: null, extras: [] };

  const owned = new Set((Array.isArray(ownedServiceKeys) ? ownedServiceKeys : []).map((k) => String(k || '').trim()));
  const matched = [];
  const seenKeys = new Set();

  for (const rawSentence of text.split(SENTENCE_SPLIT_RE)) {
    const sentence = rawSentence.trim();
    if (!sentence) continue;
    if (ESTIMATE_NEGATION_RE.test(sentence)) {
      applyEstimateWithdrawal(sentence, matched, seenKeys);
      continue;
    }
    const intentMatch = ESTIMATE_INTENT_RE.exec(sentence);
    if (!intentMatch) continue;
    matched.push(...matchSentenceServices(sentence, intentMatch.index, owned, seenKeys));
  }

  return matched.length ? { primary: matched[0], extras: matched.slice(1) } : { primary: null, extras: [] };
}

/** Merges explicit and extracted office notes, deduplicating exact normalized lines only. */
function mergeOfficeNotes(existingNote, extractedNote) {
  const lines = String(existingNote || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const incoming = String(extractedNote || '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (!incoming.length) return lines.join('\n');
  const seen = new Set(lines.map((l) => l.toLowerCase()));
  for (const line of incoming) {
    const key = line.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      lines.push(line);
    }
  }
  return lines.join('\n');
}

async function loadVisitEstimateScope(serviceId, req, knex) {
  const ineligible = { eligible: false, ownedServiceKeys: [], isReservice: false, barAvailable: false };
  try {
    const { isTechnicianRequest, technicianCurrentVisitFilter } = require('../services/technician-visit-scope');
    const { isReService } = require('../services/re-service');
    let q = knex('scheduled_services')
      .leftJoin('services as s', 's.id', 'scheduled_services.service_id')
      .where('scheduled_services.id', String(serviceId));
    if (req && isTechnicianRequest(req)) q = technicianCurrentVisitFilter(req, q);
    const svc = await q.first('scheduled_services.id', 'scheduled_services.customer_id', 'scheduled_services.service_type', 'scheduled_services.is_callback', 's.service_key', 's.name as catalog_service_name');
    if (!svc) return ineligible;
    const reservice = svc.is_callback === true || isReService({ serviceKey: svc.service_key, serviceName: svc.catalog_service_name, serviceType: svc.service_type });
    if (reservice || !svc.customer_id) return { ...ineligible, isReservice: reservice };
    const handoff = require('../services/closeout-handoff');
    const ctx = await handoff.handoffContextField(
      knex,
      { id: svc.id, customerId: svc.customer_id, serviceType: svc.service_type },
      null,
      { techRole: req?.techRole },
    );
    const ff = ctx?.fieldFindingContext;
    if (!ff || ff.ownedLookupOk !== true || !Array.isArray(ff.ownedServiceKeys)) return ineligible;
    return { eligible: true, ownedServiceKeys: ff.ownedServiceKeys, isReservice: false, barAvailable: ff.barEnabled === true };
  } catch {
    return ineligible;
  }
}

/** Loads additive One-Breath closeout extras (office split + estimate intent) for /voice-fill/products. */
async function buildCloseoutVoiceExtras({ serviceId, note, req, knex }) {
  const split = splitExplicitOfficeNote(note);
  const gates = require('../config/feature-gates');
  if (!gates.oneBreathCloseoutAllowedForRole?.(req?.techRole)) return { split, extras: {} };
  const scope = await loadVisitEstimateScope(serviceId, req, knex);
  const rawIntent = scope.eligible ? extractSpokenEstimateIntent(note, scope) : { primary: null, extras: [] };
  const estimateIntent = { primary: rawIntent.primary, extras: rawIntent.extras, barAvailable: scope.barAvailable };
  return {
    split,
    extras: {
      officeNote: split.officeNote,
      customerNote: split.customerNote,
      internalChecks: split.internalChecks,
      estimateIntent,
    },
  };
}

/** Strips explicit office/internal markers fail-closed from any customer-bound string. */
function stripOfficeNoteForCustomer(value) {
  return typeof value === 'string' ? splitExplicitOfficeNote(value).customerNote : value;
}

function splitReportList(items) {
  if (!Array.isArray(items)) return { cleaned: items, office: '' };
  const cleaned = [];
  const officeParts = [];
  let inOfficeBlock = false;
  for (const item of items) {
    if (typeof item !== 'string') { cleaned.push(item); continue; }
    const segs = item.split(/\n+/).map((s) => s.trim()).filter(Boolean);
    const customerSegs = [];
    for (const seg of segs) {
      if (inOfficeBlock && !CUSTOMER_SECTION_HEADING_RE.test(seg)) {
        consumeOfficeContinuation(seg, officeParts);
        continue;
      }
      inOfficeBlock = false;
      const part = splitSegmentByMarker(seg);
      if (part.matched) inOfficeBlock = true;
      if (part.customer) customerSegs.push(part.customer);
      if (part.office) officeParts.push(part.office);
    }
    const customer = customerSegs.join('\n').replace(/^\[(?:protocol|found|next)\]\s*$/i, '').trim();
    if (customer) cleaned.push(customer);
  }
  return { cleaned, office: officeParts.join('\n').trim() };
}

/** Splits report-generation serviceNotes, observations, and recommendations into customer-safe text plus extractedOfficeField. */
function splitReportNotes(rawServiceNotes, rawObservations, rawRecommendations) {
  const base = typeof rawServiceNotes === 'string'
    ? splitExplicitOfficeNote(rawServiceNotes)
    : { customerNote: rawServiceNotes, officeNote: '' };
  const obs = splitReportList(rawObservations);
  const recs = splitReportList(rawRecommendations);
  const office = mergeOfficeNotes(mergeOfficeNotes(base.officeNote, obs.office), recs.office);
  return {
    serviceNotes: base.customerNote,
    observations: obs.cleaned,
    recommendations: recs.cleaned,
    extractedOfficeField: office ? { extractedOfficeNote: office } : {},
  };
}

/** Splits explicit office markers from completion notes, observations, recommendations, and parked [Next] notes without truncating extracted staff text. */
function splitCompletionNotes(rawTechnicianNotes, rawOfficeNote, rawExtractedOfficeNote = '', rawObservations, rawRecommendations, rawInternalRecommendations) {
  const extracted = typeof rawExtractedOfficeNote === 'string' ? rawExtractedOfficeNote.trim() : '';
  const split = typeof rawTechnicianNotes === 'string'
    ? splitExplicitOfficeNote(rawTechnicianNotes)
    : { hasExplicitMarker: false, customerNote: rawTechnicianNotes, officeNote: '' };
  const obs = splitReportList(rawObservations);
  const recs = splitReportList(rawRecommendations);
  const internalRecs = splitReportList(rawInternalRecommendations);
  const listOffice = mergeOfficeNotes(mergeOfficeNotes(obs.office, recs.office), internalRecs.office);
  const splitOffice = mergeOfficeNotes(mergeOfficeNotes(extracted, split.hasExplicitMarker ? split.officeNote : ''), listOffice);
  if (!split.hasExplicitMarker && !splitOffice) {
    return {
      technicianNotes: rawTechnicianNotes,
      officeNote: rawOfficeNote,
      observations: rawObservations,
      recommendations: rawRecommendations,
      internalRecommendations: rawInternalRecommendations,
      hasSplitOfficeNote: false,
    };
  }
  const cappedManual = typeof rawOfficeNote === 'string' ? rawOfficeNote.trim().slice(0, OFFICE_NOTE_MAX_CHARS) : '';
  return {
    technicianNotes: split.hasExplicitMarker ? split.customerNote : rawTechnicianNotes,
    officeNote: mergeOfficeNotes(cappedManual, splitOffice),
    observations: obs.cleaned,
    recommendations: recs.cleaned,
    internalRecommendations: internalRecs.cleaned,
    hasSplitOfficeNote: Boolean(splitOffice),
  };
}

/** Preserves full split office note text in staff-only internal_notes while keeping manual cap intact. */
function resolveCompletionOfficeNote(officeNote, hasSplitOfficeNote, capManualFn) {
  if (hasSplitOfficeNote && typeof officeNote === 'string') return officeNote.trim();
  return capManualFn(officeNote);
}

/** Returns { oneBreathCloseout: true } when GATE_ONE_BREATH_CLOSEOUT permits this role, else {}. */
function oneBreathContextField(techRole) {
  const gates = require('../config/feature-gates');
  return gates.oneBreathCloseoutAllowedForRole?.(techRole) ? { oneBreathCloseout: true } : {};
}

module.exports = {
  splitExplicitOfficeNote,
  stripOfficeNoteForCustomer,
  splitReportNotes,
  splitCompletionNotes,
  resolveCompletionOfficeNote,
  oneBreathContextField,
  extractSpokenEstimateIntent,
  mergeOfficeNotes,
  buildCloseoutVoiceExtras,
  EXPLICIT_OFFICE_MARKER_RE,
  OFFICE_NOTE_MAX_CHARS,
};
