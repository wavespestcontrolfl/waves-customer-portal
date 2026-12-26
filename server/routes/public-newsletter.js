/**
 * Public newsletter routes — unsubscribe + signup (no auth).
 *
 * Mounted at /api/public/newsletter. The unsubscribe token is the auth here,
 * which is the standard pattern for List-Unsubscribe / one-click — mail
 * providers POST from IPs we can't allowlist, and the recipient proves
 * ownership-of-address by holding the token we mailed them.
 */

const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();
const db = require('../models/db');
const { stripPersonalizationTokens } = require('../services/newsletter-draft');
const {
  resolveEvclickDirect, eventUrlMapForSend, recordEventClick, eventRedirectWithoutRecording,
} = require('../services/newsletter-event-clicks');
const logger = require('../services/logger');
const { getPublishedPosts } = require('../services/newsletter-feed');
const {
  subscribeOrResubscribe, lookupByToken, confirmByToken, EMAIL_RE, whereOptOutNeedsWrite, hasLiveConfirmation,
  WAITLIST_SOURCE, applyWaitlistTags, signupEmailError,
} = require('../services/newsletter-subscribers');
const { sendConfirmationEmail } = require('../services/newsletter-confirm');
const { screenPublicSignup, sourceLabel } = require('../services/newsletter-signup-screen');
const { allowedOrigins } = require('../config/cors-origins');
const { newsletterTurnstileLive } = require('../config/feature-gates');
const { verifyTurnstileToken } = require('../utils/turnstile');
const AutomationRunner = require('../services/automation-runner');
const { resolveAnswer, recordQuizResponse, getQuiz, quizBookingUrl } = require('../services/newsletter-quiz');
const {
  resolveReaction,
  resolveMissingKeys,
  recordFeedbackReaction,
  MISSING_OPTIONS,
} = require('../services/newsletter-feedback');
const { WAVES_SUPPORT_PHONE_DISPLAY, WAVES_SUPPORT_PHONE_TEL } = require('../constants/business');
const { glassUniversalFooterHtml } = require('../services/email-template');

// Per-IP rate limiter on POST /subscribe. The global /api/ limiter in
// index.js is shared across every public endpoint, so a subscribe-spam
// botnet can eat the budget for legitimate portal traffic. This caps
// signup at 5 per minute per IP — enough for legitimate retries on a
// shared NAT, well below what a flood attempt needs.
const subscribeLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many subscribe attempts. Try again in a minute.' },
});

// Per-IP limiter on the public quiz endpoints (GET render + POST tag write).
// An unauthenticated mutation needs its own cap on top of the global /api/
// limiter so a token-guessing / tag-spam loop can't churn. 30/min is generous
// for a real recipient (one tap) but well below what abuse needs.
const quizLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Try again in a minute.' },
});

function setPrivatePageHeaders(res) {
  const headers = {
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex',
    'Referrer-Policy': 'no-referrer',
  };
  if (typeof res.set === 'function') {
    res.set(headers);
  } else if (typeof res.setHeader === 'function') {
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  }
}

function sendConfirmHtml(res, heading, bodyHtml, status = 200) {
  setPrivatePageHeaders(res);
  return res.status(status).type('html').send(renderConfirmPage(heading, bodyHtml));
}

function escapeHtml(s) {
  if (s == null) return '';
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

async function maybeEnrollConfirmedQuoteLead(subscriber) {
  if (!subscriber?.quote_lead_automation_pending) return;
  try {
    const result = await AutomationRunner.enrollCustomer({
      templateKey: 'new_lead',
      customer: {
        id: subscriber.customer_id || null,
        email: subscriber.email,
        first_name: subscriber.first_name || null,
        last_name: subscriber.last_name || null,
      },
      // The quote lead persisted with the pending flag (public-quote.js) —
      // the consultation-booking block reads it at send time (Codex #4813
      // r1 P1). Null when the flag predates the column.
      context: { leadId: subscriber.quote_lead_id || null },
    });
    await db('newsletter_subscribers').where({ id: subscriber.id }).update({
      quote_lead_automation_pending: false,
      quote_lead_id: null,
      updated_at: new Date(),
    });
    logger.info(`[newsletter] confirmed quote subscriber id=${subscriber.id}; new_lead ${result.enrolled ? 'queued' : 'skipped'}`);
  } catch (err) {
    logger.error(`[newsletter] confirmed quote subscriber id=${subscriber.id} new_lead failed: ${err.message}`);
  }
}

// POST /api/public/newsletter/unsubscribe/:token
// RFC 8058 one-click: mail clients POST here with no auth + no form body.
// Must return 200 quickly or Gmail/Apple Mail will treat the unsub as failed.
router.post('/unsubscribe/:token', async (req, res) => {
  try {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.token);
    // Atomic token consumption (Codex #3084 r45): the old read-by-token +
    // update-by-ID pair raced the email-correction fanout — the id
    // survives a token rotation, so a stale link delivered to a rejected
    // mailbox could opt out the freshly RETARGETED subscriber (the
    // r18/r41 rule: rotation revokes the old mailbox's authority), and a
    // merge-deleted row made the id-only write a silent no-op. One
    // conditional UPDATE keyed on the token serializes against the
    // fanout's FOR UPDATE row locks and consumes the token only while it
    // still owns the row; after a correction commits, the rotated/removed
    // token correctly matches nothing.
    let unsubRows = [];
    if (isUuid) {
      unsubRows = await whereOptOutNeedsWrite(db('newsletter_subscribers')
        .where({ unsubscribe_token: req.params.token }))
        .update({
          status: 'unsubscribed',
          unsubscribed_at: new Date(),
          updated_at: new Date(),
        }, ['id', 'email']);
      if (unsubRows.length) {
        logger.info(`[newsletter] One-click unsubscribe for subscriber id=${unsubRows[0].id}`);
      }
    }

    // A deliberate browser form submit gets a useful result page. RFC 8058
    // mail-client POSTs and API clients keep the uniform JSON response; both
    // valid and stale tokens return 200 so this is not an enumeration oracle.
    const isFormSubmission = req.body?.confirm_unsubscribe === '1';
    if (!isFormSubmission) return res.status(200).json({ success: true });

    // Page copy: a consumed token shows the unsubscribed address; an
    // already-unsubscribed revisit stays idempotent (read-only re-check);
    // a rotated/unknown token gets the expired message.
    const sub = unsubRows[0]
      || (isUuid
        ? await db('newsletter_subscribers').where({ unsubscribe_token: req.params.token }).first()
        : null);
    const email = sub ? escapeHtml(sub.email) : '';
    const heading = sub ? "You're unsubscribed." : 'Link expired or invalid.';
    const bodyHtml = sub
      ? `<p>We won't send any more newsletters${email ? ` to <span class="email">${email}</span>` : ''}.</p>
         <p style="margin-bottom:0">If this was a mistake, sign up again at <a href="https://www.wavespestcontrol.com/newsletter/">/newsletter</a>.</p>`
      : `<p>This unsubscribe link is expired or invalid.</p><p style="margin-bottom:0">Email <a href="mailto:contact@wavespestcontrol.com">contact@wavespestcontrol.com</a> and we'll help.</p>`;
    return sendConfirmHtml(res, heading, bodyHtml, 200);
  } catch (err) {
    logger.error(`[newsletter] unsubscribe POST failed: ${err.message}`);
    if (req.body?.confirm_unsubscribe === '1') {
      return sendConfirmHtml(res, 'Something went wrong.', '<p style="margin-bottom:0">Please try again or email <a href="mailto:contact@wavespestcontrol.com">contact@wavespestcontrol.com</a> to unsubscribe.</p>', 500);
    }
    res.status(200).json({ success: true });  // still 200 for mail clients
  }
});

