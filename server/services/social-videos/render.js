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

const extractSound = (clip, out) => runFfmpeg([...QUIET, '-i', clip, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k', out]);

// The kept parts joined, filling a tall frame, at an even loudness. -map_metadata drops where and when it was filmed.
function joinParts(clip, keep, out) {
  const parts = keep.map(({ start, end }, i) => `[0:v]trim=${start.toFixed(3)}:${end.toFixed(3)},setpts=PTS-STARTPTS[v${i}];`
    + `[0:a]atrim=${start.toFixed(3)}:${end.toFixed(3)},asetpts=PTS-STARTPTS[a${i}];`).join('');
  const joined = keep.map((_, i) => `[v${i}][a${i}]`).join('');
  const graph = `${parts}${joined}concat=n=${keep.length}:v=1:a=1[cut][talk];`
    + '[cut]fps=30,scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1[v];[talk]loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000[a]';
  return runFfmpeg([...QUIET, '-i', clip, '-filter_complex', graph, '-map', '[v]', '-map', '[a]', '-map_metadata', '-1', ...encode(18), '-c:a', 'aac', '-b:a', '160k', out]);
}

// The headline, the captions and the logo on a joined cut.
async function dress(cut, { words, headline }, out) {
  const script = path.join(path.dirname(out), 'captions.ass');
  await fs.promises.writeFile(script, captionScript({ words, headline }));
  const graph = `[1:v]scale=170:-1[logo];[0:v]ass=${script}:fontsdir=${FONTS}[said];[said][logo]overlay=W-w-60:H-h-330[v]`;
  return runFfmpeg([...QUIET, '-i', cut, '-i', LOGO, '-filter_complex', graph, '-map', '[v]', '-map', '0:a', '-map_metadata', '-1', ...encode(21), '-c:a', 'copy', '-movflags', '+faststart', out]);
}

// The picture shown before the video plays: the headline is up by then.
const coverOf = (video, out) => runFfmpeg([...QUIET, '-ss', '0.5', '-i', video, '-frames:v', '1', '-vf', 'scale=540:-1', '-q:v', '3', out]);

module.exports = { extractSound, joinParts, dress, coverOf };
