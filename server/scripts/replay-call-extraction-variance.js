#!/usr/bin/env node
/**
 * Read-only replay of historical call transcripts through the current v2
 * extractor, with variance reporting against the stored legacy extraction and
 * any prior stored v2 shadow extraction.
 *
 * This does not write to call_log, customers, leads, scheduled_services,
 * route_decisions, triage_items, or customer_field_candidates.
 *
 * Usage:
 *   node server/scripts/replay-call-extraction-variance.js --limit=10 --days=30
 *   node server/scripts/replay-call-extraction-variance.js --limit=3 --retranscribe
 *   node server/scripts/replay-call-extraction-variance.js --ids=<call_id>,<call_id> --include-values
 *   node server/scripts/replay-call-extraction-variance.js --limit=25 --jsonl
 */

const fs = require('fs');
const path = require('path');

require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });

const { normalizeStreetLine } = require('../utils/address-normalizer');
const { parseETDateTime } = require('../utils/datetime-et');

const DEFAULT_LIMIT = 10;
const DEFAULT_DAYS = 30;
const DEFAULT_MIN_TRANSCRIPT_CHARS = 200;

const FIELD_GROUPS = {
  high: [
    'appointment_confirmed',
    'preferred_date_time',
    'proposed_start_at',
    'agent_committed_booking',
    // The reschedule agreement and the appointment it moves (schema 1.16.0)
    // decide whether the applier moves a visit, and which one.
    'caller_accepted_slot',
    'moved_appointment_date',
    // The agreed slot's and moved appointment's verbatim words (schema
    // 1.17.0) are what the reschedule applier checks against the evidence
    // quotes, so a model that drifts on either must show in the replay.
    'agreed_slot_words',
    'moved_appointment_words',
    // The language judgements (schema 1.20.0) the applier only verifies: a
    // model that drifts on any of them must show in the replay.
    'definite_commitment',
    'relative_date_used',
    'moved_appointment_relative_date_used',
    // The commercial dictated booking judgements (schema 1.21.0) the path
    // only verifies.
    'price_offered_by_staff',
    'price_accepted_by_caller',
    'price_is_final',
    'price_discussed',
    'staff_accepted_proposed_slot',
    'selected_day_words',
    // Whole-building occupancy (schema 1.23.0): decides whether a business
    // address with no unit is held for the unit ask, so drift must show.
    'whole_building_occupancy',
    'whole_building_occupancy_final',
    // On-site flags (schema 1.22.0): they decide whether a spouse/buyer/tenant/
    // family member is sent the recipient opt-in ask, so drift must show.
    'secondary_wants_appointment_texts',
    'secondary_on_site',
    // Same inputs for EVERY entry of secondary_contacts[] (order-stable signature,
    // keyed on each contact's phone identity).
    'secondary_contacts_consent_signature',
    'is_spam',
    'is_voicemail',
    'matched_service',
    'requested_service',
    'address_line1',
    'zip',
  ],
  medium: [
    'first_name',
    'last_name',
    'phone',
    'email',
    'city',
    // Property-role classification (schema 1.9.0) — flat keys via
    // extraction-compat.flatView; drives the property_role_confirm review
    // card, so replay variance here is office-visible.
    'service_address_occupancy',
    'service_address_is_primary_residence',
    // Caller-stated unit bedroom count (schema 1.10.0) — a bedroom-band
    // pricing basis, so a model that hears "one-bedroom" differently
    // changes the quote.
    'bedroom_count',
    // Derived signature over additional_properties[] role fields (occupancy
    // + is_primary_residence per entry) — the nested values flatView keeps
    // as an array, compared as one order-insensitive string (codex #3418 r3).
    'additional_property_roles',
    // service_request.price (schema 1.12.0) — ANY price stated on the call,
    // accepted or not, a range, unit, tier, or prepay term. Without these
    // here, a v8 extractor that drops or changes an unaccepted/ranged/tiered
    // price could regress the price-capture feature while the weekly
    // replay/model bake-off stayed green (codex #4707 P1).
    'price_amount_usd',
    'price_amount_max_usd',
    'price_unit',
    'price_accepted',
    // caller_response (schema 1.13.0, #4707 follow-up) — the explicit signal
    // accepted is derived from. An enum string; normalizeField needs no
    // special case, the default normalizeString comparison is fine.
    'price_caller_response',
    'price_prepay_term',
    'price_tier_mentioned',
    'price_stated_by',
    'price_has_evidence',
    // prices[] count (schema 1.13.0, #4707 follow-up) — a v9 extractor that
    // starts dropping every price but the primary one into `price` (instead
    // of also listing them in `prices`) should show up here.
    'price_count',
    // prices[] content signature (codex #4722 r1 P1) — price_count alone
    // collapses two extractions that both return 2 prices but disagree on
    // the SECONDARY entry's contents (e.g. its unit). A plain deterministic
    // string; normalizeField needs no special case.
    'prices_signature',
    // caller_id_disclaimed / phone_note (schema 1.14.0) — feeds the
    // deterministic callback_number_needed triage flag and the confirmation/
    // reminder SMS hold; a model that stops catching the disclaim (or starts
    // hallucinating one) must show up here, not just in a triage-flag count.
    'caller_id_disclaimed',
    'phone_note',
    // The plan the caller chose for a recurring plan (schema 1.29.0): drift must show.
    'billing_choice',
    // The caller's answer to an estimate Waves already sent (schema 1.31.0): drift must show.
    'estimate_response',
    // Household safety notes the caller stated (schema 1.30.0): children or elderly at the
    // home, areas not to spray, a chemical sensitivity. They file onto the technician's visit
    // brief, so an extractor that drops, invents or rewrites one must show in the replay.
    'household_children_or_elderly',
    'no_spray_areas',
    'chemical_sensitivity_note',
    // ani_cannot_text / text_phone (schema 1.25.0) — decide which number a
    // call's texts go to (new customer phone, the swap card, the booking-link
    // text); a model that drifts on them must show up here.
    'ani_cannot_text',
    'text_phone',
    // sms_declined (schema 1.19.0, codex P1 on #5292) — the dedicated
    // explicit-SMS-refusal field the booking-link staging check reads
    // (call-booking-link-text.js). A model that stops catching (or starts
    // hallucinating) a refusal must show up here, not just as a silent
    // change in who gets texted.
    'sms_declined',
  ],
  low: [
    'lead_quality',
    'sentiment',
  ],
};

const FIELD_SEVERITY = Object.entries(FIELD_GROUPS).reduce((acc, [severity, fields]) => {
  for (const field of fields) acc[field] = severity;
  return acc;
}, {});

const COMPARED_FIELDS = Object.keys(FIELD_SEVERITY);
const EXPECTATION_KEYS = new Set([
  'current_status',
  'current_scheduling_status',
  'current_schedule_date',
  'current_schedule_window_start',
  'current_would_auto_route',
  'current_block_reasons_subset_of',
  'legacy_scheduled_created',
  'route_changed_vs_legacy_schedule',
  'appointment_candidate_changed_vs_legacy',
  'prior_v2_route_changed',
  'current_flags_include',
  'current_flags_exclude',
  'current_call_nature_in',
  'current_recommended_disposition_in',
  'current_callback_asked',
  'legacy_schedule_variance_fields',
]);

// Per-field answer key. A fixture case's `gold` block maps these keys to the
// reviewer-confirmed value (a scalar, or an array meaning "any of these").
// Every key is an enum/boolean/date read off the CURRENT v2 extraction — never
// a name, phone, email, or address — so the committed fixture stays PII-free.
// `high` fields are routing-critical: a miss fails the weekly run like any
// other fixture expectation. `medium`/`low` misses only lower the reported
// accuracy, so the answer key can grow without turning the cron into noise.
// Each field declares its value domain (`kind`) so a mistyped gold label — a
// boolean written as "false", an enum typo like "newlead" — is rejected as a
// fixture error instead of becoming a permanent (possibly run-failing) miss.
// Enum domains are read from the extraction model-output schema, never
// retyped, so the answer key cannot drift from what the model may emit.
const MODEL_OUTPUT_SCHEMA = require('../schemas/call-extraction.model-output.schema.json');

function schemaEnum(...propertyPath) {
  let node = MODEL_OUTPUT_SCHEMA;
  for (const key of propertyPath) {
    node = node?.properties?.[key];
    if (!node) throw new Error(`GOLD_FIELDS schema enum missing: ${propertyPath.join('.')}`);
  }
  if (!Array.isArray(node.enum)) throw new Error(`GOLD_FIELDS schema path is not an enum: ${propertyPath.join('.')}`);
  return new Set(node.enum.filter((value) => typeof value === 'string'));
}

const GOLD_FIELDS = {
  is_voicemail: { severity: 'high', kind: 'boolean', read: (x) => x?.meta?.is_voicemail },
  is_spam: { severity: 'high', kind: 'boolean', read: (x) => x?.meta?.is_spam },
  call_nature: { severity: 'high', kind: schemaEnum('call_nature'), read: (x) => x?.call_nature },
  scheduling_status: { severity: 'high', kind: schemaEnum('scheduling', 'status'), read: (x) => x?.scheduling?.status },
  // Nullable-by-schema booleans read as `=== true`: the pipeline (routing,
  // flatView) treats null/omitted as "no commitment"/"not promised", so a
  // valid null must satisfy a gold `false`, never score as a miss.
  agent_committed_booking: { severity: 'high', kind: 'boolean', read: (x) => x?.scheduling?.agent_committed_booking === true },
  schedule_date: { severity: 'high', kind: 'date', read: (x, schedule) => schedule?.scheduled_date },
  schedule_window_start: { severity: 'high', kind: 'time', read: (x, schedule) => schedule?.window_start, normalize: normalizeTime },
  quote_promised: { severity: 'high', kind: 'boolean', read: (x) => x?.service_request?.quote_promised === true },
  recommended_disposition: { severity: 'medium', kind: schemaEnum('recommended_disposition'), read: (x) => x?.recommended_disposition },
  primary_service_category: { severity: 'medium', kind: schemaEnum('service_request', 'primary_service_category'), read: (x) => x?.service_request?.primary_service_category },
  service_intent: { severity: 'medium', kind: schemaEnum('service_request', 'service_intent'), read: (x) => x?.service_request?.service_intent },
  urgency: { severity: 'medium', kind: schemaEnum('service_request', 'urgency'), read: (x) => x?.service_request?.urgency },
  property_type: { severity: 'medium', kind: schemaEnum('property', 'property_type'), read: (x) => x?.property?.property_type },
  customer_history_status: { severity: 'medium', kind: schemaEnum('customer_history', 'status'), read: (x) => x?.customer_history?.status },
  lead_quality: { severity: 'low', kind: schemaEnum('sentiment_and_lead', 'lead_quality'), read: (x) => x?.sentiment_and_lead?.lead_quality },
  language: { severity: 'low', kind: schemaEnum('language'), read: (x) => x?.language },
};
const GOLD_FIELD_NAMES = Object.keys(GOLD_FIELDS);

