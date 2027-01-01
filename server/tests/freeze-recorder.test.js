/** The freeze recorder names our own function behind a freeze of 0.2 s or more, and stays silent about work that lets others in. */
const { freezesIn } = require('../services/freeze-recorder-worker');
const { startFreezeRecorder } = require('../services/freeze-recorder');

const frame = (functionName, url = '', lineNumber = 0) => ({ functionName, url, lineNumber });
const chain = Array.from({ length: 8 }, (_, i) => ({ id: 10 + i, callFrame: frame(`step${i}`, 'file:///app/server/deep.js', i), children: i < 7 ? [11 + i] : [] }));
const nodes = [
  { id: 1, callFrame: frame('(root)'), children: [2, 3, 5, 10] },
  { id: 2, callFrame: frame('(idle)') },
  { id: 3, callFrame: frame('nightlyJob', 'file:///app/server/services/job.js', 41), children: [4] },
  { id: 4, callFrame: frame('parse', 'file:///app/node_modules/lib/index.js', 9) },
  { id: 5, callFrame: frame('(garbage collector)') },
  ...chain,
];
// [node, ms] runs from clock 0, one sample every 10 ms
const profileOf = (runs) => {
  const samples = runs.flatMap(([id, ms]) => Array(ms / 10).fill(id));
  return { nodes, samples, startTime: 0, timeDeltas: samples.map(() => 10000) };
};
const freeze = (fromMs, toMs) => ({ from: fromMs * 1000, to: toMs * 1000, at: fromMs });

test('names what ran in each freeze, longest first, with the work of a library counted to our caller', () => {
  const profile = profileOf([[2, 100], [3, 50], [4, 200], [2, 50], [4, 400], [2, 20]]);
  const found = freezesIn(profile, '/app/', [freeze(100, 350), freeze(400, 800)]);
  expect(found.map((f) => f.ms)).toEqual([400, 250]);
  expect(found[1]).toEqual({ at: new Date(100).toISOString(), ms: 250, ran: ['250 ms nightlyJob server/services/job.js:42'] });
});

test('a long chain of callers keeps the innermost function, which did the work', () => {
  const [found] = freezesIn(profileOf([[17, 300], [2, 20]]), '/app/', [freeze(0, 310)]);
  expect(found.ran).toHaveLength(6);
  expect(found.ran[0]).toMatch(/step7/);
});

test('a freeze with none of our code says so', () => {
  expect(freezesIn(profileOf([[5, 300], [2, 20]]), '/app/', [freeze(0, 310)])[0].ran).toEqual(['300 ms (no code of ours)']);
});

test('a real recording names the function that held this thread, and not busy work that paused in between', async () => {
  const lines = [];
  const worker = startFreezeRecorder({ ms: 2500, log: (line) => lines.push(line) });
  const done = new Promise((resolve) => { worker.once('exit', resolve); });
  const spin = (ms) => { const until = Date.now() + ms; while (Date.now() < until) JSON.stringify({ until }); };
  await new Promise((resolve) => { setTimeout(resolve, 700); });
  (function holdTheThread() { spin(350); }());
  await new Promise((resolve) => { setTimeout(resolve, 100); });
  for (let i = 0; i < 40; i += 1) {
    (function letOthersIn() { spin(15); }());
    await new Promise((resolve) => { setImmediate(resolve); });
  }
  await done;
  expect(lines.join('\n')).toMatch(/holdTheThread/);
  expect(lines.join('\n')).not.toMatch(/letOthersIn/);
}, 20000);

test('a freeze that is still going on when the recording ends is named too', async () => {
  const lines = [];
  const worker = startFreezeRecorder({ ms: 1200, log: (line) => lines.push(line) });
  const done = new Promise((resolve) => { worker.once('exit', resolve); });
  await new Promise((resolve) => { worker.once('online', resolve); });
  await new Promise((resolve) => { setTimeout(resolve, 900); });
  (function holdPastTheEnd() { const until = Date.now() + 900; while (Date.now() < until) JSON.stringify({ until }); }());
  await done;
  expect(lines.join('\n')).toMatch(/holdPastTheEnd/);
}, 20000);
