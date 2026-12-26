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
// On the finder candidate: false when a neighbour on the route has no map pin, or the day's visits could not be read.
const DRIVE_KNOWN = Symbol('driveKnown');

// find-time scores a leg to a stop with no pin as 0 minutes and reports that leg as null.
// `occupancy` null = its read failed, so a held quote time could pass for a visit.
function driveKnown(slot, occupancy) {
  return !!occupancy && slot.drive_in_minutes !== null && slot.drive_out_minutes !== null;
}

// measured: the added minutes are real minutes against visits already on the day.
// wet: rain hurts THIS service at that hour (a service that does well in rain has no wet tier).
function routeFacts(candidate) {
  return {
    measured: (candidate.stops_that_day || 0) > 0 && candidate[DRIVE_KNOWN] !== false,
    wet: (candidate.rain_tier ?? 0) >= WET_RAIN_TIER,
  };
}

// Not measured = not judged: the time stays, and its day is not a closer day.
function isFar(slot) {
  return slot?.[ROUTE_FACTS]?.measured === true && slot.detour_minutes > MAX_ADDED_DRIVE_MINUTES;
}

function isCloser(slot) {
  const facts = slot?.[ROUTE_FACTS];
  return !!facts?.measured && !facts.wet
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
// one). When the limit hides everything a search found, the page's own list
// comes back in its place (`replaced`).
function applyDriveLimit(whole, shown) {
  if (!shown || !hasFarTime(shown) || !driveLimitApplies(whole)) return { availability: shown, replaced: false };
  const kept = withoutFarTimes(shown);
  return kept.days.length
    ? { availability: kept, replaced: false }
    : { availability: withoutFarTimes(whole), replaced: true };
}

module.exports = {
  MAX_ADDED_DRIVE_MINUTES, MIN_CLOSER_DAYS, ROUTE_FACTS, DRIVE_KNOWN, driveKnown, routeFacts, hasFarTime, applyDriveLimit,
};
