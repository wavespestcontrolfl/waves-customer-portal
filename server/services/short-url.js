/**
 * Self-hosted URL shortener. Issues branded `portal.wavespestcontrol.com/l/k3j9`
 * or readable invoice codes like `portal.wavespestcontrol.com/l/wpc-2026-0042-0507-k3j9`
 * links that customers see in SMS / email / PDF surfaces and that redirect to
 * the real long URL via GET /l/:code in routes/public-shortlinks.js.
 *
 * Why not Twilio Link Shortening? It's SMS-only (leaves email/PDF uncovered),
 * uses `twil.io` by default which looks like phishing coming from a pest co,
 * and sends click data into a 3rd-party webhook instead of our own DB.
 *
 * Why not Bitly/Rebrandly? Monthly cost + external dep for something that's
 * one table + one redirect route.
 */

const db = require('../models/db');
const crypto = require('crypto');
const logger = require('./logger');
const { etParts } = require('../utils/datetime-et');
const { isBotUserAgent } = require('../utils/bot-ua');
const { shortlinkLegacyExpireLive } = require('../config/feature-gates');

// Lowercase alphanum, no ambiguous chars (0/o/1/l/i) — the code shows up in
// SMS and occasionally gets read over the phone to support.
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

// 10 chars over the 31-char alphabet ≈ 49.5 bits — unguessable at any
// polite request rate (5 chars was ~24.8 bits ≈ 28.6M, enumerable; security
// review 2026-08-07). Old 5-char codes still resolve unless
// GATE_SHORTLINK_LEGACY_EXPIRE is on — lookups are by DB value, never by shape.
function generateCode(length = 10) {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}

// Codes of 1-7 chars predate the 10-char mint (the 5-char space ran
// 2026-04-19..2026-08-07). Prefixed readable codes (invoice) are always longer.
const LEGACY_CODE_MAX_LENGTH = 7;
const SHORT_CODE_RE = /^[a-z0-9-]{3,80}$/;

function normalizeShortCode(raw) {
  const code = String(raw || '').toLowerCase();
  return SHORT_CODE_RE.test(code) ? code : null;
}

function isLegacyShortCode(code) {
  return typeof code === 'string' && code.length >= 1 && code.length <= LEGACY_CODE_MAX_LENGTH;
}

function sanitizeCodePart(value, maxLength = 48) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
}

function codeDate(value, { dateOnly = false } = {}) {
  if (!value) return '';
  const ymd = typeof value === 'string' && /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (ymd) return `${ymd[2]}${ymd[3]}`;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  if (dateOnly) {
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(d.getUTCDate()).padStart(2, '0');
    return `${mm}${dd}`;
  }
  const { month, day } = etParts(d);
  return `${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}`;
}

function invoiceShortCodePrefix(invoice = {}) {
  const invoiceNumber = sanitizeCodePart(invoice.invoice_number || invoice.invoiceNumber || 'invoice', 32);
  const serviceDate = invoice.service_date || invoice.serviceDate;
  const dueDate = invoice.due_date || invoice.dueDate;
  const date = serviceDate
    ? codeDate(serviceDate, { dateOnly: true })
    : dueDate
      ? codeDate(dueDate, { dateOnly: true })
      : codeDate(invoice.created_at || invoice.createdAt);
  return [invoiceNumber, date].filter(Boolean).join('-');
}

function baseUrl() {
  // Keep on-brand. If we later register a genuinely short domain (wvs.co etc),
  // swap one env var + DNS and every historical code keeps working.
  return process.env.SHORTLINK_BASE_URL
    || process.env.PUBLIC_PORTAL_URL
    || 'https://portal.wavespestcontrol.com';
}

/**
 * Create a short code for targetUrl. Returns { code, shortUrl }.
 *
 * opts: { kind, entityType, entityId, customerId, createdBy, expiresAt,
 *         leadId, channel, purpose, messageRef } — all optional except
 * targetUrl. leadId/channel/purpose/messageRef are the click-tracking
 * linkage columns (migration 20260705000110); they're only added to the
 * insert when provided so call sites that don't pass them stay byte-for-byte
 * unchanged.
 *
 * On insert collision (race on same code), retry up to 5× at length 5, then
 * bump to length 6. Unique index is the source of truth — generateCode alone
 * is not enough.
 */
// Column lengths from short_codes schema (migrations 20260705000110 & base).
const SHORT_CODE_COL_LIMITS = Object.freeze({
  kind: 32,
  entity_type: 64,
  channel: 20,
  purpose: 40,
  message_ref: 60,
});

function fitVarchar(value, maxLen) {
  const s = String(value);
  return s.length <= maxLen ? s : s.slice(0, maxLen);
}

