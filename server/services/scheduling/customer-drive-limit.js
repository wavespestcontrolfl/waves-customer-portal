'use strict';

// The 30-minute drive limit on the public reschedule page (owner 2026-12-26):
// a time that adds more than 30 drive minutes to a day that already has visits
// is not offered while at least 3 closer days stay open. A day with no visits
// yet still shows, whatever its drive.
//
// It hides times from the lists the page shows and nothing else: Confirm does
// not call it, so a time already on a customer's screen still books. It is not
// find-time's SCHEDULING_MAX_DETOUR_MINUTES, which runs only in full capacity mode.

const MAX_ADDED_DRIVE_MINUTES = 30;
const MIN_CLOSER_DAYS = 3;
const WET_RAIN_TIER = 2;

// Server-side facts on a day-list time (routes/booking.js toDayBucketSlot). A
// symbol key, so res.json never sends it.
const ROUTE_FACTS = Symbol('routeFacts');

function routeFacts(candidate) {
  return {
    hasVisits: (candidate.stops_that_day || 0) > 0,
    wet: (candidate.rain_tier ?? 0) >= WET_RAIN_TIER,
  };
}

// No facts or no drive number = not judged, so the time stays.
function isFar(slot) {
  return slot?.[ROUTE_FACTS]?.hasVisits === true && slot.detour_minutes > MAX_ADDED_DRIVE_MINUTES;
}

// A closer time: on a day that has visits, 30 added minutes or less, and not forecast wet.
function isCloser(slot) {
  const facts = slot?.[ROUTE_FACTS];
  return !!facts?.hasVisits && !facts.wet
    && Number.isFinite(slot.detour_minutes) && slot.detour_minutes <= MAX_ADDED_DRIVE_MINUTES;
}

const daySlots = (day) => (Array.isArray(day?.slots) ? day.slots : []);

function hasFarTime(availability) {
  return (availability?.days || []).some((day) => daySlots(day).some(isFar));
}

function driveLimitApplies(whole) {
  return (whole?.days || []).filter((day) => daySlots(day).some(isCloser)).length >= MIN_CLOSER_DAYS;
}

// The list without its far times. A curated best time goes with its day-list row.
function withoutFarTimes(availability) {
  const hidden = new Set();
  const days = [];
  for (const day of availability.days || []) {
    const slots = daySlots(day).filter((slot) => {
      if (isFar(slot)) hidden.add(`${day.date} ${slot.start_time}`);
      return !isFar(slot);
    });
    if (slots.length) days.push({ ...day, slots });
  }
  return {
    ...availability,
    days,
    slots: (availability.slots || []).filter((slot) => !hidden.has(`${slot.date} ${slot.start_time}`)),
    nearby: days.some((day) => day.nearby),
  };
}

// `whole` is the full booking range the page offers and decides the limit;
// `shown` is the list being returned (the same list, or a search's narrower
// one). When the limit hides everything a search found, the closer days come
// back in its place (`replaced`).
function applyDriveLimit(whole, shown) {
  if (!shown || !hasFarTime(shown) || !driveLimitApplies(whole)) return { availability: shown, replaced: false };
  const kept = withoutFarTimes(shown);
  return kept.days.length
    ? { availability: kept, replaced: false }
    : { availability: withoutFarTimes(whole), replaced: true };
}

module.exports = {
  MAX_ADDED_DRIVE_MINUTES, MIN_CLOSER_DAYS, ROUTE_FACTS, routeFacts, hasFarTime, applyDriveLimit,
};
