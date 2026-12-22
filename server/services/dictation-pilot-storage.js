/**
 * 7-day admin-only dictation pilot (owner 2026-12-22, "7 day pilot"): private S3 copies of
 * real dictation clips plus the words before and after human edits, for the offline
 * OpenAI vs Gemini replay.
 *
 * Captures nothing unless GATE_DICTATION_PILOT_CAPTURE holds a date that has not passed AND the
 * caller is an admin login. Everything sits under `dictation-pilot/<ET date>/`, AES256, 7 days.
 * No customer, visit or staff id is stored. Card numbers, phone numbers, emails and private links
 * (pay, reschedule, estimate ...) are taken out of every text field, and a clip whose words held one
 * is stored without its audio.
 * No DB tables, no public URLs; words never reach the logs.
 */
const crypto = require('crypto');
const { PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const config = require('../config');
const featureGates = require('../config/feature-gates');
const logger = require('./logger');
const { scrubPansDetailed, CARD_CONTEXT_RE, CVV_KEYWORD } = require('../utils/pan-scrub');
const { redactContact } = require('../utils/redact-contact');
const { redactString, newState } = require('../utils/signed-link-redaction');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { DICTATION_AUDIO_TYPES } = require('./dictation-upload');
const {
  defaultS3, resolveBucket, storageError, listKeysUnder, deleteKeyList, streamToBuffer,
} = require('./dictation-score-storage');

const PILOT_PREFIX = 'dictation-pilot/';
const RETENTION_DAYS = 7;
// The purge runs hourly. Taking objects 12 hours early leaves half a day of failed runs inside 7 days.
const PURGE_AGE_MS = (RETENTION_DAYS * 24 - 12) * 3600000;
const MAX_TEXT_CHARS = 20000;
const MAX_EDIT_PAIRS = 20;
const MAX_CLIPS_PER_EDIT = 50;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ET_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PILOT_KEY_RE = /^dictation-pilot\/(\d{4}-\d{2}-\d{2})\/[a-z0-9-]+\.[a-z0-9]+$/;
const ALLOWED_EXTS = new Set([...DICTATION_AUDIO_TYPES.values()].map((name) => name.split('.').pop()));
const EDIT_SURFACES = new Set(['sms', 'visit_note']);
const EDIT_ACTIONS = new Set(['submitted', 'discarded']);

// What a person SAYS, which the shared contact redactor (written forms) does not know: digits one at a
// time or in groups with pauses ("941, 555, 0100", "nine four one five five five ..."), a 7-digit local
// number, and "name at gmail dot com" or "name at gmail.com".
const SAID_NUMBER_RE = /\b(?:zero|oh|one|two|three|four|five|six|seven|eight|nine|\d{1,7})(?:[\s,.()-]+(?:(?:um+|uh+|then|and|dash)[\s,.-]+)?(?:zero|oh|one|two|three|four|five|six|seven|eight|nine|\d{1,7}))*\b/gi;
const SAID_EMAIL_RE = /\b[\w.+-]+(?:\s+at\s+[\w-]+(?:\s+dot\s+|\.(?:\s(?=com\b))?)|\s*@\s*[\w-]+(?:\s+dot\s+|\s*\.\s*))[a-z]{2,}\b/gi;
const LOCAL_PHONE_RE = /(?<!\d[,.]?)\b(?:\d{3}[\s.,/-]+)?\d{3}[\s.,/-]*\d{4}\b/g;
function maskSaidNumber(run) {
  const parts = run.match(/[a-z]+|\d+/gi).filter((p) => !FILLER_RE.test(p)).map((p) => (/\d/.test(p) ? p : '0'));
  const digits = parts.join('').length;
  // Seven digits count when they split 3 + 4 the way a local number is said ("555 zero one zero zero").
  const splits = parts.reduce((sums, p) => [...sums, (sums.at(-1) || 0) + p.length], []);
  const isPhone = digits >= 10 || (digits === 7 && splits.includes(3)) || (digits > 7 && parts.every((p) => p.length === 1));
  return isPhone ? '[redacted-phone]' : run;
}

// Every screen below knows plain digits, hyphens and spaces only: full-width digits (NFKC), dash look-alikes,
// odd spaces and invisible characters inside a number would hide it.
const plainCharacters = (text) => String(text || '').normalize('NFKC')
  .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, '').replace(/[\p{Pd}\u2212]/gu, '-').replace(/\p{Zs}/gu, ' ');

