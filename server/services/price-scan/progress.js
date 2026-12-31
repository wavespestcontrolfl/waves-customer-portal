// A daily price check a release cuts short carries on where it stopped. It reads store pages for over an hour, and on a busy
// day the server restarts several times an hour (2026-12-30: cut short twice by 7:40), so a run that starts over never ends.
// Each product is saved as soon as its stores answered; the next run of the same day reads only the rest.
const crypto = require('crypto');
const logger = require('../logger');
const { etDateString } = require('../../utils/datetime-et');

const TABLE = 'price_scan_progress';
const MAX_TRIES = 3; // a day, for a product a store failed on

// The question asked. A saved price or a store link changed since then is another question, so it is read again. A store
// login is never part of it.
const keyOf = ({ product, vendors }) => crypto.createHash('sha256')
  .update(JSON.stringify([product, (vendors || []).map(({ vendor_id: id, url }) => [id, url])])).digest('hex');

// The page's own text is only needed while it is being matched, and is long.
const withoutText = (key, value) => (key === 'text' ? undefined : value);

async function loadDay(conn, day) {
  try {
    await conn(TABLE).where('day', '<', day).del();
    const rows = await conn(TABLE).where({ day }).select('key', 'scan');
    return new Map(rows.map(({ key, scan }) => [key, scan]));
  } catch (err) {
    logger.error(`[price-scan] what today's check already read could not be loaded: ${err.message}`);
    return new Map();
  }
}

async function save(conn, day, spec, scan) {
  try {
    await conn(TABLE).insert({ day, key: keyOf(spec), scan: JSON.stringify(scan, withoutText) }).onConflict(['day', 'key']).merge(['scan']);
  } catch (err) {
    logger.error(`[price-scan] a product that was read could not be saved: ${err.message}`);
  }
}

// Every store answered, or one of them failed each time it was tried. A store that is down all day cannot hold up the rest.
const isDone = (scan, isFailed) => Boolean(scan) && (scan.tries >= MAX_TRIES || !(scan.skipped || []).some(isFailed));

/**
 * Runs scanMany for the products not read yet that day, then the ones a store failed on. The answer holds them all, in the
 * order asked. `isFailed`: whether a store's skip means it could not be read. `isStopping`: nothing read from then on is kept.
 */
async function scanTheRest(specs, { scanMany, conn, day: at, isFailed, isStopping, scanOptions }) {
  const day = etDateString(at);
  const read = await loadDay(conn, day);
  const triesOf = (spec) => read.get(keyOf(spec))?.tries || 0;
  const rest = specs.filter((spec) => !isDone(read.get(keyOf(spec)), isFailed)).sort((a, b) => triesOf(a) - triesOf(b));
  if (rest.length < specs.length) logger.info(`[price-scan] carrying on: ${specs.length - rest.length} of ${specs.length} products were read earlier today`);
  const onResult = async (spec, { scan }) => { if (scan && !isStopping()) await save(conn, day, spec, { ...scan, tries: triesOf(spec) + 1 }); };
  const fresh = rest.length ? await scanMany(rest, { ...scanOptions, onResult }) : [];
  const now = new Map(rest.map((spec, i) => [spec, fresh[i]]));
  return specs.map((spec) => (now.has(spec) ? now.get(spec) : { product: spec.product, scan: read.get(keyOf(spec)) })).filter(Boolean);
}

module.exports = { scanTheRest, TABLE, MAX_TRIES };
