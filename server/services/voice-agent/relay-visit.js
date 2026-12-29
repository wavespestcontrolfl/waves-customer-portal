/**
 * Voice-relay Phase D — visit-day surfaces: get_today_eta and
 * get_service_report. READ-ONLY, gated (VOICE_RELAY_CONTEXT_ENABLED, checked
 * in relay-tools before either body runs).
 *
 * get_today_eta answers the #1 existing-customer call — "when is the tech
 * getting here?". It reads the SAME row shape the customer-facing surfaces do:
 *   - scheduled_date is a DATE and the window lives in
 *     scheduled_services.window_start/window_end (TIME) — the fields
 *     routes/schedule.js (GET /api/schedule, /next) and routes/track-public.js
 *     render. When a row carries no window, appointment_reminders
 *     .appointment_time (the reminder rail's stamped clock time, cancelled =
 *     false) is the fallback, mirroring how the reminder/appointment emails
 *     source the spoken time.
 *   - "today" is TODAY IN ET via etDateString() — never a naive UTC
 *     comparison (the timestamptz window leak; scheduled_date is a DATE so an
 *     exact ET-day string equality is the correct predicate).
 *   - the dispatch-owned pending guard (DISPATCH_OWNED_PENDING_SOURCE_ACTIONS)
 *     is the same one GET /api/schedule/next applies: a never-confirmed
 *     dispatch-created row is not the customer's appointment.
 *
 * EN-ROUTE is a READ-ONLY PEEK at the tracker lifecycle columns the
 * track/en-route work writes (scheduled_services.track_state + en_route_at /
 * arrived_at, the columns applyTrackLifecycleCas in services/rebooker.js CASes
 * on and track-transitions.markEnRoute stamps). It mirrors track-public.js's
 * customer-facing state derivation: terminal OPERATIONAL status wins over a
 * stale track_state (a cancelled/completed visit whose track_state was never
 * moved must never be announced as "on the way"). Nothing here writes.
 *
 * get_service_report deepens Phase A's visit summary along the SAME
 * customer-facing shaping helpers:
 *   - the typedReportDelivery suppression predicate (routes/services.js
 *     suppressesCustomerArtifacts) — anything but auto_send keeps findings,
 *     products and notes off customer surfaces, and the phone is one;
 *   - the note text is PARSER-APPROVED COPY ONLY: customerSafeVisitNotes
 *     (services/context-aggregator.js), the same reviewed
 *     parse that feeds the written report's summary slot, with
 *     customerSafeServiceNotes and the access-code redactor applied on top.
 *     Raw technician_notes never egress on a report path (AGENTS.md; owner
 *     ruling 2026-07-16, report-data.js `legacy` block) — the field is internal
 *     (access codes, billing notes), and anything that is not the reviewed
 *     two-section draft parses to null and is simply not spoken;
 *   - service_findings + service_products, the SAME tables the customer
 *     report renders from (services/service-report/report-data.js), never raw
 *     internal notes and never field_flags (internal QA markers);
 *   - COMPLIANCE LANGUAGE IS NEVER COMPOSED HERE: re-entry wording comes only
 *     from buildReentryContext().customerSummary
 *     (services/service-report/reentry.js) — the one sanctioned sentence —
 *     and product/application wording says "per application", never
 *     "per visit". No re-entry claim is invented, and nothing is ever called
 *     "safe".
 */

const logger = require('../logger');
const { DAY_ONLY_ARRIVAL_NOTE, loadDayOnlyCheck } = require('../day-only-ai-context');

const SERVICE_REPORT_FINDING_LIMIT = 6;
const SERVICE_REPORT_APPLICATION_LIMIT = 6;

// ⭐ THE REAL scheduled_services.track_state ENUM: scheduled | en_route |
// on_property | complete. Two bugs came out of guessing at it: 'on_site' was in
// the on-property set and is not a value the column ever holds (dead branch),
// and 'complete' was unhandled — so during the completion window, before the
// operational `status` catches up, the agent told a caller whose technician had
// just finished that he "has not started toward the property yet".
const EN_ROUTE_TRACK_STATE = 'en_route';
const ON_PROPERTY_TRACK_STATE = 'on_property';
const COMPLETE_TRACK_STATE = 'complete';
// Terminal OPERATIONAL statuses that outrank a stale track_state (same
// precedence as routes/track-public.js).
const TERMINAL_STATUSES = new Set(['completed', 'cancelled', 'skipped', 'no_show']);

