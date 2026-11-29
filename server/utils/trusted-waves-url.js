'use strict';

const net = require('net');

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const SUBDOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

/**
 * Normalize and validate an optional CDN hostname from configuration.
 * Rejects ports, userinfo, paths, IP literals, and local/internal names.
 */
function normalizeTrustedHostname(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '');
  if (!cleaned || net.isIP(cleaned) !== 0) return '';
  if (cleaned === 'localhost' || cleaned.endsWith('.localhost') || cleaned.endsWith('.local') || cleaned.endsWith('.internal')) {
    return '';
  }
  return DOMAIN_RE.test(cleaned) ? cleaned : '';
}

function resolveTrustedOrigin(host, env) {
  if (!host || net.isIP(host) !== 0) return null;
  const cdn = normalizeTrustedHostname(env.SOCIAL_MEDIA_CDN_DOMAIN);
  if (cdn && host === cdn) return `https://${cdn}`;
  if (host === 'wavespestcontrol.com') return 'https://wavespestcontrol.com';
  if (!host.endsWith('.wavespestcontrol.com')) return null;
  const sub = host.slice(0, -'.wavespestcontrol.com'.length);
  return SUBDOMAIN_RE.test(sub) ? `https://${sub}.wavespestcontrol.com` : null;
}

/**
 * Validate a URL against Waves' owned HTTPS origins and rebuild a canonical URL
 * anchored to the allowlisted origin so SSRF/taint analysis sees no user-controlled host.
 */
function resolveTrustedWavesUrl(rawUrl, { env = process.env } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl || CONTROL_CHAR_RE.test(rawUrl)) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return null;

  const origin = resolveTrustedOrigin(parsed.hostname.toLowerCase(), env);
  if (!origin) return null;

  const pathAndSearch = `${parsed.pathname}${parsed.search}`;
  if (!pathAndSearch.startsWith('/') || pathAndSearch.startsWith('//') || CONTROL_CHAR_RE.test(pathAndSearch) || pathAndSearch.includes('\\')) {
    return null;
  }

  const rebuilt = new URL(pathAndSearch, origin);
  if (rebuilt.origin !== origin || rebuilt.username || rebuilt.password || rebuilt.port) return null;
  return rebuilt.href;
}

function isTrustedWavesUrl(rawUrl, opts) {
  return Boolean(resolveTrustedWavesUrl(rawUrl, opts));
}

module.exports = {
  normalizeTrustedHostname,
  resolveTrustedWavesUrl,
  isTrustedWavesUrl,
};
