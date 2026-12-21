// Pure client-side rules for the admin Follow-Up & Review composer (GATE_VISIT_FOLLOWUP_COMPOSER).
// Mirrors server/services/post-visit-followup.js so live previews, segment counts, ET dates,
// and compliance blocks match the server before submit.
import { addETDays, etDateString, etParts, formatETDateOnly } from './timezone';

export const MAX_FOLLOWUP_DAYS = 30;
export const MAX_PENDING_FOLLOWUPS = 2;
export const DAY0_SAMPLE_URL = 'portal.wavespestcontrol.com/l/1234567890123';
export const DEFAULT_CLOSING = 'Mind dropping a quick review?';

const GSM7_BASIC = new Set(
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞ\x1BÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà',
);
const GSM7_EXT = new Set('^{}\\[~]|€');
const EMOJI_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{2190}-\u{21FF}\u{2B00}-\u{2BFF}]/u;
const URL_RE = /(?:https?:\/\/|www\.)|\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}\/[^\s]+|\b[a-z0-9][a-z0-9-]*\.(?:com|net|org|io|co|us|biz|info|page|app|gl|ly|me|dev|link|site)\b/i;
const PHONE_RE = /(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}|\b\d{7,}\b/;
const BRACKET_RE = /\[[^\]]*\]|\{[a-z0-9_]*\}/i;
const TODAY_WORD_RE = /\btoday\b/i;

