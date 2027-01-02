// Worker for tax-ledger-rules assertPatternFast: runs one pattern against
// the adversarial strings it is given and reports how long that took. The
// parent terminates this thread when it overruns the budget, so a pattern
// that backtracks for seconds never blocks the request loop. It counts the
// time this thread worked, not the time it waited for a busy machine: by the
// clock, a plain pattern could be refused as too slow.
const { parentPort, workerData } = require('worker_threads');

const { pattern, strings } = workerData;
const re = new RegExp(pattern, 'i');
const started = process.threadCpuUsage();
for (const s of strings) re.test(s);
const { user, system } = process.threadCpuUsage(started);
parentPort.postMessage({ ms: (user + system) / 1000 });
