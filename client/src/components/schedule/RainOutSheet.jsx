// Dispatch-side "Quick Move Appointment" sheet — the admin equivalent of the
// tech app's QuickMoveSheet (pages/tech/TechHomePage.jsx). Moves this visit
// (or the rest of the assigned tech's route) for weather or a schedule delay
// and texts the customer a self-serve reschedule link, optionally with a
// dispatcher-typed note appended (≤200 chars, no link shorteners — server
// enforces). The gated Custom reason flips the note into the FRONT of the
// text (required, 2-segment cap) with the move line + link appended after.
// All logic lives in
// server/services/rain-out.js; this calls the admin endpoints:
//   GET  /admin/dispatch/:id/rain-out-options
//   POST /admin/dispatch/:id/rain-out
// Opened from MobileAppointmentDetailSheet's action section.
//
// Styling matches the light/zinc detail sheet it opens over (not the tech
// app's dark palette) — neutral chrome only, per the admin design spec.

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import useIsMobile from '../../hooks/useIsMobile';
import useModalFocus from '../../hooks/useModalFocus';
import {
  PICK_KEY, customerFirstName, readOptionsAnswer, summarizeCustomerPickResult, summarizeQuickMoveResult, usablePick,
} from '../../lib/quickMoveResult';
import psl from 'psl';
import { TIMEZONE } from '../../lib/timezone';
import { useBestTimes } from './useBestTimes';
import AvailabilityStrip from './AvailabilityStrip';
import { showScheduleSaveNotice } from './ScheduleSaveNotice';
import RouteShiftNotice from './RouteShiftNotice';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

// Same reasons the tech sheet offers; rain-out.js maps each to a
// customer-facing lead in the SMS. The non-weather reasons render only when
// the options payload says the server gate (GATE_QUICKMOVE_EXTRA_REASONS)
// is on — the server rejects the codes otherwise. "No-show" here is the
// SOFT path (visit rebooked + texted); the terminal Mark-as-no-show action
// on the detail sheet keeps the fee/notice machinery.
const RAIN_REASONS = [
  { code: 'weather_rain', label: 'Rain' },
  { code: 'weather_lightning', label: 'Thunderstorms & lightning' },
  { code: 'weather_flood', label: 'Flooding / flood watch' },
  { code: 'weather_tropical', label: 'Tropical storm' },
  { code: 'weather_hurricane', label: 'Hurricane' },
  { code: 'weather_wind', label: 'High winds' },
  { code: 'weather_heat', label: 'Extreme heat' },
];
const EXTRA_REASONS = [
  { code: 'running_late', label: 'Running late' },
  { code: 'equipment_issue', label: 'Equipment trouble' },
  { code: 'tech_emergency', label: 'Emergency' },
  { code: 'tech_sick', label: 'Tech sick' },
  { code: 'tech_injury', label: 'Tech injury' },
  { code: 'customer_noshow', label: 'No-show' },
  // Single stop only, like No-show (server enforces gate_route_scope);
  // the SMS adds a portal nudge so the customer can put gate access on
  // file, then the reschedule link.
  { code: 'gate_locked', label: "Can't access gate" },
];
const EXTRA_REASON_CODES = new Set(EXTRA_REASONS.map((r) => r.code));
// Custom reason (rendered only when the options payload says
// GATE_QUICKMOVE_CUSTOM_REASON is on AND the template row is live): the
// dispatcher's message opens the SMS and the templated move line +
// reschedule link close it. Single stop only; the assembled text is capped
// at 2 SMS segments — the same cap a preset reason's notice + appended
// note is held to. The live counter is SERVER-rendered via the
// sms-preview endpoint (no client render mirrors), and commit()
// re-renders and enforces fail-closed.
const CUSTOM_REASON = 'custom';

// Friendly copy for the server's structured rejections.
const ERROR_COPY = {
  noshow_route_scope: 'No-show moves apply to this stop only.',
  gate_route_scope: 'Gate-access moves apply to this stop only.',
  target_not_later: 'Running late needs a time after the current window — pick a later slot.',
  note_too_long: 'Note is too long — keep it under 200 characters.',
  note_link_blocked: "Links can't go in the note — the text already includes the reschedule link.",
  note_guard_blocked: 'That note would trip the SMS safety guard — avoid {braces} and the words null, undefined, or 1970.',
  note_compliance_blocked: 'That wording isn’t allowed in customer texts — no "safe" claims (say "safe once dry — your technician confirms timing"), no EPA-approved, no fixed re-entry times.',
  note_invalid: 'That note could not be sent — plain text only.',
  custom_route_scope: 'Custom messages apply to this stop only.',
  custom_requires_note: 'Write the message — it becomes the front of the text.',
  note_too_many_segments: 'That message would send as 3+ SMS segments — shorten it to fit 2.',
  custom_message_unavailable: 'The custom-message text template is turned off — use a preset reason.',
  note_cap_unavailable: "Couldn't check the text's length just now — try again in a moment.",
};

