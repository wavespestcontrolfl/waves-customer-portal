'use strict';
// A filmed lap turned into what a model reads: its sharpest pictures, evenly spread, and the words said at each one.
const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');
const logger = require('../logger');
const { STT_HINTS } = require('../../config/transcription-vocabulary');
const { transcribeGeminiClip } = require('../llm/gemini-transcribe');
const { runFfmpeg } = require('../service-report/recap-transcode');
const { extractSound } = require('../social-videos/render');

const FRAMES_A_SECOND = 2;
const MAX_FRAMES = 48;
const MAX_SECONDS = 300;
const READ_PX = 768;

// How much fine detail a picture holds: a blurred one holds little.
async function detailOf(file) {
  // Through a buffer: stats() on its own measures the picture as it was opened, before any of these steps.
  const edges = await sharp(file).greyscale().resize(320).convolve({ width: 3, height: 3, kernel: [0, 1, 0, 1, -4, 1, 0, 1, 0], offset: 128 }).png().toBuffer();
  const { channels } = await sharp(edges).stats();
  return channels[0].stdev;
}

async function sharpest(files) {
  const details = await Promise.all(files.map(({ file }) => detailOf(file)));
  return files[details.indexOf(Math.max(...details))];
}

/** At most `most` pictures, one from each equal stretch of the video: [{ number, at, file }]. */
async function pickFrames(files, most = MAX_FRAMES) {
  const stretch = Math.max(1, files.length / most);
  const picked = [];
  for (let i = 0; Math.round(i * stretch) < files.length; i += 1) {
    const part = files.slice(Math.round(i * stretch), Math.max(Math.round((i + 1) * stretch), Math.round(i * stretch) + 1));
    picked.push(await sharpest(part));
  }
  return picked.map((frame, i) => ({ ...frame, number: i + 1 }));
}

async function framesOf(video, dir) {
  await runFfmpeg(['-y', '-hide_banner', '-loglevel', 'error', '-t', String(MAX_SECONDS), '-i', video, '-vf', `fps=${FRAMES_A_SECOND},scale='min(1280,iw)':-2`, '-q:v', '3', '-threads', '2', path.join(dir, 'frame-%05d.jpg')]);
  const names = (await fs.promises.readdir(dir)).filter((name) => name.startsWith('frame-')).sort();
  return pickFrames(names.map((name, i) => ({ at: i / FRAMES_A_SECOND, file: path.join(dir, name) })));
}

/** What was said, with times, and whether it could be heard. A video with no sound (glasses) is not a failure. */
async function wordsOf(video, dir) {
  const sound = path.join(dir, 'sound.mp3');
  try { await extractSound(video, sound, MAX_SECONDS); } catch { return { words: [], heard: true }; }
  try {
    const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
    const heard = await transcribeGeminiClip({ buffer: await fs.promises.readFile(sound), mimeType: 'audio/mpeg', customVocabulary: STT_HINTS, apiKey, wordTimes: true, timeoutMs: 90000, laneId: 'visit_capture' });
    const words = heard.timedWords.filter((word) => word.text && Number.isFinite(word.start));
    return { words, heard: words.length > 0 || !heard.text };
  } catch (err) {
    logger.warn(`[visit-capture] the talking could not be read: ${err.message}`);
    return { words: [], heard: false };
  }
}

/** The words under the picture they were said at: "Frame 3: this one is in the attic". */
function spokenLines(frames, words) {
  const said = new Map();
  for (const word of words) {
    const frame = frames.findLast((one) => one.at <= word.start) || frames[0];
    said.set(frame.number, [...(said.get(frame.number) || []), word.text]);
  }
  return [...said].map(([number, texts]) => `Frame ${number}: ${texts.join(' ')}`);
}

const forReading = async (input) => (await sharp(input).rotate().resize(READ_PX, READ_PX, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer()).toString('base64');

module.exports = { framesOf, pickFrames, wordsOf, spokenLines, forReading, MAX_FRAMES };