// GET /api/public/newsletter/unsubscribe/:token
// Human-visible unsubscribe confirmation. This GET is deliberately read-only:
// corporate link scanners prefetch message URLs, so mutating here would opt a
// recipient out before they ever opened the email. The form POST is the human
// gesture; RFC 8058 mail clients continue to POST directly to the same route.
router.get('/unsubscribe/:token', async (req, res) => {
  try {
    // Guard against non-uuid input — Postgres rejects the cast with a 500.
    // A malformed token is cosmetically identical to a stale one: show the
    // happy page, don't leak the error.
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.token);
    const sub = isUuid
      ? await db('newsletter_subscribers').where({ unsubscribe_token: req.params.token }).first()
      : null;

    // Escape historic rows defensively even though current signup validation
    // rejects HTML-special characters.
    const email = sub ? escapeHtml(sub.email) : '';
    let heading; let bodyHtml;
    // An unsubscribed row that holds a live re-signup token (sweep #7765 B5)
    // still gets the form: the POST revokes that emailed confirmation link.
    if (sub?.status === 'unsubscribed' && !hasLiveConfirmation(sub)) {
      heading = "You're already unsubscribed.";
      bodyHtml = `<p>No more newsletters will be sent${email ? ` to <span class="email">${email}</span>` : ' to this address'}.</p>`;
    } else if (sub) {
      const tokenSafe = escapeHtml(req.params.token);
      heading = 'Confirm unsubscribe.';
      bodyHtml = `
        <p>Stop newsletter emails${email ? ` to <span class="email">${email}</span>` : ''}?</p>
        <form method="POST" action="/api/public/newsletter/unsubscribe/${tokenSafe}">
          <button type="submit" name="confirm_unsubscribe" value="1" class="btn">Unsubscribe</button>
        </form>
        <p style="margin-bottom:0; font-size:14px; color:#4F5B70;">Nothing changes until you click the button.</p>`;
    } else {
      heading = 'Link expired or invalid.';
      bodyHtml = `<p>This unsubscribe link no longer matches a subscription.</p><p style="margin-bottom:0">Email <a href="mailto:contact@wavespestcontrol.com">contact@wavespestcontrol.com</a> and we'll help.</p>`;
    }
    return sendConfirmHtml(res, heading, bodyHtml, 200);
  } catch (err) {
    logger.error(`[newsletter] unsubscribe GET failed: ${err.message}`);
    return sendConfirmHtml(res, 'Something went wrong.', '<p style="margin-bottom:0">Please try again or email <a href="mailto:contact@wavespestcontrol.com">contact@wavespestcontrol.com</a> to unsubscribe.</p>', 500);
  }
});

// ── In-email engagement quiz ─────────────────────────────────────────
// A per-recipient answer link tags the matching subscriber for segmentation
// (newsletter-quiz.js). Same GET-renders / POST-mutates split as confirm, AND
// for the same reason: corporate mail gateways (Defender/Mimecast/Proofpoint,
// Outlook safe-link) pre-fetch every URL in a message — some execute JS — so
// the tag write must hang off a DELIBERATE user gesture (the confirm <form>
// submit below), never a GET or an on-load script. A scanner that opens all
// four answer links sees only the render and writes nothing.