// Mirrors of the server's note guards (rain-out.js sanitizeCustomerNote) —
// advisory here so the dispatcher sees the problem before tapping Move;
// the server is the enforcer.
const NOTE_MAX_CHARS = 200;
const NOTE_SHORTENER_RE = /(?:^|[^a-z0-9-])(?:bit\.ly|tinyurl\.com|goo\.gl|t\.co|ow\.ly|is\.gd|buff\.ly|rb\.gy|tiny\.cc|cutt\.ly|shorturl\.at|rebrand\.ly)(?:$|[^a-z0-9-])/i;
// No URL of ANY kind in a note (shortener blocklists can't be complete) —
// the moved SMS already carries the tokenized reschedule link. Mirrors the
// server: scheme://, www., host.tld+path, IPv4; bare hosts are validated
// against the SAME public-suffix list the server uses (psl) below.
const NOTE_URL_RE = new RegExp([
  '\\b[a-z][a-z0-9+.-]*://\\S+',
  '(?:^|[^a-z0-9.-])www\\.\\S+',
  '(?:^|[^a-z0-9.-])[a-z0-9][a-z0-9-]*(?:\\.[a-z0-9-]+)*\\.[a-z]{2,}[/?#]\\S',
  '(?:^|[^0-9.])(?:\\d{1,3}\\.){3}\\d{1,3}(?:[:/?#]\\S*)?(?=$|[^0-9])',
].join('|'), 'i');
// Same bare-host detection as the server's containsBareHost (rain-out.js):
// dot-joined candidates confirmed against the public-suffix list; unicode
// hosts punycoded via the browser's URL parser first.
const NOTE_HOST_TOKEN_RE = /(?:^|[^a-z0-9.-])([a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)+)(?=$|[^a-z0-9-])/gi;
const NOTE_UNICODE_HOST_TOKEN_RE = /([\p{L}\p{N}][\p{L}\p{N}-]*(?:\.[\p{L}\p{N}-]+)+)/gu;
function noteContainsBareHost(text) {
  for (const m of String(text).matchAll(NOTE_HOST_TOKEN_RE)) {
    if (psl.isValid(m[1].toLowerCase())) return true;
  }
  for (const m of String(text).matchAll(NOTE_UNICODE_HOST_TOKEN_RE)) {
    if (/^[\x20-\x7F]+$/.test(m[1])) continue;
    try {
      const ascii = new URL(`http://${m[1]}`).hostname;
      if (ascii && psl.isValid(ascii)) return true;
    } catch { /* not a parseable host — prose */ }
  }
  return false;
}
// Mirror of the outbound sms-guard (server/services/sms-guard.js): bodies
// containing unsubstituted {vars} or broken-render markers are rejected at
// send time, AFTER the move would have committed.
const NOTE_UNSUBBED_VAR_RE = /\{\s*[a-z][a-z0-9_]{0,40}\s*\}/;
const NOTE_BROKEN_SUBSTRINGS = ['undefined', '[object object]', 'nan/nan', 'invalid date', '1970'];
function noteGuardTrips(note) {
  if (NOTE_UNSUBBED_VAR_RE.test(note)) return true;
  const lower = note.toLowerCase();
  if (NOTE_BROKEN_SUBSTRINGS.some((s) => lower.includes(s))) return true;
  return /\bnull\b/i.test(note);
}
// Mirror of the compliance hard rules (customer-copy-compliance.js): no
// "safe" claims outside the drying/protective idioms, EPA-registered/
// -exempt only, no fixed re-entry timing.
// The dry idiom ("safe once dry") is only allowed when the copy ALSO says
// the technician confirms timing — same rule the canonical server checker
// (social-media.js complianceLanguageIssues) enforces, so the mirror never
// green-lights wording the server then rejects.
// Mirror of the canonical exemption: the confirmation's OBJECT must be
// drying/re-entry timing ("confirms the gate code" does not exempt;
// "when"/"ready" only count tied to drying/safety so "gate code is
// ready" doesn't either — keep in sync with TECH_CONFIRM_CONTEXT_RE).
const NOTE_TECH_CONFIRM_RE = /\btech(?:nician)?s?\b(?:(?!\s(?:and|but|or|nor|so|yet|while|then)\s)[^.!?,;\n]){0,40}\b(?:will\s+let\s+you\s+know(?=\s*(?:$|[.!?,;\n])|\s+when\b)|(?:confirm\w*|advise\w*|tells?\b|will\s+tell\b)(?:\s+(?:you|us|the|a|an|your|our|it['’]s|its|it|is|are|exact|precise|estimated))*\s+(?:dr(?:y|ies|ying)(?:[\s-]+tim(?:e|es|ing))?|re-?ent\w*(?:[\s-]+tim(?:e|es|ing))?|tim(?:e|es|ing)|when\s+(?:it\s+is\s+|it['’]s\s+)?(?:dry|safe)\b|when(?=\s*(?:$|[.!?,;\n]))|ready\s+for\s+re-?ent\w*)\b)|(?:^|[.!?\n,;:—–-]\s*|\b(?:the|your|our|exact|drying|dry|re-?entry)[\s-]+)timing\b(?:(?!\s(?:and|but|or|nor|so|yet|while|then)\s)[^.!?,;\n]){0,30}\bconfirm\w*\s+by\s+(?:your\s+|our\s+|the\s+)?tech(?:nician)?s?\b/i;
// A confirmation about appointment logistics ("confirms arrival timing")
// is not a drying confirmation — stripped before the confirm test. Gap is
// tempered so "confirms DRYING time at the appointment" survives. Both
// orders stripped: verb-first and passive noun-first ("appointment
// timing will be confirmed").
const NOTE_UNRELATED_CONFIRM_RE = /\b(?:confirm\w*|advise\w*|tells?|will\s+(?:tell|let\s+you\s+know))(?:(?!\b(?:dr(?:y|ies|ying)|re-?ent))[^.!?\n]){0,25}\b(?:arrival|appointment|visit|schedule|scheduling|start|eta)\b(?:[^.!?\n]{0,15}\btim(?:es?|ing)?\b)?|\b(?:arrival|appointment|visit|schedule|scheduling|start|eta)\b[^.!?\n]{0,15}\btim(?:es?|ing)?\b(?:(?!\b(?:dr(?:y|ies|ying)|re-?ent))[^.!?\n]){0,30}\b(?:confirm\w*|advise\w*)/gi;
// Verbatim mirrors of the canonical strips (social-media.js
// SAFE_DRY_IDIOM_RE / SAFE_FROM_PEST_RE / WORKER_SAFETY_RE /
// WELL_WISH_SAFE_RE — keep in sync). The server checks the note with
// impliedTreatmentContext (the note always rides a treatment SMS), so any
// remaining "safe"/"safety" blocks WITHOUT needing a product word in the
// same sentence — the strips are what keep well-wishes ("stay safe out
// there!") and protective idioms from tripping it.
const NOTE_SAFE_DRY_IDIOM_RE = /\bsafe\s*[—–,-]?\s*(?:once|when)\s+(?:completely\s+|fully\s+)?dry\b/gi;
const NOTE_SAFE_FROM_RE = /\bsafe(?:ly|ty)?\s+from\s+[\w'-]+(?:\s+(?:and|or)\s+[\w'-]+)?/gi;
const NOTE_WORKER_SAFETY_RE = /\b(?:technicians?|applicators?|staff|crew|team)\b[^.!?\n]*\b(?:stay(?:ing)?|keep(?:ing)?|remain(?:ing)?|be)\s+safe(?:ly)?\b/gi;
const NOTE_WELL_WISH_SAFE_RE = /\b(?:stay|be|drive|travel|get\s+home)\s+safe(?:ly)?\b/gi;
const NOTE_SAFETY_WORD_RE = /\bsafe(?:ly|ty)?\b/i;
// Verbatim mirror of the canonical SAFETY_OVERCLAIMS (social-media.js —
// keep in sync): guarantees, 100%, pet/kid-safe, EPA-approved (incl.
// dotted "E.P.A."). Only APPROVED-status EPA claims block — "Following
// EPA label directions" is compliant and must stay enabled.
const NOTE_SAFETY_OVERCLAIMS_RE = /\b(?:guarante(?:e[ds]?|ing)|100\s*%\s*(?:effective|safe|eliminat)|completely\s+safe|risk[\s-]*free|no\s+side\s+effects|(?:pet|kid|child|family)[\s-]*(?:and[\s-]*(?:pet|kid|child|family)[\s-]*)?safe|safe\s+(?:for|around)\s+(?:your\s+|the\s+|our\s+)?(?:pets?|kids?|children|famil(?:y|ies))|E\.?\s*P\.?\s*A\b\.?[\s-]*approved|approved\s+by\s+(?:the\s+)?E\.?\s*P\.?\s*A\b)\b/i;
// Verbatim copies of the canonical clause-level timing rules
// (social-media.js TIMING_DURATION_RE / REENTRY_CONTEXT_RE /
// AGRONOMIC_EXEMPT_RE — keep in sync) so the inline advisor recognizes
// everything the server rejects: spelled-out durations ("two hours"),
// clock times, and the full re-entry phrasing set.
const NOTE_TIMING_DURATION_RE = /\b(?:\d+(?:\.\d+)?\s*(?:[-–]\s*(?:\d+(?:\.\d+)?\s*)?)?(?:minutes?|mins?|seconds?|secs?|hours?|hrs?|m|h|s)\b|(?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[\s-](?:one|two|three|four|five|six|seven|eight|nine))?|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|ten|eleven|twelve|an?|one|two|three|four|five|six|seven|eight|nine|several|a[\s-]+few|(?:a[\s-]+)?couple(?:[\s-]+of)?)[\s-]+(?:minutes?|mins?|seconds?|secs?|hours?|hrs?)|half[\s-]+(?:an[\s-]+)?hour|\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)\b|\d{1,2}:\d{2}\b)/i;
// Mirror of TIMING_STRICT_DURATION_RE (durations only, no clock times).
const NOTE_TIMING_STRICT_RE = /\b(?:\d+(?:\.\d+)?\s*(?:[-–]\s*(?:\d+(?:\.\d+)?\s*)?)?(?:minutes?|mins?|seconds?|secs?|hours?|hrs?|m|h|s)\b|(?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[\s-](?:one|two|three|four|five|six|seven|eight|nine))?|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|ten|eleven|twelve|an?|one|two|three|four|five|six|seven|eight|nine|several|a[\s-]+few|(?:a[\s-]+)?couple(?:[\s-]+of)?)[\s-]+(?:minutes?|mins?|seconds?|secs?|hours?|hrs?)|half[\s-]+(?:an[\s-]+)?hour)/i;
const NOTE_REENTRY_CONTEXT_RE = /\bre-?ent\w*|\b(?:dry(?:ing|s)?|dries)\b|\bsafe(?:ly|ty)?\b|\benter(?:ing)?\b[^.!?\n]{0,30}\b(?:treated|areas?|lawn|yard|home|house)\b|\b(?:treated|areas?|lawn|yard|home|house)\b[^.!?\n]{0,30}\benter(?:ing)?\b|\b(?:off|inside|indoors|away|out\s+of)\b[^.!?\n]*\b(?:treated|lawn|grass|yard|areas?|surfaces?)\b|\b(?:treated|lawn|grass|yard)\b[^.!?\n]*\b(?:off|inside|indoors|away|avoid\w*|back)\b|\b(?:pets?|kids?|children|famil\w+)\b[^.!?\n]*\b(?:off|inside|indoors|away|back|out(?:side)?)\b|\b(?:avoid\w*|no\s+entry)\b[^.!?\n]*\b(?:treated|areas?|lawn|yard)\b|\bwalk\w*\b[^.!?\n]{0,30}\b(?:treated|lawn|grass|yard)\b|\b(?:you|your\s+family|residents?|occupants?|everyone)\b[^.!?\n]{0,20}\breturn\w*\b|^\s*return(?:ing)?\b/i;
const NOTE_AGRONOMIC_RE = /\b(?:mow\w*|water\w*|irrigat\w*|fertiliz\w*|seed\w*|overseed\w*|aerat\w*|rain)\b/i;
// Mirror of the server's IMPLIED_REENTRY_DIRECTIVE_RE: a keep-away
// directive whose object may be implicit ("Stay off for 30 minutes" after
// "We treated the lawn.") — the treated-area noun can live in another
// sentence, so the directive alone counts under implied context.
const NOTE_IMPLIED_DIRECTIVE_RE = /\b(?:stay|keep|remain|wait)\b[^.!?\n]{0,30}\b(?:off|out|inside|indoors|away)\b|\bavoid\w*\b|\bout\s+of\b|\baway\s+from\b|\bno\s+entry\b|\bre-?ent\w*\b|\bbefore\s+(?:re-?)?enter\w*\b|\b(?:don['’]t|do\s+not|cannot|can['’]t|never|no)\s+(?:re-?)?enter\w*\b|\benter\w*\s+(?:for|in|until|after)\b|\b(?:go(?:ing)?|head(?:ing)?)\s+back\b/i;
// Mirror of IMPLIED_NONTREATMENT_RE: weather/premises clauses are advice
// about the weather, not implicit re-entry — implied route only.
const NOTE_IMPLIED_NONTREATMENT_RE = /\b(?:lightning|storms?|rain\w*|wind\w*|hail|thunder\w*|flood\w*|weather|heat|traffic|entrance|driveway|road|street|parking|office|gate)\b/i;
// Explicit treatment context overrides the premises exemption (r22).
const NOTE_TREATMENT_WORD_RE = /\btreat\w*\b/i;
// Protective ADVICE ("keep your pets safe indoors during the storm") is
// not a product claim — stripped only when the sentence carries no
// product word, same guard as the server (PRODUCT_CONTEXT_RE mirror).
const NOTE_PROTECTIVE_ADVICE_RE = /\b(?:keep(?:s|ing)?|stay(?:s|ing)?|remain(?:s|ing)?|be)\b[^.!?\n]{0,25}\bsafe(?:ly)?\b/gi;
const NOTE_PRODUCT_CTX_RE = /\b(?:pesticides?|products?|treatments?|sprays?(?:ing)?|chemicals?|applications?|pest\s+control|exterminat\w*)\b/i;
// Same sentence split as the server: decimals masked first so "1.5
// hours" stays one sentence — no lookbehind (fatal parse on Safari
// <16.4).
function noteSentences(note) {
  return note
    .replace(/(\d)\.(?=\d)/g, '$1\u0001')
    .split(/[.!?\n]+/)
    .map((s) => s.replace(/\u0001/g, '.'));
}
// Same clause walk as the canonical checker (sentence → clause on
// commas/semicolons/conjunctions; agronomic clauses exempt). A split
// instruction ("Stay off. Wait 30 minutes.") is one instruction: a
// qualifying directive in the ADJACENT clause governs a bare duration
// (directive-only — never the standalone dry/safe REENTRY words, so
// "Stay dry! See you at 2:30." stays sendable).
function noteTimingTrips(note) {
  const clauses = noteSentences(note)
    .flatMap((s) => s.split(/[,;]+|\s+(?:and|but|while|then)\s+/i))
    .filter((c) => c.trim());
  // Treatment context in an adjacent clause carries into the premises
  // exemption; adjacency propagation needs a DURATION figure, never an
  // arrival clock ("Please wait inside. We will arrive at 2:30." passes).
  const treatmentNear = (i) => [clauses[i], clauses[i - 1], clauses[i + 1]]
    .some((c) => c && (NOTE_TREATMENT_WORD_RE.test(c) || NOTE_PRODUCT_CTX_RE.test(c)));
  const qualifies = (i) => NOTE_IMPLIED_DIRECTIVE_RE.test(clauses[i])
    && (!NOTE_IMPLIED_NONTREATMENT_RE.test(clauses[i]) || treatmentNear(i));
  for (let i = 0; i < clauses.length; i++) {
    const clause = clauses[i];
    if (!NOTE_TIMING_DURATION_RE.test(clause)) continue;
    const governed = NOTE_REENTRY_CONTEXT_RE.test(clause)
      || qualifies(i)
      || (NOTE_TIMING_STRICT_RE.test(clause)
        && ((i > 0 && qualifies(i - 1))
          || (i + 1 < clauses.length && qualifies(i + 1))));
    if (governed && !NOTE_AGRONOMIC_RE.test(clause)) return true;
  }
  return false;
}
function noteComplianceTrips(note) {
  const idiomAllowed = NOTE_TECH_CONFIRM_RE.test(note.replace(NOTE_UNRELATED_CONFIRM_RE, '.'));
  // Per-sentence walk, same order of strips as the server: the
  // protective-advice strip is sentence-scoped (guarded on that
  // sentence's product context), so the whole-note shortcut no longer
  // holds.
  for (const sentence of noteSentences(note)) {
    if (!sentence.trim()) continue;
    let scope = (idiomAllowed ? sentence.replace(NOTE_SAFE_DRY_IDIOM_RE, '') : sentence)
      .replace(NOTE_SAFE_FROM_RE, '')
      .replace(NOTE_WORKER_SAFETY_RE, '');
    // Well-wish/advice strips only apply when the sentence names no
    // product — "Treatment will be safe" keeps its claim (r17).
    if (!NOTE_PRODUCT_CTX_RE.test(sentence)) {
      scope = scope
        .replace(NOTE_WELL_WISH_SAFE_RE, '')
        .replace(NOTE_PROTECTIVE_ADVICE_RE, '');
    }
    if (NOTE_SAFETY_WORD_RE.test(scope)) return true;
  }
  if (NOTE_SAFETY_OVERCLAIMS_RE.test(note)) return true;
  return noteTimingTrips(note);
}
// Mirror of the server's foldForCompliance (rain-out.js — keep in sync):
// NFKC + default-ignorable characters stripped, so invisible joiners
// can't hide "1970"/"safe" from the guard and compliance mirrors — the
// server folds before ITS checks, and the advisor must see the same text.
const NOTE_FOLD_RE = /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFE00-\uFE0F\uFEFF]/g;
function foldNote(raw) {
  return String(raw).normalize('NFKC').replace(NOTE_FOLD_RE, '');
}
// Same canonicalization the server runs before the shortener test —
// encoded/unicode-dot hosts (`bit%2ely`, `bit。ly`) resolve to real links.
function normalizeForLinkCheck(raw) {
  let out = String(raw).normalize('NFKC');
  out = out.replace(/[\u3002\uFF0E\uFF61]/g, '.');
  out = out.replace(/[\u200B-\u200D\u2060\uFEFF]/g, '');
  for (let i = 0; i < 3; i++) {
    let decoded;
    try { decoded = decodeURIComponent(out); } catch { break; }
    if (decoded === out) break;
    out = decoded;
  }
  return out;
}

