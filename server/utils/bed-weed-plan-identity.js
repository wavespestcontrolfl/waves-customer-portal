'use strict';

// Is this the Bed Weed Control PLAN (key `bed_weed_control`, or its name)? Every classifier reads "weed" as lawn work, so each asks
// this first. "One-Time Bed Weed Control" and a name that lists another service beside it are not the plan.
const PLAN = /^bed[\s_-]*weed[\s_-]*control(?:[\s_-]*(?:plan|program|service))?$/;
const isBedWeedPlan = (value) => PLAN.test(String(value || '').trim().toLowerCase());

// Is this visit a bed weed job and nothing else, the plan's or the one-time one?
const isBedWeedJob = (serviceType) => isBedWeedPlan(String(serviceType || '').replace(/^\s*one[\s_-]*time\s+/i, ''));

// The line whose plant record (palm count, blooms, photo scores) a visit keeps: a bed weed job keeps none.
const plantRecordLine = (line, serviceType) => (isBedWeedJob(serviceType) ? null : line);

// What a bed weed visit's report adds to each product: the beds are where it went, and a granule stops new weeds rather than
// treating the ones that are up.
const WEED_BARRIER = /\b(?:stonewall|snapshot|prodiamine|trifluralin|isoxaben)\b/i;
const bedWeedReportFields = (serviceType, product) => (isBedWeedJob(serviceType)
  ? { areaUse: 'Your landscape beds', ...(WEED_BARRIER.test(product.product_name || '') && { weedBarrier: true }) } : {});

// Which plan a name with lawn words in it is.
const lawnOrBedWeedKey = (value) => (isBedWeedPlan(value) ? 'bed_weed_control' : 'lawn_care');

// A name or a list of names without the bed weed job in it, so a "does this mention lawn work?" test does not stop on "weed".
const withoutBedWeeds = (text) => String(text || '').replace(/\bbed[\s_-]+weed[\s_-]+control\b/gi, ' ');

module.exports = { isBedWeedPlan, isBedWeedJob, plantRecordLine, bedWeedReportFields, lawnOrBedWeedKey, withoutBedWeeds };
