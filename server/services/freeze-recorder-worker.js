/**
 * Side thread of freeze-recorder.js: samples what the main thread runs, every 10 ms, for one recording. The main thread
 * sends each freeze it felt (its timer came late); this names what the samples show in it.
 */
const { Session } = require('node:inspector');
const { parentPort, workerData } = require('node:worker_threads');

const KEEP_FREEZES = 40;
const KEEP_FRAMES = 6;

// Every function on the stack of each sample, our own code only, as "name file:line". A node's answer is its parent's plus itself.
function ownFrames(nodes, root) {
  const parents = new Map();
  for (const node of nodes) for (const child of node.children || []) parents.set(child, node.id);
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const known = new Map();
  return (id) => {
    const path = [];
    for (let at = id; at !== undefined && !known.has(at); at = parents.get(at)) path.push(at);
    for (const at of path.reverse()) {
      const above = known.get(parents.get(at)) || [];
      const { functionName, url, lineNumber } = byId.get(at).callFrame;
      const file = url.split(root)[1];
      const own = file && !file.includes('node_modules/');
      known.set(at, own ? [...new Set([...above, `${functionName || '(unnamed)'} ${file}:${lineNumber + 1}`])] : above);
    }
    return known.get(id);
  };
}

// The functions of ours that ran in one freeze, by how long each was on the stack. Of a chain of callers the innermost
// comes first: it did the work, and it must not be the one that is cut off.
function ranIn(samples, framesOf) {
  const seen = new Map();
  for (const { id, took } of samples) {
    const frames = framesOf(id);
    (frames.length ? frames : ['(no code of ours)']).forEach((frame, depth) => {
      const known = seen.get(frame) || { took: 0, depth: 0 };
      seen.set(frame, { took: known.took + took, depth: Math.max(known.depth, depth) });
    });
  }
  return [...seen].sort(([, a], [, b]) => Math.round(b.took) - Math.round(a.took) || b.depth - a.depth).slice(0, KEEP_FRAMES)
    .map(([frame, { took }]) => `${Math.round(took)} ms ${frame}`);
}

// What ran in each freeze, longest first. `freezes`: { from, to } on the profile's own clock (microseconds), `at` the wall clock.
function freezesIn(profile, root, freezes) {
  const idle = new Set(profile.nodes.filter((node) => node.callFrame.functionName === '(idle)').map((node) => node.id));
  const framesOf = ownFrames(profile.nodes, root);
  let clock = profile.startTime;
  const samples = profile.samples.map((id, i) => {
    clock += profile.timeDeltas[i];
    return { id, at: clock, took: Math.max(0, (profile.timeDeltas[i + 1] || 0) / 1000) };
  }).filter(({ id }) => !idle.has(id));
  return [...freezes].sort((a, b) => (b.to - b.from) - (a.to - a.from)).slice(0, KEEP_FREEZES).map(({ from, to, at }) => ({
    at: new Date(at).toISOString(),
    ms: Math.round((to - from) / 1000),
    ran: ranIn(samples.filter((sample) => sample.at >= from && sample.at <= to), framesOf),
  }));
}

function record({ root, ms }) {
  const session = new Session();
  session.connectToMainThread();
  const post = (method, params = {}) => new Promise((resolve, reject) => {
    session.post(method, params, (err, result) => (err ? reject(new Error(err.message)) : resolve(result)));
  });
  const freezes = [];
  let looked;
  const lastLook = new Promise((resolve) => { looked = resolve; });
  // also keeps this thread running while it waits
  parentPort.on('message', (freeze) => (freeze === 'looked' ? looked() : freezes.push(freeze)));
  return (async () => {
    await post('Profiler.enable');
    await post('Profiler.setSamplingInterval', { interval: 10000 });
    await post('Profiler.start');
    await new Promise((resolve) => { setTimeout(resolve, ms); });
    // A freeze that is still going on reaches us only once it ends, and the samples must cover all of it.
    parentPort.postMessage('time-up');
    await lastLook;
    const { profile } = await post('Profiler.stop');
    session.disconnect();
    parentPort.postMessage(freezesIn(profile, root, freezes));
  })().finally(() => parentPort.close());
}

if (parentPort && workerData?.freezeRecorder) record(workerData.freezeRecorder);

module.exports = { freezesIn };