// Sentinel selection key for the custom-time option (distinct from the preset
// keys, which are `${kind}:${date}:${start}`).
const CUSTOM_KEY = 'custom';

function hhmmToMin(v) {
  const m = String(v || '').match(/^(\d{1,2}):(\d{2})/);
  return m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : null;
}

function minToHHMM(total) {
  const c = Math.max(0, Math.min(23 * 60 + 59, total));
  return `${String(Math.floor(c / 60)).padStart(2, '0')}:${String(c % 60).padStart(2, '0')}`;
}

// A custom start snapped to an on-the-hour 1-hour block — matches the server's
// oneHourWindow so what the dispatcher picks is exactly what gets booked.
function hourWindow(startHHMM) {
  const m = hhmmToMin(startHHMM);
  if (m == null) return null;
  const onHour = Math.floor(m / 60) * 60;
  return { start: minToHHMM(onHour), end: minToHHMM(onHour + 60) };
}

function fmtTime(hhmm) {
  const m = hhmmToMin(hhmm);
  if (m == null) return hhmm;
  const h = Math.floor(m / 60);
  const mm = m % 60;
  const h12 = h % 12 || 12;
  return `${h12}:${String(mm).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
}

function fmtDateLabel(dateStr, todayStr) {
  if (!dateStr) return '';
  if (dateStr === todayStr) return 'Today';
  const d = new Date(`${dateStr}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return dateStr;
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: TIMEZONE });
}

function authHeaders() {
  return {
    Authorization: `Bearer ${localStorage.getItem('waves_admin_token')}`,
    'Content-Type': 'application/json',
  };
}

// "Let {first} pick a day": the one MOVE TO row
// that hands the visit to the customer instead of booking a time. Styled like
// the preset rows above it; the muted second line names what the text offers.
function PickRow({ first, pick, active, onClick }) {
  return (
    <button
      type="button"
      onClick={onClick}
      style={{
        textAlign: 'left', padding: '11px 13px', borderRadius: 10, fontSize: 14, fontWeight: 500,
        border: `1px solid ${active ? '#18181B' : '#D4D4D8'}`,
        background: active ? '#F4F4F5' : '#FFFFFF', color: '#18181B', cursor: 'pointer',
        display: 'flex', flexDirection: 'column', gap: 2,
      }}
    >
      <span>{`Let ${first} pick a day`}</span>
      <span style={{ color: '#71717A', fontWeight: 400 }}>{`Texts ${first} 6 route-fit times · pick by ${pick.pickByLabel}`}</span>
    </button>
  );
}

