'use strict';

// Bait stations planned by AI before an install visit (GATE_STATION_AI_PLACEMENT, owner 2026-12-23 and 2026-12-24).
//
// Each run: read the answers that are back, then ask about new install visits. A home is asked about ONCE: its row is
// claimed before the paid call, a claimed row is never sent again, and any other visit there uses the answer already paid for. The call goes through Gemini's batch API (half price,
// back within minutes to hours), so a visit is picked up days ahead.
//
// An install visit is the first bait station visit of a program at a home with no station of that program, ever: installs
// are booked as the first recurring visit as often as on the setup service.
const db = require('../models/db');
const logger = require('./logger');
const MODELS = require('../config/models');
const llmCost = require('./llm-cost');
const { extractUsage } = require('./llm-dispatch-metrics');
const { geminiEnvelopeError } = require('./llm/call');
const { geminiBatchKey, submitGeminiBatch, readGeminiBatch } = require('./llm/gemini-batch');
const { resolveCompletionProfileForScheduledService } = require('./service-completion-profiles');
const { NON_CHARGEABLE_CLOSEOUT_OUTCOMES } = require('./visit-outcomes');
const { ARRANGED, HOME_LAT, HOME_LNG, NEVER_INSTALLS, homeKey } = require('./station-plan');
const { stationSheetProgramFor, stationFastCompleteEnabled } = require('./visit-station-facts');
const { stationProgramForProfile } = require('./termite-stations');
const { excludeHeld, rowIsHeld } = require('./visit-hold');
const { storedEstimateContainer } = require('./estimate-result-container');
const { resolveRestrictionCounty } = require('../config/irrigation-restrictions');
const { raiseAdminAlert } = require('./admin-alert-compose');
const NotificationService = require('./notification-service');
const { buildRead, readSpots, MAX_OUTPUT_TOKENS } = require('./station-placement-read');
const { saveStationPhoto } = require('./station-map-photo');
const { etDateString, addETDays, parseETDateTime, dateOnlyString, etParts } = require('../utils/datetime-et');

const TABLE = 'station_placement_plans';
const DAYS_AHEAD = 7;
const PER_RUN = 5;
const MONTH_CAP_CENTS = 100;
// The most one call can use: the photo and question measure about 2,000 tokens in, and maxOutputTokens stops the answer.
const MOST_INPUT_TOKENS = 6000;
const GIVE_UP_HOURS = 24;
const OPEN_HOURS = [7, 20];

const ONE_PER_VISIT = () => db.raw("(scheduled_service_id, program) WHERE status <> 'unused'");
// Judged as it writes: a plan a technician arranged or finished a moment ago is never written over.
const settle = (id, patch) => db(TABLE).where({ id }).whereNot('status', 'recorded').whereRaw('reason IS DISTINCT FROM ?', [ARRANGED]).update({ ...patch, updated_at: db.fn.now() });

// Rounded up to what the column holds, so many small calls never add up to more than the month shows.
const centsOf = (usage, rates) => Math.ceil((llmCost.costUsd('gemini', usage, rates) || 0) * 100 * 1000 - 1e-6) / 1000;

// What the call is sent with: the model, its prices now (kept on the row, so a later model or price change can't reprice a call
// that is out) and the most it can cost, all of its output billed at the dearer of the answer's and the thinking's rate.
// Null when there is no key or no known price: then nothing is sent.
async function termsOfCall() {
  if (!geminiBatchKey()) return null;
  const model = MODELS.GEMINI_STATION_PLACEMENT;
  const { map } = await llmCost.loadPrices();
  const rates = llmCost.batchRates(llmCost.priceFor(map, model));
  const most = Math.max(...['output_tokens', 'reasoning_tokens'].map((kind) => centsOf({ input_tokens: MOST_INPUT_TOKENS, [kind]: MAX_OUTPUT_TOKENS }, rates)));
  if (!(most > 0)) return null;
  return { most, rates: { model, input: rates.input, output: rates.output, reasoning: rates.reasoning, cacheRead: rates.cacheRead } };
}