// GET /api/public/newsletter/quiz/:token/:quizId/:answer
// Read-only confirm page with a single submit button. No mutation here.
router.get('/quiz/:token/:quizId/:answer', quizLimiter, async (req, res) => {
  try {
    const { quizId, answer } = req.params;
    const ans = resolveAnswer(quizId, answer); // null when unknown — copy degrades gracefully
    const label = ans ? ans.label : null;
    const tokenSafe = escapeHtml(req.params.token);
    const quizIdSafe = encodeURIComponent(quizId);
    const answerSafe = encodeURIComponent(answer);

    // A poll vote that names one of its answers reads like a poll: its question,
    // "Count my vote", and the way to change the vote. A vote counts once per
    // email and the last confirmed one wins (recordQuizResponse overwrites the
    // delivery row). Every other quiz, and a poll link with no such answer,
    // keeps the confirm page below. Nothing is written on a GET.
    const quiz = getQuiz(quizId);
    const pollVote = quiz?.poll && label;
    const heading = pollVote ? escapeHtml(quiz.question) : 'One tap to confirm.';
    // A poll is just for fun and nothing follows a vote (no tag, no call, no
    // visit), so its page names the answer and promises no next step.
    const picked = label ? `You picked <strong>${escapeHtml(label)}</strong>.` : '';
    const lead = quiz?.poll ? picked : `${picked}${picked ? ' ' : ''}Tap confirm and we'll take it from here.`;
    const buttonText = pollVote ? 'Count my vote' : `Confirm${label ? ` — ${escapeHtml(label)}` : ''}`;
    const smallLine = pollVote
      ? 'Changed your mind? Tap another answer in the email. Your last vote counts.'
      : "If you didn't tap this, just close this tab — nothing changes until you click the button.";
    const bodyHtml = `
          ${lead ? `<p>${lead}</p>` : ''}
          <form method="POST" action="/api/public/newsletter/quiz/${tokenSafe}/${quizIdSafe}/${answerSafe}">
            <button type="submit" class="btn">${buttonText}</button>
          </form>
          <p style="margin-bottom:0; font-size:14px; color:#4F5B70;">${smallLine}</p>
        `;
    return sendConfirmHtml(res, heading, bodyHtml, 200);
  } catch (err) {
    logger.error(`[newsletter] quiz GET failed: ${err.message}`);
    return sendConfirmHtml(res, 'Something went wrong.', '<p style="margin-bottom:0">Please try again or email <a href="mailto:contact@wavespestcontrol.com">contact@wavespestcontrol.com</a> and we\'ll help.</p>', 500);
  }
});

// POST /api/public/newsletter/quiz/:token/:quizId/:answer
// The mutation: tag the subscriber + stamp the delivery row. Fired by the
// confirm <form> above (deliberate user gesture). Two response shapes like the
// confirm flow — HTML for the form submit, JSON for any fetch() client. Always
// 200 (mirrors unsubscribe) so the endpoint can't probe which tokens/answers
// are real.
router.post('/quiz/:token/:quizId/:answer', quizLimiter, async (req, res) => {
  try {
    const { token, quizId, answer } = req.params;
    await recordQuizResponse({ token, quizId, answerKey: answer });

    const isFormSubmission = req.is('application/x-www-form-urlencoded') || req.is('multipart/form-data');
    if (!isFormSubmission) {
      return res.status(200).json({ ok: true });
    }

    // Per-quiz copy so pest/mosquito respondents don't see lawn wording.
    const quiz = getQuiz(quizId);
    const landingLine = quiz?.landingLine || "We'll follow up on your next visit.";
    const bookLabel = quiz?.bookLabel || 'Book a visit';
    // Deep-link straight to /book with the respondent's service pre-selected +
    // quiz attribution, instead of dropping them on the generic service picker.
    const bookUrl = quizBookingUrl(quizId);
    const heading = "Thanks — we've got you.";
    // landingCtaSuppressed (e.g. the stay-subscribed win-back): the answer
    // isn't a service interest, so no booking pitch on the thank-you page.
    const bodyHtml = quiz?.landingCtaSuppressed
      ? `<p style="margin-bottom:0;">${escapeHtml(landingLine)}</p>`
      : `
          <p>${escapeHtml(landingLine)}</p>
          <p style="margin-bottom:6px;">Want it sooner?</p>
          <p style="margin:0 0 10px;"><a href="${escapeHtml(bookUrl)}" class="btn">${escapeHtml(bookLabel)}</a></p>
          <p style="margin-bottom:0; font-size:14px;">or call us at <a href="${WAVES_SUPPORT_PHONE_TEL}">${escapeHtml(WAVES_SUPPORT_PHONE_DISPLAY)}</a>.</p>
        `;
    return sendConfirmHtml(res, heading, bodyHtml, 200);
  } catch (err) {
    logger.error(`[newsletter] quiz POST failed: ${err.message}`);
    res.status(200).json({ ok: true });
  }
});

// ── In-email reaction footer ─────────────────────────────────────────
// "How was this week's newsletter? 👍 Great · 😐 Okay · 👎 Needs work"
// (newsletter-feedback.js). Same GET-renders / POST-mutates split as the
// quiz, AND for the same reason: corporate mail gateways pre-fetch every
// URL in a message — some execute JS — so the delivery-row write must hang
// off a DELIBERATE user gesture (the confirm <form> submit), never a GET or
// an on-load script. A scanner that opens all three reaction links sees
// only the render and writes nothing.

// Shares the quiz endpoints' abuse posture: unauthenticated, so a
// token-guessing loop needs its own cap on top of the global /api/ limiter.
const feedbackLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Try again in a minute.' },
});