/** 'HH:MM:SS' | '9:00 AM' | Date → speakable clock time, else null. */
function speakClock(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const { formatETTime } = require('../../utils/datetime-et');
    return formatETTime(value) || null;
  }
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return null;
  const m = raw.match(/^(\d{1,2}):(\d{2})/);
  if (!m) return /^\d{1,2}(:\d{2})?\s*(AM|PM)$/i.test(raw) ? raw.toUpperCase() : null;
  let hour = parseInt(m[1], 10);
  const minute = m[2];
  if (!Number.isFinite(hour) || hour > 23) return null;
  const suffix = hour >= 12 ? 'PM' : 'AM';
  hour = hour % 12 || 12;
  return minute === '00' ? `${hour} ${suffix}` : `${hour}:${minute} ${suffix}`;
}

// ── get_today_eta ──────────────────────────────────────────────────────────

/**
 * The spoken arrival window of today's visit: { windowStart, spokenEnd } (either may be null). Moved out of todayEtaText
 * unchanged so the day-only branch (GATE_DAY_ONLY_PROMISE part D) can skip it without growing that function.
 */
async function spokenArrivalWindow(db, row, dayOnly = false) {
  if (dayOnly) return { windowStart: null, spokenEnd: null }; // a day-only visit has no hour to speak
  // ⭐ CUSTOMER-FACING ARRIVAL COPY IS window_start → +120 MIN, NEVER
  // window_end (AGENTS.md): window_end is scheduling/overlap data — it carries
  // the service's duration and can be anything from 30 minutes to a full day —
  // and every other customer surface (reminders, the track page) derives the
  // spoken range from the shared arrivalWindowRange() so they cannot drift.
  // The phone is a customer surface, so it uses the same helper.
  const { arrivalWindowRange } = require('../../utils/sms-time-format');
  const arrivalRange = arrivalWindowRange(row.window_start);
  let windowStart = speakClock(arrivalRange ? arrivalRange.split('-')[0] : row.window_start);
  const windowEnd = arrivalRange ? speakClock(arrivalRange.split('-')[1]) : null;
  let windowEndFromReminder = null;
  if (!windowStart) {
    // Fallback to the reminder rail's stamped clock time (the same
    // appointment_time the confirmation/reminder messages speak).
    //
    // ⭐ IT IS A TIMESTAMP, NOT A CLOCK STRING. `appointment_time` comes back
    // from pg as a Date (timestamptz), and speakClock parses only "HH:MM…"
    // strings — so in production this fallback always produced null and the
    // caller heard "no time window is set". The stamp is normalized to its
    // AMERICA/NEW_YORK wall clock first (never the host TZ — the one rule
    // every timestamp in this repo lives by), then goes through the SAME
    // shared arrivalWindowRange as the primary path, so the fallback speaks
    // the identical start-plus-two-hours the reminder texts promise.
    const reminder = await db('appointment_reminders')
      .where({ scheduled_service_id: row.id, cancelled: false })
      .orderBy('appointment_time', 'asc')
      .first('appointment_time')
      .catch(() => null);
    if (reminder && reminder.appointment_time) {
      let hhmm = null;
      const raw = reminder.appointment_time;
      if (typeof raw === 'string' && /^\d{1,2}:\d{2}/.test(raw)) {
        hhmm = raw.slice(0, 5); // legacy time-only value
      } else {
        const asDate = raw instanceof Date ? raw : new Date(raw);
        if (!Number.isNaN(asDate.getTime())) {
          hhmm = new Intl.DateTimeFormat('en-US', {
            timeZone: 'America/New_York', hour12: false, hour: '2-digit', minute: '2-digit',
          }).format(asDate);
        }
      }
      const reminderRange = hhmm ? arrivalWindowRange(hhmm) : null;
      if (reminderRange) {
        windowStart = speakClock(reminderRange.split('-')[0]);
        windowEndFromReminder = speakClock(reminderRange.split('-')[1]);
      } else if (hhmm) {
        windowStart = speakClock(hhmm);
      }
    }
  }
  return { windowStart, spokenEnd: windowEnd || windowEndFromReminder };
}

