'use strict';

// Bait stations planned by AI before an install visit (GATE_STATION_AI_PLACEMENT, owner 2026-12-23 and 2026-12-24).
//
// Each run: read the answers that are back, then ask about new install visits. A home is asked about ONCE: its row is
// claimed before the paid call and a claimed row is never sent again. The call goes through Gemini's batch API (half price,
// back within minutes to hours), so a visit is picked up days ahead.
//
// An install visit is the first bait station visit of a program at a home with no station of that program, ever: installs
// are booked as the first recurring visit as often as on the setup service.
const db = require('../models/db');
const logger = require('./logger');
const MODELS = require('../config/models');
const llmCost = require('./llm-cost');
const { extractUsage } = require('./llm-dispatch-metrics');
const { geminiBatchKey, submitGeminiBatch, readGeminiBatch } = require('./llm/gemini-batch');
const { resolveCompletionProfileForScheduledService } = require('./service-completion-profiles');
const { stationSheetProgramFor } = require('./visit-station-facts');
const { stationProgramForProfile } = require('./termite-stations');
const { stampedDivergesSql } = require('./stamped-address');
const { resolveRestrictionCounty } = require('../config/irrigation-restrictions');
const { raiseAdminAlert } = require('./admin-alert-compose');
const { buildRead, readSpots, MAX_OUTPUT_TOKENS } = require('./station-placement-read');
const { saveStationPhoto } = require('./station-map-photo');
const { etDateString, addETDays, parseETDateTime, dateOnlyString, etParts } = require('../utils/datetime-et');

const TABLE = 'station_placement_plans';
const DAYS_AHEAD = 7;
const PER_RUN = 5;
const MONTH_CAP_CENTS = 100;
const BATCH_PRICE = 0.5;
// The most one call can use: the photo and question measure about 2,000 tokens in, and maxOutputTokens stops the answer.
const MOST_TOKENS = Object.freeze({ input_tokens: 6000, output_tokens: MAX_OUTPUT_TOKENS });
const GIVE_UP_HOURS = 24;
const OPEN_HOURS = [7, 20];

const settle = (id, patch) => db(TABLE).where({ id }).update({ ...patch, updated_at: db.fn.now() });

// Cents for the tokens of one call at the model's price today, or null when that is not known.
async function centsFor(usage) {
  const { map } = await llmCost.loadPrices();
  const usd = usage.input_tokens == null ? null : llmCost.costUsd('gemini', usage, llmCost.priceFor(map, MODELS.GEMINI_STATION_PLACEMENT));
  return usd > 0 ? usd * 100 * BATCH_PRICE : null;
}

// ── Which visits ──────────────────────────────────────────────────────────

const stationWork = (q) => q.whereRaw("ss.service_type ~* 'termite|rodent|bait'");

async function upcomingVisits(now) {
  return db('scheduled_services as ss')
    .join('customers as c', 'c.id', 'ss.customer_id')
    .whereIn('ss.status', ['pending', 'confirmed'])
    .whereBetween('ss.scheduled_date', [etDateString(now), etDateString(addETDays(now, DAYS_AHEAD))])
    .whereNull('c.deleted_at')
    .modify(stationWork)
    .orderBy(['ss.scheduled_date', 'ss.created_at'])
    .select('ss.*', 'c.first_name', db.raw('COALESCE(ss.service_address_zip, c.zip) as zip'),
      // The booked home, by the visit map's own rule (admin-dispatch.js property-map).
      db.raw(`COALESCE(ss.lat, CASE WHEN NOT ${stampedDivergesSql('ss', 'c')} THEN c.latitude END) as home_lat`),
      db.raw(`COALESCE(ss.lng, CASE WHEN NOT ${stampedDivergesSql('ss', 'c')} THEN c.longitude END) as home_lng`));
}

const profileOf = (visit) => resolveCompletionProfileForScheduledService(visit, db);

const orderOf = (visit) => `${dateOnlyString(visit.scheduled_date)} ${new Date(visit.created_at).toISOString()} ${visit.id}`;
const DONE_OR_UNDERWAY = ['completed', 'on_site', 'en_route'];

const isPlanned = (visit, program) => db(TABLE).where({ scheduled_service_id: visit.id, program }).first('id');

