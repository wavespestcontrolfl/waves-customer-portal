// A video attached to an email, made small enough to send. Phone videos pass the hosting's upload limit, so the
// page uploads one in parts (each an ordinary email_files row); here they are joined, re-encoded and stored as one
// H.264 MP4, which every recipient can open. Parts of an abandoned upload go with the nightly file cleanup.
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const logger = require('../logger');
const { MAX_BYTES, UUID_RE, storeFile, loadFiles, deleteFiles } = require('./email-files');

const MAX_PARTS = 20;
const AUDIO_KBPS = 64;
// Below this a yard or a pest is no longer clear enough to be worth sending.
const MIN_VIDEO_KBPS = 350;
const TIMEOUT_MS = 10 * 60 * 1000;
// Only the MP4/MOV reader: a playlist disguised as a video cannot make ffmpeg open other files or addresses.
const READ = ['-v', 'error', '-protocol_whitelist', 'file', '-f', 'mov'];
const refuse = (operatorMessage) => Object.assign(new Error(operatorMessage), { operatorMessage });

function run(command, args, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], signal, timeout: TIMEOUT_MS, killSignal: 'SIGKILL' });
    let out = '', err = '';
    child.stdout.on('data', (data) => { out += data; });
    child.stderr.on('data', (data) => { err = (err + data).slice(-300); });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`${path.basename(command)} exited ${code}: ${err}`))));
    // The portal's own requests come first.
    if (child.pid) try { os.setPriority(child.pid, 10); } catch { /* already finished */ }
  });
}

// The highest quality whose size stays inside `room`, with a tenth to spare.
function planVideo(seconds, room) {
  const kbps = Math.floor((room * 8 * 0.9) / 1000 / seconds) - AUDIO_KBPS;
  if (kbps < MIN_VIDEO_KBPS) {
    const fits = Math.floor((room * 8 * 0.9) / 1000 / (MIN_VIDEO_KBPS + AUDIO_KBPS) / 10) * 10;
    if (fits < 10) throw refuse('There is no room left for a video in this email.');
    throw refuse(`This video is too long to email. Trim it to ${fits < 120 ? `${fits} seconds` : `${Math.floor(fits / 60)} minutes`} and attach it again.`);
  }
  return { kbps: Math.min(kbps, 2500), edge: kbps >= 1000 ? 1280 : 854 };
}

async function encode(input, output, room, signal) {
  const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
  const seconds = Number(await run(ffmpeg.replace(/ffmpeg$/, 'ffprobe'), [...READ, '-show_entries', 'format=duration', '-of', 'csv=p=0', input], signal));
  if (!(seconds > 0)) throw new Error('no duration');
  const { kbps, edge } = planVideo(seconds, room);
  // -map_metadata -1 also drops where the video was filmed.
  await run(ffmpeg, ['-y', ...READ, '-i', input, '-map', '0:v:0', '-map', '0:a:0?', '-map_metadata', '-1', '-threads', '2', '-fpsmax', '30',
    '-vf', `scale=w='min(${edge},iw)':h='min(${edge},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-maxrate', `${kbps}k`, '-bufsize', `${kbps}k`, '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', `${AUDIO_KBPS}k`, '-ac', '1', '-movflags', '+faststart', output], signal);
}

async function shrink({ parts, name, room, createdBy }, signal) {
  signal.throwIfAborted();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'email-video-'));
  const input = path.join(dir, 'in'), output = path.join(dir, 'out.mp4');
  try {
    let type;
    for (const id of parts) {
      const [part] = await loadFiles([{ id }]);
      type = part.contentType;
      await fs.appendFile(input, part.content);
    }
    const original = (await fs.stat(input)).size;
    const failure = await encode(input, output, room, signal).then(() => null, (err) => err);
    signal.throwIfAborted();
    const size = failure ? Infinity : (await fs.stat(output)).size;
    // One that already fits goes as it is when making it smaller failed or did not help.
    if (original <= room && original <= size) return await storeFile({ buffer: await fs.readFile(input), originalname: name, mimetype: type }, createdBy);
    if (failure?.operatorMessage) throw failure;
    if (size > room) throw Object.assign(refuse('This video could not be made small enough. Trim it and attach it again.'), { cause: failure });
    return await storeFile({ buffer: await fs.readFile(output), originalname: `${name.replace(/\.[^.]*$/, '')}.mp4`, mimetype: 'video/mp4' }, createdBy);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await deleteFiles(parts).catch((err) => logger.warn(`[email-video] parts left for the nightly cleanup (${err.message})`));
  }
}

// One at a time: two encodes together would slow the portal for everyone.
let last = Promise.resolve();
function shrinkVideo(video, signal) {
  const turn = last.then(() => shrink(video, signal));
  last = turn.catch(() => {});
  return turn;
}

// POST /files/video { parts: [file ids in order], name, room }. Encoding can outlast the proxy's wait for an answer, so
// the answer starts at once and is kept open with spaces, which JSON ignores: { file } or { error }.
async function videoRoute(req, res) {
  const { parts, name, room } = req.body || {};
  const valid = Array.isArray(parts) && parts.length > 0 && parts.length <= MAX_PARTS && parts.every((id) => UUID_RE.test(id));
  if (!valid || typeof name !== 'string' || !(room > 0)) return res.status(400).json({ error: 'The video could not be read. Try again.' });
  const gone = new AbortController();
  res.on('close', () => gone.abort());
  res.set({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store, no-transform' });
  res.write(' ');
  const beat = setInterval(() => res.write(' '), 10 * 1000);
  let answer;
  try {
    answer = { file: await shrinkVideo({ parts, name, room: Math.min(room, MAX_BYTES), createdBy: req.technicianId }, gone.signal) };
  } catch (err) {
    if (!gone.signal.aborted) logger.error(`[email-video] ${(err.cause || err).message}`);
    answer = { error: err.operatorMessage || 'The video was not attached. Try again.' };
  } finally {
    clearInterval(beat);
  }
  return res.end(JSON.stringify(answer));
}

module.exports = { videoRoute, shrinkVideo, planVideo };