// Real values, not just shapes: 2026-99-99 or 29:75 would otherwise pass the
// fixture test and become a permanent high-severity weekly failure.
function isRealCalendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function isRealWallClockTime(value) {
  if (typeof value !== 'string' || !/^\d{1,2}:\d{2}$/.test(value)) return false;
  const [hours, minutes] = value.split(':').map(Number);
  return hours <= 23 && minutes <= 59;
}

// A single gold label value is valid only inside its field's domain.
function isValidGoldValue(field, value) {
  const kind = GOLD_FIELDS[field]?.kind;
  if (!kind) return false;
  if (kind === 'boolean') return typeof value === 'boolean';
  if (kind === 'date') return isRealCalendarDate(value);
  if (kind === 'time') return isRealWallClockTime(value);
  return typeof value === 'string' && kind.has(value);
}

function parseArgs(argv = process.argv.slice(2)) {
  const opts = {
    limit: DEFAULT_LIMIT,
    days: DEFAULT_DAYS,
    minTranscriptChars: DEFAULT_MIN_TRANSCRIPT_CHARS,
    statuses: ['processed'],
    ids: [],
    explicitIds: false,
    fixturePath: null,
    retranscribe: false,
    onlyAppointmentCandidates: false,
    includeValues: false,
    jsonl: false,
    help: false,
  };

  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
      continue;
    }
    if (!arg.startsWith('--')) {
      throw new Error(`Unknown positional argument: ${arg}`);
    }
    const [rawKey, ...rawValueParts] = arg.slice(2).split('=');
    const value = rawValueParts.length ? rawValueParts.join('=') : 'true';
    switch (rawKey) {
      case 'limit':
        opts.limit = clampInt(value, 1, 100, DEFAULT_LIMIT);
        break;
      case 'days':
        opts.days = clampInt(value, 1, 3650, DEFAULT_DAYS);
        break;
      case 'min-transcript-chars':
        opts.minTranscriptChars = clampInt(value, 0, 100000, DEFAULT_MIN_TRANSCRIPT_CHARS);
        break;
      case 'status':
      case 'statuses':
        opts.statuses = splitCsv(value);
        break;
      case 'ids':
        opts.ids = splitCsv(value);
        opts.explicitIds = true;
        break;
      case 'fixture':
        opts.fixturePath = value;
        break;
      case 'retranscribe':
        opts.retranscribe = parseBool(value);
        break;
      case 'only-appointment-candidates':
        opts.onlyAppointmentCandidates = parseBool(value);
        break;
      case 'include-values':
        opts.includeValues = parseBool(value);
        break;
      case 'jsonl':
        opts.jsonl = parseBool(value);
        break;
      default:
        throw new Error(`Unknown option: --${rawKey}`);
    }
  }

  return opts;
}

function usage() {
  return [
    'Read-only replay of stored call transcripts through the current v2 extractor.',
    '',
    'Options:',
    '  --limit=N                         Calls to replay. Default: 10, max: 100.',
    '  --days=N                          Lookback window when --ids is omitted. Default: 30.',
    '  --status=a,b                      call_log.processing_status filter. Default: processed. Use all to disable.',
    '  --ids=id1,id2                     Replay exact call_log ids; bypasses days/status filters.',
    '  --fixture=path                    Load reviewed call ids and expectations from a JSON fixture.',
    '  --min-transcript-chars=N          Minimum transcript length. Default: 200.',
    '  --retranscribe                    Download recording and re-run current transcription before extraction.',
    '  --only-appointment-candidates     Only replay calls whose stored legacy extraction looked appointment-like.',
    '  --include-values                  Include old/new extracted values. May print PII.',
    '  --jsonl                           Print one JSON object per call plus a final summary row.',
    '',
    'Examples:',
    '  node server/scripts/replay-call-extraction-variance.js --limit=10 --days=30',
    '  node server/scripts/replay-call-extraction-variance.js --limit=3 --days=30 --retranscribe',
    '  node server/scripts/replay-call-extraction-variance.js --fixture=server/fixtures/call-extraction-eval/reviewed-calls.json --jsonl',
    '  node server/scripts/replay-call-extraction-variance.js --limit=25 --status=processed,customer_creation_failed --jsonl',
    '  node server/scripts/replay-call-extraction-variance.js --ids=<call_id>,<call_id> --include-values',
  ].join('\n');
}

function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function splitCsv(value) {
  return String(value || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseBool(value) {
  if (value === true) return true;
  return !/^(false|0|no|off)$/i.test(String(value || 'true'));
}

function parseJson(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch (_err) {
    return fallback;
  }
}

function loadReplayFixture(fixturePath) {
  if (!fixturePath) return null;
  const resolvedPath = path.isAbsolute(fixturePath)
    ? fixturePath
    : path.resolve(process.cwd(), fixturePath);
  const document = JSON.parse(fs.readFileSync(resolvedPath, 'utf8'));
  if (!Array.isArray(document.cases)) {
    throw new Error(`Replay fixture ${fixturePath} must contain a cases array`);
  }
  if (document.cases.length === 0) {
    throw new Error(`Replay fixture ${fixturePath} must contain at least one reviewed case`);
  }

  const seenCallIds = new Set();
  const cases = document.cases.map((item, index) => {
    const callId = item.call_log_id || item.callId;
    if (!callId) throw new Error(`Replay fixture ${fixturePath} case ${index + 1} is missing call_log_id`);
    if (seenCallIds.has(callId)) {
      throw new Error(`Replay fixture ${fixturePath} contains duplicate call_log_id ${callId}`);
    }
    seenCallIds.add(callId);
    return { ...item, call_log_id: callId };
  });
  return {
    path: resolvedPath,
    document,
    cases,
    byCallId: new Map(cases.map((item) => [item.call_log_id, item])),
  };
}

function validateExplicitFixtureIds(fixture, ids) {
  const fixtureLabel = fixture?.path || 'fixture';
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new Error(`Replay fixture ${fixtureLabel} explicit --ids must include at least one fixture call_log_id`);
  }

  const byCallId = fixture.byCallId || new Map((fixture.cases || []).map((item) => [item.call_log_id, item]));
  const missingIds = ids.filter((id) => !byCallId.has(id));
  if (missingIds.length) {
    throw new Error(`Replay fixture ${fixtureLabel} does not contain explicit --ids: ${missingIds.join(', ')}`);
  }
}

function applyFixtureReplayOptions(options, fixture) {
  if (!fixture) return null;

  if (options.explicitIds) {
    validateExplicitFixtureIds(fixture, options.ids);
    options.limit = Math.max(options.limit, options.ids.length);
    return [...options.ids];
  }

  options.ids = fixture.cases.map((item) => item.call_log_id);
  options.limit = Math.max(options.limit, options.ids.length);
  return null;
}

function normalizeString(value) {
  if (value === null || value === undefined) return null;
  const s = String(value).trim().replace(/\s+/g, ' ');
  return s ? s.toLowerCase() : null;
}

function normalizePhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : null;
}

function normalizeBool(value) {
  if (value === null || value === undefined || value === '') return null;
  if (value === true || value === false) return value;
  const s = String(value).trim().toLowerCase();
  if (['true', 'yes', '1'].includes(s)) return true;
  if (['false', 'no', '0'].includes(s)) return false;
  return null;
}

function normalizeDateTime(value) {
  if (!value) return null;
  const d = new Date(value);
  if (!isNaN(d.getTime())) return d.toISOString().slice(0, 16);
  return normalizeString(value);
}

function normalizeTime(value) {
  if (!value) return null;
  const s = String(value).trim();
  const match = s.match(/^(\d{1,2}):(\d{2})/);
  if (match) return `${String(Number(match[1])).padStart(2, '0')}:${match[2]}`;
  return normalizeString(s);
}

// agreed_slot_words is an object ({ day, hour, period }), not a scalar, so
// it needs its own signature — the default normalizeString(value) below
// would stringify it as "[object Object]" and never surface a real drift.
function normalizeAgreedSlotWords(value) {
  if (!value || typeof value !== 'object') return null;
  const day = normalizeString(value.day);
  const hour = normalizeString(value.hour);
  const period = normalizeString(value.period);
  if (!hour) return null;
  return `${day || ''}|${hour}|${period || ''}`;
}

// Field-specific normalizers (wrapped so the lookups resolve at call time).
const FIELD_NORMALIZERS = {
  agreed_slot_words: (v) => normalizeAgreedSlotWords(v),
  address_line1: (v) => normalizeString(normalizeStreetLine(v)),
  phone: (v) => normalizePhone(v),
  email: (v) => normalizeString(v),
  preferred_date_time: (v) => normalizeDateTime(v),
  proposed_start_at: (v) => normalizeDateTime(v),
  // Absent and '' both mean "no other parties" — collapse so pre-1.22 rows don't read as drift.
  secondary_contacts_consent_signature: (v) => normalizeString(v) || '',
};
// Booleans compared as they are, null kept distinct from false:
//   - price_accepted is a tri-state (true/false/null): unlike
//     agent_committed_booking, null is NOT collapsed into false — "acceptance
//     never at issue" is a distinct state from "the caller declined".
//   - caller_id_disclaimed is the same tri-state shape as price_accepted — the
//     schema never sets it false (see call-extraction.model-output.schema.json),
//     so null (not addressed) must stay distinct from a hypothetical false.
//   - sms_declined (schema 1.19.0) is the same tri-state shape — null (never
//     judged, including every pre-1.19 row) must stay distinct from an
//     explicit false, which the booking-link staging check treats very
//     differently (null fails closed; false does not block).
const BOOL_FIELDS = new Set([
  'appointment_confirmed', 'is_spam', 'is_voicemail', 'price_accepted', 'caller_id_disclaimed', 'ani_cannot_text',
  'sms_declined', 'definite_commitment', 'relative_date_used', 'moved_appointment_relative_date_used',
  'price_offered_by_staff', 'price_accepted_by_caller', 'price_is_final', 'price_discussed', 'staff_accepted_proposed_slot',
]);
// agent_committed_booking postdates every legacy extraction: absent/null
// means "not committed", identical to false — collapse them so replays
// don't report a spurious high-severity delta on every pre-1.8.0 row
// (codex P2). A genuine true↔false disagreement still surfaces.
const COLLAPSED_BOOL_FIELDS = new Set(['agent_committed_booking', 'caller_accepted_slot', 'secondary_wants_appointment_texts', 'secondary_on_site', 'whole_building_occupancy', 'whole_building_occupancy_final']);

function normalizeField(field, value) {
  if (Object.hasOwn(FIELD_NORMALIZERS, field)) return FIELD_NORMALIZERS[field](value);
  if (BOOL_FIELDS.has(field)) return normalizeBool(value);
  if (COLLAPSED_BOOL_FIELDS.has(field)) return normalizeBool(value) === true;
  return normalizeString(value);
}

function normalizeExpectedArray(value) {
  return Array.isArray(value) ? value.filter(Boolean) : [];
}