// A visit with a second form on it (pest and stations in one) keeps the full form, which has no plan to show: it is not asked
// about, but it does count as the home's install here.
async function isInstall(visit, program, now) {
  if (await db('termite_stations').where({ customer_id: visit.customer_id, program }).first('id')) return false;
  const others = await db('scheduled_services as ss')
    .where('ss.customer_id', visit.customer_id)
    .whereNot('ss.id', visit.id)
    .where((q) => q.whereIn('ss.status', DONE_OR_UNDERWAY)
      .orWhere((ahead) => ahead.whereIn('ss.status', ['pending', 'confirmed']).where('ss.scheduled_date', '>=', etDateString(now))))
    .modify(stationWork)
    .select('ss.*');
  for (const other of others) {
    const first = DONE_OR_UNDERWAY.includes(other.status) || orderOf(other) < orderOf(visit);
    if (first && stationProgramForProfile(await profileOf(other)) === program) return false;
  }
  return true;
}

// The number of stations on the visit's estimate, or null. Every saved estimate shape keeps it on the program's own line.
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
  if (!visit.source_estimate_id) return null;
  const row = await db('estimates').where({ id: visit.source_estimate_id }).first('estimate_data');
  try {
    return countIn(typeof row?.estimate_data === 'string' ? JSON.parse(row.estimate_data) : row?.estimate_data, program);
  } catch { return null; }
}

// ── Telling the office ────────────────────────────────────────────────────

const REASONS = {
  roof_hidden: 'Trees hide the roof in the photo', shared_roof: 'The roof is shared with another home', off_the_map: 'The home does not fit the map picture',
  no_photo: 'There is no county photo of the home', no_room: 'There was no room for every station', month_cap: 'The $1 monthly limit is used up',
};
async function tellOffice(visit, program, action, why, doneWhen) {
  // A visit called off while the answer was out needs nobody.
  if (!visit || !['pending', 'confirmed'].includes(visit.status)) return;
  const name = String(visit.first_name || '').trim().slice(0, 14).trim() || 'Customer';
  await raiseAdminAlert('schedule', {
    area: 'Schedule', action: `${name}: ${action}`, why, severity: 'needs-you', who: 'person', doneWhen,
    link: `/admin/customers?customerId=${encodeURIComponent(visit.customer_id)}`,
    subject: { type: 'visit', id: String(visit.id) },
  }, { bell: true, dedupeKey: `station-placement:${visit.id}:${program}`, metadata: { customerId: visit.customer_id, scheduledServiceId: visit.id } });
}
const leftBlank = async (row, visit, reason, patch = {}) => {
  await settle(row.id, { status: 'blank', reason, ...patch });
  await tellOffice(visit, row.program, `${row.program} station map is blank`,
    `${REASONS[reason] || 'The photo could not be read'}, so the technician places the stations on the install visit.`, 'stations_placed');
};

// ── Asking ────────────────────────────────────────────────────────────────

async function monthCents(now) {
  const monthStart = parseETDateTime(`${etDateString(now).slice(0, 7)}-01T00:00`);
  const { cents } = await db(TABLE).where('created_at', '>=', monthStart).sum({ cents: 'cost_cents' }).first();
  return Number(cents) || 0;
}

// The next run tries again while the visit is still days off; nothing was paid.
async function tryLater(row, visit, now, err) {
  logger.warn(`[station-placement] visit ${visit.id} not asked: ${err.message}`);
  if (dateOnlyString(visit.scheduled_date) > etDateString(addETDays(now, 1))) return db(TABLE).where({ id: row.id, status: 'claimed' }).del();
  return leftBlank(row, visit, 'no_photo', { cost_cents: 0 });
}

