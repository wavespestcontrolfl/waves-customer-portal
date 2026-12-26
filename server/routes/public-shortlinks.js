/**
 * Short-link redirect endpoint. Mounted at /l — every customer-facing short
 * URL we issue resolves through this.
 *
 * Response contract:
 *   - 302 → target_url on hit (fastest for mail/SMS clients)
 *   - 410 Gone on expired (and, under GATE_SHORTLINK_LEGACY_EXPIRE, on a legacy 1-7 char code)
 *   - 404 on unknown code (generic not-found HTML, don't leak enumeration)
 *
 * Click-count + last-click telemetry is updated fire-and-forget inside
 * resolveShortCode — redirect latency matters more than telemetry durability.
 */

const express = require('express');
const router = express.Router();
const db = require('../models/db');
const logger = require('../services/logger');
const { resolveShortCode, isLegacyShortCode, normalizeShortCode } = require('../services/short-url');
const { shortlinkLegacyExpireLive } = require('../config/feature-gates');
const { isBotUserAgent } = require('../utils/bot-ua');
const { shouldRecord } = require('../services/customer-page-views');
const { messagePage } = require('../utils/message-page');
const {
  WAVES_SUPPORT_PHONE_TEL,
  WAVES_SUPPORT_SMS_TEL,
} = require('../constants/business');

// /l mounts OUTSIDE the global /api/ limiter — until now the code space was
// probeable at line speed (security review 2026-08-07). 120/min per key is
// far above any human click rate while making enumeration of even the
// legacy 5-char space impractical; the key collapses IPv6 /64s so subnet
// rotation doesn't reset the budget. Kept deliberately high because
// carrier-NAT IPs aggregate many customers. The limiter alone does not retire
// the legacy space (~2k live 5-char codes fronting bearer-token URLs, audit
// 2026-10-02): GATE_SHORTLINK_LEGACY_EXPIRE=true answers those with 410 below.
const shortlinkLimiter = require('express-rate-limit')({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: require('../middleware/rate-limit-key').unauthenticatedAuthLimitKey,
  handler: (req, res) => res.status(429).type('html').send(notFoundPage()),
});
router.use(shortlinkLimiter);

router.get('/:code', async (req, res) => {
  const code = normalizeShortCode(req.params.code);
  if (!code) return res.status(404).type('html').send(notFoundPage());

  try {
    // We need to distinguish "unknown" from "expired" for the response code,
    // so fetch the row once here rather than just calling resolveShortCode.
    const row = await db('short_codes').where({ code }).first();
    if (!row) return res.status(404).type('html').send(notFoundPage());
    if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) {
      return res.status(410).type('html').send(expiredPage());
    }
    if (shortlinkLegacyExpireLive() && isLegacyShortCode(code)) {
      return res.status(410).type('html').send(expiredPage());
    }

    // Fire telemetry through the shared helper. It no-ops on row miss, which
    // can't happen here but matches the contract. Skip the click-count
    // bump for known bot/preview/scanner UAs so iMessage/Slack/WhatsApp
    // unfurlers don't inflate the dashboard click counts — but still issue
    // the 302 so the link itself works for everyone.
    const ua = req.headers['user-agent'];
    if (!isBotUserAgent(ua)) {
      resolveShortCode(code, {
        ip: req.headers['x-forwarded-for']?.toString().split(',')[0].trim() || req.ip,
        userAgent: ua,
        // Staff previews (admin marker cookie / WAVES_ADMIN_IPS) still redirect
        // and bump the aggregate, but write no per-click engagement row.
        recordClick: shouldRecord(req),
      }).catch(() => { /* already logged inside */ });
    }

    return res.redirect(302, row.target_url);
  } catch (err) {
    // Code only: the short code fronts a bearer-token URL, and a knex message carries its bound values.
    logger.error(`[shortlink] resolve failed (code=${(err && err.code) || 'none'})`);
    return res.status(500).type('html').send(genericErrorPage());
  }
});

function notFoundPage() {
  return messagePage({
    title: 'Link not found',
    heading: 'Link not found',
    body: "This short link doesn't match anything in our system. If you got it from a Waves text or email, reach out and we'll resend it.",
    ctas: SUPPORT_CTAS,
  });
}

function expiredPage() {
  return messagePage({
    title: 'Link expired',
    heading: 'This link has expired',
    body: "Contact us and we'll send a fresh one.",
    ctas: SUPPORT_CTAS,
  });
}

function genericErrorPage() {
  return messagePage({
    title: 'Something went wrong',
    heading: 'Something went wrong',
    body: 'Try again in a minute, or text us.',
    ctas: [SUPPORT_CTAS[1]],
  });
}

const SUPPORT_CTAS = [
  { href: WAVES_SUPPORT_PHONE_TEL, label: 'Call Waves' },
  { href: WAVES_SUPPORT_SMS_TEL, label: 'Text Waves' },
];

module.exports = router;