function isStringArray(value) {
  return Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string' && item.trim());
}

// The answer-key view of one extraction: every GOLD_FIELDS value, redacted by
// construction (enums/booleans/dates only). Emitted on every replay result so
// the weekly JSONL doubles as the candidate sheet for labeling new cases.
function goldFieldValues(extraction, currentSchedule = {}) {
  const values = {};
  for (const field of GOLD_FIELD_NAMES) {
    const raw = GOLD_FIELDS[field].read(extraction, currentSchedule);
    values[field] = raw === undefined ? null : raw;
  }
  return values;
}

function describeGoldDomain(field) {
  const kind = GOLD_FIELDS[field]?.kind;
  if (typeof kind === 'string') return kind;
  return kind ? [...kind].sort().join('|') : 'unknown field';
}

function normalizeGoldValue(field, value) {
  if (value === null || value === undefined || value === '') return null;
  const normalize = GOLD_FIELDS[field]?.normalize;
  if (normalize) return normalize(value);
  if (typeof value === 'boolean') return value;
  return String(value).trim().toLowerCase();
}


// Scores a case's `gold` block against result.current.fields. Returns
// { scored, unscored, misses } where misses carry severity so the caller can
// decide which ones fail the run. Unscored = the run produced no extraction to
// grade (replay error / invalid shape) — the replay-error path already fails
// those, so they stay out of the accuracy denominator rather than double-count.
function evaluateGoldLabels(result, gold) {
  const scored = [];
  const unscored = [];
  const misses = [];
  const fixtureErrors = [];
  if (gold === undefined) return { scored, unscored, misses, fixtureErrors };
  if (!gold || typeof gold !== 'object' || Array.isArray(gold)) {
    fixtureErrors.push({ name: 'fixture_error:invalid_gold', actual: gold, expected: 'object of GOLD_FIELDS keys' });
    return { scored, unscored, misses, fixtureErrors };
  }
  const fields = result?.current?.status === 'valid' && result.current.fields ? result.current.fields : null;
  for (const [field, expected] of Object.entries(gold)) {
    if (!GOLD_FIELDS[field]) {
      fixtureErrors.push({ name: `fixture_error:unknown_gold_field:${field}`, actual: field, expected: GOLD_FIELD_NAMES });
      continue;
    }
    const accepted = Array.isArray(expected) ? expected : [expected];
    if (!accepted.length || !accepted.every((value) => isValidGoldValue(field, value))) {
      fixtureErrors.push({ name: `fixture_error:invalid_gold_value:${field}`, actual: expected, expected: `value(s) in the ${field} domain (${describeGoldDomain(field)})` });
      continue;
    }
    const severity = GOLD_FIELDS[field].severity;
    if (!fields) {
      unscored.push({ field, severity, expected });
      continue;
    }
    const actual = fields[field];
    const actualNormalized = normalizeGoldValue(field, actual);
    const correct = actualNormalized !== null
      && accepted.some((value) => normalizeGoldValue(field, value) === actualNormalized);
    const entry = { field, severity, expected, actual: actual ?? null, correct };
    scored.push(entry);
    if (!correct) misses.push(entry);
  }
  return { scored, unscored, misses, fixtureErrors };
}

function evaluateFixtureExpectation(result, fixtureCase, context = {}) {
  const expect = fixtureCase?.expect;
  const currentSchedule = context.currentSchedule || {};

  const failures = [];
  const checks = [];
  const check = (name, passed, actual, expected) => {
    checks.push(name);
    if (!passed) failures.push({ name, actual, expected });
  };
  const fixtureError = (name, actual, expected) => {
    failures.push({ name: `fixture_error:${name}`, actual, expected });
  };

  if (!expect || typeof expect !== 'object' || Array.isArray(expect)) {
    fixtureError('invalid_expect', expect, 'object with at least one supported expectation key');
    return { status: 'fail', checked: 0, failures };
  }

  for (const key of Object.keys(expect)) {
    if (!EXPECTATION_KEYS.has(key)) fixtureError(`unknown_key:${key}`, key, [...EXPECTATION_KEYS].sort());
  }

  if (Object.prototype.hasOwnProperty.call(expect, 'current_status')) {
    if (typeof expect.current_status === 'string') {
      check('current_status', result.current.status === expect.current_status, result.current.status, expect.current_status);
    } else {
      fixtureError('invalid_current_status', expect.current_status, 'string');
    }
  }
  if (Object.prototype.hasOwnProperty.call(expect, 'current_scheduling_status')) {
    if (typeof expect.current_scheduling_status === 'string') {
      check(
        'current_scheduling_status',
        result.current.schedulingStatus === expect.current_scheduling_status,
        result.current.schedulingStatus,
        expect.current_scheduling_status
      );
    } else {
      fixtureError('invalid_current_scheduling_status', expect.current_scheduling_status, 'string');
    }
  }
  if (Object.prototype.hasOwnProperty.call(expect, 'current_schedule_date')) {
    if (typeof expect.current_schedule_date === 'string') {
      check(
        'current_schedule_date',
        currentSchedule.scheduled_date === expect.current_schedule_date,
        currentSchedule.scheduled_date || null,
        expect.current_schedule_date
      );
    } else {
      fixtureError('invalid_current_schedule_date', expect.current_schedule_date, 'string');
    }
  }
  if (Object.prototype.hasOwnProperty.call(expect, 'current_schedule_window_start')) {
    if (typeof expect.current_schedule_window_start === 'string') {
      check(
        'current_schedule_window_start',
        normalizeTime(currentSchedule.window_start) === normalizeTime(expect.current_schedule_window_start),
        currentSchedule.window_start || null,
        expect.current_schedule_window_start
      );
    } else {
      fixtureError('invalid_current_schedule_window_start', expect.current_schedule_window_start, 'string');
    }
  }
  if (Object.prototype.hasOwnProperty.call(expect, 'current_would_auto_route')) {
    if (typeof expect.current_would_auto_route === 'boolean') {
      check(
        'current_would_auto_route',
        result.current.wouldAutoRoute === expect.current_would_auto_route,
        result.current.wouldAutoRoute,
        expect.current_would_auto_route
      );
    } else {
      fixtureError('invalid_current_would_auto_route', expect.current_would_auto_route, 'boolean');
    }
  }
  if (Object.prototype.hasOwnProperty.call(expect, 'current_block_reasons_subset_of')) {
    if (isStringArray(expect.current_block_reasons_subset_of)) {
      // Passes when the call auto-routes, or when everything holding it back
      // is in the allowed list. Replay structurally cannot reproduce two prod
      // holds — a stored AV verdict that no longer transfers (extraction
      // wording drift) reads as address_not_validated, and consent gates
      // added after a case was reviewed can hold it — so a reviewed-good call
      // asserts "blocked by NOTHING ELSE" instead of a hard auto-route:
      // any new blocking flag or route reason still fails the case.
      // Mirrors call-routing-gates blocked_reasons: the umbrella
      // 'triage_flags' reason unwraps to the specific
      // appointmentBlockingFlags it summarizes, and ONLY then — on
      // central-gate vetoes (address_not_validated, off_hour_start) the
      // route result's appointmentBlockingFlags falls back to ALL merged
      // flags (routeForV2 `route.appointmentBlockingFlags || flags`), so
      // counting them there would treat advisory/SMS-only flags as holds
      // (pre-push codex P1).
      const allowed = new Set(normalizeExpectedArray(expect.current_block_reasons_subset_of));
      const actualHolds = [];
      if (!result.current.wouldAutoRoute) {
        const reason = result.current.routeReason;
        if (reason === 'triage_flags') {
          actualHolds.push(...(result.current.appointmentBlockingFlags || []));
        } else if (reason) {
          actualHolds.push(reason);
        }
        if (!actualHolds.length) actualHolds.push(reason || 'unknown_block_reason');
      }
      const offenders = [...new Set(actualHolds)].filter((hold) => !allowed.has(hold));
      check(
        'current_block_reasons_subset_of',
        offenders.length === 0,
        actualHolds,
        expect.current_block_reasons_subset_of
      );
    } else {
      fixtureError('invalid_current_block_reasons_subset_of', expect.current_block_reasons_subset_of, 'array');
    }
  }
  if (Object.prototype.hasOwnProperty.call(expect, 'legacy_scheduled_created')) {
    if (typeof expect.legacy_scheduled_created === 'boolean') {
      check(
        'legacy_scheduled_created',
        result.legacy.scheduledCreated === expect.legacy_scheduled_created,
        result.legacy.scheduledCreated,
        expect.legacy_scheduled_created
      );
    } else {
      fixtureError('invalid_legacy_scheduled_created', expect.legacy_scheduled_created, 'boolean');
    }
  }
  if (Object.prototype.hasOwnProperty.call(expect, 'route_changed_vs_legacy_schedule')) {
    if (typeof expect.route_changed_vs_legacy_schedule === 'boolean') {
      check(
        'route_changed_vs_legacy_schedule',
        result.variance.routeChangedVsLegacySchedule === expect.route_changed_vs_legacy_schedule,
        result.variance.routeChangedVsLegacySchedule,
        expect.route_changed_vs_legacy_schedule
      );
    } else {
      fixtureError('invalid_route_changed_vs_legacy_schedule', expect.route_changed_vs_legacy_schedule, 'boolean');
    }
  }
  if (Object.prototype.hasOwnProperty.call(expect, 'appointment_candidate_changed_vs_legacy')) {
    if (typeof expect.appointment_candidate_changed_vs_legacy === 'boolean') {
      check(
        'appointment_candidate_changed_vs_legacy',
        result.variance.appointmentCandidateChangedVsLegacy === expect.appointment_candidate_changed_vs_legacy,
        result.variance.appointmentCandidateChangedVsLegacy,
        expect.appointment_candidate_changed_vs_legacy
      );
    } else {
      fixtureError('invalid_appointment_candidate_changed_vs_legacy', expect.appointment_candidate_changed_vs_legacy, 'boolean');
    }
  }
  if (Object.prototype.hasOwnProperty.call(expect, 'prior_v2_route_changed')) {
    if (typeof expect.prior_v2_route_changed === 'boolean') {
      check(
        'prior_v2_route_changed',
        result.variance.priorV2RouteChanged === expect.prior_v2_route_changed,
        result.variance.priorV2RouteChanged,
        expect.prior_v2_route_changed
      );
    } else {
      fixtureError('invalid_prior_v2_route_changed', expect.prior_v2_route_changed, 'boolean');
    }
  }

  const flags = new Set(result.current.flags || []);
  if (Object.prototype.hasOwnProperty.call(expect, 'current_flags_include')) {
    if (isStringArray(expect.current_flags_include)) {
      for (const flag of normalizeExpectedArray(expect.current_flags_include)) {
        check(`current_flags_include:${flag}`, flags.has(flag), [...flags], flag);
      }
    } else {
      fixtureError('invalid_current_flags_include', expect.current_flags_include, 'array');
    }
  }
  if (Object.prototype.hasOwnProperty.call(expect, 'current_flags_exclude')) {
    if (isStringArray(expect.current_flags_exclude)) {
      for (const flag of normalizeExpectedArray(expect.current_flags_exclude)) {
        check(`current_flags_exclude:${flag}`, !flags.has(flag), [...flags], flag);
      }
    } else {
      fixtureError('invalid_current_flags_exclude', expect.current_flags_exclude, 'array');
    }
  }

  if (Object.prototype.hasOwnProperty.call(expect, 'current_call_nature_in')) {
    if (isStringArray(expect.current_call_nature_in)) {
      check(
        'current_call_nature_in',
        normalizeExpectedArray(expect.current_call_nature_in).includes(result.current.callNature),
        result.current.callNature,
        expect.current_call_nature_in
      );
    } else {
      fixtureError('invalid_current_call_nature_in', expect.current_call_nature_in, 'array');
    }
  }
  if (Object.prototype.hasOwnProperty.call(expect, 'current_recommended_disposition_in')) {
    if (isStringArray(expect.current_recommended_disposition_in)) {
      check(
        'current_recommended_disposition_in',
        normalizeExpectedArray(expect.current_recommended_disposition_in).includes(result.current.recommendedDisposition),
        result.current.recommendedDisposition,
        expect.current_recommended_disposition_in
      );
    } else {
      fixtureError('invalid_current_recommended_disposition_in', expect.current_recommended_disposition_in, 'array');
    }
  }
  if (Object.prototype.hasOwnProperty.call(expect, 'current_callback_asked')) {
    if (typeof expect.current_callback_asked === 'boolean') {
      check(
        'current_callback_asked',
        result.current.callbackAsked === expect.current_callback_asked,
        result.current.callbackAsked,
        expect.current_callback_asked
      );
    } else {
      fixtureError('invalid_current_callback_asked', expect.current_callback_asked, 'boolean');
    }
  }

  const legacyScheduleFields = new Set((result.variance.legacyScheduledServiceVariances || []).map((item) => item.field));
  if (Object.prototype.hasOwnProperty.call(expect, 'legacy_schedule_variance_fields')) {
    if (isStringArray(expect.legacy_schedule_variance_fields)) {
      for (const field of normalizeExpectedArray(expect.legacy_schedule_variance_fields)) {
        check(`legacy_schedule_variance_fields:${field}`, legacyScheduleFields.has(field), [...legacyScheduleFields], field);
      }
    } else {
      fixtureError('invalid_legacy_schedule_variance_fields', expect.legacy_schedule_variance_fields, 'array');
    }
  }

  if (checks.length === 0) {
    fixtureError('no_recognized_checks', Object.keys(expect), [...EXPECTATION_KEYS].sort());
  }

  // Per-field answer key. Only `high` misses fail the case; every scored
  // field feeds summary.goldAccuracy regardless of severity.
  const gold = evaluateGoldLabels(result, fixtureCase?.gold);
  failures.push(...gold.fixtureErrors);
  for (const entry of gold.scored) {
    if (entry.severity === 'high') {
      check(`gold:${entry.field}`, entry.correct, entry.actual, entry.expected);
    }
  }

  return {
    status: failures.length ? 'fail' : 'pass',
    checked: checks.length,
    failures,
    gold: {
      scored: gold.scored,
      unscored: gold.unscored,
      misses: gold.misses,
    },
  };
}