// What the call cost, or null when its token counts are missing or do not add up to its own total: it then keeps the most.
function centsSpent(response, rates) {
  const usage = extractUsage('gemini', response);
  const total = response.usageMetadata?.totalTokenCount;
  const complete = usage.input_tokens > 0 && usage.output_tokens != null && total === usage.input_tokens + usage.output_tokens + (usage.reasoning_tokens || 0);
  return complete ? centsOf(usage, rates) : null;
}

// ── Which visits ──────────────────────────────────────────────────────────

// By the catalog service as well as the label: a visit can carry a label of its own. Which form it uses is settled by its profile.
const stationWork = (q) => q.whereRaw(`(concat_ws(' ', ss.service_type, ss.service_key_snapshot) ~* 'termite|rodent|bait'
  OR EXISTS (SELECT 1 FROM services s WHERE s.id = ss.service_id AND s.service_key ~* 'termite|rodent|bait'))`);

// Visits still to come: a visit on hold is off the route, so it is not one.
const openVisits = () => excludeHeld(db('scheduled_services as ss')
    .join('customers as c', 'c.id', 'ss.customer_id')
    .whereIn('ss.status', ['pending', 'confirmed'])
    .whereNull('c.deleted_at')
    .modify(stationWork)
    .select('ss.*', 'c.first_name', db.raw('COALESCE(ss.service_address_zip, c.zip) as zip'),
      db.raw(`${HOME_LAT} as home_lat`), db.raw(`${HOME_LNG} as home_lng`)), 'ss');
const upcomingVisits = (now) => openVisits()
  .whereBetween('ss.scheduled_date', [etDateString(now), etDateString(addETDays(now, DAYS_AHEAD))])
  .orderBy(['ss.scheduled_date', 'ss.created_at']);

/** The booked home as its map's centre, or null when it is not on the map. */
const homeOf = (visit) => homeKey(visit.home_lat, visit.home_lng);

// Strict: a failed read throws and the visit waits for the next run, never guessed at from its label.
const profileOf = (visit) => resolveCompletionProfileForScheduledService(visit, db, { strict: true });

const orderOf = (visit) => `${dateOnlyString(visit.scheduled_date)} ${visit.window_start || '99'} ${new Date(visit.created_at).toISOString()} ${visit.id}`;
const DONE_OR_UNDERWAY = ['completed', 'on_site', 'en_route'];

// A visit with a second form on it (pest and stations in one) keeps the full form, which has no plan to show: it is not asked
// about, but it does count as the home's install here.
async function isInstall(visit, program, now) {
  if (NEVER_INSTALLS.includes((await profileOf(visit)).serviceKey)) return false;
  if (await db('termite_stations').where({ customer_id: visit.customer_id, program }).first('id')) return false;
  const others = await db('scheduled_services as ss')
    .where('ss.customer_id', visit.customer_id)
    .whereNot('ss.id', visit.id)
    .where((q) => q.whereIn('ss.status', DONE_OR_UNDERWAY)
      .orWhere((ahead) => ahead.whereIn('ss.status', ['pending', 'confirmed']).where('ss.scheduled_date', '>=', etDateString(now))))
    // A visit closed without the work put nothing in.
    .whereNotExists(db('service_records as r').whereRaw("r.scheduled_service_id = ss.id AND r.structured_notes->>'visitOutcome' = ANY(?)", [[...NON_CHARGEABLE_CLOSEOUT_OUTCOMES]]))
    .modify(stationWork)
    .select('ss.*');
  for (const other of others.filter((row) => !rowIsHeld(row) || DONE_OR_UNDERWAY.includes(row.status))) {
    const profile = await profileOf(other);
    const first = DONE_OR_UNDERWAY.includes(other.status) || (!NEVER_INSTALLS.includes(profile.serviceKey) && orderOf(other) < orderOf(visit));
    if (first && stationProgramForProfile(profile) === program) return false;
  }
  return true;
}