/**
 * Today's (ET) appointment for this customer, with a read-only peek at the
 * tracker lifecycle. Returns model-facing text; never writes.
 */
async function todayEtaText(customerId, { tier = 'redacted', recognisedContact = false } = {}) {
  const redacted = tier !== 'full';
  // PHYSICAL SECURITY: an unverified voice learns NOTHING about today, not even
  // that a visit exists. "Is anyone coming to 42 Oak today?" answered yes/no is
  // the single most abusable disclosure in this lane — it tells a stranger
  // whether a technician (or the resident) will be at that address today. The
  // answer is therefore identical whether or not a visit is on the schedule, so
  // the refusal itself cannot be read as a signal — and the row is never even
  // read.
  if (redacted) {
    const refusal = 'Today\'s schedule is only available for the account the caller\'s own phone number matches. '
      + 'Do NOT say whether a visit is or is not on today\'s schedule for this account, do not state a '
      + 'window, and do not describe any technician\'s status. Tell the caller the account holder can see '
      + 'it in the Waves portal, or the office can go over it with them directly.';
    // ⭐ A RECOGNISED CONTACT IS NOT LEFT WITH NOTHING. The caller's own number
    // sits in a secondary slot on THIS account (spouse, tenant), so the refusal
    // also names the next step: a follow-up with THEM, saved before it is
    // promised. A looked-up third party gets the bare refusal — a capture there
    // records a stranger's number against someone else's question. The added
    // sentence depends only on WHO is calling, never on the schedule, so the
    // refusal still cannot be read as a signal about today.
    if (!recognisedContact) return refusal;
    return `${refusal} This caller's number is a contact on the account, so do not end the call there: `
      + 'say you cannot give today\'s schedule on this call, and in THIS SAME turn save a follow-up for '
      + 'THIS caller with capture_lead so the office goes over it with them. You already have the number '
      + 'they are calling from — do NOT ask for a name, address or email first; call capture_lead now with '
      + 'a one-line summary of what they asked. Promise that follow-up to the caller only after capture_lead '
      + 'confirms it. Never promise that Waves will contact the account holder, and never say the account '
      + 'holder\'s name.';
  }
  const db = require('../../models/db');
  const { etDateString } = require('../../utils/datetime-et');
  const { DISPATCH_OWNED_PENDING_SOURCE_ACTIONS } = require('../call-booking-source-actions');
  const today = etDateString();
  const row = await db('scheduled_services')
    .where({ customer_id: customerId })
    // Exact ET-day equality: scheduled_date is a DATE column, so this is the
    // whole of "today in ET" with no timestamptz window to leak.
    .where('scheduled_date', today)
    .whereNotIn('status', ['cancelled', 'rescheduled'])
    .where((qb) => qb
      .whereNull('source_action')
      .orWhereNotIn('source_action', DISPATCH_OWNED_PENDING_SOURCE_ACTIONS)
      .orWhereNot('status', 'pending')
      .orWhere('customer_confirmed', true))
    // ⭐ A LIVE VISIT OUTRANKS TERMINAL HISTORY FROM THE SAME DAY. Ordering by
    // window_start alone hands back a morning no-show or a completed earlier
    // visit when the customer ALSO has a confirmed replacement later today —
    // and the tool then reports "that visit is finished" for the appointment
    // the caller is actually asking about. Live statuses sort first; among
    // equals the earliest window still wins.
    .orderByRaw(
      "CASE WHEN status IN ('completed','skipped','no_show') THEN 1 ELSE 0 END ASC, window_start ASC"
    )
    .first('id', 'status', 'service_type', 'window_start', 'window_end',
      'track_state', 'en_route_at', 'arrived_at', 'customer_confirmed');
  if (!row) {
    return 'No appointment on the schedule for this account today. Do NOT guess at a time and do NOT '
      + 'claim a technician has left — check get_account_overview for the next scheduled visit instead.';
  }

  // GATE_DAY_ONLY_PROMISE (part D): a visit whose customer was told only the day is stated as the day, never an hour.
  // A failed read: the day-only wording.
  const dayOnly = (await loadDayOnlyCheck(db, [{ ...row, scheduled_date: today }]))(row);
  const [known] = await require('../scheduling/told-window').atToldStart(db, [{ ...row, scheduled_date: today }]);
  const { windowStart, spokenEnd } = await spokenArrivalWindow(db, known, dayOnly);

  const { promptSafe } = require('./relay-context');
  const service = promptSafe(row.service_type, 60);
  const parts = [];
  if (dayOnly) parts.push('There is an appointment on the schedule for today');
  else if (windowStart && spokenEnd) parts.push(`Today's appointment window is ${windowStart} to ${spokenEnd}`);
  else if (windowStart) parts.push(`Today's appointment starts around ${windowStart}`);
  else parts.push('There is an appointment on the schedule for today, but no time window is set on it');
  if (service) parts[0] += ` for ${service}`;
  parts[0] += dayOnly ? `. Arrival window: ${DAY_ONLY_ARRIVAL_NOTE}.` : '.';

  // READ-ONLY tracker peek. Terminal operational status outranks a stale
  // track_state — a completed or cancelled visit is never "on the way".
  const status = String(row.status || '');
  if (TERMINAL_STATUSES.has(status)) {
    parts.push(status === 'completed'
      ? 'That visit is already marked complete for today.'
      : 'That visit is no longer active on today\'s schedule — do not promise an arrival; a team member can sort it out.');
  } else if (String(row.track_state) === COMPLETE_TRACK_STATE) {
    // The tracker reached 'complete' before the operational status did — the
    // work IS done, and "has not started yet" would be flatly wrong.
    parts.push('The technician has finished the visit — the service is complete. The paperwork may take a '
      + 'few more minutes to catch up in the system.');
  } else if (String(row.track_state) === ON_PROPERTY_TRACK_STATE) {
    parts.push('The technician is already at the property.');
  } else if (String(row.track_state) === EN_ROUTE_TRACK_STATE) {
    parts.push('The technician is EN ROUTE right now — on the way to the property.');
  } else {
    parts.push('The technician has not started toward the property yet, so there is no live arrival time. '
      + (dayOnly ? 'Do not state or guess an hour.' : 'Give the window only; never invent a more precise ETA.'));
  }
  return parts.join(' ');
}