// Answer-key accuracy across a run, overall and per field. `labeled` counts
// only fields that were actually scored (a valid extraction existed); the
// unscored count is reported beside it so a run of replay errors cannot read
// as 100% accurate.
function summarizeGoldAccuracy(results) {
  const byField = {};
  let labeled = 0;
  let correct = 0;
  let unscored = 0;
  for (const result of results) {
    const gold = result.fixture?.expectation?.gold;
    if (!gold) continue;
    unscored += (gold.unscored || []).length;
    for (const entry of gold.scored || []) {
      const bucket = byField[entry.field] || (byField[entry.field] = { severity: entry.severity, labeled: 0, correct: 0, missCaseIds: [] });
      bucket.labeled += 1;
      labeled += 1;
      if (entry.correct) {
        bucket.correct += 1;
        correct += 1;
      } else {
        bucket.missCaseIds.push(result.fixture.caseId || result.callId);
      }
    }
  }
  const ratio = (num, den) => (den ? Number((num / den).toFixed(4)) : null);
  for (const bucket of Object.values(byField)) bucket.accuracy = ratio(bucket.correct, bucket.labeled);
  return {
    labeled,
    correct,
    unscored,
    accuracy: ratio(correct, labeled),
    byField,
  };
}

function valuePresence(value) {
  if (value === null || value === undefined || value === '') return 'missing';
  if (Array.isArray(value) && value.length === 0) return 'missing';
  return 'present';
}

function valueForReport(value, includeValues) {
  return includeValues ? value : valuePresence(value);
}

function transcriptLabelCounts(transcript) {
  const text = String(transcript || '');
  return {
    agent: (text.match(/(^|\n)\s*Agent\s*:/gi) || []).length,
    caller: (text.match(/(^|\n)\s*Caller\s*:/gi) || []).length,
  };
}