// GET /api/public/newsletter/e/:token/:eventId
// Event details click-through: records ONE analytics row per
// (send, event, recipient) — dedupe is the unique constraint, so
// scanner prefetch inflates by at most one per recipient/event,
// uniformly across events (relative rates stay usable, same trade
// as all industry email click tracking) — then 302s to the DB-locked
// event URL. Unknown token = untracked redirect; unknown event =
// homepage. Never blocks the reader: any failure still redirects.
// Soft per-IP budget for click ATTRIBUTION only — over budget we skip
// the analytics write but STILL redirect (a shared scanner or NAT must
// never turn reader links into 429 JSON; the route contract is "never
// blocks the reader"). Bounded in-memory: the window map is cleared
// wholesale if it ever grows unreasonably.
const clickBudgetByIp = new Map();
function overClickBudget(ip) {
  const now = Date.now();
  if (clickBudgetByIp.size > 10000) clickBudgetByIp.clear();
  const slot = clickBudgetByIp.get(ip);
  if (!slot || now > slot.resetAt) {
    clickBudgetByIp.set(ip, { count: 1, resetAt: now + 60000 });
    return false;
  }
  slot.count += 1;
  return slot.count > 120;
}

router.get('/e/:token/:eventId', async (req, res) => {
  const fallback = 'https://www.wavespestcontrol.com/';
  try {
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidRe.test(req.params.eventId)) return res.redirect(302, fallback);
    let redirectUrl;
    if (overClickBudget(req.ip)) {
      // Attribution suppressed; redirect preserved.
      redirectUrl = await eventRedirectWithoutRecording({
        engagementToken: String(req.params.token).slice(0, 64),
        eventId: req.params.eventId,
      });
    } else {
      ({ redirectUrl } = await recordEventClick({
        engagementToken: String(req.params.token).slice(0, 64),
        eventId: req.params.eventId,
        userAgent: req.get('user-agent'),
      }));
    }
    // Only http(s) destinations — event_url is validated at ingestion,
    // but a defensive check costs nothing on a redirect endpoint.
    const safe = /^https?:\/\//i.test(String(redirectUrl || '')) ? redirectUrl : fallback;
    return res.redirect(302, safe);
  } catch (err) {
    logger.warn(`[newsletter] event click redirect failed: ${err.message}`);
    return res.redirect(302, fallback);
  }
});

// GET /api/public/newsletter/feedback/:token/:reaction
// Read-only confirm page. For 👎 the page doubles as the "what was missing?"
// form (owner-specified options), so one email tap + one submit records the
// reaction AND the follow-up in a single deliberate gesture.
router.get('/feedback/:token/:reaction', feedbackLimiter, async (req, res) => {
  try {
    const reaction = resolveReaction(req.params.reaction); // null → copy degrades gracefully
    const tokenSafe = escapeHtml(req.params.token);
    const reactionSafe = encodeURIComponent(req.params.reaction);
    const formAction = `/api/public/newsletter/feedback/${tokenSafe}/${reactionSafe}`;
    const pick = reaction ? `${reaction.emoji} ${reaction.label}` : null;

    let heading; let bodyHtml;
    if (reaction && reaction.key === 'needs-work') {
      heading = 'What was missing?';
      const options = MISSING_OPTIONS.map((o) => `
            <label style="display:flex;align-items:center;gap:10px;min-height:44px;padding:6px 0;margin:0 0 4px;font-size:16px;color:#3F4A65;cursor:pointer;">
              <input type="checkbox" name="missing" value="${escapeHtml(o.key)}" style="width:20px;height:20px;flex:0 0 auto;" /><span>${escapeHtml(o.label)}</span>
            </label>`).join('');
      bodyHtml = `
          <p>You picked <strong>${escapeHtml(pick)}</strong>.</p>
          <form method="POST" action="${formAction}">
            ${options}
            <button type="submit" class="btn" style="margin-top:6px;">Send feedback</button>
          </form>
          <p style="margin-bottom:0; font-size:14px; color:#4F5B70;">Nothing is recorded until you tap the button — check any that apply (or none).</p>`;
    } else {
      heading = 'One tap to confirm.';
      bodyHtml = `
          <p>${pick
            ? `You picked <strong>${escapeHtml(pick)}</strong>. Tap confirm and it's counted.`
            : 'Tap confirm and your feedback is counted.'}</p>
          <form method="POST" action="${formAction}">
            <button type="submit" class="btn">Confirm${reaction ? ` — ${escapeHtml(reaction.label)}` : ''}</button>
          </form>
          <p style="margin-bottom:0; font-size:14px; color:#4F5B70;">If you didn't tap this, just close this tab — nothing changes until you click the button.</p>`;
    }
    return sendConfirmHtml(res, heading, bodyHtml, 200);
  } catch (err) {
    logger.error(`[newsletter] feedback GET failed: ${err.message}`);
    return sendConfirmHtml(res, 'Something went wrong.', '<p style="margin-bottom:0">Please try again or email <a href="mailto:contact@wavespestcontrol.com">contact@wavespestcontrol.com</a> and we\'ll help.</p>', 500);
  }
});

// POST /api/public/newsletter/feedback/:token/:reaction
// The mutation: stamp the reaction (+ any "missing" selections) on the
// delivery row. Fired by the confirm <form> above. Two response shapes like
// the quiz flow — HTML for the form submit, JSON for any fetch() client.
// Always 200 so the endpoint can't probe which tokens are real.
router.post('/feedback/:token/:reaction', feedbackLimiter, async (req, res) => {
  try {
    const { token, reaction } = req.params;
    await recordFeedbackReaction({ token, reaction, missing: req.body?.missing });

    const isFormSubmission = req.is('application/x-www-form-urlencoded') || req.is('multipart/form-data');
    if (!isFormSubmission) {
      return res.status(200).json({ ok: true });
    }

    const resolved = resolveReaction(reaction);
    let heading; let bodyHtml;
    if (resolved?.key === 'needs-work') {
      const picked = resolveMissingKeys(req.body?.missing);
      const labels = MISSING_OPTIONS.filter((o) => picked.includes(o.key)).map((o) => o.label);
      heading = 'Got it — thanks for the straight talk.';
      bodyHtml = `
          <p>${labels.length
            ? `Noted: <strong>${escapeHtml(labels.join(', '))}</strong>. Next issues will lean that way.`
            : 'Noted. Next issues will aim closer to home.'}</p>
          <p style="margin-bottom:0;">— The Waves Team 🌊</p>`;
    } else {
      heading = 'Thanks — that helps! 🌊';
      bodyHtml = `
          <p>Your take is counted and shapes next week's issue.</p>
          <p style="margin-bottom:0;">Know someone who'd dig the newsletter? Forward this week's issue their way.</p>`;
    }
    return sendConfirmHtml(res, heading, bodyHtml, 200);
  } catch (err) {
    logger.error(`[newsletter] feedback POST failed: ${err.message}`);
    res.status(200).json({ ok: true });
  }
});

