/**
 * Post-visit Follow-Up & Custom Review Composer (GATE_VISIT_FOLLOWUP_COMPOSER).
 *
 * Owner ruling 2026-12-07 ("build thin", Option A):
 * - Admin-only in v1, dark by default behind GATE_VISIT_FOLLOWUP_COMPOSER.
 * - System owns greeting, brand ("Waves"), and review closing/link; admin writes
 *   only the middle sentence. Review notes stay <=1 GSM-7 segment ($0 extra).
 * - Independent no-link follow-ups reuse sms_log (status='scheduled',
 *   message_type='post_visit_followup') on the 5-min scheduler sweep via
 *   deferred-replay-registry.js, and NEVER disable the review ask.
 */
const db = require('../models/db');
const logger = require('./logger');
const featureGates = require('../config/feature-gates');
const { countSegments } = require('./messaging/segment-counter');
const { gsmSafeName } = require('./messaging/gsm-normalize');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
const { customerCopyViolations } = require('./service-report/technician-report-copy');
const { isClosedHoliday } = require('./scheduling/holidays');
const { etDateString, parseETDateTime, addETDays, etParts, etCalendarDayOf, formatETDayDate, dateOnlyString } = require('../utils/datetime-et');

const FOLLOWUP_MESSAGE_TYPE = 'post_visit_followup';
const FOLLOWUP_ENTRY_POINT = 'post_visit_followup';
const MAX_FOLLOWUP_DAYS = 30;
const MAX_PENDING_FOLLOWUPS_PER_CUSTOMER = 2;
const FOLLOWUP_EXPIRY_HOURS = 72;
const FOLLOWUP_SEND_HOUR_ET = '10:00';
const NOW_FOLLOWUP_DELAY_MS = 10 * 60 * 1000;
const DAY0_SAMPLE_URL = 'portal.wavespestcontrol.com/l/1234567890123';
const DEFAULT_CLOSING = 'Mind dropping a quick review?';
const MAX_NAME_CHARS = 20;
const MAX_SAFE_PEST_CHIPS = 4;

// 1-tap Wrap-up review pest chips (owner 2026-12-19: allow all pest names including roaches,
// palmetto bugs, rodents, fleas, and bed bugs). Every middle line is date-neutral (no "today"),
// plain ASCII, and verified <= 1 GSM-7 segment by unit tests.
const SAFE_PEST_CHIP_CATALOG = Object.freeze([
  { key: 'mud_daubers', label: 'Mud daubers', re: /\bmud\s*daubers?\b/i, middle: 'Glad we handled those mud daubers for you.' },
  { key: 'wasps', label: 'Wasps', re: /\b(?:paper\s+)?wasps?|yellow\s*jackets?|hornets?\b/i, middle: 'Glad we handled those wasps for you.' },
  { key: 'bees', label: 'Bees', re: /\b(?:honey\s*)?bees?\b/i, middle: 'Glad we took care of that bee activity.' },
  { key: 'fire_ants', label: 'Fire ants', re: /\bfire\s*ants?\b/i, middle: 'Glad we treated those fire ant mounds.' },
  { key: 'ants', label: 'Ants', re: /\b(?:ghost|sugar|crazy|carpenter|big[- ]?headed|white[- ]?footed|pavement)?\s*ants?\b/i, middle: 'Glad we treated those ants around your home.' },
  { key: 'spiders', label: 'Spiders', re: /\bspiders?|cobwebs?|spider\s*webs?\b/i, middle: 'Glad we took care of the spiders and webs.' },
  { key: 'mosquitoes', label: 'Mosquitoes', re: /\bmosquito(?:es)?\b/i, middle: 'Glad we treated your yard for mosquitoes.' },
  { key: 'roaches', label: 'Roaches', re: /\b(?:cock)?roach(?:es)?\b/i, middle: 'Glad we treated those roaches for you.' },
  { key: 'palmetto_bugs', label: 'Palmetto bugs', re: /\bpalmetto\s*bugs?\b/i, middle: 'Glad we handled those palmetto bugs for you.' },
  { key: 'rodents', label: 'Rodents', re: /\b(?:rats?|mice|mouse|rodents?)\b/i, middle: 'Glad we handled that rodent issue for you.' },
  { key: 'fleas', label: 'Fleas', re: /\bfleas?\b/i, middle: 'Glad we treated for fleas around your home.' },
  { key: 'bed_bugs', label: 'Bed bugs', re: /\bbed\s*bugs?\b/i, middle: 'Glad we treated those bed bug spots for you.' },
  { key: 'chinch_bugs', label: 'Chinch bugs', re: /\bchinch\s*bugs?\b/i, middle: 'Glad we treated those chinch bug spots.' },
  { key: 'weeds', label: 'Lawn weeds', re: /\b(?:sedge|nutsedge|crabgrass|dollarweed|broadleaf|weeds?)\b/i, middle: 'Glad we treated those weed spots for you.' },
]);

function extractSafePestChips(sources = []) {
  const haystack = (Array.isArray(sources) ? sources : [sources])
    .filter((s) => typeof s === 'string' && s.trim())
    .join(' \n ');
  if (!haystack) return [];
  const chips = [];
  for (const entry of SAFE_PEST_CHIP_CATALOG) {
    if (entry.re.test(haystack)) {
      chips.push({ key: entry.key, label: entry.label, middle: entry.middle });
      if (chips.length >= MAX_SAFE_PEST_CHIPS) break;
    }
  }
  return chips;
}

function parseStructuredNotesSafe(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return null; }
}

function flattenNoteList(val) {
  if (Array.isArray(val)) return val.map((v) => (typeof v === 'string' ? v : v?.label || v?.name || '')).join(' ');
  return typeof val === 'string' ? val : '';
}

function collectVisitPestSources({ visit, latestRecord } = {}) {
  const sn = parseStructuredNotesSafe(latestRecord?.structured_notes);
  return [
    visit?.service_type,
    visit?.customer_request,
    visit?.notes,
    sn?.blogPost?.title,
    flattenNoteList(sn?.pestsTargeted),
    flattenNoteList(sn?.observations),
    flattenNoteList(sn?.formObservations),
  ].filter(Boolean).map(String);
}

const BIG_6_HOLIDAY_KEYS = Object.freeze(new Set([
  'new_years_day', 'memorial_day', 'independence_day', 'labor_day', 'thanksgiving', 'christmas',
]));

const EMOJI_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{2190}-\u{21FF}\u{2B00}-\u{2BFF}]/u;
const URL_RE = /(?:https?:\/\/|www\.)|\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}\/[^\s]+|\b[a-z0-9][a-z0-9-]*\.(?:com|net|org|io|co|us|biz|info|page|app|gl|ly|me|dev|link|site)\b/i;
const PHONE_RE = /(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}|\b\d{7,}\b/;
const BRACKET_RE = /\[[^\]]*\]|\{[a-z0-9_]*\}/i;
const TODAY_WORD_RE = /\btoday\b/i;

