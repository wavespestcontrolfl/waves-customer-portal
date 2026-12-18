/**
 * Wrap-up 5-option AI review middle-line rewriter (GATE_VISIT_FOLLOWUP_AI_REWRITE).
 *
 * Owner ruling 2026-12-18 ("do all" + "flipoped and go", Fable 5.2 advised):
 * - Admin-only in v1, dark by default behind GATE_VISIT_FOLLOWUP_AI_REWRITE.
 * - One Haiku 5.5 call returns up to 5 varied, neighborly middle sentences so
 *   "Try another" cycles options 1..5 in 0ms for $0 extra API cost.
 * - AI writes ONLY the middle sentence; greeting, Waves/tech name, and tracked
 *   review link stay server-locked.
 * - Hard daily cap (50 calls/ET day), deterministic negative-cue skip guard,
 *   lock-screen sensitive-pest blocklist, and full BANNED_RULES + 1-segment GSM-7 check.
 */
const { TEXT_POLICIES } = require('../config/models');
const { dispatchWithFallback } = require('./llm/call');
const { etDateString } = require('../utils/datetime-et');
const PostVisitFollowUp = require('./post-visit-followup');
const logger = require('./logger');

const MAX_DAILY_CALLS = 50;
const MAX_OPTIONS = 5;
const MIN_CUE_CHARS = 2;
const MAX_CUE_CHARS = 160;
const LANE_ID = 'review_wrapup_ai';

// Sensitive pests excluded from lock-screen SMS wording.
const SENSITIVE_LOCKSCREEN_PEST_RE = /\b(?:cock)?roach(?:es)?|palmetto\s*bugs?|bed\s*bugs?|rats?|mice|mouse|rodents?|fleas?\b/i;