// POST /api/public/newsletter/subscribe
// Body: { email, firstName?, lastName?, source? }
//
// Double-opt-in: new + resubscribe paths land at status='pending' and
// trigger a confirmation email. The recipient must click the link in
// that email (GET /confirm/:token below) before the row goes active.
// Existing active subscribers are grandfathered (no re-confirmation).
//
// Layered rate-limited: global /api/ limiter (index.js) plus the per-IP
// subscribeLimiter above to cap signup-spam without affecting other
// public endpoints.
//
// Bot checks (owner 2026-11-20 + Turnstile 2026-12-14):
// 1. Honeypot/timing screen (services/newsletter-signup-screen.js): a signup
//    that fills the website form's hidden field, a website-form signup with
//    too-short form timing, or one with no form timing that does not come from
//    a fleet page's browser (Origin), is dropped silently before any row,
//    Turnstile call, or email. A missing or malformed address is refused first
//    with the same 400 the signup itself gives.
// 2. Cloudflare Turnstile (utils/turnstile.js): verified server-side across
//    every public subscribe source under GATE_NEWSLETTER_TURNSTILE (dark by
//    default until the Astro fleet rolls out the widget; 403 on definitive
//    token failure when enforced; shadow-logged while off; fails open on
//    Cloudflare outage or misconfiguration). Submitting host comes strictly
//    from browser-set Origin/Referer headers — never raw request-body fields.
const KNOWN_NEWSLETTER_HOSTS = new Set(
  allowedOrigins.map((origin) => {
    try { return new URL(origin).hostname.toLowerCase(); } catch { return ''; }
  }).filter(Boolean)
);

function newsletterSubmitHost(req) {
  const headers = (req && req.headers) || {};
  for (const raw of [headers.origin, headers.referer]) {
    if (typeof raw !== 'string') continue;
    try {
      const parsed = new URL(raw);
      const host = parsed.hostname.toLowerCase();
      if ((parsed.protocol === 'https:' || parsed.protocol === 'http:')
          && !parsed.username && !parsed.password && KNOWN_NEWSLETTER_HOSTS.has(host)) {
        return host;
      }
    } catch { /* ignore malformed header */ }
  }
  return '';
}

async function guardPublicSubscribe(req, body) {
  const emailError = signupEmailError(body.email);
  if (emailError) return { status: 400, body: { error: emailError.message } };
  const screen = screenPublicSignup(body, { origin: req.headers?.origin });
  if (screen.drop) {
    logger.info(`[newsletter] public signup dropped reason=${screen.reason} source=${sourceLabel(body)}`);
    return { status: 200, body: { success: true, pending: true } };
  }
  const token = (typeof body.turnstile_token === 'string' && body.turnstile_token.trim())
    ? body.turnstile_token
    : body['cf-turnstile-response'];
  const turnstile = await verifyTurnstileToken(token, req.ip, newsletterSubmitHost(req));
  if (turnstile.ok) return null;
  const enforcedGate = newsletterTurnstileLive();
  logger.info(
    `[newsletter] turnstile ${turnstile.reason} ` +
      `(enforced=${turnstile.enforced}, gate=${enforcedGate}, source=${sourceLabel(body)})`
  );
  if (enforcedGate && turnstile.enforced) {
    return { status: 403, body: { error: 'Verification failed. Please try again.' } };
  }
  return null;
}

async function runSubscribeFollowUps(body, result) {
  const shouldSend = result.action === 'confirmation_sent' || result.action === 'confirmation_resent';
  if (!shouldSend) return;
  // Out-of-area waitlist signups carry zip/city tags so the office can see
  // where waitlisters live. Best-effort and never logged (PII): a failure
  // here must not fail the signup. Other sources are untouched.
  if (body.source === WAITLIST_SOURCE) {
    try {
      await applyWaitlistTags(result.subscriber, body.tags, { zip: body.zip, city: body.city });
    } catch (e) {
      logger.error(`[newsletter] waitlist tags not saved for subscriber id=${result.subscriber?.id} code=${e.code || 'unknown'}`);
    }
  }
  // Send (or resend) the confirmation email when the row is pending. Errors
  // are best-effort so we never leak provider status to the public form.
  try {
    await sendConfirmationEmail(result.subscriber);
  } catch (e) {
    logger.error(`[newsletter] confirmation email failed for subscriber id=${result.subscriber?.id}: ${e.message}`);
  }
}

