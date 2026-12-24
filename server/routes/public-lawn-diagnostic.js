/**
 * Public, tokenized Lawn Diagnostic report routes (no auth, by design).
 *
 *   GET  /api/public/lawn-diagnostic/:token                 — read-only report
 *   POST /api/public/lawn-diagnostic/:token/quote-request   — request-a-quote CTA
 *
 * Both are listed in docs/public-route-contracts.md. The read route returns a
 * strictly whitelisted, customer-safe payload — never internal scores, raw AI,
 * product names, label constraints, reconciliation/QA internals, or tech notes.
 */

const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();

const db = require('../models/db');
const logger = require('../services/logger');
const { scrubCustomerText, safeConditionLabel, safeCustomerSummary, lowerConfidence, servedExpectation } = require('../services/lawn-diagnostic-report');
const {
  safePublicFirstName,
  safePublicCity,
  overallStatusLabel,
  sanitizePricingSnapshot,
} = require('../utils/public-report-egress');
const { etParts } = require('../utils/datetime-et');
const { publicFindingEvidence, publicBasis } = require('../services/lawn-diagnostic-evidence');
const { lawnReportInForce } = require('../services/assessment-staff-edits');
const { groupByReading, labeledFindings, newSodLine, publicConfidence, wateringSequenceInForce } = require('../services/lawn-public-findings');
const { cardFields, withCardPhotos } = require('../services/lawn-cards/page');
const { liveLawnQuote } = require('../services/lawn-cards/quote');
const featureGates = require('../config/feature-gates');

function evidenceGateLive() {
  return typeof featureGates.lawnDiagnosticEvidenceLive === 'function' && featureGates.lawnDiagnosticEvidenceLive();
}

const FULL_TOKEN_RE = /^[a-f0-9]{32}$/;

const readLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please try again in a minute.' },
});

const quoteLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please try again in a minute.' },
});