// Fail closed where the card scrubber needs a clean run. The whole text goes, not one span, on: any number in
// words that talk about a card or its code; 13+ digits in any grouping with only filler words between; or 15+
// digits said singly or in groups of 4 or more with at most 3 words between. Spoken tens count as two digits.
// Away from card talk, dates, clock times and 1,200 do not count.
const CARD_WORDS_RE = new RegExp(`${CARD_CONTEXT_RE.source}|\\b(?:${CVV_KEYWORD}|security\\s+code|digits?\\s+(?:code\\s+)?on\\s+(?:the|my|her|his|their)\\s+back)`, 'i');
const NOT_CARD_DIGITS_RE = /\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b|\b\d{1,2}:\d{2}\b|\b\d{1,3}(?:,\d{3})+\b/g;
const ONE_DIGIT_RE = /^(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)$/i;
const TWO_DIGIT_RE = /^(?:ten|eleven|twelve|(?:thir|four|fif|six|seven|eigh|nine)teen|(?:twen|thir|for|fif|six|seven|eigh|nine)ty|hundred|double|triple)$/i;
const FILLER_RE = /^(?:then|and|um+|uh+|ah|erm|okay|ok|so|dash|space|slash|next|again|after|that)$/i;
function digitsSaid(word) {
  if (/^\d+$/.test(word)) return word.length;
  if (TWO_DIGIT_RE.test(word)) return 2;
  return ONE_DIGIT_RE.test(word) ? 1 : 0;
}
function longestDigitRun(sizes, maxGap) {
  let [run, gap, longest] = [0, 0, 0];
  for (const n of sizes) {
    gap = n ? 0 : gap + 1;
    run = gap > maxGap ? 0 : run + n;
    longest = Math.max(longest, run);
  }
  return longest;
}
const numberWords = (text) => text.replace(NOT_CARD_DIGITS_RE, ' x ').match(/[a-z]+|\d+/gi) || [];
const unbrokenDigits = (words) => longestDigitRun(words.filter((w) => !FILLER_RE.test(w)).map(digitsSaid), 0);
function looksLikeCardReadback(text) {
  const words = numberWords(text);
  const sizes = words.map(digitsSaid);
  const anyNumber = (text.match(/[a-z]+|\d+/gi) || []).some(digitsSaid);
  return (anyNumber && CARD_WORDS_RE.test(text.replace(/-/g, ' ')))
    || unbrokenDigits(words) >= 13
    || longestDigitRun(sizes.map((n) => (n === 1 || n >= 4 ? n : 0)), 3) >= 15;
}

/** Every word this pilot keeps or compares goes through here: links first, while their digits are still whole. */
function cleanPilotText(text) {
  const links = newState();
  const { text: noCards, count } = scrubPansDetailed(redactString(plainCharacters(text), links));
  if (looksLikeCardReadback(noCards)) return { text: '[removed: possible card number]', cards: count + 1, contacts: false };
  const clean = redactContact(noCards).replace(SAID_NUMBER_RE, maskSaidNumber)
    .replace(LOCAL_PHONE_RE, '[redacted-phone]').replace(SAID_EMAIL_RE, '[redacted-email]');
  // Half a card number (the rest in the next clip) or a phone form no rule above knows.
  if (unbrokenDigits(numberWords(clean)) >= 7) return { text: '[removed: long number]', cards: count, contacts: true };
  return { text: clean, cards: count, contacts: links.links + links.privateLinks > 0 || clean !== noCards };
}

