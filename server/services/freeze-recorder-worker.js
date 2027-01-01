/**
 * Side thread of freeze-recorder.js: samples what the main thread runs, every 10 ms, for one recording, and posts the
 * moments it was busy for FREEZE_MS or more without a break.
 */
const { Session } = require('node:inspector');
const { parentPort, workerData } = require('node:worker_threads');

const FREEZE_MS = 200;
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

function describe(stretch, framesOf) {
  const ms = new Map();
  for (const { id, took } of stretch.samples) {
    const frames = framesOf(id);
    for (const frame of frames.length ? frames : ['(no code of ours)']) ms.set(frame, (ms.get(frame) || 0) + took);
  }
  const ran = [...ms].sort((a, b) => b[1] - a[1]).slice(0, KEEP_FRAMES).map(([frame, took]) => `${Math.round(took)} ms ${frame}`);
  return { at: new Date(stretch.at).toISOString(), ms: Math.round(stretch.ms), ran };
}

// The longest freezes of a V8 CPU profile, longest first. `startedAt`: the wall clock of its first moment.
function freezesIn(profile, root, startedAt) {
  const idle = new Set(profile.nodes.filter((node) => node.callFrame.functionName === '(idle)').map((node) => node.id));
  const freezes = [];
  let stretch = null;
  const close = () => {
    if (stretch && stretch.ms >= FREEZE_MS) freezes.push(stretch);
    stretch = null;
  };
  let clock = startedAt;
  profile.samples.forEach((id, i) => {
    clock += profile.timeDeltas[i] / 1000;
    const took = Math.max(0, (profile.timeDeltas[i + 1] || 0) / 1000);
    if (idle.has(id)) { close(); return; }
    stretch = stretch || { at: clock, ms: 0, samples: [] };
    stretch.ms += took;
    stretch.samples.push({ id, took });
  });
  close();
  const framesOf = ownFrames(profile.nodes, root);
  return freezes.sort((a, b) => b.ms - a.ms).slice(0, KEEP_FREEZES).map((freeze) => describe(freeze, framesOf));
}

function record({ root, ms }) {
  const session = new Session();
  session.connectToMainThread();
  const post = (method, params = {}) => new Promise((resolve, reject) => {
    session.post(method, params, (err, result) => (err ? reject(new Error(err.message)) : resolve(result)));
  });
  const alive = setInterval(() => {}, 1000); // a pending inspector answer does not keep a thread running
  return (async () => {
    await post('Profiler.enable');
    await post('Profiler.setSamplingInterval', { interval: 10000 });
    await post('Profiler.start');
    const startedAt = Date.now();
    await new Promise((resolve) => { setTimeout(resolve, ms); });
    const { profile } = await post('Profiler.stop');
    session.disconnect();
    parentPort.postMessage(freezesIn(profile, root, startedAt));
  })().finally(() => clearInterval(alive));
}

if (parentPort && workerData?.freezeRecorder) record(workerData.freezeRecorder);

module.exports = { freezesIn };
