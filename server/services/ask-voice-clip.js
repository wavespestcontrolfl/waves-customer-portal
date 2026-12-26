// A customer's spoken question, made safe to pay for. OpenAI bills a clip by its real length, and a browser's own claim
// of that length (or a small file at a tiny bitrate) cannot be trusted, so ffmpeg reads the clip and writes at most
// MAX_SECONDS of plain audio. Only that is transcribed, so one clip has a known top price.
const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const MAX_SECONDS = 30;
const SAMPLE_RATE = 16000;
const WAV_HEADER_BYTES = 44;
const TIMEOUT_MS = 10 * 1000;
// Only the reader named for the type: a playlist disguised as a recording cannot make ffmpeg open other files or addresses.
const READERS = new Map([['audio/webm', 'matroska'], ['audio/mp4', 'mov'], ['audio/x-m4a', 'mov'], ['audio/m4a', 'mov'], ['audio/ogg', 'ogg']]);

function run(args) {
  return new Promise((resolve, reject) => {
    execFile(process.env.FFMPEG_PATH || 'ffmpeg', args, {
      encoding: 'buffer', timeout: TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 2 * MAX_SECONDS * SAMPLE_RATE * 2,
    }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

const canRead = (mimeType) => READERS.has(mimeType);

// { wav, seconds }: the first MAX_SECONDS of the clip and its measured length. Throws when it holds no readable audio.
async function cappedWav(buffer, mimeType) {
  const input = path.join(os.tmpdir(), `ask-voice-${crypto.randomUUID()}`);
  try {
    await fs.writeFile(input, buffer, { mode: 0o600 });
    const wav = await run(['-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-f', READERS.get(mimeType), '-i', input,
      '-map', '0:a:0', '-t', String(MAX_SECONDS), '-ac', '1', '-ar', String(SAMPLE_RATE), '-c:a', 'pcm_s16le', '-bitexact', '-f', 'wav', 'pipe:1']);
    const seconds = (wav.length - WAV_HEADER_BYTES) / (SAMPLE_RATE * 2);
    if (!(seconds > 0)) throw new Error('no audio');
    return { wav, seconds };
  } finally {
    await fs.rm(input, { force: true });
  }
}

module.exports = { cappedWav, canRead, MAX_SECONDS };