// The row's visit while it is still the install the row was made for, else null.
async function installOf(row, now) {
  const visit = await openVisits().where('ss.id', row.scheduled_service_id).first();
  if (!visit || homeOf(visit) !== row.home || stationSheetProgramFor(await profileOf(visit)) !== row.program) return null;
  return await isInstall(visit, row.program, now) ? visit : null;
}

// The number of stations on the visit's estimate, or null: from the mapped result, else the program's own line.
const MAPPED = { termite: (r) => r?.tmBait?.sta, rodent: (r) => (r?.rodBait || r?.rodentBait)?.stations };
const LINES = { termite: /^termite_bait/, rodent: /^rodent_bait/ };
function countIn(node, program) {
  if (!node || typeof node !== 'object') return null;
  if (!Array.isArray(node) && LINES[program].test(String(node.service || '')) && Number(node.stations) > 0) return Number(node.stations);
  for (const child of Object.values(node)) {
    const found = countIn(child, program);
    if (found) return found;
  }
  return null;
}
async function quotedCount(visit, program) {
  // A later visit of a series can have its estimate only on the first one.
  const estimateId = visit.source_estimate_id || (visit.recurring_parent_id
    && (await db('scheduled_services').where({ id: visit.recurring_parent_id, customer_id: visit.customer_id }).first('source_estimate_id'))?.source_estimate_id);
  if (!estimateId) return null;
  const row = await db('estimates').where({ id: estimateId }).first('estimate_data', 'pricing_authority');
  // A repriced estimate keeps the old result beside the one that counts.
  const result = storedEstimateContainer(row?.estimate_data, { pricingAuthority: row?.pricing_authority }) || row?.estimate_data;
  return [result?.results, result].map((shape) => Number(MAPPED[program](shape))).find((n) => n > 0) || countIn(result, program);
}

// ── Telling the office ────────────────────────────────────────────────────

const REASONS = {
  roof_hidden: 'Trees hide the roof in the photo', shared_roof: 'The roof is shared with another home', off_the_map: 'The home does not fit the map picture',
  other_roof: 'The photo reading landed on another roof',
  too_many: 'The home needs more stations than a map holds',
  no_photo: 'There is no county photo of the home', no_room: 'There was no room for every station', month_cap: 'The $1 monthly limit is used up', not_ready: 'The AI service is not set up',
  no_time: 'The visit was booked too close to its start',
};
const noticeKey = (visitId, program) => `station-placement:${visitId}:${program}`;
async function raiseNotice(visit, program, { action, why, doneWhen }) {
  const name = String(visit.first_name || '').trim().slice(0, 14).trim() || 'Customer';
  return raiseAdminAlert('schedule', {
    area: 'Schedule', action: `${name}: ${action}`, why, severity: 'needs-you', who: 'person', doneWhen,
    link: `/admin/customers?customerId=${encodeURIComponent(visit.customer_id)}`,
    subject: { type: 'visit', id: String(visit.id) },
  }, { bell: true, dedupeKey: noticeKey(visit.id, program), dedupeOpenOnly: true, refreshOnDedupe: true, metadata: { customerId: visit.customer_id, scheduledServiceId: visit.id } });
}

// A notice is written on the plan's row with the plan, and cleared once the alert is saved: a failed one is tried next run.
async function sendNotices() {
  await each(await db(TABLE).whereNotNull('notice').select('*'), async (row) => {
    const visit = await openVisits().where('ss.id', row.scheduled_service_id).first();
    if (!visit || await raiseNotice(visit, row.program, row.notice)) await db(TABLE).where({ id: row.id }).update({ notice: null });
  });
}

