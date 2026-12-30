'use strict';

// A limit on the CPU time of work that must not grow with the square of its input. A quadratic path is over the limit
// on every run; a garbage collection or a busy GitHub machine slows one. So the best of up to five runs counts, and
// the first run under the limit ends it. Never time such work with a clock: that also counts every pause of the machine.
// Only this thread counts: the garbage collector's helper threads clean up after earlier test files on their own time.
const RUNS = 5;

const cpuMsSince = (start) => {
  const { user, system } = process.threadCpuUsage(start);
  return (user + system) / 1000;
};

function expectCpuUnder(limitMs, run) {
  let best = Infinity;
  for (let i = 0; i < RUNS && best >= limitMs; i += 1) {
    const start = process.threadCpuUsage();
    run();
    best = Math.min(best, cpuMsSince(start));
  }
  expect(best).toBeLessThan(limitMs);
}

// The same for work that is awaited. Nothing else may run in this process meanwhile.
async function expectAsyncCpuUnder(limitMs, run) {
  let best = Infinity;
  for (let i = 0; i < RUNS && best >= limitMs; i += 1) {
    const start = process.threadCpuUsage();
    await run();
    best = Math.min(best, cpuMsSince(start));
  }
  expect(best).toBeLessThan(limitMs);
}

module.exports = { expectCpuUnder, expectAsyncCpuUnder };
