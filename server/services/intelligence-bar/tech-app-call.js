/**
 * Intelligence Bar: a call to the app's own route, made with the technician's own sign-in, so every check on their screen runs
 * here too. server/services/intelligence-bar/tech-app-call.js
 *
 * The sign-in comes from the request that asked or tapped the card (actionContext.staffAuthorization, set by the route). It is
 * never read from the model, logged or kept. Field view is always asked for: it changes nothing for a technician, and an owner
 * using the technician view is answered as one.
 */
const config = require('../../config');
const logger = require('../logger');

const refusal = (error, code) => ({ error, code });
const UNKNOWN = { outcome_unknown: true, code: 'execution_interrupted', error: 'It is not clear if this saved. Check before you try again.' };

/** { answer } when the app said yes; otherwise a refusal, or for a save that may have landed, an unknown outcome. */
async function callApp(method, path, { staffAuthorization } = {}, body) {
  if (!/^Bearer \S+$/.test(staffAuthorization || '')) return refusal('Your sign-in is missing. Sign in again and ask once more.', 'login_changed');
  const unclear = method === 'GET' ? refusal('The app did not answer. Try again.', 'no_answer') : UNKNOWN;
  let response;
  try {
    response = await fetch(`http://127.0.0.1:${config.port}${path}`, {
      method, redirect: 'manual', signal: AbortSignal.timeout(20000),
      headers: { Authorization: staffAuthorization, Accept: 'application/json', 'Content-Type': 'application/json', 'x-waves-field-view': 'technician' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch (err) {
    logger.warn(`[tech-app-call] ${method} did not answer: ${err.name}`);
    return unclear;
  }
  const answer = await response.json().then((body) => body || { unreadable: true }, () => ({ unreadable: true }));
  if (response.ok && !answer.unreadable) return { answer };
  // Only a plain refusal proves that nothing was saved.
  if (response.status < 400 || response.status >= 500) return unclear;
  // A card charge says in its own answer that the money may have moved (POST /admin/invoices/:id/charge-card).
  if (['orphan', 'ambiguous', 'in_progress'].some((key) => answer[key])) return { ...UNKNOWN, error: answer.error };
  return refusal(String(answer.error || 'The app refused this. Nothing was saved.').slice(0, 300), 'not_saved');
}

module.exports = { refusal, callApp };