// The notice no longer fits: the plan changed, or the visit is not the install any more.
const closeNotice = (row) => NotificationService._private.openToCloser(db('notifications').where({ recipient_type: 'admin' }), 'station-placement')
  .whereRaw("metadata->>'dedupeKey' = ?", [noticeKey(row.scheduled_service_id, row.program)])
  .update(NotificationService._private.doneColumns({ by: 'station-placement', resolution: 'The station plan changed', at: new Date(), keepExisting: true, conn: db }));

// Never a finished plan once the technician is on the way or the visit is done, whatever this run read a moment ago: the sheet
// has it then.
async function setAside(row) {
  const done = await db(TABLE).where({ id: row.id }).whereNot('status', 'recorded')
    .where((q) => q.whereNot('status', 'planned')
      .orWhereNotExists(db('scheduled_services as v').where('v.id', row.scheduled_service_id).whereIn('v.status', DONE_OR_UNDERWAY)))
    .update({ status: 'unused', notice: null, updated_at: db.fn.now() });
  if (done) await closeNotice(row);
}

const leftBlank = (row, reason, patch = {}) => settle(row.id, {
  status: 'blank', reason, ...patch,
  notice: JSON.stringify({
    action: `${row.program} station map is blank`, doneWhen: 'stations_placed',
    why: `${REASONS[reason] || 'The photo could not be read'}, so the technician places the stations on the install visit.`,
  }),
});

// ── Asking ────────────────────────────────────────────────────────────────

async function monthCents(now) {
  const monthStart = parseETDateTime(`${etDateString(now).slice(0, 7)}-01T00:00`);
  const { cents } = await db(TABLE).where('created_at', '>=', monthStart).sum({ cents: 'cost_cents' }).first();
  return Number(cents) || 0;
}

// The last half hour before the visit, or later: no answer would be back in time.
const startsSoon = (visit, now) => !!visit?.window_start && parseETDateTime(`${dateOnlyString(visit.scheduled_date)}T${visit.window_start.slice(0, 5)}`) - now <= 30 * 60 * 1000;

const daysOff = (visit, now) => dateOnlyString(visit.scheduled_date) > etDateString(addETDays(now, 1));

// The next run tries again while the visit is still days off; nothing was paid, and the run's next home gets the turn.
async function tryLater(row, visit, now, err) {
  logger.warn(`[station-placement] visit ${visit.id} not asked: ${err.message}`);
  if (daysOff(visit, now)) return db(TABLE).where({ id: row.id, status: 'claimed' }).del();
  return leftBlank(row, 'no_photo', { cost_cents: 0 });
}

/** True when a call went out. */
async function askAbout(visit, program, now) {
  // The worst this call can cost is booked while it is out, so the month can never pass the cap.
  const terms = await termsOfCall();
  if (!terms && daysOff(visit, now)) return false;
  const { most, rates } = terms || { most: 0, rates: null };
  const stops = { no_time: startsSoon(visit, now), month_cap: (await monthCents(now)) + most > MONTH_CAP_CENTS };
  const stop = Object.keys(stops).find((reason) => stops[reason]);
  const [row] = await db(TABLE).insert({
    scheduled_service_id: visit.id, program, home: homeOf(visit), status: 'claimed', cost_cents: most, rates: JSON.stringify(rates), quoted_count: await quotedCount(visit, program),
  }).onConflict(ONE_PER_VISIT()).ignore().returning('*');
  if (!row) return false;
  if (!terms) { await leftBlank(row, 'not_ready'); return false; }
  if (stop) { await leftBlank(row, stop, { cost_cents: 0 }); return false; }
  const county = resolveRestrictionCounty({ zip: visit.zip, city: visit.service_address_city });
  let read;
  let stands;
  try {
    read = !row.home ? null : await buildRead({ lat: Number(visit.home_lat), lng: Number(visit.home_lng), county });
    if (read) await saveStationPhoto(read.frame.photo, read.mapPhoto);
    // The photo can take a while: nothing is paid for a visit that was called off, moved or fitted meanwhile.
    stands = await installOf(row, now);
  } catch (err) { await tryLater(row, visit, now, err); return false; }
  if (!read) { await leftBlank(row, 'no_photo', { cost_cents: 0 }); return false; }
  if (!stands) { await settle(row.id, { status: 'unused', cost_cents: 0 }); return false; }
  try {
    const batchName = await submitGeminiBatch(rates.model, read.request, { name: 'station-placement', key: row.id });
    await settle(row.id, { status: 'submitted', batch_name: batchName, photo: JSON.stringify(read.frame) });
  } catch (err) {
    // Refused before any work = free, so it may be asked again. Anything else may have been billed: never sent twice.
    if (err.status >= 400 && err.status < 500) { await tryLater(row, visit, now, err); return false; }
    await leftBlank(row, 'no_answer');
  }
  return true;
}

