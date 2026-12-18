/**
 * First-party paid Google Ads click logger — POST /api/public/visit-check.
 *
 * Owner-approved 2026-12-17 ("build both, use fable and astra as advisors").
 * Neutral path avoids ad-blocker filters on "ad-clicks". Receives a no-cors
 * `text/plain` beacon from wavespestcontrol.com when a visitor lands with a
 * Google `gclid` and ad tags are allowed (src/lib/consent.ts).
 *
 * Gate: GATE_AD_PAID_CLICKS (adPaidClicksLive()). Ships DARK — while off,
 * every request gets the generic unknown-route 404 before the limiter and
 * body parser (house rule for dark public routes).
 *
 * Mount position (server/index.js): mounted ABOVE global cors(), global /api/
 * limiter, and global body parsers, ending in a terminal generic 404.
 *
 * Abuse bounds:
 *  - Per-IP rate limiter (30/min via unauthenticatedAuthLimitKey)
 *  - Bounded text parser (1kb, inflate: false)
 *  - Strict serialized https hub Origin check (wavespestcontrol.com only)
 *  - Bounded in-flight DB write counter (drops silently under load)
 *  - Transaction-scoped pg_try_advisory_xact_lock enforcing ET-day global
 *    cap (2,000/day) and per-IP-bucket cap (25/day) with zero race overshoot
 *  - UNIQUE (gclid, ip) + ON CONFLICT DO NOTHING deduping reloads
 *  - Never drives automatic admin alerts (dashboard evidence only)
 */
const { isIP } = require('node:net');
const express = require('express');
const rateLimit = require('express-rate-limit');
const db = require('../models/db');
const logger = require('../services/logger');
const { adPaidClicksLive } = require('../config/feature-gates');
const { notFoundBody } = require('../middleware/errors');
const { noStore } = require('../middleware/no-store');
const { unauthenticatedAuthLimitKey } = require('../middleware/rate-limit-key');

const BODY_LIMIT = '1kb';
const RATE_MAX_PER_MIN = Math.max(1, parseInt(process.env.AD_PAID_CLICKS_RATE_MAX, 10) || 30);
const DAILY_GLOBAL_CAP = 2000;
const DAILY_PER_IP_CAP = 25;
const MAX_INFLIGHT = 8;
const MAX_UA_CHARS = 160;
const GCLID_RE = /^[A-Za-z0-9_-]{10,200}$/;
const HUB_ORIGINS = new Set(['https://wavespestcontrol.com', 'https://www.wavespestcontrol.com']);
const INSERT_LOCK_KEY = 'ad_paid_clicks:insert';

let inflightWrites = 0;

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function validateBody(raw) {
  let payload;
  try {
    payload = JSON.parse(typeof raw === 'string' ? raw : '');
  } catch {
    return { error: 'invalid_json' };
  }
  if (!isPlainObject(payload)) return { error: 'invalid_json' };
  const c = typeof payload.c === 'string' ? payload.c : '';
  if (!GCLID_RE.test(c)) return { error: 'invalid_gclid' };
  const w = payload.w === true;
  return { value: { gclid: c, isWebdriver: w } };
}

function isHubOrigin(req) {
  const origin = req.headers && req.headers.origin;
  if (typeof origin !== 'string') return false;
  return HUB_ORIGINS.has(origin);
}

function extractClientIp(req) {
  const raw = typeof req?.ip === 'string' ? req.ip.trim() : '';
  if (!raw) return null;
  const normalized = raw.startsWith('::ffff:') && isIP(raw.slice(7)) === 4 ? raw.slice(7) : raw;
  return isIP(normalized) !== 0 ? normalized : null;
}

function sanitizeUserAgent(req) {
  const raw = req?.headers && typeof req.headers['user-agent'] === 'string'
    ? req.headers['user-agent']
    : '';
  const cleaned = raw.replace(/[\r\n\t]+/g, ' ').trim().slice(0, MAX_UA_CHARS);
  return cleaned || null;
}

function errorKind(err) {
  const code = err && err.code;
  if (typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code)) return code;
  const name = err && err.name;
  if (typeof name === 'string' && /^[A-Za-z]{0,60}Error$/.test(name)) return name;
  return 'error';
}

