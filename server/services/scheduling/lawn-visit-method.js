'use strict';

/**
 * What a lawn visit puts down, for its minutes (service-time-standards.js): 'granular' in the program's spreader months, else 'spray',
 * the longer of the two. The months are every grass's v13 windows with production_mode 'spreader_plus_spot_backpack'; the DB suite
 * lawn-visit-method-postgres.test.js fails when they change.
 */
const { lawnV13Live } = require('../../config/feature-gates');
const { dateOnlyString } = require('../../utils/date-only');
const { LAWN_ROUNDS_9, roundStepForVisit } = require('../lawn-rounds');

const SPREADER_MONTHS = Object.freeze([2, 4, 5, 10]);
const NINE_A_YEAR = /every (?:6|six) weeks/i;

function lawnVisitMethod(visit) {
  const date = dateOnlyString(visit?.scheduled_date);
  if (!date || !lawnV13Live?.()) return 'spray';
  // A 9-visit plan takes the step of its round, not of its calendar month (lawn-rounds.js ROUND_STEPS).
  const step = NINE_A_YEAR.test(visit.service_type || '')
    ? roundStepForVisit({ recurring_pattern: LAWN_ROUNDS_9, scheduled_date: date }) : null;
  return SPREADER_MONTHS.includes(step?.month ?? Number(date.slice(5, 7))) ? 'granular' : 'spray';
}

module.exports = { SPREADER_MONTHS, lawnVisitMethod };
