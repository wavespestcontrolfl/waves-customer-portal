'use strict';

/**
 * Shared HTTP and HTML primitives for Accela Citizen Access (ACA) lookups.
 * Zero DB imports or load-time side effects so live lookups stay decoupled from sync crons.
 */
const DEFAULT_USER_AGENT = 'Mozilla/5.0 (WavesPortal permit-lookup)';
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const BLOCKED_STATUSES = new Set([403, 429, 503]);
const CHALLENGE_RE = /challenges\.cloudflare\.com|<title>\s*Just a moment|cf-browser-verification/i;
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

const resolveUserAgent = () => process.env.COUNTY_LOOKUP_UA || DEFAULT_USER_AGENT;

function decodeEntities(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    const v = ENTITIES[e.toLowerCase()];
    return v === undefined ? m : v;
  });
}

function stripTagsText(html) {
  return decodeEntities(
    String(html || '').replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]*>/g, ' '),
  ).replace(/\s+/g, ' ').trim();
}

function hiddenInputs(html) {
  const out = {};
  for (const m of String(html || '').matchAll(/<input\b[^>]*>/gi)) {
    const tag = m[0];
    if (!/\btype\s*=\s*["']?hidden["']?/i.test(tag)) continue;
    const name = tag.match(/\bname\s*=\s*"([^"]*)"/i) || tag.match(/\bname\s*=\s*'([^']*)'/i);
    if (!name) continue;
    const value = tag.match(/\bvalue\s*=\s*"([^"]*)"/i) || tag.match(/\bvalue\s*=\s*'([^']*)'/i);
    out[decodeEntities(name[1])] = value ? decodeEntities(value[1]) : '';
  }
  return out;
}

function labelValuePairs(html) {
  const pairs = [];
  let pending = null;
  for (const m of String(html || '').matchAll(/<span\b[^>]*?\bclass\s*=\s*(["'])([^"']*)\1[^>]*>([\s\S]*?)<\/span>/gi)) {
    if (/\bACA_SmLabelBolder\b/.test(m[2])) pending = stripTagsText(m[3]).toLowerCase();
    else if (/\bACA_SmLabel\b/.test(m[2]) && pending !== null) {
      pairs.push([pending, stripTagsText(m[3])]);
      pending = null;
    }
  }
  return pairs;
}

function parseCount(raw, { min, max, decimals = false }) {
  const s = String(raw ?? '').replace(/[,\s]/g, '');
  if (!(decimals ? /^\d+(\.\d+)?$/ : /^\d+$/).test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

function isBlockedAcaPage(status, html) {
  return BLOCKED_STATUSES.has(Number(status)) || CHALLENGE_RE.test(String(html || '').slice(0, 8192));
}

function collectResponseCookies(res, jar) {
  const raw = typeof res.headers?.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : (res.headers?.get?.('set-cookie') ? [res.headers.get('set-cookie')] : []);
  for (const entry of raw) {
    const pair = String(entry || '').split(';')[0].trim();
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const key = pair.slice(0, eq).trim();
    const idx = jar.findIndex((c) => c.startsWith(`${key}=`));
    if (idx >= 0) jar[idx] = pair;
    else jar.push(pair);
  }
}

async function drainStreamCapped(reader, maxBytes) {
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString('utf8');
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error('aca_response_too_large');
    }
    chunks.push(Buffer.from(value));
  }
}

async function readTextCapped(res, maxBytes) {
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    try { return await drainStreamCapped(reader, maxBytes); } finally { reader.releaseLock(); }
  }
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('aca_response_too_large');
  return text;
}

function linkAbortSignal(parentSignal, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('aca_timeout')), timeoutMs);
  const onParentAbort = () => controller.abort(parentSignal.reason || new Error('aca_aborted'));
  if (parentSignal) {
    if (parentSignal.aborted) onParentAbort();
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
    },
  };
}

async function fetchAcaPage(url, {
  cookies = [], body = null, timeoutMs = 8000, signal = null, referer,
  origin = 'https://aca-prod.accela.com', maxBytes = DEFAULT_MAX_BYTES, fetchImpl = global.fetch,
} = {}) {
  const headers = { 'User-Agent': resolveUserAgent(), 'Accept-Language': 'en-US,en;q=0.9', Origin: origin };
  if (referer) headers.Referer = referer;
  if (cookies.length) headers.Cookie = cookies.join('; ');
  if (body) headers['Content-Type'] = 'application/x-www-form-urlencoded';
  const { signal: combinedSignal, cleanup } = linkAbortSignal(signal, timeoutMs);
  try {
    const res = await fetchImpl(url, { method: body ? 'POST' : 'GET', headers, body: body || undefined, redirect: 'follow', signal: combinedSignal });
    collectResponseCookies(res, cookies);
    return { status: res.status, url: res.url || url, text: await readTextCapped(res, maxBytes) };
  } finally {
    cleanup();
  }
}

module.exports = {
  DEFAULT_MAX_BYTES, resolveUserAgent, decodeEntities, stripTagsText,
  hiddenInputs, labelValuePairs, parseCount, isBlockedAcaPage, fetchAcaPage,
};