// The recording would still speak what the text no longer shows, so it is not kept. The transcriber masks
// cards before we see the words, so its own count (`panCount`) is the main card signal.
function audioWithheldFor(panCount, texts) {
  if (Number(panCount) > 0 || texts.some((t) => t.cards > 0)) return 'card_number';
  return texts.some((t) => t.contacts) ? 'contact_or_link' : null;
}
const countOrZero = (v) => (Number.isInteger(v) && v >= 0 && v <= MAX_TEXT_CHARS ? v : 0);

function requireEtDate(value) {
  if (!ET_DATE_RE.test(String(value || ''))) throw storageError(400, 'Invalid pilot date');
  return value;
}

function requireClipId(value) {
  const id = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!UUID_RE.test(id)) throw storageError(400, 'Invalid pilot clip id');
  return id;
}

function requireText(value) {
  if (typeof value !== 'string' || value.length > MAX_TEXT_CHARS) throw storageError(400, 'Invalid pilot text');
  return cleanPilotText(value).text;
}

function putPrivate({ s3, bucket }, Key, Body, ContentType) {
  return s3.send(new PutObjectCommand({
    Bucket: bucket, Key, Body, ContentType, CacheControl: 'no-store', ServerSideEncryption: 'AES256',
  }));
}

const putJson = (store, key, value) => putPrivate(store, key, Buffer.from(JSON.stringify(value)), 'application/json');
const storeFrom = (deps) => ({ s3: deps.s3 || defaultS3(), bucket: resolveBucket(deps.bucket) });

function clipLabels(input) {
  return {
    surface: input.surface || null,
    channel: input.channel || null,
    context: input.context || null,
    captureMeta: String(input.captureMeta || '').trim(),
    promptChars: countOrZero(input.promptChars),
    bankSize: countOrZero(input.bankSize),
    cleaned: input.cleaned === true,
    empty: input.empty === true,
  };
}

async function savePilotClip(input, deps = {}) {
  const clipId = requireClipId(input.clipId);
  const etDate = requireEtDate(input.etDate || etDateString());
  const ext = String(input.ext).toLowerCase();
  if (!ALLOWED_EXTS.has(ext)) throw storageError(415, 'Unsupported clip extension');
  if (!Buffer.isBuffer(input.buffer) || !input.buffer.length) throw storageError(400, 'Empty clip audio');
  const heard = cleanPilotText(input.heard);
  const formatted = cleanPilotText(input.formattedText);
  const audioWithheld = audioWithheldFor(input.panCount, [heard, formatted]);
  const base = `${PILOT_PREFIX}${etDate}/${clipId}`;
  const meta = {
    clipId,
    etDate,
    audioKey: audioWithheld ? null : `${base}.${ext}`,
    audioWithheld,
    mimeType: input.mimeType,
    bytes: input.buffer.length,
    durationSeconds: Number(input.durationSeconds) || 0,
    ...clipLabels(input),
    heard: heard.text,
    formattedText: formatted.text,
    recordedAt: new Date().toISOString(),
  };
  const store = storeFrom(deps);
  if (meta.audioKey) await putPrivate(store, meta.audioKey, input.buffer, meta.mimeType);
  await putJson(store, `${base}.json`, meta);
  return meta;
}

/**
 * The one capture door for both dictation routes. Returns the route's own answer, plus the
 * `pilotClipId` its edits are tied to when this clip is captured (admin login, gate on, bucket
 * set). Never throws and never waits for S3.
 */
function withPilotClip(req, payload, clip, deps = {}) {
  try {
    if (req?.techRole !== 'admin' || featureGates.dictationPilotCaptureLive?.() !== true) return payload;
    if (!(deps.bucket || config.s3?.bucket)) return payload;
    const pilotClipId = crypto.randomUUID();
    const warn = (err) => logger.warn(`[dictation-pilot] clip save failed id=${pilotClipId} code=${err?.name || err?.code || 'error'}`);
    savePilotClip({
      ...clip, clipId: pilotClipId, buffer: req.file.buffer, formattedText: payload.text, cleaned: payload.cleaned, empty: !payload.text,
    }, deps).catch(warn);
    return { ...payload, pilotClipId };
  } catch {
    return payload;
  }
}