// ── get_service_report ─────────────────────────────────────────────────────

/** Resolve a knex query builder, failing toward an empty list. */
function safeRows(query) {
  return Promise.resolve(query).catch(() => []);
}

function parseJson(value) {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function parseArray(value) {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * The customer-facing detail for one completed visit: findings, applications
 * (per APPLICATION — never "per visit"), the customer-safe note, and the
 * sanctioned re-entry sentence. Suppressed entirely for typed reports whose
 * delivery posture is anything but auto_send.
 */
async function serviceReportText(customerId, { visitDate = null, service = null, tier = 'redacted' } = {}) {
  // Per-visit detail is FULL-TIER ONLY (strictly more than the visit summary
  // the redacted tier already withholds), and the tier defaults to redacted so
  // this exported helper cannot fail open.
  if (tier !== 'full') {
    return 'Visit reports are only available for the account whose own phone number the caller is calling '
      + 'from. Do NOT describe any visit, finding, product, or re-entry guidance. Offer to have the office '
      + 'follow up with the account holder.';
  }
  const db = require('../../models/db');
  const { promptSafe, promptSafeUntrusted, speakDate } = require('./relay-context');

  const query = db('service_records')
    .where({ customer_id: customerId })
    .where((qb) => qb.whereNull('status').orWhere('status', 'completed'))
    .orderBy('service_date', 'desc')
    .orderBy('id', 'desc');
  const wanted = String(visitDate || '').trim().slice(0, 10);
  // ⭐ A MALFORMED DATE IS AN ANSWERABLE ERROR, NOT A SILENT OMISSION. Dropping
  // the predicate on "August 1" returned the MOST RECENT report instead — the
  // tool then confidently described the wrong visit. A nonempty date that is
  // not exact ISO is rejected before any query runs.
  if (wanted && !/^\d{4}-\d{2}-\d{2}$/.test(wanted)) {
    return 'That visit date is not in YYYY-MM-DD form, so no report was read. Call get_service_history first '
      + 'and pass the date exactly as it reports it — do NOT describe any visit until then.';
  }
  if (wanted) query.where('service_date', wanted);
  // ⭐ TWO VISITS, ONE DATE — ASK, DON'T GUESS. A date-only filter with .first()
  // silently picked the greatest id; a caller asking about the OTHER service
  // then heard the wrong visit's findings and re-entry guidance. When the date
  // is ambiguous the tool says so and names the services instead of choosing.
  // The `service` discriminator resolves a shared date — without it the
  // disambiguation loop had no exit (the schema only carried visit_date, so
  // the re-call was identical and asked the same question forever).
  const wantedService = String(service || '').trim().slice(0, 60);
  if (wanted) {
    const sameDay = await query.clone().limit(3).select('id', 'service_type');
    if (sameDay.length > 1) {
      const match = wantedService
        ? sameDay.filter((r) => String(r.service_type || '').toLowerCase().includes(wantedService.toLowerCase()))
        : [];
      if (match.length === 1) {
        query.where('id', match[0].id);
      } else {
        const names = sameDay.map((r) => promptSafe(r.service_type, 40)).filter(Boolean).join(' and ');
        return `There is more than one completed visit on that date (${names}). Ask the caller WHICH service they `
          + 'mean, then call get_service_report again with BOTH visit_date and that service name — do not '
          + 'describe either visit until they say.';
      }
    }
  }
  // service_line: the stored line decides whether the technician's own note
  // may be spoken, as on the web report (visitReportCustomerCopy).
  const record = await query.first('id', 'service_date', 'service_type', 'service_line', 'technician_notes',
    'structured_notes', 'status', 'started_at', 'ended_at', 'advisory', 'service_data');
  if (!record) {
    return wanted
      ? 'No completed visit on file for that date on this account. Do not describe a visit that is not on file.'
      : 'No completed visits on file for this account yet.';
  }

  const structured = parseJson(record.structured_notes);
  // THE predicate, imported from routes/services.js rather than re-implemented:
  // any typed delivery posture other than auto_send keeps the report detail off
  // customer surfaces — and the phone is a customer surface.
  // ⭐ PAPER-COMPLIANCE ARTIFACTS ARE NOT VOICE MATERIAL. A WDO inspection or a
  // pre-treatment termite certificate is a regulated DOCUMENT — its language is
  // reviewed, signed, and deliberately conservative, and an AI paraphrase of it
  // over the phone is a new compliance surface nothing here reviews. Those
  // project types stand down before any findings/products/re-entry narrative:
  // the report exists, the office delivers it, nothing gets re-spoken.
  const PAPER_ONLY_PROJECT_TYPES = new Set(['wdo_inspection', 'pre_treatment_termite_certificate']);
  if (structured && PAPER_ONLY_PROJECT_TYPES.has(String(structured.projectType || ''))) {
    return `A visit is on file for ${speakDate(record.service_date) || 'that date'}, and its report is an official `
      + 'inspection document. Do NOT summarize, read from, or characterize it — tell the caller the office will '
      + 'provide the document itself and can answer questions about it.';
  }
  const { isServiceRecordArtifactSuppressed } = require('../portal-service-history');
  if (await isServiceRecordArtifactSuppressed(structured, db, {
    serviceRecordId: record.id,
    scheduledServiceId: record.scheduled_service_id,
    serviceType: record.service_type,
    reportTemplateVersion: record.report_template_version,
  })) {
    return `A visit is on file for ${speakDate(record.service_date) || 'that date'}, but its detailed report is not `
      + 'released for customer delivery. Do NOT describe findings or products. Offer to have the office follow up '
      + 'with the report.';
  }

  const [findings, allProducts] = await Promise.all([
    // ⭐ READ EVERY ROW, THEN CUT AFTER THE FILTERS — the estimates/invoices rule.
    // The spoken cap used to be this query's LIMIT, but the provenance filter
    // below discards title-only raw-note rows AFTER the query: six synthesized
    // rows up front would consume the whole limit and a genuine structured
    // finding behind them was never fetched, so the report said nothing was
    // found. The cap is applied to the FILTERED list instead, and the read
    // takes every finding of the visit (production, 2026-11-20: at most 4 on
    // one visit): on a note record the screen below refuses rows too, so any
    // bound before it could fill with refused rows.
    safeRows(db('service_findings')
      .where({ service_record_id: record.id })
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .select('category', 'severity', 'title', 'detail', 'recommendation')),
    // Columns are the UNION of what the spoken report needs and what
    // buildReentryContext reads (id, applied_at, created_at, application_area,
    // application_method, targets) — one read serves both.
    safeRows(db('service_products')
      .where({ service_record_id: record.id })
      .orderBy('created_at', 'asc')
      .select('id', 'product_name', 'applied_at', 'created_at',
        'application_area', 'application_method', 'targets')),
  ]);

  // The re-entry helper needs EVERY application (its anchor is the latest
  // applied_at); the spoken list is capped for the phone — but the cap is
  // applied AFTER the compliance screen (the estimates/invoices rule): six
  // leading rows whose names all fail complianceSafe must not starve later
  // compliant rows out of the spoken report.
  const reentryApplications = Array.isArray(allProducts) ? allProducts : [];

  // ⭐ PARSER-APPROVED COPY ONLY — this is a REPORT path. AGENTS.md: "Raw
  // `technician_notes` never egress on any report path (parser-approved copy
  // only)" (owner ruling 2026-07-16, report-data.js `legacy` block).
  // customerSafeVisitNotes (context-aggregator.js) is the one rule for every
  // customer render of the note: technicianReportCustomerCopy's reviewed
  // parse alone, the written report's summary source, standing only where
  // the web report lets it (technicianReportDrivesSummary: a completion-time
  // body rejection, a governing typed story that refused the body, the
  // rodent trapping screens; codex r61 #3420, r65), failing CLOSED on
  // unreadable service_data, with the WDO fee scrub and the access-code
  // redactor over the approved copy — parser-approved is not code-free.
  const { customerSafeVisitNotes } = require('../context-aggregator');
  const redactedBody = customerSafeVisitNotes(record);
  const noteText = redactedBody ? promptSafeUntrusted(redactedBody, 240) : null;

  const lines = [`Visit on ${speakDate(record.service_date) || 'an unrecorded date'}`
    + `${record.service_type ? ` — ${promptSafeUntrusted(record.service_type, 60)}` : ''}.`];

  // ⭐ AND THE STRUCTURED FINDINGS TAKE THE COMPLIANCE SCREEN TOO.
  // promptSafeUntrusted blocks prompt injection; it knows nothing about
  // "pet-safe", "EPA-approved" or a fixed drying time. Those are
  // TECHNICIAN-ENTERED fields, the written report screens them with
  // findBannedCustomerCopy (the same list technicianReportCustomerCopy nulls
  // its body on), and speaking them unscreened would extend a banned claim to
  // one more customer surface — the thing AGENTS.md says to sweep for, not add
  // to. A matched line is DROPPED, never paraphrased: the office can go over
  // it, and nothing here is worth inventing safer wording for.
  const { findBannedCustomerCopy } = require('../service-report/activity-indicators');
  // BOTH claim classes: findBannedCustomerCopy is the OUTCOME list
  // (eliminated/guaranteed/pest-free); reentrySafetyClaimFinding is the
  // canonical SAFETY screen ("pet-safe", "family-safe", "EPA-approved",
  // fixed drying minutes) — the compliance rule regex the content pipeline
  // enforces. A "Pet-Safe Barrier" product name passes the first and must
  // still never be spoken.
  const { reentrySafetyClaimFinding } = require('../content/content-guardrails');
  const complianceSafe = (value, max) => {
    const text = promptSafeUntrusted(value, max);
    if (!text) return null;
    const hits = findBannedCustomerCopy(text);
    if (hits.length) {
      logger.warn(`[voice-relay-visit] finding text withheld — banned customer copy (${hits.length} match(es)) on record ${record.id}`);
      return null;
    }
    try {
      if (reentrySafetyClaimFinding(text)) {
        logger.warn(`[voice-relay-visit] finding text withheld — safety/re-entry claim on record ${record.id}`);
        return null;
      }
    } catch {
      return null; // fail closed — an unscreenable line is not spoken
    }
    // ⭐ ACCESS CODES ARE REDACTED ON EVERY FREE-TEXT REPORT FIELD. The
    // provenance filter only suppresses TITLE-ONLY raw-note findings; a
    // structured finding's detail/recommendation or a product's application
    // area is technician free text too, and "lockbox 4417 at the side gate"
    // in a recommendation would be spoken verbatim. Same canonical redactor
    // the transcript and history paths use.
    // FAIL CLOSED: a redactor that cannot run drops the line — an unredacted
    // lockbox code spoken down the phone is the harm this exists to prevent.
    try {
      const { redactAccessCodes } = require('../context-aggregator');
      return typeof redactAccessCodes === 'function' ? redactAccessCodes(text) : null;
    } catch {
      return null;
    }
  };
  // ⭐ PROVENANCE, NOT CATEGORY — the customer report's own rule
  // (ServiceReportDocument.jsx): findings synthesized from RAW technician
  // notes are inserted title-only (detail/recommendation null), and a raw-note
  // title can carry a gate or lockbox code. A finding with structured content
  // came from the findings pipeline; a bare title did not, and it is never
  // spoken. The compliance screen below handles banned copy — this handles
  // where the text CAME FROM. On a record that carries the technician's own
  // note, provenFindingRows also screens each title and keeps a stock-detail
  // row only for a screened label of the record's own form
  // (finding-provenance.js), as the web report does.
  const { provenFindingRows } = require('../service-report/finding-provenance');
  const structuredFindings = provenFindingRows(findings.filter(
    (f) => String((f && f.detail) || '').trim() || String((f && f.recommendation) || '').trim(),
  ), record.structured_notes);
  if (structuredFindings.length) {
    // ⭐ THE CAP RUNS AFTER BOTH SCREENS (provenance above, compliance here) —
    // six leading findings whose every speakable field the compliance screen
    // rejects must not consume the allowance and silence later valid ones. A
    // finding counts toward the cap only when at least one of its fields
    // actually renders.
    const renderable = structuredFindings
      .map((f) => {
        const head = complianceSafe(f.title, 80);
        const detail = complianceSafe(f.detail, 140);
        return {
          line: [head, detail].filter(Boolean).join(': ') || null,
          rec: complianceSafe(f.recommendation, 120),
        };
      })
      .filter((x) => x.line || x.rec)
      .slice(0, SERVICE_REPORT_FINDING_LIMIT);
    const rendered = renderable.map((x) => x.line).filter(Boolean);
    if (rendered.length) lines.push(`What the technician found: ${rendered.join(' | ')}.`);
    const recs = renderable.map((x) => x.rec).filter(Boolean);
    if (recs.length) lines.push(`Recommended next steps: ${recs.join(' | ')}.`);
  }

  if (reentryApplications.length) {
    const rendered = reentryApplications
      .map((p) => {
        // ⭐ THE SAME COMPLIANCE SCREEN THE FINDINGS TAKE. Product names and
        // technician-entered areas/targets are free text too — "Pet-Safe Barrier
        // Spray" in a catalog name is banned customer copy exactly like it is in
        // a finding, and the injection flattener alone does not catch it.
        const name = complianceSafe(p.product_name, 60);
        if (!name) return null;
        const area = complianceSafe(p.application_area, 40);
        const targets = parseArray(p.targets).map((t) => complianceSafe(t, 30)).filter(Boolean).slice(0, 4);
        // Owner rule: "per application", never "per visit".
        return `${name}${area ? ` applied to the ${area}` : ''}${targets.length ? ` for ${targets.join(', ')}` : ''}`;
      })
      .filter(Boolean)
      // Cap AFTER the screen: only rows that actually render count against it.
      .slice(0, SERVICE_REPORT_APPLICATION_LIMIT);
    if (rendered.length) {
      lines.push(`Products used on this application: ${rendered.join('; ')}.`);
    }
  }

  if (noteText) lines.push(`The technician's reviewed report summary: ${noteText}`);

  // COMPLIANCE: the ONLY re-entry wording allowed is the shaping helper's own
  // customerSummary. Never composed, never paraphrased, never "safe".
  try {
    const { buildReentryContext } = require('../service-report/reentry');
    // The products were just read above — hand them over instead of letting
    // buildReentryContext re-query service_products for the same rows. Its own
    // fallback stays intact for every other caller.
    const reentry = await buildReentryContext({
      record: { ...record, applications: reentryApplications },
      knex: db,
    });
    // ⭐ AND THE RENDERED SUMMARY IS NOT ALWAYS SPEAKABLE. With pending targets
    // buildReentrySummary emits "<area> ready at 10:45 AM" — a FIXED re-entry
    // clock figure, which AGENTS.md bans on every customer surface ("never a
    // fixed re-entry/drying minute figure — the idiom is 'safe once dry' +
    // technician confirms timing"). The web report carrying it is a remediation
    // backlog; speaking it would EXTEND the banned class to a new surface,
    // which the same rule calls out explicitly. So the timestamped form is
    // never read out: pending ⇒ the approved idiom, and only the
    // already-ready summary (no time in it) is spoken verbatim.
    const targets = Array.isArray(reentry && reentry.targets) ? reentry.targets : [];
    const pending = targets.filter((t) => t && Date.parse(t.readyAt) > Date.now());
    if (pending.length) {
      lines.push('Re-entry guidance, stated in these words and no others: treated areas are ready to use '
        + 'once they are dry, and the technician confirms timing on site. Do NOT give a clock time, a number '
        + 'of hours, or say anything is "safe".');
    } else {
      // …and even the "ready" branch re-checks the TEXT, not just the clock.
      // The pending test above and buildReentrySummary's own render read
      // Date.now() at different instants, so a target that crosses readiness
      // between them can leave a timestamped summary in hand while this branch
      // believes everything is ready. A rendered clock time never gets spoken,
      // whichever branch produced it.
      const summary = promptSafe(reentry && reentry.customerSummary, 160);
      const carriesAClockTime = /\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b|\b\d{1,2}:\d{2}\b|\b\d+\s*(?:hours?|hrs?|minutes?|mins?)\b/i.test(summary || '');
      if (summary && !carriesAClockTime) {
        lines.push(`Re-entry guidance, stated exactly as written: "${summary}"`);
      } else if (summary) {
        logger.warn(`[voice-relay-visit] re-entry summary withheld — it carries a fixed time (record ${record.id})`);
        lines.push('Re-entry guidance, stated in these words and no others: treated areas are ready to use '
          + 'once they are dry, and the technician confirms timing on site. Do NOT give a clock time, a number '
          + 'of hours, or say anything is "safe".');
      }
    }
  } catch (err) {
    logger.warn(`[voice-relay-visit] re-entry context skipped: ${err.message}`);
  }

  lines.push('Report only what is above. Do not add findings, products, timings, or re-entry advice of your '
    + 'own, and never tell a caller an area or product is "safe".');
  return lines.join(' ');
}

module.exports = {
  todayEtaText,
  serviceReportText,
  speakClock,
  SERVICE_REPORT_FINDING_LIMIT,
  SERVICE_REPORT_APPLICATION_LIMIT,
};