const BANNED_RULES = Object.freeze([
  [/\bgoogle\s+reviews?\b/i, 'Do not say "Google review" in customer texts.'],
  [/\b(?:safe|safely|non[- ]?toxic|chemical[- ]?free|epa)\b/i, 'Remove safety or EPA claims ("safe", "non-toxic", "EPA").'],
  [/\b(?:re-?ent(?:ry|er)\w*|dr(?:y|ies|ied|ying)|minutes?|mins?|hours?|hrs?|o'?clock|noon|midnight|until|till|til)\b|\b\d{1,2}(?::\d{2})?\s*[ap]\.?m\.?\b/i, 'Do not include drying, re-entry, or clock timing instructions.'],
  [/\bkeep\s+(?:your\s+|the\s+)?(?:pets?|dogs?|cats?|kids?|children|animals?|everyone)\b|\bstay\s+(?:off|out|inside|away)\b|\b(?:let|letting)\s+(?:your\s+|the\s+)?(?:pets?|dogs?|cats?|kids?|children|animals?)\s+(?:back\s+)?(?:out|in|outside|inside)\b/i, 'Do not include pet or family access instructions here.'],
  [/\$\s*\d|\b(?:discount(?:s|ed)?|coupons?|gift\s*cards?|rewards?|credits?|complimentary|prizes?|raffles?|giveaways?|in\s+exchange|on\s+the\s+house)\b|\bfree\b(?!\s+to\b)/i, 'Do not include dollar amounts, "free", or incentives.'],
  [/\bguarantee[ds]?\b/i, 'Do not include guarantee claims.'],
  [/\b(?:5|five)[- ]stars?\b|\b(?:5[- ]star|five[- ]star|stars?|positive|glowing|great|good|nice|awesome|excellent|amazing|stellar|perfect|top)\s+(?:google\s+)?(?:reviews?|feedback|notes?|ratings?|take)\b/i, 'Do not coach the rating or ask for a 5-star/positive review.'],
  [/\b(?:if|unless|provided)\b[^.!?]*\b(?:happy|pleased|satisf\w*|earn(?:ed)?|enjoy\w*|lov(?:e|ed)|lik(?:e|ed)|good job|great job|hit the mark|went well|worked|did right|deserv\w*|merit\w*|worth\s+it)\b|\bif\b[^.!?]*\b(?:look(?:s|ed)?|went|go(?:es)?|turn(?:s|ed)?\s+out|is|are|was|were)\s+(?:all\s+)?(?:good|great|fine|ok(?:ay)?|right|well|better)\b|\binstead of\b|\brather than\b|\bprivately\b|\bbefore (?:you )?review(?:ing)?\b/i, 'Do not condition a review on satisfaction or steer unhappy replies away from reviewing.'],
  [/\bwaves\s+(?:pest\s+control|lawn(?:\s+care)?|pest\s*(?:&|and)\s*lawn)\b/i, 'Use "Waves" only (never "Waves Pest Control" or "Waves Lawn").'],
  [/\b(?:it'?s|this\s+is|i'?m|i\s+am|from)\s+adam\b|(?:^|[\s.!?,\n])[-–—~]\s*(?:adam|waves)\b/i, 'Do not sign the text or introduce Adam; Waves adds the opening automatically.'],
]);

const EMPTY_PLAN = Object.freeze({
  active: false, reviewCustomNote: null, reviewDelayDays: null, reviewSendAt: null, followups: [],
  noteReviewCustomNote: undefined, noteReviewDelayDays: undefined, noteReviewSendAt: undefined,
});
const isGateOn = () => featureGates.visitFollowupComposerLive?.() === true;
const isAiRewriteOn = () => featureGates.visitFollowupAiRewriteLive?.() === true;
const isReviewSequencesOn = () => process.env.GATE_REVIEW_SEQUENCES === 'true';
const MAX_REVIEW_FOLLOWUP_COUNT = 1;
const digits10 = (phone) => String(phone || '').replace(/\D/g, '').slice(-10);

function operationalError(message, statusCode = 400, code = 'visit_followup_invalid') {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.isOperational = true;
  err.code = code;
  return err;
}

function normalizeComposerText(raw) {
  return String(raw || '')
    .replace(/[—–]/g, '-').replace(/[‘’ʼ]/g, "'").replace(/[“”]/g, '"')
    .replace(/…/g, '...').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
}

const ensurePunctuation = (text) => (!text ? '' : /[.!?]$/.test(text) ? text : `${text}.`);
const firstToken = (raw) => gsmSafeName(String(raw || '').trim().split(/\s+/)[0] || '', '');

function buildGreeting(opts = {}) {
  const f = firstToken(opts.firstName);
  const t = firstToken(opts.techName);
  const hello = f && f.length <= MAX_NAME_CHARS ? `Hi ${f}, ` : 'Hi, ';
  const who = t && t.length <= MAX_NAME_CHARS ? `it's ${t} from Waves.` : "it's Waves.";
  return `${hello}${who}`;
}

function formatCustomReviewTemplate(opts = {}) {
  const body = ensurePunctuation(normalizeComposerText(opts.middle));
  const closing = opts.closing || DEFAULT_CLOSING;
  return `${buildGreeting(opts)} ${body} ${closing} {review_url}`.replace(/\s+/g, ' ').trim();
}

function formatFollowupSms(opts = {}) {
  const body = ensurePunctuation(normalizeComposerText(opts.middle));
  return `${buildGreeting(opts)} ${body}`.replace(/\s+/g, ' ').trim();
}

function checkTextComplianceRules(text) {
  if (!text) return ['Enter a short message.'];
  const errors = [];
  if (EMOJI_RE.test(text)) errors.push('Remove emojis from customer texts.');
  if (URL_RE.test(text)) errors.push('Do not paste links; Waves adds the review link automatically.');
  if (PHONE_RE.test(text)) errors.push('Do not include phone numbers in follow-up texts.');
  if (BRACKET_RE.test(text)) errors.push('Remove bracketed placeholders like [issue] before sending.');
  for (const [re, msg] of BANNED_RULES) {
    if (re.test(text)) errors.push(msg);
  }
  if (!errors.length) {
    const copyFlags = customerCopyViolations(text);
    if (copyFlags.length) errors.push(`Remove restricted wording ("${copyFlags.slice(0, 3).join('", "')}").`);
  }
  return errors;
}

function composerCopyViolations(middle, opts = {}) {
  const clean = normalizeComposerText(middle);
  const errors = checkTextComplianceRules(clean);
  const isReview = opts.kind === 'review_ask';
  const fmt = { firstName: opts.firstName, techName: opts.techName, middle: clean, closing: opts.closing };
  const renderedTemplate = isReview ? formatCustomReviewTemplate(fmt) : formatFollowupSms(fmt);
  const rendered = isReview ? renderedTemplate.replace('{review_url}', DAY0_SAMPLE_URL) : renderedTemplate;
  const seg = countSegments(rendered);
  if (seg.encoding !== 'GSM_7') errors.push('Use plain characters only (no special symbols).');
  if (seg.segmentCount > (isReview ? 1 : 2)) {
    errors.push(isReview
      ? 'Review note is too long for 1 text part (160 chars max including greeting and link).'
      : 'Follow-up text is too long (max 2 text parts / 306 chars).');
  }
  const now = opts.now || new Date();
  const warnToday = TODAY_WORD_RE.test(clean) && (Number(opts.delayDays) > 0 || etParts(now).hour >= 19);
  const warnings = warnToday ? ['Avoid "today" on delayed or evening texts — it may arrive the next morning.'] : [];
  return { ok: errors.length === 0, errors, warnings, clean, rendered, renderedTemplate, segmentCount: seg.segmentCount, charCount: rendered.length };
}

// The follow-up visit a text may name ("Add the visit to this text", owner 2026-12-20): a live, upcoming visit of the
// SAME customer. The line is Waves-written like the greeting, so the typed-text rules (no clock times) never see it.
// The hour rides only when a customer screen would show it (time-promise loadTimeDisplay); a failed read says the day.
const ATTACHED_VISIT_COLUMNS = ['id', 'customer_id', 'status', 'scheduled_date', 'window_start', 'is_callback'];
// The statuses GET /admin/schedule/next-visit treats as off the schedule.
const ATTACHED_VISIT_ENDED = ['cancelled', 'rescheduled', 'completed', 'skipped', 'no_show'];
const attachedVisitKey = (visit) => `${dateOnlyString(visit.scheduled_date)}|${visit.window_start || ''}`;

async function loadAttachedVisit(conn, { visitId, customerId, now = new Date() }) {
  if (!/^[0-9a-f-]{36}$/i.test(String(visitId || '')) || !customerId) return null;
  const visit = await conn('scheduled_services').where({ id: visitId }).first(ATTACHED_VISIT_COLUMNS);
  if (!visit || String(visit.customer_id) !== String(customerId) || ATTACHED_VISIT_ENDED.includes(String(visit.status || ''))) return null;
  return dateOnlyString(visit.scheduled_date) >= etDateString(now) ? visit : null;
}

async function attachedVisitLine(database, { visitId, customerId, now = new Date() }) {
  const conn = database || db;
  const visit = await loadAttachedVisit(conn, { visitId, customerId, now });
  if (!visit) return null;
  const date = dateOnlyString(visit.scheduled_date);
  const day = formatETDayDate(parseETDateTime(`${date}T12:00`));
  const shown = (await require('./time-promise').loadTimeDisplay(conn, [visit], now)).get(visit.id);
  const start = String(visit.window_start || '').slice(0, 5);
  const hour = start && shown && shown.showHour && !shown.failed
    ? `, arriving ${require('../utils/sms-time-format').spokenArrivalWindow(start)}` : '';
  const noun = visit.is_callback === true ? 're-service' : 'visit';
  return { visitId: visit.id, key: attachedVisitKey(visit), date, noun, line: `Your ${noun} is set for ${day}${hour}.` };
}

// Every visit the completion's follow-up texts name, resolved once: Map<visit id, { line, key }>. A visit that is not
// this customer's, has ended or is in the past refuses the completion (the text would promise nothing real).
async function resolveAttachedVisits(conn, { items, customerId, allowed }) {
  const out = new Map();
  const named = allowed && Array.isArray(items) ? items : [];
  for (const id of new Set(named.map((i) => i?.attachVisitId).filter(Boolean).map(String))) {
    const visit = await attachedVisitLine(conn, { visitId: id, customerId });
    if (!visit) throw operationalError('The follow-up visit named in the text is no longer on the schedule. Book it again or turn off "Add the visit to this text".', 409, 'visit_followup_visit_missing');
    out.set(id, visit);
  }
  return out;
}

// A follow-up's text and, when it names a visit, that visit: the line rides after the typed sentence. A text that
// would send on or after the visit day, or runs past two parts with the line, is refused.
function followupBodyWithVisit({ rendered, visit, slot, dayKey }) {
  if (!visit) return { body: rendered };
  const body = `${rendered} ${visit.line}`;
  if (dayKey >= visit.date) {
    throw operationalError(`Follow-up #${slot} would send on or after the visit it names - send it sooner or turn off "Add the visit to this text".`);
  }
  if (countSegments(body).segmentCount > 2) throw operationalError(`Follow-up #${slot} is too long with the visit line (max 2 text parts / 306 chars).`);
  return { body, attachVisitId: visit.visitId, attachVisitKey: visit.key };
}

// Before a queued text goes: the visit it names must still be live on the day and hour the text says, and that
// day must still be ahead - a text held or retried into the visit day would announce a visit already under way.
async function attachedVisitStop(meta, conn) {
  if (!meta.attach_visit_id) return null;
  const visit = await loadAttachedVisit(conn, { visitId: meta.attach_visit_id, customerId: meta.customer_id });
  if (!visit || attachedVisitKey(visit) !== meta.attach_visit_key) return 'attached_visit_changed';
  return dateOnlyString(visit.scheduled_date) > etDateString(new Date()) ? null : 'attached_visit_day_reached';
}

function nextValidSendDayET(startYmd) {
  let ymd = startYmd;
  for (let i = 0; i < 10; i += 1) {
    if (new Date(`${ymd}T12:00:00Z`).getUTCDay() !== 0 && !isClosedHoliday(ymd, BIG_6_HOLIDAY_KEYS)) return ymd;
    ymd = etDateString(addETDays(parseETDateTime(`${ymd}T12:00`), 1));
  }
  return ymd;
}

function computeDelayedSendAtET(opts = {}) {
  const now = opts.now || new Date();
  const days = Number(opts.delayDays ?? 0);
  if (!Number.isInteger(days) || days < 0 || days > MAX_FOLLOWUP_DAYS) {
    throw operationalError(`Wait days must be a whole number from 0 to ${MAX_FOLLOWUP_DAYS}.`);
  }
  if (days === 0) return new Date(now.getTime() + NOW_FOLLOWUP_DELAY_MS);
  const anchorYmd = opts.baseDate ? etCalendarDayOf(opts.baseDate) : etDateString(now);
  const targetYmd = nextValidSendDayET(etDateString(addETDays(parseETDateTime(`${anchorYmd}T12:00`), days)));
  const sendAt = parseETDateTime(`${targetYmd}T${FOLLOWUP_SEND_HOUR_ET}`);
  if (sendAt.getTime() > now.getTime()) return sendAt;
  return parseETDateTime(`${nextValidSendDayET(etDateString(addETDays(now, 1)))}T${FOLLOWUP_SEND_HOUR_ET}`);
}

function hasComposerInputs(body = {}) {
  return (typeof body.reviewCustomNote === 'string' && body.reviewCustomNote.trim() !== '')
    || (body.reviewDelayDays !== undefined && body.reviewDelayDays !== null && body.reviewDelayDays !== '')
    || (body.reviewChannel !== undefined && body.reviewChannel !== null && body.reviewChannel !== '')
    || (body.reviewFollowupCount !== undefined && body.reviewFollowupCount !== null && body.reviewFollowupCount !== '')
    || (Array.isArray(body.visitFollowups) && body.visitFollowups.length > 0);
}

function parseReviewDelayDays(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_FOLLOWUP_DAYS) {
    throw operationalError(`Review wait days must be 0 to ${MAX_FOLLOWUP_DAYS}.`);
  }
  return parsed;
}

function parseReviewChannel(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (!isAiRewriteOn()) return null;
  const v = String(raw).trim().toLowerCase();
  if (v === 'sms') return 'sms';
  // Email review requests are disabled (owner 2026-12-21): stale clients
  // completing a visit with reviewChannel='email' drop the review ask rather
  // than failing visit completion or silently texting.
  if (v === 'email' || v === 'email_disabled') return 'email_disabled';
  throw operationalError('Review channel must be SMS (email review requests are turned off).');
}

function parseReviewFollowupCount(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (!isAiRewriteOn()) return null;
  const n = Number(raw);
  // Stale clients may still send 2 (old Day-7 email slot); clamp cleanly to 1
  // so visit completion succeeds without scheduling an email.
  if (!Number.isInteger(n) || n < 0 || n > 2) {
    throw operationalError(`Review follow-up count must be 0 to ${MAX_REVIEW_FOLLOWUP_COUNT}.`);
  }
  return Math.min(n, MAX_REVIEW_FOLLOWUP_COUNT);
}

function buildReviewExtras(reviewChannel, reviewFollowupCount) {
  return {
    ...(reviewChannel ? { reviewChannel } : {}),
    ...(reviewFollowupCount !== null ? { reviewFollowupCount } : {}),
  };
}

function checkReviewPreconditions(requestReview, hasAny) {
  if (!requestReview || !hasAny) return false;
  if (!isReviewSequencesOn()) throw operationalError('Custom review notes and wait days require review sequences to be enabled.');
  return true;
}

function validateReviewFields({ body, requestReview, serviceDate, firstName, techName, closing, now }) {
  const rawNote = typeof body.reviewCustomNote === 'string' ? body.reviewCustomNote.trim() : '';
  const hasRevDays = body.reviewDelayDays !== undefined && body.reviewDelayDays !== null && body.reviewDelayDays !== '';
  const reviewChannel = parseReviewChannel(body.reviewChannel);
  if (reviewChannel === 'email_disabled') {
    return { reviewCustomNote: null, reviewDelayDays: null, reviewSendAt: null, reviewChannel: 'email_disabled' };
  }
  const reviewFollowupCount = parseReviewFollowupCount(body.reviewFollowupCount);
  const hasAny = Boolean(rawNote || hasRevDays || reviewChannel || reviewFollowupCount !== null);
  if (!checkReviewPreconditions(requestReview, hasAny)) {
    return { reviewCustomNote: null, reviewDelayDays: null, reviewSendAt: null };
  }
  const reviewDelayDays = parseReviewDelayDays(body.reviewDelayDays);
  const reviewSendAt = reviewDelayDays > 0 ? computeDelayedSendAtET({ baseDate: serviceDate, delayDays: reviewDelayDays, now }) : null;
  const extras = buildReviewExtras(reviewChannel, reviewFollowupCount);
  if (!rawNote) return { reviewCustomNote: null, reviewDelayDays, reviewSendAt, ...extras };
  const check = composerCopyViolations(rawNote, { kind: 'review_ask', firstName, techName, closing, delayDays: reviewDelayDays || 0, now });
  if (!check.ok) throw operationalError(`Review note: ${check.errors[0]}`);
  return { reviewCustomNote: check.clean, reviewDelayDays, reviewSendAt, ...extras };
}

function validateFollowupItems({ items, pendingFollowups, reviewDelayedDay, serviceDate, firstName, techName, now, attachedVisits }) {
  if (!Array.isArray(items) || !items.length) return [];
  const pending = Array.isArray(pendingFollowups) ? pendingFollowups : [];
  if (pending.length + items.length > MAX_PENDING_FOLLOWUPS_PER_CUSTOMER) {
    throw operationalError(`Maximum ${MAX_PENDING_FOLLOWUPS_PER_CUSTOMER} pending follow-up texts per customer (${pending.length} already queued).`);
  }
  const usedDays = new Set(pending.map((p) => (p.scheduledFor ? etDateString(new Date(p.scheduledFor)) : null)).filter(Boolean));
  if (reviewDelayedDay) usedDays.add(reviewDelayedDay);
  return items.map((item, idx) => {
    const delayDays = Number(item?.delayDays);
    if (!Number.isInteger(delayDays) || delayDays < 0 || delayDays > MAX_FOLLOWUP_DAYS) {
      throw operationalError(`Follow-up #${idx + 1}: wait days must be 0 to ${MAX_FOLLOWUP_DAYS}.`);
    }
    const check = composerCopyViolations(item?.text, { kind: 'follow_up', firstName, techName, delayDays, now });
    if (!check.ok) throw operationalError(`Follow-up #${idx + 1}: ${check.errors[0]}`);
    const scheduledFor = computeDelayedSendAtET({ baseDate: serviceDate, delayDays, now });
    const dayKey = etDateString(scheduledFor);
    if (usedDays.has(dayKey)) {
      throw operationalError(`Follow-up #${idx + 1} lands on the same day (${dayKey}) as another scheduled text — pick a different day.`);
    }
    usedDays.add(dayKey);
    return {
      slot: idx + 1, delayDays, middle: check.clean, scheduledFor, expiresAt: new Date(scheduledFor.getTime() + FOLLOWUP_EXPIRY_HOURS * 3600000),
      ...followupBodyWithVisit({ rendered: check.rendered, visit: attachedVisits?.get(String(item?.attachVisitId)), slot: idx + 1, dayKey }),
    };
  });
}

function validateVisitComposerPayload(opts = {}) {
  if (!isGateOn()) return { ...EMPTY_PLAN };
  const body = opts.body || {};
  if (!hasComposerInputs(body)) return { ...EMPTY_PLAN, active: true };
  if (opts.actor?.techRole !== 'admin') {
    throw operationalError('Custom follow-up and review notes require admin access.', 403, 'visit_followup_admin_only');
  }
  const now = opts.now || new Date();
  const base = { serviceDate: opts.serviceDate, firstName: opts.firstName, techName: opts.techName, now };
  const rev = validateReviewFields({ ...base, body, requestReview: Boolean(opts.requestReview), closing: opts.closing || DEFAULT_CLOSING, hasEmail: opts.hasEmail !== false });
  const followups = opts.allowFollowups === false ? [] : validateFollowupItems({
    ...base, items: body.visitFollowups, pendingFollowups: opts.pendingFollowups, attachedVisits: opts.attachedVisits,
    reviewDelayedDay: rev.reviewSendAt ? etDateString(rev.reviewSendAt) : null,
  });
  return { active: true, ...rev, followups };
}

async function listPendingFollowupsForCustomer(customerId, conn = db) {
  if (!customerId) return [];
  const rows = await excludeUnresolvedSendReservations(
    conn('sms_log')
      .where({ customer_id: customerId, direction: 'outbound', message_type: FOLLOWUP_MESSAGE_TYPE })
      .whereIn('status', ['scheduled', 'sending']),
  ).orderBy('scheduled_for', 'asc').select('id', 'message_body', 'scheduled_for', 'metadata');
  return rows.map((row) => {
    const meta = typeof row.metadata === 'string' ? JSON.parse(row.metadata || '{}') : (row.metadata || {});
    return {
      id: row.id, body: row.message_body,
      scheduledFor: row.scheduled_for ? new Date(row.scheduled_for).toISOString() : null,
      scheduledServiceId: meta.scheduled_service_id || null,
      delayDays: Number.isInteger(meta.delay_days) ? meta.delay_days : null,
    };
  });
}

async function enqueueVisitFollowups({ customerId, scheduledServiceId, serviceRecordId, recipientPhone, recipientIsAccountHolder = true, fromPhone, adminUserId = null, followups = [] }, conn = db) {
  if (!customerId || !scheduledServiceId || !recipientPhone || !Array.isArray(followups) || !followups.length) {
    return { queued: 0, ids: [] };
  }
  const enqueuedAt = new Date().toISOString();
  return conn.transaction(async (trx) => {
    await trx.raw("SELECT pg_advisory_xact_lock(hashtext('visit-followup:' || ?))", [String(customerId)]);
    const existing = await listPendingFollowupsForCustomer(customerId, trx);
    const sameVisitBodies = new Set(existing.filter((r) => String(r.scheduledServiceId || '') === String(scheduledServiceId)).map((r) => r.body));
    const usedDays = new Set(existing.map((r) => (r.scheduledFor ? etDateString(new Date(r.scheduledFor)) : null)).filter(Boolean));
    let remainingSlots = Math.max(0, MAX_PENDING_FOLLOWUPS_PER_CUSTOMER - existing.length);
    const ids = [];
    const skipped = [];
    for (const item of followups) {
      const already = await excludeUnresolvedSendReservations(
        trx('sms_log').where({ customer_id: customerId, message_type: FOLLOWUP_MESSAGE_TYPE })
          .whereIn('status', ['scheduled', 'sending', 'sent', 'delivered', 'blocked', 'cancelled', 'canceled', 'failed'])
          .whereRaw("metadata->>'scheduled_service_id' = ? AND metadata->>'followup_slot' = ?", [String(scheduledServiceId), String(item.slot)]),
        'sms_log',
        { keepNeverSent: true },
      ).first('id');
      if (already || sameVisitBodies.has(item.body)) continue;
      const dayKey = etDateString(item.scheduledFor);
      if (usedDays.has(dayKey) || remainingSlots <= 0) {
        skipped.push({ slot: item.slot, day: dayKey, reason: remainingSlots <= 0 ? 'cap_reached' : 'same_day_conflict' });
        continue;
      }
      const meta = {
        entry_point: FOLLOWUP_ENTRY_POINT, requires_registered_dispatch: true, customer_id: String(customerId),
        scheduled_service_id: String(scheduledServiceId), service_record_id: serviceRecordId ? String(serviceRecordId) : null,
        followup_slot: item.slot, delay_days: item.delayDays, expires_at: item.expiresAt.toISOString(), enqueued_at: enqueuedAt,
        refresh_customer_phone: Boolean(recipientIsAccountHolder), recipient_role: recipientIsAccountHolder ? 'primary' : 'service_contact',
        resolve_from_by_customer: true, created_by_admin_id: adminUserId ? String(adminUserId) : null, followup_middle: item.middle,
        ...(item.attachVisitId ? { attach_visit_id: String(item.attachVisitId), attach_visit_key: item.attachVisitKey } : {}),
      };
      // Leave sms_log.admin_user_id null so GATE_SMS_SEND_WINDOW (8 AM-8 PM ET) always applies;
      // operator attribution lives in metadata.created_by_admin_id.
      const [inserted] = await trx('sms_log').insert({
        customer_id: customerId, direction: 'outbound', from_phone: fromPhone, to_phone: recipientPhone,
        message_body: item.body, status: 'scheduled', message_type: FOLLOWUP_MESSAGE_TYPE,
        admin_user_id: null, scheduled_for: item.scheduledFor, metadata: JSON.stringify(meta),
      }).returning(['id']);
      if (inserted?.id) { ids.push(inserted.id); usedDays.add(dayKey); remainingSlots -= 1; }
    }
    return { queued: ids.length, ids, skipped };
  });
}

async function cancelPendingFollowupsForVisit(scheduledServiceId, reason = 'visit_cancelled', conn = db) {
  if (!scheduledServiceId) return 0;
  try {
    return await conn('sms_log')
      .where({ message_type: FOLLOWUP_MESSAGE_TYPE, status: 'scheduled' })
      .whereRaw("metadata->>'scheduled_service_id' = ?", [String(scheduledServiceId)])
      .update({
        status: 'cancelled', updated_at: new Date(),
        metadata: conn.raw("COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('cancelled_reason', ?::text, 'cancelled_at', ?::timestamptz)", [String(reason), new Date()]),
      });
  } catch (err) {
    logger.warn(`[post-visit-followup] cancel failed for visit ${scheduledServiceId}: ${err.message}`);
    return 0;
  }
}

async function checkRecentCustomerReplyOrFriction(customerId, enqueuedAtIso, recipientPhone, conn = db) {
  const since = enqueuedAtIso ? new Date(enqueuedAtIso) : new Date(Date.now() - 72 * 3600000);
  const phone10 = digits10(recipientPhone);
  const scope = (q) => q.where(function matchCustomerOrPhone() {
    this.where('customer_id', customerId);
    if (phone10) this.orWhereRaw("RIGHT(REGEXP_REPLACE(COALESCE(from_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [phone10]);
  });
  const inbound = await scope(excludeUnresolvedSendReservations(conn('sms_log').where({ direction: 'inbound' })))
    .where('created_at', '>', since).orderBy('created_at', 'desc').limit(1).select('id');
  if (inbound.length) return 'customer_replied';
  const recent = await scope(excludeUnresolvedSendReservations(conn('sms_log').where({ direction: 'inbound' })))
    .where('created_at', '>', new Date(Date.now() - 72 * 3600000)).orderBy('created_at', 'desc').limit(10).select('message_body');
  const { detectFrictionSignal } = require('./review-ask-drafter').__private;
  return recent.some((r) => detectFrictionSignal(r.message_body)) ? 'friction_hold' : null;
}

function preDbRecheckBlock(meta, now) {
  if (!isGateOn()) return { eligible: false, reason: 'gate_off' };
  if (meta.expires_at && now.getTime() > Date.parse(meta.expires_at)) return { eligible: false, reason: 'expired' };
  if (!meta.scheduled_service_id || !meta.customer_id) return { eligible: false, reason: 'missing_context' };
  if (meta.followup_middle && checkTextComplianceRules(normalizeComposerText(meta.followup_middle)).length) {
    return { eligible: false, reason: 'compliance_blocked' };
  }
  if (Number(meta.delay_days) > 0) {
    const todayYmd = etDateString(now);
    const validYmd = nextValidSendDayET(todayYmd);
    if (validYmd !== todayYmd) {
      return { eligible: false, retryable: true, reason: 'sunday_or_holiday', retryAt: parseETDateTime(`${validYmd}T${FOLLOWUP_SEND_HOUR_ET}`) };
    }
  }
  return null;
}

async function checkRecipientStillAuthorized(meta, conn) {
  const customer = await conn('customers').where({ id: meta.customer_id }).first();
  if (!customer || customer.deleted_at) return 'customer_archived';
  if (meta.recipient_role !== 'service_contact' && meta.refresh_customer_phone !== false) return null;
  const live = await resolveOnSiteSmsRecipient(customer, conn, { failClosed: true });
  const liveDigits = digits10(live.phone);
  const queuedDigits = digits10(meta.to_phone);
  if (!liveDigits || !queuedDigits || liveDigits !== queuedDigits) return 'recipient_no_longer_authorized';
  return null;
}

// What live state stops a queued text, first hit wins: who it goes to, the visit it names, what the customer said since.
async function liveSendStop(meta, conn) {
  return (await checkRecipientStillAuthorized(meta, conn))
    || (await attachedVisitStop(meta, conn))
    || checkRecentCustomerReplyOrFriction(meta.customer_id, meta.enqueued_at, meta.to_phone, conn);
}

async function recheckPostVisitFollowup(meta = {}, conn = db) {
  const pre = preDbRecheckBlock(meta, new Date());
  if (pre) return pre;
  try {
    const svc = await conn('scheduled_services').where({ id: meta.scheduled_service_id }).first('id', 'status', 'scheduled_date', 'customer_id');
    if (!svc || svc.status !== 'completed' || String(svc.customer_id) !== String(meta.customer_id)) {
      return { eligible: false, reason: 'visit_not_completed' };
    }
    // Compare strictly later service dates so same-day multi-service driveway stops (e.g. Pest + Lawn
    // completed 20 minutes apart on the same scheduled_date) do not cancel each other's follow-up.
    const newer = await conn('scheduled_services').where({ customer_id: meta.customer_id, status: 'completed' })
      .where('id', '!=', svc.id).where('scheduled_date', '>', svc.scheduled_date).first('id');
    if (newer) return { eligible: false, reason: 'newer_visit' };
    const stop = await liveSendStop(meta, conn);
    return stop ? { eligible: false, reason: stop } : { eligible: true };
  } catch (err) {
    logger.warn(`[post-visit-followup] recheck failed for visit ${meta.scheduled_service_id} (${err?.code || err?.name || 'db_error'})`);
    return { eligible: false, retryable: true, reason: 'recheck_failed' };
  }
}

function parseAskContext(raw) {
  if (typeof raw !== 'string') return raw || null;
  try { return JSON.parse(raw); } catch { return null; }
}

function resolveCustomReviewBodyAtSend(opts = {}) {
  if (!isGateOn()) return null;
  const ctx = parseAskContext(opts.seq?.ask_context);
  const middle = typeof ctx?.customMiddle === 'string' ? ctx.customMiddle.trim() : '';
  if (!middle) return null;
  const firstName = firstToken(opts.contact?.name || opts.customer?.first_name);
  const techName = opts.techName || '';
  const closing = require('./review-ask-drafter').__private.pickDay0Closing({ priorBodies: opts.priorBodies || [], customerId: opts.customer?.id });
  const check = composerCopyViolations(middle, { kind: 'review_ask', firstName, techName, closing });
  if (check.ok) return check.renderedTemplate;
  const shortest = composerCopyViolations(middle, { kind: 'review_ask', firstName, techName, closing: 'Share how we did:' });
  return shortest.ok ? shortest.renderedTemplate : null;
}

async function resolveOnSiteSmsRecipient(customer, conn = db, opts = {}) {
  const { resolveServiceContactSmsRecipient } = require('./recipient-optin');
  const { isServiceContactRole } = require('./customer-contact');
  const cust = customer || {};
  const call = resolveServiceContactSmsRecipient(cust, { dbh: conn, failClosed: Boolean(opts.failClosed) });
  const res = (opts.failClosed ? await call : await call.catch(() => null)) || {};
  const phone = res.phone || cust.phone || '';
  const name = res.name || cust.first_name || '';
  const svcDigits = digits10(cust.service_contact_phone);
  const phoneDigits = digits10(phone);
  const isSecondaryContact = Boolean(svcDigits) && isServiceContactRole(res.role)
    && phoneDigits === svcDigits && phoneDigits !== digits10(cust.phone);
  return { phone, name, isAccountHolder: !isSecondaryContact };
}

async function loadPriorReviewBodies(conn, customerId) {
  if (!customerId) return [];
  const rows = await excludeUnresolvedSendReservations(
    conn('sms_log').where({ customer_id: customerId, direction: 'outbound', message_type: 'review_request' }),
  ).orderBy('created_at', 'desc').limit(3).select('message_body').catch(() => []);
  return rows.map((r) => r.message_body).filter(Boolean);
}

function shouldResolveCustomReviewBody(opts, fallback) {
  return isGateOn() && Boolean(opts.askContext) && !fallback && !opts.noLinkSend && opts.sequenceStep === 0;
}

async function resolveCustomReviewBodyForSend(opts = {}, conn = db) {
  const fallback = opts.persistedBody || null;
  if (!shouldResolveCustomReviewBody(opts, fallback)) return fallback;
  if (opts.channel !== 'sms') return fallback;
  const techName = (opts.voiceVisit ? opts.voiceTechName : opts.techName) || '';
  const seq = { ask_context: opts.askContext };
  const priorBodies = await loadPriorReviewBodies(conn, opts.customer?.id);
  return resolveCustomReviewBodyAtSend({ seq, customer: opts.customer, contact: opts.contact, techName, priorBodies }) || fallback;
}

function applyComposerPlanOverrides(plan, { reviewChannel = null, reviewFollowupCount = null } = {}) {
  if (!Array.isArray(plan) || !plan.length || !isAiRewriteOn()) return plan;
  if (!reviewChannel && reviewFollowupCount === null) return plan;
  const first = { ...plan[0] };
  if (reviewChannel === 'email' || reviewChannel === 'email_disabled') {
    // Preserve explicit email choice so the sequence stops cleanly rather than
    // silently converting a staff-chosen email ask into an SMS.
    first.channel = 'email';
    first.strictChannel = true;
    if (first.templateKey !== 'first_treatment_ask') first.templateKey = 'review_request_email';
    return [first];
  }
  if (reviewChannel === 'sms') {
    first.channel = 'sms';
    first.strictChannel = true;
  }
  if (reviewFollowupCount === null || first.templateKey === 'first_treatment_ask') return [first, ...plan.slice(1)];
  const followups = [
    { day: 4, channel: 'sms', templateKey: 'soft_reminder', weekdaysOnly: true },
  ].slice(0, Math.max(0, Math.min(MAX_REVIEW_FOLLOWUP_COUNT, reviewFollowupCount)));
  return [first, ...followups];
}

async function loadCustomerComposerDetails(customerId, serviceId, database) {
  const fallback = { recipient: { phone: '', name: '', isAccountHolder: true }, pending: [], customerId: null, customerEmail: '', emailRecipientName: '' };
  if (!customerId) return fallback;
  const customer = await database('customers').where({ id: customerId }).first();
  if (!customer) return fallback;
  const [recipient, allPending] = await Promise.all([
    resolveOnSiteSmsRecipient(customer, database),
    listPendingFollowupsForCustomer(customer.id, database),
  ]);
  const pending = allPending.filter((p) => String(p.scheduledServiceId || '') !== String(serviceId));
  const emailContact = require('./customer-contact').getServiceContact(customer);
  const contactEmail = emailContact?.email || customer.email || '';
  const emailRecipientName = emailContact?.name || customer.name || recipient.name || '';
  return { recipient, pending, customerId: customer.id, customerEmail: String(contactEmail).trim(), emailRecipientName, customerFirstName: customer.first_name, customerLastName: customer.last_name, customerTier: customer.waveguard_tier || null };
}

async function loadCompletionComposerContext(serviceId, database) {
  if (!serviceId) return { visit: null, latestRecord: null, serviceDate: null, techName: '', recipient: { phone: '', name: '', isAccountHolder: true }, pending: [], customerId: null, customerEmail: '' };
  const visit = await database('scheduled_services as s').leftJoin('technicians as t', 's.technician_id', 't.id')
    .where('s.id', serviceId).first('s.id', 's.customer_id', 's.scheduled_date', 's.service_type', 's.customer_request', 's.notes', 't.name as tech_name');
  const details = await loadCustomerComposerDetails(visit?.customer_id, serviceId, database);
  const latestRecord = visit?.id
    ? await database('service_records').where({ scheduled_service_id: visit.id }).orderBy('created_at', 'desc').first('structured_notes').catch(() => null)
    : null;
  return { visit, latestRecord, serviceDate: visit?.scheduled_date || null, techName: visit?.tech_name || '', ...details };
}

function completionComposerFlags(opts) {
  const ignoreReviewFields = opts.ignoreReviewFields != null ? Boolean(opts.ignoreReviewFields) : Boolean(opts.reviewFirstAskLock?.forcedOn);
  const allowFollowups = opts.allowFollowups != null ? opts.allowFollowups !== false : opts.backfill !== true;
  const reqReview = opts.visitOutcome != null
    ? (opts.requestReview !== false && opts.visitOutcome === 'completed' && !opts.oneTimeRecapOnly && (opts.backfill !== true || opts.lateClosePreRead === true))
    : Boolean(opts.requestReview);
  return { ignoreReviewFields, allowFollowups, reqReview };
}

function attachCompletionPlanMeta(plan, ctx) {
  return {
    ...plan,
    noteReviewCustomNote: plan.reviewCustomNote || undefined,
    noteReviewDelayDays: plan.reviewDelayDays ?? undefined,
    noteReviewSendAt: plan.reviewSendAt ? plan.reviewSendAt.toISOString() : undefined,
    noteReviewChannel: plan.reviewChannel || undefined,
    noteReviewFollowupCount: plan.reviewFollowupCount ?? undefined,
    preparedCustomerId: ctx.customerId, recipientPhone: ctx.recipient.phone, recipientIsAccountHolder: ctx.recipient.isAccountHolder,
  };
}

async function prepareForCompletion(opts = {}) {
  if (!isGateOn()) return { ...EMPTY_PLAN };
  const { ignoreReviewFields, allowFollowups, reqReview } = completionComposerFlags(opts);
  const rawBody = opts.body || {};
  const body = ignoreReviewFields ? { ...rawBody, reviewCustomNote: undefined, reviewDelayDays: undefined, reviewChannel: undefined, reviewFollowupCount: undefined } : rawBody;
  if (!hasComposerInputs(body)) return { ...EMPTY_PLAN, active: true };
  const ctx = await loadCompletionComposerContext(opts.serviceId, opts.database || db);
  const closing = require('./review-ask-drafter').__private.pickDay0Closing({ customerId: ctx.customerId });
  const attachedVisits = await resolveAttachedVisits(opts.database, { items: body.visitFollowups, customerId: ctx.customerId, allowed: allowFollowups });
  const plan = validateVisitComposerPayload({
    body, actor: opts.actor, requestReview: reqReview, allowFollowups, attachedVisits,
    serviceDate: ctx.serviceDate, firstName: ctx.recipient.name, hasEmail: Boolean(ctx.customerEmail),
    techName: ctx.techName || opts.actor?.technician?.name || '', closing, pendingFollowups: ctx.pending,
  });
  if (plan.followups.length > 0 && ctx.visit && !ctx.recipient.phone) {
    throw operationalError('Cannot schedule a follow-up text because this customer has no phone number on file.', 400, 'visit_followup_no_phone');
  }
  return attachCompletionPlanMeta(plan, ctx);
}

function askContextInsertColumn(askContext) {
  return askContext ? { ask_context: JSON.stringify(askContext) } : {};
}

function structuredNotesFields(plan) {
  return {
    ...(plan?.reviewCustomNote ? { reviewCustomNote: plan.reviewCustomNote } : {}),
    ...(plan?.reviewDelayDays != null ? { reviewDelayDays: plan.reviewDelayDays } : {}),
    ...(plan?.reviewSendAt ? { reviewSendAt: new Date(plan.reviewSendAt).toISOString() } : {}),
    ...(plan?.reviewChannel ? { reviewChannel: plan.reviewChannel } : {}),
    ...(plan?.reviewFollowupCount != null ? { reviewFollowupCount: plan.reviewFollowupCount } : {}),
  };
}

function mergeComposerAskContext(askContext, { reviewChannel = null, reviewFollowupCount = null } = {}) {
  if (!reviewChannel && reviewFollowupCount == null) return askContext;
  return {
    ...(askContext && typeof askContext === 'object' ? askContext : {}),
    ...(reviewChannel ? { reviewChannel } : {}),
    ...(reviewFollowupCount != null ? { reviewFollowupCount } : {}),
  };
}

function reapplyStoredComposerOverrides(plan, rawAskContext) {
  if (!Array.isArray(plan)) return plan;
  let ctx = rawAskContext;
  if (typeof ctx === 'string') {
    try { ctx = JSON.parse(ctx); } catch { ctx = null; }
  }
  if (!ctx || typeof ctx !== 'object') return plan;
  return applyComposerPlanOverrides(plan, {
    reviewChannel: ctx.reviewChannel || null,
    reviewFollowupCount: Number.isInteger(ctx.reviewFollowupCount) ? ctx.reviewFollowupCount : null,
  });
}

function reviewEnrollOverrides(src) {
  const s = src || {};
  const customMiddle = s.reviewCustomNote || null;
  const delayDays = Number.isInteger(s.reviewDelayDays) ? s.reviewDelayDays : null;
  const reviewChannel = ['sms', 'email', 'email_disabled'].includes(s.reviewChannel) ? s.reviewChannel : null;
  const reviewFollowupCount = Number.isInteger(s.reviewFollowupCount) ? s.reviewFollowupCount : null;
  const ctx = {};
  if (customMiddle) { ctx.customMiddle = customMiddle; ctx.customReviewDelayDays = delayDays ?? 0; }
  if (reviewChannel) ctx.reviewChannel = reviewChannel;
  if (reviewFollowupCount !== null) ctx.reviewFollowupCount = reviewFollowupCount;
  const out = { askContext: Object.keys(ctx).length ? ctx : null, customReviewDelayDays: delayDays };
  if (s.reviewSendAt) out.firstTouchAtOverride = s.reviewSendAt;
  if (reviewChannel) out.reviewChannel = reviewChannel;
  if (reviewFollowupCount !== null) out.reviewFollowupCount = reviewFollowupCount;
  return out;
}

function clearPlanReviewFields(plan) {
  if (plan) {
    Object.assign(plan, {
      reviewCustomNote: null, reviewDelayDays: null, reviewSendAt: null, reviewChannel: null, reviewFollowupCount: null,
      noteReviewCustomNote: undefined, noteReviewDelayDays: undefined, noteReviewSendAt: undefined, noteReviewChannel: undefined, noteReviewFollowupCount: undefined,
    });
  }
}

async function enqueueForCompletedVisit({ skip, plan, svc, recordId, adminUserId } = {}, conn = db) {
  if (skip || !plan?.followups?.length || !svc?.customer_id || !svc?.id) return { queued: 0, ids: [] };
  if (plan.preparedCustomerId && String(plan.preparedCustomerId) !== String(svc.customer_id)) return { queued: 0, ids: [] };
  const phone = plan.recipientPhone || svc.cust_phone;
  if (!phone) return { queued: 0, ids: [] };
  return enqueueVisitFollowups({
    customerId: svc.customer_id, scheduledServiceId: svc.id, serviceRecordId: recordId,
    recipientPhone: phone, recipientIsAccountHolder: plan.recipientIsAccountHolder !== false,
    fromPhone: require('../config/twilio-numbers').getOutboundNumber(), adminUserId, followups: plan.followups,
  }, conn);
}

async function followupEnqueueFailureResponse(fuErr, svcId, completionAttempt, CompletionAttempts) {
  const errCode = fuErr?.code || fuErr?.name || 'db_error';
  logger.error(`[dispatch] Post-visit follow-up enqueue failed for visit ${svcId} (${errCode})`);
  const released = await CompletionAttempts.releaseCompletionAttemptForResume(completionAttempt, new Error(`visit_followup_enqueue_failed:${errCode}`));
  return {
    status: 503,
    body: {
      error: 'The visit is saved, but its scheduled follow-up text could not be queued yet — retry to finish queuing it.',
      code: 'visit_followup_enqueue_failed',
      ...(released ? {} : { retryAfterMs: CompletionAttempts.STALE_SIDE_EFFECTS_MS }),
    },
  };
}

async function enqueueForCompletedVisitOrRelease(opts, conn = db) {
  const { isIncompleteVisit, isInternalOnlyCompletion, isBackfillCompletion, plan, svc, recordId, actor, completionAttempt, CompletionAttempts } = opts;
  try {
    const fuRes = await enqueueForCompletedVisit({
      skip: Boolean(isIncompleteVisit || isInternalOnlyCompletion || isBackfillCompletion),
      plan, svc, recordId, adminUserId: actor?.technicianId || null,
    }, conn);
    if (fuRes?.skipped?.length) {
      logger.warn(`[dispatch] Post-visit follow-up slots skipped on concurrent conflict for visit ${svc?.id}: ${JSON.stringify(fuRes.skipped)}`);
    }
    return null;
  } catch (fuErr) {
    return followupEnqueueFailureResponse(fuErr, svc?.id, completionAttempt, CompletionAttempts);
  }
}

function packetComposerNotes(members = []) {
  const list = Array.isArray(members) ? members : [];
  const hit = list.map((m) => m?.structured_notes).find((n) => n && (n.reviewCustomNote || n.reviewSendAt || Number.isInteger(n.reviewDelayDays) || n.reviewChannel || Number.isInteger(n.reviewFollowupCount)));
  return hit || list[0]?.structured_notes || null;
}

async function previewComposerContext({ serviceId, isAdmin }, conn = db) {
  if (!isAdmin || !isGateOn()) return {};
  const base = { visitFollowupComposerEnabled: true, reviewComposerEnabled: isReviewSequencesOn() };
  if (!serviceId) return base;
  const ctx = await loadCompletionComposerContext(serviceId, conn).catch(() => null);
  if (!ctx?.customerId) return base;
  const pendingFollowups = await listPendingFollowupsForCustomer(ctx.customerId, conn).catch(() => []);
  const composerPestChips = extractSafePestChips(collectVisitPestSources(ctx));
  const aiFields = isAiRewriteOn()
    ? {
      aiRewriteEnabled: true,
      composerHasEmail: false,
      composerEmailFirstName: firstToken(ctx.emailRecipientName || ctx.recipient.name),
      composerServiceName: String(ctx.visit?.service_type || ''),
    }
    : {};
  return {
    ...base, ...aiFields, pendingFollowups, composerPestChips,
    composerServiceId: String(serviceId),
    composerCustomer: { id: ctx.customerId, firstName: ctx.customerFirstName, lastName: ctx.customerLastName, tier: ctx.customerTier },
    composerFirstName: firstToken(ctx.recipient.name),
    composerTechName: firstToken(ctx.visit?.tech_name),
    composerClosing: require('./review-ask-drafter').__private.pickDay0Closing({ customerId: ctx.customerId }),
    composerServiceDate: ctx.visit?.scheduled_date ? etCalendarDayOf(ctx.visit.scheduled_date) : etDateString(),
  };
}

function reviewBundleSuppressed(plan, cadenceEnabled = isReviewSequencesOn()) {
  return Boolean(cadenceEnabled) || plan?.reviewChannel === 'email' || plan?.reviewChannel === 'email_disabled';
}

async function mintBundledReviewIfAllowed({ clickedSinceVisit, plan, ReviewService, customerId, serviceRecordId }) {
  if (clickedSinceVisit || reviewBundleSuppressed(plan, false)) return null;
  return ReviewService.createInline({ customerId, serviceRecordId });
}

module.exports = {
  FOLLOWUP_MESSAGE_TYPE, FOLLOWUP_ENTRY_POINT, MAX_FOLLOWUP_DAYS, MAX_PENDING_FOLLOWUPS_PER_CUSTOMER,
  FOLLOWUP_EXPIRY_HOURS, DAY0_SAMPLE_URL, BIG_6_HOLIDAY_KEYS, SAFE_PEST_CHIP_CATALOG, MAX_REVIEW_FOLLOWUP_COUNT,
  extractSafePestChips, collectVisitPestSources, applyComposerPlanOverrides, reapplyStoredComposerOverrides, mergeComposerAskContext,
  normalizeComposerText, buildGreeting, formatCustomReviewTemplate, formatFollowupSms,
  composerCopyViolations, nextValidSendDayET, computeDelayedSendAtET, validateVisitComposerPayload,
  listPendingFollowupsForCustomer, enqueueVisitFollowups, cancelPendingFollowupsForVisit,
  recheckPostVisitFollowup, resolveCustomReviewBodyAtSend, resolveCustomReviewBodyForSend,
  prepareForCompletion, attachedVisitLine, structuredNotesFields, reviewEnrollOverrides, reviewBundleSuppressed, mintBundledReviewIfAllowed, packetComposerNotes, askContextInsertColumn,
  clearPlanReviewFields, enqueueForCompletedVisit, enqueueForCompletedVisitOrRelease, previewComposerContext,
};
