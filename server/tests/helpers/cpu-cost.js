'use strict';

// A limit on the CPU time of work that must not grow with the square of its input. A quadratic path is over the limit
// on every run; a garbage collection or a busy GitHub machine slows one. So the best of up to three runs counts, and
// the first run under the limit ends it.
function expectCpuUnder(limitMs, run) {
  let best = Infinity;
  for (let i = 0; i < 3 && best >= limitMs; i += 1) {
    const start = process.cpuUsage();
    run();
    const { user, system } = process.cpuUsage(start);
    best = Math.min(best, (user + system) / 1000);
  }
  expect(best).toBeLessThan(limitMs);
}

module.exports = { expectCpuUnder };