const BANNED_RULES = [
  [/\bgoogle\s+reviews?\b/i, 'Do not say "Google review" in customer texts.'],
  [/\b(?:safe|safely|non[- ]?toxic|chemical[- ]?free|epa)\b/i, 'Remove safety or EPA claims ("safe", "non-toxic", "EPA").'],
  [/\b(?:re-?ent(?:ry|er)\w*|dr(?:y|ies|ied|ying)|minutes?|mins?|hours?|hrs?|o'?clock|noon|midnight|until|till|til)\b|\b\d{1,2}(?::\d{2})?\s*[ap]\.?m\.?\b/i, 'Do not include drying, re-entry, or clock timing instructions.'],
  [/\bkeep\s+(?:your\s+|the\s+)?(?:pets?|dogs?|cats?|kids?|children|animals?|everyone)\b|\bstay\s+(?:off|out|inside|away)\b|\b(?:let|letting)\s+(?:your\s+|the\s+)?(?:pets?|dogs?|cats?|kids?|children|animals?)\s+(?:back\s+)?(?:out|in|outside|inside)\b/i, 'Do not include pet or family access instructions here.'],
  [/\$\s*\d|\b(?:discount(?:s|ed)?|coupons?|gift\s*cards?|rewards?|credits?|complimentary|prizes?|raffles?|giveaways?|in\s+exchange|on\s+the\s+house)\b|\bfree\b(?!\s+to\b)/i, 'Do not include dollar amounts, "free", or incentives.'],
  [/\b(?:guarantee[ds]?|cleared|eradicat\w*|eliminat\w*|infestation)\b/i, 'Remove eradication or guarantee wording (e.g. "cleared", "guarantee").'],
  [/\b(?:5|five)[- ]stars?\b|\b(?:5[- ]star|five[- ]star|stars?|positive|glowing|great|good|nice|awesome|excellent|amazing|stellar|perfect|top)\s+(?:google\s+)?(?:reviews?|feedback|notes?|ratings?|take)\b/i, 'Do not coach the rating or ask for a 5-star/positive review.'],
  [/\b(?:if|unless|provided)\b[^.!?]*\b(?:happy|pleased|satisf\w*|earn(?:ed)?|enjoy\w*|lov(?:e|ed)|lik(?:e|ed)|good job|great job|hit the mark|went well|worked|did right|deserv\w*|merit\w*|worth\s+it)\b|\bif\b[^.!?]*\b(?:look(?:s|ed)?|went|go(?:es)?|turn(?:s|ed)?\s+out|is|are|was|were)\s+(?:all\s+)?(?:good|great|fine|ok(?:ay)?|right|well|better)\b|\binstead of\b|\brather than\b|\bprivately\b|\bbefore (?:you )?review(?:ing)?\b/i, 'Do not condition a review on satisfaction or steer unhappy replies away from reviewing.'],
  [/\bwaves\s+(?:pest\s+control|lawn(?:\s+care)?|pest\s*(?:&|and)\s*lawn)\b/i, 'Use "Waves" only (never "Waves Pest Control" or "Waves Lawn").'],
  [/\b(?:it'?s|this\s+is|i'?m|i\s+am|from)\s+adam\b|(?:^|[\s.!?,\n])[-–—~]\s*(?:adam|waves)\b/i, 'Do not sign the text or introduce Adam; Waves adds the opening automatically.'],
  [/\b(?:gate|door|lock|entry|access|garage|alarm|key)\s*(?:code|pin)\b/i, 'Do not include property access codes in customer texts.'],
];

export function composerMetaFrom(data) {
  if (!data || data.visitFollowupComposerEnabled !== true) return null;
  return {
    enabled: true,
    reviewComposerEnabled: data.reviewComposerEnabled !== false,
    aiRewriteEnabled: data.aiRewriteEnabled === true,
    hasEmail: data.composerHasEmail === true,
    serviceName: String(data.composerServiceName || ''),
    pendingFollowups: Array.isArray(data.pendingFollowups) ? data.pendingFollowups : [],
    pestChips: Array.isArray(data.composerPestChips)
      ? data.composerPestChips.filter((c) => c && typeof c.label === 'string' && typeof c.middle === 'string')
      : [],
    firstName: String(data.composerFirstName || ''),
    emailFirstName: String(data.composerEmailFirstName || data.composerFirstName || ''),
    techName: String(data.composerTechName || ''),
    closing: String(data.composerClosing || DEFAULT_CLOSING),
    serviceDate: String(data.composerServiceDate || ''),
    // "Add a follow-up visit" (the New Appointment form opened for this customer) and the visit line's read.
    serviceId: String(data.composerServiceId || ''),
    customer: data.composerCustomer?.id ? data.composerCustomer : null,
  };
}

const GENERIC_EMAIL_INTRO = "We're a small, family-owned pest and lawn company here in Southwest Florida, and word of mouth is how neighbors find us. Would you take 15 seconds to share a quick Google review of your recent service?";

export function formatReviewEmailPreview({ firstName = '', techName = '', middle = '' } = {}) {
  const f = firstToken(firstName);
  const subject = f ? `A quick favor, ${f}?` : 'A quick favor?';
  const clean = normalizeComposerText(middle);
  if (!clean) return { subject, body: GENERIC_EMAIL_INTRO };
  const greeting = buildGreeting({ firstName, techName });
  return { subject, body: `${greeting} ${ensurePunctuation(clean)} If you have 30 seconds, we'd love to hear how your visit went.` };
}

export function normalizeComposerText(raw) {
  return String(raw || '')
    .replace(/[—–]/g, '-').replace(/[‘’ʼ]/g, "'").replace(/[“”]/g, '"')
    .replace(/…/g, '...').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
}

const ensurePunctuation = (text) => (!text ? '' : /[.!?]$/.test(text) ? text : `${text}.`);
const firstToken = (raw) => normalizeComposerText(raw).split(/\s+/)[0] || '';

export function buildGreeting({ firstName = '', techName = '' } = {}) {
  const f = firstToken(firstName);
  const t = firstToken(techName);
  const hello = f && f.length <= 20 ? `Hi ${f}, ` : 'Hi, ';
  const who = t && t.length <= 20 ? `it's ${t} from Waves.` : "it's Waves.";
  return `${hello}${who}`;
}

export function countGsm7(text) {
  let septets = 0;
  for (const ch of String(text || '')) {
    if (GSM7_BASIC.has(ch)) septets += 1;
    else if (GSM7_EXT.has(ch)) septets += 2;
    else return { encoding: 'UCS_2', septets: text.length, segmentCount: text.length <= 70 ? 1 : Math.ceil(text.length / 67) };
  }
  const segmentCount = septets <= 160 ? 1 : Math.ceil(septets / 153);
  return { encoding: 'GSM_7', septets, segmentCount };
}

function checkTextRules(text) {
  if (!text) return ['Enter a short message.'];
  const errors = [];
  if (EMOJI_RE.test(text)) errors.push('Remove emojis from customer texts.');
  if (URL_RE.test(text)) errors.push('Do not paste links; Waves adds the review link automatically.');
  if (PHONE_RE.test(text)) errors.push('Do not include phone numbers in follow-up texts.');
  if (BRACKET_RE.test(text)) errors.push('Remove bracketed placeholders like [issue] before sending.');
  for (const [re, msg] of BANNED_RULES) {
    if (re.test(text)) errors.push(msg);
  }
  return errors;
}

export function checkComposerText(middle, opts = {}) {
  const clean = normalizeComposerText(middle);
  const errors = checkTextRules(clean);
  const isReview = opts.kind === 'review_ask';
  const greeting = buildGreeting({ firstName: opts.firstName, techName: opts.techName });
  const body = ensurePunctuation(clean);
  const rendered = isReview
    ? `${greeting} ${body} ${opts.closing || DEFAULT_CLOSING} ${DAY0_SAMPLE_URL}`.replace(/\s+/g, ' ').trim()
    : `${greeting} ${body}`.replace(/\s+/g, ' ').trim();
  // "Add the visit to this text": the server-written line for the booked visit rides after the typed sentence.
  const visitLine = String(opts.visitLine || '');
  const seg = countGsm7(`${rendered} ${visitLine}`.trim());
  if (seg.encoding !== 'GSM_7') errors.push('Use plain characters only (no special symbols).');
  if (seg.segmentCount > (isReview ? 1 : 2)) {
    errors.push(isReview
      ? 'Review note is too long for 1 text part (160 chars max including greeting and link).'
      : 'Follow-up text is too long (max 2 text parts / 306 chars).');
  }
  const now = opts.now || new Date();
  const warnToday = TODAY_WORD_RE.test(clean) && (Number(opts.delayDays) > 0 || etParts(now).hour >= 19);
  const warnings = warnToday ? ['Avoid "today" on delayed or evening texts — it may arrive the next morning.'] : [];
  return { ok: errors.length === 0, errors, warnings, clean, rendered, visitLine, segmentCount: seg.segmentCount, septets: seg.septets };
}

function nthWeekday(year, month, weekday, nth) {
  const firstDow = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const day = 1 + ((weekday - firstDow + 7) % 7) + (nth - 1) * 7;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function lastWeekday(year, month, weekday) {
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const lastDow = new Date(Date.UTC(year, month - 1, lastDay)).getUTCDay();
  const day = lastDay - ((lastDow - weekday + 7) % 7);
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function isBig6Holiday(ymd) {
  const year = Number(ymd.slice(0, 4));
  const set = new Set([
    `${year}-01-01`, lastWeekday(year, 5, 1), `${year}-07-04`,
    nthWeekday(year, 9, 1, 1), nthWeekday(year, 11, 4, 4), `${year}-12-25`,
  ]);
  return set.has(ymd);
}

export function nextValidSendDayET(startYmd) {
  let ymd = startYmd;
  for (let i = 0; i < 10; i += 1) {
    const dt = new Date(`${ymd}T12:00:00Z`);
    if (dt.getUTCDay() !== 0 && !isBig6Holiday(ymd)) return ymd;
    ymd = etDateString(addETDays(dt, 1));
  }
  return ymd;
}

export function previewSendDayET({ serviceDate, delayDays, now = new Date() } = {}) {
  const days = Number(delayDays);
  if (!Number.isInteger(days) || days < 0 || days > MAX_FOLLOWUP_DAYS) return { ymd: null, label: '' };
  if (days === 0) return { ymd: etDateString(now), label: 'Today (~10 min after completion)' };
  const anchorYmd = /^\d{4}-\d{2}-\d{2}$/.test(String(serviceDate || '')) ? serviceDate : etDateString(now);
  const rawYmd = etDateString(addETDays(new Date(`${anchorYmd}T12:00:00Z`), days));
  let ymd = nextValidSendDayET(rawYmd);
  const todayYmd = etDateString(now);
  if (ymd < todayYmd || (ymd === todayYmd && etParts(now).hour >= 10)) {
    ymd = nextValidSendDayET(etDateString(addETDays(now, 1)));
  }
  const pretty = formatETDateOnly(ymd, { weekday: 'short', month: 'short', day: 'numeric' });
  return { ymd, label: `${pretty} · 10:00 AM ET` };
}

export function parseDelayDaysInput(raw) {
  const str = String(raw ?? '').trim();
  if (str === '') return null;
  const n = Number(str);
  return Number.isInteger(n) && n >= 0 && n <= MAX_FOLLOWUP_DAYS ? n : NaN;
}

function appendReviewAiBodyFields(out, { aiRewriteEnabled, reviewChannel, reviewFollowupCount }) {
  if (!aiRewriteEnabled) return;
  if (reviewChannel === 'email' || reviewChannel === 'sms') out.reviewChannel = reviewChannel;
  const parsedCount = String(reviewFollowupCount ?? '').trim();
  if (parsedCount === '0' || parsedCount === '1' || parsedCount === '2') out.reviewFollowupCount = Number(parsedCount);
}

export function visitComposerBodyFields({ composerMeta, willReview, oneTimeRecapOnly, allowFollowups = true, reviewCustomNote, reviewDelayDays, reviewChannel, reviewFollowupCount, followups } = {}) {
  if (!composerMeta?.enabled) return {};
  const out = {};
  if (willReview && !oneTimeRecapOnly && composerMeta.reviewComposerEnabled !== false) {
    const cleanNote = normalizeComposerText(reviewCustomNote);
    if (cleanNote) out.reviewCustomNote = cleanNote;
    const parsedDays = parseDelayDaysInput(reviewDelayDays);
    if (Number.isInteger(parsedDays)) out.reviewDelayDays = parsedDays;
    appendReviewAiBodyFields(out, { aiRewriteEnabled: composerMeta.aiRewriteEnabled, reviewChannel, reviewFollowupCount });
  }
  const rows = allowFollowups && Array.isArray(followups) ? followups : [];
  if (rows.length) {
    out.visitFollowups = rows.map((row) => ({
      delayDays: Number(row.delayDays), text: normalizeComposerText(row.text),
      ...(row.visit?.id ? { attachVisitId: row.visit.id } : {}),
    }));
  }
  return out;
}

function validateReviewSection({ willReview, oneTimeRecapOnly, reviewCustomNote, reviewDelayDays, meta, now }) {
  if (!willReview || oneTimeRecapOnly || meta.reviewComposerEnabled === false) return { error: null, delayedDay: null };
  const parsedDays = parseDelayDaysInput(reviewDelayDays);
  if (Number.isNaN(parsedDays)) return { error: `Review wait days must be 0 to ${MAX_FOLLOWUP_DAYS}.`, delayedDay: null };
  const cleanNote = normalizeComposerText(reviewCustomNote);
  if (cleanNote) {
    const check = checkComposerText(cleanNote, {
      kind: 'review_ask', firstName: meta.firstName, techName: meta.techName, closing: meta.closing, delayDays: parsedDays || 0, now,
    });
    if (!check.ok) return { error: `Review note: ${check.errors[0]}`, delayedDay: null };
  }
  const delayedDay = parsedDays > 0 ? previewSendDayET({ serviceDate: meta.serviceDate, delayDays: parsedDays, now }).ymd : null;
  return { error: null, delayedDay };
}

export function composerReplacesReviewTiming(meta) {
  return Boolean(meta && meta.enabled && meta.reviewComposerEnabled !== false);
}

export function composerHasCustomReviewDays(meta, reviewDelayDays) {
  return composerReplacesReviewTiming(meta) && String(reviewDelayDays || '').trim() !== '';
}

export function visitComposerHasDraft(state) {
  const s = state || {};
  return Boolean(
    String(s.reviewCustomNote || '').trim()
    || String(s.reviewDelayDays ?? '').trim() !== ''
    || ['email', 'sms'].includes(s.reviewChannel)
    || String(s.reviewFollowupCount ?? '').trim() !== ''
    || (Array.isArray(s.followups) && s.followups.length > 0),
  );
}

export function visitComposerDraftPayload(state) {
  const rows = Array.isArray(state?.followups) ? state.followups : [];
  return {
    reviewCustomNote: String(state?.reviewCustomNote || ''),
    reviewDelayDays: String(state?.reviewDelayDays ?? ''),
    ...(state?.reviewChannel === 'email' || state?.reviewChannel === 'sms' ? { reviewChannel: state.reviewChannel } : {}),
    ...(String(state?.reviewFollowupCount ?? '').trim() !== '' ? { reviewFollowupCount: String(state.reviewFollowupCount) } : {}),
    visitFollowups: rows.map((r, i) => ({
      id: String(r?.id || `fu-draft-${i}`),
      delayDays: String(r?.delayDays ?? '7'),
      text: String(r?.text || ''),
    })),
  };
}

export function normalizeRestoredFollowups(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, MAX_PENDING_FOLLOWUPS).map((r, i) => ({
    id: String(r?.id || `fu-restored-${i}`),
    delayDays: String(r?.delayDays ?? '7'),
    text: String(r?.text || ''),
  }));
}

export function wrapUpComposerSummary(view) {
  const meta = view?.composerMeta;
  if (!meta?.enabled) return [];
  const noteAdded = Boolean(view?.composer?.reviewCustomNote?.trim());
  const fuCount = (meta.pendingFollowups?.length || 0) + (view?.composer?.followups?.length || 0);
  return [noteAdded ? 'Note added' : '', fuCount > 0 ? `Follow-ups: ${fuCount}` : ''].filter(Boolean);
}

export function wrapUpExpandLabel(composerMeta) {
  return composerMeta?.enabled ? 'Follow-up & wrap-up' : 'Edit wrap-up';
}

export function composerSubmitReviewFields({ composerMeta, panelIsAdmin, willReview, oneTimeRecapOnly, backfillQuietCloseout, visitComposer, reviewTiming, selectedReviewDelayMinutes, selectedReviewScheduledFor, defaultTiming = 'auto' }) {
  const activeMeta = panelIsAdmin ? composerMeta : null;
  const ownsTiming = composerReplacesReviewTiming(activeMeta);
  return {
    reviewTiming: oneTimeRecapOnly ? 'now' : (ownsTiming ? defaultTiming : reviewTiming),
    reviewDelayMinutes: ownsTiming ? undefined : selectedReviewDelayMinutes,
    reviewScheduledFor: oneTimeRecapOnly || ownsTiming ? null : selectedReviewScheduledFor,
    ...visitComposerBodyFields({ composerMeta: activeMeta, willReview, oneTimeRecapOnly, allowFollowups: !backfillQuietCloseout, ...visitComposer }),
  };
}

export function composerSubmitPrecheck({ sideEffectsCommitted, panelIsAdmin, composerMeta, willReview, oneTimeRecapOnly, backfillQuietCloseout, visitComposer, reviewTiming, reviewCustomAt, customReviewTimeProblem }) {
  if (sideEffectsCommitted) return null;
  const activeMeta = panelIsAdmin ? composerMeta : null;
  const composerErr = visitComposerProblem({ composerMeta: activeMeta, willReview, oneTimeRecapOnly, allowFollowups: !backfillQuietCloseout, ...visitComposer });
  if (composerErr) return composerErr;
  if (!oneTimeRecapOnly && !composerReplacesReviewTiming(activeMeta) && willReview && reviewTiming === 'custom') {
    return customReviewTimeProblem(reviewCustomAt);
  }
  return null;
}

export function restoreComposerTimingDraft(savedDraft, { composerOwnsReviewTiming, defaultTiming, normalizeReviewTiming, setReviewTiming, setReviewCustomAt, visitComposer }) {
  setReviewTiming(composerOwnsReviewTiming ? defaultTiming : normalizeReviewTiming(savedDraft.reviewTiming));
  setReviewCustomAt(composerOwnsReviewTiming ? '' : (savedDraft.reviewCustomAt || ''));
  visitComposer.restore(savedDraft);
}

function validateFollowupRows({ rows, meta, delayedDay, now }) {
  const pending = meta.pendingFollowups || [];
  if (pending.length + rows.length > MAX_PENDING_FOLLOWUPS) {
    return `Maximum ${MAX_PENDING_FOLLOWUPS} pending follow-up texts per customer (${pending.length} already queued).`;
  }
  const usedDays = new Set(pending.map((p) => (p.scheduledFor ? etDateString(new Date(p.scheduledFor)) : null)).filter(Boolean));
  if (delayedDay) usedDays.add(delayedDay);
  for (let i = 0; i < rows.length; i += 1) {
    const days = parseDelayDaysInput(rows[i]?.delayDays);
    if (!Number.isInteger(days)) return `Follow-up #${i + 1}: wait days must be 0 to ${MAX_FOLLOWUP_DAYS}.`;
    const visit = rows[i].visit || {};
    const check = checkComposerText(rows[i]?.text, { kind: 'follow_up', firstName: meta.firstName, techName: meta.techName, delayDays: days, now, visitLine: visit.line });
    if (!check.ok) return `Follow-up #${i + 1}: ${check.errors[0]}`;
    const day = previewSendDayET({ serviceDate: meta.serviceDate, delayDays: days, now }).ymd;
    if (visit.date && day >= visit.date) return `Follow-up #${i + 1} would send on or after the visit it names. Send it sooner or turn off "Add the visit to this text".`;
    if (usedDays.has(day)) return `Follow-up #${i + 1} lands on the same day (${day}) as another scheduled text — pick a different day.`;
    usedDays.add(day);
  }
  return null;
}

export function visitComposerProblem(opts = {}) {
  const meta = opts.composerMeta;
  if (!meta?.enabled) return null;
  if (opts.willReview && !opts.oneTimeRecapOnly && opts.aiBusy) {
    return 'Wait for the AI review options to finish generating before finishing.';
  }
  if (opts.willReview && !opts.oneTimeRecapOnly && opts.aiSkipReason) {
    return 'AI flagged an issue in your review note. Turn off "Send review request" or dismiss the warning before finishing.';
  }
  const now = opts.now || new Date();
  const rev = validateReviewSection({
    willReview: opts.willReview, oneTimeRecapOnly: opts.oneTimeRecapOnly,
    reviewCustomNote: opts.reviewCustomNote, reviewDelayDays: opts.reviewDelayDays, meta, now,
  });
  if (rev.error) return rev.error;
  const rows = opts.allowFollowups !== false && Array.isArray(opts.followups) ? opts.followups : [];
  return rows.length ? validateFollowupRows({ rows, meta, delayedDay: rev.delayedDay, now }) : null;
}
