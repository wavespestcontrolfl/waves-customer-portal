'use strict';
// ffmpeg steps of a social video, each from file to file. 1080x1920, the technician's own sound.
const fs = require('node:fs');
const path = require('node:path');
const { runFfmpeg } = require('../service-report/recap-transcode');
const { captionScript } = require('./cut');

const ASSETS = path.join(__dirname, '..', '..', 'assets');
const LOGO = path.join(ASSETS, 'brand', 'waves-logo.png');
const FONTS = path.join(ASSETS, 'fonts');
const QUIET = ['-y', '-hide_banner', '-loglevel', 'error'];
// Two threads: the render shares its machine with the portal.
const encode = (crf) => ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf), '-pix_fmt', 'yuv420p', '-threads', '2'];

// `seconds`: only the start of the clip.
const extractSound = (clip, out, seconds) => runFfmpeg([...QUIET, ...(seconds ? ['-t', String(seconds)] : []), '-i', clip, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k', out]);

// The kept parts joined, filling a tall frame, at an even loudness. -map_metadata drops where and when it was filmed.
function joinParts(clip, keep, out) {
  const parts = keep.map(({ start, end }, i) => `[0:v]trim=${start.toFixed(3)}:${end.toFixed(3)},setpts=PTS-STARTPTS[v${i}];`
    + `[0:a]atrim=${start.toFixed(3)}:${end.toFixed(3)},asetpts=PTS-STARTPTS[a${i}];`).join('');
  const joined = keep.map((_, i) => `[v${i}][a${i}]`).join('');
  const graph = `${parts}${joined}concat=n=${keep.length}:v=1:a=1[cut][talk];`
    + '[cut]fps=30,scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1[v];[talk]loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000[a]';
  return runFfmpeg([...QUIET, '-i', clip, '-filter_complex', graph, '-map', '[v]', '-map', '[a]', '-map_metadata', '-1', ...encode(18), '-c:a', 'aac', '-b:a', '160k', out]);
}

// Areas of a cut smeared past reading: twice the size of what was seen, and from before to after it.
const BEFORE_AND_AFTER = 0.75;
function blurAreas(cut, blurs, out) {
  const steps = blurs.map(({ at, until, box }, i) => {
    const left = Math.max(0, box.x - box.w / 2);
    const top = Math.max(0, box.y - box.h / 2);
    const even = (share, whole) => Math.max(2, Math.round((share * whole) / 2) * 2);
    const w = even(Math.min(1, box.x + box.w * 1.5) - left, 1080);
    const h = even(Math.min(1, box.y + box.h * 1.5) - top, 1920);
    const x = Math.min(Math.round(left * 1080), 1080 - w);
    const y = Math.min(Math.round(top * 1920), 1920 - h);
    const when = `between(t,${Math.max(0, at - BEFORE_AND_AFTER).toFixed(2)},${(until + BEFORE_AND_AFTER).toFixed(2)})`;
    return `[v${i}]split[a${i}][b${i}];[b${i}]crop=${w}:${h}:${x}:${y},scale=4:4:flags=area,scale=${w}:${h}[s${i}];[a${i}][s${i}]overlay=${x}:${y}:enable='${when}'[v${i + 1}]`;
  });
  const graph = `[0:v]null[v0];${steps.join(';')}`;
  return runFfmpeg([...QUIET, '-i', cut, '-filter_complex', graph, '-map', `[v${blurs.length}]`, '-map', '0:a', ...encode(18), '-c:a', 'copy', out]);
}

// Two pictures a second of a cut, for the check: [{ number, at, data }], `data` a base64 JPEG.
const FRAMES_A_SECOND = 2;
async function framesOf(cut) {
  const dir = await fs.promises.mkdtemp(path.join(path.dirname(cut), 'frames-'));
  await runFfmpeg([...QUIET, '-i', cut, '-vf', `fps=${FRAMES_A_SECOND}:round=up,scale=720:-2`, '-q:v', '4', path.join(dir, '%05d.jpg')]);
  const names = (await fs.promises.readdir(dir)).sort();
  return Promise.all(names.map(async (name, i) => ({
    number: i + 1, at: i / FRAMES_A_SECOND, data: await fs.promises.readFile(path.join(dir, name), 'base64'),
  })));
}

// The headline, the captions and the logo on a joined cut.
async function dress(cut, { words, headline }, out) {
  const script = path.join(path.dirname(out), 'captions.ass');
  await fs.promises.writeFile(script, captionScript({ words, headline }));
  const graph = `[1:v]scale=170:-1[logo];[0:v]ass=${script}:fontsdir=${FONTS}[said];[said][logo]overlay=W-w-60:H-h-330[v]`;
  return runFfmpeg([...QUIET, '-i', cut, '-i', LOGO, '-filter_complex', graph, '-map', '[v]', '-map', '0:a', '-map_metadata', '-1', ...encode(21), '-c:a', 'copy', '-movflags', '+faststart', out]);
}

// The picture shown before the video plays: its first, with the headline already up.
const coverOf = (video, out) => runFfmpeg([...QUIET, '-i', video, '-frames:v', '1', '-vf', 'scale=540:-1', '-q:v', '3', out]);

module.exports = { extractSound, joinParts, blurAreas, framesOf, dress, coverOf };
