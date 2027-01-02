/**
 * What is left of the 7-day dictation pilot (owner 2026-12-22, ended 2026-12-29): the purge of its private
 * S3 copies under `dictation-pilot/<ET date>/`. Nothing writes there any more. The last clips go about
 * 2027-01-05; once the folder is empty, delete this file and scheduler.js runDictationPilotPurge.
 */
const { etDateString, addETDays } = require('../utils/datetime-et');
const { listKeysUnder, deleteKeyList } = require('./dictation-score-storage');

const PILOT_PREFIX = 'dictation-pilot/';
const RETENTION_DAYS = 7;
// The purge runs hourly. Taking objects 12 hours early leaves half a day of failed runs inside 7 days.
const PURGE_AGE_MS = (RETENTION_DAYS * 24 - 12) * 3600000;
const PILOT_KEY_RE = /^dictation-pilot\/(\d{4}-\d{2}-\d{2})\/[a-z0-9-]+\.[a-z0-9]+$/;
const keyDate = (key) => PILOT_KEY_RE.exec(key)?.[1] || null;

/**
 * Deletes every pilot object about to reach 7 days. Runs hourly (scheduler.js runDictationPilotPurge).
 * Throws when S3 refuses any delete.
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

module.exports = { PILOT_PREFIX, deleteExpiredPilotClips };
