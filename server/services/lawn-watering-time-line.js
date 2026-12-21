'use strict';

// Lawn watering-time line (owner 2026-12-20): always recommends 4-6 AM over evening
// watering (Monday emails, visit card, prep guide). Pure; quiet when maxDaysPerWeek <= 0 or no hours config.

const MORNING_LINE = 'On your watering days, start watering between 4 and 6 AM, not in the evening. A lawn that stays wet all night gets more fungus.';
const MORNING_LINE_ONE_DAY = 'On your watering day, start watering between 4 and 6 AM, not in the evening. A lawn that stays wet all night gets more fungus.';
const MORNING_LINE_UNRESTRICTED = 'Start watering between 4 and 6 AM, not in the evening. A lawn that stays wet all night gets more fungus.';

function wateringTimeLine(policy) {
  if (policy?.unrestricted === true) return MORNING_LINE_UNRESTRICTED;
  const days = Number(policy?.maxDaysPerWeek);
  if (!(days > 0) || policy?.allowedHoursMalformed === true) return '';
  const hasHours = (Array.isArray(policy.allowedHours) && policy.allowedHours.length > 0)
    || policy.noHourRestriction === true;
  if (!hasHours) return '';
  return days === 1 ? MORNING_LINE_ONE_DAY : MORNING_LINE;
}

module.exports = {
  wateringTimeLine,
  MORNING_LINE,
  MORNING_LINE_ONE_DAY,
  MORNING_LINE_UNRESTRICTED,
};
