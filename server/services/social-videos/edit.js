'use strict';
// Turns a queued clip into a finished video (GATE_SOCIAL_VIDEOS): hear every word with its time, cut the pauses, draw
// the headline, captions and logo. The words come from a paid listen (Gemini Transcribe, about a third of a cent a
// minute). One video at a time on a server; `runEdits` is called when a clip arrives.
//
// Every finished video is `held`: nothing here says a video is fit to post.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const db = require('../../models/db');
const logger = require('../logger');
const { socialVideosLive } = require('../../config/feature-gates');
const { STT_HINTS } = require('../../config/transcription-vocabulary');
const { transcribeGeminiClip } = require('../llm/gemini-transcribe');
const { downloadTo, uploadFrom, deleteObject } = require('../service-report/recap-transcode');
const { planCut } = require('./cut');
const { extractSound, joinParts, dress, coverOf } = require('./render');

// An edit this old died with its server (a deploy) and is taken up again, once.
const STALE = '15 minutes';
const MAX_ATTEMPTS = 2;
const NOT_MADE = 'The video could not be made';

// Said to the office as they stand; any other error is ours and stays in the log.
class EditProblem extends Error {}

async function claimNext(knex) {
  const { rows: [row] } = await knex.raw(`
    UPDATE social_videos SET status = 'editing', attempts = attempts + 1, updated_at = now()
    WHERE id = (
      SELECT id FROM social_videos
      WHERE attempts < ? AND (status = 'queued' OR (status = 'editing' AND updated_at < now() - ?::interval))
      ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED
    ) RETURNING *`, [MAX_ATTEMPTS, STALE]);
  return row;
}

async function hearWords(sound) {
  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  const heard = await transcribeGeminiClip({
    buffer: await fs.promises.readFile(sound), mimeType: 'audio/mpeg', customVocabulary: STT_HINTS, apiKey, wordTimes: true,
  });
  if (heard.status && heard.status !== 'completed') throw new Error(`transcription ${heard.status}`);
  // Words without times cannot be cut or captioned; they are a failed listen, not a silent clip.
  if (heard.text && !heard.timedWords.length) throw new Error('transcription came back without word times');
  if (!heard.timedWords.length) throw new EditProblem('Nobody talks in this clip');
  return heard.timedWords;
}

// Each stored file is named in `stored` before it is sent, so a failed edit can take back what it left.
async function makeVideo(row, dir, stored) {
  const file = (name) => path.join(dir, name);
  await downloadTo(row.clip_key, file('clip'));
  await extractSound(file('clip'), file('sound.mp3'));
  const { keep, words, seconds } = planCut(await hearWords(file('sound.mp3')));
  if (!words.length) throw new EditProblem('Nobody talks in this clip');
  await joinParts(file('clip'), keep, file('cut.mp4'));
  await dress(file('cut.mp4'), { words, headline: row.headline }, file('video.mp4'));
  await coverOf(file('video.mp4'), file('poster.jpg'));
  const base = row.clip_key.replace(/\.\w+$/, `-${row.attempts}`);
  const keys = { cut_key: `${base}-cut.mp4`, video_key: `${base}.mp4`, poster_key: `${base}.jpg` };
  stored.push(...Object.values(keys));
  await uploadFrom(keys.cut_key, file('cut.mp4'), 'video/mp4');
  await uploadFrom(keys.video_key, file('video.mp4'), 'video/mp4');
  await uploadFrom(keys.poster_key, file('poster.jpg'), 'image/jpeg');
  return { keys, words, seconds };
}

// Only this attempt may finish the row: it can have been taken off, or taken up again, meanwhile.
const finish = (knex, row, change) => knex('social_videos').where({ id: row.id, status: 'editing', attempts: row.attempts })
  .update({ ...change, updated_at: knex.fn.now() });

async function editOne(row, knex) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'social-edit-'));
  const stored = [];
  const takeBack = () => Promise.all(stored.map((key) => deleteObject(key).catch(() => {})));
  try {
    const { keys, words, seconds } = await makeVideo(row, dir, stored);
    const saved = await finish(knex, row, {
      ...keys, words: JSON.stringify(words), seconds, status: 'held', problems: JSON.stringify([{ text: 'Not checked for private details' }]),
    });
    if (!saved) await takeBack();
  } catch (err) {
    if (!(err instanceof EditProblem)) logger.error(`[social-videos] edit of ${row.id} failed: ${err.message}`);
    await takeBack();
    const text = err instanceof EditProblem ? err.message : NOT_MADE;
    await finish(knex, row, { status: 'failed', problems: JSON.stringify([{ text }]) });
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

// A video whose server died on its last try is done trying.
const giveUp = (knex) => knex('social_videos').where({ status: 'editing' }).where('attempts', '>=', MAX_ATTEMPTS)
  .whereRaw('updated_at < now() - ?::interval', [STALE])
  .update({ status: 'failed', problems: JSON.stringify([{ text: NOT_MADE }]), updated_at: knex.fn.now() });

async function editWaiting(knex) {
  await giveUp(knex);
  for (let row = await claimNext(knex); row; row = await claimNext(knex)) await editOne(row, knex);
}

let running = null;
let askedAgain = false;
// Edits every waiting clip, one at a time. A call while it runs makes it look once more before it ends.
function runEdits(knex = db) {
  if (!socialVideosLive()) return Promise.resolve();
  if (running) {
    askedAgain = true;
    return running;
  }
  running = editWaiting(knex)
    .catch((err) => logger.error(`[social-videos] edits stopped: ${err.message}`))
    .then(() => {
      running = null;
      if (!askedAgain) return undefined;
      askedAgain = false;
      return runEdits(knex);
    });
  return running;
}

module.exports = { runEdits };
