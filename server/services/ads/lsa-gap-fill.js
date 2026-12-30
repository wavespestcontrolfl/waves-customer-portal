'use strict';

/**
 * The Local Services agent: points the ad at the places and services that fill the open places on the route (owner
 * 2026-12-30: "The agent should have authority to change zip codes based on gaps we're trying to fill, and should be maybe
 * even doing changing the services"). Once a day, with the 5:10 AM Local Services sync:
 *  1. It counts the open places of the next 14 days: the gap rule's stops a day less one for call-backs. Matt's come first
 *     (owner 2026-12-22: he takes all visits, Adam takes the overflow): from his first solo day the first stops of a Monday
 *     to Thursday are his, so what is missing there is his gap. Without a gap of his, everyone's open places count.
 *  2. Each open place goes to the areas the route is in that day, by their share of its stops, so a new customer is close to
 *     work we already do. A day with no stops counts for the whole Core Corridor (owner 2026-11-29). The ad shows in the
 *     areas that hold most of the gap, never in fewer than MIN_AREAS: a small area brings too few calls.
 *  3. Many open places, his and everyone else's together: every service. Few: general pest and the kinds of work already on the open days. Almost none: the
 *     ad stays as it is. The agent only picks among services the owner turned on at Google; it never adds a new one.
 * GATE_LSA_GAP_FILL: 'shadow' = count, record, and have Google check the change without making it. 'true' = also make it, from
 * ACT_FROM (the approved $300 test runs through Jan 10), at most once in MIN_DAYS_BETWEEN days. 'restore' = put back what the
 * owner had before the agent's first change. A change by hand at Google wins: the agent leaves the ad alone for HAND_HOLD_DAYS.
 * It never changes the budget, the bids, the hours or whether the ad is on, and never an excluded place.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { lsaGapFillMode } = require('../../config/feature-gates');
const { etDateString, addETDays } = require('../../utils/datetime-et');
const { NOT_A_ROUTE_STOP_STATUSES } = require('../stops-ahead');
const { isOwnerTechnician } = require('../no-show-tracking-rules');
const { bookedVisitOrLiveHold } = require('../scheduling/reservation-occupancy');
const { areaLabel } = require('../../config/territory-areas');
const { errorText } = require('./google-ads-config');
const routeAreas = require('./route-areas');
const targets = require('./google-lsa-targets');
const { lineOf, loadPaidLeads } = require('./lsa-paid-leads');
const { raisedOn, spendFor } = require('./lsa-spend-plan');

const STATE_KEY = 'ads.lsa_gap_fill';
const ACT_FROM = '2027-01-11';
const MATT_SOLO = '2027-02-01';
const WINDOW_DAYS = 14;
const MANY_OPEN = 12; // the Ad Filler's own marks (route-fill-controller.js): 12 open places run it, 4 stop it
const FEW_OPEN = 4;
const MIN_AREAS = 3;
const GAP_SHARE = 0.8;
const MIN_DAYS_BETWEEN = 7;
const HAND_HOLD_DAYS = 14;
const HISTORY_DAYS = 60;

const weekdayOf = (ymd) => new Date(`${ymd}T12:00:00Z`).getUTCDay();
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
const sameList = (a, b) => a.length === b.length && [...a].sort().join() === [...b].sort().join();

// ── The gap ──

/** One date: { open, mattOpen, areas: { area: stops } }. `input` = the route-areas input of the same dates, and `ownerIds`: which technicians are Adam. Pure. */
function dayGap(input, areaOfZip, date) {
  const stops = input.stops.filter((s) => s.date === date);
  const day = weekdayOf(date);
  const limit = { 0: input.limits.sunday_limit, 6: input.limits.saturday_limit }[day] ?? input.limits.weekday_limit;
  const places = Math.max(0, Number(limit) - 1);
  const mattDay = date >= MATT_SOLO && day >= 1 && day <= 4;
  const working = input.techIds.filter((id) => !input.absent.has(`${id}:${date}`));
  // Until Matt has his own row that takes field work, his solo days still count as his.
  const mattHasNoRow = mattDay && input.techIds.length < 2;
  const mattWorks = mattHasNoRow || working.some((id) => !input.ownerIds.includes(id));
  const crew = working.length + (mattHasNoRow ? 1 : 0);
  const closed = input.blackout.has(date) || places === 0;
  const areas = {};
  for (const { zip } of stops) {
    const area = areaOfZip.get(zip);
    if (routeAreas.CORE_CORRIDOR_AREAS.includes(area)) areas[area] = (areas[area] || 0) + 1;
  }
  return {
    date,
    open: closed ? 0 : Math.max(0, crew * places - stops.length),
    mattOpen: !closed && mattDay && mattWorks ? Math.max(0, places - stops.length) : 0,
    areas,
  };
}

