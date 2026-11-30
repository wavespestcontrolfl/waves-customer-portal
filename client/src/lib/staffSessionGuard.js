// One place that notices a rejected staff session.
//
// Tech screens call fetch() directly from dozens of handlers (route read,
// en-route, on-site, timesheet, rain-out, ...). Most turn a 401 into an
// inline error and keep the token, the stored profile and the saved route on
// the device — and the offline fallback in TechLayout would later unlock the
// shell from that profile. main.jsx installs it once for the whole app
// (admin pages included, since a tech can leave /tech for /admin/*) to
// delete the offline data; TechLayout adds one while it is mounted that
// also ends the session and goes to login. Any API response (/api/*) that answers 401 to a request carrying
// the CURRENT staff token calls onRejected once. Staff routes are not only
// /admin and /tech (visual moments, dispatch, knowledge and more sit behind
// the same admin-auth middleware), so the token, not the path, decides.
// Requests under another token (a login switch in another tab) pass through
// untouched; the response itself is never read or altered.

import { getTransientRefreshError, markTransientRefreshResponse } from './adminAuth';

const API_PATH = /\/api\//;
// 401s that are not a verdict on the staff session: the terminal handoff
// check rejects the HANDOFF token it is given.
const NOT_SESSION_401 = [/\/api\/stripe\/terminal\/validate-handoff(?:[?#]|$)/];

function headerValue(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const wanted = name.toLowerCase();
  const entries = Array.isArray(headers) ? headers : Object.entries(headers);
  const hit = entries.find(([key]) => String(key).toLowerCase() === wanted);
  return hit ? hit[1] : null;
}

function requestParts(input, init) {
  const url = typeof input === 'string' ? input : (input?.url || String(input || ''));
  const auth = headerValue(init?.headers, 'Authorization') ?? headerValue(input?.headers, 'Authorization');
  return { url, auth };
}

async function readResponseCode(response) {
  if (typeof response?.clone !== 'function') return null;
  try {
    const body = await response.clone().json();
    return body?.code || null;
  } catch {
    return null;
  }
}

function normalizeExpiredOutcome(result, getToken) {
  if (result === true) return { status: 'refreshed', token: getToken() };
  if (result && typeof result === 'object' && result.status === 'refreshed') {
    return { status: 'refreshed', token: result.token || getToken() };
  }
  if (result && typeof result === 'object' && result.status === 'transient') {
    return { status: 'transient', error: result.error };
  }
  return { status: 'unauthorized' };
}

async function resolveExpired401(response, token, onExpired, getToken) {
  if (typeof onExpired !== 'function') return { status: 'unauthorized' };
  const code = await readResponseCode(response);
  if (code !== 'TOKEN_EXPIRED') return { status: 'unauthorized' };
  try {
    return normalizeExpiredOutcome(await onExpired(token), getToken);
  } catch (error) {
    return { status: 'transient', error };
  }
}

function replaceBearerHeader(headers, freshToken) {
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    const next = new Headers(headers);
    next.set('Authorization', `Bearer ${freshToken}`);
    return next;
  }
  if (Array.isArray(headers)) {
    const filtered = headers.filter(([key]) => String(key).toLowerCase() !== 'authorization');
    return [...filtered, ['Authorization', `Bearer ${freshToken}`]];
  }
  const next = {};
  for (const [key, value] of Object.entries(headers || {})) {
    if (String(key).toLowerCase() !== 'authorization') next[key] = value;
  }
  next.Authorization = `Bearer ${freshToken}`;
  return next;
}

function canReplayBody(input, init) {
  if (init?.signal?.aborted) return false;
  const hasStream = typeof ReadableStream !== 'undefined';
  if (hasStream && init?.body instanceof ReadableStream) return false;
  if (typeof Request !== 'undefined' && input instanceof Request) {
    if (input.bodyUsed) return false;
    if (hasStream && input.body instanceof ReadableStream) return false;
  }
  return true;
}

async function retryWithFreshBearer(original, ctx, input, init, freshToken) {
  if (!canReplayBody(input, init)) return null;
  if (typeof Request !== 'undefined' && input instanceof Request) {
    const nextHeaders = replaceBearerHeader(init?.headers || input.headers, freshToken);
    return original.call(ctx, new Request(input, { ...init, headers: nextHeaders }));
  }
  const nextInit = { ...(init || {}), headers: replaceBearerHeader(init?.headers, freshToken) };
  return original.call(ctx, input, nextInit);
}

// `onEnrollmentRequired` (optional): a 403 MFA_ENROLLMENT_REQUIRED for the
// current token (GATE_ADMIN_MFA_ENFORCE) is the same kind of verdict on the
// session; the body is read from a clone, in the background, so the caller's
// response is untouched.
export function installStaffSessionGuard({
  getToken,
  onRejected,
  onEnrollmentRequired = null,
  onExpired = null,
  target = globalThis,
}) {
  const original = target.fetch;
  if (typeof original !== 'function') return () => {};
  // Once per token: a later login gets a fresh guard.
  let firedFor = null;
  let enrollmentFiredFor = null;
  const fireRejectedOnce = (rejectedToken) => {
    if (firedFor !== rejectedToken && getToken() === rejectedToken) {
      firedFor = rejectedToken;
      onRejected();
    }
  };
  const handleUnauthorized = async (response, token, ctx, input, init) => {
    if (getTransientRefreshError(response)) return response;
    const outcome = await resolveExpired401(response, token, onExpired, getToken);
    if (outcome.status === 'transient') {
      markTransientRefreshResponse(response, outcome.error);
      return response;
    }
    if (outcome.status === 'refreshed' && outcome.token && outcome.token !== token) {
      const retried = await retryWithFreshBearer(original, ctx, input, init, outcome.token);
      if (!retried) return response;
      if (retried.status === 401) fireRejectedOnce(outcome.token);
      return retried;
    }
    fireRejectedOnce(token);
    return response;
  };
  const guarded = async function guardedFetch(input, init) {
    const response = await original.call(this, input, init);
    try {
      const token = getToken();
      const { url, auth } = requestParts(input, init);
      const forCurrentSession = Boolean(token) && API_PATH.test(url) && auth === `Bearer ${token}`;
      if (firedFor !== token && response?.status === 401 && forCurrentSession && !NOT_SESSION_401.some((re) => re.test(url))) {
        return await handleUnauthorized(response, token, this, input, init);
      }
      if (onEnrollmentRequired && enrollmentFiredFor !== token && response?.status === 403 && forCurrentSession
        && typeof response.clone === 'function') {
        response.clone().json().then((body) => {
          if (body?.code !== 'MFA_ENROLLMENT_REQUIRED' || enrollmentFiredFor === token || getToken() !== token) return;
          enrollmentFiredFor = token;
          onEnrollmentRequired();
        }).catch(() => {});
      }
    } catch { /* the guard never breaks the caller's request */ }
    return response;
  };
  target.fetch = guarded;
  return () => {
    if (target.fetch === guarded) target.fetch = original;
  };
}
