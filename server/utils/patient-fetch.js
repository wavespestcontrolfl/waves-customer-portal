/**
 * A GET for a host that is slow to accept a connection.
 *
 * Node tries each address of a host for 500 ms and has no fetch() option to change that. A lost connection request is
 * sent again by the network only after 1 second and then 3, so fetch() gives up before the first resend, and reports it
 * as "timeout: 10000ms" (2026-12-30: 11 of 20 radar rain lookups at IEM ended on one unanswered request). Here an
 * address gets CONNECT_MS, which covers both resends. A process-wide default would change every other host too.
 *
 * Answers like fetch(): { ok, status, text(), json() }, a TypeError with `cause` when the connection fails, an
 * AbortError when `signal` ends it. A redirect is not followed: it reads as not ok.
 */
const https = require('https');
const { text: readText } = require('stream/consumers');

const CONNECT_MS = 4000;

function open(url, signal) {
  return new Promise((resolve, reject) => {
    https.get(url, {
      signal,
      autoSelectFamily: true,
      autoSelectFamilyAttemptTimeout: CONNECT_MS,
      headers: { accept: '*/*', 'user-agent': 'node' },
    }, resolve).on('error', reject);
  });
}

async function patientFetch(url, { signal } = {}) {
  try {
    const res = await open(url, signal);
    const body = await readText(res);
    return {
      ok: res.statusCode >= 200 && res.statusCode < 300,
      status: res.statusCode,
      text: async () => body,
      json: async () => JSON.parse(body),
    };
  } catch (err) {
    if (signal?.aborted) throw Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
    throw Object.assign(new TypeError('fetch failed'), { cause: err });
  }
}

module.exports = { patientFetch };