// ── Reading the answers ───────────────────────────────────────────────────

// Null for an answer that was cut off, blocked or is not JSON.
const parsed = (response) => {
  if (geminiEnvelopeError(response, MAX_OUTPUT_TOKENS)) return null;
  try { return JSON.parse(response.candidates[0].content.parts.filter((p) => !p.thought).map((p) => p.text || '').join('')); } catch { return null; }
};

// The answer, or done: false while there is none. A read that fails is the same as no answer yet, so it still ends after a day.
async function answerOf(row) {
  // A claim whose run died after the call may have been billed: it keeps its cost and is not sent again.
  if (!row.batch_name) return { done: false };
  try {
    return await readGeminiBatch(row.batch_name, row.rates.model, { laneId: 'station_placement', policyLabel: 'station_placement' });
  } catch (err) {
    logger.warn(`[station-placement] answer not read: ${err.message}`);
    return { done: false };
  }
}

// An answer is waited for a day at most, and never into the last half hour before the visit: the office hears in time.
async function waitedEnough(row, now) {
  if (now - new Date(row.created_at) >= GIVE_UP_HOURS * 3600 * 1000) return true;
  const visit = await db('scheduled_services').where({ id: row.scheduled_service_id }).first('scheduled_date', 'window_start');
  return startsSoon(visit, now);
}

async function collect(row, now) {
  if (!row.answer) {
    const { done, response } = await answerOf(row);
    if (!done && !(await waitedEnough(row, now))) return;
    if (response) {
      const paid = { answer: JSON.stringify({ said: parsed(response) }), cost_cents: centsSpent(response, row.rates) ?? row.cost_cents };
      await settle(row.id, paid);
      Object.assign(row, { answer: JSON.parse(paid.answer) });
    }
  }
  // Moved, rebooked, on hold, called off or switched while the answer was out: it is kept for the home, and nobody is told.
  const visit = await installOf(row, now);
  if (visit) await publish(row, visit);
  else await setAside(row);
}

// One short line for the office (110 characters at most, or it is cut), or null when there is nothing to say.
function warningOf({ planned, quoted, gap, program }) {
  const over = quoted && planned > quoted;
  if (over && gap) return `${planned} stations planned, ${quoted} quoted, same price; ${gap.feet} ft on the ${gap.side} side has no soil and may need drilling.`;
  if (over) return `${planned} ${program} stations planned and ${quoted} quoted, so bring extra; the price does not change.`;
  return gap ? `There is no soil for ${gap.feet} ft on the ${gap.side} side, so a drilled station may be needed there.` : null;
}

async function publish(row, visit) {
  if (!row.answer) { await leftBlank(row, 'no_answer'); return; }
  const quoted = await quotedCount(visit, row.program);
  const { spots, gap, blank } = readSpots(row.answer.said, { frame: row.photo, program: row.program, quoted });
  if (blank) { await leftBlank(row, blank, { spots: null, quoted_count: quoted }); return; }
  const why = warningOf({ planned: spots.length, quoted, gap, program: row.program });
  const notice = why && JSON.stringify({ action: quoted && spots.length > quoted ? 'more stations than quoted' : 'wide gap between stations', why, doneWhen: 'install_finished' });
  await settle(row.id, { status: 'planned', reason: null, spots: JSON.stringify(spots), quoted_count: quoted, notice });
  if (!notice) await closeNotice(row);
}