/** The areas that hold most of the gap, biggest first. Pure. */
function rankAreas(days) {
  const score = Object.fromEntries(routeAreas.CORE_CORRIDOR_AREAS.map((area) => [area, 0]));
  for (const { gap, areas } of days) {
    const work = Object.keys(areas).length ? areas : Object.fromEntries(Object.keys(score).map((area) => [area, 1]));
    const all = Object.values(work).reduce((a, b) => a + b, 0);
    for (const [area, stops] of Object.entries(work)) score[area] += (gap * stops) / all;
  }
  const total = days.reduce((sum, d) => sum + d.gap, 0);
  const picked = [];
  let held = 0;
  for (const [area, points] of Object.entries(score).sort((a, b) => b[1] - a[1])) {
    if (picked.length >= MIN_AREAS && held >= total * GAP_SHARE) break;
    picked.push(area);
    held += points;
  }
  return picked;
}

/** What the open places ask for: { open, mattOpen, areas, zips, lines }. lines null = every service; areas empty = leave it. Pure. */
function planFor(input, linesByDate) {
  const areaOfZip = new Map(input.territory.map((t) => [t.zip, t.area]));
  const days = input.dates.map((date) => dayGap(input, areaOfZip, date));
  const total = (key) => days.reduce((sum, d) => sum + d[key], 0);
  const [open, mattOpen] = [total('open'), total('mattOpen')];
  const forMatt = mattOpen > FEW_OPEN;
  const gap = forMatt ? mattOpen : open;
  if (gap <= FEW_OPEN) return { open, mattOpen, areas: [], zips: [], lines: null };
  const openDays = days.map((d) => ({ ...d, gap: forMatt ? d.mattOpen : d.open })).filter((d) => d.gap > 0);
  const areas = rankAreas(openDays);
  return {
    open, mattOpen, areas,
    zips: input.territory.filter((t) => areas.includes(t.area)).map((t) => t.zip).sort(),
    lines: open >= MANY_OPEN ? null : [...new Set(['general', ...openDays.flatMap((d) => linesByDate[d.date] || [])])],
  };
}

/** The kinds of work on each date: { date: [line] }. The same rows as the stops: a hold past its time is no work. */
async function workByDate(conn, dates) {
  const work = await conn('scheduled_services').whereBetween('scheduled_date', [dates[0], dates.at(-1)])
    .whereNotIn('status', NOT_A_ROUTE_STOP_STATUSES).where(bookedVisitOrLiveHold)
    .distinct(conn.raw("to_char(scheduled_date, 'YYYY-MM-DD') AS date"), 'service_type');
  const linesByDate = {};
  for (const row of work) (linesByDate[row.date] ||= []).push(lineOf(row.service_type));
  return linesByDate;
}

async function loadPlan(conn, now) {
  const dates = Array.from({ length: WINDOW_DAYS }, (_, i) => etDateString(addETDays(now, i + 1)));
  const input = await routeAreas.loadRouteAreasInput(conn, now, { dates, today: etDateString(now) });
  const techs = await conn('technicians').whereIn('id', input.techIds).select('id', 'role', 'email');
  const ownerIds = techs.filter(isOwnerTechnician).map((t) => String(t.id));
  return planFor({ ...input, ownerIds }, await workByDate(conn, dates));
}

/** The budget and bidding the open places ask for, as advice. From his first solo day the open places of Matt decide. */
async function loadSpend(conn, now, today, { plan, history }) {
  const paid = await loadPaidLeads({ conn, now }).catch((err) => { logger.error(`[lsa-gap-fill] paid leads: ${err.message}`); return null; }); // advice only: the areas do not wait for it
  if (!paid) return null;
  return { ...spendFor({ open: today >= MATT_SOLO ? plan.mattOpen : plan.open, weekNow: paid.weekBudget, leads: paid.leads, today, raisedAt: raisedOn(history || [], paid.weekBudget, today) }), weekNow: paid.weekBudget };
}

/** One day of the record the owner judges the agent by; a second run of a day replaces it. Pure. */
function withToday(history, state) {
  const { date, mode, outcome, problem, plan, spend } = state;
  const day = { date, mode, outcome, problem, open: plan?.open ?? null, mattOpen: plan?.mattOpen ?? null, areas: plan?.areas || [], lines: plan?.lines || null, spend: spend || null };
  return [...(history || []).filter((d) => d.date !== date), day].slice(-HISTORY_DAYS);
}

// ── What to do about it ──