// Acquire non-blocking transaction lock, check ET-day global and per-IP-bucket
// caps atomically, then insert with ON CONFLICT (gclid, ip) DO NOTHING.
async function recordPaidClick({ gclid, ip, userAgent, isWebdriver }) {
  return db.transaction(async (trx) => {
    const lockRes = await trx.raw('SELECT pg_try_advisory_xact_lock(hashtext(?)) AS locked', [INSERT_LOCK_KEY]);
    if (!lockRes?.rows?.[0]?.locked) return { status: 'contended' };

    const capRes = await trx.raw(
      `WITH bounds AS (
         SELECT (date_trunc('day', now() AT TIME ZONE 'America/New_York') AT TIME ZONE 'America/New_York') AS day_start,
                CASE WHEN family(?::inet) = 6 THEN network(set_masklen(?::inet, 64))::inet ELSE set_masklen(?::inet, 32) END AS target_bucket
       )
       SELECT
         COUNT(*)::int AS global_today,
         COUNT(*) FILTER (
           WHERE (CASE WHEN family(ip) = 6 THEN network(set_masklen(ip, 64))::inet ELSE set_masklen(ip, 32) END) = bounds.target_bucket
         )::int AS ip_today
       FROM ad_paid_clicks, bounds
       WHERE clicked_at >= bounds.day_start`,
      [ip, ip, ip],
    );
    const counts = capRes?.rows?.[0] || { global_today: 0, ip_today: 0 };
    if (counts.global_today >= DAILY_GLOBAL_CAP) return { status: 'global_cap' };
    if (counts.ip_today >= DAILY_PER_IP_CAP) return { status: 'ip_cap' };

    const ins = await trx.raw(
      `INSERT INTO ad_paid_clicks (gclid, ip, user_agent, is_webdriver)
       VALUES (?, ?::inet, ?, ?)
       ON CONFLICT (gclid, ip) DO NOTHING
       RETURNING id`,
      [gclid, ip, userAgent, Boolean(isWebdriver)],
    );
    return { status: ins?.rows?.length ? 'inserted' : 'duplicate' };
  });
}

const router = express.Router();

// 1. Privacy headers + cross-origin CORP so helmet's same-origin header never
// breaks no-cors beacons from wavespestcontrol.com.
router.use(noStore);
router.use((req, res, next) => {
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  next();
});

// 2. Dark gate ahead of limiter and body parser (generic 404 while off).
router.use((req, res, next) => {
  if (!adPaidClicksLive()) return res.status(404).json(notFoundBody(req));
  return next();
});

// 3. Dedicated per-IP limiter ahead of body parser.
router.use(rateLimit({
  windowMs: 60 * 1000,
  max: RATE_MAX_PER_MIN,
  keyGenerator: unauthenticatedAuthLimitKey,
  standardHeaders: false,
  legacyHeaders: false,
  handler: (req, res) => res.status(429).end(),
}));

// 4. Bounded text parser with decompression disabled (POST / only).
const readBody = express.text({ type: () => true, limit: BODY_LIMIT, inflate: false });
function parseBeaconBody(req, res, next) {
  readBody(req, res, (err) => {
    if (err) {
      res.status(204).end();
      return;
    }
    next();
  });
}

// 5. Beacon endpoint: uniform 204 before bounded async write.
router.post('/', parseBeaconBody, (req, res) => {
  const { error, value } = validateBody(req.body);
  res.status(204).end();
  if (error || !isHubOrigin(req)) return undefined;
  const ip = extractClientIp(req);
  if (!ip || inflightWrites >= MAX_INFLIGHT) return undefined;

  const userAgent = sanitizeUserAgent(req);
  inflightWrites += 1;
  void recordPaidClick({
    gclid: value.gclid,
    ip,
    userAgent,
    isWebdriver: value.isWebdriver,
  }).catch((err) => {
    logger.warn(`[visit-check] write failed: ${errorKind(err)}`);
  }).finally(() => {
    inflightWrites = Math.max(0, inflightWrites - 1);
  });
  return undefined;
});

// 6. Terminal generic 404 for every other method or subpath.
router.use((req, res) => res.status(404).json(notFoundBody(req)));

module.exports = router;
module.exports._private = {
  validateBody,
  isHubOrigin,
  extractClientIp,
  sanitizeUserAgent,
  errorKind,
  recordPaidClick,
  DAILY_GLOBAL_CAP,
  DAILY_PER_IP_CAP,
  MAX_INFLIGHT,
  GCLID_RE,
  resetInflight: () => { inflightWrites = 0; },
};