const canAsk = async (now) => {
  const terms = await termsOfCall();
  return !!terms && (await monthCents(now)) + terms.most <= MONTH_CAP_CENTS;
};

/** Sets aside the plans of open visits that are not the install they were made for: another home, program or earlier visit, on hold, or stations already in. */
async function setAsideWrong(now) {
  const rows = await db(`${TABLE} as p`).join('scheduled_services as ss', 'ss.id', 'p.scheduled_service_id')
    .whereIn('p.status', ['planned', 'blank']).whereIn('ss.status', ['pending', 'confirmed']).select('p.*');
  await each(rows, async (row) => { if (!(await installOf(row, now))) await setAside(row); });
}

/** Whether the visit has its row already. A new quoted number places the stations again, unless the technician arranged them; one left blank by the month's limit, a missing key or price, or a start too near is asked about once it can be. */
async function hasRow(visit, program, now) {
  const own = await db(TABLE).where({ scheduled_service_id: visit.id, program }).whereNot('status', 'unused').first();
  const canNow = own?.reason === 'no_time' ? !startsSoon(visit, now) : ['month_cap', 'not_ready'].includes(own?.reason) && await canAsk(now);
  if (canNow) {
    await setAside(own);
    return false;
  }
  if (own?.answer && own.reason !== ARRANGED && ['planned', 'blank'].includes(own.status) && own.quoted_count !== await quotedCount(visit, program)) await publish(own, visit);
  return !!own;
}

/** Uses the answer already paid for at this home, whichever visit or program it was asked for. False when none was. */
async function usePaidAnswer(visit, program, now) {
  const home = homeOf(visit);
  const paid = home && await db(TABLE).where({ home }).where('cost_cents', '>', 0).orderBy('created_at', 'desc').first();
  if (!paid) return false;
  // Still out: this visit gets its copy once it is back, unless it is about to start (askAbout then leaves it blank, unpaid).
  if (['claimed', 'submitted'].includes(paid.status)) return !startsSoon(visit, now);
  const [copy] = await db(TABLE).insert({
    scheduled_service_id: visit.id, program, home, status: 'submitted', photo: JSON.stringify(paid.photo), answer: paid.answer && JSON.stringify(paid.answer), quoted_count: null,
  }).onConflict(ONE_PER_VISIT()).ignore().returning('*');
  if (copy) await publish(copy, visit);
  return true;
}

// One home's trouble never stops the others.
async function each(items, work) {
  for (const item of items) {
    try { await work(item); } catch (err) { logger.warn(`[station-placement] ${err.message}`); }
  }
}

async function runStationPlacement(now = new Date()) {
  const { hour } = etParts(now);
  if (hour < OPEN_HOURS[0] || hour >= OPEN_HOURS[1]) return { skipped: true };
  await each(await db(TABLE).whereIn('status', ['claimed', 'submitted']).select('*'), (row) => collect(row, now));
  await setAsideWrong(now);
  // The sheet shows its map only to staff who have it on: with nobody, a plan would be paid for and never seen.
  const mapIsOn = await db('user_feature_flags').where({ flag_key: 'station-map-v1', enabled: true }).first('user_id');
  let asked = 0;
  await each(mapIsOn ? await upcomingVisits(now) : [], async (visit) => {
    if (asked >= PER_RUN) return;
    const profile = await profileOf(visit);
    // Nothing is paid for while the sheet that shows a plan is off.
    const program = stationFastCompleteEnabled(profile) && stationSheetProgramFor(profile);
    if (!LINES[program] || await hasRow(visit, program, now) || !(await isInstall(visit, program, now)) || await usePaidAnswer(visit, program, now)) return;
    if (await askAbout(visit, program, now)) asked += 1;
  });
  await sendNotices();
  return { asked };
}

module.exports = { runStationPlacement, quotedCount };