const settingsOf = (current) => ({ geoIds: current.places.map((p) => p.geoId).sort(), services: current.services.map((s) => s.id).sort() });
const heldFrom = (today) => etDateString(addETDays(new Date(`${today}T12:00:00Z`), HAND_HOLD_DAYS));
const sameSettings = (a, b) => sameList(a.geoIds, b.geoIds) && sameList(a.services, b.services);

/**
 * What the agent remembers, next to what Google shows now. `owner` = the owner's own settings: from before the first change,
 * then as he last changed them by hand. A service that only the agent turned off is still his. `applied` = the agent's last
 * change; `applied.before` = the memory from before it, while nobody has seen the change at Google yet. Pure.
 */
function remember(state, now, today) {
  const { owner, applied } = state;
  const handHold = heldFrom(today);
  if (!applied) return { owner: now, applied: null, heldUntil: owner && !sameSettings(owner, now) ? handHold : state.heldUntil || null };
  if (sameSettings(applied, now)) return { owner, applied: { ...now, at: applied.at }, heldUntil: state.heldUntil || null };
  if (applied.before) return remember(applied.before, now, today); // it never reached Google
  const services = [...owner.services.filter((id) => now.services.includes(id) || !applied.services.includes(id)), ...now.services];
  return {
    owner: { geoIds: now.geoIds, services: [...new Set(services)].sort() },
    applied: { ...now, at: applied.at },
    heldUntil: handHold,
  };
}

/** The memory of this ad. Another account or campaign is another ad: nothing remembered about the old one counts for it. Pure. */
function recall(state, current, today) {
  const known = state.campaign === current.campaign ? state : {};
  const memory = { ...remember(known, settingsOf(current), today), campaign: current.campaign, excluded: [...current.excluded].sort() };
  // The agent never touches the excluded places, so a difference there is always the owner's change.
  if (known.excluded && !sameList(known.excluded, memory.excluded)) memory.heldUntil = heldFrom(today);
  return memory;
}

/** The settings the plan asks for. An excluded place stays excluded, and an account with no service list keeps none. Pure. */
function wantedSettings(plan, geo, current, owner) {
  const geoIds = plan.zips.map((zip) => geo[zip]).filter((id) => id && !current.excluded.includes(id)).sort();
  const services = owner.services.filter((id) => !plan.lines || plan.lines.includes(lineOf(id)));
  return { geoIds, services: services.length ? services : owner.services };
}

/** Why no change is made today, or null. Pure. */
function waitReason(mode, memory, today) {
  if (mode === 'restore') return null;
  if (mode !== 'true') return 'watching';
  if (today < ACT_FROM) return 'test';
  if (memory.heldUntil && today < memory.heldUntil) return 'by_hand';
  if (memory.applied && daysBetween(memory.applied.at, today) < MIN_DAYS_BETWEEN) return 'recent';
  return null;
}

async function settingsWanted(mode, plan, current, memory) {
  if (mode === 'restore') return memory.applied ? memory.owner : null;
  if (!plan.areas.length) return null;
  const geo = await targets.placeIdsOf(plan.zips);
  if (!geo) throw new Error('Google did not answer the ZIP lookup');
  const wanted = wantedSettings(plan, geo, current, memory.owner);
  if (!wanted.geoIds.length) throw new Error('Google knows none of the ZIPs');
  return wanted;
}

/** Makes or checks the change. Returns { outcome, memory }. */
async function carryOut({ mode, today, current, memory, wanted, save }) {
  if (!wanted || sameSettings(wanted, settingsOf(current))) return { outcome: 'as_is', memory };
  const wait = waitReason(mode, memory, today);
  const operations = targets.changeOperations(current, wanted);
  if (wait) {
    await targets.sendChange(operations, { checkOnly: true });
    return { outcome: wait, memory };
  }
  // Saved before the change: when the answer is lost, the next run sees at Google whether the change landed.
  const next = { ...memory, heldUntil: null, applied: { ...wanted, at: today } };
  await save({ ...next, applied: { ...next.applied, before: memory } });
  await targets.sendChange(operations, { checkOnly: false });
  if (!sameSettings(wanted, settingsOf(await targets.readTargets()))) throw new Error('Google does not show the change it accepted');
  return { outcome: mode === 'restore' ? 'restored' : 'changed', memory: next };
}

// ── The daily run ──

async function readState(conn) {
  const row = await conn('system_settings').where({ key: STATE_KEY }).first('value');
  return row?.value ? JSON.parse(row.value) : {};
}

async function writeState(conn, state) {
  const value = JSON.stringify(state);
  await conn('system_settings').insert({ key: STATE_KEY, value, category: 'ads', description: 'Local Services agent: last run, last change and the owner\'s own settings' })
    .onConflict('key').merge({ value, updated_at: new Date() });
}