function validateEditPairs(pairs) {
  if (!Array.isArray(pairs) || pairs.length > MAX_EDIT_PAIRS) throw storageError(400, 'Invalid pilot edit pairs');
  return pairs.map((p) => ({ before: requireText(p?.before), after: requireText(p?.after) }));
}

async function savePilotEdit(input, deps = {}) {
  const { clipIds, surface, action } = input || {};
  if (!Array.isArray(clipIds) || !clipIds.length || clipIds.length > MAX_CLIPS_PER_EDIT) throw storageError(400, 'Invalid pilot clip ids');
  if (!EDIT_SURFACES.has(surface)) throw storageError(400, 'Invalid pilot surface');
  if (!EDIT_ACTIONS.has(action)) throw storageError(400, 'Invalid pilot action');
  const etDate = requireEtDate(input.etDate || etDateString());
  const editId = crypto.randomUUID();
  const edit = {
    editId,
    etDate,
    clipIds: [...new Set(clipIds.map(requireClipId))],
    surface,
    action,
    editPairs: validateEditPairs(input.editPairs),
    finalText: requireText(input.finalText),
    editDistance: Number.isInteger(input.editDistance) ? countOrZero(input.editDistance) : null,
    tidyCount: countOrZero(input.tidyCount),
    undoCount: countOrZero(input.undoCount),
    rawCount: countOrZero(input.rawCount),
    retryCount: countOrZero(input.retryCount),
    clips: countOrZero(input.clips),
    recordedAt: new Date().toISOString(),
  };
  await putJson(storeFrom(deps), `${PILOT_PREFIX}${etDate}/edit-${editId}.json`, edit);
  return edit;
}

const keyDate = (key) => PILOT_KEY_RE.exec(key)?.[1] || null;

async function listPilotObjects({ sinceEtDate, untilEtDate }, deps = {}) {
  const since = requireEtDate(sinceEtDate);
  const until = requireEtDate(untilEtDate);
  const items = await listKeysUnder(PILOT_PREFIX, deps);
  return items.filter(({ Key }) => {
    const date = keyDate(Key);
    return date !== null && date >= since && date <= until;
  });
}

async function loadPilotAudio(key, deps = {}) {
  if (typeof key !== 'string' || !PILOT_KEY_RE.test(key)) throw storageError(400, 'Invalid pilot storage key');
  const { s3, bucket } = storeFrom(deps);
  const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  return streamToBuffer(res.Body);
}

const loadPilotJson = async (key, deps = {}) => JSON.parse((await loadPilotAudio(key, deps)).toString('utf8'));

/**
 * Deletes every pilot object about to reach 7 days. Runs hourly whatever the gate says
 * (scheduler.js runDictationPilotPurge). Throws when S3 refuses any delete.
 */
async function deleteExpiredPilotClips({ now = new Date(), dryRun = false } = {}, deps = {}) {
  const cutoffMs = now.getTime() - PURGE_AGE_MS;
  const oldestDate = etDateString(addETDays(now, -RETENTION_DAYS));
  const items = await listKeysUnder(PILOT_PREFIX, deps);
  const expired = items.filter(({ Key, LastModified }) => {
    const date = keyDate(Key);
    return (date !== null && date < oldestDate) || (LastModified && new Date(LastModified).getTime() <= cutoffMs);
  }).map(({ Key }) => Key);
  return { scanned: items.length, expired: expired.length, deleted: dryRun ? 0 : await deleteKeyList(expired, deps) };
}

module.exports = {
  PILOT_PREFIX,
  cleanPilotText,
  savePilotClip,
  withPilotClip,
  savePilotEdit,
  listPilotObjects,
  loadPilotAudio,
  loadPilotJson,
  deleteExpiredPilotClips,
};
