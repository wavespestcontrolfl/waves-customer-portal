'use strict';

/**
 * The month planner's picks, in words, for the nightly auto-dispatch email (owner 2026-12-30: see a list of the visits
 * it would move before it may move any). Pure: it reads the planner's result and changes nothing.
 */
const { haversine, resolveGeo } = require('./geo');
const { toDateStr } = require('./dates');
const { effectiveServiceAddress } = require('../stamped-address');

const NEARBY_MILES = 5;

// Other homes near this one on that technician's day, one visit done in one trip counted once.
function nearbyStops(home, others, date, techId) {
  const stops = others.filter((o) => o.date === date && o.techId === techId && o.geo
    && haversine(Number(home.lat), Number(home.lng), Number(o.geo.lat), Number(o.geo.lng)) <= NEARBY_MILES);
  return new Set(stops.map((o) => o.stop)).size;
}

function serviceCity(row) {
  return effectiveServiceAddress(row, {
    address_line1: row.customer_address_line1, address_line2: row.customer_address_line2,
    city: row.customer_city, state: row.customer_state, zip: row.customer_zip,
  }).city;
}

/** One pick for each home and move, soonest first, with how many other stops are near it on the old and the new day. */
function describePicks(moves, rows) {
  const moveById = new Map((moves || []).map((m) => [String(m.serviceId), m]));
  const planned = (rows || []).map((row) => {
    const move = moveById.get(String(row.id));
    const from = toDateStr(row.scheduled_date);
    return { row, move, from, date: move ? move.toDate : from, techId: String(row.technician_id ?? ''), geo: resolveGeo(row), stop: String(row.visit_id || row.id) };
  });
  const picks = new Map();
  for (const p of planned.filter((x) => x.move)) {
    const key = `${p.row.customer_id}|${serviceCity(p.row)}|${p.from}|${p.date}`;
    const service = p.row.service_type || 'Visit';
    if (picks.has(key)) { picks.get(key).services.push(service); continue; }
    const others = planned.filter((o) => o.row.customer_id !== p.row.customer_id);
    picks.set(key, {
      first_name: p.row.first_name, last_name: p.row.last_name, city: serviceCity(p.row), services: [service], fromDate: p.from, toDate: p.date,
      nearBefore: nearbyStops(p.geo, others.map((o) => ({ ...o, date: o.from })), p.from, p.techId),
      nearAfter: nearbyStops(p.geo, others, p.date, String(p.move.toTechId ?? '')),
    });
  }
  return [...picks.values()].sort((a, b) => a.fromDate.localeCompare(b.fromDate) || a.toDate.localeCompare(b.toDate));
}

const heading = (picks) => `Month Planner's Picks, Nothing Moved (${picks.length})`;

/** The email's lines, or [] when the planner is off, did not finish or could not read a safety check. */
function pickLines(planner, { label, day }) {
  if (!planner || planner.status !== 'shadow' || planner.degraded) return [];
  return (planner.picks || []).map((p) => `${label(p)}, ${p.services.join(' and ')}: ${day(p.fromDate)} → ${day(p.toDate)}. `
    + `Other stops within ${NEARBY_MILES} miles: ${p.nearBefore} on the old day, ${p.nearAfter} on the new day.`);
}

function picksTextSection(lines) {
  return lines.length ? ['', `${heading(lines)}:`, ...lines.map((l) => `- ${l}`)] : [];
}

function picksHtmlSection(lines, esc) {
  return lines.length ? [`<h3>${esc(heading(lines))}</h3>`, `<ul>${lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`] : [];
}

module.exports = { describePicks, pickLines, picksTextSection, picksHtmlSection };
