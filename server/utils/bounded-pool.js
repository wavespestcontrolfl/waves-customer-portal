'use strict';

/**
 * Run an array of async thunk tasks with at most `limit` in flight at once.
 * Preserves input order in the returned array and stops pulling queued tasks
 * as soon as any task rejects.
 */
async function runBoundedPool(limit, tasks) {
  if (!Array.isArray(tasks) || tasks.length === 0) return [];
  const cap = Math.max(1, Math.min(Math.floor(Number(limit)) || 1, tasks.length));
  const results = new Array(tasks.length);
  let next = 0;
  let aborted = false;

  async function worker() {
    while (!aborted && next < tasks.length) {
      const idx = next;
      next += 1;
      try {
        results[idx] = await tasks[idx]();
      } catch (err) {
        aborted = true;
        throw err;
      }
    }
  }

  await Promise.all(Array.from({ length: cap }, worker));
  return results;
}

function effectivePoolConcurrency(conn, cap = 4) {
  // A knex handle has its own `connection` function, so the handle itself is looked at too.
  return [conn, conn?.connection].some((handle) => handle?.isTransaction || handle?.client?.transacting) ? 1 : cap;
}

module.exports = { runBoundedPool, effectivePoolConcurrency };