// Keep short_codes.purpose <= varchar(40) while preserving distinct trailing
// action suffixes (_not_ready vs _accept) so long engagement rule keys never
// throw Postgres 22001 or collide with sibling links.
function fitShortCodePurpose(value, maxLen = SHORT_CODE_COL_LIMITS.purpose) {
  const raw = String(value);
  if (raw.length <= maxLen) return raw;
  const compacted = raw.startsWith('estimate_engage_')
    ? `est_eng_${raw.slice('estimate_engage_'.length)}`
    : raw;
  if (compacted.length <= maxLen) return compacted;
  const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 6);
  const suffixMatch = compacted.match(/(_not_ready|_accept|_[a-z0-9]+)$/i);
  const suffix = suffixMatch && suffixMatch[1].length <= 12 ? suffixMatch[1] : '';
  const tail = `_${hash}${suffix}`;
  const headLen = Math.max(1, maxLen - tail.length);
  return `${compacted.slice(0, headLen)}${tail}`.slice(0, maxLen);
}

async function createShortCode(targetUrl, opts = {}) {
  if (!targetUrl || typeof targetUrl !== 'string') {
    throw new Error('createShortCode: targetUrl required');
  }

  const row = {
    target_url: targetUrl,
    kind: fitVarchar(opts.kind || 'other', SHORT_CODE_COL_LIMITS.kind),
    entity_type: opts.entityType ? fitVarchar(opts.entityType, SHORT_CODE_COL_LIMITS.entity_type) : null,
    entity_id: opts.entityId || null,
    customer_id: opts.customerId || null,
    created_by: opts.createdBy || null,
    expires_at: opts.expiresAt || null,
  };
  if (opts.leadId) row.lead_id = opts.leadId;
  if (opts.channel) row.channel = fitVarchar(opts.channel, SHORT_CODE_COL_LIMITS.channel);
  if (opts.purpose) row.purpose = fitShortCodePurpose(opts.purpose);
  if (opts.messageRef) row.message_ref = fitVarchar(opts.messageRef, SHORT_CODE_COL_LIMITS.message_ref);

  let lastErr;
  const prefix = sanitizeCodePart(opts.codePrefix || '', 58);

  for (let attempt = 0; attempt < 8; attempt++) {
    const length = attempt < 5 ? 10 : 11;
    const randomPart = generateCode(length);
    const code = prefix ? `${prefix}-${randomPart}` : randomPart;
    try {
      const [inserted] = await db('short_codes')
        .insert({ ...row, code })
        .returning(['code']);
      return { code: inserted.code, shortUrl: `${baseUrl()}/l/${inserted.code}` };
    } catch (err) {
      // Postgres unique_violation on the unique index → retry with a new code.
      // Any other error bubbles up immediately.
      if (err && err.code === '23505' && /short_codes_code/.test(err.detail || err.message || '')) {
        lastErr = err;
        continue;
      }
      throw err;
    }
  }
  // Code only: a knex error message carries the bound values, and target_url can hold a bearer token.
  logger.error(`[short-url] Exhausted retries on code collision (code=${(lastErr && lastErr.code) || 'none'})`);
  throw new Error('short-url: code-generation retries exhausted');
}

/**
 * Look up target_url for a code. Returns null if unknown or expired.
 * Increments click_count + updates last_click_* on hit. Safe to call per-request.
 */
async function resolveShortCode(code, { ip, userAgent, recordClick = true } = {}) {
  if (!code || typeof code !== 'string') return null;
  const row = await db('short_codes').where({ code }).first();
  if (!row) return null;
  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) return null;
  if (shortlinkLegacyExpireLive() && isLegacyShortCode(code)) return null;

  // Fire-and-forget — redirect latency matters more than telemetry durability.
  db('short_codes').where({ id: row.id }).update({
    click_count: db.raw('click_count + 1'),
    last_clicked_at: new Date(),
    last_click_ip: ip ? ip.toString().slice(0, 64) : null,
    last_click_ua: userAgent ? userAgent.toString().slice(0, 500) : null,
    updated_at: new Date(),
  }).catch((err) => logger.error(`[short-url] click-log update failed: ${err.message}`));

  // Per-click row alongside the cached counter — click_count stays the cheap
  // aggregate; short_code_clicks is what the click-followup queue reads. Same
  // fire-and-forget contract as the counter bump. Human clicks only: the
  // /l/:code route already skips telemetry for bot/preview/scanner UAs, and
  // this guard keeps any future caller from logging unfurler hits as
  // engagement (bot hits get no row at all — simpler than is_bot flagging).
  // recordClick=false is the route's staff-preview signal (admin marker cookie
  // / WAVES_ADMIN_IPS): a staff member opening a customer's link is not the
  // customer engaging, so no click row (click_count above still counts it).
  if (recordClick !== false && !isBotUserAgent(userAgent)) {
    db('short_code_clicks').insert({
      short_code_id: row.id,
      clicked_at: new Date(),
      // sha256 of the client IP — distinct-clicker signal without storing PII.
      ip_hash: ip ? crypto.createHash('sha256').update(ip.toString()).digest('hex') : null,
      user_agent: userAgent ? userAgent.toString().slice(0, 500) : null,
      is_bot: false,
    }).catch((err) => logger.error(`[short-url] click-row insert failed: ${err.message}`));
  }

  return row.target_url;
}

