'use strict';

const {
  customerHasActiveNewSod,
  withOrderDayFallback,
  buildUnscheduledVerdict,
  applyWeeklyVerdictEnhancements,
} = require('../services/irrigation-weekly-verdict');
const { waterSavedForDecision, waterSavedSentence } = require('../services/irrigation-water-saved');
const migration = require('../models/migrations/20261208000500_upgrade_irrigation_weekly_templates');

describe('irrigation-weekly-verdict & water-saved fixes', () => {
  const now = new Date('2026-12-07T12:00:00Z');

  test('Bug 2 fix: clamps customer 3-day schedule runs to 1-day water order and adds mismatch note', () => {
    const block = waterSavedForDecision({
      lawnSqft: 6000,
      explicitInchesPerWeek: 0.6,
      wateringDays: ['Tue', 'Thu', 'Sun'],
      restriction: { maxDaysPerWeek: 1 },
    });
    expect(block.runsPerWeek).toBe(1);
    expect(block.savedDaysExceedOrder).toEqual({ savedDays: 3, maxDays: 1 });
    const line = waterSavedSentence(block, { action: 'hold', reasons: ['prior_week_rain_surplus'] });
    expect(line).not.toContain('all 3 of this week');
    expect(line).toContain('your portal lists 3 watering days, while the current water order allows 1 day a week');
  });

  test('Bug 1 fix: aligns weekly_plan summary_line target with plan.targetInches when ET0 differs', () => {
    const decision = {
      shouldSend: true,
      templateKey: 'irrigation.weekly_plan',
      advice: { recommendedInchesPerWeek: 0.25 },
      weekPlan: { action: 'hold', targetInches: 0.5 },
      payload: {
        summary_line: 'Between last week\'s rain (0.85") and last week\'s watering plan (0"), your lawn got about 0.85" of water; your St. Augustine needs about 0.25" this time of year.',
        target_inches: '0.5',
      },
    };
    const out = applyWeeklyVerdictEnhancements(decision, { firstName: 'Pat' });
    expect(out.payload.summary_line).toContain('needs about 0.5" this week');
    expect(out.payload.summary_line).not.toContain('0.25"');
  });

  test('Gap 3 fix: unlocks 1-day order fallback when runMinutes + single turf head are saved without wateringDays', () => {
    const enhanced = withOrderDayFallback({
      weekPlanEnabled: true,
      irrigationRunMinutes: 30,
      wateringDays: [],
      irrigationSystemType: ['spray', 'drip'],
      county: 'Manatee',
      now: new Date('2026-09-07T12:00:00Z'),
      planWeekEnd: '2026-09-13',
    });
    expect(enhanced.wateringDays).toEqual(['Mon']);

    // Mixed turf heads (spray + rotor) stay untouched
    const mixed = withOrderDayFallback({
      weekPlanEnabled: true,
      irrigationRunMinutes: 30,
      wateringDays: [],
      irrigationSystemType: ['spray', 'rotor'],
      county: 'Manatee',
      now: new Date('2026-09-07T12:00:00Z'),
      planWeekEnd: '2026-09-13',
    });
    expect(mixed.wateringDays).toEqual([]);
  });

  test('post-fertilizer and new-sod guards prevent "skip watering" on both weekly_plan and unscheduled templates', () => {
    const planHold = {
      shouldSend: true,
      templateKey: 'irrigation.weekly_plan',
      weekPlan: { action: 'hold', targetInches: 0.25 },
      payload: { plan_subject: 'Skip your turf watering this week, Pat', plan_heading: 'Your lawn is set, Pat', week_plan: 'This week: skip your turf watering.' },
    };
    const guardedFert = applyWeeklyVerdictEnhancements(planHold, { firstName: 'Pat', recentWaterInVisit: true });
    expect(guardedFert.payload.week_plan).not.toMatch(/skip your turf watering/i);
    expect(guardedFert.payload.week_plan).toMatch(/recent Waves lawn visit/i);

    const unschedSod = buildUnscheduledVerdict({ rainInches: 0.85, forecastRainInches: 0.2, targetInches: 0.25, grassLabel: 'St. Augustine', hasNewSod: true });
    expect(unschedSod).toMatch(/new-sod watering schedule/i);
    expect(unschedSod).not.toMatch(/skip your turf watering/i);
  });

  test('unscheduled verdict gives wet-week skip + wilt escape hatch, or dry-week tuna-can 1/2-inch rule', () => {
    const wet = buildUnscheduledVerdict({ rainInches: 0.71, forecastRainInches: 0.14, targetInches: 0.25, grassLabel: 'St. Augustine' });
    expect(wet).toContain('This week: skip your turf watering.');
    expect(wet).toContain('If blades fold');

    const dry = buildUnscheduledVerdict({ rainInches: 0.05, forecastRainInches: 0.1, targetInches: 0.75, grassLabel: 'St. Augustine' });
    expect(dry).toContain('This week: water once on your allowed day.');
    expect(dry).toContain('run until it holds ½ inch');

    const rainyForecast = buildUnscheduledVerdict({ rainInches: 0.05, forecastRainInches: 0.8, targetInches: 0.75, grassLabel: 'St. Augustine' });
    expect(rainyForecast).toContain('watch the rain first');
    expect(rainyForecast).toContain('tuna can holds ½ inch');
  });

  test('customerHasActiveNewSod respects rooted date and 45-day establishment window', () => {
    expect(customerHasActiveNewSod({ sod_laid_on: '2026-11-20', sod_rooted_on: null }, now)).toBe(true);
    expect(customerHasActiveNewSod({ sod_laid_on: '2026-11-20', sod_rooted_on: '2026-12-01' }, now)).toBe(false);
    expect(customerHasActiveNewSod({ sod_laid_on: '2026-09-01', sod_rooted_on: null }, now)).toBe(false);
  });

  test('template migration adds {{verdict_callout}} on unscheduled templates and trims 5-link blog dump to 1 link', () => {
    const blocks = [
      { type: 'heading', content: 'Your weekly lawn water check-in, {{first_name}}' },
      { type: 'paragraph', content: '{{rain_sentence}} ...' },
      { type: 'cta', label: 'Update my watering details', url_variable: 'customer_portal_url' },
      { type: 'paragraph', content: '[Find your sprinkler timer and its guide](https://www.wavespestcontrol.com/sprinkler-timers/)' },
      { type: 'paragraph', content: '[Rain Bird: how to run your timer by hand](https://www.wavespestcontrol.com/lawn-care/rain-bird-sprinkler-timer-guide/)' },
      { type: 'paragraph', content: '[Overwatering vs. underwatering](https://www.wavespestcontrol.com/lawn-care/overwatering-lawn-vs-underwatering/)' },
      { type: 'paragraph', content: '[Mowing height for your grass type](https://www.wavespestcontrol.com/lawn-care/mowing-height-by-grass-type/)' },
      { type: 'paragraph', content: 'Who mows your lawn? ... https://www.wavespestcontrol.com/lawn-care/note-for-your-mowing-crew/' },
    ];
    const updated = migration.__private.withBlocks('irrigation.weekly_setup_schedule', blocks);
    expect(updated[1]).toEqual({ type: 'callout', content: '{{verdict_callout}}' });
    expect(updated.some((b) => b.type === 'cta')).toBe(false);
    const blogLinks = updated.filter((b) => b.type === 'paragraph' && String(b.content).includes('wavespestcontrol.com'));
    expect(blogLinks).toHaveLength(1);
    expect(blogLinks[0].content).toContain('overwatering-lawn-vs-underwatering');
  });
});
