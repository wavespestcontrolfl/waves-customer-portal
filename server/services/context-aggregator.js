const db = require('../models/db');
const logger = require('./logger');
const { isUnmodeledInvoice } = require('./payment-status-contract');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
const { loadLivePayerLinkage, excludeLiveOwnedPayerPayments } = require('./payer-linkage');
const { loadFailedPaymentFacts, standaloneFailedTotal, excludeNeverAttemptedDeferrals } = require('./failed-payments');
// the payments display read over-fetches so payer-linked rows can be dropped without starving the window
const PAYMENT_OVERFETCH = 40;
const PAYMENT_MAX_PAGES = 5; // at most 200 rows read for the 5-row homeowner window
// how many open own invoices the SMS context lists (the target list for Zelle / invoice status); flagged when cut
const OPEN_INVOICES_CAP = 100;
const {
  INVOICE_UNCOLLECTIBLE_STATUSES, invoiceAmountDue, invoiceWithdrawnFromCustomer, isCollectibleOwnInvoice, hasCollectibleAmountDue,
  OWN_COLLECTIBLE_INVOICE_STATUSES, PARTIALLY_PAID_STATUS, isUncountedPartialDueInvoice,
} = require('./invoice-helpers');
const { customerOnAutopay, isPaused } = require('./autopay-eligibility');
const { visitReportCustomerCopy, carriesReportNote } = require('./service-report/technician-report-copy');
const { etDateString, formatETTime } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');

// The completed services read for SERVICE HISTORY (most recent first).
const SERVICE_HISTORY_LIMIT = 5;
// The visits SERVICE HISTORY lists (buildContext's serviceHistory slice), each with its findings when the texting AI asks for them.
const SERVICE_HISTORY_FINDINGS_VISITS = 3;
const { arrivalWindowRange } = require('../utils/sms-time-format');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
// LIVE ETA (GATE_SMS_REAL_ANSWERS): reuses the exact functions + bounds
// the public tracking page uses (server/routes/track-public.js) — never
// reimplemented here — so the minutes the AI states match what the
// customer would see on their own tracking link.
const { resolveFreshTechPosition } = require('./tracking-vehicle-location');
const { calculateBoundedTrackingEta, finiteNumber, techMappingCutoff, STALE_TECH_STATUS_MS } = require('./customer-tracking-eta');
const { resolveLiveEtaDestination, usesCustomerCoordinates, deviceFingerprint, calendarDay, mappingGeneration } = require('./live-eta-destination');
const { sendTimeTrackTokenLive } = require('./sms-track-links');
const { publicPortalUrl } = require('../utils/portal-url');
const { gateEnvValue } = require('../config/feature-gates');
const { loadVisitLoops, emptyVisitLoops } = require('./visit-loops-facts');
const { DAY_ONLY_ARRIVAL_NOTE, loadDayOnlyCheck } = require('./day-only-ai-context');

function parseFailedRowDecline(row) {
  if (!row || String(row.status || '').toLowerCase() !== 'failed' || row.superseded_by_payment_id != null) return null;
  let meta = row.metadata;
  if (typeof meta === 'string') {
    try { meta = JSON.parse(meta); } catch { return null; }
  }
  return meta && meta.stripe_decline ? meta.stripe_decline : null;
}

function escalateClassCDeclinesIfLive(customerId, recentWindow, billingUnavailable) {
  if (billingUnavailable || !customerId || !Array.isArray(recentWindow)) return;
  if (!require('../config/feature-gates').paymentDeclineDiagnosisLive()) return;
  const { classifyStripeDecline, notifyClassCDeclineAlert } = require('./payment-decline-diagnosis');
  for (const row of recentWindow) {
    const decline = parseFailedRowDecline(row);
    if (!decline) continue;
    const diag = classifyStripeDecline(decline, { channel: 'auto_notice', payerVerified: true, customerAskedWhy: false });
    if (diag.raiseAdminAlert) {
      notifyClassCDeclineAlert({ customerId, paymentId: row.id, declineCode: diag.reasonCode }).catch(() => {});
    }
  }
}

// Statuses that represent a real, confidently-stated upcoming visit. This is
// an ALLOW-list (fail-closed) on purpose: a deny-list of cancelled/completed
// would leak phantom rows into customer-facing facts. 'rescheduled' keeps the
// STALE date/window until the office actions it through SmartRebooker
// (admin-schedule.js:1069-1075), and 'skipped'/'no_show' are terminal — none
// is a visit we can promise a date for. pending+confirmed are the live set
// (545/545 upcoming in prod); en_route/on_site cover the same-day in-progress
// case a texting customer may hit. The value lives in the canonical
// visit-context module; the rationale above is this consumer's.
const { UPCOMING_SERVICE_STATUSES, TERMINAL_ROW_STATUSES, LIVE_TRACK_STATES } = require('./visit-context/statuses');

// Calls the extractor affirmatively classified as not-a-real-conversation
// with this customer — their summaries must never ground an SMS reply.
const EXCLUDED_CALL_TYPES = new Set(['spam', 'wrong_number']);
// V2-enriched natures that are affirmatively NOT a conversation with this
// customer (Codex r8): a shadow-mode V2 can classify a call spam while the
// legacy signals stay silent — a valid V2 verdict wins.
const EXCLUDED_V2_NATURES = new Set(['spam_solicitation', 'robocall', 'wrong_number', 'vendor_or_partner']);

// Deterministic access-code redaction (Codex r1, PR #3076): free-text fields
// REALLY carry code values — call-profile-enrichment persists strings like
// "front gate code is 4545" into access_notes — so presence-booleans on the
// dedicated code columns are not enough. Any 3-8 digit run within a short
// window after a code-ish keyword is masked before the text can reach a
// prompt (and therefore facts_block rows and sealed-eval items).
const ACCESS_CODE_KEYWORDS = 'gate|garage|door|lock\\s*box|keypad|entry|access|alarm|pin|code|combo|combination|passcode|password|passphrase';
const ACCESS_CODE_RE = new RegExp(`\\b(${ACCESS_CODE_KEYWORDS})\\b([^\\n]{0,40}?)\\b(\\d{3,8})\\b`, 'gi');
// Reverse order too (Codex r5): "4545 is the gate code" — digits first,
// keyword within the following window.
const ACCESS_CODE_REVERSE_RE = new RegExp(`\\b(\\d{3,8})\\b([^\\n]{0,40}?)\\b(${ACCESS_CODE_KEYWORDS})\\b`, 'gi');
// Non-numeric credentials (Codex r6: "gate code BLUE", "door pin BLUE 1234"):
// inside any segment that carries BOTH an access keyword and a code noun,
// every value-shaped token (digit run, ALLCAPS word, letter+digit mix) is
// masked. Over-redaction is the safe direction for access text; the keyword
// words themselves stay legible.
// "A combination of ants and roaches" is a pest complaint, not a credential.
// combo / combination is an access word EXCEPT in that one affirmative form
// — "of" followed by a pest name (Codex #5542 r13: an allowlist of access
// points always misses one, e.g. "the combination of my backyard fence").
// One source for every screen: this module's token passes, the comms scrub
// (completion-comms-context.js) and the re-service card's location filter.
// The digit passes above still key on the bare word.
const COMBINATION_PEST_NAME = '(?:pests?|bugs?|insects?|critters?|(?:fire\\s+)?ants?|roach(?:es)?|cockroach(?:es)?|spiders?|rodents?|rats?|mice|termites?|fleas?|ticks?|mosquito(?:e?s)?|wasps?|bees?|hornets?|fl(?:y|ies)|gnats?|beetles?|silverfish|crickets?|centipedes?|millipedes?|scorpions?|earwigs?|moths?|weevils?|lizards?|frogs?|snakes?|squirrels?|raccoons?)';
const COMBINATION_NOUN = `(?:combo|combination)s?(?!\\s+of\\s+(?:the\\s+|these\\s+|those\\s+|both\\s+|several\\s+|different\\s+|two\\s+|three\\s+)?${COMBINATION_PEST_NAME}\\b)`;
const TOKEN_CONTEXT_KEYWORDS = ACCESS_CODE_KEYWORDS.replace('combo|combination', COMBINATION_NOUN);
const ACCESS_CODE_NOUN_RE = new RegExp(`\\b(?:code|pin|${COMBINATION_NOUN}|passcode|password|passphrase)\\b`, 'i');
const ACCESS_CODE_CONTEXT_RE = new RegExp(`\\b(?:${TOKEN_CONTEXT_KEYWORDS})\\b`, 'i');
// …but "combination of" next to ANY access point in the same segment ("blue
// is the combination of the side gate") is a credential again (Codex r11).
const BARE_COMBINATION_RE = /\b(?:combo|combination)s?\b/i;
const COMBINATION_ACCESS_POINT_RE = /\b(?:gates?|garage|doors?|locks?|padlocks?|lock\s*box(?:es)?|lockbox(?:es)?|keypads?|sheds?|safe|entry|entrance)\b/i;
const accessCodeNounIn = (seg) => ACCESS_CODE_NOUN_RE.test(seg)
  || (BARE_COMBINATION_RE.test(seg) && COMBINATION_ACCESS_POINT_RE.test(seg));
