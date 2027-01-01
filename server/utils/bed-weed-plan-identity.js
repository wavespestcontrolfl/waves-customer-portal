'use strict';

// Is this the Bed Weed Control PLAN (key `bed_weed_control`, or its name)? Every classifier reads "weed" as lawn work, so each asks
// this first. "One-Time Bed Weed Control" and a name that lists another service beside it are not the plan.
const PLAN = /^bed[\s_-]*weed[\s_-]*control(?:[\s_-]*(?:plan|program|service))?$/;
const isBedWeedPlan = (value) => PLAN.test(String(value || '').trim().toLowerCase());

// Which plan a name with lawn words in it is.
const lawnOrBedWeedKey = (value) => (isBedWeedPlan(value) ? 'bed_weed_control' : 'lawn_care');

// A name or a list of names without the bed weed job in it, so a "does this mention lawn work?" test does not stop on "weed".
const withoutBedWeeds = (text) => String(text || '').replace(/\bbed[\s_-]+weed[\s_-]+control\b/gi, ' ');

module.exports = { isBedWeedPlan, lawnOrBedWeedKey, withoutBedWeeds };
