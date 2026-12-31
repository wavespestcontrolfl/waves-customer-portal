'use strict';

/**
 * What a lawn visit puts down, for its minutes (service-time-standards.js): 'granular' in the program's spreader months, else 'spray',
 * the longer of the two. The months are every grass's v13 windows with production_mode 'spreader_plus_spot_backpack'; the DB suite
 * lawn-visit-method-postgres.test.js fails when they change. July's feeding is the monthly plan's alone (owner 2026-12-30): any other visit
 * there (a custom gap and an unknown pattern too) keeps the longer sprayer time.
 */
const { lawnV13Live } = require('../../config/feature-gates');
const { dateOnlyString } = require('../../utils/date-only');
const { roundStepForVisit } = require('../lawn-rounds');

const SPREADER_MONTHS = Object.freeze([2, 4, 5, 7, 10]);
const MONTHLY_PLAN_ONLY = 7;
const MONTHLY_PATTERNS = ['monthly', 'monthly_nth_weekday'];

// `property_sizing` carries the stored pattern and date (property-sizing-sync.js) for a row that has neither: the row's own date wins,
// so a visit tried on another day takes that day's method.
function lawnVisitMethod(visit) {
  const stored = visit?.property_sizing || {};
  const date = dateOnlyString(visit?.scheduled_date || stored.lawnDate);
  if (!date || !lawnV13Live?.()) return 'spray';
  // Like the program itself: a visit whose stored pattern is the nine rounds takes its round's step (lawn-rounds.js ROUND_STEPS),
  // any other visit its calendar month.
  const pattern = visit.recurring_pattern || stored.lawnPattern;
  const month = roundStepForVisit({ recurring_pattern: pattern, scheduled_date: date })?.month ?? Number(date.slice(5, 7));
  if (month === MONTHLY_PLAN_ONLY && !MONTHLY_PATTERNS.includes(pattern)) return 'spray';
  return SPREADER_MONTHS.includes(month) ? 'granular' : 'spray';
}

module.exports = { SPREADER_MONTHS, lawnVisitMethod };
