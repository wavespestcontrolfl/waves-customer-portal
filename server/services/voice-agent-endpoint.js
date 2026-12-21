/**
 * Shared agent-endpoint reachability classifier used by both the Twilio voice
 * webhook and GET /api/admin/settings/call-routing/status so status never
 * claims "configured" for text or untrusted/unattached endpoints the webhook
 * would refuse.
 */

function trustedRelayHostnames(env = process.env) {
  const set = new Set(['localhost', '127.0.0.1']);
  for (const val of [env.PUBLIC_PORTAL_URL, env.PORTAL_URL, env.RAILWAY_PUBLIC_DOMAIN]) {
    if (!val) continue;
    try {
      const h = new URL(/^[a-z]+:\/\//i.test(val) ? val : `https://${val}`).hostname;
      if (h) set.add(h);
    } catch { /* ignore unparseable env */ }
  }
  return set;
}

function isTrustedRelayUrl(endpoint, matchesPath, env = process.env) {
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  const secureWs = url.protocol === 'wss:';
  const localDevWs = url.protocol === 'ws:' && /^(localhost|127\.0\.0\.1)$/.test(url.hostname);
  if (!(secureWs || localDevWs)) return false;
  if (!matchesPath(url.pathname)) return false;
  return trustedRelayHostnames(env).has(url.hostname);
}

function isRelayEndpoint(endpoint, relayPath = '/ws/voice-agent', env = process.env) {
  return isTrustedRelayUrl(endpoint, (pathname) => pathname === relayPath, env);
}

function isLiveEndpoint(endpoint, env = process.env) {
  return isTrustedRelayUrl(endpoint, (pathname) => pathname === '/ws/voice-live' || pathname === '/ws/voice-live/', env);
}

function isDialableAgentEndpoint(endpoint) {
  if (/^sips?:[^\s]+$/i.test(endpoint)) return true;
  if (!/^\+?[0-9()\s.-]{7,20}$/.test(endpoint)) return false;
  const digits = endpoint.replace(/\D/g, '');
  return digits.length >= 7 && digits.length <= 15;
}

function classifyWsEndpoint(endpoint, { relayAttached, gptLiveReady, relayPath, env }) {
  if (!relayAttached) return 'relay_disabled';
  if (isLiveEndpoint(endpoint, env)) return gptLiveReady ? 'gpt_live' : 'relay_disabled';
  if (isRelayEndpoint(endpoint, relayPath, env)) return gptLiveReady ? 'gpt_live' : 'relay';
  return 'relay_disabled';
}

function classifyAgentEndpoint(config, { relayAttached = false, gptLiveReady = false, relayPath = '/ws/voice-agent', env = process.env } = {}) {
  const endpoint = String(config?.agentEndpoint || '').trim();
  if (!endpoint) return 'none';
  if (/^wss?:\/\//i.test(endpoint)) {
    return classifyWsEndpoint(endpoint, { relayAttached, gptLiveReady, relayPath, env });
  }
  return isDialableAgentEndpoint(endpoint) ? 'dial' : 'invalid';
}

function isAgentEndpointReachable(kind) {
  return kind === 'relay' || kind === 'gpt_live' || kind === 'dial';
}

module.exports = {
  trustedRelayHostnames,
  isTrustedRelayUrl,
  isRelayEndpoint,
  isLiveEndpoint,
  isDialableAgentEndpoint,
  classifyAgentEndpoint,
  isAgentEndpointReachable,
};
