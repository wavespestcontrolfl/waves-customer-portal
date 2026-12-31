/**
 * Newsletter merge tags and text helpers, shared by the sender, the proof
 * email, the public archive and the feed. The AI writer that filled this file
 * was retired with the weekly autopilot (2026-12-15) and removed 2026-12-31.
 */

// HTML-escape a string before it is interpolated into the email body.
// Critical defense: event titles/descriptions come from ingested external
// feeds and the rest is free-form model output, so any raw <a>/<img>/<script>
// must be neutralized or it renders live in subscribers' inboxes.
function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ── Greeting personalization ─────────────────────────────────────────
// A greeting carries this token ("Hey there{{greeting-name}}!"); sendBatch substitutes it per recipient with
// ", FirstName" (or "" when the subscriber has no first name, so the
// greeting reads naturally either way). Hyphenated on purpose: an
// underscore token could pair with a markdown _italic_ marker and split.
const GREETING_NAME_TOKEN = '{{greeting-name}}';

// Substitution value for one subscriber. SendGrid substitutions are raw
// string replacement into BOTH the HTML and plain-text parts, so instead
// of HTML-escaping (which would render "&#39;" in the text part for
// names like D'Angelo) we whitelist name characters — letters, marks,
// apostrophes, spaces, periods, hyphens. No HTML metacharacter survives.
function greetingNameValueFor(firstName) {
  const cleaned = String(firstName || '')
    .replace(/[^\p{L}\p{M}'’ .-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40)
    .trim();
  return cleaned ? `, ${cleaned}` : '';
}

// For surfaces with no per-recipient identity (public archive pages,
// any path that skips substitution): drop the token so readers never
// see a literal "{{greeting-name}}".
function stripGreetingNameToken(content) {
  return String(content || '').split(GREETING_NAME_TOKEN).join('');
}

// Per-recipient merge tags resolved only inside the SendGrid payload at send
// time. Hyphenated to avoid markdown _italic_ collisions (see GREETING token).
const CITY_TOKEN = '{{city}}';
const GRASS_TYPE_TOKEN = '{{grass-type}}';
// Neutral fallbacks for BOTH the live-send default (no lawn/city on file) and
// every no-recipient surface. 'St. Augustine' is the owner-directed default
// grass; 'your area' reads naturally in a city slot.
const DEFAULT_CITY_LABEL = 'your area';
const DEFAULT_GRASS_LABEL = 'St. Augustine';

// Neutralize EVERY per-recipient merge tag for surfaces that render the
// persisted body without substitution (public archive, RSS feed, preview/test
// send, touchpoint log). Greeting → '' (it carries its own leading ", "); city
// and grass → their neutral defaults — so a campaign using these tokens never
// shows a literal "{{city}}" / "{{grass-type}}" in public.
function stripPersonalizationTokens(content) {
  // require here (not at top) so newsletter-quiz — which requires db — stays a
  // leaf of newsletter-draft's dependency graph regardless of load order.
  const { neutralizeQuizTokens } = require('./newsletter-quiz');
  const { neutralizeFeedbackTokens } = require('./newsletter-feedback');
  // Leftover evclick tokens (render paths that couldn't resolve the DB
  // url map) fall back to the homepage — defense-in-depth; the archive
  // and proof paths resolve them to the real event URLs first.
  const { resolveEvclickDirect } = require('./newsletter-event-clicks');
  // A Waves Pest Insider issue's tokens (pest-insider/referral-line.js, a leaf
  // module): the "Your home" tokens go, since that block is per reader and
  // never shows here, and the referral line stands in its form with no amount.
  const { neutralizeIssueTokens } = require('./pest-insider/referral-line');
  return resolveEvclickDirect(neutralizeFeedbackTokens(neutralizeQuizTokens(
    neutralizeIssueTokens(stripGreetingNameToken(content))
      .split(CITY_TOKEN).join(DEFAULT_CITY_LABEL)
      .split(GRASS_TYPE_TOKEN).join(DEFAULT_GRASS_LABEL),
  )));
}

// Exact inverse of escapeHtml, for deriving the plain-text part from the
// assembled HTML. Text content in the body only ever passes through
// escapeHtml, so after tags are stripped these five
// entities are the only ones a clean render contains — left undecoded,
// the text part ships a literal "&#39;" wherever an apostrophe appears.
// No generic entity table on purpose: a model-written literal entity
// ("&hellip;") was double-escaped to "&amp;hellip;" and must round-trip
// back to its literal text form — which is also why &amp; decodes last.
function decodeEscapedEntities(text) {
  return String(text ?? '')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

module.exports = {
  escapeHtml,
  GREETING_NAME_TOKEN,
  greetingNameValueFor,
  CITY_TOKEN,
  GRASS_TYPE_TOKEN,
  DEFAULT_CITY_LABEL,
  DEFAULT_GRASS_LABEL,
  stripPersonalizationTokens,
  decodeEscapedEntities,
};
