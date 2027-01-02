/**
 * The stored days one offer list reads, each read once (owner 2027-01-02 "Yes" to "Should I speed up all five").
 *
 * The customer route check and the driven-route offers each load the same technician-days to judge the same list, and each
 * day took about a dozen reads, one after another. Here the days a list needs are read together, one read per table, and
 * both passes get their day from it: the same rows, blocks, home sizes, told windows and start buffer as their own reads.
 *
 * For a LIST only, and only for the one request that made it. A hold, a save or a proof never passes `routeDays`: under its
 * locks it reads the day as it is then (arrival-route.js loadArrivalRouteContext reads for itself without one).
 */
const { dateOnlyString } = require('../../utils/date-only');
const { etDateString, addETDays } = require('../../utils/datetime-et');

// A page's whole range is read at once up to this many dates; a later date is read when a pass asks for it.
const MAX_DATES = 31;

const copies = (rows) => rows.map((row) => ({ ...row }));

// One set of dates, read together. Each kind of read starts when it is first asked for.
function readTogether(conn, dates, now) {
  const reads = new Map();
  const once = (key, read) => {
    if (!reads.has(key)) reads.set(key, read());
    return reads.get(key);
  };
  const stops = () => once('stops', async () => {
    const rows = await require('./arrival-route').routeStopsQuery(conn, { dates, includeClaimedReservations: true, markLiveHolds: true });
    return require('../property-sizing-sync').attachPropertySizing(conn, rows);
  });
  return {
    stops,
    blocks: () => once('blocks', () => require('./day-blocks').loadDayBlocks(conn, { dates, includeScheduleBlocks: true, includeReminders: true, keepInvalid: true })),
    toldStarts: () => once('toldStarts', async () => require('./told-window').toldStarts(conn, await stops(), now)),
    promiseFacts: () => once('promiseFacts', async () => {
      const ids = (await stops()).filter((row) => row.technician_id != null && row.customer_id != null).map((row) => row.id);
      return require('../auto-dispatch/told-visits').loadPromiseFacts(conn, ids, now);
    }),
  };
}

// The blocks loadDayBlocks gives one technician: their own and the shared ones, and only their own reminders.
function blocksFor(block, { technicianId, includeScheduleBlocks }) {
  const own = technicianId != null && block.technician_id != null && String(block.technician_id) === String(technicianId);
  if (block.source === 'calendar_reminder') return own;
  return includeScheduleBlocks && (own || technicianId == null || block.technician_id == null);
}

/**
 * @param {object} args  conn (never a transaction: its caller wants the day as it is then), now; start: begin the reads of
 *   dateFrom to dateTo now, while the page is still finding its free times (a page that will ask for driven-route hours)
 */
function createRouteDays({ conn, now = new Date(), start = false, dateFrom, dateTo }) {
  const readOf = new Map();
  const ramps = new Map();
  /** The dates the next pass asks for: those not read yet are read together when the first of them is needed. */
  const want = (dates) => {
    const missing = [...new Set(dates)].filter((date) => date && !readOf.has(date));
    if (!missing.length) return;
    const read = readTogether(conn, missing, now);
    for (const date of missing) readOf.set(date, read);
  };
  // The visit being placed, as it would be on each day: its home sizes are read for all of its days together.
  let unsized = null;
  const sizeTarget = (target) => {
    if (!unsized) {
      const rows = [];
      unsized = { rows, done: new Promise((resolve) => { setImmediate(resolve); }).then(() => {
        unsized = null;
        return require('../property-sizing-sync').attachPropertySizing(conn, rows);
      }) };
    }
    unsized.rows.push(target);
    return unsized.done;
  };
  const visits = new Map();
  const of = (date) => { want([date]); return readOf.get(date); };
  if (start) {
    const first = new Date(`${dateFrom}T12:00:00Z`);
    const dates = Array.from({ length: MAX_DATES }, (_, i) => etDateString(addETDays(first, i))).filter((date) => date <= dateTo);
    want(dates);
    const read = readOf.get(dates[0]);
    // A failed read is the pass's to answer when it asks for the day.
    for (const begin of read ? [read.blocks, read.toldStarts, read.promiseFacts] : []) begin().catch(() => {});
  }
  return {
    now,
    want,
    async stops(date, { includeClaimedReservations = false } = {}) {
      const rows = (await of(date).stops()).filter((row) => dateOnlyString(row.scheduled_date) === date && (includeClaimedReservations || row.live_hold));
      return copies(rows).map(({ live_hold: _liveHold, ...row }) => row);
    },
    async blocks(date, { technicianId = null, includeScheduleBlocks = true } = {}) {
      return copies((await of(date).blocks()).filter((block) => block.date === date && blocksFor(block, { technicianId, includeScheduleBlocks })));
    },
    sizeTarget,
    /** The stored visit being moved, read once: each day gets its own copy. */
    async visit(id, read) {
      if (!visits.has(id)) visits.set(id, Promise.resolve(read()));
      const row = await visits.get(id);
      return row && { ...row };
    },
    toldStarts: (date) => of(date).toldStarts(),
    promiseFacts: (date) => of(date).promiseFacts(),
    ramp(technicianId) {
      const key = String(technicianId);
      if (!ramps.has(key)) ramps.set(key, require('./tech-ramp').resolveTechRampMinutes(conn, technicianId));
      return ramps.get(key);
    },
  };
}

module.exports = { createRouteDays };