function transcriptTokenSet(transcript) {
  return new Set(
    String(transcript || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .split(/\s+/)
      .filter((token) => token.length >= 2)
  );
}

function transcriptDeltaMetrics(storedTranscript, replayTranscript) {
  const stored = String(storedTranscript || '');
  const replay = String(replayTranscript || '');
  const storedTokens = transcriptTokenSet(stored);
  const replayTokens = transcriptTokenSet(replay);
  const intersection = [...storedTokens].filter((token) => replayTokens.has(token)).length;
  const union = new Set([...storedTokens, ...replayTokens]).size;
  const charDelta = replay.length - stored.length;
  return {
    storedChars: stored.length,
    replayChars: replay.length,
    charDelta,
    charDeltaPct: stored.length ? Number((charDelta / stored.length).toFixed(3)) : null,
    tokenJaccard: union ? Number((intersection / union).toFixed(3)) : null,
    storedLabels: transcriptLabelCounts(stored),
    replayLabels: transcriptLabelCounts(replay),
  };
}

// Order-insensitive signature of the per-entry role classification on
// additional_properties — street|occupancy|primary-flag per entry. Lets the
// variance compare treat the nested array like a scalar field.
function additionalPropertyRolesSignature(flat) {
  const entries = Array.isArray(flat?.additional_properties) ? flat.additional_properties : [];
  const parts = entries
    .map((e) => [
      String(e?.address_line1 || '').toLowerCase().trim(),
      String(e?.address_line2 || '').toLowerCase().trim(),
      String(e?.city || '').toLowerCase().trim(),
      String(e?.zip || '').trim(),
      e?.occupancy || '',
      e?.is_primary_residence === true ? 'primary' : (e?.is_primary_residence === false ? 'not_primary' : ''),
    ].join('|'))
    .filter((sig) => sig !== '|||||')
    .sort();
  return parts.length ? parts.join(';') : null;
}

function compareFlatFields(oldFlat, currentFlat, includeValues) {
  const variances = [];
  for (const field of COMPARED_FIELDS) {
    const oldValue = field === 'additional_property_roles'
      ? additionalPropertyRolesSignature(oldFlat)
      : (oldFlat?.[field] ?? null);
    const currentValue = field === 'additional_property_roles'
      ? additionalPropertyRolesSignature(currentFlat)
      : (currentFlat?.[field] ?? null);
    const oldNorm = normalizeField(field, oldValue);
    const currentNorm = normalizeField(field, currentValue);
    if (oldNorm === currentNorm) continue;
    variances.push({
      field,
      severity: FIELD_SEVERITY[field],
      old: valueForReport(oldValue, includeValues),
      current: valueForReport(currentValue, includeValues),
    });
  }
  return variances;
}

function appointmentCandidate(flat) {
  return !!(normalizeBool(flat?.appointment_confirmed) === true || flat?.preferred_date_time);
}

function etScheduleParts(value) {
  if (!value) return {};
  const d = parseETDateTime(value);
  if (isNaN(d.getTime())) return {};
  return {
    scheduled_date: new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(d),
    window_start: new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(d),
  };
}

function compareScheduledService(scheduled, currentFlat, includeValues) {
  if (!scheduled || !currentFlat) return [];
  const currentSchedule = etScheduleParts(currentFlat.preferred_date_time);
  const comparisons = [
    ['scheduled_date', scheduled.scheduled_date, currentSchedule.scheduled_date],
    ['window_start', scheduled.window_start, currentSchedule.window_start],
    ['service_type', scheduled.service_type, currentFlat.matched_service || currentFlat.requested_service],
  ];

  return comparisons
    .filter(([field, legacyValue, currentValue]) => {
      const legacyNorm = field === 'window_start' ? normalizeTime(legacyValue) : normalizeString(legacyValue);
      const currentNorm = field === 'window_start' ? normalizeTime(currentValue) : normalizeString(currentValue);
      return legacyNorm !== currentNorm;
    })
    .map(([field, legacyValue, currentValue]) => ({
      field,
      severity: 'high',
      legacyScheduled: valueForReport(legacyValue, includeValues),
      current: valueForReport(currentValue, includeValues),
    }));
}

// The same resolver production's routing uses (codex #4912 r1 P2): on a
// lead-webhook-auto-bridge outbound call to_phone is the staff cell and the
// customer leg lives in the bridge metadata, so a raw to_phone would hand
// outbound fail-open an internal number as callerAni.
function contactPhoneForCall(call, CRP) {
  const resolve = CRP?._test?.resolveCallContactPhone;
  if (resolve) return resolve(call);
  return String(call.direction || '').startsWith('outbound') ? call.to_phone : call.from_phone;
}

// The stored AV verdict was computed for the HISTORICAL extraction's address.
// It transfers to another extraction only when that extraction states the
// same address (codex round-11 P1) — a re-extraction that changes the street
// must NOT ride on the old validated_accept, or the replay reports that
// production would auto-route an address it would actually revalidate.
// Comparison uses the repo's suffix-insensitive street key + city + zip;
// an address the verdict doesn't match degrades to null (the pre-AV
// fallback posture: model/confidence signals + the central gate holding).
function avVerdictForExtraction(storedAv, verdictExtraction, candidateExtraction, helpers) {
  if (!storedAv) return null;
  if (!verdictExtraction || !candidateExtraction) return null;
  const a = verdictExtraction.property?.service_address || {};
  const b = candidateExtraction.property?.service_address || {};
  const key = (sa) => [
    helpers.streetCompareKey ? helpers.streetCompareKey(sa.street_line_1 || '') : String(sa.street_line_1 || '').toLowerCase(),
    // Unit rides in the key too (codex round-12 P1): AV sends street_line_2
    // to Google, so Apt A's verdict must not transfer to Apt B.
    String(sa.street_line_2 || '').toLowerCase().trim(),
    String(sa.city || '').toLowerCase().trim(),
    String(sa.postal_code || '').trim(),
  ].join('|');
  return key(a) === key(b) ? storedAv : null;
}

function routeForV2(extraction, contactPhone, helpers, addressValidation = null, failOpenContext = {}, conflictCheck = null) {
  if (!extraction) return { allowed: false, reason: 'no_extraction', flags: [] };
  // The stored AV verdict rides along (codex round-10 P1): since the central
  // address-trust gate (2026-08-01), canAutoRoute without a verdict returns
  // address_not_validated for every call — replaying without it would score
  // zero auto-routes and the variance comparison would be meaningless.
  //
  // So does the fail-open context (codex round-21 P2, mirroring the readiness
  // script's round-12 fix): production passes failOpen + callerAni +
  // knownCustomer, and an established customer who confirms a visit WITHOUT
  // restating their on-file address normally has a `not_attempted` verdict.
  // Production dispatches to the verified on-file address; replaying without
  // the context scores those as address_not_validated and the variance output
  // reports a divergence that does not exist.
  const modelFlags = helpers.suppressAddressFlagsForAV(extraction.triage_flags || [], addressValidation);
  const deterministicFlags = helpers.computeDeterministicTriageFlags(extraction, { contactPhone, addressValidation, transcript: conflictCheck?.transcription });
  const flags = helpers.mergeTriageFlags(modelFlags, deterministicFlags);
  let route = helpers.canAutoRoute(extraction, { contactPhone, addressValidation, ...failOpenContext });
  // The live path never stops at canAutoRoute: a fail-open allow whose V1
  // address conflicts with the on-file one is a NEW address and is demoted
  // back to review. Replaying without it over-counts auto-routes.
  if (conflictCheck) {
    route = conflictCheck.demote(route, conflictCheck.extractedV1, conflictCheck.knownCaller);
    // The gate's downstream full-transcript service veto (live path parity).
    if (conflictCheck.veto) route = conflictCheck.veto(route, conflictCheck.extractedV1, conflictCheck.transcription);
  }
  return {
    allowed: !!route.allowed,
    reason: route.allowed ? 'allowed' : (route.reason || 'blocked'),
    flags,
    appointmentBlockingFlags: route.appointmentBlockingFlags || flags,
  };
}

function countBy(items, fn) {
  const counts = {};
  for (const item of items) {
    const key = fn(item);
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

function summarizeResults(results, options) {
  const allLegacyFieldVariances = results.flatMap((r) => r.variance.legacyFieldVariances || []);
  const allPriorV2FieldVariances = results.flatMap((r) => r.variance.priorV2FieldVariances || []);
  const triageFlags = results.flatMap((r) => r.current.flags || []);
  const fixtureExpectations = results
    .map((r) => r.fixture?.expectation)
    .filter(Boolean);
  return {
    checked: results.length,
    options: {
      limit: options.limit,
      days: options.ids.length ? null : options.days,
      statuses: options.ids.length ? null : options.statuses,
      ids: options.ids.length,
      fixturePath: options.fixturePath || null,
      retranscribe: options.retranscribe,
      onlyAppointmentCandidates: options.onlyAppointmentCandidates,
      includeValues: options.includeValues,
    },
    currentStatusCounts: countBy(results, (r) => r.current.status),
    currentValid: results.filter((r) => r.current.status === 'valid').length,
    currentInvalid: results.filter((r) => r.current.status !== 'valid').length,
    replayErrors: results.filter((r) => r.current.status === 'error').length,
    replayErrorCallIds: results.filter((r) => r.current.status === 'error').map((r) => r.callId),
    legacyScheduledCreated: results.filter((r) => r.legacy.scheduledCreated).length,
    currentWouldAutoRoute: results.filter((r) => r.current.wouldAutoRoute).length,
    routeChangedVsLegacySchedule: results.filter((r) => r.variance.routeChangedVsLegacySchedule).length,
    appointmentCandidateChangedVsLegacy: results.filter((r) => r.variance.appointmentCandidateChangedVsLegacy).length,
    priorV2RouteChanged: results.filter((r) => r.variance.priorV2RouteChanged).length,
    retranscription: {
      attempted: results.filter((r) => r.transcription.replay?.attempted).length,
      succeeded: results.filter((r) => r.transcription.replay?.status === 'completed').length,
      failed: results.filter((r) => r.transcription.replay?.attempted && r.transcription.replay?.status !== 'completed').length,
      providers: countBy(
        results.filter((r) => r.transcription.replay?.provider),
        (r) => r.transcription.replay.provider
      ),
    },
    legacyFieldVarianceCounts: {
      high: allLegacyFieldVariances.filter((v) => v.severity === 'high').length,
      medium: allLegacyFieldVariances.filter((v) => v.severity === 'medium').length,
      low: allLegacyFieldVariances.filter((v) => v.severity === 'low').length,
    },
    priorV2FieldVarianceCounts: {
      high: allPriorV2FieldVariances.filter((v) => v.severity === 'high').length,
      medium: allPriorV2FieldVariances.filter((v) => v.severity === 'medium').length,
      low: allPriorV2FieldVariances.filter((v) => v.severity === 'low').length,
    },
    topLegacyFieldsChanged: countBy(allLegacyFieldVariances, (v) => v.field),
    topPriorV2FieldsChanged: countBy(allPriorV2FieldVariances, (v) => v.field),
    currentTriageFlagCounts: countBy(triageFlags, (f) => f),
    fixtureExpectations: {
      checked: fixtureExpectations.length,
      passed: fixtureExpectations.filter((r) => r.status === 'pass').length,
      failed: fixtureExpectations.filter((r) => r.status === 'fail').length,
      failedCallIds: results
        .filter((r) => r.fixture?.expectation?.status === 'fail')
        .map((r) => r.callId),
    },
    goldAccuracy: summarizeGoldAccuracy(results),
  };
}

function printHumanHeader(options, rowsFound) {
  console.log('Read-only call extraction variance replay');
  console.log(`Found ${rowsFound} candidate call(s). Replaying ${Math.min(rowsFound, options.limit)} with the current v2 extractor.`);
  console.log(`Transcript source: ${options.retranscribe ? 'fresh recording transcription' : 'stored call_log.transcription'}`);
  console.log(`Values: ${options.includeValues ? 'included (PII may print)' : 'redacted (presence only)'}`);
  console.log('');
}

function printHumanResult(result, index) {
  const currentRoute = result.current.wouldAutoRoute ? 'auto_route' : `triage:${result.current.routeReason}`;
  const pieces = [
    `[${index + 1}] ${result.callId}`,
    `created=${result.createdAt}`,
    `status=${result.processingStatus}`,
    `current=${result.current.status}`,
    `route=${currentRoute}`,
    `legacy_scheduled=${result.legacy.scheduledCreated}`,
    `legacy_field_deltas=${result.variance.legacyFieldVariances.length}`,
  ];
  if (result.variance.routeChangedVsLegacySchedule) pieces.push('ROUTE_CHANGED');
  if (result.variance.appointmentCandidateChangedVsLegacy) pieces.push('APPOINTMENT_CHANGED');
  if (result.variance.priorV2RouteChanged) pieces.push('PRIOR_V2_ROUTE_CHANGED');
  console.log(pieces.join(' | '));

  if (result.current.flags.length) {
    console.log(`     current_flags=[${result.current.flags.join(', ')}]`);
  }
  if (result.transcription.replay?.attempted) {
    const replay = result.transcription.replay;
    const metrics = replay.delta || {};
    console.log(`     retranscription=${replay.status} provider=${replay.provider || 'none'} model=${replay.model || 'none'} chars_delta=${metrics.charDelta ?? 'n/a'} token_jaccard=${metrics.tokenJaccard ?? 'n/a'}`);
  }
  if (result.variance.legacyFieldVariances.length) {
    const fields = result.variance.legacyFieldVariances
      .map((v) => `${v.field}:${v.severity}`)
      .join(', ');
    console.log(`     legacy_field_variances=${fields}`);
  }
  if (result.variance.legacyScheduledServiceVariances.length) {
    const fields = result.variance.legacyScheduledServiceVariances
      .map((v) => `${v.field}:${v.severity}`)
      .join(', ');
    console.log(`     legacy_schedule_variances=${fields}`);
  }
  if (result.variance.priorV2FieldVariances.length) {
    const fields = result.variance.priorV2FieldVariances
      .map((v) => `${v.field}:${v.severity}`)
      .join(', ');
    console.log(`     prior_v2_field_variances=${fields}`);
  }
  if (result.includeValues) {
    console.log(`     values=${JSON.stringify({
      legacy: result.variance.legacyFieldVariances,
      legacySchedule: result.variance.legacyScheduledServiceVariances,
      priorV2: result.variance.priorV2FieldVariances,
    })}`);
  }
  if (result.fixture?.expectation) {
    console.log(`     fixture=${result.fixture.caseId}:${result.fixture.expectation.status}`);
    for (const failure of result.fixture.expectation.failures || []) {
      console.log(`       fixture_failure=${failure.name} actual=${JSON.stringify(failure.actual)} expected=${JSON.stringify(failure.expected)}`);
    }
    const gold = result.fixture.expectation.gold;
    if (gold && (gold.scored.length || gold.unscored.length)) {
      console.log(`     gold=${gold.scored.length - gold.misses.length}/${gold.scored.length} correct${gold.unscored.length ? ` (${gold.unscored.length} unscored)` : ''}`);
      for (const miss of gold.misses) {
        console.log(`       gold_miss=${miss.field}:${miss.severity} actual=${JSON.stringify(miss.actual)} expected=${JSON.stringify(miss.expected)}`);
      }
    }
  }
  if (result.error) {
    console.log(`     error=${result.error.name}: ${result.error.message}`);
  }
  console.log('');
}

function printHumanSummary(summary) {
  console.log('Summary');
  console.log(JSON.stringify(summary, null, 2));
}

async function tableExists(db, table) {
  return db.schema.hasTable(table).catch(() => false);
}

async function columnInfo(db, table) {
  return db(table).columnInfo().catch(() => ({}));
}

async function loadCandidateCalls(db, options) {
  const callColumns = await columnInfo(db, 'call_log');
  for (const required of ['id', 'transcription', 'ai_extraction']) {
    if (!callColumns[required]) throw new Error(`call_log.${required} is required but was not found`);
  }

  const optionalColumns = [
    'id',
    'twilio_call_sid',
    'created_at',
    'from_phone',
    'to_phone',
    'direction',
    'answered_by',
    'source',
    'metadata',
    'processing_status',
    'transcription',
    'ai_extraction',
    'ai_extraction_enriched',
    'ai_address_validation',
    'v2_extraction_status',
    'ai_extraction_model',
    'ai_extraction_prompt_version',
    'transcription_provider',
    'transcription_model',
    'recording_url',
    // callStartedAt() backs out a post-call fallback row's own length (codex #5377 r12 P2)
    'duration_seconds',
    'recording_duration_seconds',
    // customer_id is no longer selected (Codex #4933 r3 P2): the linked
    // customer is now resolved via resolveKnownCallerCustomer (contactPhone
    // + operator override), which never reads that column.
    // The persisted on-file address verdict a new lead was judged by
    // (buildFailOpenRoutingContext replays it — #4685 r3 P1).
    'ai_validation',
  ];
  const selected = optionalColumns
    .filter((col) => callColumns[col])
    .map((col) => `cl.${col}`);

  const query = db('call_log as cl')
    .modify((q) => require('../services/voice-agent/relay-protocol').whereNotSandboxCall(q, 'cl.source')) // bake-off calls are not data
    .select(selected)
    .whereNotNull('cl.transcription')
    .whereRaw('length(cl.transcription) >= ?', [options.minTranscriptChars])
    .whereNotNull('cl.ai_extraction')
    .orderBy('cl.created_at', 'desc');

  if (options.retranscribe && callColumns.recording_url) {
    query.whereNotNull('cl.recording_url').where('cl.recording_url', '!=', '');
  }

  if (options.ids.length) {
    query.whereIn('cl.id', options.ids);
  } else {
    if (!options.statuses.includes('all')) {
      query.whereIn('cl.processing_status', options.statuses);
    }
    query.where('cl.created_at', '>=', db.raw("NOW() - (? * INTERVAL '1 day')", [options.days]));
  }

  const dbLimit = options.onlyAppointmentCandidates ? Math.min(options.limit * 5, 500) : options.limit;
  const rows = await query.limit(dbLimit);

  if (!options.onlyAppointmentCandidates) return rows.slice(0, options.limit);

  return rows
    .filter((row) => appointmentCandidate(parseJson(row.ai_extraction, {})))
    .slice(0, options.limit);
}

async function findLegacyScheduledService(db, call, scheduledColumns) {
  if (!scheduledColumns || !call?.twilio_call_sid) return null;

  if (scheduledColumns.source_call_log_id) {
    const linked = await db('scheduled_services')
      .where({ source_call_log_id: call.id })
      .orderBy('created_at', 'desc')
      .first()
      .catch(() => null);
    if (linked) return linked;
  }

  if (!scheduledColumns.notes) return null;
  return db('scheduled_services')
    .where('notes', 'like', `%Call SID: ${call.twilio_call_sid}%`)
    .orderBy('created_at', 'desc')
    .first()
    .catch(() => null);
}

// The call facts production gives the extractor besides the transcript (the
// processor's Step 2): who dialed, the caller-ID name, the linked customer, the
// contact's previous call and the bookable catalog. The replay used to pass only
// the call id and start, so the reviewed-call eval scored a thinner prompt than
// the one live calls get. Built from production's own helpers.
//
// The linked customer is given only when its row PREDATES the extraction being
// replayed (see the cutoff below). A lead this
// very call created (or an operator created afterwards) is a customer today, but
// production's prompt for that call had no known caller: telling the model
// "existing customer" would change the answer the review recorded.
//
// An operator's link or unlink (metadata.customer_link_override) is stamped on
// the admin page with its own time. It counts for the prompt only when the
// stored extraction was made AFTER it (a reprocess, which honors the override
// in Step 2). An override set after the stored extraction never reached that
// prompt: linking an old customer later would pass the predates-call test and
// add a known caller the extraction never saw, and a later unlink would hide
// one it did see (codex #6214 r1 and r2 P1). With no usable times the phone
// lookup, which is what a pass without an override runs, is used. The routing
// context below always keeps the override: it replays today's routing decision.
function overrideReachedStoredExtraction(call, storedExtractedAt) {
  let metadata = call?.metadata || {};
  try { if (typeof metadata === 'string') metadata = JSON.parse(metadata); } catch { metadata = {}; }
  const override = metadata?.customer_link_override;
  if (!override || typeof override !== 'object' || !('customer_id' in override)) return false;
  const overrideMs = override.at ? new Date(override.at).getTime() : NaN;
  const extractedMs = storedExtractedAt ? new Date(storedExtractedAt).getTime() : NaN;
  return Number.isFinite(overrideMs) && Number.isFinite(extractedMs) && overrideMs < extractedMs;
}

// A model answer takes well under this; Step 2's lookup ran that long before meta.extracted_at at most.
const LOOKUP_MARGIN_MS = 10 * 60 * 1000;

// The prompt's customer for the stored extraction:
//   - no override: the phone lookup (what Step 2 runs);
//   - an override the stored extraction came AFTER: the override's customer;
//   - an override set after the stored extraction: UNRESOLVED. The override keeps
//     only the latest change (`previous_customer_id` is the link just before it, and
//     after two relinks that is not the customer the stored pass saw), and there is
//     no link history or prompt snapshot to rebuild from. No known caller is passed
//     and the run says so, rather than guess (codex #6214 r3 P1 + pre-push audit).
// The created-before-extraction cutoff below still applies to whichever row this is.
async function promptCustomerForStoredExtraction({ call, contactPhone, CRP, db, storedExtractedAt }) {
  let metadata = call?.metadata || {};
  try { if (typeof metadata === 'string') metadata = JSON.parse(metadata); } catch { metadata = {}; }
  const override = metadata?.customer_link_override;
  const hasOverride = !!override && typeof override === 'object' && 'customer_id' in override;
  if (!hasOverride) return CRP._test.findCustomerForCallContact(contactPhone, {}, { db });
  if (overrideReachedStoredExtraction(call, storedExtractedAt)) return CRP.resolveKnownCallerCustomer(call, contactPhone, { db });
  console.warn(`[replay] call ${call?.id}: the customer link changed after the stored extraction; that pass's known caller cannot be rebuilt, none is passed`);
  return null;
}

// The prior call's extraction must have existed when the stored pass ran (codex
// #6214 r3 P1): summarizePriorCall bounds the prior CALL's time only, so an
// earlier call processed out of order, or reprocessed later, would hand the
// replay facts the stored pass never had. A candidate is accepted only when its
// V2 record says it was extracted before the stored pass; a rejected one is
// skipped for the next older call, as the stored pass's own query skipped a
// call not yet processed (r4 P1). An unknown time on either side: no prior call.
async function priorCallForStoredExtraction({ call, contactPhone, CRP, db, storedExtractedAt }) {
  const cutoffMs = storedExtractedAt ? new Date(storedExtractedAt).getTime() : NaN;
  if (!Number.isFinite(cutoffMs)) return null;
  const accept = (row) => {
    const priorExtractedAt = parseJson(row?.ai_extraction_enriched, null)?.meta?.extracted_at;
    const priorMs = priorExtractedAt ? new Date(priorExtractedAt).getTime() : NaN;
    // The same margin as the known caller: the stored pass looked up to
    // LOOKUP_MARGIN_MS before its model answered, and the prior call's V1 record
    // (what the lookup reads) is written a little after its V2 stamp (r5 P2).
    return Number.isFinite(priorMs) && priorMs < cutoffMs - LOOKUP_MARGIN_MS;
  };
  return CRP.summarizePriorCall(contactPhone, call.id, db, call.created_at, { accept });
}

async function productionCallFacts({ call, contactPhone, bookableServices, CRP, db, callStart, storedExtractedAt = null }) {
  const linkedCustomer = await promptCustomerForStoredExtraction({ call, contactPhone, CRP, db, storedExtractedAt }).catch(() => null);
  // When was this customer row on file for the stored pass's Step 2 lookup?
  //   - created before the call started: yes.
  //   - created after the call started but well before the stored extraction
  //     finished: yes. That pass was a reprocess; a first pass extracts within a
  //     few minutes of the call, before its own Step 3 creates the lead.
  //   - created inside the last LOOKUP_MARGIN_MS before meta.extracted_at: unknown.
  //     extracted_at is when the model answered, not when Step 2 looked, so a row
  //     from a web form or another call in that window may or may not have been
  //     seen (codex #6214 r4 P2). No known caller is passed, and the run says so.
  //   - created after it: no.
  const extractedMs = storedExtractedAt ? new Date(storedExtractedAt).getTime() : NaN;
  const startMs = callStart instanceof Date ? callStart.getTime() : NaN;
  const createdMs = linkedCustomer?.created_at ? new Date(linkedCustomer.created_at).getTime() : NaN;
  const beforeCall = Number.isFinite(startMs) && Number.isFinite(createdMs) && createdMs < startMs;
  const beforeLookup = Number.isFinite(extractedMs) && Number.isFinite(createdMs) && createdMs < extractedMs - LOOKUP_MARGIN_MS;
  // An override the stored pass honored was stamped while no pass was running
  // (the admin route refuses otherwise), so its customer was on file for that
  // pass's lookup however recent the row is (codex #6214 r5 P2).
  const chosenBeforePass = !!linkedCustomer && overrideReachedStoredExtraction(call, storedExtractedAt);
  const predatesCall = beforeCall || beforeLookup || chosenBeforePass;
  if (!predatesCall && Number.isFinite(extractedMs) && Number.isFinite(createdMs) && createdMs < extractedMs) {
    console.warn(`[replay] call ${call?.id}: a customer row was created within ${LOOKUP_MARGIN_MS / 60000} min of the stored extraction; whether that pass saw it is unknown, no known caller is passed`);
  }
  const priorCall = await priorCallForStoredExtraction({ call, contactPhone, CRP, db, storedExtractedAt }).catch(() => null);
  return {
    bookableServiceNames: (Array.isArray(bookableServices) ? bookableServices : []).map((svc) => svc?.name).filter(Boolean),
    knownCaller: predatesCall ? CRP._test.summarizeKnownCaller(linkedCustomer) : null,
    callerIdName: CRP._test.callerIdNameForPrompt(call),
    priorCall: priorCall || null,
    callDirection: CRP._test.isOutboundCall(call) ? 'outbound' : 'inbound',
    // GATE_CALL_COMMERCIAL_ASSESSMENT_BOOKING: the same per-call read production makes.
    ...(CRP._test.commercialAssessmentBookingActive(call) ? { agentProposedSlotCommitment: true } : {}),
  };
}

function routeCurrentCandidate(CRP, {
  call, linkedCustomer, contactPhone, bookableServices, currentExtraction, transcriptForExtraction,
  failOpenContext, contextFor, conflictCheck, helpers, storedAvForCurrent, priorV2Valid, priorV2,
}) {
  const baseCurrentOptions = transcriptForExtraction === call.transcription ? failOpenContext : contextFor(transcriptForExtraction).options;
  const ctx = CRP.buildFailOpenRoutingContext({
    call, customer: linkedCustomer, contactPhone, extraction: currentExtraction,
    failOpenEnabled: process.env.GATE_CALL_FAIL_OPEN_BOOKING === 'true',
    unclearServiceAssessmentEnabled: process.env.GATE_CALL_UNCLEAR_SERVICE_ASSESSMENT === 'true',
    bookableServices,
    ...(transcriptForExtraction !== call.transcription ? { transcript: transcriptForExtraction, extracted: null } : {}),
  });
  return routeForV2(
    currentExtraction,
    contactPhone,
    helpers,
    avVerdictForExtraction(storedAvForCurrent, priorV2Valid ? priorV2 : null, currentExtraction, helpers),
    { ...baseCurrentOptions, knownCustomer: ctx.options.knownCustomer },
    { ...conflictCheck, knownCaller: ctx.knownCaller, transcription: transcriptForExtraction },
  );
}

async function replayCall(call, context) {
  const { helpers, CRP, db, scheduledColumns, includeValues, retranscribe, fixtureCaseByCallId } = context;
  const contactPhone = contactPhoneForCall(call, CRP);
  const legacyFlat = parseJson(call.ai_extraction, {}) || {};
  const priorV2 = parseJson(call.ai_extraction_enriched, null);
  const priorV2Valid = priorV2 && helpers.isV2Extraction(priorV2);
  const priorV2Flat = priorV2Valid ? helpers.flatView(priorV2) : null;
  const storedAvUnwaived = parseJson(call.ai_address_validation, null);
  // A whole-structure unit waiver was decided
  // for the PRIOR extraction's service and property. It rebuilds for the prior
  // route only; a fresh extraction is judged on the unwaived verdict unless it
  // names the same service and property type (codex #5378 pre-push P1).
  const storedAvRaw = require('../services/call-triage-flags').reconstructWaivedAddressValidation(storedAvUnwaived);
  // Effective-verdict reconstruction (codex round-12 P2, mirroring the
  // readiness script): a recovered address routed on the recovery's ACCEPTING
  // verdict while the ORIGINAL unresolvable one was persisted — the
  // address_recovered card is the durable trace. Recovery adopts only after
  // confirming exactly ONE real in-area premise, and it REPERSISTED the
  // recovered address into the enriched extraction, so 'corrected' against
  // the persisted address is the faithful production input.
  // The card must speak for the CURRENT pass (codex final-round P2): a call
  // recovered once and later reprocessed WITHOUT a successful recovery keeps
  // the old card, and a bare existence check would let it vouch for the newer
  // unverified verdict. Match the pass stamp the processor writes against the
  // row's own provenance; an unstamped (pre-2026-08-01) card reconstructs
  // nothing, which is the fail-closed direction.
  const recoveredCardRow = await db('triage_items')
    .where({ call_log_id: call.id, reason_code: 'address_recovered' })
    .first('id', 'payload')
    .catch(() => null);
  const recoveredCardPayload = parseJson(recoveredCardRow?.payload, null) || {};
  const recoveredCard = !!recoveredCardPayload.extraction_model
    && recoveredCardPayload.extraction_model === call.ai_extraction_model
    && recoveredCardPayload.extraction_prompt_version === call.ai_extraction_prompt_version;
  const storedAv = (recoveredCard && storedAvRaw)
    ? { status: 'corrected', inServiceArea: true, county: storedAvRaw.county || null, normalized: storedAvRaw.normalized || null, reconstructed_from: 'address_recovered' }
    : storedAvRaw;
  // The live routing options production would have used for THIS call: the
  // same env gate, the caller ANI, and whether the linked customer has a
  // verified on-file address (codex round-21 P2). Read-only; a lookup failure
  // degrades to no context, which is the pre-existing (stricter) behavior.
  // Production's own builder, not an approximation: fail-open works the same
  // for both call directions (owner directive 2026-09-26) and the on-file
  // lane is limited to actively-served pipeline stages, so a local "has an
  // address" test over-granted it (local pre-push audit P1).
  // The linked customer is selected the SAME way production's pre-lookup
  // selects it — an operator relink outranks the phone lookup, an explicit
  // unlink is no known caller — never read straight off call.customer_id,
  // which can disagree with the live selection (carried from #4933 r3).
  const linkedCustomer = await CRP.resolveKnownCallerCustomer(call, contactPhone, { db }).catch(() => null);
  // `transcript` is the text the extraction being routed was made from: the
  // persisted one for the prior route, the RE-transcription under --retranscribe for
  // the fresh one (the commercial context and its catalog quote checker are grounded
  // in it; codex #5377 r10 P2).
  const bookableServices = await require('../services/call-booking-catalog').loadBookableCallServices(db).catch(() => null);
  const contextFor = (transcript) => CRP.buildFailOpenRoutingContext({
    call,
    customer: linkedCustomer,
    contactPhone,
    failOpenEnabled: process.env.GATE_CALL_FAIL_OPEN_BOOKING === 'true',
    // GATE_CALL_UNCLEAR_SERVICE_ASSESSMENT — the same gate production reads.
    unclearServiceAssessmentEnabled: process.env.GATE_CALL_UNCLEAR_SERVICE_ASSESSMENT === 'true',
    // GATE_CALL_COMMERCIAL_DICTATED_BOOKING's catalog-aware quote check reads the
    // bookable catalog (absent = the replay holds the call).
    bookableServices,
    ...(transcript !== undefined ? { transcript } : {}),
    // A re-transcription has no matching V1 record (the replay never re-runs V1), so the
    // persisted ai_extraction's service view does not describe it: the commercial quote
    // check gets no V1 view and holds the call rather than mix the two (codex #5377 r19 P2).
    ...(transcript !== undefined && transcript !== call.transcription ? { extracted: null } : {}),
  });
  const { knownCaller, options: failOpenContext } = contextFor(undefined);
  // The verdict was computed for the persisted (prior) extraction — it always
  // applies to priorV2 by construction.
  const conflictCheck = {
    demote: CRP.demoteFailOpenOnV1AddressConflict, veto: CRP.applyUnclearServiceTranscriptVeto, extractedV1: legacyFlat, knownCaller, transcription: call.transcription,
  };
  const priorV2Route = priorV2Valid ? routeForV2(priorV2, contactPhone, helpers, storedAv, failOpenContext, conflictCheck) : null;
  const scheduled = await findLegacyScheduledService(db, call, scheduledColumns);

  let transcriptForExtraction = call.transcription;
  let replayTranscription = {
    attempted: false,
    status: 'not_requested',
    provider: null,
    model: null,
    delta: null,
  };
  if (retranscribe) {
    replayTranscription = {
      attempted: true,
      status: 'no_recording_url',
      provider: null,
      model: null,
      delta: null,
    };
    if (call.recording_url && typeof CRP._test.transcribeRecording === 'function') {
      const transcriptResult = await CRP._test.transcribeRecording(call.recording_url, { call, contactPhone });
      if (transcriptResult?.transcription) {
        transcriptForExtraction = transcriptResult.transcription;
        replayTranscription = {
          attempted: true,
          status: 'completed',
          provider: transcriptResult.provider || null,
          model: transcriptResult.model || null,
          metadata: {
            responseFormat: transcriptResult.metadata?.response_format || null,
            labelProvider: transcriptResult.metadata?.label_provider || null,
            labelModel: transcriptResult.metadata?.label_model || null,
            fallbackAttempted: transcriptResult.metadata?.fallback_attempted ?? null,
            fallbackProvider: transcriptResult.metadata?.fallback_provider || null,
            fallbackModel: transcriptResult.metadata?.fallback_model || null,
          },
          delta: transcriptDeltaMetrics(call.transcription, transcriptResult.transcription),
        };
      } else {
        replayTranscription.status = 'failed';
        replayTranscription.provider = transcriptResult?.provider || null;
        replayTranscription.model = transcriptResult?.model || null;
      }
    }
  }

  // The real call start, not the post-call fallback row's insert time, so relative dates resolve
  // against the day the call began exactly as the routing context below verifies them (codex #5377).
  const extractionCallStart = require('../utils/call-timeline').callStartedAt(call)
    || (call.created_at && !isNaN(new Date(call.created_at)) ? new Date(call.created_at) : new Date());
  const callFacts = transcriptForExtraction
    ? await productionCallFacts({ call, contactPhone, bookableServices, CRP, db, callStart: new Date(extractionCallStart), storedExtractedAt: priorV2?.meta?.extracted_at || null })
    : null;
  const startedAt = Date.now();
  const current = transcriptForExtraction
    ? await CRP._test.extractCallDataV2(transcriptForExtraction, contactPhone, {
        callId: call.id,
        callStartedAt: extractionCallStart,
        ...callFacts,
      })
    : { status: replayTranscription.status || 'no_transcription', extraction: null, errors: null };
  const durationMs = Date.now() - startedAt;

  const currentExtraction = current.status === 'valid' ? current.extraction : null;
  const currentFlat = currentExtraction ? helpers.flatView(currentExtraction) : null;
  const waiverInputs = (x) => [x?.service_request?.primary_service_category, x?.service_request?.specific_service_name, x?.property?.property_type].join('|');
  // A business whole-building waiver is recomputed against THIS extraction's pin
  // and the transcript it was extracted from (waiverCarriesToCandidate); any
  // other waiver keeps the scalar-input comparison.
  const storedAvForCurrent = (!recoveredCard && storedAvRaw !== storedAvUnwaived && currentExtraction
    && !require('../services/call-triage-flags').waiverCarriesToCandidate(storedAvUnwaived, currentExtraction, {
      transcript: transcriptForExtraction,
      outbound: String(call.direction || '').toLowerCase().startsWith('outbound'),
      scalarInputsMatch: !(priorV2Valid && waiverInputs(priorV2) !== waiverInputs(currentExtraction)),
    }))
    ? storedAvUnwaived : storedAv;
  const currentRoute = currentExtraction
    ? routeCurrentCandidate(CRP, {
      call, linkedCustomer, contactPhone, bookableServices, currentExtraction, transcriptForExtraction,
      failOpenContext, contextFor, conflictCheck, helpers, storedAvForCurrent, priorV2Valid, priorV2,
    })
    : { allowed: false, reason: current.status, flags: [] };

  const legacyFieldVariances = currentFlat ? compareFlatFields(legacyFlat, currentFlat, includeValues) : [];
  const priorV2FieldVariances = currentFlat && priorV2Flat
    ? compareFlatFields(priorV2Flat, currentFlat, includeValues)
    : [];
  const legacyScheduledServiceVariances = currentFlat
    ? compareScheduledService(scheduled, currentFlat, includeValues)
    : [];
  const currentSchedule = currentFlat ? etScheduleParts(currentFlat.preferred_date_time) : {};

  const legacyAppointmentCandidate = appointmentCandidate(legacyFlat);
  const currentAppointmentCandidate = appointmentCandidate(currentFlat || {});

  const result = {
    callId: call.id,
    createdAt: call.created_at || null,
    processingStatus: call.processing_status || null,
    transcription: {
      provider: call.transcription_provider || null,
      model: call.transcription_model || null,
      chars: String(call.transcription || '').length,
      source: retranscribe ? 'fresh_recording' : 'stored_transcript',
      replay: replayTranscription,
    },
    legacy: {
      hasExtraction: !!Object.keys(legacyFlat).length,
      appointmentCandidate: legacyAppointmentCandidate,
      scheduledCreated: !!scheduled,
      scheduledServiceId: scheduled?.id || null,
    },
    priorV2: {
      status: call.v2_extraction_status || null,
      hasStoredExtraction: !!priorV2,
      schemaValidShape: !!priorV2Valid,
      wouldAutoRoute: priorV2Route?.allowed ?? null,
      routeReason: priorV2Route?.reason || null,
    },
    current: {
      status: current.status,
      durationMs,
      schemaErrors: current.status === 'valid' ? [] : (current.errors || []).slice(0, 3),
      wouldAutoRoute: currentRoute.allowed,
      routeReason: currentRoute.reason,
      flags: currentRoute.flags || [],
      appointmentBlockingFlags: currentRoute.appointmentBlockingFlags || [],
      confidence: currentExtraction?.confidence?.overall ?? null,
      schedulingStatus: currentExtraction?.scheduling?.status || null,
      serviceCategory: currentExtraction?.service_request?.primary_service_category || null,
      callNature: currentExtraction?.call_nature || null,
      recommendedDisposition: currentExtraction?.recommended_disposition || null,
      // Production's own callback verdict (it rings the bell). The model's
      // disposition label wobbles between callback_task_created and
      // voicemail_processed for the same message, so voicemail cases assert this.
      // v2Primary forced true: the eval measures V2 as the primary extractor.
      callbackAsked: CRP._test.voicemailCallbackAsked(current, { v2Primary: true }),
      // Answer-key view (enums/booleans/dates only — safe to emit unredacted).
      fields: currentExtraction ? goldFieldValues(currentExtraction, currentSchedule) : null,
    },
    variance: {
      routeChangedVsLegacySchedule: !!scheduled !== !!currentRoute.allowed,
      appointmentCandidateChangedVsLegacy: legacyAppointmentCandidate !== currentAppointmentCandidate,
      priorV2RouteChanged: priorV2Route ? priorV2Route.allowed !== currentRoute.allowed : false,
      legacyFieldVariances,
      legacyScheduledServiceVariances,
      priorV2FieldVariances,
    },
    includeValues,
  };
  const fixtureCase = fixtureCaseByCallId?.get(call.id) || null;
  if (fixtureCase) {
    result.fixture = {
      caseId: fixtureCase.id,
      reviewedOutcome: fixtureCase.reviewed_outcome || null,
      expectation: evaluateFixtureExpectation(result, fixtureCase, { currentSchedule }),
    };
  }
  return result;
}

function buildReplayErrorResult(call, err, context = {}) {
  const { includeValues = false, retranscribe = false, fixtureCaseByCallId = null } = context;
  const legacyFlat = parseJson(call?.ai_extraction, {}) || {};
  const result = {
    callId: call?.id || null,
    createdAt: call?.created_at || null,
    processingStatus: call?.processing_status || null,
    transcription: {
      provider: call?.transcription_provider || null,
      model: call?.transcription_model || null,
      chars: String(call?.transcription || '').length,
      source: retranscribe ? 'fresh_recording' : 'stored_transcript',
      replay: {
        attempted: !!retranscribe,
        status: 'error',
        provider: null,
        model: null,
        delta: null,
      },
    },
    legacy: {
      hasExtraction: !!Object.keys(legacyFlat).length,
      appointmentCandidate: appointmentCandidate(legacyFlat),
      scheduledCreated: false,
      scheduledServiceId: null,
    },
    priorV2: {
      status: call?.v2_extraction_status || null,
      hasStoredExtraction: !!parseJson(call?.ai_extraction_enriched, null),
      schemaValidShape: false,
      wouldAutoRoute: null,
      routeReason: null,
    },
    current: {
      status: 'error',
      durationMs: null,
      schemaErrors: [],
      wouldAutoRoute: false,
      routeReason: 'replay_error',
      flags: [],
      appointmentBlockingFlags: [],
      confidence: null,
      schedulingStatus: null,
      serviceCategory: null,
      callNature: null,
      recommendedDisposition: null,
      callbackAsked: null,
      fields: null,
    },
    variance: {
      routeChangedVsLegacySchedule: false,
      appointmentCandidateChangedVsLegacy: false,
      priorV2RouteChanged: false,
      legacyFieldVariances: [],
      legacyScheduledServiceVariances: [],
      priorV2FieldVariances: [],
    },
    includeValues,
    error: {
      name: err?.name || 'Error',
      message: err?.message || String(err || 'unknown error'),
    },
  };
  const fixtureCase = call?.id ? fixtureCaseByCallId?.get(call.id) : null;
  if (fixtureCase) {
    result.fixture = {
      caseId: fixtureCase.id,
      reviewedOutcome: fixtureCase.reviewed_outcome || null,
      expectation: evaluateFixtureExpectation(result, fixtureCase),
    };
  }
  return result;
}

function buildMissingFixtureResults(fixture, loadedRows, context = {}) {
  if (!fixture) return [];
  const loadedCallIds = new Set((loadedRows || []).map((row) => row.id));
  const requiredCallIds = context.requiredCallIds ? new Set(context.requiredCallIds) : null;
  return fixture.cases
    .filter((item) => !requiredCallIds || requiredCallIds.has(item.call_log_id))
    .filter((item) => !loadedCallIds.has(item.call_log_id))
    .map((item) => buildReplayErrorResult(
      { id: item.call_log_id, processing_status: null },
      new Error('fixture call was not loaded by call_log query'),
      context
    ));
}

function shouldFailRun(summary, options) {
  return !!options.fixturePath
    && (
      summary.replayErrors > 0
      || summary.fixtureExpectations.failed > 0
    );
}

function buildOptions(rawOptions = {}) {
  const defaults = parseArgs([]);
  const ids = Array.isArray(rawOptions.ids) ? [...rawOptions.ids] : [...defaults.ids];
  return {
    ...defaults,
    ...rawOptions,
    ids,
    explicitIds: Object.prototype.hasOwnProperty.call(rawOptions, 'explicitIds')
      ? rawOptions.explicitIds
      : ids.length > 0,
    statuses: Array.isArray(rawOptions.statuses) ? [...rawOptions.statuses] : [...defaults.statuses],
  };
}

function defaultReplayHelpers() {
  const triageFlags = require('../services/call-triage-flags');
  const extractionCompat = require('../utils/extraction-compat');
  return { ...triageFlags, ...extractionCompat };
}

async function runReplayVariance(rawOptions = {}, context = {}) {
  const options = buildOptions(rawOptions);

  const db = context.db || require('../models/db');
  const CRP = context.CRP || require('../services/call-recording-processor');

  // Preflight the CONFIGURED route's legs, not "any provider key" — a
  // Gemini-only environment under the default openai→anthropic route would
  // pass a loose check and then have every extraction return not_run.
  const routeKeyFor = (provider) => {
    if (provider === 'openai') return !!process.env.OPENAI_API_KEY;
    if (provider === 'anthropic') return !!process.env.ANTHROPIC_API_KEY;
    return !!(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY);
  };
  const extractionRoute = CRP._test.CALL_EXTRACTION_ROUTE;
  if (context.requireGeminiKey !== false
      && ![extractionRoute.primary, extractionRoute.fallback].some((leg) => routeKeyFor(leg.provider))) {
    throw new Error('No API key for either leg of the configured v2 extraction route; the extractor cannot be replayed here');
  }
  const helpers = context.helpers || defaultReplayHelpers();
  const fixture = Object.prototype.hasOwnProperty.call(context, 'fixture')
    ? context.fixture
    : loadReplayFixture(options.fixturePath);
  const explicitFixtureIds = applyFixtureReplayOptions(options, fixture);
  const fixtureCaseByCallId = fixture?.byCallId || new Map();
  const tableExistsFn = context.tableExists || tableExists;
  const columnInfoFn = context.columnInfo || columnInfo;
  const loadCandidateCallsFn = context.loadCandidateCalls || loadCandidateCalls;
  const replayCallFn = context.replayCall || replayCall;

  const scheduledColumns = Object.prototype.hasOwnProperty.call(context, 'scheduledColumns')
    ? context.scheduledColumns
    : ((await tableExistsFn(db, 'scheduled_services'))
        ? await columnInfoFn(db, 'scheduled_services')
        : null);
  const rows = await loadCandidateCallsFn(db, options);
  if (typeof context.onRowsLoaded === 'function') context.onRowsLoaded(rows, options);

  const results = [];
  for (const call of rows) {
    let result;
    try {
      result = await replayCallFn(call, {
        helpers,
        CRP,
        db,
        scheduledColumns,
        includeValues: options.includeValues,
        retranscribe: options.retranscribe,
        fixtureCaseByCallId,
      });
    } catch (err) {
      result = buildReplayErrorResult(call, err, {
        includeValues: options.includeValues,
        retranscribe: options.retranscribe,
        fixtureCaseByCallId,
      });
    }
    results.push(result);
    if (typeof context.onResult === 'function') context.onResult(result, results.length - 1, options);
  }

  const missingFixtureResults = buildMissingFixtureResults(fixture, rows, {
    includeValues: options.includeValues,
    retranscribe: options.retranscribe,
    fixtureCaseByCallId,
    requiredCallIds: explicitFixtureIds,
  });
  for (const result of missingFixtureResults) {
    results.push(result);
    if (typeof context.onResult === 'function') context.onResult(result, results.length - 1, options);
  }

  const summary = summarizeResults(results, options);
  return {
    options,
    fixture,
    rows,
    results,
    summary,
    failed: shouldFailRun(summary, options),
  };
}

async function main() {
  const options = parseArgs();
  if (options.help) {
    console.log(usage());
    return;
  }

  const db = require('../models/db');
  try {
    const run = await runReplayVariance(options, {
      db,
      onRowsLoaded: (rows, resolvedOptions) => {
        if (!resolvedOptions.jsonl) printHumanHeader(resolvedOptions, rows.length);
      },
      onResult: (result, index, resolvedOptions) => {
        if (resolvedOptions.jsonl) {
          console.log(JSON.stringify({ type: 'call', ...result }));
        } else {
          printHumanResult(result, index);
        }
      },
    });

    if (run.options.jsonl) {
      console.log(JSON.stringify({ type: 'summary', ...run.summary }));
    } else {
      printHumanSummary(run.summary);
    }
    if (run.failed) {
      process.exitCode = 1;
    }
  } finally {
    await db.destroy().catch(() => {});
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`Replay failed: ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  parseArgs,
  normalizeField,
  compareFlatFields,
  FIELD_GROUPS,
  summarizeResults,
  summarizeGoldAccuracy,
  evaluateFixtureExpectation,
  evaluateGoldLabels,
  goldFieldValues,
  isValidGoldValue,
  GOLD_FIELDS,
  buildReplayErrorResult,
  buildMissingFixtureResults,
  shouldFailRun,
  loadReplayFixture,
  validateExplicitFixtureIds,
  applyFixtureReplayOptions,
  runReplayVariance,
  etScheduleParts,
  routeForV2,
  defaultReplayHelpers,
  productionCallFacts,
};