/**
 * Best-effort: given an already-computed long URL + an estimate context, hand
 * back a short URL. Falls back to the original URL on any error — we never
 * block a send on shortener failure.
 */
async function shortenOrPassthrough(longUrl, opts = {}) {
  try {
    const { shortUrl } = await createShortCode(longUrl, opts);
    return shortUrl;
  } catch (err) {
    // Code only: a knex message carries the bound target URL, which can hold a bearer token.
    logger.error(`[short-url] shorten failed, using long URL (code=${(err && err.code) || 'none'})`);
    return longUrl;
  }
}

/**
 * Tracked variant of shortenOrPassthrough for callers that need the minted
 * code back (e.g. to stamp message_ref once the carrying message row exists)
 * WITHOUT giving up the never-block-a-send fallback. Returns
 * { code, shortUrl }; on any shortener failure, { code: null, shortUrl:
 * longUrl } — same graceful degradation as shortenOrPassthrough, which keeps
 * its bare-string contract untouched for the existing call sites.
 *
 * NOT for bearer-token URLs — those must use createShortCode directly and
 * fail closed (see voicemail-lead-sms.js).
 */
async function createTrackedShortLink(longUrl, opts = {}) {
  try {
    const { code, shortUrl } = await createShortCode(longUrl, opts);
    return { code, shortUrl };
  } catch (err) {
    logger.error(`[short-url] tracked shorten failed, using long URL (code=${(err && err.code) || 'none'})`);
    return { code: null, shortUrl: longUrl };
  }
}

/**
 * The earliest existing code for an entity, as a ready short URL — or null.
 * For deterministic destinations (the appointment page is one URL per
 * visit token), reusing the first minted code makes minting idempotent per
 * entity: an eagerly rendered body whose send leg never runs costs at most
 * ONE row that every later message about the entity reuses, instead of a
 * new orphan per render.
 */
// Optional `purpose` scopes the reuse to codes THIS workflow minted — a
// retrying sender must never adopt another campaign's code and inherit its
// click attribution (pre-push codex P1 on #3814).
// `rethrow: true` is for callers that must tell "no short code" from "could
// not read the short codes" — the stranded-send reconciliation searches the
// provider for this link, so an unreadable code has to read as unknown
// rather than as an absent one (local audit).
// Legacy 1-7 char codes are never reused for a NEW send (always, ungated): a
// re-send for an entity whose only code is legacy mints a fresh 10-char one
// instead. Readers of HISTORY (send reconciliation) use allShortUrlsFor below.
async function existingShortUrlFor({ kind, entityType, entityId, purpose = null, rethrow = false }) {
  if (!kind || !entityType || !entityId) return null;
  try {
    const lookup = db('short_codes')
      .where({ kind, entity_type: entityType, entity_id: String(entityId) });
    if (purpose) lookup.where({ purpose });
    lookup.whereRaw('char_length(code) > ?', [LEGACY_CODE_MAX_LENGTH]);
    const row = await lookup
      .orderBy('created_at', 'asc')
      .first('code');
    return row?.code ? `${baseUrl()}/l/${row.code}` : null;
  } catch (err) {
    logger.warn(`[short-url] existing-code lookup failed for ${kind}/${entityId}: ${err.message}`);
    if (rethrow) throw err;
    return null;
  }
}

/**
 * EVERY short URL ever minted for an entity, oldest first, legacy codes
 * included — for readers of history, never for reuse. Send reconciliation
 * searches past SMS bodies and the provider for the link that actually went
 * out: that may be a legacy code (pre-2026-08-07 text) or the 10-char
 * replacement a later re-send minted, and searching only one of them would
 * read a delivered ask as unsent (pre-push codex P1s on the legacy-expire PR).
 * `rethrow` has the same meaning as in existingShortUrlFor.
 */
async function allShortUrlsFor({ kind, entityType, entityId, purpose = null, rethrow = false }) {
  if (!kind || !entityType || !entityId) return [];
  try {
    const lookup = db('short_codes')
      .where({ kind, entity_type: entityType, entity_id: String(entityId) });
    if (purpose) lookup.where({ purpose });
    const rows = await lookup.orderBy('created_at', 'asc').select('code');
    return (rows || []).filter((r) => r?.code).map((r) => `${baseUrl()}/l/${r.code}`);
  } catch (err) {
    logger.warn(`[short-url] all-codes lookup failed for ${kind}/${entityId}: ${err.message}`);
    if (rethrow) throw err;
    return [];
  }
}

module.exports = {
  baseUrl,
  createShortCode,
  createTrackedShortLink,
  existingShortUrlFor,
  allShortUrlsFor,
  // The origin every minted short URL uses — exported so previews that
  // estimate a not-yet-minted link (rain-out custom compose) build their
  // placeholder from the SAME env chain as the eventual mint.
  shortLinkBaseUrl: baseUrl,
  resolveShortCode,
  shortenOrPassthrough,
  invoiceShortCodePrefix,
  LEGACY_CODE_MAX_LENGTH,
  SHORT_CODE_RE,
  isLegacyShortCode,
  normalizeShortCode,
};