function parseJson(value, fallback = {}) {
  if (value == null) return fallback;
  if (typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

// Generate the customer-facing finding note SERVER-SIDE from safe fields. The raw
// finding customer_wording is client/LLM free-text and is never published — only a
// confidence-matched template over the scrubbed condition name reaches a prospect.
function safeFindingNote(name, confidence) {
  if (!name) return null;
  const lower = name.toLowerCase();
  return confidence === 'high'
    ? `We saw ${lower}.`
    : `We saw signs consistent with ${lower}.`;
}

// safeConditionLabel (the allowlist that maps any stored finding name → a fixed
// customer-facing condition label) is imported from lawn-diagnostic-report so the
// public egress and the customer-summary builders share ONE source of truth.

// SWFL seasonal note is SERVER-GENERATED from a fixed source keyed on the report's
// creation month — never the client-supplied contract.seasonal_context free text,
// which could carry product names, tech notes, or PII past the scrubber.
const SWFL_SEASONAL_NOTES = {
  winter: 'Winter in Southwest Florida means slower turf growth and cooler, drier weather, so lighter watering and a little patience go a long way right now.',
  spring: 'Spring is green-up season in Southwest Florida — warming soil wakes the lawn up, and weeds and early fungus can move in quickly.',
  summer: 'Summer brings heat, humidity, and afternoon storms to Southwest Florida, so fungus and insect pressure peak and steady monitoring matters most.',
  fall: 'Fall stays warm in Southwest Florida with tapering rain — a good window to help the turf recover before the cooler, drier months.',
};

function swflSeasonForMonth(month) {
  // SWFL bands: winter Dec–Feb, spring Mar–May, summer Jun–Sep, fall Oct–Nov.
  if (month === 12 || month <= 2) return 'winter';
  if (month <= 5) return 'spring';
  if (month <= 9) return 'summer';
  return 'fall';
}

function serverSeasonalNote(createdAt) {
  if (!createdAt) return null;
  const d = new Date(createdAt);
  if (Number.isNaN(d.getTime())) return null;
  // ET month — the portal is America/New_York; getMonth() (UTC on Railway) would
  // pick the wrong SWFL season for reports created near a month boundary.
  return SWFL_SEASONAL_NOTES[swflSeasonForMonth(etParts(d).month)] || null;
}

// Fixed response shape: only the keys named here ever leave the server, every
// customer-visible string is scrubbed at egress, and enums are clamped to known
// values. Even if a stale/buggy client stored unsanitized or extra nested data,
// no raw AI text, brand/active-ingredient name, or confirmed-pest claim escapes.
// Findings that read the same to the customer are listed once (groupByReading).
function publicFindings(diagnosis, evidenceLive) {
  // Allowlisted, confidence-gated labels — never the raw stored name, and never a
  // named cause for a low/unknown finding.
  return groupByReading(labeledFindings(diagnosis)).slice(0, 12).map(({ lead: { label: name, confidence, severity } }) => {
    // Fixed copy selected by the label and confidence — never the stored
    // observed_evidence / inferred_context / confirmation_step free text.
    const evidence = evidenceLive ? publicFindingEvidence(name, confidence) : null;
    return {
      name,
      confidence,
      severity,
      // Server-generated from the allowlisted label — never the raw client wording.
      customer_note: safeFindingNote(name, confidence),
      ...(evidence ? { evidence } : {}),
    };
  });
}

// Cause-specific expectations are published only when a confidence-gated public
// finding still names that cause. `findings[].name` is already downgraded to a generic
// symptom below moderate, so a stale/low stored expectation bucket can't leak
// disease/insect/weed copy past the naming gate. turf_recovery is generic.
function publicExpectations(expectations, findings) {
  const gatedNames = findings.map((f) => f.name.toLowerCase()).join(' ');
  const whenNamed = (cause, text) => (cause.test(gatedNames) && scrubCustomerText(text)) || null;
  return {
    weeds: whenNamed(/weed/, servedExpectation('weeds', expectations.weeds)),
    fungus: whenNamed(/fung/, expectations.fungus),
    insects: whenNamed(/chinch|caterpillar|grub|insect/, servedExpectation('insects', expectations.insects)),
    turf_recovery: scrubCustomerText(expectations.turf_recovery) || null,
  };
}

// Gate the hero summary + primary label by the MORE CONSERVATIVE of the top-level
// diagnosis confidence and the matching primary finding's own confidence. A stale or
// inconsistent contract (diagnosis.confidence 'high' but the primary finding 'low')
// must not publish a named pest in the hero just because the top-level value is high.
// `gate` decides the wording: a value that is missing or not one of ours never names
// a cause. `shown` is what the page prints: null for a stored value we do not know.
function heroConfidenceOf(diagnosis) {
  const read = (value) => publicConfidence(value) || 'unknown';
  const primaryRow = Array.isArray(diagnosis.findings)
    ? diagnosis.findings.find((f) => f && f.name === diagnosis.primary_finding)
    : null;
  const stored = diagnosis.confidence;
  const gate = lowerConfidence(stored == null ? null : read(stored), primaryRow && read(primaryRow.confidence)) || 'unknown';
  return { gate, shown: stored == null || publicConfidence(stored) ? gate : null };
}

/**
 * Whitelist a stored diagnostic into the customer-facing report payload.
 * Pure + exhaustive allowlist: only the fields named here ever leave the server.
 * Built from the contract in force: the stored contract with the staff edits
 * released to the customer's link applied (services/assessment-staff-edits.js).
 */
function buildPublicLawnReport(diagnostic = {}, { photoCount = null } = {}) {
  // GATE_LAWN_DIAGNOSTIC_EVIDENCE: the evidence behind each finding, as fixed
  // copy keyed by the allowlisted label and clamped confidence built below.
  // Gate off, no key is added anywhere in the payload.
  const evidenceLive = evidenceGateLive();
  const { contract, overallScore } = lawnReportInForce(diagnostic);
  const address = parseJson(diagnostic.address_snapshot, {});
  const contact = parseJson(diagnostic.contact_snapshot, {});
  const diagnosis = contract.diagnosis || {};
  const watering = contract.watering || {};
  const ongoing = watering.ongoing_irrigation || {};

  const findings = publicFindings(diagnosis, evidenceLive);

  const firstName = contact.first_name
    || (typeof contact.name === 'string' ? contact.name.trim().split(/\s+/)[0] : null)
    || null;

  const { gate: heroConfidence, shown: shownConfidence } = heroConfidenceOf(diagnosis);
  const newSod = newSodLine(contract);

  return {
    // Snapshots accept arbitrary strings at capture, so derive/allowlist at egress — a
    // malformed client could stash a street line, note, or gate code in first_name/city.
    first_name: safePublicFirstName(firstName),
    city: safePublicCity(address.city),
    overall_status: overallStatusLabel(overallScore),
    // Confidence-gated (finding-level): a low/unknown report never names a cause here.
    summary: safeCustomerSummary(contract.customer_summary, heroConfidence),
    // Fixed server line, only on an assessment that recorded sod still rooting.
    ...(newSod ? { new_sod: newSod } : {}),
    // Allowlisted, confidence-gated label, never the raw stored primary_finding.
    primary_finding: diagnosis.primary_finding ? safeConditionLabel(diagnosis.primary_finding, heroConfidence) : null,
    // The conservative hero confidence, so the badge can't contradict a downgraded label.
    confidence: shownConfidence,
    findings,
    // How many photos the read used and whether their quality held it back —
    // a fixed sentence, never the stored photo limitations (free text).
    ...(evidenceLive ? { basis: publicBasis({ photoCount, photoQuality: (contract.input_assessment || {}).photo_quality }) } : {}),
    watering: {
      customer_sequence: scrubCustomerText(wateringSequenceInForce(contract)) || null,
      restriction_summary: scrubCustomerText(ongoing.restriction_summary_customer) || null,
    },
    expectations: publicExpectations(contract.expectations || {}, findings),
    // Server-generated from scrubbed finding names — NOT contract.watch_items,
    // which is built from finding.confirmation_step (internal tech/QA text).
    watch_items: [...new Set(findings.map((f) => f.name).filter(Boolean))].slice(0, 6)
      .map((name) => `We'll keep an eye on ${name.toLowerCase()} and how it responds.`),
    // Server-generated from the report's creation month — never client free text.
    seasonal_context: serverSeasonalNote(diagnostic.created_at),
    // Server-computed at claim time by the pricing engine (funnel reports only;
    // tech-sent reports have no snapshot and emit null). Re-clamped at egress.
    pricing: sanitizePricingSnapshot(parseJson(diagnostic.pricing_snapshot, null)),
    // A staff-created card report (lawn-cards/): the page shows its cards in place of the lines above. Nothing on any other.
    ...cardFields(diagnostic.source, contract),
  };
}

/**
 * Strict quote-request body validation BEFORE any coercion. Rejects
 * null/''/false/[] for name and requires a usable email or phone.
 */
function validateQuoteRequest(body = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'invalid_body' };
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) return { ok: false, error: 'name_required' };

  const email = typeof body.email === 'string' ? body.email.trim() : '';
  const phoneDigits = typeof body.phone === 'string' ? body.phone.replace(/\D/g, '') : '';
  const validEmail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email);
  const validPhone = phoneDigits.length >= 10;
  if (!validEmail && !validPhone) return { ok: false, error: 'contact_required' };

  return {
    ok: true,
    value: {
      name: name.slice(0, 200),
      email: validEmail ? email.slice(0, 200) : null,
      phone: validPhone ? phoneDigits.slice(0, 20) : null,
      best_time: typeof body.best_time === 'string' ? body.best_time.trim().slice(0, 120) : null,
      message: typeof body.message === 'string' ? body.message.trim().slice(0, 1000) : null,
    },
  };
}