// The text the customer gets, shown while the pick row is selected. The text
// is fixed per reason, so there is no note box in this mode.
function MoveSmsPreview({ first, previewBody, labelStyle }) {
  if (!previewBody) return null;
  return (
    <div data-testid="quick-move-sms-preview" style={{ marginBottom: 14 }}>
      <div style={labelStyle}>{`${first.toUpperCase()} GETS THIS TEXT`}</div>
      <div style={{
        background: '#FAFAFA', border: '0.5px solid #D4D4D8', borderRadius: 10, padding: '10px 12px',
        fontSize: 14, color: '#18181B', whiteSpace: 'pre-line', overflowWrap: 'anywhere',
      }}
      >
        {previewBody}
      </div>
    </div>
  );
}

function noteFooterBudget(smsSeg, note, isCustomReason, overBudget) {
  if (smsSeg && (isCustomReason || note.trim().length > 0 || overBudget)) {
    const label = smsSeg.remaining >= 0 ? `${smsSeg.remaining} left` : `${-smsSeg.remaining} over`;
    return { text: `${label} · 2-segment limit`, alert: overBudget };
  }
  return note.length > 0 ? { text: `${note.length}/${NOTE_MAX_CHARS}`, alert: false } : null;
}

function MoveNoteFooter({ smsSeg, note, isCustomReason, noteBlocked, noteBlockedCopy, overBudget, scope, routeCount }) {
  let messageNode = null;
  if (noteBlocked) {
    messageNode = <span style={{ color: '#B91C1C' }}>{noteBlockedCopy}</span>;
  } else if (overBudget) {
    messageNode = <span style={{ color: '#B91C1C' }}>{ERROR_COPY.note_too_many_segments}</span>;
  } else if (isCustomReason) {
    messageNode = 'Sent as: "Hi {name}, " + your message, then the new time + link. Leave blank for the standard move text.';
  } else if (scope === 'route' && routeCount > 0 && note.trim()) {
    messageNode = "Note goes to this stop's customer only — the rest of the route gets the standard text.";
  }
  const budget = noteFooterBudget(smsSeg, note, isCustomReason, overBudget);
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, marginTop: 4, fontSize: 14, color: '#71717A' }}>
      <span>{messageNode}</span>
      {budget && (
        <span style={{ flexShrink: 0, color: budget.alert ? '#B91C1C' : '#71717A' }}>
          {budget.text}
        </span>
      )}
    </div>
  );
}

function MoveNotificationSection({
  first, notify, onToggleNotify, smsSeg, note, onChangeNote,
  isCustomReason, noteBlocked, noteBlockedCopy, overBudget, scope, routeCount, labelStyle,
}) {
  const fieldLabel = isCustomReason ? 'Your message (optional)' : 'Add a note to the text (optional)';
  const placeholder = isCustomReason
    ? 'Your message (optional) — the text already says hi, so skip the greeting; leave blank for the standard move text'
    : 'Add a note to the text (optional) — added to the end of the message';
  const borderColor = (noteBlocked || overBudget) ? '#DC2626' : '#D4D4D8';
  return (
    <>
      <label style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: notify ? 10 : 18, cursor: 'pointer', fontSize: 14, color: '#18181B' }}>
        <input type="checkbox" checked={notify} onChange={(e) => onToggleNotify(e.target.checked)} style={{ width: 18, height: 18 }} />
        Text the customer about this move
      </label>
      {notify && (
        <>
          <MoveSmsPreview first={first} previewBody={smsSeg?.previewBody} labelStyle={labelStyle} />
          <div style={{ marginBottom: 18 }}>
            <textarea
              value={note}
              onChange={(e) => onChangeNote(e.target.value)}
              maxLength={NOTE_MAX_CHARS}
              rows={isCustomReason ? 3 : 2}
              aria-label={fieldLabel}
              placeholder={placeholder}
              style={{
                width: '100%', boxSizing: 'border-box', padding: '10px 12px', borderRadius: 10,
                fontSize: 14, border: `1px solid ${borderColor}`,
                background: '#FFFFFF', color: '#18181B', fontFamily: 'inherit', resize: 'vertical',
              }}
            />
            <MoveNoteFooter
              smsSeg={smsSeg}
              note={note}
              isCustomReason={isCustomReason}
              noteBlocked={noteBlocked}
              noteBlockedCopy={noteBlockedCopy}
              overBudget={overBudget}
              scope={scope}
              routeCount={routeCount}
            />
          </div>
        </>
      )}
    </>
  );
}

function PickPreview({ first, pick, reason, labelStyle }) {
  return (
    <>
      <div style={labelStyle}>{`${first.toUpperCase()} GETS THIS TEXT`}</div>
      <div style={{
        background: '#FAFAFA', border: '0.5px solid #D4D4D8', borderRadius: 10, padding: '10px 12px',
        fontSize: 14, color: '#18181B', whiteSpace: 'pre-line', marginBottom: 8,
      }}
      >
        {pick.previewByReason?.[reason]}
      </div>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, marginBottom: 18, fontSize: 14, color: '#71717A' }}>
        <span>No note in this mode.</span>
        {pick.segments && <span style={{ flexShrink: 0 }}>{`${pick.segments.remaining} left · 2-segment limit`}</span>}
      </div>
    </>
  );
}

function RainOutCloseButton({ busy, onClick }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      aria-label="Close"
      style={{
        background: 'transparent', border: 'none', color: '#71717A', fontSize: 24,
        cursor: busy ? 'default' : 'pointer', minWidth: 44, minHeight: 44,
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        opacity: busy ? 0.5 : 1,
      }}
    >
      ×
    </button>
  );
}

function RainOutFooterActions({ busy, moveLocked, pickSelected, committed, first, onCancel, onCommit }) {
  return (
    <div style={{ display: 'flex', gap: 10 }}>
      <button
        type="button"
        onClick={onCancel}
        disabled={busy}
        style={{
          flex: 1, padding: '13px 20px', borderRadius: 9999, fontSize: 15, fontWeight: 500,
          border: '1px solid #E4E4E7', background: '#FFFFFF', color: '#18181B',
          cursor: busy ? 'default' : 'pointer', opacity: busy ? 0.5 : 1,
        }}
      >
        Cancel
      </button>
      <button
        type="button"
        onClick={onCommit}
        disabled={moveLocked}
        style={{
          flex: 2, padding: '13px 20px', borderRadius: 9999, fontSize: 15, fontWeight: 500,
          border: '1px solid #18181B', background: '#18181B', color: '#FFFFFF',
          cursor: moveLocked ? 'default' : 'pointer',
          opacity: moveLocked ? 0.5 : 1,
        }}
      >
        {pickSelected
          ? (busy ? 'Sending…' : committed ? 'Sent' : `Text ${first} to pick a day`)
          : (busy ? 'Moving…' : committed ? 'Moved' : 'Move appointment')}
      </button>
    </div>
  );
}

function RainOutInitialErrorActions({ visible, onCancel, onRetry }) {
  if (!visible) return null;
  return (
    <div style={{ display: 'flex', gap: 10, marginTop: 12 }}>
      <button
        type="button"
        onClick={onCancel}
        style={{
          flex: 1, padding: '13px 20px', borderRadius: 9999, fontSize: 15, fontWeight: 500,
          border: '1px solid #E4E4E7', background: '#FFFFFF', color: '#18181B', cursor: 'pointer',
        }}
      >
        Cancel
      </button>
      <button
        type="button"
        onClick={onRetry}
        style={{
          flex: 1, padding: '13px 20px', borderRadius: 9999, fontSize: 15, fontWeight: 500,
          border: '1px solid #18181B', background: '#18181B', color: '#FFFFFF', cursor: 'pointer',
        }}
      >
        Retry
      </button>
    </div>
  );
}

function isSlotVisibleForReason(opt, reasonCode, currentStartMin) {
  if (reasonCode !== 'running_late' || opt.kind !== 'same_day' || currentStartMin == null) return true;
  const startMin = hhmmToMin(opt.window && opt.window.start);
  return startMin != null && startMin > currentStartMin;
}

function effectiveInitialReason(opts, requestedReason) {
  return EXTRA_REASON_CODES.has(requestedReason) && !opts?.extraReasonsEnabled ? 'weather_rain' : requestedReason;
}

const safeArray = (v) => (Array.isArray(v) ? v : []);

