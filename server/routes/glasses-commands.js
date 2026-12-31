'use strict';

/**
 * /api/glasses — the four doors for an iPhone whose Waves Admin app is locked (owner 2026-12-21, GATE_GLASSES_COMMANDS,
 * off). Bearer = the glasses pass of that iPhone (services/glasses-pass.js), nothing else:
 *   POST /command  { id, words, at, visitId?, photoAt?, late? }  -> { say, ends, cardId?, cardHash?, keep?, again? }   what he said into the glasses
 *   POST /press    { cardId, cardHash }         -> { done, say }                       press twice = yes to that card
 *   POST /photo    ?visitId=&takenAt=  <JPEG>    -> { saved }                          a photo for his own open visit (GATE_GLASSES_PHOTOS)
 *   POST /here     { visitId? }                 -> { at, visit? }                      the visit he is at (glasses-here.js)
 * Order, before any body is read: switch off -> 404, dead or wrong pass -> 401 with the sentence to say, then the limit
 * for one pass. Contract: docs/public-route-contracts.md. The work is in services/glasses-commands.js.
 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const logger = require('../services/logger');
const { glassesCommandsLive, glassesPhotosLive, glassesLateCommandsLive } = require('../config/feature-gates');
const { noStore } = require('../middleware/no-store');
const GlassesPass = require('../services/glasses-pass');
const { readPlace } = require('../services/glasses-sos');
const Commands = require('../services/glasses-commands');
const Photos = require('../services/glasses-photos');
const { visitHere } = require('../services/glasses-here');
const { MAX_SERVICE_PHOTO_BYTES } = require('../services/service-photos');

const router = express.Router();
const WORDS_MAX = 1000;
const ANSWER_WITHIN_MS = 24000; // the phone waits 25 seconds
const HEARD_WITHIN_MS = 2 * 60 * 1000; // an older one runs only as a late one, by its own rules (glasses-late-words.js)
const LATE_WITHIN_MS = 7 * 24 * 60 * 60 * 1000;

// As the router matches it: any case, with or without a slash at the end.
const isPhoto = (req) => /^\/photo\/?$/i.test(req.path);
const isHere = (req) => /^\/here\/?$/i.test(req.path);
const glassesGate = (req, res, next) => ((isPhoto(req) ? glassesPhotosLive() : glassesCommandsLive()) ? next() : res.status(404).json({ error: 'Not found' }));

async function glassesPassAuth(req, res, next) {
  if (req.glassesPass) return next(); // checked before the body was read
  const header = req.headers.authorization || '';
  try {
    req.glassesPass = header.startsWith('Bearer ') ? await GlassesPass.holderOf(header.slice(7)) : null;
  } catch (err) {
    logger.error(`[glasses-commands] pass check failed (${err.code || err.name || 'error'})`);
    return res.status(503).json({ error: 'pass check unavailable', say: Commands.SAY.failed });
  }
  return req.glassesPass ? next() : res.status(401).json({ error: 'pass not valid', say: 'Commands are off. Open Waves on your phone and turn them on.' });
}

const glassesLimiter = rateLimit({ windowMs: 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false,
  // Photos count apart, and so does the question before each press, so a run of them never uses up his commands.
  keyGenerator: (req) => `glasses:${isPhoto(req) ? 'photo:' : ''}${isHere(req) ? 'here:' : ''}${req.glassesPass?.passId}`, message: { error: 'rate limit exceeded', say: Commands.SAY.failed } });

const after = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref(); });

const isText = (value, pattern) => typeof value === 'string' && pattern.test(value);
const isTime = (value) => isText(value, /^\d{4}-\d{2}-\d{2}T/) && !Number.isNaN(Date.parse(value));
const isId = (value) => isText(value, Commands.UUID_RE);

/** Within two minutes. One that had no signal may be as old as the pass can be, never from the future. */
const saidInTime = (at, lateFrom) => Number.isFinite(at) && at - Date.now() <= HEARD_WITHIN_MS && Date.now() - at <= (lateFrom ? LATE_WITHIN_MS : HEARD_WITHIN_MS);