router.post('/subscribe', subscribeLimiter, async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const blocked = await guardPublicSubscribe(req, body);
    if (blocked) return res.status(blocked.status).json(blocked.body);
    const result = await subscribeOrResubscribe({
      email: body.email,
      firstName: body.firstName || null,
      lastName: body.lastName || null,
      source: body.source || 'public_form',
      strict: true,
      requireConfirmation: true,
      // Anonymous form: repeat submits are throttled and an opted-out row
      // stays opted out until the emailed link is clicked (sweep #7765 B5).
      publicSignup: true,
    });
    await runSubscribeFollowUps(body, result);
    res.json({ success: true, pending: true });
  } catch (err) {
    if (err.code === 'INVALID_EMAIL' || err.code === 'EMAIL_REQUIRED') {
      return res.status(400).json({ error: err.message });
    }
    logger.error(`[newsletter] subscribe failed: ${err.message}`);
    res.status(500).json({ error: 'subscribe failed' });
  }
});

// Shared HTML page wrapper for the confirm flow's GET + POST renders.
// Single self-contained document — no template engine or external client code.
//
// Glass UI (owner rule 2026-07-17: the newsletter and every secondary
// customer page render in the glass language — see
// docs/design/DECISIONS.md). Tokens mirror GLASS_THEME in
// email-template.js: canonical navy #04395E ink, orb-scene background,
// frosted card, gold action bar; 16px prose, nothing under 14px.
function renderConfirmPage(heading, bodyHtml) {
  return `
      <!doctype html>
      <html lang="en">
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width,initial-scale=1">
        <meta name="robots" content="noindex">
        <title>${heading} — Waves Pest Control</title>
        <style>
          * { box-sizing: border-box; }
          body { font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', Inter, Arial, sans-serif; margin: 0; padding: clamp(40px, 8vw, 72px) 20px; color: #04395E; min-height: 100vh; background: #EDF4FA; }
          /* Fixed layer, so the background covers the whole page however long it is (iPhones ignore background-attachment: fixed). */
          body::before { content: ''; position: fixed; inset: 0; z-index: -1; background-image: radial-gradient(1200px 800px at -8% 12%,rgba(10,126,194,.22),transparent 60%),radial-gradient(1000px 700px at 108% 0%,rgba(56,170,225,.16),transparent 60%),radial-gradient(900px 700px at 96% 90%,rgba(6,90,140,.13),transparent 62%),radial-gradient(800px 600px at -6% 100%,rgba(240,165,0,.15),transparent 58%),linear-gradient(180deg,#EAF3FB 0%,#F6FAFE 48%,#EAF2F9 100%); }
          main { max-width: 520px; margin: 0 auto; overflow-wrap: anywhere; }
          h1 { font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Segoe UI', Inter, Arial, sans-serif; font-size: 32px; line-height: 1.15; font-weight: 700; letter-spacing: -0.02em; margin: 0 0 10px; color: #04395E; }
          p { line-height: 1.6; color: #2A3F5F; font-size:16px; }
          .box { background: #FFFFFF; background: rgba(255,255,255,0.55); backdrop-filter: blur(14px); -webkit-backdrop-filter: blur(14px); border: 1px solid #EFF6FC; border-radius:12px; padding: 26px; margin-top: 24px; box-shadow: 0 18px 60px rgba(4,57,94,0.12), inset 0 1px 0 rgba(255,255,255,0.6); }
          @media screen and (prefers-reduced-motion: no-preference) {
            .box { transform-origin: center top; animation: glass-card-turn-in 1000ms cubic-bezier(.16,1,.3,1); }
            @keyframes glass-card-turn-in {
              from { opacity: .55; transform: perspective(1200px) translateY(16px) rotateX(10deg) rotateY(-4deg) scale(.96); }
              to { opacity: 1; transform: none; }
            }
          }
          .email { font-family: inherit; color: #04395E; }
          a { color: #065A8C; }
          .btn { display:block; width:100%; min-height:48px; text-align:center; background:#F5B520; background-image:linear-gradient(135deg,#FFDE78 0%,#F4B014 100%); color:#04395E; border:1px solid #FFEEB4; border-radius:10px; padding:13px 24px; font-weight:700; letter-spacing:0; cursor:pointer; font-size:16px; font-family:inherit; text-decoration:none; }
          .btn:hover { filter: brightness(0.97); }
          :is(a, button, input, textarea):focus-visible { outline: 2px solid #04395E; outline-offset: 3px; }
          form { margin: 0; padding: 0; }
          .footer { max-width: 520px; margin: 32px auto 0; font-size: 14px; color: #4F5B70; text-align: center; }
          @supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
            .box { background: rgba(255,255,255,0.94); border-color: #7C8DA0; }
          }
          @media (prefers-reduced-transparency: reduce) {
            .box { background: rgba(255,255,255,0.94); border-color: #7C8DA0; backdrop-filter: none; -webkit-backdrop-filter: none; }
          }
          @media (forced-colors: active) {
            .box, .btn { background: Canvas; color: CanvasText; border: 1px solid CanvasText; backdrop-filter: none; -webkit-backdrop-filter: none; box-shadow: none; }
          }
          @media print {
            body { background: #FFFFFF; padding: 16px; }
            body::before { display: none; }
            .box { background: #FFFFFF; box-shadow: none; backdrop-filter: none; -webkit-backdrop-filter: none; border-color: #D7D2C4; break-inside: avoid; }
          }
        </style>
      </head>
      <body>
        <main>
          <h1>${heading}</h1>
          <div class="box">
            ${bodyHtml}
          </div>
        </main>
        <footer class="footer" role="contentinfo">${glassUniversalFooterHtml()}</footer>
        <script>
          (() => {
            const card = document.querySelector('.box');
            if (!card) return;
            const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
            const printing = window.matchMedia('print');
            let pointerHeld = false;
            const settle = () => {
              card.style.animation = 'none';
              card.style.animationPlayState = '';
            };
            card.addEventListener('animationend', (event) => {
              if (event.target === card && event.animationName === 'glass-card-turn-in') settle();
            });
            card.addEventListener('focusin', () => { if (!pointerHeld) settle(); });
            card.addEventListener('pointerdown', () => {
              pointerHeld = true;
              card.style.animationPlayState = 'paused';
            }, { capture: true, passive: true });
            const release = () => {
              if (!pointerHeld) return;
              setTimeout(() => { pointerHeld = false; settle(); }, 0);
            };
            window.addEventListener('pointerup', release, true);
            window.addEventListener('pointercancel', release, true);
            window.addEventListener('blur', release, true);
            window.addEventListener('beforeprint', settle);
            reduced.addEventListener('change', settle);
            printing.addEventListener('change', settle);
            if (reduced.matches || printing.matches) settle();
          })();
        </script>
      </body>
      </html>
    `;
}

