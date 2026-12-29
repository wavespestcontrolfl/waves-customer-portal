/**
 * Why a fetch() failed, and one bounded way to try a dropped connection again.
 *
 * Node reports every connection failure as "fetch failed" and keeps the reason (DNS, reset, TLS, connect timeout) on
 * err.cause. A host with more than one address fails with an AggregateError: one reason per address tried.
 */

/** The reason in one line, for a log: "fetch failed (ECONNRESET: read ECONNRESET)". Never the request URL. */
function fetchFailureReason(err) {
  const cause = err?.cause;
  if (!cause) return err?.message || String(err);
  const each = cause.errors?.length ? cause.errors : [cause];
  const reasons = each.map((e) => [e.code || e.name, e.message].filter(Boolean).join(': '));
  return `${err.message} (${reasons.join('; ')})`;
}

/** True when the connection itself failed. A timeout or a caller's cancel is an AbortError; an HTTP reply never throws. */
const isDroppedConnection = (err) => err?.name === 'TypeError' && Boolean(err.cause);

/**
 * attempt(), and again after each of `delays` (ms) while the connection drops. Any other failure, a cancelled `signal`
 * or the last drop is thrown. `onRetry(err)` runs before each wait.
 */
async function retryDroppedConnection(attempt, { delays, sleep, signal, onRetry }) {
  for (const delay of delays) {
    try {
      return await attempt();
    } catch (err) {
      if (!isDroppedConnection(err) || signal?.aborted) throw err;
      onRetry(err);
      await sleep(delay);
      if (signal?.aborted) throw err;
    }
  }
  return attempt();
}

module.exports = { fetchFailureReason, retryDroppedConnection };
