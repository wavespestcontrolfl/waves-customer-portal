/**
 * Several reads answered on one connection (docs/speed-rules.md rule 1).
 *
 * The answer is one JSON line per read, sent the moment that read is ready: { path, status, body }. Each read is the
 * ordinary route, asked on this server with the caller's own sign-in, so its permission checks, switches, limits and
 * answer are the ones it gives on its own. A read that breaks has no line: the screen then asks for it by itself.
 */
const logger = require('./logger');
const { loopbackOrigin } = require('./intelligence-bar/admin-write-tools');

const READ_TIMEOUT_MS = 10000;

// What a read needs to be answered as if the caller had asked for it: who they are, and the address the limits count.
function callerHeaders(req) {
  const fieldView = req.headers['x-waves-field-view'];
  return {
    Accept: 'application/json', Authorization: req.headers.authorization, 'X-Forwarded-For': req.headers['x-forwarded-for'] || req.ip,
    ...(fieldView && { 'X-Waves-Field-View': fieldView }),
  };
}

async function readOne(path, headers, signal) {
  const response = await fetch(`${loopbackOrigin()}/api${path}`, {
    headers, redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)]),
  });
  return { path, status: response.status, body: await response.json() };
}

/** Answers `reads` (paths under /api), `atOnce` at a time. `more(answer)` may name reads to add. */
async function sendReads(req, res, { reads, atOnce, tag, more = () => [] }) {
  const left = new AbortController();
  res.on('close', () => left.abort());
  const headers = callerHeaders(req);
  // no-transform: a proxy that holds lines back to squeeze them would make every part wait for the slowest.
  res.set({ 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store, no-transform' });
  const waiting = [...reads];
  await Promise.all(Array.from({ length: atOnce }, async () => {
    for (let path = waiting.shift(); path && !left.signal.aborted; path = waiting.shift()) {
      try {
        const answer = await readOne(path, headers, left.signal);
        waiting.push(...more(answer));
        if (!left.signal.aborted) res.write(`${JSON.stringify(answer)}\n`);
      } catch (err) {
        if (!left.signal.aborted) logger.warn(`[${tag}] ${path.split('?')[0].split('/').slice(1, 4).join('/')} left out: ${err.name}`);
      }
    }
  }));
  res.end();
}

module.exports = { sendReads };
