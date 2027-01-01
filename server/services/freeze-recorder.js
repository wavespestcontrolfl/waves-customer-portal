/**
 * Names what freezes the server. While the main thread runs one long piece of work nobody gets an answer, and the slow
 * request log (middleware/admin-timing.js) can say that it happened but not what ran. One recording per release, of its
 * first 15 minutes (every 5, 10 and 15 minute job runs in them), then one log line per freeze of 0.2 s or more:
 * function names, files and lines of our own code only, never data.
 *
 * Measured 2027-01-01: starting a recording on a server that has loaded its code stops it for about a second, so it starts
 * as the very first thing of a release (22 ms), once. Loading the code then takes about 7% longer, sampling costs nothing
 * measurable, and the end is one pause of about 0.05 to 0.2 s. Off: GATE_FREEZE_RECORDER=false.
 */
const path = require('node:path');
const { Worker } = require('node:worker_threads');

const RECORD_MS = 15 * 60 * 1000;
const FREEZE_MS = 200;
const BEAT_MS = 20;

// A timer that comes FREEZE_MS late was kept waiting, and so was every visitor: work that pauses in between does not count.
// Microseconds of the monotonic clock, the one V8 stamps its samples with.
function feelFreezes(report) {
  const now = () => Number(process.hrtime.bigint() / 1000n);
  let last = now();
  const look = () => {
    const at = now();
    if (at - last >= (FREEZE_MS + BEAT_MS) * 1000) report({ from: last, to: at, at: Date.now() - Math.round((at - last) / 1000) });
    last = at;
  };
  const beat = setInterval(look, BEAT_MS);
  beat.unref();
  return { look, stop: () => clearInterval(beat) };
}

function startFreezeRecorder({ ms = RECORD_MS, log = (line) => require('./logger').info(line) } = {}) {
  const worker = new Worker(path.join(__dirname, 'freeze-recorder-worker.js'), {
    workerData: { freezeRecorder: { root: `${path.join(__dirname, '..', '..')}${path.sep}`, ms } },
  });
  worker.unref();
  const feeling = feelFreezes((freeze) => worker.postMessage(freeze));
  worker.on('exit', feeling.stop);
  worker.on('error', (err) => log(`[freeze-recorder] stopped: ${err.message}`));
  worker.on('message', (freezes) => {
    // Time is up. This thread may just have come out of a freeze, so it looks once more before the recording stops.
    if (freezes === 'time-up') {
      feeling.look();
      worker.postMessage('looked');
      return;
    }
    log(`[freeze-recorder] ${freezes.length} freezes of 0.2 s or more in ${Math.round(ms / 60000)} minutes`);
    for (const freeze of freezes) log(`[freeze-recorder] ${freeze.ms} ms at ${freeze.at}: ${freeze.ran.join(' | ')}`);
  });
  return worker;
}

module.exports = { startFreezeRecorder };