const ACCESS_CODE_VALUE_RE = /\b(?:\d{3,8}|[A-Z]{2,10}|[A-Za-z]*\d[A-Za-z0-9#*]*)\b/g;
// Lowercase credentials (Codex r7: "gate code blue", "the gate code is
// waves") can't be shape-detected — they're masked POSITIONALLY: the 1-2
// tokens directly following the code noun (with optional is/: connector),
// and the token directly before "is/= the … code" phrasing.
// Up to FOUR value tokens (Codex r10): spoken credentials arrive as number
// words — "four five four five" — and a two-token cap leaked the tail.
const ACCESS_CODE_AFTER_NOUN_RE = /\b(code|pin|combo|combination|passcode|password|passphrase)\b(\s*(?:is|:|=|-)?\s*)((?:["'\u201c\u2018]?[A-Za-z0-9#*]{1,12}["'\u201d\u2019]?\s*){1,4})/gi;
// Up to FOUR reverse-order tokens + password nouns (Codex r11): "four five
// four five is the gate code" / "waves is the gate password".
const ACCESS_CODE_BEFORE_NOUN_RE = /((?:["'“‘]?[A-Za-z0-9#*]{1,12}["'”’]?\s+){1,4})((?:is|=)\s+(?:the\s+)?[^.\n]{0,20}?\b(?:code|pin|combo|combination|passcode|password|passphrase)\b)/gi;
const ACCESS_CODE_STOPWORDS = new Set(['gate', 'garage', 'door', 'lockbox', 'lock', 'box', 'keypad', 'entry', 'access', 'alarm', 'pin', 'code', 'combo', 'combination', 'passcode', 'password', 'passphrase', 'is', 'the', 'a', 'an', 'use', 'tech', 'only', 'for', 'to', 'and', 'or', 'needed', 'required', 'broken', 'works', 'not', 'no', 'none', 'unknown', 'same', 'new', 'old']);
// Structured sensitive identifiers (Codex r11): SSNs and card-number runs
// spoken on calls or typed into notes must never reach a prompt or a
// persisted facts_block. Deterministic shapes: dashed SSN, keyword-adjacent
// digit runs, and 12-19 digit runs with optional separators.
const SSN_DASHED_RE = /\b\d{3}[- ]\d{2}[- ]\d{4}\b/g;
const SSN_KEYWORD_RE = /\b(ssn|social(?:\s+security)?(?:\s+number)?)\b([^.\n]{0,20}?)\b(\d[\d- ]{7,13}\d)\b/gi;
const CARD_NUMBER_RE = /\b(?:\d[ -]?){12,19}\b/g;
const CVV_RE = /\b(cvv2?|cvc|security\s+code|card\s+code)\b([^.\n]{0,15}?)\b(\d{3,4})\b/gi;
function redactSensitiveIdentifiers(text) {
  return String(text || '')
    .replace(SSN_DASHED_RE, '[redacted]')
    .replace(SSN_KEYWORD_RE, (m, kw, mid) => `${kw}${mid}[redacted]`)
    .replace(CARD_NUMBER_RE, (m) => (m.replace(/[^\d]/g, '').length >= 12 ? '[redacted]' : m))
    .replace(CVV_RE, (m, kw, mid) => `${kw}${mid}[redacted]`);
}

function redactAccessCodes(text) {
  let out = String(text || '');
  // repeat until stable: "gate code 1234 and garage 5678" needs both masked
  for (let i = 0; i < 5; i += 1) {
    const next = out
      .replace(ACCESS_CODE_RE, (m, kw, mid) => `${kw}${mid}[redacted]`)
      .replace(ACCESS_CODE_REVERSE_RE, (m, digits, mid, kw) => `[redacted]${mid}${kw}`);
    if (next === out) break;
    out = next;
  }
  // Alphanumeric credential pass, per sentence-ish segment.
  out = out.split(/([.;\n])/).map((seg) => {
    if (!ACCESS_CODE_CONTEXT_RE.test(seg) || !accessCodeNounIn(seg)) return seg;
    let masked = seg.replace(ACCESS_CODE_VALUE_RE, (tok) => (
      ACCESS_CODE_STOPWORDS.has(tok.toLowerCase()) ? tok : '[redacted]'
    ));
    // Positional lowercase pass (Codex r7): the tokens adjacent to the code
    // noun are the credential regardless of casing.
    masked = masked.replace(ACCESS_CODE_AFTER_NOUN_RE, (m, noun, mid, tokens) => {
      const maskedTokens = String(tokens || '').replace(/["'\u201c\u2018]?[A-Za-z0-9#*]{1,12}["'\u201d\u2019]?/g, (tok) => {
        const bare = tok.replace(/["'\u201c\u201d\u2018\u2019]/g, '').toLowerCase();
        return ACCESS_CODE_STOPWORDS.has(bare) ? tok : tok.replace(/[A-Za-z0-9#*]+/, '[redacted]');
      });
      return `${noun}${mid}${maskedTokens}`;
    });
    masked = masked.replace(ACCESS_CODE_BEFORE_NOUN_RE, (m, tokens, rest) => {
      const maskedTokens = String(tokens || '').replace(/["'“‘]?[A-Za-z0-9#*]{1,12}["'”’]?/g, (tok) => {
        const bare = tok.replace(/["'“”‘’]/g, '').toLowerCase();
        return ACCESS_CODE_STOPWORDS.has(bare) ? tok : tok.replace(/[A-Za-z0-9#*]+/, '[redacted]');
      });
      return `${maskedTokens}${rest}`;
    });
    return masked;
  }).join('');
  return redactSensitiveIdentifiers(out);
}

// Canonical lawn scoring, mirrored from routes/lawn-health.js:39-59 (the
// route exports only its router). Modern rows trust the stored overall_score;
// legacy rows recompute under the four-category weighting so this fact can
// never disagree with the portal/report score.
// The scheduled_services id of an upcoming visit, carried on the context
// entry for the texting AI's scheduler-backed offers (GATE_SMS_OFFERS_SCHEDULER,
// sms-shadow-drafter). NON-ENUMERABLE on purpose: this context is serialized
// whole into LLM-visible payloads elsewhere (lead-response get_customer_context
// tool result, the managed assistant snapshot, email reply facts), and an
// internal row id must never ride there. A direct property read still works;
// JSON.stringify, spread and Object.keys do not see it.
function withScheduledServiceId(entry, id) {
  if (id != null) Object.defineProperty(entry, 'scheduledServiceId', { value: id, enumerable: false });
  return entry;
}

// The series link of an upcoming visit for the texting AI's next-of-series
// identity: seriesKey (seriesKeyOfRow) and seriesExclusive (stampSeriesExclusive:
// that series is ALL of the customer's upcoming work, beyond the listed rows).
// Non-enumerable for the same reason as the row id above.
function withSeriesKey(entry, row) {
  Object.defineProperty(entry, 'seriesKey', { value: seriesKeyOfRow(row), enumerable: false });
  Object.defineProperty(entry, 'seriesExclusive', { value: row?.series_exclusive === true, enumerable: false });
  return entry;
}

function lawnStressDamage(row = {}) {
  if (row.stress_damage != null) return row.stress_damage;
  return Math.min(row.fungus_control ?? 100, row.thatch_level ?? 100);
}
function lawnOverall(row = {}) {
  if (row.overall_score != null && row.stress_damage != null) return row.overall_score;
  return Math.round(
    (row.turf_density || 0) * 0.30 +
    (row.weed_suppression || 0) * 0.25 +
    (row.color_health || 0) * 0.25 +
    lawnStressDamage(row) * 0.20
  );
}

function visitStructuredNotes(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

// The ONLY sanctioned customer copy inside technician_notes is the reviewed
// report parse (owner ruling 2026-07-16; the raw field carries access codes,
// billing notes, and candid remarks). Anything that doesn't parse renders as
// NO notes — never the raw text. One rule for every customer render of the
// note (owner ruling 2026-10-01: customers see only the report text, never
// the tech's raw note): the texting AI's context and the pre-visit brief
// here, the voice agent's visit report and history, the portal's service
// history, the service-report PDF and the pay page.
//
// Takes the service_records row (technician_notes, structured_notes,
// service_data, and completion_source for `projectLine`):
//   - a typed report held from customers (typedReportDelivery other than
//     auto_send) shows none;
//   - the parse's body (null when a banned-copy screen flagged it; Codex r5:
//     the vetted joined copy) stands only where the web report would let it
//     (activity-indicators technicianReportDrivesSummary: the frozen
//     rejection, the governing typed story, the rodent trapping screens);
//   - the WDO inspection-fee scrub and the access-code redactor run on top
//     (parser-approved is not code-free).
// `projectLine`: a project completion's note is not a technician's note:
// project-completion.js writes it from the project's own title and
// recommendations, which the customer's project report already shows, so
// the portal's own renders keep it, scrubbed and redacted.
// Fails closed: anything unreadable or throwing is no notes.
function customerSafeVisitNotes(record, { projectLine = false } = {}) {
  if (!record || typeof record !== 'object') return null;
  try {
    const structured = visitStructuredNotes(record.structured_notes);
    const { suppressesCustomerArtifacts } = require('../routes/services');
    if (suppressesCustomerArtifacts(structured)) return null;
    const { customerSafeServiceNotes } = require('./project-types');
    let copy = null;
    // A record that carries the technician's own note keeps the raw note in
    // technician_notes, so it never takes the project path (which reads that
    // column): its notes are the note or nothing. Both read the stored value,
    // not `structured`: stored notes that cannot be read count as a note
    // (carriesReportNote), and visitStructuredNotes reads them as {}.
    const ownNote = carriesReportNote(record.structured_notes);
    if (projectLine && !ownNote && (record.completion_source === 'project_completion' || structured.projectCompletion === true)) {
      copy = customerSafeServiceNotes(record.technician_notes, structured);
    } else {
      const serviceData = typeof record.service_data === 'string'
        ? JSON.parse(record.service_data || '{}')
        : (record.service_data || {});
      const body = visitReportCustomerCopy(record)?.body || null;
      const { technicianReportDrivesSummary } = require('./service-report/activity-indicators');
      if (!technicianReportDrivesSummary({ serviceData, body, ownNote })) return null;
      copy = customerSafeServiceNotes(body, structured);
    }
    const safe = copy ? redactAccessCodes(copy) : null;
    return safe && String(safe).trim() ? safe : null;
  } catch { return null; }
}

// Texting AI facts (owner 2026-11-25): the open estimate's per-application price (with its setup fee and pay-for-the-year total, owner
// 2026-11-26), the customer's prepaid visits left, the prep guide of the booked (else last) visit, and (owner 2026-11-26, texting AI gap
// 2) whether the latest visits' service reports went out by email and the
// findings of the OLDER visits SERVICE HISTORY lists (sms-staff-facts, loadLatestVisitFindings). Numbers, the guide's own published sentences,
// a delivery state and the findings pipeline's own rows only (never technician or visit notes, never an email address); a read that fails is
// null. OPT IN (`includeSmsStaffFacts`: true = all of them, or an object naming the ones a caller needs): only the texting AI's draft and
// the unanswered-text fingerprint (which hashes the block the draft was written from, guide and report delivery included) ask for the guide
// and the reports; the send-time payment recheck names the number facts it re-renders and never reads them. Every other caller skips the
// reads and the keys. The drafting callers pass the GATE_SMS_REAL_ANSWERS gate as the opt-in (a new draft needs it); the send-time recheck
// asks regardless, so a reviewed card keeps its live recheck after a gate rollback. Never in a frozen replay (asOf): these read today's rows,
// never an earlier day's.
async function loadSmsStaffFacts({ customer, pendingEstimate, serviceHistory, asOfDate, optedIn, prepGuideFamily }) {
  if (!optedIn || asOfDate) return { estimateFacts: null, prepaidPlans: null, prepGuide: null, reportFacts: {}, olderVisitFindings: [] };
  const want = optedIn === true ? { estimate: true, prepaid: true, guide: true, reports: true, findings: true } : optedIn;
  const staffFacts = require('./sms-staff-facts');
  // The guide fallback reads the completed services of the latest service day: the history is ordered by that date alone, so several can tie.
  // The history is a short page (SERVICE_HISTORY_LIMIT rows): a latest day that fills it may continue past it, so no guide is named then.
  const latestDay = dateOnlyString(serviceHistory?.[0]?.service_date);
  const lastServices = serviceHistory?.length >= SERVICE_HISTORY_LIMIT && serviceHistory.every((record) => dateOnlyString(record.service_date) === latestDay)
    ? null
    : (serviceHistory || []).filter((record) => dateOnlyString(record.service_date) === latestDay);
  const [estimateFacts, prepaidPlans, prepGuide] = await Promise.all([
    want.estimate ? staffFacts.loadEstimateFacts(pendingEstimate, { db }) : null,
    want.prepaid ? staffFacts.loadPrepaidPlanFacts(customer.id, { db }) : null,
    want.guide ? staffFacts.loadPrepGuideFacts(customer.id, lastServices, { db, family: prepGuideFamily }) : null,
  ]);
  const [reportFacts, olderVisitFindings] = await Promise.all([
    // the latest completed visits' report emails (the key is absent unless asked for, so other callers' contexts keep their shape)
    want.reports ? staffFacts.loadReportDeliveryFacts(customer.id, serviceHistory, { db }).then((reportDeliveries) => ({ reportDeliveries })) : {},
    // "what did the tech find" about a visit before the last one: the findings of the older visits SERVICE HISTORY lists, by the same rule
    // as the latest visit's (GATE_SMS_PROMPT_B1, customer-safe notes required, the findings pipeline's own rows only)
    want.findings ? Promise.all((serviceHistory || []).slice(1, SERVICE_HISTORY_FINDINGS_VISITS).map((record) => loadLatestVisitFindings(record))) : [],
  ]);
  return { estimateFacts, prepaidPlans, prepGuide, reportFacts, olderVisitFindings };
}

// GATE_SMS_PROMPT_B1 (change A, owner 2026-10-24): the LATEST finished visit's service_findings (title, detail, recommendation, severity,
// category) for the texting AI's SERVICE HISTORY. Only when that visit has customer-safe notes (customerSafeVisitNotes returned text:
// a held or suppressed report shows none), every text field through the access-code redactor, never technician_notes. Fail soft:
// an unreadable table is no findings. null when the gate is off, there is no visit or nothing qualifies.
async function loadLatestVisitFindings(record) {
  if (!record?.id || !require('../config/feature-gates').smsPromptB1Live() || !customerSafeVisitNotes(record)) return null;
  try {
    // The provenance rule runs in SQL. Every row of the visit is read (production, 2026-11-20: at most 4 on
    // one visit) and the cut to five runs after the filters: on a record that carries the technician's own
    // note, provenFindingRows screens each row as the report does (finding-provenance.js), so a cap before
    // the screen could fill with refused rows and hide one that passes. voice-agent/relay-visit.js reads the
    // same way.
    const rows = await db('service_findings').where({ service_record_id: record.id })
      .whereRaw("(btrim(COALESCE(detail, '')) <> '' OR btrim(COALESCE(recommendation, '')) <> '')")
      .orderBy('created_at').orderBy('id')
      .select('title', 'detail', 'recommendation', 'severity', 'category');
    const { provenFindingRows } = require('./service-report/finding-provenance');
    // PROVENANCE, not category (the customer report's own rule, ServiceReportDocument.jsx; voice-agent/relay-visit.js applies the same one):
    // findings synthesized from RAW technician notes are inserted title-only, so a bare title is never shown. Only a row carrying
    // structured detail or recommendation came from the findings pipeline (owner ruling 2026-07-16: internal notes never reach a prompt).
    // The SQL above already enforces it; the check here keeps the rule if a redaction empties a field.
    const findings = provenFindingRows(rows, record.structured_notes).map((r) => ({
      title: redactAccessCodes(r.title) || null,
      detail: redactAccessCodes(r.detail) || null,
      recommendation: redactAccessCodes(r.recommendation) || null,
      severity: r.severity || null,
      category: r.category || null,
    })).filter((f) => f.title && (String(f.detail || '').trim() || String(f.recommendation || '').trim())).slice(0, 5);
    return findings.length ? findings : null;
  } catch (err) {
    logger.warn(`[context-aggregator] latest visit findings read failed: ${err.code || err.name || 'error'}`);
    return null;
  }
}

// How each resolved lane may be described to the customer (codex #3128 r8).
//
// Every lane gets its OWN truthful sentence. A blanket "not monthly, quote per
// application" was wrong for annual prepay — that plan is already paid for the
// year, so a per-application price is not what they owe either. And note
// per_visit's copy: the lane is an internal billing mechanism (invoice on
// completion), NOT customer wording — recurring work is always described "per
// application", never "per visit".
//
// `short` is the CUSTOMER-SAFE name, and the only form that may be serialized
// into buildSummary — which IS the managed agent's context snapshot
// (managed-assistant.js stores ctx.summary verbatim). Echoing the raw mode
// there put the forbidden word "per visit" into authoritative grounding
// (codex #3128 r9).
const BILLING_LANE_COPY = {
  monthly_membership: {
    monthlyBilled: true,
    short: 'monthly membership',
    copy: 'MONTHLY MEMBERSHIP — dues are charged monthly, so this customer\'s monthly rate IS their price. State it plainly.',
  },
  annual_prepay: {
    monthlyBilled: false,
    short: 'annual prepay (paid for the year)',
    copy: 'ANNUAL PREPAY — already paid up front for the year. Never describe a monthly charge, and never quote a per-application price as something they owe.',
  },
  per_application: {
    monthlyBilled: false,
    short: 'per application',
    copy: 'PER APPLICATION — quote the per-application price and the number of applications a year.',
  },
  per_visit: {
    monthlyBilled: false,
    // NOT "per visit" — the mode name is an internal billing mechanism
    // (invoice on completion); the customer-facing unit is the application.
    short: 'per application',
    copy: 'PER APPLICATION (invoiced after each service) — quote the per-application price; never say "per visit" to a customer.',
  },
  one_time: {
    monthlyBilled: false,
    short: 'one-time job',
    copy: 'ONE-TIME — a single job with no recurring billing relationship.',
  },
};

// An EXPLICIT monthly_membership row with no positive rate is UNPRICED, not
// free (codex #3141 r1): the dues cron only selects monthly_rate > 0
// (billing-cron.js) and chargeMonthly refuses a non-positive rate outright,
// so NO monthly charge can run for that row — asserting "dues are charged
// monthly" describes a charge that does not exist, and the amount line that
// would have qualified it is omitted precisely because there is no amount.
// The INFERRED lane cannot reach this state: resolveBillingLane requires a
// positive rate before it will infer membership at all.
const UNPRICED_MEMBERSHIP_COPY = {
  monthlyBilled: false,
  short: 'monthly membership, no rate set',
  copy: 'MONTHLY MEMBERSHIP BUT UNPRICED — no dues amount is set on this account, so nothing is charged monthly. Never state a monthly amount; give the plan and cadence and let the office confirm their price.',
};

// "Already paid up front for the year" is a claim about COVERAGE, not about
// the lane (codex #3141 r4). A customer keeps billing_mode 'annual_prepay'
// after a term expires naturally — the renewal flow owns collection from
// there — so the unconditional copy told the assistant an expired or
// renewal-pending customer was paid up, contradicting the very invoice facts
// sitting below it in the same block. Coverage is resolved against the same
// authority the billing cron suppresses on, and anything unconfirmed fails
// closed to the no-claim wording.
const ANNUAL_PREPAY_COPY_BY_COVERAGE = {
  covered: BILLING_LANE_COPY.annual_prepay,
  not_covered: {
    monthlyBilled: false,
    short: 'annual prepay, coverage not current',
    copy: 'ANNUAL PREPAY, COVERAGE NOT CURRENT — the prepaid year is not active right now (it ended, or a renewal invoice is still open). Never say they are paid up for the year and never state a monthly amount; give the plan and cadence, use the invoice facts for anything owed, and let the office confirm.',
  },
  unknown: {
    monthlyBilled: false,
    short: 'annual prepay, coverage unconfirmed',
    copy: 'ANNUAL PREPAY, COVERAGE UNCONFIRMED — this account is on the annual plan, but whether the prepaid year is currently active could not be confirmed. Never say they are paid up for the year and never state a monthly amount; let the office confirm.',
  },
};

// The billing lane as a customer-facing FACT (codex #3128 r6, r8).
//
// r6 carried only the EXPLICIT lane and reported an inferred one as "not
// stated". That was too narrow (codex r8): resolveBillingLane's inference is
// the SAME rule the dues cron bills by (MONTHLY_LANE_SQL), so a NULL-mode
// account with a real tier and a positive rate genuinely IS charged monthly —
// refusing to quote it withheld a true price. Provenance still travels with
// the fact, since the two are not equally certain.
//
// Fail-closed: an unresolvable lane reads as "not stated", never as monthly.
function resolveBillingLaneFacts(customer, annualCoverage = 'unknown') {
  try {
    const { resolveBillingLane } = require('./billing-lane');
    const { mode, source } = resolveBillingLane(customer);
    const explicit = source === 'explicit';
    // An unpriced explicit membership is NOT a monthly-billed account — see
    // UNPRICED_MEMBERSHIP_COPY (codex #3141 r1).
    const unpricedMembership = mode === 'monthly_membership'
      && !(Number(customer?.monthly_rate || 0) > 0);
    let laneCopy;
    if (unpricedMembership) laneCopy = UNPRICED_MEMBERSHIP_COPY;
    // Annual prepay's paid-up-for-the-year claim depends on live coverage,
    // which the caller resolves; unsupplied means unconfirmed, never paid up.
    else if (mode === 'annual_prepay') {
      laneCopy = ANNUAL_PREPAY_COPY_BY_COVERAGE[annualCoverage] || ANNUAL_PREPAY_COPY_BY_COVERAGE.unknown;
    } else laneCopy = BILLING_LANE_COPY[mode];
    if (!laneCopy) {
      return {
        resolvedMode: mode || null,
        mode: null,
        explicit,
        monthlyBilled: false,
        monthlyDues: null,
        label: 'not stated on the account — never state a monthly amount; give the plan and cadence and let the office confirm',
      };
    }
    const provenance = explicit
      ? 'owner-set'
      : 'not explicitly set — inferred by the same rule billing itself uses';
    return {
      resolvedMode: mode,
      mode,
      explicit,
      monthlyBilled: laneCopy.monthlyBilled,
      // Customer-safe short form for the managed-agent context snapshot.
      shortLabel: laneCopy.short,
      label: `${laneCopy.copy} (${provenance})`,
      annualCoverage: mode === 'annual_prepay' ? annualCoverage : null,
      // The AMOUNT is never derived here: what a monthly member is actually
      // charged depends on the payment method the charge will run against
      // (credit-card surcharge), which needs a query. getContextForCustomer
      // fills this in; a sync caller fails closed to no amount at all.
      monthlyDues: null,
    };
  } catch {
    return {
      resolvedMode: null,
      mode: null,
      explicit: false,
      monthlyBilled: false,
      monthlyDues: null,
      label: 'unavailable right now — never state a monthly amount',
    };
  }
}

// Is a monthly dues charge actually COLLECTING on this account right now?
//
// Active autopay is not proof that one is (codex #3141 r2). The monthly cron
// suppresses several populations before it ever reaches chargeMonthly, and
// customerOnAutopay sees none of them: service_paused_at is filtered out of
// the cron's own SELECT (billing-cron.js:121-125), a paused autopay is logged
// skipped_paused and passed over, and annual-prepay coverage (GUARD 4) or an
// open annual-prepay commitment (GUARD 5) both suppress the dues too.
//
// Every non-'active' answer is a REASON, not a silence: a paused autopay is
// not the same claim as "the office bills these", and neither is an unknown.
// Fail-closed — anything we cannot confirm resolves to 'unknown'.
// Is the prepaid year actually current? Same authority the billing cron
// suppresses on (codex #3141 r4) — a naturally expired term keeps
// billing_mode 'annual_prepay' while the renewal flow owns collection, so the
// lane alone cannot support "already paid for the year". Fail-closed: any
// error is 'unknown', which does not make the claim either.
async function resolveAnnualCoverageState(customer) {
  try {
    const AnnualPrepayRenewals = require('./annual-prepay-renewals');
    const covered = await AnnualPrepayRenewals.getActivelyCoveredCustomerIds();
    return covered?.has(String(customer.id)) ? 'covered' : 'not_covered';
  } catch {
    return 'unknown';
  }
}

// Could the ENROLLMENT POINTER still collect on its own? customerOnAutopay
// requires a default row, but stripe.charge honors a valid enabled
// autopay_payment_method_id before it ever looks for one (stripe.js:1690-1737)
// — so in the supported legacy state where the pointer is chargeable and no
// default row remains, the cron really does charge an account the predicate
// calls inactive (codex #3141 r5). Unreadable counts as "cannot rule it out".
async function pointerCouldStillCollect(customer) {
  if (!customer?.autopay_payment_method_id) return false;
  try {
    const row = await db('payment_methods')
      .where({
        id: customer.autopay_payment_method_id,
        customer_id: customer.id,
        processor: 'stripe',
        autopay_enabled: true,
      })
      .whereNotNull('stripe_payment_method_id')
      .first('id');
    return !!row;
  } catch {
    return true;
  }
}

async function resolveDuesCollectionState(customer, autopayState, opts = {}) {
  // Eligibility itself was unreadable — never speak to collection at all.
  if (!autopayState) return 'unknown';
  // The cron's SELECT is the first gate, and it filters on more than the
  // pause columns (codex #3141 r3): `active: true` and `deleted_at IS NULL`
  // are part of the same WHERE, and getContextForCustomer can resolve a row
  // that fails either one. None of these customers is ever loaded, so none of
  // them is charged.
  //
  // `active` is NULLABLE and the cron matches `active = true`, so anything
  // that is not literally true is outside the billed population — a legacy
  // import with a NULL there is never charged (codex #3141 r4). Testing for
  // === false let exactly those rows publish a charge.
  if (customer?.active !== true || customer?.deleted_at) return 'account_inactive';
  if (customer?.service_paused_at) return 'service_paused';
  if (autopayState.paused) return 'autopay_paused';
  if (autopayState.on !== true) {
    // "Not auto-collecting" is a claim too, and it is wrong for a legacy
    // pointer-only account the cron still charges (codex #3141 r5). When a
    // pointer could collect on its own, claim NEITHER: no charge total is
    // published, and the copy says the collection state is unconfirmed
    // rather than asserting nothing collects.
    const pointerChargeable = opts.pointerChargeable !== undefined
      ? opts.pointerChargeable
      : await pointerCouldStillCollect(customer);
    return pointerChargeable ? 'unknown' : 'autopay_off';
  }
  try {
    const AnnualPrepayRenewals = require('./annual-prepay-renewals');
    const id = String(customer.id);
    const [covered, pending] = await Promise.all([
      AnnualPrepayRenewals.getActivelyCoveredCustomerIds(),
      AnnualPrepayRenewals.getPaymentPendingCustomerIds(),
    ]);
    if (covered?.has(id)) return 'annual_prepay_covered';
    if (pending?.has(id)) return 'annual_prepay_pending';
  } catch {
    return 'unknown';
  }
  return 'active';
}

// The customer-visible monthly dues FACT, derived through the SAME pricing
// authority the charge itself runs through (codex #3141 r1).
//
// Serializing monthly_rate raw understated every confirmed-credit autopay
// account: chargeMonthly hands that base to stripe.charge, where
// computeChargeAmount adds the credit-card surcharge — so "$98.50 is what
// you're charged" was false against both the PaymentIntent and the payment
// row it writes.
//
// Two amounts, two different claims. `base` is the plan price (the dues
// themselves) and is always true when a positive rate exists. `total` is what
// actually collects, and it is published only when BOTH halves are certain:
// that a charge is collecting at all (see resolveDuesCollectionState), and
// that every method which could collect it prices the same.
//
// That second rule is why `methods` is a LIST and not the one row this used to
// resolve (codex #3141 r2): stripe.charge honors customers.autopay_payment_
// method_id first and only falls back to the default+enabled lookup
// (stripe.js:1690-1737), so pricing the default row could publish one total
// while the pointer method was charged another. Rather than re-deriving that
// selection here — a second copy of a money rule, free to drift — every
// candidate the charge path could pick is priced, and the total is published
// only when they AGREE. Then it is right whichever one collection selects,
// and a genuinely ambiguous account withholds instead of guessing.
//
// Pure (the caller supplies the already-fetched rows) so all of it is
// unit-testable without a database.
function resolveMonthlyDuesFact({ monthlyRate, collection, methods }) {
  const base = Number(monthlyRate || 0);
  if (!(base > 0)) return null;
  const withheld = (basis) => ({ base, surcharge: 0, total: null, surcharged: false, basis });
  // Not collecting (or not confirmably collecting) — the dues are still the
  // plan price and still quotable; what must not be claimed is a charge.
  const state = collection || 'unknown';
  if (state !== 'active') return withheld(state);
  if (!Array.isArray(methods) || methods.length === 0) return withheld('method_unknown');
  try {
    const { computeChargeAmount, isCardMethodType } = require('./stripe-pricing');
    const quotes = methods.map((m) => {
      const funding = m?.card_funding || null;
      // A card whose funding has never been resolved is genuinely uncertain:
      // stripe.charge backfills it from Stripe at charge time and surcharges
      // if it comes back 'credit'.
      if (isCardMethodType(m?.method_type) && !funding) return null;
      return computeChargeAmount(base, m?.method_type, { funding });
    });
    if (quotes.some((q) => !q)) return withheld('unknown_funding');
    if (new Set(quotes.map((q) => q.totalCents)).size > 1) return withheld('method_ambiguous');
    const quote = quotes[0];
    return {
      base: quote.baseCents / 100,
      surcharge: quote.surchargeCents / 100,
      total: quote.totalCents / 100,
      surcharged: quote.surchargeCents > 0,
      basis: quote.surchargeCents > 0 ? 'credit_card_surcharge' : 'no_surcharge',
    };
  } catch {
    // Pricing authority unreadable — never guess a total.
    return withheld('unknown_funding');
  }
}

// The one-phrase form of a dues fact that is NOT publishing a charge total,
// for the managed-agent context snapshot (codex #3141 r3). The snapshot is
// all that agent gets — it never sees the shadow drafter's facts block — so
// serializing "$98.50/mo dues" while dropping the reason no charge is
// collecting let it answer a current-charge question from a rate alone.
const DUES_NO_COLLECTION_SHORT = {
  // The exact surcharge-inclusive total is deliberately NOT in this snapshot
  // (codex #3141 r4). managed-assistant.js sends the snapshot once, at session
  // creation, and the session lives ~30 minutes — long enough for the customer
  // to switch between an ACH/debit and a credit method, at which point a
  // frozen total is simply the wrong number. The dues (the plan price) are far
  // more stable and stay; the exact charge belongs to the shadow drafter's
  // facts block, which is rebuilt for every single message.
  credit_card_surcharge: 'card fee applies at charge — state dues only',
  autopay_paused: 'autopay paused, not collecting',
  autopay_off: 'autopay off, not auto-collecting',
  service_paused: 'billing paused, not collecting',
  account_inactive: 'account not active, not collecting',
  annual_prepay_covered: 'annual prepay active, not collecting',
  annual_prepay_pending: 'annual prepay invoice open, not collecting',
  unknown_funding: 'charge total unconfirmed',
  method_ambiguous: 'charge total unconfirmed',
  method_unknown: 'charge total unconfirmed',
};

// The monthly-dues amounts THIS context actually published, in cents.
//
// One definition, because there are two amount guards and they had already
// drifted (codex #3141 r3): the drafter authorizes figures at draft time, and
// the scheduler re-authorizes them against a freshly built context at fire
// time, so a reviewed dues reply that sat in the queue was retired as a stale
// amount. Both now ask this.
//
// Exactly what the facts state and nothing more: the dues base whenever a
// monthly lane published dues, and the total plus the fee it breaks out only
// when the surcharge was actually resolved and published.
function authorizedDuesCents(context) {
  const lane = context?.customer?.billingLane;
  const dues = lane?.monthlyBilled ? lane.monthlyDues : null;
  if (!dues) return [];
  const cents = (v) => Math.round(Number(v) * 100);
  const out = [cents(dues.base)];
  if (dues.surcharged && dues.total != null) out.push(cents(dues.total), cents(dues.surcharge));
  return out.filter((v) => Number.isFinite(v));
}

// Every saved method the charge path could collect these dues from: the
// enrollment pointer stripe.charge honors first, plus the default+enabled
// rows it falls back to. Deliberately UNFILTERED beyond "could be charged at
// all" — an extra row only ever makes the fact more conservative, while
// re-implementing the charge path's eligibility predicate here could drop the
// very row collection picks and turn a real charge into "nothing collects".
async function fetchDuesChargeCandidates(customer) {
  const rows = await db('payment_methods')
    .where({ customer_id: customer.id, processor: 'stripe', autopay_enabled: true })
    .whereNotNull('stripe_payment_method_id')
    .where(function pointerOrDefault() {
      this.where('is_default', true);
      if (customer.autopay_payment_method_id) this.orWhere('id', customer.autopay_payment_method_id);
    })
    .select('id', 'method_type', 'card_funding', 'is_default');
  return rows;
}

// The destination a live-ETA lookup resolves to for one scheduled_services
// row: the visit's own stamped pin, else the customer's primary coords
// unless the stamped address diverges from it ("no pin beats a wrong pin",
// same rule track-transitions.js applies). Factored out of resolveLiveEtaFact
// so getContextForCustomer can also use it to DEDUPE grouped-stop siblings
// (see the LIVE ETA block there) without duplicating the divergence logic.
function liveEtaDestination(row, customer) {
  // Resolution lives in live-eta-destination.js so the send-time freshness check
  // re-derives the SAME destination (round-21 P2). No complete pair → null.
  const { lat, lng, source } = resolveLiveEtaDestination(row, customer);
  return source ? { lat, lng } : null;
}

// calendarDay (Postgres DATE -> 'YYYY-MM-DD') lives in live-eta-destination.js so
// liveEtaEligible below and the send-time recheck share ONE day rule.

// LIVE ETA eligibility (Codex round-1 finding, PR #5334): a visit is worth
// a GPS lookup only when it's TODAY, en_route, AND its customer-facing
// tracker state agrees — never raw status alone. See the track_state select
// comment in getContextForCustomer for why status and track_state can
// disagree. Exported as a plain function (not folded into the class) so it
// is directly testable without a DB-backed context build.
function liveEtaEligible(row, todayStr = etDateString()) {
  const { customerTrackState } = require('./track-transitions');
  // The customer-facing tracker state alone decides (Codex r3): markEnRoute
  // writes track_state first and syncs the operational status best-effort,
  // so status can lag at pending/confirmed while the tracking page already
  // shows the live vehicle. customerTrackState still rejects terminal
  // statuses.
  return Boolean(row)
    && calendarDay(row.scheduled_date) === todayStr
    && customerTrackState(row) === 'en_route';
}

// The customer-facing tracker state for one upcomingServices row, normalized
// to buildFactsBlock's operational-style labels (Codex round-4 P2, PR
// #5334): sms-shadow-drafter's LIVE STATUS/LIVE ETA rendering must read the
// SAME source liveEtaEligible above already uses, never raw `status` alone
// (see the track_state select comment above and customerTrackState's own
// comment in track-transitions.js for why the two can disagree).
function customerFacingTrackState(row) {
  const { customerTrackState, operationalStatusForTrackState } = require('./track-transitions');
  return operationalStatusForTrackState(customerTrackState(row));
}

// The (technician, destination) key grouped-stop siblings dedupe on: a
// fan-out (visit-groups.js) advances every scheduled_services row at one
// physical stop to en_route together, each with its OWN track_view_token —
// naive per-row resolution would call the GPS + Distance Matrix lookup once
// per sibling and could hand back two different minute counts for the same
// stop (a fresh Google figure on one row, the haversine timeout fallback on
// another). null means "resolve (or fail) this row on its own" — a sibling
// missing a technician or a destination never merges with one that has both.
function liveEtaDedupeKey(row, customer) {
  if (!row?.technician_id) return null;
  const dest = liveEtaDestination(row, customer);
  return dest ? liveEtaIdentityKey(row, dest) : null;
}
// The ONE identity tuple an ETA is about: technician + tracker device
// (fingerprint) + resolved destination (Codex round-23 P2). It keys grouped-stop
// dedupe AND the cross-request memo, and mirrors what the send-time snapshot
// records (technicianId / deviceImei / mappingChangedAt / destinations), so a device
// repointed inside the memo window — even A->B->A, which only the mapping GENERATION
// (bouncie_imei_changed_at) tells apart — can never reuse the old vehicle's minutes.
function liveEtaIdentityKey(row, dest) {
  return `${row.technician_id}:${dest.lat}:${dest.lng}:${deviceFingerprint(row.tech_bouncie_imei) || ''}:${mappingGeneration(row.tech_mapping_changed_at) || ''}`;
}

// LIVE ETA (GATE_SMS_REAL_ANSWERS, owner ruling 2026-09-29): a TODAY
// en-route visit gets a live GPS ETA + tracking link in the SMS facts block,
// so the texting AI can answer "where's the tech" instead of always handing
// off. Reuses the exact public-tracking-page path (resolveFreshTechPosition
// + calculateBoundedTrackingEta — same staleness window and provider
// timeout the customer's own tracking link uses) rather than
// track-transitions.js's separate resolveEnRouteEtaMinutes (that one only
// fires once, at the moment a visit flips to en_route, for the initial
// notification text — this runs on every drafted reply while the visit
// stays en_route, so it needs the SAME staleness re-check the tracking page
// makes on every poll, not a one-shot lookup).
// FAILS CLOSED on every edge: no technician, no destination coordinates
// (stamped-address divergence with no visit-level pin — "no pin beats a
// wrong pin", same rule track-transitions.js applies), no track token, a
// stale/missing GPS position, a provider timeout/error, or a resolved ETA
// that isn't a real route-provider result (calculateBoundedTrackingEta's own
// haversine straight-line fallback, source: 'haversine' — see the check
// below) all resolve to null — the caller then falls back to today's LIVE
// STATUS-only line with no invented ETA. Errors are logged with the
// scheduled_service id only, never customer PII. Called at most once per
// unique (technician, destination) by getContextForCustomer — see the LIVE
// ETA block there.
//
// Cross-request memo (Codex round-4 P2, PR #5334): twilio-webhook.js fires
// estimate-conversion-agent.processInboundSms and
// sms-shadow-drafter.draftShadowReply for the SAME inbound message, and each
// builds its OWN context (includeLiveEta: true) independently — without
// this, that's two separate GPS + Distance Matrix lookups for what is
// really one stop, which can (rarely) hand the two concurrent drafts two
// different minute counts for the same tech. Keyed exactly like
// liveEtaDedupeKey (technician + destination), with the in-flight PROMISE
// stored (not just the resolved value) so a second caller arriving before
// the first lookup finishes awaits that same request instead of starting
// its own. A resolved null is cached too — a lookup that just failed/timed
// out is unlikely to succeed a second time inside the same short window, and
// repeating it would only cost another provider round-trip. 60s TTL: about
// the cadence a technician's GPS position actually refreshes at, so a later
// poll still gets a fresh number. Bounded (LIVE_ETA_MEMO_MAX_ENTRIES) so many
// concurrent customers/technicians can never grow this without limit; the
// oldest entries are evicted first.
//
// Codex round-5 P1, PR #5334 — memoize ONLY the tech-position/route-minutes
// lookup, never the per-visit result: the key is technician+destination
// ONLY, with no customer or visit in it, so TWO DIFFERENT customers at the
// same coordinates (e.g. two units of one property) with the same tech
// inside the 60s TTL must never be handed the same cached trackUrl — that
// would leak one customer's /track/:token link (and thus their live map) to
// the other. resolveLiveEtaMinutesUncached below returns ONLY
// { minutes, asOf } and is what the memo stores/shares; resolveLiveEtaFact
// always builds the { minutes, asOf, trackUrl } result the caller sees from
// THAT caller's own row, after awaiting the (possibly shared) minutes
// lookup — so the expensive GPS + Distance Matrix call is still shared
// across concurrent callers for the same stop, but no customer- or
// visit-specific data (the tracking token) ever lives in the shared cache.
const LIVE_ETA_MEMO_TTL_MS = 60 * 1000;
// A failed / no-fix (null) lookup is cached only briefly (Codex round-16 P1):
// one GPS or Distance Matrix hiccup must not blank the fact for a whole minute.
const LIVE_ETA_NULL_MEMO_TTL_MS = 10 * 1000;
const LIVE_ETA_MEMO_MAX_ENTRIES = 200;
const liveEtaMemo = new Map(); // key -> { expiresAt, promise }

function pruneLiveEtaMemo(now) {
  for (const [key, entry] of liveEtaMemo) {
    if (entry.expiresAt <= now) liveEtaMemo.delete(key);
  }
  while (liveEtaMemo.size > LIVE_ETA_MEMO_MAX_ENTRIES) {
    const oldestKey = liveEtaMemo.keys().next().value;
    liveEtaMemo.delete(oldestKey);
  }
}

// `dbh` + `cacheOnly` (Codex #5334 P1/P2): a caller that is INSIDE a provider handoff transaction passes its connection and asks
// for a READ-ONLY lookup — no Bouncie fallback, so nothing is written to tech_status and nothing is broadcast from within a
// transaction that may still roll back. A stale/absent cache then reads as "no position" (retryable at the caller).
async function resolveLiveEtaMinutesUncached(row, dest, { dbh, cacheOnly = false } = {}) {
  try {
    const { lat: destLat, lng: destLng } = dest;

    const position = await resolveFreshTechPosition({
      techId: row.technician_id,
      // Round-24/35 P2: tech_status carries no device identity, so a cached fix
      // reported before the technician's tracker mapping last CHANGED
      // (technicians.bouncie_imei_changed_at, set only when bouncie_imei changes;
      // NULL = no known remap = no cutoff) may be the OLD vehicle's and is bypassed
      // for the configured device's own position. Shared with the public tracker.
      cachedNotBefore: techMappingCutoff(row.tech_mapping_changed_at),
      logPrefix: 'sms-shadow-live-eta',
      // Send-time recompute inside a provider handoff: stay on the handoff's connection, read-only (Codex #5334 P1/P2).
      ...(dbh ? { dbh } : {}),
      ...(cacheOnly ? { allowBouncieFallback: false } : {}),
    });
    if (!position) return null;

    const eta = await calculateBoundedTrackingEta({
      techLat: position.lat,
      techLng: position.lng,
      customerLat: destLat,
      customerLng: destLng,
      techUpdatedAt: position.lastReportedAt,
      logPrefix: 'sms-shadow-live-eta',
    });
    if (!eta || !Number.isFinite(eta.minutes)) return null;
    // Real route-provider result ONLY (Codex round-2 P2): calculateBoundedTrackingEta
    // (customer-tracking-eta.js) falls back to a straight-line haversine
    // estimate — a 30mph-average, 1.4x-road-factor guess, source: 'haversine'
    // — whenever Google Distance Matrix times out, fails, or is unconfigured
    // (mirrors bouncie.js#calculateETAFromCoords, whose OWN haversine
    // fallback is also 'haversine'; only a genuine provider hit is
    // source: 'google'). That guess is fine as a floor for the live map
    // (never showing "—"), but a customer text stating an exact minutes
    // figure must never publish it — "never compute, round, or invent one"
    // applies to a distance-formula guess exactly like it applies to the
    // model doing its own math. Fails closed to null, same as every other
    // edge above, and the caller falls back to the LIVE STATUS-only line.
    if (eta.source !== 'google') return null;

    return {
      minutes: eta.minutes,
      asOf: `${formatETTime(new Date(position.lastReportedAt))} ET`,
      // The GPS fix's own timestamp (ms), carried ONLY so the memo can cap
      // its expiry at the fix's freshness deadline (Codex round-9 P2, PR
      // #5334) — never rendered into any prompt.
      fixAtMs: new Date(position.lastReportedAt).getTime(),
    };
  } catch (err) {
    logger.warn(`[context] live ETA lookup failed for scheduled_service ${row?.id}: ${err.message}`);
    return null;
  }
}

async function resolveLiveEtaFact(row, customer) {
  if (!gateEnvValue('GATE_SMS_REAL_ANSWERS')) return null;
  if (!row?.technician_id || !liveEtaLiveToken(row)) return null;
  const dest = liveEtaDestination(row, customer);
  if (!dest) return null;

  const memoKey = liveEtaIdentityKey(row, dest);
  const now = Date.now();
  const cached = liveEtaMemo.get(memoKey);
  let minutesPromise;
  if (cached && cached.expiresAt > now) {
    minutesPromise = cached.promise;
  } else {
    const entry = { expiresAt: now + LIVE_ETA_MEMO_TTL_MS, promise: null };
    // Codex round-9 P2 (PR #5334): the 60 s TTL above counts from INSERTION,
    // but resolveFreshTechPosition already accepted a fix up to
    // STALE_TECH_STATUS_MS old (the SAME constant the public tracking page's
    // freshness check uses) — a fix 4 min 50 s old at lookup time would
    // otherwise be reused for 60 s more, well past the moment the tracker
    // itself rejects it as stale. Cap expiry at min(insert + TTL, fix time +
    // STALE_TECH_STATUS_MS) once the lookup resolves (a null result keeps
    // the plain insert-time TTL). Tightened BEFORE the promise resolves to
    // any caller, so a follow-up caller can never observe the looser expiry.
    minutesPromise = resolveLiveEtaMinutesUncached(row, dest).then((fact) => {
      if (!fact) entry.expiresAt = Math.min(entry.expiresAt, now + LIVE_ETA_NULL_MEMO_TTL_MS);
      if (fact && Number.isFinite(fact.fixAtMs)) {
        entry.expiresAt = Math.min(entry.expiresAt, fact.fixAtMs + STALE_TECH_STATUS_MS);
      }
      return fact;
    });
    entry.promise = minutesPromise;
    liveEtaMemo.set(memoKey, entry);
    // Pruned AFTER inserting (never before): an eviction pass that ran first
    // would trim to the cap and then this insert would push it one back
    // over — pruning last is what actually keeps the map at or under the
    // cap.
    pruneLiveEtaMemo(now);
  }

  const minutesFact = await minutesPromise;
  if (!minutesFact) return null;
  // Built OUTSIDE the shared memo, from THIS caller's own row — never the
  // representative/first row that happened to populate the memo entry — so
  // each visit/customer always gets its own tracking link (Codex round-5 P1).
  return {
    minutes: minutesFact.minutes,
    asOf: minutesFact.asOf,
    trackUrl: liveEtaTrackUrl(row),
    // When the GPS fix behind this figure goes stale to the public tracker
    // (fix time + STALE_TECH_STATUS_MS) — Codex round-11 P2, PR #5334. Carried
    // into the persisted snapshot entry so send-time revalidation
    // (sms-eta-freshness.js) rejects a minutes claim once min(15-minute
    // draft window, this instant) passes, never only the draft window.
    fixExpiresAtMs: minutesFact.fixAtMs + STALE_TECH_STATUS_MS,
    // The fix's own timestamp, persisted so send time can refuse a draft a newer
    // GPS ping has superseded (round-24 P2).
    fixAtMs: minutesFact.fixAtMs,
  };
}

// The visit's tracking token, but only while it is still live by the SAME
// fail-closed rule the send-time check applies (Codex round-22 P2): an expired
// (or expiry-less) token is never exposed to the drafter, so it cannot be copied
// into a suggestion that the send-time guard would then have to reject. The
// send-time recheck stays for races.
function liveEtaLiveToken(row) {
  return row?.track_view_token && sendTimeTrackTokenLive(row.track_token_expires_at) ? row.track_view_token : null;
}
// One visit's own customer tracking link — null when that row has no
// track_view_token (never falls back to another visit's token).
function liveEtaTrackUrl(row) {
  const token = liveEtaLiveToken(row);
  return token ? `${publicPortalUrl()}/track/${token}` : null;
}

// Per-visit LIVE ETA facts for a customer's upcoming services (Codex round-9
// P2, PR #5334): the resolved minutes + timestamp are shared across a grouped
// stop's siblings (one physical stop, one figure), but each sibling's
// trackUrl is built from ITS OWN track_view_token — never copied from the
// representative row whose lookup produced the shared result. A sibling with
// no token gets trackUrl null (buildFactsBlock then renders no LIVE ETA /
// TRACKING LINK line for it).
function perVisitLiveEtas(upcomingServices, liveEtaKeys, liveEtaResultByKey) {
  return liveEtaKeys.map((key, i) => {
    const shared = key != null ? liveEtaResultByKey.get(key) || null : null;
    if (!shared) return null;
    return { minutes: shared.minutes, asOf: shared.asOf, trackUrl: liveEtaTrackUrl(upcomingServices[i]) };
  });
}

// The upcoming-services row set: the same query getContextForCustomer always
// ran (next three by date), plus — when the caller resolves LIVE ETA — any
// currently-live visit (customer-facing track_state en_route/on_property) the
// limit would have dropped (Codex round-13 P2, PR #5334): a 4-service day
// (pest + lawn + mosquito + tree stop) could push the en-route row past
// limit(3), so "where's the tech" reported no live location while the public
// tracker was active. A customer with no live row, or whose live row is
// already in the first three, gets EXACTLY the old rows in the old order.
// LIVE_TRACK_STATES lives in visit-context/statuses.js with isUpcomingListedRow,
// the row form of these two queries' status rule.
function upcomingServicesBase(customer) {
  return db('scheduled_services as ss').leftJoin('technicians as tech', 'ss.technician_id', 'tech.id').where('ss.customer_id', customer.id).where('ss.scheduled_date', '>=', etDateString()).whereIn('ss.status', UPCOMING_SERVICE_STATUSES);
}
const UPCOMING_SERVICE_COLUMNS = [
  // series link for the texting AI's next-of-series identity (withSeriesKey)
  'ss.recurring_parent_id', 'ss.is_recurring',
  'ss.service_type', 'ss.scheduled_date', 'ss.window_display', 'ss.window_start', 'ss.window_end', 'ss.time_window', 'ss.status', 'tech.name as technician_name',
  // LIVE ETA inputs (GATE_SMS_REAL_ANSWERS) — technician_id + the
  // tech's Bouncie IMEI to resolve a fresh GPS position, the visit's
  // own track_view_token for the SAME "Track live" link the en-route
  // SMS sends, and the stamped-vs-primary destination coords
  // track-transitions.js's resolveEnRouteEtaMinutes already reads the
  // same way for the initial en-route text.
  // track_state (Codex round-1 finding, PR #5334): the admin-side
  // status flip and the customer-facing tracker flip are two separate
  // writes (server/routes/tech-track.js commits status='en_route'
  // BEFORE calling track-transitions.markEnRoute, and does not roll
  // the status back if that second write fails) — a LIVE ETA fact
  // must require the SAME customer-facing tracker state the public
  // tracking page requires for a live vehicle, never raw status alone,
  // or it can advertise "Track live" for a stop the tracking page
  // itself still renders as scheduled. See customerTrackState below.
  'ss.id', 'ss.technician_id', 'ss.property_id', 'ss.track_view_token', 'ss.track_token_expires_at', 'ss.track_state', 'tech.bouncie_imei as tech_bouncie_imei', 'tech.bouncie_imei_changed_at as tech_mapping_changed_at',
  'ss.lat as service_lat', 'ss.lng as service_lng',
  'ss.service_address_line1', 'ss.service_address_zip', 'ss.service_address_city',
];
// The live-row query selects by customer + customer-facing track_state +
// TODAY, independent of the operational status list (Codex round-14 P2, PR
// #5334): markEnRoute writes track_state first and syncs `status` best-effort,
// so a row can read `rescheduled` (or any other non-UPCOMING status) while the
// tracking page already shows the live vehicle — UPCOMING_SERVICE_STATUSES
// would have excluded it. Terminal rows (completed / cancelled / skipped /
// no_show) stay excluded: customerTrackState treats those as not live.
function liveServicesQuery(customer) {
  return db('scheduled_services as ss').leftJoin('technicians as tech', 'ss.technician_id', 'tech.id')
    .where('ss.customer_id', customer.id)
    .where('ss.scheduled_date', etDateString())
    .whereIn('ss.track_state', LIVE_TRACK_STATES)
    .whereNotIn('ss.status', TERMINAL_ROW_STATUSES);
}
const dateOrderKey = (row) => (row.scheduled_date instanceof Date ? row.scheduled_date.getTime() : Date.parse(row.scheduled_date) || 0);
// Live rows the limited list is missing go IN; non-live rows come off the end
// to stay at `cap`; the original date order is restored (stable).
function mergeLiveUpcoming(limited, liveRows, cap = 3) {
  const have = new Set(limited.map((r) => r.id));
  const missing = liveRows.filter((r) => !have.has(r.id));
  if (!missing.length) return limited;
  const liveIds = new Set(liveRows.map((r) => r.id));
  const merged = [...missing, ...limited];
  while (merged.length > cap) {
    const drop = merged.map((r) => liveIds.has(r.id)).lastIndexOf(false);
    if (drop === -1) break;
    merged.splice(drop, 1);
  }
  return merged.sort((a, b) => dateOrderKey(a) - dateOrderKey(b));
}
// The recurring series a visit row belongs to, by the schedule's own link (the
// same rule admin-schedule uses: a series job has a parent id or is the
// recurring parent itself; its key is the parent row's id). null = a one-time job.
function seriesKeyOfRow(row) {
  return row && (row.recurring_parent_id || row.is_recurring) ? String(row.recurring_parent_id || row.id) : null;
}
// The listed rows are capped at three, so "they are all one series" proves
// nothing about a fourth visit. When the listed rows share ONE series, ask the
// schedule itself (same base query, uncapped) whether any OTHER upcoming work
// exists, and stamp the answer on the rows: series_exclusive true only when
// that series is ALL of the customer's upcoming work. A failed read is false.
async function stampSeriesExclusive(customer, rows, baseQuery = upcomingServicesBase) {
  const key = rows.length > 1 ? seriesKeyOfRow(rows[0]) : null;
  if (!key || rows.some((r) => seriesKeyOfRow(r) !== key)) return rows;
  let exclusive = false;
  try {
    const other = await baseQuery(customer)
      .whereNot('ss.id', key)
      .where((q) => q.whereNull('ss.recurring_parent_id').orWhereNot('ss.recurring_parent_id', key))
      .first('ss.id');
    exclusive = !other;
  } catch (err) {
    logger.warn(`[context-aggregator] series-exclusive read failed: ${err.message}`);
  }
  for (const r of rows) r.series_exclusive = exclusive;
  return rows;
}
async function loadUpcomingServices(customer, includeLiveEta) {
  const limited = await upcomingServicesBase(customer).orderBy('ss.scheduled_date').limit(3).select(...UPCOMING_SERVICE_COLUMNS);
  if (!includeLiveEta) return stampSeriesExclusive(customer, limited);
  const liveRows = await liveServicesQuery(customer).orderBy('ss.scheduled_date').limit(10).select(...UPCOMING_SERVICE_COLUMNS);
  return stampSeriesExclusive(customer, mergeLiveUpcoming(limited, liveRows));
}

// The send-time snapshot input: one group per distinct live STOP (Codex
// round-16 P2, PR #5334). A stop whose LIVE ETA resolved carries its minutes;
// a live (en-route, today) stop whose GPS / Distance Matrix lookup failed — or
// that has no technician/destination to resolve at all — still gets a group
// with `minutes: null`, so status-only copy ("the tech is on the way") is
// rechecked against the visit's current tracker state at send time. Grouped
// siblings sharing one physical stop share one group; each keeps its own
// /track/ token (round-4) and the GPS-fix expiry rides along (round-11).
// Destination identity of one visit row (round-20 P2): the property it is
// stamped to plus the stamped coordinates and street/ZIP. Numbers are compared
// numerically and strings case/space-folded by sms-eta-freshness, so pg's
// numeric-as-string and trimming differences never read as a move.
function liveEtaDestinationIdentity(row, customer = null) {
  // Round-21 P2: also the RESOLVED destination and its source. A visit with no
  // pin resolves to the customer's coordinates; a re-geocoded customer address
  // must then invalidate the figure, so the customer id + resolved pair ride
  // along and send time re-derives the same resolution from current rows.
  const resolved = resolveLiveEtaDestination(row, customer);
  return {
    id: row.id,
    propertyId: row.property_id ?? null,
    lat: finiteNumber(row.service_lat),
    lng: finiteNumber(row.service_lng),
    line1: row.service_address_line1 ?? null,
    zip: row.service_address_zip ?? null,
    city: row.service_address_city ?? null,
    resolved: { source: resolved.source, lat: resolved.lat, lng: resolved.lng },
    ...(usesCustomerCoordinates(resolved.source) && customer?.id != null ? { customerId: customer.id } : {}),
  };
}
function liveEtaGroupFor(members, result, state = 'en_route', customer = null) {
  const technicianId = members.find((s) => s.technician_id != null)?.technician_id;
  const deviceImei = deviceFingerprint(members.find((s) => s.tech_bouncie_imei)?.tech_bouncie_imei);
  // Technician first name(s) as shown in UPCOMING SERVICES (tech.name) — names only.
  // The tracker-mapping generation, when the technician row carried it (round-41 P2).
  const mappingMember = members.find((s) => s && 'tech_mapping_changed_at' in s);
  const technicianNames = [...new Set(members.map((s) => String(s.technician_name || '').trim().split(/\s+/)[0]).filter(Boolean))];
  return {
    minutes: result ? result.minutes : null,
    scheduledServiceIds: members.map((s) => s.id),
    trackTokens: members.map(liveEtaLiveToken).filter(Boolean),
    // The tracker state this group was drafted under (Codex round-18 P2): an
    // on-site group lets a completed-arrival claim ("has arrived") be
    // rechecked at send time too.
    state,
    // Which technician the ETA/status was about (round-18 P2): send time
    // refuses when a reassignment changed the row's technician_id.
    ...(technicianId != null ? { technicianId } : {}),
    // Round-22 P2: the tracker device (Bouncie IMEI) the ETA was read from.
    // Send time refuses when an admin re-pointed the technician at another vehicle.
    ...(deviceImei ? { deviceImei } : {}),
    // Codex #5334 P2: no technician on the row = no mapping to re-check; carrying a (null) generation would make send time query
    // technicians with an undefined id and refuse a plain "your technician is on the way" status.
    ...(mappingMember && technicianId != null ? { mappingChangedAt: mappingGeneration(mappingMember.tech_mapping_changed_at) } : {}),
    ...(technicianNames.length ? { technicianNames } : {}),
    // Round-20 P2: WHERE the ETA/status was about — each member's property id +
    // the coordinates/address stamp the destination came from. Send time
    // refuses when staff moved the appointment to another property.
    destinations: members.map((m) => liveEtaDestinationIdentity(m, customer)),
    ...(result && result.fixExpiresAtMs != null ? { fixExpiresAtMs: result.fixExpiresAtMs } : {}),
    ...(result && Number.isFinite(result.fixAtMs) ? { fixAtMs: result.fixAtMs } : {}),
  };
}
// TODAY ROUTE STATUS (texting AI gap 4, owner 2026-11-26; sms-route-status.js): before the tech is en route, the
// tracker's stops-before-you count as one finished sentence for each of TODAY's visits that is still scheduled
// and has a technician. One read per physical stop (technician + arrival slot); grouped siblings share it. A
// failed read is no sentence. Returns per-row sentences (null = none), the send-time snapshot groups, and the
// keys getContextForCustomer spreads in (none when the caller did not opt in: no read, no key).
async function routeStatusContextKeys(upcomingServices, enabled, customerId) {
  if (!enabled) return { context: {}, rows: [] };
  const { perRow, groups } = await loadRouteStatusFacts(upcomingServices, customerId);
  return { context: { routeStatusGroups: groups }, rows: perRow.map((sentence) => (sentence ? { routeStatus: sentence } : {})) };
}
// The route read's stop identity must be the visit row the prompt shows (technician, customer, day, slot): a
// dispatch change between the visit list read and the route read would otherwise hand the old line the new
// stop's sentence. Any difference = no sentence.
function routeFactMatchesRow(fact, row, customerId) {
  const stop = fact?.stop;
  return Boolean(stop)
    && String(stop.technicianId ?? '') === String(row.technician_id ?? '')
    && String(stop.customerId ?? '') === String(customerId ?? '')
    && String(stop.date ?? '') === String(calendarDay(row.scheduled_date) ?? '')
    && String(stop.windowStart ?? '') === String(row.window_start ?? '');
}
async function loadRouteStatusFacts(upcomingServices, customerId, todayStr = etDateString()) {
  const { customerTrackState } = require('./track-transitions');
  const { routeStatusFactFor } = require('./sms-route-status');
  const keyOf = (s) => (s && s.technician_id && calendarDay(s.scheduled_date) === todayStr && (customerTrackState(s) || 'scheduled') === 'scheduled'
    ? `${s.technician_id}:${s.window_start ?? ''}` : null);
  const keys = upcomingServices.map(keyOf);
  const groups = [];
  const sentenceByKey = new Map();
  for (const key of [...new Set(keys.filter(Boolean))]) {
    const members = upcomingServices.filter((s, i) => keys[i] === key);
    // One read: the sentence, the stop identity it is about, and the single-open-stop-today rule (no sentence
    // when the customer has two physical stops today, or the read fails).
    const read = await routeStatusFactFor(db, members[0].id);
    const fact = read && routeFactMatchesRow(read, members[0], customerId) ? read : null;
    sentenceByKey.set(key, fact ? fact.sentence : null);
    if (fact) groups.push({ scheduledServiceId: members[0].id, scheduledServiceIds: members.map((m) => m.id), sentence: fact.sentence, stop: fact.stop });
  }
  return { perRow: keys.map((k) => (k ? sentenceByKey.get(k) || null : null)), groups };
}
function liveEtaOnSite(row, todayStr = etDateString()) {
  const { customerTrackState } = require('./track-transitions');
  return Boolean(row) && calendarDay(row.scheduled_date) === todayStr && customerTrackState(row) === 'on_property';
}
function buildLiveEtaGroups({ upcomingServices, liveEtaKeys, uniqueLiveEtaKeys, liveEtaResultByKey, includeLiveEta, customer = null }) {
  if (!includeLiveEta) return [];
  const keyed = uniqueLiveEtaKeys.map((key) => liveEtaGroupFor(upcomingServices.filter((s, i) => liveEtaKeys[i] === key), liveEtaResultByKey.get(key), 'en_route', customer));
  // Live rows with no dedupe key (no technician / destination): singleton groups.
  const keyless = upcomingServices.filter((s, i) => liveEtaKeys[i] == null && liveEtaEligible(s)).map((s) => liveEtaGroupFor([s], null, 'en_route', customer));
  // On-site (on_property) visits today: status-only groups, so a completed
  // arrival claim is rechecked against the visit's state at send time.
  // Round-19 P2: on-site grouped siblings sharing one physical stop (same
  // technician + destination key) form ONE group, so "The technician has
  // arrived" isn't ambiguous across the siblings; keyless rows stay singletons.
  const onSiteRows = upcomingServices.filter((s) => liveEtaOnSite(s));
  const onSiteByKey = new Map();
  const onSite = [];
  for (const row of onSiteRows) {
    const key = customer ? liveEtaDedupeKey(row, customer) : null;
    if (key == null) { onSite.push(liveEtaGroupFor([row], null, 'on_property', customer)); continue; }
    if (!onSiteByKey.has(key)) onSiteByKey.set(key, []);
    onSiteByKey.get(key).push(row);
  }
  for (const members of onSiteByKey.values()) onSite.push(liveEtaGroupFor(members, null, 'on_property', customer));
  return [...keyed, ...keyless, ...onSite];
}

// Test-only: clears the cross-request memo so unrelated test cases sharing a
// (technician, destination) key never see a previous test's cached lookup.
// Never called from production code.
function _resetLiveEtaMemoForTests() {
  liveEtaMemo.clear();
}

// Test-only: the memo's current entry count, so a test can assert the bound
// actually holds under many distinct keys. Never called from production code.
function _liveEtaMemoSizeForTests() {
  return liveEtaMemo.size;
}

// ---- Billing helpers for getContextForCustomer (PR #5331) ------------------------------------------------------------------
// Pure moves out of getContextForCustomer to keep its cyclomatic complexity down: same queries, same fail-closed semantics.

// One page of the Recent payments read (offset = rows already read). Codex round-50 P2: payer-linked rows are dropped in JS AFTER the
// read, so a page can come back full of AP rows - the read continues page by page (loadOwnPaymentsWindow) until the homeowner window is filled.
// 'upcoming' filtered IN SQL (Codex r8) — post-limit JS filtering let five future autopay rows empty the history. Only an EXPLICIT
// 'upcoming' is excluded: a NULL-status row is found-but-unknown evidence (Codex round-15 P1). DETERMINISTIC order (Codex round-27 P1):
// payment_date is date-only, so same-day attempts tie — created_at then id break the tie, so the same rows are shown (and hidden) on
// every read, draft and send. A never-attempted dispute-hold deferral is not a payment the customer made: out of the recent-payments
// sample (SQL, so it cannot use up one of the 5 rows), consistent with the failed-payment ledger.
function paymentsPage(customer, payerLinkage, offset) {
  return excludeNeverAttemptedDeferrals(excludeLiveOwnedPayerPayments(db('payments').where({ 'payments.customer_id': customer.id }).whereNull('payments.payer_id').where(function keepNullStatus() { this.whereNull('payments.status').orWhereNot('payments.status', 'upcoming'); }), payerLinkage), 'payments').orderBy('payments.payment_date', 'desc').orderBy('payments.created_at', 'desc').orderBy('payments.id', 'desc').modify((qb) => { if (offset) qb.offset(offset); }).limit(PAYMENT_OVERFETCH);
}

// The invoice id a payment row's metadata names (null when absent / unparseable).
function paymentInvoiceId(p) {
  try {
    const m = typeof p.metadata === 'string' ? JSON.parse(p.metadata) : p.metadata;
    return m && m.invoice_id != null ? String(m.invoice_id) : null;
  } catch { return null; }
}

// A packet invoice WITHDRAWN to a third-party payer keeps payer_id NULL and a collectible status — only its stamp says it is the
// payer's debt, never the homeowner's (Codex round-23 P1).
const isFaceOwnInvoice = (inv) => !inv.payer_id && !inv.payer_statement_id && !invoiceWithdrawnFromCustomer(inv);

// Codex round-39/40 P1 — ONE live ownership verdict for EVERY invoice-derived fact (services/invoice-payer-ownership, the pay
// page's own verdict). A payer assigned through the scheduled service / customer default AFTER the invoice was minted leaves
// payer_id NULL, yet the invoice is the payer's debt: the owed balance, open invoice, Zelle-target list, uncounted-partial flag,
// payer-billed flag, payment linkage and the invoice-status list all read THIS set, so no path can still call an AP-owned
// invoice the homeowner's. Codex round-49 P2: the set IS the payer linkage's (loadLivePayerLinkage) - it already judged
// every unstamped invoice that can resolve to a payer, memoized per candidate payer. UNVERIFIABLE ownership (payerLinkage.failed)
// already made billing unavailable. Codex round-46 P1: unknown ownership exposes NO invoice-derived money - the same empty picture
// main gives when the invoice read fails - rather than counting a payer's invoice as the homeowner's.
function resolveInvoiceOwnership(allInvoices, payerLinkage, billingUnavailable) {
  const invoiceRows = billingUnavailable ? [] : allInvoices;
  const liveOwnedIds = billingUnavailable ? new Set() : (payerLinkage.liveOwnedIds || new Set());
  const liveOwned = (inv) => liveOwnedIds.has(String(inv.id));
  const payerInvoiceIds = new Set(invoiceRows.filter((r) => r.payer_id || liveOwned(r)).map((r) => String(r.id)));
  return { invoiceRows, liveOwned, payerInvoiceIds };
}

// The over-fetched Recent payments window. The payments read over-fetches (payer-linked rows are dropped in JS through EVERY linkage
// billing-v2 knows: metadata invoice_id + aliases, PaymentIntent, charge, the "Invoice <n> —" description and the payer_billed:
// withdrawal stamp — Codex round-28 P1); the FIRST 5 own rows are the display read, exactly as before. Continues page by page until
// the homeowner window is filled (or PAYMENT_MAX_PAGES).
async function loadOwnPaymentsWindow({ customer, payerLinkage, firstPage, payerInvoiceIds }) {
  const isOwnPayment = (p) => !(payerLinkage.isPayerLinked(p) || (paymentInvoiceId(p) && payerInvoiceIds.has(paymentInvoiceId(p))));
  let payments = firstPage;
  let paymentsReadCut = payments.length >= PAYMENT_OVERFETCH; // the last page came back full: older rows may exist
  for (let page = 1; paymentsReadCut && payments.filter(isOwnPayment).length < 5 && page < PAYMENT_MAX_PAGES; page += 1) {
    const more = await paymentsPage(customer, payerLinkage, page * PAYMENT_OVERFETCH);
    payments = payments.concat(more);
    paymentsReadCut = more.length >= PAYMENT_OVERFETCH;
  }
  return { ownPaymentsAll: payments.filter(isOwnPayment), paymentsReadCut };
}

// Codex round-48 P1: own rows PAST the 3-row window that share a visible day (a same-amount twin can only sit there - rows are
// newest first), so the payment-status renderer judges ambiguity over them too; complete unless the over-fetch was cut before that
// day ended. recentPayments is a 3-row DISPLAY window ('upcoming' autopay rows are FUTURE charges, not payments the customer made,
// Codex r5). recentPaymentsTruncated = the window may hide more history (the 5-row read was full, or own rows exceed 3): the
// payment-status contract then renders no "no payments" sentence.
function deriveRecentPayments(ownPaymentsAll, paymentsReadCut) {
  const { paymentDayKey } = require('./payment-status-contract');
  const ownPayments = ownPaymentsAll.slice(0, 5);
  const isHistoryRow = (p) => String(p.status || '').toLowerCase() !== 'upcoming';
  const recentWindow = ownPayments.filter(isHistoryRow).slice(0, 3);
  const visibleDays = new Set(recentWindow.map(paymentDayKey).filter((k) => k != null));
  const past = ownPaymentsAll.filter((p) => isHistoryRow(p) && !recentWindow.includes(p));
  const rows = past.filter((p) => visibleDays.has(paymentDayKey(p)));
  const oldestVisible = visibleDays.size ? Math.min(...visibleDays) : null;
  const lastFetched = ownPaymentsAll.length ? paymentDayKey(ownPaymentsAll[ownPaymentsAll.length - 1]) : null;
  // a FULL over-fetch whose last row is still on (or undatable at) the oldest visible day may hide more of that day
  const complete = !(paymentsReadCut && (lastFetched == null || (oldestVisible != null && lastFetched >= oldestVisible)));
  return {
    recentWindow,
    lookahead: { rows, complete },
    truncated: ownPaymentsAll.length >= 5 || paymentsReadCut || ownPayments.filter(isHistoryRow).length > 3,
  };
}

// Own invoices, canonical balance and the list-shaped invoice facts (Codex r5, mirrors billing-v2 /balance).
// ONE shared predicate (invoice-helpers.isCollectibleOwnInvoice): sent / viewed / overdue (the statuses the portal's
// /api/billing/balance sums — a partially_paid invoice is NOT counted, Codex round-36 P1; see hasUncountedPartialDue), not
// payer-billed, and not WITHDRAWN to a payer, so the balance, open invoice, Zelle-target list and settlement checks all mean the
// same invoices (Codex round-23 P1).
function deriveOwnInvoiceMoney({ invoiceRows, liveOwned, failedFacts, payerLinkage, payerInvoiceIds, billingUnavailable }) {
  const ownInvoices = invoiceRows.filter((inv) => isCollectibleOwnInvoice(inv) && !liveOwned(inv));
  const invoiceBalance = ownInvoices.reduce((sum, inv) => sum + invoiceAmountDue(inv), 0);
  // Standalone failed attempts: the canonical shared sum over ALL unsuperseded failures (not the display slice). Payer ownership goes
  // through the same linkage the payments display read uses, plus the invoice-id set. Invoice-linked failed attempts are excluded
  // (the invoice itself already counts — double-count guard).
  const failedStandalone = failedFacts && !billingUnavailable
    ? standaloneFailedTotal(failedFacts, (p) => payerLinkage.isPayerLinked(p) || !!(paymentInvoiceId(p) && payerInvoiceIds.has(paymentInvoiceId(p))))
    : 0;
  // Newest own invoice with a POSITIVE due (Codex r8): a fully-credited newest row must not present "$0.00 due" while an older
  // invoice carries the balance. EVERY own invoice with a positive due (newest first, capped) rides openInvoices — lets a caller tell
  // WHICH open invoice a customer's message is about (Codex round-19 P1).
  const collectibleOpen = ownInvoices.filter(hasCollectibleAmountDue);
  const open = ownInvoices.find(hasCollectibleAmountDue) || null;
  return {
    balance: invoiceBalance + failedStandalone,
    // v10: the newest sent-and-unpaid invoice. The customer's OWN newest collectible invoice (payer-billed rows can never shadow it —
    // Codex r5); the payer-billed note rides separately so both facts surface. id rides through so a caller can re-fetch the full
    // row to check pay-page eligibility (e.g. Zelle offer gating) without this trimmed projection growing every column that check
    // might need. amountDue is net of applied credit (invoice-helpers.invoiceAmountDue) — the gross total over-states what Stripe
    // will collect (Codex r2).
    openInvoice: open ? {
      id: open.id,
      title: open.title || null,
      status: open.status,
      amountDue: invoiceAmountDue(open),
      dueDate: open.due_date || null,
    } : null,
    openInvoices: collectibleOpen.slice(0, OPEN_INVOICES_CAP).map((inv) => ({
      id: inv.id, invoiceNumber: inv.invoice_number || null, status: inv.status, amountDue: invoiceAmountDue(inv), dueDate: inv.due_date || null,
    })),
    openInvoicesTruncated: collectibleOpen.length > OPEN_INVOICES_CAP,
  };
}

// The status of the customer's recent own invoices (drafts excluded — never shown to the customer), for "your invoice is paid /
// processing" statements (Codex round-20 P1). null = billing unavailable (unknown). Codex round-39 P1: a payer-owned row (live-resolved
// or stamped) is dropped; an UNVERIFIABLE one made all of billing unavailable. The list is CUT at 8: a bare tail ("#0123") cannot be
// resolved against a cut list (Codex round-37 P2 class).
function deriveInvoiceStatuses(invoiceRows, liveOwned, billingUnavailable) {
  const rows = billingUnavailable ? null : invoiceRows
    .filter((inv) => isFaceOwnInvoice(inv) && String(inv.status) !== 'draft' && !liveOwned(inv));
  return {
    invoiceStatusesTruncated: !!rows && rows.length > 8,
    invoiceStatuses: rows && rows
      .slice(0, 8)
      .map((inv) => ({
        id: inv.id, invoiceNumber: inv.invoice_number || null, status: String(inv.status || ''),
        total: Number(inv.total), amountDue: invoiceAmountDue(inv), dueDate: inv.due_date || null,
      })),
  };
}

// Every invoice-derived money fact the SMS context carries (all read ONE live ownership verdict — see resolveInvoiceOwnership).
function deriveInvoiceFacts({ invoiceRows, liveOwned, failedFacts, payerLinkage, payerInvoiceIds, billingUnavailable }) {
  const VISIBLE_INVOICE_STATUSES = new Set([...OWN_COLLECTIBLE_INVOICE_STATUSES, PARTIALLY_PAID_STATUS]); // payer-billed flag: any open payer debt
  // Any own, non-draft invoice whose status the payment-status renderer does not positively model as settled / void / counted
  // (a legacy 'unpaid', ...) is a debt it cannot describe: it suppresses "no balance due" and the "no payments" sentences. Judged
  // over EVERY fetched row (the status list is cut at 8); a fetch that hit its row cap may hide one, so it reads as unmodeled.
  const hasUnmodeledInvoice = !billingUnavailable
    && (invoiceRows.length >= 300 || invoiceRows.some((inv) => isFaceOwnInvoice(inv) && !liveOwned(inv) && isUnmodeledInvoice(inv)));
  return {
    ...deriveOwnInvoiceMoney({ invoiceRows, liveOwned, failedFacts, payerLinkage, payerInvoiceIds, billingUnavailable }),
    ...deriveInvoiceStatuses(invoiceRows, liveOwned, billingUnavailable),
    hasUnmodeledInvoice,
    // an own partially_paid invoice with an amount due: owed in fact, but NOT in the portal balance — SMS agrees with the portal's
    // number and instead FAILS CLOSED on settlement claims ("you're paid up", "$0 balance")
    hasUncountedPartialDue: invoiceRows.some((inv) => isUncountedPartialDueInvoice(inv) && !liveOwned(inv)),
    // a WITHDRAWN packet invoice is payer-billed in effect (stamp only), so it flags the same fact
    hasPayerBilledOpen: invoiceRows.some((inv) => (inv.payer_id || inv.payer_statement_id || invoiceWithdrawnFromCustomer(inv) || liveOwned(inv)) && VISIBLE_INVOICE_STATUSES.has(String(inv.status))),
  };
}

async function prioritizeServiceRecord(serviceHistory, customerId, focusServiceRecordId) {
  if (!focusServiceRecordId) return serviceHistory;
  const idx = serviceHistory.findIndex((r) => String(r.id) === String(focusServiceRecordId));
  if (idx === 0) return serviceHistory;
  if (idx > 0) {
    return [serviceHistory[idx], ...serviceHistory.slice(0, idx), ...serviceHistory.slice(idx + 1)];
  }
  const focused = await db('service_records')
    .where({ id: focusServiceRecordId, customer_id: customerId, status: 'completed' })
    .first();
  if (!focused) {
    throw Object.assign(new Error('Focused service record unavailable'), { code: 'FOCUS_SERVICE_RECORD_UNAVAILABLE' });
  }
  return [focused, ...serviceHistory.slice(0, Math.max(0, SERVICE_HISTORY_LIMIT - 1))];
}

class ContextAggregator {
  async getFullCustomerContext(phone, options = {}) {
    const clean = (phone || '').replace(/\D/g, '');
    const variants = [clean, `1${clean}`, `+1${clean}`, clean.slice(-10)];

    const customer = await db('customers').where(function () {
      for (const v of variants) this.orWhere('phone', v).orWhere('phone', `+${v}`);
    }).first();

    if (!customer) return { known: false, phone: clean, summary: 'Unknown number — no customer record.' };

    return this.getContextForCustomer(customer, options);
  }

  // Build context from an already-matched customer row. Callers like the
  // inbound SMS webhook resolve a single active customer with deleted_at and
  // shared-number protection — re-looking up by phone here could silently
  // pick a different (or deleted) account that shares the number.
  // `includeSmsStaffFacts` (owner 2026-11-25): the open estimate's per-application price, setup fee and pay-for-the-year total, the prepaid visits left and the booked visit's prep guide,
  // for the texting AI's draft, its send-time recheck and the unanswered-text fingerprint only (loadSmsStaffFacts).
  // `smsPrepGuideFamily` (texting AI gap 5): the prep guide family the customer's text names ("the lawn treatment"); with it, the PREP GUIDE is
  // the guide of the soonest upcoming visit that carries that family when the booked visit does not. Read only with the guide itself.
  // `includeLiveEta` (Codex round-2 P2, PR #5334 — inverted from the
  // earlier opt-OUT `skipLiveEta`): LIVE ETA resolution is an external GPS +
  // Distance Matrix call, so it defaults OFF and every caller that discards
  // the fact — sms-amount-recheck's send-time revalidation, previsit-brief, lead-response-tools,
  // the managed-assistant snapshot, email-reply-context
  // — pays nothing for it. Only the SMS drafting paths that actually render
  // context.upcomingServices[].liveEta / liveEtaGroups into a prompt
  // (sms-shadow-drafter's draftShadowReply, estimate-conversion-agent's
  // generateLlmReviewDraft) opt in explicitly with { includeLiveEta: true }.
  // false leaves upcomingServices[].liveEta and liveEtaGroups at their
  // empty/null defaults; every other field is unaffected.
  // `asOf` (late drafts, services/sms-late-drafter.js): a Date. Every MESSAGE source read below (the
  // text thread, call summaries and transcripts, the interaction log, reschedule requests, and the
  // open promises the visit loops list) drops rows created after it, so a draft written minutes after
  // a customer's text cannot see the reply staff sent in between. Unset = today's reads, unchanged.
  // Booking, invoice and visit state still reads as of now; that state has no history to rewind to.
  // `includeRouteStatus` (texting AI gap 4): TODAY's pre-en-route stop count sentence (loadRouteStatusFacts). Only the shadow drafter
  // opts in, with the real-answers gate on; every other caller pays no read and gets no key.
  async getContextForCustomer(customer, { includeLiveEta = false, includeVisitLoops = false, includeSmsStaffFacts, includeRouteStatus, smsPrepGuideFamily, asOf = null, focusServiceRecordId } = {}) {
    const asOfDate = asOf instanceof Date && !Number.isNaN(asOf.getTime()) ? asOf : null;
    const cappedAt = (qb) => (asOfDate ? qb.where('created_at', '<=', asOfDate) : qb);
    // Parallel data fetch. The in-flight existence probe (payment-history.hasInFlightMoney,
    // never throws — null on failure) starts right after the payer linkage below (it reuses it) and
    // overlaps the remaining fetches; it is awaited where hasProcessingPayment is derived.
    const paymentHistoryService = require('./payment-history');
    // Any estimate deposit beyond a pending one (received, credited, refunded): money the payments table never records. null = unknown.
    const depositActivityPromise = db('estimate_deposits')
      .where(function ownDeposit() { this.where({ customer_id: customer.id }).orWhereIn('estimate_id', db('estimates').select('id').where({ customer_id: customer.id })); })
      .whereNot('status', 'pending').first('id')
      .then((row) => !!row, () => null);
    // An ACTIVE payment plan on any of the customer's invoices (payment-plans.js): installments are not reflected in the invoice
    // balance, so the payment-status contract renders no balance / due / "nothing owed" sentence for such a customer. An unreadable
    // lookup reads as "on a plan" (fail closed).
    const activePlanPromise = Promise.resolve(db('payment_plans').where({ customer_id: customer.id, status: 'active' }).first('id'))
      .then((row) => !!row, (err) => { logger.warn(`[context-aggregator] payment-plan read failed for ${customer.id}: ${err.message}`); return true; });
    // ONE LIVE payer-linkage verdict (Codex round-42 P1, PR #5331) — the same loadLivePayerLinkage the authoritative payment history and
    // the in-flight probe use: an invoice that resolves to a payer TODAY (payer_id still NULL) owns its payments through the metadata
    // invoice, alias, PaymentIntent, charge and "Invoice <n> —" description alike. It is loaded BEFORE the payments read so the
    // live-owned rows are also dropped IN SQL (before the over-fetch cap), and it gates BOTH the recent-payments window and the
    // failed-payment total below. A lookup / resolver failure => `failed` => billing unavailable (fail closed).
    const payerLinkage = await loadLivePayerLinkage(customer.id);
    // the in-flight probe reuses THIS linkage (Codex round-55 P2): one bounded ownership pass per context read, one snapshot
    const inFlightMoneyPromise = paymentHistoryService.hasInFlightMoney(customer.id, db, { linkage: payerLinkage });
    const [smsHistory, serviceHistory, upcomingServices, propertyPrefs, paymentsFirstPage, interactions, complaints, reschedules, pendingEstimate, activeCancelSave, compliance, recentCalls, allInvoices, lawnAssessments, cardOnFile, failedFacts] = await Promise.all([
      // Unresolved review-ask reservations excluded BEFORE the limit (Codex
      // #4331 P2): an in-flight, unconfirmed placeholder must not read as a
      // message Waves definitely sent, nor displace a real row out of this
      // bounded window — a row that has since resolved to a real status is
      // unaffected and still appears.
      cappedAt(excludeUnresolvedSendReservations(db('sms_log').where({ customer_id: customer.id })))
        .orderBy('created_at', 'desc').limit(20),
      // completed visits only (Codex r8): an 'incomplete' closeout must not
      // answer "what did you do last time" as though the work happened.
      db('service_records').where({ customer_id: customer.id, status: 'completed' }).orderBy('service_date', 'desc').limit(SERVICE_HISTORY_LIMIT),
      loadUpcomingServices(customer, includeLiveEta),
      db('property_preferences').where({ customer_id: customer.id }).first(),
      // 'upcoming' filtered IN SQL (Codex r8) — post-limit JS filtering let
      // five future autopay rows empty the history. Only an EXPLICIT 'upcoming' is excluded:
      // a NULL-status row is found-but-unknown evidence (Codex round-15 P1).
      // DETERMINISTIC order (Codex round-27 P1): payment_date is date-only, so same-day attempts tie — created_at
      // then id break the tie, so the same rows are shown (and hidden) on every read, draft and send.
      // A never-attempted dispute-hold deferral is not a payment the customer made: out of the recent-payments sample
      // (SQL, so it cannot use up one of the 5 rows), consistent with the failed-payment ledger below.
      paymentsPage(customer, payerLinkage, 0),
      cappedAt(db('customer_interactions').where({ customer_id: customer.id })).orderBy('created_at', 'desc').limit(10),
      cappedAt(db('customer_interactions').where({ customer_id: customer.id, interaction_type: 'complaint' }).where('created_at', '>', new Date(Date.now() - 90 * 86400000))),
      cappedAt(db('reschedule_log').where({ customer_id: customer.id }).where('created_at', '>', new Date(Date.now() - 30 * 86400000))).count('* as count').first(),
      // whereNull(archived_at): an archived sent/viewed row is a courtship
      // that already closed some other way — not a pending estimate.
      db('estimates').where({ customer_id: customer.id }).whereIn('status', ['sent', 'viewed']).whereNull('archived_at').orderBy('created_at', 'desc').first(),
      db('sms_sequences').where({ customer_id: customer.id, sequence_type: 'cancellation_save', status: 'active' }).first(),
      this.getCompliance(customer.id),
      this.getRecentCalls(customer.id, { sentinelOnError: true, asOf: asOfDate }),
      // Newest invoice a customer could actually be asked about: unpaid and
      // not voided. payer_id kept in the row — a third-party-billed invoice
      // is a FACT the drafter needs (the customer cannot pay it), never a
      // reason to hide it. Fail-soft like every other leg.
      db('invoices').where({ customer_id: customer.id })
        // Canonical uncollectible set (invoice-helpers — processing/refunded/
        // canceled included, Codex r2) + draft (not yet sent; the customer
        // has never seen it, so it must not ground a reply about
        // "your invoice"). LIST, not first (Codex r5): the newest row can be
        // payer-billed while the customer still owes an older own invoice —
        // and the canonical balance sums collectible own invoices.
        // ALL statuses fetched (Codex r10 — the r9 consolidation edit missed;
        // a visible-only fetch left draftOwnInvoiceIds permanently empty and
        // payer classification blind to settled payer rows). The visible
        // sent/viewed/overdue slice is derived in JS below; 300-row sanity
        // ceiling, far above any real account.
        .orderBy('created_at', 'desc')
        .limit(300)
        .select('id', 'invoice_number', 'title', 'status', 'total', 'credit_applied', 'amount_paid', 'due_date', 'payer_id', 'payer_statement_id', 'scheduled_service_id', 'scheduled_send_error', 'created_at')
        // FAIL CLOSED (Codex r11): a lone invoice-query failure must not
        // read as "no invoices" — null marks billing UNAVAILABLE and the
        // facts render a visible unknown instead of "Balance: Current".
        .catch(() => null),
      // v10: lawn health scores — "how's my lawn doing" is a routine text.
      require('../config/feature-gates').gateEnvValue('GATE_LAWN_PROPERTY_HISTORY')
        ? require('./lawn-assessment-history').latestForCustomer(customer.id, {}, db)
          .then((rows) => rows.map((row) => ({
            service_date: row.visit_date, turf_density: row.turf_density, weed_suppression: row.weed_suppression,
            fungus_control: row.fungus_control, thatch_level: row.thatch_level, color_health: row.color_health,
            overall_score: row.overall_score, stress_damage: row.stress_damage,
          }))).catch(() => null)
        : db('lawn_assessments').where({ customer_id: customer.id })
        // Tech-confirmed only (Codex r2): the customer lawn-health routes all
        // filter on confirmed_by_tech — provisional AI scores must not ground
        // a customer-facing text.
        .where({ confirmed_by_tech: true })
        .orderBy('service_date', 'asc')
        .select('service_date', 'turf_density', 'weed_suppression', 'fungus_control', 'thatch_level', 'color_health', 'overall_score', 'stress_damage')
        // FAIL CLOSED (Codex r12): a query failure must not read as "no
        // assessments on file" — null renders a visible unavailable.
        .catch(() => null),
      // v10: the card on file (designated autopay card first). Brand + last4
      // only — never a full number anywhere in this system.
      db('payment_methods').where({ customer_id: customer.id })
        // Stripe-backed methods only (Codex r7): legacy-processor rows are
        // preserved by migration but nothing can charge them — a legacy
        // default must not read as the current card on file.
        .where({ processor: 'stripe' })
        .whereNotNull('stripe_payment_method_id')
        // The DEFAULT method is the canonical card-on-file (Codex r5):
        // savePaymentMethod clears only is_default on old rows, so a stale
        // row can keep autopay_enabled=true — ordering by autopay first
        // would resurrect it.
        .orderBy([{ column: 'is_default', order: 'desc' }, { column: 'created_at', order: 'desc' }])
        .first('card_brand', 'last_four', 'exp_month', 'exp_year', 'autopay_enabled', 'is_default', 'method_type')
        // FAIL CLOSED (Codex r12): customerOnAutopay swallows DB errors into
        // "no chargeable method" → false — a transient payment_methods
        // failure would render "Autopay: not active" as fact. Our own query
        // hits the same table; an error sentinel here forces the UNKNOWN
        // autopay rendering below.
        .catch(() => 'unavailable'),
      // (payer linkage: loaded above — the LIVE form, Codex round-42 P1)
      // EVERY unsuperseded failed / pending / overdue payment (main's status set, over the complete ledger — services/failed-payments.js) — NOT the
      // 5-row display slice: an older failure behind five newer paid rows is still owed (Codex round-35 P1).
      // null = the read failed => the money picture is unknowable (billing unavailable).
      loadFailedPaymentFacts(customer.id, undefined, { statuses: ['failed', 'pending', 'overdue'], strict: true }).catch((err) => { logger.warn(`[context-aggregator] failed-payment read failed for ${customer.id}: ${err.message}`); return null; }),
    ]);

    const orderedServiceHistory = await prioritizeServiceRecord(serviceHistory, customer.id, focusServiceRecordId);
    const lastService = orderedServiceHistory[0] || null;
    const latestVisitFindings = await loadLatestVisitFindings(orderedServiceHistory[0]);
    const { estimateFacts, prepaidPlans, prepGuide, reportFacts, olderVisitFindings } = await loadSmsStaffFacts({ customer, pendingEstimate, serviceHistory: orderedServiceHistory, asOfDate, optedIn: includeSmsStaffFacts, prepGuideFamily: smsPrepGuideFamily });
    const visitFindings = [latestVisitFindings, ...olderVisitFindings];
    // Third-party Bill-To (Codex r2, mirrors billing-v2 /balance): a payment
    // against a payer-billed invoice is the PAYER's even though the row sits
    // under the homeowner's customer_id — exclude those from both the
    // balance and the recent-payments facts.
    // payer ownership of the payment rows is UNKNOWN when the linkage lookup failed => the money picture is unknowable
    const billingUnavailable = allInvoices === null || payerLinkage.failed === true || failedFacts === null;
    // Codex round-46 P1: unknown ownership exposes NO invoice-derived money (see resolveInvoiceOwnership).
    const ownership = resolveInvoiceOwnership(allInvoices, payerLinkage, billingUnavailable);
    const { ownPaymentsAll, paymentsReadCut } = await loadOwnPaymentsWindow({
      customer, payerLinkage, firstPage: paymentsFirstPage, payerInvoiceIds: ownership.payerInvoiceIds,
    });
    const inFlightMoney = await inFlightMoneyPromise;
    const recentPayments = deriveRecentPayments(ownPaymentsAll, paymentsReadCut);
    escalateClassCDeclinesIfLive(customer.id, recentPayments.recentWindow, billingUnavailable);
    const invoiceFacts = deriveInvoiceFacts({ ...ownership, failedFacts, payerLinkage, billingUnavailable });
    const { balance } = invoiceFacts;
    // The BILLING LANE, resolved once and carried as an explicit FACT. The
    // per-application copy rule lets a monthly amount be spoken only when the
    // account says the lane is monthly membership — but nothing produced that
    // fact, so every genuine monthly member fell into the office-confirmation
    // fallback (codex #3128 r6). Feeds buildSummary (the managed-agent
    // snapshot) and the shadow drafter's BILLING block.
    let billingLane = resolveBillingLaneFacts(customer);
    // The annual lane's paid-up claim needs live coverage, so it is resolved
    // and the fact rebuilt with it (codex #3141 r4). Only that lane pays for
    // the lookup.
    if (billingLane.mode === 'annual_prepay') {
      billingLane = resolveBillingLaneFacts(customer, await resolveAnnualCoverageState(customer));
    }
    // Canonical autopay state (Codex r1): the raw autopay_enabled flag lies
    // when the default method is missing/expired/unhealthy, and a stale
    // autopay_paused_until must not read as paused — customerOnAutopay +
    // isPaused are the same predicates the customer autopay endpoint serves.
    // Fail-closed: an eligibility error renders the state UNKNOWN, never on.
    let autopayState = null;
    const paymentMethodsUnavailable = cardOnFile === 'unavailable';
    try {
      if (paymentMethodsUnavailable) throw new Error('payment_methods unreadable — autopay state unknowable');
      const paused = isPaused(customer);
      // next_charge_date is only real for the monthly-membership lane
      // (Codex r9, customer-autopay canon): per-application / prepay /
      // one-time accounts can carry a stale date the cron will never act on
      // — advertising it would promise a charge that isn't coming. The
      // RESOLVED lane (explicit or inferred) is the right test here: the 8AM
      // cron bills the inferred lane too (billing-lane MONTHLY_LANE_SQL).
      // monthlyBilled, not resolvedMode: an UNPRICED membership is filtered
      // out by the cron's monthly_rate > 0 and never charged either, so its
      // next_charge_date is the same empty promise (codex #3141 r1; mirrors
      // customer-autopay's `!hasMonthlyRate → null`).
      const monthlyLane = billingLane.monthlyBilled;
      autopayState = {
        on: paused ? false : await customerOnAutopay(customer),
        paused,
        pausedUntil: paused ? customer.autopay_paused_until : null,
        nextChargeDate: monthlyLane ? (customer.next_charge_date || null) : null,
      };
    } catch (err) {
      logger.warn(`[context] autopay eligibility failed for customer ${customer.id}: ${err.message}`);
    }

    // The dues AMOUNT the monthly lane authorizes, priced through the charge
    // path's own authority rather than the raw rate (codex #3141 r1). Only
    // the monthly lane pays for these queries — for every other lane the
    // stored rate is an artifact nobody is charged, so there is nothing to
    // price. Every failure here resolves to a withheld total, never a guess:
    // an eligibility failure above already leaves autopayState null, which
    // reads as an unconfirmed collection state.
    if (billingLane.monthlyBilled) {
      const collection = await resolveDuesCollectionState(customer, autopayState);
      let methods = null;
      if (collection === 'active') {
        try { methods = await fetchDuesChargeCandidates(customer); } catch { methods = null; }
      }
      billingLane.monthlyDues = resolveMonthlyDuesFact({
        monthlyRate: customer.monthly_rate,
        collection,
        methods,
      });
    }

    // Build flags
    const flags = [];
    if (balance > 0) flags.push({ type: 'overdue_balance', severity: balance > 200 ? 'high' : 'medium', detail: `$${balance.toFixed(2)} outstanding` });
    if (complaints.length > 0) flags.push({ type: 'open_complaint', severity: 'high', detail: complaints[0].subject });
    if (propertyPrefs?.pet_details) flags.push({ type: 'pet_alert', severity: 'info', detail: propertyPrefs.pet_details });
    if (propertyPrefs?.chemical_sensitivities) flags.push({ type: 'sensitivity', severity: 'medium', detail: propertyPrefs.chemical_sensitivity_details || 'Yes' });
    if (parseInt(reschedules?.count || 0) > 1) flags.push({ type: 'reschedule_history', severity: 'medium', detail: `${reschedules.count} reschedules in 30 days` });
    if (['at_risk', 'churned'].includes(customer.pipeline_stage)) flags.push({ type: 'churn_risk', severity: 'high', detail: `Stage: ${customer.pipeline_stage}` });
    if (activeCancelSave) flags.push({ type: 'cancel_save_active', severity: 'high', detail: `Cancel save step ${activeCancelSave.step}` });
    // No amount in the flag (Codex r5 + per-application rule): this detail
    // renders into ACCOUNT FLAGS, which is verifier-approved grounding.
    if (pendingEstimate) flags.push({ type: 'pending_estimate', severity: 'info', detail: `${pendingEstimate.waveguard_tier || 'estimate'} pending (priced per application)` });

    const summary = this.buildSummary(customer, flags, lastService, upcomingServices, balance, billingLane);

    // LIVE ETA: only a visit that's TODAY and en_route has a tech worth
    // tracking — every other row resolves instantly to null with no lookup.
    // liveEtaEligible (Codex round-1 finding) also requires the SAME
    // customer-facing tracker state track-public.js requires for a live
    // vehicle: terminal operational statuses win over a stale track_state,
    // and status='en_route' alone is not enough (see the track_state select
    // comment above).
    // Grouped-stop siblings (visit-groups.js fan-out) share one physical
    // stop and advance to en_route together — resolved once per unique
    // (technician, destination) key and the SAME minutes + timestamp are
    // reused by every sibling that shares it (liveEtaDedupeKey/
    // liveEtaDestination above), so the facts block can never carry two
    // different minute counts for what is really one stop; each sibling's
    // tracking link is its OWN (perVisitLiveEtas, Codex round-9 P2).
    // includeLiveEta default false: every key resolves to null, so the
    // Promise.all below has nothing to await and resolveLiveEtaFact is
    // never called — no GPS or Distance Matrix request at all.
    const liveEtaKeys = upcomingServices.map((s) => (includeLiveEta && liveEtaEligible(s) ? liveEtaDedupeKey(s, customer) : null));
    const uniqueLiveEtaKeys = [...new Set(liveEtaKeys.filter((k) => k != null))];
    const uniqueLiveEtaResults = await Promise.all(uniqueLiveEtaKeys.map((key) => {
      // Prefer a sibling that actually carries a track_view_token as the
      // representative lookup — every row in a real fan-out has its own,
      // but the representative should never accidentally be the one row
      // missing it (resolveLiveEtaFact would then fail closed for the
      // whole group).
      const representative = upcomingServices.find((s, i) => liveEtaKeys[i] === key && liveEtaLiveToken(s))
        || upcomingServices[liveEtaKeys.findIndex((k) => k === key)];
      return resolveLiveEtaFact(representative, customer);
    }));
    const liveEtaResultByKey = new Map(uniqueLiveEtaKeys.map((key, i) => [key, uniqueLiveEtaResults[i]]));
    // Codex round-9 P2 (PR #5334): a grouped stop shares ONE resolved
    // minutes figure + timestamp across its siblings, but each sibling gets
    // its OWN trackUrl built from its own track_view_token — copying the
    // representative's whole result would hand a Pest visit's tracking link
    // to the Lawn line (and a sibling with no token would silently inherit
    // a link that is not its own). A sibling with no token gets trackUrl
    // null, which buildFactsBlock renders as no LIVE ETA/TRACKING LINK line.
    const liveEtas = perVisitLiveEtas(upcomingServices, liveEtaKeys, liveEtaResultByKey);
    // LIVE ETA send-time freshness (independent review + Codex round-1
    // finding, PR #5334; grouped by distinct ETA — pre-push audit P1, round
    // 2): one entry per unique (technician, destination) key that actually
    // resolved a LIVE ETA, each carrying that group's own minutes figure and
    // the scheduled_service ids it covers (grouped-stop siblings sharing one
    // physical stop share one entry — they were resolved once, above). A
    // FLAT list of every id that ever backed ANY live ETA would let a reply
    // that quotes one stop's number pass sms-eta-freshness.js's recheck on a
    // DIFFERENT stop's still-en_route status — grouping preserves which
    // ids each distinct minutes figure actually came from. Threaded through
    // generateGroundedDraft's context param, never persisted here.
    const liveEtaGroups = buildLiveEtaGroups({ upcomingServices, liveEtaKeys, uniqueLiveEtaKeys, liveEtaResultByKey, includeLiveEta, customer });
    const routeStatus = await routeStatusContextKeys(upcomingServices, includeRouteStatus, customer.id);

    // GATE_DAY_ONLY_PROMISE (part D): ONE bulk read for the listed visits. A visit whose customer was told only the day
    // carries the date and DAY_ONLY_ARRIVAL_NOTE in place of the hour. Gate off: no read, the same context as today.
    const isDayOnly = await loadDayOnlyCheck(db, upcomingServices);
    const context = {
      known: true,
      // LIVE ETA send-time freshness snapshot input (see the comment above
      // where this is built) — [{ minutes, scheduledServiceIds }], never
      // rendered into any prompt.
      liveEtaGroups,
      // TODAY ROUTE STATUS send-time snapshot input ([{ scheduledServiceId, scheduledServiceIds, sentence }]); opt-in only.
      ...routeStatus.context,
      customer: {
        id: customer.id, name: `${customer.first_name} ${customer.last_name}`,
        firstName: customer.first_name, phone: customer.phone, email: customer.email,
        address: `${customer.address_line1}, ${customer.city}, FL ${customer.zip}`,
        tier: customer.waveguard_tier, monthlyRate: parseFloat(customer.monthly_rate || 0),
        pipelineStage: customer.pipeline_stage, leadScore: customer.lead_score,
        customerSince: customer.customer_since,
        // The lane that decides whether monthlyRate above may ever be spoken
        // as this customer's price (codex #3128 r6).
        billingLane,
      },
      smsHistory: smsHistory.map(m => ({ direction: m.direction, body: m.message_body, date: m.created_at, type: m.message_type, status: m.status ?? null, fromPhone: m.from_phone ?? null, toPhone: m.to_phone ?? null })),
      // technician_notes is INTERNAL (owner ruling 2026-07-16: access codes,
      // billing notes, candid remarks live there) — only the reviewed
      // WHAT WE DID / WHAT WE FOUND parse may reach customer-facing prompts
      // (Codex r1); unparseable notes render as none, never raw.
      lastService: lastService ? { type: lastService.service_type, date: lastService.service_date, notes: customerSafeVisitNotes(lastService) } : null,
      // v10 grounding: the last few visits with reviewed notes + areas —
      // "what did you do last time" is a routine customer text.
      serviceHistory: orderedServiceHistory.slice(0, SERVICE_HISTORY_FINDINGS_VISITS).map((s, i) => ({
        type: s.service_type,
        date: s.service_date,
        notes: customerSafeVisitNotes(s),
        areasServiced: Array.isArray(s.areas_serviced) ? s.areas_serviced : null,
        // GATE_SMS_PROMPT_B1 (change A): the latest finished visit's findings, and (texting AI gap 2, opt-in, same rule) an older listed
        // visit's; absent key when the gate is off or none were loaded
        ...(visitFindings[i] ? { findings: visitFindings[i] } : {}),
      })),
      upcomingServices: upcomingServices.map((s, i) => withSeriesKey(withScheduledServiceId({
        type: s.service_type,
        date: s.scheduled_date,
        window: isDayOnly(s) ? DAY_ONLY_ARRIVAL_NOTE : this.deriveWindow(s),
        ...(isDayOnly(s) ? { windowDayOnly: true } : {}),
        status: s.status,
        // The customer-facing tracker state (Codex round-4 P2, PR #5334),
        // normalized to the same operational-style labels buildFactsBlock's
        // status checks already use ('en_route' / 'on_site' / ...) — ONE
        // source of truth shared with liveEtaEligible above, instead of
        // buildFactsBlock re-deriving en-route/on-site from raw `status`,
        // which can lag the tracker (see the track_state select comment
        // above / customerTrackState's own comment in track-transitions.js).
        trackState: customerFacingTrackState(s),
        tech: s.technician_name || null,
        isToday: this.calendarDay(s.scheduled_date) === etDateString(),
        liveEta: liveEtas[i] || null,
        ...routeStatus.rows[i],
      }, s.id), s)),
      billing: {
        // invoice grounding failed → the whole money picture is unknowable
        unavailable: billingUnavailable,
        outstandingBalance: balance,
        // completed/attempted history only (Codex r5): 'upcoming' autopay
        // rows are FUTURE charges, not payments the customer made.
        recentPayments: recentPayments.recentWindow,
        // Codex round-48 P1: own rows PAST the 3-row window that share a visible day (a same-amount twin can only sit there - rows are
        // newest first), so the payment-status renderer judges ambiguity over them too; complete unless the over-fetch was cut
        // before that day ended.
        recentPaymentsLookahead: recentPayments.lookahead.rows,
        recentPaymentsLookaheadComplete: recentPayments.lookahead.complete,
        // recentPayments is a 3-row DISPLAY window. recentPaymentsTruncated = the window may hide more history (the 5-row read
        // was full, or own rows exceed 3): the payment-status contract then renders no "no payments" sentence.
        recentPaymentsTruncated: recentPayments.truncated,
        // Codex round-11 P1: a payment or invoice still PROCESSING is unsettled
        // (the balance above excludes a processing invoice, so "you're paid up"
        // would read as true while money is in flight). True when any own payment
        // is pending/processing/requires_action or any own invoice is processing.
        // Authoritative EXISTENCE query (payment-history.hasInFlightMoney), independent of
        // the display window; null (read failed) is read as in flight — fail closed.
        hasProcessingPayment: inFlightMoney !== false,
        // the payment-status renderer states no payment absence unless this is false (deposits have no payments row)
        hasDepositActivity: await depositActivityPromise,
        // v10: real autopay state (canonical eligibility, null = unknown).
        autopay: autopayState,
        // v10: the newest sent-and-unpaid invoice. payerBilled=true means a
        // third party pays it — the customer cannot, and a draft must never
        // ask them to.
        // The customer's OWN newest collectible invoice (payer-billed rows
        // can never shadow it — Codex r5); the payer-billed note rides
        // separately so both facts surface.
        openInvoice: invoiceFacts.openInvoice,
        openInvoices: invoiceFacts.openInvoices,
        hasUncountedPartialDue: invoiceFacts.hasUncountedPartialDue,
        hasUnmodeledInvoice: invoiceFacts.hasUnmodeledInvoice,
        hasActivePaymentPlan: await activePlanPromise,
        // the list is complete unless the customer has more than OPEN_INVOICES_CAP open invoices — then a caller must
        // not conclude "that invoice isn't open" from its absence (Codex round-28 P2)
        openInvoicesTruncated: invoiceFacts.openInvoicesTruncated,
        invoiceStatuses: invoiceFacts.invoiceStatuses,
        invoiceStatusesTruncated: invoiceFacts.invoiceStatusesTruncated,
        payerBilledInvoice: invoiceFacts.hasPayerBilledOpen,
        // v10: payment method on file — brand/bank + last4 only, never a
        // full number. ACH methods store bank last4 with a null card_brand
        // (Codex r2) — label them a bank account, never "card".
        cardOnFile: cardOnFile && cardOnFile !== 'unavailable' && cardOnFile.last_four ? {
          type: String(cardOnFile.method_type || '').toLowerCase().includes('bank') || String(cardOnFile.method_type || '').toLowerCase().includes('ach') || (!cardOnFile.card_brand && cardOnFile.method_type) ? 'bank' : 'card',
          brand: cardOnFile.card_brand || null,
          last4: cardOnFile.last_four,
          expMonth: cardOnFile.exp_month || null,
          expYear: cardOnFile.exp_year || null,
          // the autopay label requires the CANONICAL on-state (Codex r11) —
          // stale row flags on an expired/paused/blocked method must not
          // present as the active charge method.
          isAutopayCard: Boolean(cardOnFile.is_default && cardOnFile.autopay_enabled && autopayState?.on),
        } : null,
      },
      // v10: lawn health — latest vs baseline, same scoring the AI-number
      // assistant's get_lawn_health tool reports.
      lawnHealth: (() => {
        if (lawnAssessments === null) return { unavailable: true };
        const rows = (lawnAssessments || []).filter((r) => r && r.service_date);
        if (!rows.length) return null;
        // Only the four technician-confirmed categories (Codex r5): fungus/
        // thatch are retained AI sub-reads the tech does NOT correct — a low
        // raw sub-read must not become a texted diagnosis. Stress is the
        // consolidated confirmed metric.
        const shape = (row) => ({
          date: row.service_date,
          overall: lawnOverall(row),
          turfDensity: row.turf_density ?? null,
          weedSuppression: row.weed_suppression ?? null,
          colorHealth: row.color_health ?? null,
          stressDamage: lawnStressDamage(row),
        });
        return { baseline: shape(rows[0]), latest: shape(rows[rows.length - 1]), assessments: rows.length };
      })(),
      // v10: pending estimate as a first-class fact (was only a flag detail).
      pendingEstimate: pendingEstimate ? {
        status: pendingEstimate.status,
        monthlyTotal: pendingEstimate.monthly_total != null ? parseFloat(pendingEstimate.monthly_total) : null,
        tier: pendingEstimate.waveguard_tier || null,
        // authoritative send stamp ONLY (Codex r5) — a draft-then-sent
        // estimate must never report its creation date as the send date.
        sentAt: pendingEstimate.sent_at || null,
      } : null,
      estimateFacts,
      prepaidPlans,
      prepGuide,
      // texting AI gap 2: `reportDeliveries`, absent unless includeSmsStaffFacts asked for it (null = the read failed)
      ...reportFacts,
      propertyPrefs: propertyPrefs || {},
      // v10: property facts the drafter may draw on. Access CODES are
      // presence-booleans ONLY — the values never enter a prompt (they would
      // persist into facts_block rows and sealed-eval items; "it's on file"
      // is the only customer-facing answer anyway).
      // Free-text preference fields run through the deterministic access-
      // code redactor (Codex r1) — call-profile enrichment writes literal
      // code values into access_notes.
      propertyProfile: propertyPrefs ? {
        pets: redactAccessCodes(propertyPrefs.pet_details) || null,
        petsSecuredPlan: redactAccessCodes(propertyPrefs.pets_secured_plan) || null,
        irrigation: Boolean(propertyPrefs.irrigation_system),
        irrigationNotes: redactAccessCodes(propertyPrefs.irrigation_schedule_notes) || null,
        hoaName: propertyPrefs.hoa_name || null,
        hoaRestrictions: redactAccessCodes(propertyPrefs.hoa_restrictions) || null,
        accessNotes: redactAccessCodes(propertyPrefs.access_notes) || null,
        parkingNotes: redactAccessCodes(propertyPrefs.parking_notes) || null,
        specialInstructions: redactAccessCodes(propertyPrefs.special_instructions) || null,
        gateCodeOnFile: Boolean(propertyPrefs.property_gate_code || propertyPrefs.neighborhood_gate_code),
        garageCodeOnFile: Boolean(propertyPrefs.garage_code),
        lockboxOnFile: Boolean(propertyPrefs.lockbox_code),
      } : null,
      flags, compliance,
      recentInteractions: interactions.slice(0, 5).map(i => ({ type: i.interaction_type, subject: i.subject, date: i.created_at })),
      recentCalls: (recentCalls || []).map(c => ({ summary: c.call_summary, direction: c.direction, outcome: c.call_outcome, date: c.created_at, transcript: c.transcript || null, nature: c.enriched_nature || null })),
      // Source-health sentinels: 'unavailable' means the leg's query
      // FAILED (not that it was empty) — hash-keyed consumers abort
      // instead of persisting the emptied section as truth.
      sourceHealth: { recentCalls: recentCalls === null ? 'unavailable' : 'ok' },
      summary,
    };
    // Visit status + open loops (live tech position, lateness, missed visit,
    // promises we owe, asks still waiting): read-only facts the drafter needs.
    // Non-enumerable, like scheduledServiceId above: this context is serialized
    // whole into other LLM-visible payloads (managed assistant snapshot, email
    // reply facts, lead-response tool results), and raw tech notes / open
    // promise text must only reach the one prompt that renders them (the SMS
    // drafter reads the property directly). Never throws; a failed field is
    // null/[].
    // Read only while GATE_SMS_REAL_ANSWERS is on: the SMS drafter is the one
    // renderer, and a dark feature must not add queries to every context build.
    let visitLoops = emptyVisitLoops();
    // ...and only for the SMS drafting call sites that opt in (includeVisitLoops):
    // email replies, briefs and assistant snapshots never read it.
    if (includeVisitLoops && gateEnvValue('GATE_SMS_REAL_ANSWERS')) {
      try {
        // upcomingServices: SCHEDULE CHANGES names exactly the visits UPCOMING SERVICES lists (the rows it renders: those with a date)
        visitLoops = await loadVisitLoops({ customerId: customer.id, deriveWindow: (row) => this.deriveWindow(row), upcomingServices: context.upcomingServices.filter((s) => s && s.date), ...(asOfDate ? { asOf: asOfDate } : {}) });
      } catch (err) {
        logger.warn(`[context-aggregator] visitLoops unavailable: ${err?.message || err}`);
        visitLoops = emptyVisitLoops();
      }
    }
    Object.defineProperty(context, 'visitLoops', { value: visitLoops, enumerable: false, writable: true, configurable: true });
    return context;
  }

  // Last few phone calls that produced an AI summary (call-recording-processor
  // writes call_log.call_summary after transcription). Customers routinely
  // text about what "we discussed on the phone" — without these the drafter
  // is blind to the other channel and invents what was said. Summaries only:
  // raw transcripts are long and speaker-attribution on legacy rows is
  // unreliable, while summaries exist on ~half of recent calls in prod.
  // sentinelOnError: return null instead of [] on a lookup failure so the
  // caller can tell an outage from a quiet phone (the pre-visit brief
  // must not hash "no calls" over a cached brief during an outage).
  // asOf: a call counts only if it started AND was last written (summary, transcript, extraction)
  // at or before that instant, so a summary that landed after a late draft's text never grounds it.
  async getRecentCalls(customerId, { sentinelOnError = false, before = null, phone = null, asOf = null, transcriptLimit = 1, inboundOnly = false } = {}) {
    try {
      const rows = await db('call_log')
        .where({ customer_id: customerId })
        // A sandbox test call from a number that matches an account must never
        // ground a reply to that account.
        .modify((qb) => whereNotSandboxCall(qb))
        // v10: 60-day window, 4 calls — customers reference calls older than
        // a month ("when we talked last month about the ants…").
        .where('created_at', '>', new Date(Date.now() - 60 * 86400000))
        // Optional upper bound (the review-ask writer scopes calls to a visit)
        // applied before the limit below, so later calls can't crowd it out.
        .modify((qb) => { if (before) qb.where('created_at', '<', before); })
        .modify((qb) => { if (asOf) qb.where('created_at', '<=', asOf).where('updated_at', '<=', asOf); })
        .modify((qb) => { if (inboundOnly) qb.whereRaw("direction ILIKE 'inbound%'"); })
        // Optional caller identity (the review-ask writer: the recipient's own
        // number only), applied before the limit and the transcript pick, so
        // another household contact's calls can't crowd theirs out.
        .modify((qb) => {
          const digits = String(phone || '').replace(/\D/g, '').slice(-10);
          if (!phone) return;
          if (digits.length !== 10) { qb.whereRaw('1 = 0'); return; }
          qb.where((w) => w
            .where((x) => x.whereRaw("direction ILIKE 'inbound%'").whereRaw("right(regexp_replace(coalesce(from_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [digits]))
            .orWhere((x) => x.whereRaw("coalesce(direction, '') NOT ILIKE 'inbound%'").whereRaw("right(regexp_replace(coalesce(to_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [digits])));
        })
        .whereNotNull('call_summary')
        .whereRaw("length(trim(call_summary)) > 0")
        // The voice webhook links customer_id by caller ID BEFORE the call is
        // classified, so spam/wrong-number calls can carry this customer's id
        // — their summaries must never ground a reply. NULL outcome stays
        // eligible (NOT IN is UNKNOWN on NULL and would drop real calls that
        // simply haven't been assigned an outcome; same rule as the corpus
        // miner's Codex P2).
        .where((q) => q.whereNull('call_outcome').orWhereNotIn('call_outcome', ['wrong_number', 'spam']))
        .orderBy('created_at', 'desc')
        // over-fetch: the extraction-classified misdials below are filtered
        // in JS (ai_extraction is a TEXT column in prod — casting to jsonb in
        // SQL throws on any malformed row), and a filtered row must not
        // silently shrink the pick below 4 real calls.
        .limit(10)
        .select('direction', 'call_outcome', 'call_summary', 'created_at', 'ai_extraction', 'processing_status', 'transcription', 'ai_extraction_enriched', 'v2_extraction_status', 'from_phone', 'to_phone');
      const eligible = rows.filter((r) => !this.isExcludedCall(r)).slice(0, 4);
      // v10: the NEWEST call also carries its transcript (owner directive:
      // the drafter should see what was actually said, not only the
      // summary). One call only — transcripts are long — and capped here to
      // bound the context object; the drafter caps and sanitizes again at
      // render. Older calls stay summary-only.
      // Spoken code values ("my gate code is 4545") get the same
      // deterministic redaction as property notes before either the summary
      // or the transcript can reach a prompt.
      // Validated v2 extraction (Codex r2): when the enriched extraction is
      // 'valid', surface its customer-relevant classification alongside the
      // raw transcript — a truncated/ambiguous transcript shouldn't be the
      // only structured read of the call. Whitelisted scalar only; the rest
      // of the enriched payload (dispositions, internal codes) stays out of
      // customer-facing grounding.
      const enrichedNature = (r) => {
        if (String(r.v2_extraction_status || '') !== 'valid') return null;
        try {
          const obj = typeof r.ai_extraction_enriched === 'string' ? JSON.parse(r.ai_extraction_enriched) : r.ai_extraction_enriched;
          const nature = String(obj?.call_nature || '').trim();
          return nature ? nature.slice(0, 60) : null;
        } catch { return null; }
      };
      const parsedTranscriptLimit = transcriptLimit == null ? 1 : Number(transcriptLimit);
      const maxTranscripts = Math.max(0, Math.min(4, Number.isFinite(parsedTranscriptLimit) ? parsedTranscriptLimit : 1));
      return eligible.map((r, i) => ({
        ...r,
        enriched_nature: enrichedNature(r),
        call_summary: redactAccessCodes(r.call_summary),
        transcript: i < maxTranscripts && typeof r.transcription === 'string' && r.transcription.trim()
          ? redactAccessCodes(r.transcription.slice(0, 4000))
          : null,
      }));
    } catch (err) {
      logger.warn(`[context] recent-call lookup failed for customer ${customerId}: ${err.message}`);
      return sentinelOnError ? null : [];
    }
  }

  // Extracted call_type from a call_log.ai_extraction value (TEXT column
  // holding JSON.stringify output; tolerate an already-parsed object and
  // malformed rows). Returns '' when unknown — unknown stays ELIGIBLE, the
  // exclusion is only for calls the extractor affirmatively classified as
  // not-this-customer's-business.
  extractedCallType(raw) {
    try {
      const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
      return String(obj?.call_type || '').trim().toLowerCase();
    } catch { return ''; }
  }

  // A call is excluded from grounding on ANY affirmative not-a-real-
  // conversation signal, because the processor persists them inconsistently
  // (Codex P2 rounds 2-3): the spam skip path stamps processing_status='spam'
  // + ai_extraction.is_spam WITHOUT call_outcome (and call_type may be
  // missing/invalid there), while other paths only set call_type. is_lead is
  // NOT a signal — existing customers' real calls are all is_lead=false.
  isExcludedCall(row) {
    if (String(row?.processing_status || '').trim().toLowerCase() === 'spam') return true;
    if (EXCLUDED_CALL_TYPES.has(this.extractedCallType(row?.ai_extraction))) return true;
    // Valid V2 verdicts count (Codex r8) — legacy signals may be silent.
    if (String(row?.v2_extraction_status || '') === 'valid') {
      try {
        const enriched = typeof row.ai_extraction_enriched === 'string' ? JSON.parse(row.ai_extraction_enriched) : row.ai_extraction_enriched;
        if (EXCLUDED_V2_NATURES.has(String(enriched?.call_nature || '').trim().toLowerCase())) return true;
      } catch { /* malformed enriched → fall through to legacy signals */ }
    }
    try {
      const obj = typeof row?.ai_extraction === 'string' ? JSON.parse(row.ai_extraction) : row?.ai_extraction;
      return obj?.is_spam === true;
    } catch { return false; }
  }

  // Calendar day 'YYYY-MM-DD' of a Postgres DATE value — see the module-level
  // calendarDay() this delegates to (kept as an instance method too since
  // every existing call site reads it off `this`).
  calendarDay(value) {
    return calendarDay(value);
  }

  // 'M/D/YYYY' label for a DATE column in the one-line summary. Built from
  // calendarDay, never new Date(value).toLocaleDateString(..., ET): on a UTC
  // host pg's local-midnight Date is 00:00Z, which ET renders as the day
  // before (a Thu Oct 1 visit read "Next: ... 9/30/2026").
  summaryDay(value) {
    const day = this.calendarDay(value);
    if (!day) return '';
    const [y, m, d] = day.split('-').map(Number);
    return `${m}/${d}/${y}`;
  }

  // The arrival window lives in window_start (Postgres `time`, ET wall-clock
  // strings like '13:00:00') on nearly every row — booking and admin-schedule
  // both write it, while window_display is set by only a few legacy paths
  // (1 of 545 upcoming in prod). The CUSTOMER-FACING window is ALWAYS
  // window_start + 2 hours (owner directive; see utils/sms-time-format.js) —
  // window_end is the internal job-duration block that drives scheduling and
  // must never be quoted to a customer. Everything this context feeds is a
  // customer-facing SMS surface, so derive start+2h here; time_window
  // ('morning'/'afternoon') is the coarse fallback.
  deriveWindow(s) {
    // window_start derivation comes FIRST (Codex P2): some writers (e.g. the
    // call processor's phone-booking path) set window_display to a bare start
    // time like '9:00 AM' alongside window_start — letting a display string
    // short-circuit would quote a point time instead of the required 2-hour
    // window. window_display only speaks when there is no derivable start.
    const range = arrivalWindowRange((s.window_start || '').toString());
    if (range) {
      const [rs, re] = range.split('-');
      return `${this.formatClockTime(rs)}–${this.formatClockTime(re)}`;
    }
    const display = (s.window_display || '').toString().trim();
    if (display) return display;
    const tw = (s.time_window || '').toString().trim();
    if (tw) return tw.charAt(0).toUpperCase() + tw.slice(1);
    return null;
  }

  // 'HH:MM:SS' (already ET wall clock, no tz) → '1:00 PM'. Returns null on a
  // shape it can't parse so deriveWindow falls through rather than guessing.
  formatClockTime(t) {
    const m = /^(\d{1,2}):(\d{2})/.exec((t || '').toString());
    if (!m) return null;
    let h = parseInt(m[1], 10);
    if (Number.isNaN(h)) return null;
    const ampm = h >= 12 ? 'PM' : 'AM';
    h = h % 12 || 12;
    return `${h}:${m[2]} ${ampm}`;
  }

  buildSummary(c, flags, lastSvc, upcoming, balance, billingLane) {
    // No rate amount here (Codex r3 + the per-application display rule):
    // monthly_rate is an internal figure, not customer billing copy — with
    // amount-bearing drafts now sendable, "($X/mo)" in the summary would let
    // a per-application customer be quoted a monthly price.
    let s = `${c.first_name} ${c.last_name} | ${c.waveguard_tier || 'No tier'} | ${c.pipeline_stage}`;
    // …but the LANE itself must travel, or a genuine monthly member can never
    // be told their real price (codex #3128 r6). This summary IS the managed
    // agent's context snapshot, so the fact has to live here to reach it.
    // Recomputed when absent so a direct buildSummary caller still fails
    // closed to "not stated" rather than dropping the fact entirely.
    const lane = billingLane || resolveBillingLaneFacts(c);
    // shortLabel, never the raw mode (codex #3128 r9): this string IS the
    // managed agent's context snapshot, and `per_visit` spelled out would put
    // the one unit the house voice forbids into authoritative grounding.
    s += ` | Billing lane: ${lane.shortLabel
      ? `${lane.shortLabel}${lane.explicit ? '' : ' (inferred)'}`
      : 'not stated — no monthly amount'}`;
    // The monthly lane is the one case where a plan price may be spoken, so
    // the amount has to travel WITH it — the house voice forbids computing or
    // inventing figures, so "state it plainly" without the number just
    // produces a deferral (codex #3128 r9). The amount comes from the priced
    // dues fact, NEVER from c.monthly_rate: the raw rate is the base, and a
    // confirmed-credit card on file is charged that base plus the surcharge
    // (codex #3141 r1). No priced fact (sync caller, unpriced row) = no
    // amount in the snapshot at all.
    const dues = lane.monthlyBilled ? lane.monthlyDues : null;
    if (dues) {
      // The dues amount travels; the exact charge total does NOT (see
      // DUES_NO_COLLECTION_SHORT — this string outlives the account state it
      // describes). The REASON travels with the amount, or this snapshot says
      // "monthly membership, $98.50" about an account nothing is collecting
      // from (codex #3141 r3).
      const why = DUES_NO_COLLECTION_SHORT[dues.basis]
        || (dues.basis === 'no_surcharge' ? null : 'collection state unconfirmed');
      s += ` ($${dues.base.toFixed(2)}/mo dues${why ? ` — ${why}` : ''})`;
    }
    if (lastSvc) s += ` | Last: ${lastSvc.service_type} ${this.summaryDay(lastSvc.service_date)}`;
    if (upcoming.length) s += ` | Next: ${upcoming[0].service_type} ${this.summaryDay(upcoming[0].scheduled_date)}`;
    if (balance > 0) s += ` | ⚠️ $${balance.toFixed(2)} overdue`;
    if (flags.some(f => f.type === 'open_complaint')) s += ` | ⚠️ Open complaint`;
    if (flags.some(f => f.type === 'cancel_save_active')) s += ` | 🚨 Cancel save active`;
    return s;
  }

  async getCompliance(customerId) {
    try {
      const LimitChecker = require('./application-limits');
      return await LimitChecker.getPropertyComplianceStatus(customerId);
    } catch { return null; }
  }
}

module.exports = new ContextAggregator();
module.exports.UPCOMING_SERVICE_STATUSES = UPCOMING_SERVICE_STATUSES;
module.exports.redactAccessCodes = redactAccessCodes;
module.exports.COMBINATION_NOUN = COMBINATION_NOUN;
module.exports.lawnOverall = lawnOverall;
module.exports.customerSafeVisitNotes = customerSafeVisitNotes;
module.exports.loadLatestVisitFindings = loadLatestVisitFindings;
module.exports.resolveBillingLaneFacts = resolveBillingLaneFacts;
module.exports.resolveMonthlyDuesFact = resolveMonthlyDuesFact;
module.exports.resolveDuesCollectionState = resolveDuesCollectionState;
module.exports.authorizedDuesCents = authorizedDuesCents;
module.exports.resolveAnnualCoverageState = resolveAnnualCoverageState;
module.exports.resolveLiveEtaFact = resolveLiveEtaFact;
module.exports.resolveLiveEtaMinutesUncached = resolveLiveEtaMinutesUncached;
module.exports.liveEtaDestination = liveEtaDestination;
module.exports.liveEtaDedupeKey = liveEtaDedupeKey;
module.exports.liveEtaEligible = liveEtaEligible;
module.exports.loadRouteStatusFacts = loadRouteStatusFacts;
module.exports._resetLiveEtaMemoForTests = _resetLiveEtaMemoForTests;
module.exports.perVisitLiveEtas = perVisitLiveEtas;
module.exports.buildLiveEtaGroups = buildLiveEtaGroups;
module.exports.mergeLiveUpcoming = mergeLiveUpcoming;
module.exports.loadUpcomingServices = loadUpcomingServices;
module.exports.seriesKeyOfRow = seriesKeyOfRow;
module.exports.stampSeriesExclusive = stampSeriesExclusive;
module.exports._liveEtaMemoSizeForTests = _liveEtaMemoSizeForTests;