// Deterministic bad-cue pre-check: never polish an unhappy visit into a cheerful review ask.
const NEGATIVE_CUE_RE = /\b(?:mad|angry|upset|furious|livid|yelled|yelling|complaint|complained|unhappy|dissatisfied|cancel(?:led|ed|ing)?|refund|damage[ds]?|broke|broken|stained|dead\s*(?:tree|plant|shrub|grass|lawn)|sick|illness|still\s+seeing|didn'?t\s+work|not\s+working|terrible|horrible|worst)\b/i;

const SYSTEM_PROMPT = [
  'You write 5 short, natural middle sentences for a local pest/lawn technician following up after a home visit.',
  'Return JSON only: {"skip_reason": null | "<reason>", "options": ["...", "...", "...", "...", "..."]}',
  '',
  'Rules for every option:',
  '1. One plain sentence, 35-62 characters max, plain ASCII only (no smart quotes, em-dashes, or emojis).',
  '2. Mention the tech cue naturally in neighborly everyday language (no stiff corporate phrases like "Thank you for choosing..." or "We value your business").',
  '3. Vary all 5 options in phrasing and angle (warm, casual, job-focused, appreciative, neighborly).',
  '4. NEVER include: greeting ("Hi Pat"), tech or company name, review link, "Google review", "5-star", "positive review", "if you are happy", discounts, prices, product names, "safe", "non-toxic", "EPA", "cleared", "eradicated", "eliminated", guarantees, or drying times.',
  '5. If delay_days > 0, NEVER use the word "today".',
  '6. Lock-screen privacy: NEVER write "roaches", "cockroaches", "palmetto bugs", "bed bugs", "rats", "mice", "rodents", or "fleas" - soften to "the issue we treated" or "the spots we worked on".',
  '7. Bad-cue safety: If tech_cue mentions an angry/upset customer, damage, complaint, cancel, or unresolved bugs, return {"skip_reason": "<short plain reason>", "options": []}.',
].join('\n');

const dailyCounts = new Map();

function countTodayCalls(now = new Date()) {
  const day = etDateString(now);
  for (const k of dailyCounts.keys()) {
    if (k !== day) dailyCounts.delete(k);
  }
  return { day, count: dailyCounts.get(day) || 0 };
}

function recordTodayCall(now = new Date()) {
  const { day, count } = countTodayCalls(now);
  dailyCounts.set(day, count + 1);
  return Math.max(0, MAX_DAILY_CALLS - (count + 1));
}

function resetDailyCallsForTest() {
  dailyCounts.clear();
}

function formatCustomReviewEmailPreview({ firstName = '', techName = '', middle = '' } = {}) {
  const greeting = PostVisitFollowUp.buildGreeting({ firstName, techName });
  const clean = PostVisitFollowUp.normalizeComposerText(middle);
  const sentence = clean ? (/[.!?]$/.test(clean) ? clean : `${clean}.`) : 'Thanks for having us out.';
  const first = String(firstName || '').trim().split(/\s+/)[0] || '';
  const subject = first ? `Quick question about your Waves visit, ${first}` : 'Quick question about your Waves visit';
  const body = `${greeting} ${sentence} If you have 30 seconds, we'd love to hear how your visit went.`;
  return { subject, body };
}

function filterVerifiedOptions(rawOptions, opts) {
  const seen = new Set();
  const valid = [];
  for (const item of Array.isArray(rawOptions) ? rawOptions : []) {
    if (typeof item !== 'string') continue;
    const clean = PostVisitFollowUp.normalizeComposerText(item);
    const key = clean.toLowerCase();
    if (!clean || seen.has(key) || SENSITIVE_LOCKSCREEN_PEST_RE.test(clean)) continue;
    const check = PostVisitFollowUp.composerCopyViolations(clean, {
      kind: 'review_ask',
      firstName: opts.firstName,
      techName: opts.techName,
      closing: opts.closing,
      delayDays: opts.delayDays || 0,
      now: opts.now,
    });
    if (!check.ok) continue;
    seen.add(key);
    valid.push(check.clean);
    if (valid.length >= MAX_OPTIONS) break;
  }
  return valid;
}

function parseModelJson(raw) {
  if (raw && typeof raw === 'object') return raw;
  const text = String(raw || '').trim();
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try { return JSON.parse(match[0]); } catch { return null; }
}

function makeStatusError(message, statusCode, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function buildRewritePromptPayload({ cleanCue, firstName, techName, serviceName, delayDays }) {
  return JSON.stringify({
    customer_first_name: String(firstName || '').trim().split(/\s+/)[0] || '',
    tech_first_name: String(techName || '').trim().split(/\s+/)[0] || '',
    service_name: String(serviceName || '').trim(),
    tech_cue: cleanCue,
    delay_days: Number.isInteger(delayDays) ? delayDays : 0,
  });
}

async function callRewriteModel({ userPrompt, invokeModel }) {
  try {
    const raw = invokeModel
      ? await invokeModel({ system: SYSTEM_PROMPT, text: userPrompt })
      : await dispatchWithFallback(TEXT_POLICIES.visitFollowupAiRewrite, {
        system: SYSTEM_PROMPT,
        text: userPrompt,
        jsonMode: true,
        maxTokens: 320,
        timeoutMs: 8000,
        laneId: LANE_ID,
        promptVersion: 'v1',
      });
    return parseModelJson(raw?.parsed ?? raw?.text ?? raw);
  } catch (err) {
    logger.warn(`[review-wrapup-ai] model call failed: ${err.message}`);
    throw makeStatusError('Could not generate AI options right now. Try again or type a short line.', 502, 'ai_unavailable');
  }
}

function assertValidCueAndQuota(cue, now) {
  const cleanCue = PostVisitFollowUp.normalizeComposerText(cue);
  if (cleanCue.length < MIN_CUE_CHARS || cleanCue.length > MAX_CUE_CHARS) {
    throw makeStatusError(`Enter a short note (${MIN_CUE_CHARS}-${MAX_CUE_CHARS} characters) before tapping Write with AI.`, 400, 'invalid_cue');
  }
  const { count } = countTodayCalls(now);
  if (NEGATIVE_CUE_RE.test(cleanCue)) {
    return {
      earlyReturn: {
        options: [],
        skipReason: 'This note sounds like an issue or complaint. Skip the review ask for this visit.',
        dailyRemaining: Math.max(0, MAX_DAILY_CALLS - count),
      },
    };
  }
  if (count >= MAX_DAILY_CALLS) {
    throw makeStatusError(`Daily AI review rewrite limit reached (${MAX_DAILY_CALLS}/day). Type your note or use a Quick mention chip.`, 429, 'daily_cap_reached');
  }
  return { cleanCue, earlyReturn: null };
}

async function generateReviewMiddleOptions({
  cue, firstName = '', techName = '', serviceName = '', closing = '', delayDays = 0, now = new Date(),
  invokeModel = null,
} = {}) {
  const check = assertValidCueAndQuota(cue, now);
  if (check.earlyReturn) return check.earlyReturn;
  const userPrompt = buildRewritePromptPayload({ cleanCue: check.cleanCue, firstName, techName, serviceName, delayDays });
  const dailyRemaining = recordTodayCall(now);
  const parsed = await callRewriteModel({ userPrompt, invokeModel });
  if (parsed?.skip_reason) {
    return { options: [], skipReason: String(parsed.skip_reason).slice(0, 180), dailyRemaining };
  }
  const options = filterVerifiedOptions(parsed?.options, { firstName, techName, closing, delayDays, now });
  if (!options.length) {
    throw makeStatusError('AI drafts did not pass Waves text rules. Try a simpler cue or type a short line.', 422, 'no_compliant_options');
  }
  return { options, skipReason: null, dailyRemaining };
}

module.exports = {
  MAX_DAILY_CALLS,
  MAX_OPTIONS,
  SYSTEM_PROMPT,
  SENSITIVE_LOCKSCREEN_PEST_RE,
  NEGATIVE_CUE_RE,
  formatCustomReviewEmailPreview,
  filterVerifiedOptions,
  generateReviewMiddleOptions,
  resetDailyCallsForTest,
};