async function runLsaGapFill({ now = new Date(), conn = db, mode = lsaGapFillMode() } = {}) {
  if (mode === 'off') return null;
  const today = etDateString(now);
  let state = await readState(conn);
  // The sync runs twice each morning; the second run is only a second try.
  if (state.date === today && state.mode === mode && !state.problem) return state;
  state = { ...state, date: today, mode, outcome: null, problem: null, plan: null, spend: null };
  const save = (memory) => writeState(conn, (state = { ...state, ...memory }));
  try {
    const plan = await loadPlan(conn, now);
    state.plan = plan;
    state.spend = await loadSpend(conn, now, today, state);
    const current = await targets.readTargets();
    if (!current.places.length) throw new Error('Google shows no place for the ad');
    const shown = { places: current.places.map((p) => current.names[p.geoId] || p.geoId), services: current.services.map((s) => s.id) };
    logger.info(`[lsa-gap-fill] now at Google: ${JSON.stringify({ ...shown, excluded: current.excluded.map((id) => current.names[id] || id) })}`);
    const memory = recall(state, current, today);
    state = { ...state, ...memory, shown };
    const wanted = await settingsWanted(mode, plan, current, memory);
    state.wantedServices = wanted?.services || null;
    const done = await carryOut({ mode, today, current, memory, wanted, save });
    state = { ...state, ...done.memory, outcome: done.outcome };
  } catch (err) {
    state.problem = errorText(err);
  }
  state.history = withToday(state.history, state);
  await writeState(conn, state);
  logger.info(`[lsa-gap-fill] ${JSON.stringify({ mode, outcome: state.outcome, problem: state.problem, plan: state.plan, spend: state.spend, services: state.wantedServices })}`);
  if (state.problem) throw new Error(state.problem);
  return state;
}

// ── The line in the 5:30 AM email ──

const listWords = (items) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);

/** One line for the Agents block, or null. Pure. */
function gapFillLine(state, today) {
  if (state?.date !== today) return null;
  const name = 'Local Services agent';
  if (state.problem) return `${name}: it changed nothing it can confirm. Google or the portal said: ${state.problem}. Ask Claude to look.`;
  if (state.outcome === 'restored') return `${name}: your own areas and services are back at Google.`;
  const { open, mattOpen, areas, zips, lines } = state.plan;
  const gap = `${open} open places in the next 14 days${mattOpen ? `, ${mattOpen} of them Matt's` : ''}`;
  if (state.outcome === 'as_is') return `${name}: ${gap}. The ad stays as it is.`;
  const aim = `${listWords(areas.map(areaLabel))} (${zips.length} ZIPs), ${lines ? 'only the services already on those days' : 'every service you turned on'}`;
  if (state.outcome === 'changed') return `${name}: ${gap}. It now shows the ad in ${aim}.`;
  const why = { watching: 'It only watches for now', test: 'It starts on January 11, after the $300 test', by_hand: `You changed the ad yourself, so it waits until ${state.heldUntil}`, recent: 'It changed the ad less than a week ago' }[state.outcome];
  return `${name}: ${gap}. It would show the ad in ${aim}. ${why}.`;
}

async function loadGapFillLines({ conn = db, now = new Date() } = {}) {
  if (lsaGapFillMode() === 'off') return [];
  const line = gapFillLine(await readState(conn), etDateString(now));
  return line ? [line] : [];
}

// ── The panel on the Ads page, Routes tab ──

const LINE_WORDS = { general: 'Pest', lawn: 'Lawn', mosquito: 'Mosquito', rodent: 'Rodent', termite: 'Termite', tree_shrub: 'Tree & Shrub', wdo: 'WDO' };
const lineWord = (line) => LINE_WORDS[line] || String(line).replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());

/** What the agent saw and wanted each day, and what the paid leads cost and brought. null = switched off or no first run yet. */
async function loadAgentPanel({ conn = db, now = new Date() } = {}) {
  const mode = lsaGapFillMode();
  if (mode === 'off') return null;
  const { history = [] } = await readState(conn);
  if (!history.length) return null;
  const paid = await loadPaidLeads({ conn, now });
  const days = history.map((d) => ({ ...d, areas: d.areas.map(areaLabel), lines: d.lines && d.lines.map(lineWord) }));
  const areas = paid && paid.byArea.map((a) => ({ ...a, area: a.area && areaLabel(a.area) }));
  return { mode, mattOnly: etDateString(now) >= MATT_SOLO, days, leads: paid && { total: paid.total, areas } };
}

module.exports = { STATE_KEY, ACT_FROM, planFor, workByDate, remember, wantedSettings, waitReason, runLsaGapFill, gapFillLine, loadGapFillLines, loadAgentPanel };
