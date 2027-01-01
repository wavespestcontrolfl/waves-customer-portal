'use strict';

// Speed rule 6 (docs/speed-rules.md): nobody waits longer than this on an outside service.
const OUTSIDE_WAIT_MS = 2500;

/**
 * The answer to `work`, or what we have when it takes longer than `ms`. `soFar()` is asked only then, and null means
 * there is nothing to show yet: the wait goes on. `work` is never cancelled, so it still fills its cache for the next ask.
 */
async function answerWithin(work, soFar, ms = OUTSIDE_WAIT_MS) {
  const LATE = Symbol('late');
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(resolve, ms, LATE); });
  const first = await Promise.race([work, late]).finally(() => clearTimeout(timer));
  if (first !== LATE) return first;
  const have = soFar();
  if (have == null) return work;
  work.catch(() => {});
  return have;
}

module.exports = { answerWithin, OUTSIDE_WAIT_MS };
