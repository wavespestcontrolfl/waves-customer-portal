'use strict';

/**
 * What a lawn visit puts down, for its minutes (service-time-standards.js): 'granular' in the program's spreader months, else 'spray',
 * the longer of the two. The months are every grass's v13 windows with production_mode 'spreader_plus_spot_backpack'; the DB suite
 * lawn-visit-method-postgres.test.js fails when they change.
 */
const { lawnV13Live } = require('../../config/feature-gates');
const { dateOnlyString } = require('../../utils/date-only');
const { roundStepForVisit } = require('../lawn-rounds');

const SPREADER_MONTHS = Object.freeze([2, 4, 5, 10]);

function lawnVisitMethod(visit) {
  const date = dateOnlyString(visit?.scheduled_date);
  if (!date || !lawnV13Live?.()) return 'spray';
  // Like the program itself: a visit whose stored pattern is the nine rounds takes its round's step (lawn-rounds.js ROUND_STEPS),
  // any other visit its calendar month.
  const step = roundStepForVisit({ recurring_pattern: visit.recurring_pattern, scheduled_date: date });
  return SPREADER_MONTHS.includes(step?.month ?? Number(date.slice(5, 7))) ? 'granular' : 'spray';
}

module.exports = { SPREADER_MONTHS, lawnVisitMethod };