// GET /api/public/newsletter/confirm/:token
// Read-only — renders a confirm-button form for pending rows; status-
// appropriate page for already-active / unsubscribed / unknown tokens.
//
// Why GET cannot mutate: corporate mail gateways (Defender, Mimecast,
// Proofpoint, Outlook safe-link rewriting, etc.) routinely pre-fetch
// every URL in incoming mail to scan for malicious content. A mutating
// GET would let those scanners confirm pending rows BEFORE the human
// recipient consents, defeating double-opt-in. The actual state flip
// lives in POST below; the form here is the deliberate user gesture
// that scanners typically don't simulate.
router.get('/confirm/:token', async (req, res) => {
  try {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.token);
    const result = isUuid ? await lookupByToken(req.params.token) : { subscriber: null, action: 'not_found' };

    const email = result.subscriber ? escapeHtml(result.subscriber.email) : '';
    const tokenSafe = escapeHtml(req.params.token);

    let heading; let bodyHtml;
    if (result.action === 'pending') {
      heading = 'One last click.';
      bodyHtml = `
          <p>Confirm the subscription${email ? ` for <span class="email">${email}</span>` : ''} to start receiving the Waves Newsletter.</p>
          <form method="POST" action="/api/public/newsletter/confirm/${tokenSafe}">
            <button type="submit" class="btn">Confirm subscription</button>
          </form>
          <p style="margin-bottom:0; font-size:14px; color:#4F5B70;">If you didn't sign up, just close this tab — nothing happens until you click the button.</p>
        `;
    } else if (result.action === 'already_active') {
      heading = "You're already in.";
      bodyHtml = `<p>This email${email ? ` (<span class="email">${email}</span>)` : ''} is already confirmed and on the list.</p>`;
    } else if (result.action === 'unsubscribed') {
      heading = "You're unsubscribed.";
      bodyHtml = `<p>This email is currently unsubscribed${email ? ` (<span class="email">${email}</span>)` : ''}. To start receiving the newsletter again, sign up at <a href="https://www.wavespestcontrol.com/newsletter/">/newsletter</a>.</p>`;
    } else {
      heading = 'Link expired or invalid.';
      bodyHtml = `<p>This confirmation link doesn't match a pending subscription. The link may have already been used or it may have expired.</p><p style="margin-bottom:0">Sign up again at <a href="https://www.wavespestcontrol.com/newsletter/">/newsletter</a>.</p>`;
    }

    return sendConfirmHtml(res, heading, bodyHtml, 200);
  } catch (err) {
    logger.error(`[newsletter] confirm GET failed: ${err.message}`);
    return sendConfirmHtml(res, 'Something went wrong.', '<p style="margin-bottom:0">Please try again in a few minutes or email <a href="mailto:contact@wavespestcontrol.com">contact@wavespestcontrol.com</a> if you meant to confirm a subscription.</p>', 500);
  }
});

// POST /api/public/newsletter/confirm/:token
// Performs the actual pending → active transition. Two response shapes
// based on Accept: HTML (form submission from the GET page) or JSON
// (any future fetch()-based client). The GET page above is the only
// in-tree caller; the JSON shape is left in place because the audit
// out-of-scope list mentions a future client-side flow.
router.post('/confirm/:token', async (req, res) => {
  try {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.token);
    const result = isUuid ? await confirmByToken(req.params.token) : { subscriber: null, action: 'not_found' };

    if (result.action === 'confirmed') {
      logger.info(`[newsletter] Confirmed subscriber id=${result.subscriber.id}`);
      await maybeEnrollConfirmedQuoteLead(result.subscriber);
    }

    // Detect a form submission via Content-Type — that's the
    // definitive signal we came from the GET-page <form>. Anything
    // else (fetch() default Accept of */*, curl, explicit JSON API
    // client) gets JSON. Looking at Accept alone misclassifies
    // Accept: */* as HTML.
    const isFormSubmission = req.is('application/x-www-form-urlencoded')
      || req.is('multipart/form-data');
    const wantsHtml = !!isFormSubmission;
    if (!wantsHtml) {
      return res.json({ success: true, action: result.action });
    }

    const email = result.subscriber ? escapeHtml(result.subscriber.email) : '';
    let heading; let bodyHtml;
    if (result.action === 'confirmed' || result.action === 'already_active') {
      heading = "You're in!";
      bodyHtml = `<p>We'll send the next issue${email ? ` to <span class="email">${email}</span>` : ''}.</p><p style="margin-bottom:0">Local SWFL events, seasonal pest tips, and lawn-care timing — straight from our trucks.</p>`;
    } else if (result.action === 'unsubscribed') {
      heading = "You're unsubscribed.";
      bodyHtml = `<p>This email is currently unsubscribed${email ? ` (<span class="email">${email}</span>)` : ''}. To start receiving the newsletter again, sign up at <a href="https://www.wavespestcontrol.com/newsletter/">/newsletter</a>.</p>`;
    } else {
      heading = 'Link expired or invalid.';
      bodyHtml = `<p>This confirmation link doesn't match a pending subscription. The link may have already been used or it may have expired.</p><p style="margin-bottom:0">Sign up again at <a href="https://www.wavespestcontrol.com/newsletter/">/newsletter</a>.</p>`;
    }

    return sendConfirmHtml(res, heading, bodyHtml, 200);
  } catch (err) {
    // A code, not the message: knex puts a failed query's bound values in its message, and this
    // path binds the confirmation token and the subscriber's address (AGENTS.md: no PII in logs).
    logger.error(`[newsletter] confirm POST failed: code=${err.code || err.name || 'unknown'}`);
    if (req.is('application/x-www-form-urlencoded') || req.is('multipart/form-data')) {
      return sendConfirmHtml(res, 'Something went wrong.', '<p style="margin-bottom:0">Please try again in a few minutes or email <a href="mailto:contact@wavespestcontrol.com">contact@wavespestcontrol.com</a> if you meant to confirm a subscription.</p>', 500);
    }
    res.status(500).json({ error: 'confirm failed' });
  }
});

