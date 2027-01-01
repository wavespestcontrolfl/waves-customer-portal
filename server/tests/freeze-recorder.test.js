/** The freeze recorder names our own function behind a freeze of 0.2 s or more, and stays silent about shorter work. */
const { freezesIn } = require('../services/freeze-recorder-worker');
const { startFreezeRecorder } = require('../services/freeze-recorder');

const frame = (functionName, url = '', lineNumber = 0) => ({ functionName, url, lineNumber });
const nodes = [
  { id: 1, callFrame: frame('(root)'), children: [2, 3, 5] },
  { id: 2, callFrame: frame('(idle)') },
  { id: 3, callFrame: frame('nightlyJob', 'file:///app/server/services/job.js', 41), children: [4] },
  { id: 4, callFrame: frame('parse', 'file:///app/node_modules/lib/index.js', 9) },
  { id: 5, callFrame: frame('(garbage collector)') },
];
const profileOf = (runs) => {
  const samples = [];
  for (const [id, ms] of runs) for (let i = 0; i < ms / 10; i += 1) samples.push(id);
  return { nodes, samples, timeDeltas: samples.map(() => 10000) };
};

test('one line per unbroken busy stretch of 0.2 s, longest first, with the work of a library counted to our caller', () => {
  const freezes = freezesIn(profileOf([[2, 100], [3, 50], [4, 200], [2, 50], [3, 150], [2, 50], [4, 400], [2, 10]]), '/app/', 0);
  expect(freezes.map((f) => f.ms)).toEqual([400, 250]);
  expect(freezes[1]).toEqual({ at: new Date(110).toISOString(), ms: 250, ran: ['250 ms nightlyJob server/services/job.js:42'] });
});

test('a stretch with none of our code says so', () => {
  expect(freezesIn(profileOf([[5, 300], [2, 10]]), '/app/', 0)[0].ran).toEqual(['300 ms (no code of ours)']);
});

test('a real recording names the function that held this thread', async () => {
  const lines = [];
  const worker = startFreezeRecorder({ ms: 1500, log: (line) => lines.push(line) });
  const done = new Promise((resolve) => { worker.once('exit', resolve); });
  await new Promise((resolve) => { setTimeout(resolve, 700); });
  (function holdTheThread() { const until = Date.now() + 350; while (Date.now() < until) JSON.stringify({ until }); }());
  await done;
  expect(lines.join('\n')).toMatch(/holdTheThread/);
}, 20000);
