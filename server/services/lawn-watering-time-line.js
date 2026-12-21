'use strict';

/**
 * The lawn watering-time line (owner 2026-12-20, superseding 2026-11-14 rule-gated
 * 12:01-4 AM / 6-8 AM copy): always recommends starting between 4 and 6 AM rather
 * than evening watering (UF/IFAS turf health: calmer wind, dew already present,
 * morning sun dries blades quickly to reduce fungus). The words are fixed here
 * and nowhere else; Monday watering emails, the visit card, and the lawn prep
 * guide all read wateringTimeLine().
 *
 * Pure: no reads, no logging. Stays quiet when no active policy allows watering
 * (maxDaysPerWeek <= 0, missing/malformed hours config).
 */

const MORNING_LINE = 'On your watering days, start watering between 4 and 6 AM, not in the evening. A lawn that stays wet all night gets more fungus.';
const MORNING_LINE_ONE_DAY = 'On your watering day, start watering between 4 and 6 AM, not in the evening. A lawn that stays wet all night gets more fungus.';

function wateringTimeLine(policy) {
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
};