async function askAbout(visit, program, now) {
  // The worst this call can cost is booked while it is out, so the month can never pass the cap. No known price, no call.
  const most = await centsFor(MOST_TOKENS);
  if (!most) throw new Error(`no price for ${MODELS.GEMINI_STATION_PLACEMENT}: nothing sent`);
  const capped = (await monthCents(now)) + most > MONTH_CAP_CENTS;
  const [row] = await db(TABLE).insert({
    scheduled_service_id: visit.id, program, status: 'claimed', cost_cents: most, quoted_count: await quotedCount(visit, program),
  }).onConflict(['scheduled_service_id', 'program']).ignore().returning('*');
  if (!row) return;
  if (capped) { await leftBlank(row, visit, 'month_cap', { cost_cents: 0 }); return; }
  const county = resolveRestrictionCounty({ zip: visit.zip, city: visit.service_address_city });
  let read;
  try {
    read = visit.home_lat == null || visit.home_lng == null ? null : await buildRead({ lat: Number(visit.home_lat), lng: Number(visit.home_lng), county });
    if (read) await saveStationPhoto(read.frame.photo, read.mapPhoto);
  } catch (err) { await tryLater(row, visit, now, err); return; }
  if (!read) { await leftBlank(row, visit, 'no_photo', { cost_cents: 0 }); return; }
  try {
    const batchName = await submitGeminiBatch(MODELS.GEMINI_STATION_PLACEMENT, read.request, { name: 'station-placement', key: row.id });
    await settle(row.id, { status: 'submitted', batch_name: batchName, photo: JSON.stringify(read.frame) });
  } catch (err) {
    // Refused before any work = free, so it may be asked again. Anything else may have been billed: never sent twice.
    if (err.status >= 400 && err.status < 500) await tryLater(row, visit, now, err);
    else await leftBlank(row, visit, 'no_answer');
  }
}

// ── Reading the answers ───────────────────────────────────────────────────

const visitOf = (row) => db('scheduled_services as ss').join('customers as c', 'c.id', 'ss.customer_id')
  .where('ss.id', row.scheduled_service_id).first('ss.id', 'ss.customer_id', 'ss.status', 'c.first_name');
const parsed = (response) => {
  try { return JSON.parse(response.candidates[0].content.parts.filter((p) => !p.thought).map((p) => p.text || '').join('')); } catch { return null; }
};

// The answer, or done: false while there is none. A read that fails is the same as no answer yet, so it still ends after a day.
async function answerOf(row) {
  // A claim whose run died after the call may have been billed: it keeps its cost and is not sent again.
  if (row.status === 'claimed') return { done: false };
  try {
    return await readGeminiBatch(row.batch_name, MODELS.GEMINI_STATION_PLACEMENT, { laneId: 'satellite', policyLabel: 'station_placement' });
  } catch (err) {
    logger.warn(`[station-placement] answer not read: ${err.message}`);
    return { done: false };
  }
}

async function collect(row, now) {
  const visit = await visitOf(row);
  const { done, response } = await answerOf(row);
  if (!done && now - new Date(row.created_at) < GIVE_UP_HOURS * 3600 * 1000) return;
  if (!response) { await leftBlank(row, visit, 'no_answer'); return; }
  await savePlan(row, visit, response);
}

async function savePlan(row, visit, response) {
  // An answer that names no usage keeps the most it could have cost.
  const cost = { cost_cents: (await centsFor(extractUsage('gemini', response)).catch(() => null)) ?? row.cost_cents };
  const { spots, blank } = readSpots(parsed(response), { frame: row.photo, program: row.program, quoted: row.quoted_count });
  if (blank) { await leftBlank(row, visit, blank, cost); return; }
  await settle(row.id, { status: 'planned', spots: JSON.stringify(spots), ...cost });
  if (row.quoted_count && spots.length > row.quoted_count) {
    await tellOffice(visit, row.program, 'more stations than quoted',
      `The map plans ${spots.length} ${row.program} stations and the estimate has ${row.quoted_count}, so bring extra; the price does not change.`, 'install_finished');
  }
}

// One home's trouble never stops the others.
async function each(items, work) {
  for (const item of items) {
    try { await work(item); } catch (err) { logger.warn(`[station-placement] ${err.message}`); }
  }
}

async function runStationPlacement(now = new Date()) {
  const { hour } = etParts(now);
  if (hour < OPEN_HOURS[0] || hour >= OPEN_HOURS[1] || !geminiBatchKey()) return { skipped: true };
  await each(await db(TABLE).whereIn('status', ['claimed', 'submitted']).select('*'), (row) => collect(row, now));
  let asked = 0;
  await each(await upcomingVisits(now), async (visit) => {
    if (asked >= PER_RUN) return;
    const program = stationSheetProgramFor(await profileOf(visit));
    if (!LINES[program] || await isPlanned(visit, program) || !(await isInstall(visit, program, now))) return;
    asked += 1;
    await askAbout(visit, program, now);
  });
  return { asked };
}

module.exports = { runStationPlacement };