/** The command in a request body, or why it is refused: { refused: [status, answer] }. */
function readCommand({ id, words, at, visitId, photoAt, late, place } = {}) {
  if (!isId(id) || (visitId != null && !isId(visitId))) return { refused: [400, { error: 'id and visitId must be UUIDs' }] };
  if (typeof words !== 'string' || !words.trim() || words.length > WORDS_MAX) return { refused: [400, { error: `words must be 1 to ${WORDS_MAX} characters` }] };
  const lateFrom = late === true ? at : null;
  // Switched off, a kept one is refused, also a young one: it is never taken for one said now.
  if ((late === true && !glassesLateCommandsLive()) || !saidInTime(at, lateFrom)) return { refused: [409, { error: 'too late', say: Commands.SAY.late }] };
  // Of no use = as if the phone had not said it.
  return { id: id.toLowerCase(), words: words.trim(), visitId: visitId?.toLowerCase(), lateFrom, photoAt: isTime(photoAt) ? photoAt : null, place: readPlace(place, at) };
}

async function command(req, res, next) {
  try {
    const { refused, ...said } = readCommand(req.body);
    if (refused) return res.status(refused[0]).json(refused[1]);
    const work = Commands.run(req.glassesPass, said);
    const deadline = after(ANSWER_WITHIN_MS);
    const done = await Promise.race([work, deadline]);
    // The answer is there and goes out; a slow or failed mark never holds it back.
    if (done && !res.destroyed) await Promise.race([Commands.willBeHeard(done).catch((err) => logger.warn(`[glasses-commands] not marked as heard (${err.code || err.name || 'error'})`)), deadline]);
    // `keep` tells the iPhone that it may keep the next one when there is no signal.
    if (!res.destroyed) res.json({ ...(done?.answer || { say: Commands.SAY.later, ends: 'phone' }), ...(glassesLateCommandsLive() ? { keep: true } : {}) });
    if (!done || res.destroyed) {
      void work.then(({ onPhone }) => Commands.tellPhone(req.glassesPass, said.id, onPhone)).catch((err) => logger.warn(`[glasses-commands] the phone was not told (${err.code || err.name || 'error'})`));
    }
    return undefined;
  } catch (err) { return next(err); }
}

async function press(req, res, next) {
  try {
    const { cardId, cardHash } = req.body || {};
    if (!isId(cardId) || !isText(cardHash, /^[0-9a-f]{64}$/)) return res.status(400).json({ error: 'cardId and cardHash are required' });
    return res.json(await Commands.press(req.glassesPass, { cardId: cardId.toLowerCase(), cardHash }));
  } catch (err) { return next(err); }
}

async function photo(req, res, next) {
  try {
    const { visitId, takenAt } = req.query;
    if (!isId(visitId) || !isTime(takenAt)) return res.status(400).json({ error: 'visitId and takenAt are required' });
    if (!Photos.isJpeg(req.body)) return res.status(400).json({ error: 'the body must be a JPEG' });
    const { refused, error } = await Photos.save(req.glassesPass, { visitId: visitId.toLowerCase(), takenAt, photo: req.body });
    return refused ? res.status(refused).json({ error }) : res.json({ saved: true });
  } catch (err) { return next(err); }
}

async function here(req, res, next) {
  try {
    const { visitId } = req.body || {};
    return res.json(await visitHere(req.glassesPass, isId(visitId) ? visitId.toLowerCase() : null));
  } catch (err) { return next(err); }
}

router.use(noStore, glassesGate);
router.post('/command', glassesPassAuth, command);
router.post('/press', glassesPassAuth, press);
router.post('/photo', glassesPassAuth, photo);
router.post('/here', glassesPassAuth, here);

function bodyError(err, req, res, next) {
  if (!(err?.status >= 400 && err.status < 500)) return next(err);
  return res.status(err.status).json({ error: err.type === 'entity.too.large' ? `body too large (max ${err.limit} bytes)` : 'the body could not be read' });
}

// Mounted by server/index.js on /api/glasses ahead of the global limiter (the switch) and of the global body parsers (the
// rest). Every body is read here, whatever type it says, so none reaches a larger parser: a photo as bytes, the rest as JSON.
const glassesDarkGuard = [noStore, glassesGate];
const readJson = express.json({ limit: '16kb', type: () => true });
const readPhoto = express.raw({ limit: MAX_SERVICE_PHOTO_BYTES, type: () => true });
const readBody = (req, res, next) => (isPhoto(req) ? readPhoto : readJson)(req, res, next);
const glassesPreParsers = [glassesPassAuth, glassesLimiter, readBody, bodyError];

module.exports = router;
module.exports.glassesDarkGuard = glassesDarkGuard;
module.exports.glassesPreParsers = glassesPreParsers;
