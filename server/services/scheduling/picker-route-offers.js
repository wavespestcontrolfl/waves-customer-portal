/**
 * The estimate picker's route test on the reschedule and re-service pages (GATE_PICKER_ROUTE_OFFERS, owner 2026-12-29
 * "yes, add the route test to reschedule and re-service pickers").
 *
 * Same rules, same module (booking-route-offers.js): the list gains the hours the driven route allows and loses the hours
 * that add much more drive than the best one of their day, and the save drives the route again under its own locks. A
 * page passes `routeOffers` to its list build and its save; every other caller of either is unchanged.
 *
 *   list    'list': adds and hides. 'commit' (the rebuild that checks the picked hour): adds only, so an hour the customer
 *           was shown is never refused because a cheaper one appeared since.
 *   save    provePickerHour: the technician's own booked stops the clock-only probes may leave out.
 * A visit that shares its stop with another service is left out by the pages: its services move together.
 */
const routeOffers = require('./booking-route-offers');

const NOT_PROVEN = Object.freeze({ ids: Object.freeze([]), fit: null, toldLater: false });

function pickerRouteOffersOn() {
  return require('../../config/feature-gates').pickerRouteOffersLive() && routeOffers.bookingRouteOffersOn();
}

/** Will this list ask for driven-route hours? `asked`: the page's `routeOffers`. */
const listsDrivenHours = (asked) => Boolean(asked) && pickerRouteOffersOn();

/** What the route needs to know of the visit, the same at the list and at the save. */
function visitFacts({ service_type: serviceType, is_recurring: recurring, is_callback: callback }) {
  return {
    ...(serviceType ? { service_type: serviceType } : {}),
    ...(/\s\+\s/.test(serviceType || '') ? { combined_services: true } : {}),
    ...(recurring ? { is_recurring: true } : {}),
    ...(callback ? { is_callback: true } : {}),
  };
}

/**
 * @param {Map} listed      the page's own hours, `date|HH:MM` -> candidate
 * @param {object|undefined} asked   { mode: 'list' | 'commit', visit } from the page; nothing asked = the same map back
 * @param {function} rules  async () -> { admit, placementWith(stopIds), toCandidate(hour), ...withRouteOffers arguments }
 */
async function withPickerRouteOffers(listed, asked, rules) {
  if (!listsDrivenHours(asked)) return listed;
  const { placementWith, toCandidate, ...args } = await rules();
  const pool = [...listed.values()].map((candidate) => ({
    date: candidate.date, windowStart: candidate.start_time, techId: candidate.technician_id, candidate,
  }));
  const pageRules = async (slots, ownStopIds) => {
    const allows = placementWith(ownStopIds);
    const verdicts = await Promise.all(slots.map((slot) => allows(slot)));
    return slots.filter((_slot, i) => verdicts[i] === true);
  };
  const list = await routeOffers.withRouteOffers(pool, {
    ...args, pageRules, prospectiveService: asked.visit, onePerHour: true, nearMinutes: Infinity, keepListed: asked.mode === 'commit',
  });
  if (list === pool) return listed;
  const leastDrive = new Map();
  for (const { date, candidate } of pool) leastDrive.set(date, Math.min(leastDrive.get(date) ?? Infinity, candidate.detour_minutes ?? Infinity));
  return new Map(list.map((slot) => {
    if (slot.candidate) return [`${slot.date}|${slot.windowStart}`, slot.candidate];
    const detourMin = slot.nearbyJob.detourMinutes;
    // The day's best fit is its lowest rank: an added hour takes it only with the least drive of the day.
    const rank = detourMin < (leastDrive.get(slot.date) ?? Infinity) ? 0 : null;
    return [`${slot.date}|${slot.windowStart}`, { ...toCandidate({ date: slot.date, start: slot.windowStart, techId: slot.techId, detourMin }), rank }];
  }));
}

/** The save's side, inside its transaction and under its locks. Not asked, gate off or not proven: no ids. Never throws. */
async function provePickerHour(conn, { asked, visit, windowStart, windowEnd, pin, ...hour }) {
  if (asked !== true || !pickerRouteOffersOn()) return NOT_PROVEN;
  const minutes = (value) => { const [h, m] = String(value || '').split(':').map(Number); return h * 60 + m; };
  return routeOffers.proveRouteHour(conn, {
    ...hour, windowStart, durationMinutes: minutes(windowEnd) - minutes(windowStart), point: await pin(), prospectiveService: visitFacts(visit),
  });
}

module.exports = { NOT_PROVEN, pickerRouteOffersOn, listsDrivenHours, visitFacts, withPickerRouteOffers, provePickerHour, keepProvenOrder: routeOffers.keepProvenOrder };
