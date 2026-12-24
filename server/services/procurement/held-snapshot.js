/**
 * procurement/held-snapshot.js — a slow read kept for a process and rebuilt behind its readers: an hour old, or older
 * than the last change `readMark` reports. A failed rebuild keeps the last value and is tried again at the next change
 * or hour; with no value yet, at the next read. The mark is read before the build, so a change made during it starts another.
 */
const logger = require('../logger');

const MAX_AGE_MS = 60 * 60 * 1000;

/** A reader of one snapshot: { value: the last one or null, running: the rebuild under way or null }. It never waits for a build. */
function heldSnapshot(label) {
  let held = { value: null, startedAt: 0, running: null, mark: null };
  return async function read({ build, readMark, nowMs = Date.now() }) {
    const mark = await readMark().catch((err) => {
      logger.warn(`[${label}] change check failed: ${err.message}`);
      return held.mark;
    });
    if (!held.running && (mark !== held.mark || nowMs - held.startedAt >= MAX_AGE_MS)) {
      held = { ...held, startedAt: nowMs, mark };
      held.running = Promise.resolve().then(() => build())
        .then((value) => { held.value = value; })
        .catch((err) => {
          logger.warn(`[${label}] not refreshed: ${err.message}`);
          if (held.value === null) held.startedAt = 0;
        })
        .then(() => { held.running = null; return held.value; });
    }
    return { value: held.value, running: held.running };
  };
}

module.exports = { heldSnapshot };