function initialReasonAndSlot(answer, requestedReason) {
  const opts = answer.options;
  const reason = effectiveInitialReason(opts, requestedReason);
  if (!opts || answer.selectedKey === PICK_KEY || opts.customerPickOnly) {
    return { reason, selectedKey: answer.selectedKey };
  }
  const pickShown = Boolean(usablePick(opts, reason));
  const currentStartMin = hhmmToMin(opts.service?.window?.start);
  const pool = pickShown ? safeArray(opts.sameDay) : [...safeArray(opts.sameDay), ...safeArray(opts.days)];
  const visible = pool.filter((opt) => isSlotVisibleForReason(opt, reason, currentStartMin));
  const keyOf = (opt) => `${opt.kind}:${opt.date}:${opt.window.start}`;
  const match = visible.find((opt) => keyOf(opt) === answer.selectedKey) || visible[0];
  return { reason, selectedKey: match ? keyOf(match) : (pickShown ? PICK_KEY : null) };
}

function applyInitialSlot(answer, reason, setReason, setSelectedKey) {
  const initial = initialReasonAndSlot(answer, reason);
  if (initial.reason !== reason) setReason(initial.reason);
  setSelectedKey(initial.selectedKey);
}

// `allowRouteScope` false (a non-admin login, which POST /rain-out refuses
// scope 'route' for): this stop only, no whole-route chip.
export default function RainOutSheet({ service, initialReason, onClose, onDone, allowRouteScope = true }) {
  const isMobile = useIsMobile();
  // Shared dialog focus contract (hooks/useModalFocus): focus moves into the
  // sheet on open, Tab stays inside, Escape closes it, and focus returns to the
  // control that opened it. Escape runs the same closeIfIdle as Cancel / the ×,
  // blocking dismissal while a commit POST is in flight.
  const [busy, setBusy] = useState(false);
  const closeIfIdle = useCallback(() => {
    if (!busy) onClose?.();
  }, [busy, onClose]);
  const dialogRef = useModalFocus(true, closeIfIdle);
  const customDateId = useId();
  const customStartId = useId();
  const [options, setOptions] = useState(null);
  const [error, setError] = useState('');
  const [reason, setReason] = useState(() => initialReason || 'weather_rain');
  const [selectedKey, setSelectedKey] = useState(null);
  const [scope, setScope] = useState('job');
  const [notify, setNotify] = useState(true);
  // Optional dispatcher note appended to the end of the customer text.
  const [note, setNote] = useState('');
  // Latched once a move has COMMITTED but the sheet stays open to show an
  // attention-required result (failed stop / un-texted / advisory overlap):
  // the Move button must not fire a second move — a same-day retry would
  // re-commit the already-moved visit and text the customer again.
  const [committed, setCommitted] = useState(false);
  // Custom on-the-hour time — dispatcher-typed instead of a preset pill.
  const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: TIMEZONE });
  const [customDate, setCustomDate] = useState(todayStr);
  const [customStart, setCustomStart] = useState('');

  // Keep rain-OK stops: the server drops all-rain-OK stops from the
  // "rest of route" count and badges for a RAIN move only, so the fetch says
  // when the picked reason is rain. Only that bucket change refetches (not
  // every reason pick); the refetch keeps the highlighted slot. Until the list
  // for the new bucket arrives the loaded route count and conflicts belong to the
  // OTHER bucket, so "rest of route" is locked (`routeStale`); a failed refetch
  // shows a Retry and keeps it locked. This stop alone never depends on it.
  const rainReason = reason === 'weather_rain';
  const optionsLoaded = useRef(false);
  const [optionsRain, setOptionsRain] = useState(null);
  const [routeLoadError, setRouteLoadError] = useState('');
  const [routeRetry, setRouteRetry] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setRouteLoadError('');
    (async () => {
      try {
        const res = await fetch(`${API_BASE}/admin/dispatch/${service.id}/rain-out-options${rainReason ? '?reasonCode=weather_rain' : ''}`, {
          headers: authHeaders(),
        });
        const data = await res.json().catch(() => ({}));
        // A technician whose "Can move visits" switch is off reaches this sheet
        // too: a 403 with customerPickOnly opens it with the hand-off only.
        const answer = readOptionsAnswer(res, data);
        if (!cancelled) {
          setOptions(answer.options);
          if (!optionsLoaded.current) applyInitialSlot(answer, reason, setReason, setSelectedKey);
          optionsLoaded.current = true;
          setOptionsRain(rainReason);
          // A rain list can drop every remaining stop (all rain-OK): the scope
          // chips then hide, so a "rest of route" pick must not stay behind them.
          if (!(answer.options?.remainingRouteCount > 0)) setScope('job');
        }
      } catch (err) {
        if (cancelled) return;
        if (optionsLoaded.current) setRouteLoadError(err.message || 'Failed to refresh the route');
        else setError(err.message || 'Failed to load options');
      }
    })();
    return () => { cancelled = true; };
  }, [service.id, rainReason, routeRetry]);
  const routeStale = !!options && optionsRain !== null && optionsRain !== rainReason;
  // A rest-of-route Move needs the route list for THIS reason.
  const routeBlocked = scope === 'route' && routeStale;

  const allOptions = options ? [...(options.sameDay || []), ...(options.days || [])] : [];
  const keyOf = (opt) => `${opt.kind}:${opt.date}:${opt.window.start}`;
  // "Running behind" can only push a same-day visit LATER — hide same-day
  // presets that start at/before the current window (the server rejects
  // them with target_not_later; this keeps them unpickable). Day moves are
  // unaffected.
  const currentStartMin = hhmmToMin(options?.service?.window?.start);
  const optionVisibleFor = (opt, reasonCode) => {
    if (reasonCode !== 'running_late' || opt.kind !== 'same_day' || currentStartMin == null) return true;
    const startMin = hhmmToMin(opt.window?.start);
    return startMin != null && startMin > currentStartMin;
  };
  // With the customer-pick row on, it stands in for the day rows: only the
  // same-day rows stay.
  const optionsFor = (reasonCode) => (usablePick(options, reasonCode) ? (options?.sameDay || []) : allOptions)
    .filter((opt) => optionVisibleFor(opt, reasonCode));
  const visibleOptions = optionsFor(reason);
  const pick = usablePick(options, reason);
  const pickSelected = !!pick && selectedKey === PICK_KEY;
  const first = customerFirstName(options, service);
  const isCustom = selectedKey === CUSTOM_KEY;
  const customWindow = isCustom ? hourWindow(customStart) : null;
  // A same-day custom start must be a FUTURE hour. Only the date field carries a
  // min, so without this a dispatcher could pick an already-started hour; on a
  // route move the rebooker then rejects the elapsed anchor while its siblings
  // still shift, stranding the selected visit. Earliest allowed = next top of
  // the hour after now (ET).
  const nowEtMin = hhmmToMin(new Date().toLocaleTimeString('en-GB', { timeZone: TIMEZONE, hour12: false }));
  // Running late raises the same-day floor to the hour AFTER the current
  // window start (server enforces via target_not_later).
  const runningLateFloorMin = (reason === 'running_late' && currentStartMin != null)
    ? (Math.floor(currentStartMin / 60) + 1) * 60
    : 0;
  const minTodayStartMin = Math.max((Math.floor((nowEtMin ?? 0) / 60) + 1) * 60, runningLateFloorMin);
  const minTodayStart = minToHHMM(Math.min(minTodayStartMin, 23 * 60));
  const customElapsed = !!(isCustom && customWindow && customDate === todayStr
    && hhmmToMin(customWindow.start) < minTodayStartMin);
  const customOption = (isCustom && customWindow && customDate && !customElapsed)
    ? {
        kind: 'custom',
        date: customDate,
        window: customWindow,
        display: `${fmtDateLabel(customDate, todayStr)}, ${fmtTime(customWindow.start)}-${fmtTime(customWindow.end)}`,
      }
    : null;
  const selected = isCustom
    ? customOption
    : (visibleOptions.find((opt) => keyOf(opt) === selectedKey) || null);
  const routeCount = options?.remainingRouteCount || 0;

  // Reason side effects: no-show is single-stop only (server rejects route
  // scope), and running late may hide the currently highlighted same-day
  // preset — reseat the selection on the first still-visible option.
  const pickReason = (code) => {
    setReason(code);
    if (code === 'customer_noshow' || code === 'gate_locked' || code === CUSTOM_REASON) setScope('job');
    const keepPick = selectedKey === PICK_KEY && !!usablePick(options, code);
    if (selectedKey && selectedKey !== CUSTOM_KEY && !keepPick) {
      const next = optionsFor(code);
      if (!next.some((opt) => keyOf(opt) === selectedKey)) {
        setSelectedKey(next[0] ? keyOf(next[0]) : (usablePick(options, code) ? PICK_KEY : null));
      }
    }
  };

  // Seed the custom date AND start from whatever preset was highlighted (or the
  // first slot) so switching to Custom lands on a sensible hour on the RIGHT
  // day — seeding only the time would leave a future preset's hour paired with
  // today's date and book the wrong day (or fail as an elapsed same-day window).
  const pickCustom = () => {
    setSelectedKey(CUSTOM_KEY);
    if (!customStart) {
      const seedOpt = allOptions.find((opt) => keyOf(opt) === selectedKey) || allOptions[0] || null;
      const snapped = hourWindow(seedOpt?.window?.start || '15:00');
      setCustomStart(snapped ? snapped.start : '15:00');
      if (seedOpt?.date) setCustomDate(seedOpt.date);
    }
  };

  const noteCanonical = normalizeForLinkCheck(note);
  const noteLink = NOTE_SHORTENER_RE.test(note) || NOTE_SHORTENER_RE.test(noteCanonical)
    || NOTE_URL_RE.test(note) || NOTE_URL_RE.test(noteCanonical)
    || noteContainsBareHost(note) || noteContainsBareHost(noteCanonical);
  const noteFolded = foldNote(note);
  const noteGuard = noteGuardTrips(noteFolded);
  const noteCompliance = noteComplianceTrips(noteFolded);
  const noteBlocked = notify && (noteLink || noteGuard || noteCompliance);
  const noteBlockedCopy = noteLink ? ERROR_COPY.note_link_blocked
    : noteGuard ? ERROR_COPY.note_guard_blocked
      : ERROR_COPY.note_compliance_blocked;

  // Message-box segment state. Custom reason: the message is OPTIONAL
  // (owner ruling 2026-08-24 — a blank box sends the server's standard
  // opener instead of blocking the move) and the assembled body must fit
  // 2 segments. Preset reason: a typed note is appended to the notice and
  // the notice + note must fit the same 2 segments (a blank note needs no
  // counter). The count comes from the SERVER's own render
  // (POST rain-out/sms-preview → previewMovedSms), debounced — the
  // client keeps no render mirrors (codex r9 P1: mirroring
  // gsm-normalize/segment-counter/sms-time-format/substitution meant any
  // server-side change could desync the counter at the boundary). The
  // preview is advisory; commit() re-renders and enforces fail-closed, so
  // a preview fetch failure (or an uncapped rung) just hides the counter,
  // never blocks Move.
  const isCustomReason = reason === CUSTOM_REASON;
  const customAvailable = !!options?.customCompose;
  const [smsSeg, setSmsSeg] = useState(null);
  const selectedDate = selected?.date || null;
  const selectedStart = selected?.window?.start || null;
  const selectedEnd = selected?.window?.end || null;
  // Fetch server-rendered SMS preview + 2-segment budget for every notified
  // move (preset or custom) so staff always see the exact text before sending.
  const hasPhone = !!options?.service?.hasPhone;
  const wantsCounter = isCustomReason ? customAvailable : hasPhone;
  useEffect(() => {
    setSmsSeg(null);
    if (!(wantsCounter && notify && !pickSelected && selectedDate && selectedStart)) {
      return undefined;
    }
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`${API_BASE}/admin/dispatch/${service.id}/rain-out/sms-preview`, {
          method: 'POST',
          headers: authHeaders(),
          signal: controller.signal,
          body: JSON.stringify({
            reasonCode: reason,
            message: note,
            target: { date: selectedDate, window: { start: selectedStart, end: selectedEnd } },
          }),
        });
        const data = await res.json().catch(() => null);
        if (!controller.signal.aborted) setSmsSeg(res.ok && data?.ok ? data : null);
      } catch {
        // Advisory only — the server enforces at commit. A stale over-budget
        // result must not outlive a failed refetch and keep Move locked on
        // a note the server would accept (codex #4122 P2).
        if (!controller.signal.aborted) setSmsSeg(null);
      }
    }, 300);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [wantsCounter, reason, notify, pickSelected, note, selectedDate, selectedStart, selectedEnd, service.id]);
  // Preset moves with no typed note skip commit()'s pre-move note cap, so only
  // lock Move when Custom is active or the operator actually typed a note.
  const overBudget = !!(smsSeg && !smsSeg.withinCap && (isCustomReason || note.trim().length > 0));

  // Overlap advisory (owner ask 2026-08-12): every selection change —
  // preset OR custom time — re-checks the target against the schedule
  // (POST rain-out/target-check → checkTarget: the same tech-blind
  // occupancy predicate commit enforces) so the dispatcher sees the
  // overlapped stop's customer + window BEFORE tapping Move instead of
  // discovering it as commit's SLOT_TAKEN rejection. Warn-only: Move
  // stays enabled (this data can be seconds stale in either direction —
  // the rebooker's locked probe at commit is the enforcer), and a fetch
  // failure just hides the warning. While the live check is in flight
  // the options payload's same-day preset annotation (opt.conflicts)
  // fills in.
  const [liveCheck, setLiveCheck] = useState(null);
  useEffect(() => {
    setLiveCheck(null);
    if (!(selectedDate && selectedStart && selectedEnd)) return undefined;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`${API_BASE}/admin/dispatch/${service.id}/rain-out/target-check`, {
          method: 'POST',
          headers: authHeaders(),
          signal: controller.signal,
          body: JSON.stringify({
            target: { date: selectedDate, window: { start: selectedStart, end: selectedEnd } },
            reasonCode: reason,
          }),
        });
        const data = await res.json().catch(() => null);
        if (!controller.signal.aborted && res.ok && Array.isArray(data?.conflicts)) {
          setLiveCheck(data);
        }
      } catch { /* advisory only — commit still rejects real overlaps */ }
    }, 300);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [selectedDate, selectedStart, selectedEnd, service.id, reason]);
  // Advisory availability strip for the landing day in play — the custom
  // picker's date when it's active, otherwise the highlighted preset's day.
  // On a rest-of-route move the hint advises the tapped visit only; that's
  // fine, it's advisory (commit still shifts siblings by the window delta).
  const landingDate = isCustom ? customDate : (selected?.date || null);
  // One search answers the availability strip (days around the landing date).
  const { availability } = useBestTimes({
    date: landingDate,
    serviceId: service.id,
    customerId: service.customerId || service.customer_id,
    // The sheet always books a fixed one-hour block (hourWindow / the
    // preset options' server windows) — mirror THAT, not the service's own
    // duration, so a recommended gap is one the move actually fits.
    durationMinutes: 60,
    // Quick Move keeps the visit on its own tech's route.
    technicianId: service.technicianId || service.technician_id || undefined,
    excludeServiceIds: [service.id],
    // Quick Move can't reassign, so an unassigned visit's all-tech
    // detours would be unactionable — no tech, no hint.
    enabled: !!landingDate && !!(service.technicianId || service.technician_id),
    sameDayFloorMin: minTodayStartMin,
    // Edit appointment's route check, on Google road times this week
    // (decided server-side).
    quickMove: true,
  });

  // Two lists, one scope toggle (codex #3375 P2 ×2):
  //   conflicts      — what the ANCHOR's window hits. A route-scope push
  //                    shifts the remaining stops by the same delta
  //                    (commit moves tail-first), so an overlap with a
  //                    stop that's moving too is not a definite failure:
  //                    drop flagged siblings while scope=route.
  //   routeConflicts — what those SHIFTED stops would land on. Only real
  //                    while scope=route, and the reason a route Move can
  //                    fail halfway with the earlier stops already booked
  //                    and already texted.
  const conflictsFor = (src) => [
    ...(src?.conflicts || []).filter((c) => !(scope === 'route' && c.isRouteSibling)),
    ...(scope === 'route' && !routeStale ? (src?.routeConflicts || []) : []),
  ];
  const activeSource = liveCheck ?? selected;
  const activeConflicts = conflictsFor(activeSource);
  // GATE_TECH_SHIFT_HOURS: the stops a rest-of-route move would land outside the technician's
  // shift (one row for each stop). Real only while the scope is the route, as routeConflicts.
  const shiftRowsOf = (src) => (selected && scope === 'route' && !routeStale ? (src?.routeShiftConflicts || []) : []);
  const conflictLabel = (c) => {
    // A self-collision is two of THIS route's own stops projected onto one
    // window — naming a customer would be wrong, the fix is a different time.
    const who = c.isRouteSelfCollision
      ? 'another stop on this route landing at the same time'
      : (c.customerName || (c.isHold ? 'an estimate-slot hold' : 'another appointment'));
    const when = c.windowStart
      ? `, ${fmtTime(c.windowStart)}${c.windowEnd ? `-${fmtTime(c.windowEnd)}` : ''}`
      : '';
    const what = c.serviceType ? ` (${c.serviceType.toLowerCase()})` : '';
    return `${who}${when}${what}`;
  };

  // Hand the visit to the customer: they get a text with route-fit days to
  // pick from, and the server takes the stop off the route.
  const handlePick = async () => {
    if (busy || committed) return;
    setBusy(true);
    setError('');
    try {
      const res = await fetch(`${API_BASE}/admin/dispatch/${service.id}/customer-pick`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ reasonCode: reason }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      const result = summarizeCustomerPickResult(data, { first });
      if (result.needsAttention) {
        setCommitted(true);
        setError([result.message, ...result.followUps.flatMap((row) => row.issues)].join(' '));
        setBusy(false);
      } else {
        showScheduleSaveNotice(result.message);
      }
      onDone?.(result);
    } catch (err) {
      setError(err.message || 'Could not text the customer');
      setBusy(false);
    }
  };

  const handleCommit = async () => {
    if (pickSelected) { handlePick(); return; }
    if (!selected || busy || noteBlocked || overBudget || routeBlocked) return;
    setBusy(true);
    setError('');
    try {
      // Server books THIS stop into exactly this window (what's displayed);
      // a route-wide same-day push shifts the other stops by this stop's
      // window delta to preserve running order.
      const res = await fetch(`${API_BASE}/admin/dispatch/${service.id}/rain-out`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          reasonCode: reason,
          scope,
          target: { date: selected.date, window: selected.window },
          notifyCustomer: notify,
          // Note only rides when a text is actually going out.
          customerNote: notify && note.trim() ? note.trim() : undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(ERROR_COPY[data.error] || data.error || `HTTP ${res.status}`);
      // Shared reading of the commit result (lib/quickMoveResult.js): what moved,
      // who was texted, which stops need follow-up.
      const result = summarizeQuickMoveResult(data, { notify, display: selected.display });
      const { summary, movedCount, failedCount, notTexted, overlapCount, overlapWarnings } = result;
      // Stops that moved onto an occupied slot: the move COMMITS (schedule
      // overlaps are advisory on every staff surface) — say so and keep the
      // sheet open so the dispatcher eyeballs the day's route.
      if (result.needsAttention) {
        setCommitted(movedCount > 0);
        // Partial success (a stop raced to terminal or slot-conflicted) or a
        // silent non-send. The server still returns 200 when at least one
        // moved, so keep the sheet open with the warning instead of silently
        // closing; the parent still refreshes the board for the moved stops.
        setError(result.message);
        setBusy(false);
      }
      onDone?.({ summary, movedCount, failedCount, notTexted, overlapCount, overlapWarnings });
    } catch (err) {
      setError(err.message || 'Quick Move failed');
      setBusy(false);
    }
  };

  // One lock for the main button. A hand-off needs no time, note or segment
  // check: the server composes the whole text.
  const moveLocked = pickSelected
    ? busy || committed
    : !selected || busy || committed || noteBlocked || overBudget || routeBlocked;

  const chipStyle = (active) => ({
    padding: '7px 14px', borderRadius: 16, fontSize: 14, fontWeight: 500,
    border: `1px solid ${active ? '#18181B' : '#D4D4D8'}`,
    background: active ? '#18181B' : '#FFFFFF',
    color: active ? '#FFFFFF' : '#18181B', cursor: 'pointer',
  });

  const sectionLabel = { fontSize: 14, fontWeight: 500, color: '#71717A', letterSpacing: '0.04em', marginBottom: 8 };

  return createPortal(
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label="Quick Move Appointment"
      onClick={closeIfIdle}
      style={{
        position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', zIndex: 110,
        display: 'flex', alignItems: 'flex-end', justifyContent: 'center',
        fontFamily: 'Roboto, system-ui, sans-serif',
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: '#FFFFFF', borderRadius: '16px 16px 0 0', width: '100%',
          maxWidth: 560, maxHeight: '88vh', overflowY: 'auto', padding: 20,
          border: '1px solid #E4E4E7', borderBottom: 'none',
          ...(isMobile
            ? {
                width: '100%', maxWidth: 'none', height: '100%', maxHeight: 'none',
                borderRadius: 0, boxSizing: 'border-box', overflowY: 'auto',
                paddingTop: 'calc(20px + env(safe-area-inset-top, 0px))',
                paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))',
                paddingLeft: 'calc(20px + env(safe-area-inset-left, 0px))',
                paddingRight: 'calc(20px + env(safe-area-inset-right, 0px))',
              }
            : {}),
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 4 }}>
          <div style={{ fontSize: 18, fontWeight: 500, color: '#18181B' }}>Quick Move Appointment</div>
          <RainOutCloseButton busy={busy} onClick={closeIfIdle} />
        </div>
        <div style={{ fontSize: 14, color: '#71717A', marginBottom: 16 }}>
          {service.customerName || 'Customer'}
          {options?.today?.rainChance != null && ` · today ${options.today.rainChance}% rain`}
        </div>

        {error && (
          <div style={{
            marginBottom: 12, fontSize: 14, padding: '8px 10px', borderRadius: 8,
            background: '#FEF2F2', border: '1px solid #FECACA', color: '#B91C1C',
          }}>
            {error}
          </div>
        )}

        <RainOutInitialErrorActions
          visible={!options && Boolean(error)}
          onCancel={closeIfIdle}
          onRetry={() => { setError(''); setRouteRetry((n) => n + 1); }}
        />

        {routeLoadError && (
          <div style={{
            marginBottom: 12, fontSize: 14, padding: '8px 10px', borderRadius: 8,
            background: '#FEF2F2', border: '1px solid #FECACA', color: '#B91C1C',
          }}>
            {`Could not refresh the rest of the route for this reason (${routeLoadError}). This stop alone still works.`}
            {' '}
            <button type="button" onClick={() => setRouteRetry((n) => n + 1)} style={{ font: 'inherit', fontWeight: 600, color: 'inherit', textDecoration: 'underline', background: 'none', border: 'none', padding: 0, cursor: 'pointer' }}>
              Retry
            </button>
          </div>
        )}

        {!options && !error && (
          <div style={{ color: '#71717A', fontSize: 14, padding: 20, textAlign: 'center' }}>Loading options…</div>
        )}

        {options && (
          <>
            <div style={sectionLabel}>REASON</div>
            {/* Native select (owner request 2026-08-08): one tap opens the
                platform picker instead of a 2-3 row chip wrap. Same codes,
                same pickReason side effects, same gate on the extra
                reasons — presentation only. */}
            <select
              value={reason}
              onChange={(e) => pickReason(e.target.value)}
              aria-label="Reason"
              style={{
                width: '100%', padding: '11px 40px 11px 13px', borderRadius: 10, fontSize: 14,
                fontWeight: 500, border: '1px solid #D4D4D8', background: '#FFFFFF',
                color: '#18181B', fontFamily: 'inherit', cursor: 'pointer', marginBottom: 18,
                appearance: 'none', WebkitAppearance: 'none', MozAppearance: 'none',
                backgroundImage: `url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='%2371717A' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><polyline points='6 9 12 15 18 9'/></svg>")`,
                backgroundRepeat: 'no-repeat', backgroundPosition: 'right 12px center', backgroundSize: '16px',
              }}
            >
              {[
                ...RAIN_REASONS,
                ...(options.extraReasonsEnabled ? EXTRA_REASONS : []),
                // Custom needs BOTH the gate and a live template row — the
                // payload omits customCompose when the row is missing or
                // disabled, and offering the option then would only reach
                // commit()'s custom_message_unavailable rejection.
                ...(options.customReasonEnabled && options.customCompose
                  ? [{ code: CUSTOM_REASON, label: 'Custom message' }] : []),
              ].map((r) => (
                <option key={r.code} value={r.code}>{r.label}</option>
              ))}
            </select>

            <div style={sectionLabel}>MOVE TO</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 18 }}>
              {visibleOptions.length === 0 && !pick && (
                <div style={{ fontSize: 14, color: '#71717A' }}>No preset slots — pick a custom time below.</div>
              )}
              {visibleOptions.map((opt) => {
                const key = keyOf(opt);
                const active = key === selectedKey;
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setSelectedKey(key)}
                    style={{
                      textAlign: 'left', padding: '11px 13px', borderRadius: 10, fontSize: 14, fontWeight: 500,
                      border: `1px solid ${active ? '#18181B' : '#D4D4D8'}`,
                      background: active ? '#F4F4F5' : '#FFFFFF', color: '#18181B',
                      cursor: 'pointer', display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                    }}
                  >
                    <span>
                      {opt.display}
                      {opt.driveMinutes != null && (
                        <span style={{ color: '#71717A', fontWeight: 400 }}>{` · +${opt.driveMinutes} min drive`}</span>
                      )}
                      {opt.kind === 'same_day' && !EXTRA_REASON_CODES.has(reason) && reason !== CUSTOM_REASON && (
                        <span style={{ color: '#71717A', fontWeight: 400 }}> — storm may pass</span>
                      )}
                    </span>
                    {(conflictsFor(opt).length > 0 || opt.rainChance != null || opt.dayAlreadyLate) && (
                      <span style={{ display: 'flex', gap: 8, alignItems: 'center', flexShrink: 0 }}>
                        {opt.dayAlreadyLate && (
                          <span data-testid="already-late-tag" style={{ fontSize: 14, fontWeight: 500, color: '#854D0E' }}>already late</span>
                        )}
                        {conflictsFor(opt).length > 0 && (
                          <span style={{ fontSize: 14, fontWeight: 500, color: '#B45309' }}>overlaps</span>
                        )}
                        {opt.rainChance != null && (
                          <span style={{ fontSize: 14, fontWeight: 500, color: opt.rainChance >= 50 ? '#B45309' : '#15803D' }}>
                            {opt.rainChance}% rain{opt.rainScope === 'day' ? ' that day' : ''}
                          </span>
                        )}
                      </span>
                    )}
                  </button>
                );
              })}

              {pick && (
                <PickRow first={first} pick={pick} active={pickSelected} onClick={() => setSelectedKey(PICK_KEY)} />
              )}

              {/* Custom on-the-hour time — for when none of the presets is the
                  time the dispatcher agreed on with the customer ("let's do
                  3 PM today"). Never for a technician who may only hand off. */}
              {!options.customerPickOnly && (
              <button
                type="button"
                onClick={pickCustom}
                style={{
                  textAlign: 'left', padding: '11px 13px', borderRadius: 10, fontSize: 14, fontWeight: 500,
                  border: `1px solid ${isCustom ? '#18181B' : '#D4D4D8'}`,
                  background: isCustom ? '#F4F4F5' : '#FFFFFF', color: '#18181B',
                  cursor: 'pointer', display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                }}
              >
                <span>Custom time</span>
                {customOption && (
                  <span style={{ fontSize: 14, fontWeight: 500, color: '#18181B' }}>
                    {fmtDateLabel(customDate, todayStr)} · {fmtTime(customOption.window.start)}
                  </span>
                )}
              </button>
              )}
            </div>

            {options.customerPickOnly && (
              <div style={{ fontSize: 14, color: '#71717A', marginBottom: 16 }}>Moving this visit to a set time needs the office.</div>
            )}

            {isCustom && (
              <div style={{ display: 'flex', gap: 10, marginBottom: 18 }}>
                <div style={{ flex: 1 }}>
                  <label htmlFor={customDateId} style={{ ...sectionLabel, display: 'block' }}>DATE</label>
                  <input
                    id={customDateId}
                    type="date"
                    value={customDate}
                    min={todayStr}
                    // sameDayOnly (GET /rain-out-options): this login may not
                    // move this recurring visit to another day.
                    max={options?.sameDayOnly ? todayStr : undefined}
                    disabled={!!options?.sameDayOnly}
                    onChange={(e) => setCustomDate(e.target.value)}
                    style={{
                      width: '100%', padding: '10px 12px', borderRadius: 10, fontSize: 14, fontWeight: 500,
                      border: '1px solid #D4D4D8', background: '#FFFFFF', color: '#18181B', fontFamily: 'inherit',
                    }}
                  />
                </div>
                <div style={{ flex: 1 }}>
                  <label htmlFor={customStartId} style={{ ...sectionLabel, display: 'block' }}>START (ON THE HOUR)</label>
                  <input
                    id={customStartId}
                    type="time"
                    step="3600"
                    value={customStart}
                    min={customDate === todayStr ? minTodayStart : undefined}
                    onChange={(e) => {
                      // Snap to the hour on input (a manually-typed off-hour value
                      // like 15:59 would otherwise floor to 15:00 only at book
                      // time, leaving the field showing a time that isn't what
                      // gets scheduled). Snapping here keeps shown == booked.
                      const snapped = hourWindow(e.target.value);
                      setCustomStart(snapped ? snapped.start : '');
                    }}
                    style={{
                      width: '100%', padding: '10px 12px', borderRadius: 10, fontSize: 14, fontWeight: 500,
                      border: `1px solid ${customElapsed ? '#DC2626' : '#D4D4D8'}`, background: '#FFFFFF', color: '#18181B', fontFamily: 'inherit',
                    }}
                  />
                </div>
              </div>
            )}

            {/* Best-times chips: tappable only while the custom picker is
                active (they set the custom start); a preset target is fixed,
                so the chips go display-only. */}
            {/* sameDayOnly (GET /rain-out-options): a suggestion on another day
                would submit a move POST /rain-out refuses this login, so only
                today's slots are taken and the date-changing pick is off. */}
            {!pickSelected && (
              <AvailabilityStrip
                availability={availability}
                currentDate={landingDate}
                currentStart={isCustom ? customStart : selected?.window?.start}
                currentTechnicianId={service.technicianId || service.technician_id}
                onPick={isCustom ? (slot) => {
                  if (options?.sameDayOnly && slot.date !== todayStr) return;
                  setCustomDate(slot.date); setCustomStart(slot.start);
                } : undefined}
                style={{ marginTop: -8, marginBottom: 18 }}
              />
            )}

            {customElapsed && (
              <div style={{ fontSize: 14, color: '#B91C1C', marginTop: -8, marginBottom: 18 }}>
                {runningLateFloorMin > 0 && hhmmToMin(customWindow?.start) < runningLateFloorMin
                  ? `Running late needs a time after the current window — pick ${fmtTime(minTodayStart)} or later.`
                  : `That hour has already started today — pick ${fmtTime(minTodayStart)} or later.`}
              </div>
            )}

            {/* Overlap warning — advisory: RainOut.commit passes
                overlapAdvisory: true so tapping Move still books the overlap
                with a warning and texts the customer if notify is checked. */}
            {activeConflicts.length > 0 && selected && (
              <div style={{
                fontSize: 14, padding: '8px 10px', borderRadius: 8, marginTop: -8, marginBottom: 18,
                background: '#FFFBEB', border: '1px solid #FDE68A', color: '#B45309',
              }}>
                {`⚠️ This time overlaps ${conflictLabel(activeConflicts[0])}`}
                {activeConflicts.length > 1 && ` and ${activeConflicts.length - 1} more`}
                {' — moving here will double-book this slot and still text the customer if checked. Pick a different time to avoid stacking.'}
              </div>
            )}

            {/* GATE_TECH_SHIFT_HOURS: the tapped stop's own picked hour. The line the move would state
                (checkTarget, or the offered option), from the live check of a picked time first. */}
            {selected && activeSource?.shiftWarning && (
              <div data-testid="quick-move-shift-warning" style={{
                fontSize: 14, padding: '8px 10px', borderRadius: 8, marginTop: -8, marginBottom: 18,
                background: '#FFFBEB', border: '1px solid #FDE68A', color: '#B45309',
              }}>
                {`⚠️ ${activeSource.shiftWarning} Shift hours alone do not block this move.`}
              </div>
            )}

            <RouteShiftNotice
              rows={shiftRowsOf(activeSource)}
              formatTime={fmtTime}
              style={{
                fontSize: 14, padding: '8px 10px', borderRadius: 8, marginTop: -8, marginBottom: 18,
                background: '#FFFBEB', border: '1px solid #FDE68A', color: '#B45309',
              }}
            />

            {!pickSelected && allowRouteScope && routeCount > 0 && reason !== 'customer_noshow' && reason !== 'gate_locked' && !isCustomReason && (
              <>
                <div style={sectionLabel}>SCOPE</div>
                <div style={{ display: 'flex', gap: 8, marginBottom: 18 }}>
                  <button type="button" onClick={() => setScope('job')} style={chipStyle(scope === 'job')}>
                    This stop
                  </button>
                  <button type="button" onClick={() => setScope('route')} style={chipStyle(scope === 'route')}>
                    This + rest of route ({routeStale ? '…' : routeCount})
                  </button>
                </div>
              </>
            )}

            {pickSelected && <PickPreview first={first} pick={pick} reason={reason} labelStyle={sectionLabel} />}

            {!pickSelected && (
              <MoveNotificationSection
                first={first}
                notify={notify}
                onToggleNotify={setNotify}
                smsSeg={smsSeg}
                note={note}
                onChangeNote={setNote}
                isCustomReason={isCustomReason}
                noteBlocked={noteBlocked}
                noteBlockedCopy={noteBlockedCopy}
                overBudget={overBudget}
                scope={scope}
                routeCount={routeCount}
                labelStyle={sectionLabel}
              />
            )}

            <RainOutFooterActions
              busy={busy}
              moveLocked={moveLocked}
              pickSelected={pickSelected}
              committed={committed}
              first={first}
              onCancel={closeIfIdle}
              onCommit={handleCommit}
            />
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}