async function loadSentDiagnostic(token) {
  if (!FULL_TOKEN_RE.test(String(token || ''))) return null;
  const row = await db('lawn_diagnostics')
    .where({ report_token: token, status: 'sent' })
    .whereNotNull('report_expires_at')
    .where('report_expires_at', '>', db.fn.now())
    .first();
  if (!row) return null;
  // Fail closed: a missing or past expiry is never public (defense in depth if a
  // row is ever loaded without the DB predicate).
  if (!row.report_expires_at || new Date(row.report_expires_at).getTime() <= Date.now()) return null;
  return row;
}

function setPrivacyHeaders(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

// A card report with its photos signed, and the customer's own live lawn quote when there is one. Any other as it is.
async function cardReport(row, built, { preview = false } = {}) {
  if (!built?.cards) return built;
  const [report, quote] = await Promise.all([withCardPhotos(built, { diagnosticId: row.id, knex: db }), liveLawnQuote(row, { preview })]);
  return quote ? { ...report, quote } : report;
}

// GET /api/public/lawn-diagnostic/:token
router.get('/:token', readLimiter, async (req, res, next) => {
  try {
    setPrivacyHeaders(res);
    const row = await loadSentDiagnostic(req.params.token);
    if (!row) return res.status(404).json({ error: 'Report not found' });
    // Funnel-stage stamp: first successful report view. Intentionally
    // fire-and-forget (void, .catch attached) — a metrics write must never
    // add latency or failure to the customer's report load; the guarded
    // update makes concurrent first views idempotent.
    if (!row.report_first_viewed_at) {
      void db('lawn_diagnostics')
        .where({ id: row.id })
        .whereNull('report_first_viewed_at')
        .update({ report_first_viewed_at: db.fn.now() })
        .catch((err) => logger.warn(`[public-lawn-diagnostic] view stamp failed: ${err.message}`));
    }
    // The photo count behind the report's basis line. Read only while the
    // evidence gate is live; a failed count just leaves the number out.
    let photoCount = null;
    if (evidenceGateLive()) {
      try {
        const counted = await db('lawn_diagnostic_photos').where({ diagnostic_id: row.id }).count('id as count').first();
        const n = Number(counted && counted.count);
        photoCount = Number.isInteger(n) && n > 0 ? n : null;
      } catch (err) {
        logger.warn(`[public-lawn-diagnostic] photo count failed: ${err.message}`);
      }
    }
    // Glass is the unconditional report theme now (GATE_REPORT_GLASS retired).
    // This route only serves the live customer view, which always renders glass.
    return res.json({
      success: true,
      report: await cardReport(row, buildPublicLawnReport(row, { photoCount })),
      glassDefault: true,
    });
  } catch (err) {
    return next(err);
  }
});

// POST /api/public/lawn-diagnostic/:token/quote-request
router.post('/:token/quote-request', quoteLimiter, async (req, res, next) => {
  try {
    setPrivacyHeaders(res);
    const row = await loadSentDiagnostic(req.params.token);
    if (!row) return res.status(404).json({ error: 'Report not found' });

    const parsed = validateQuoteRequest(req.body);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });

    const address = parseJson(row.address_snapshot, {});
    const [firstName, ...restName] = parsed.value.name.split(/\s+/);

    try {
      await db.transaction(async (trx) => {
        const [lead] = await trx('leads').insert({
          first_name: firstName || parsed.value.name,
          last_name: restName.join(' ') || null,
          phone: parsed.value.phone,
          email: parsed.value.email,
          address: address.line1 || null,
          city: address.city || null,
          zip: address.zip || null,
          lead_type: 'lawn_diagnostic',
          service_interest: 'lawn care',
          first_contact_channel: 'lawn_diagnostic_report',
          status: 'new',
          extracted_data: JSON.stringify({
            diagnostic_id: row.id,
            source: 'quote_request',
            best_time: parsed.value.best_time,
            message: parsed.value.message,
          }),
        }).returning(['id']);

        // One-shot guard + eligibility re-check inside the txn: only the first
        // quote-request on a still-sent, unexpired report links a lead. Re-asserting
        // status/expiry closes the TOCTOU between loadSentDiagnostic and this update
        // (archive/expiry mid-flight rolls back the lead insert). 0 rows → 409.
        const updated = await trx('lawn_diagnostics')
          .where({ id: row.id, report_token: req.params.token, status: 'sent' })
          .whereNull('lead_id')
          .whereNotNull('report_expires_at')
          .where('report_expires_at', '>', trx.fn.now())
          .update({ lead_id: lead.id, updated_at: trx.fn.now() });
        if (updated === 0) {
          const err = new Error('already_submitted');
          err.code = 'ALREADY_SUBMITTED';
          throw err;
        }
      });
    } catch (txErr) {
      if (txErr.code === 'ALREADY_SUBMITTED') {
        return res.status(409).json({ error: 'A request has already been submitted for this report.' });
      }
      throw txErr;
    }

    logger.info(`[public-lawn-diagnostic] quote-request captured for diagnostic ${row.id}`);
    return res.status(201).json({ success: true });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
// Named export for the lawn-assessment funnel route (routes/public-lawn-assessment.js),
// which builds its teaser from the SAME egress allowlist so the pre-capture
// payload can never be more permissive than the full report. (Same route-module
// cross-export precedent as property-lookup-v2's performPropertyLookup.)
module.exports.buildPublicLawnReport = buildPublicLawnReport;
module.exports.cardReport = cardReport; // the staff preview serves the same page (routes/admin-photo-assessments.js)
module.exports._test = {
  FULL_TOKEN_RE,
  buildPublicLawnReport,
  validateQuoteRequest,
  overallStatusLabel,
};