// GET /api/public/newsletter/posts
// Recent sent campaigns for the unauthenticated /newsletter landing
// page and the Astro marketing site's newsletter section.
router.get('/posts', async (req, res) => {
  try {
    const limit = Math.min(20, Math.max(1, Number(req.query.limit) || 6));
    const posts = await getPublishedPosts({ limit });
    res.json({ posts });
  } catch (err) {
    logger.error(`[newsletter] public posts failed: ${err.message}`);
    res.json({ posts: [] });
  }
});

// GET /api/public/newsletter/rss — RSS 2.0 feed for the Astro site
// and any feed reader. Replaces the old Beehiiv RSS feed.
router.get('/rss', async (req, res) => {
  try {
    const posts = await getPublishedPosts({ limit: 20 });
    const { buildRssXml } = require('../services/newsletter-feed');
    const xml = buildRssXml(posts);
    res.type('application/rss+xml').send(xml);
  } catch (err) {
    logger.error(`[newsletter] RSS feed failed: ${err.message}`);
    res.status(500).type('text/plain').send('RSS feed temporarily unavailable');
  }
});

// GET /api/public/newsletter/posts/by-slug/:slug
// Slug-based lookup for the Astro /newsletter/archive/[slug] pages.
router.get('/posts/by-slug/:slug', async (req, res) => {
  try {
    const { getPostBySlug } = require('../services/newsletter-feed');
    const row = await getPostBySlug(req.params.slug);
    if (!row) return res.status(404).json({ error: 'not found' });

    res.json({
      id: row.id,
      slug: row.slug,
      subject: row.subject,
      newsletterType: row.newsletter_type || null,
      previewText: row.preview_text ? stripPersonalizationTokens(row.preview_text) : null,
      // Archive pages have no recipient identity — neutralize every merge tag
      // ({{greeting-name}}/{{city}}/{{grass-type}}) so readers never see a
      // literal token; city/grass fall back to their neutral defaults.
      // Event click tokens resolve to the DIRECT event URLs (untracked).
      htmlBody: stripPersonalizationTokens(resolveEvclickDirect(row.html_body || '', await eventUrlMapForSend(row))),
      textBody: row.text_body ? stripPersonalizationTokens(resolveEvclickDirect(row.text_body, await eventUrlMapForSend(row))) : null,
      sentAt: row.sent_at,
      indexability: row.indexability || 'index',
      seo: {
        title: row.subject,
        description: stripPersonalizationTokens(row.preview_text || ''),
        canonicalUrl: `https://www.wavespestcontrol.com/newsletter/archive/${row.slug}`,
        indexability: row.indexability || 'index',
      },
    });
  } catch (err) {
    logger.error(`[newsletter] slug lookup failed: ${err.message}`);
    res.status(500).json({ error: 'lookup failed' });
  }
});

// GET /api/public/newsletter/posts/:id
// UUID-based lookup (backward compat for existing archive links).
router.get('/posts/:id', async (req, res) => {
  try {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id);
    if (!isUuid) return res.status(404).json({ error: 'not found' });
    const row = await db('newsletter_sends')
      .where({ id: req.params.id, status: 'sent' })
      // Win-backs are list hygiene, never public content (mirrors the
      // getPublishedPosts exclusion); IS DISTINCT FROM keeps legacy NULL types.
      .whereRaw("newsletter_type IS DISTINCT FROM 'reengagement'")
      .first();
    if (!row) return res.status(404).json({ error: 'not found' });
    res.json({
      id: row.id,
      slug: row.slug || null,
      subject: row.subject,
      newsletterType: row.newsletter_type || null,
      previewText: row.preview_text ? stripPersonalizationTokens(row.preview_text) : null,
      htmlBody: stripPersonalizationTokens(resolveEvclickDirect(row.html_body || '', await eventUrlMapForSend(row))),
      textBody: row.text_body ? stripPersonalizationTokens(resolveEvclickDirect(row.text_body, await eventUrlMapForSend(row))) : null,
      sentAt: row.sent_at,
      indexability: row.indexability || 'index',
    });
  } catch (err) {
    logger.error(`[newsletter] public post lookup failed: ${err.message}`);
    res.status(500).json({ error: 'lookup failed' });
  }
});

// Default export is the router (used by index.js mount). Helpers are
// exposed as named properties so the test suite can exercise them
// without spinning up Express.
module.exports = router;
module.exports.EMAIL_RE = EMAIL_RE;
module.exports.escapeHtml = escapeHtml;
// Shared with public-email-resubscribe.js so both confirm pages render in one shell.
module.exports.renderConfirmPage = renderConfirmPage;
module.exports._test = { maybeEnrollConfirmedQuoteLead };
