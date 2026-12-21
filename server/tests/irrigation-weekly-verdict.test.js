'use strict';

const {
  customerHasActiveNewSod,
  withOrderDayFallback,
  buildUnscheduledVerdict,
  applyWeeklyVerdictEnhancements,
} = require('../services/irrigation-weekly-verdict');
const { waterSavedForDecision, waterSavedSentence } = require('../services/irrigation-water-saved');
const migration = require('../models/migrations/20261208000500_upgrade_irrigation_weekly_templates');
const finalizeMigration = require('../models/migrations/20261208001000_finalize_irrigation_weekly_templates');

describe('irrigation-weekly-verdict & water-saved fixes', () => {
  const now = new Date('2026-12-07T12:00:00Z');
  const oneDayPolicy = {
    maxDaysPerWeek: 1,
    allowedHours: [{ start: '00:01', end: '04:00' }],
  };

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

  test('Bug 1 fix: keeps last week arithmetic intact and labels this week target separately', () => {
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
    expect(out.payload.summary_line).toContain('0.25"');
    expect(out.payload.summary_line).toContain("This week's target is 0.5\".");
  });

  test('Gap 3 fix: unlocks 1-day order fallback and filters drip when runMinutes + single turf head are saved without wateringDays', () => {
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
    expect(enhanced.irrigationSystemType).toEqual(['spray']);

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

  test('post-fertilizer and new-sod guards route scheduled customers to weekly_rain_report with guarded verdict', () => {
    const { buildWeeklyEmailDecision } = require('../services/irrigation-weekly-email');
    const fertDecision = buildWeeklyEmailDecision({
      firstName: 'Pat',
      grassType: 'st_augustine',
      weekEnding: '2026-12-06',
      rainfallInches7d: 0.85,
      et0Inches: 0.25,
      forecastRainInches: 0.12,
      irrigationSystem: true,
      irrigationInchesPerWeek: 0.6,
      wateringDays: ['Tue', 'Thu'],
      weekPlanEnabled: true,
      planWeekEnd: '2026-12-13',
      county: 'Manatee',
      recentWaterInVisit: true,
      now,
    });
    expect(fertDecision.templateKey).toBe('irrigation.weekly_rain_report');
    expect(fertDecision.weekPlan).toBeUndefined();
    expect(fertDecision.payload.verdict_callout).toMatch(/recent Waves lawn visit/i);

    const sodArgs = withOrderDayFallback({ weekPlanEnabled: true, irrigationInchesPerWeek: 0.6, hasNewSod: true });
    expect(sodArgs.weekPlanEnabled).toBe(false);
    expect(sodArgs.setupAskQuiet).toBe(true);
    expect(sodArgs.irrigationInchesPerWeek).toBeNull();

    const fertVerdict = buildUnscheduledVerdict({ rainInches: 0.85, forecastRainInches: 0.2, targetInches: 0.25, grassLabel: 'St. Augustine', restriction: oneDayPolicy, recentWaterInVisit: true });
    expect(fertVerdict).toMatch(/recent Waves lawn visit/i);
    expect(fertVerdict).not.toMatch(/skip your turf watering/i);

    const sodVerdict = buildUnscheduledVerdict({ rainInches: 0.85, forecastRainInches: 0.2, targetInches: 0.25, grassLabel: 'St. Augustine', restriction: oneDayPolicy, hasNewSod: true });
    expect(sodVerdict).toMatch(/new-sod watering schedule/i);
    expect(sodVerdict).not.toMatch(/skip your turf watering/i);
  });

  test('unscheduled verdict checks restriction policy and avoids hardcoding hours when policy missing or prohibiting', () => {
    expect(buildUnscheduledVerdict({ rainInches: 0.05, forecastRainInches: 0.1, targetInches: 0.75, grassLabel: 'St. Augustine', restriction: null })).toBe('');

    const prohibited = buildUnscheduledVerdict({ rainInches: 0.05, forecastRainInches: 0.1, targetInches: 0.75, grassLabel: 'St. Augustine', restriction: { maxDaysPerWeek: 0 } });
    expect(prohibited).toMatch(/not permitted/i);

    const wet = buildUnscheduledVerdict({ rainInches: 0.71, forecastRainInches: 0.14, targetInches: 0.25, grassLabel: 'St. Augustine', restriction: oneDayPolicy });
    expect(wet).toContain('This week: skip your turf watering.');
    expect(wet).toContain('If blades fold');

    const dry = buildUnscheduledVerdict({ rainInches: 0.05, forecastRainInches: 0.1, targetInches: 0.75, grassLabel: 'St. Augustine', restriction: oneDayPolicy });
    expect(dry).toContain('This week: run one normal watering cycle on your allowed day.');
    expect(dry).not.toMatch(/tuna can/i);

    const rainyForecast = buildUnscheduledVerdict({ rainInches: 0.05, forecastRainInches: 0.8, targetInches: 0.75, grassLabel: 'St. Augustine', restriction: oneDayPolicy });
    expect(rainyForecast).toContain('watch the rain first');
    expect(rainyForecast).toContain('run one normal watering cycle');

    const unrestricted = { unrestricted: true, maxDaysPerWeek: 7, noHourRestriction: true };
    const dryFree = buildUnscheduledVerdict({ rainInches: 0.05, forecastRainInches: 0.1, targetInches: 0.75, grassLabel: 'St. Augustine', restriction: unrestricted });
    expect(dryFree).toContain('This week: run one normal watering cycle. Start watering between 4 and 6 AM');
    expect(dryFree).not.toMatch(/allowed day|permitted|assigned|SWFWMD/i);
    const wetFree = buildUnscheduledVerdict({ rainInches: 0.85, forecastRainInches: 0.1, targetInches: 0.25, grassLabel: 'St. Augustine', restriction: unrestricted });
    expect(wetFree).toContain('run one normal watering cycle.');
    expect(wetFree).not.toMatch(/allowed day/i);
    const forecastFree = buildUnscheduledVerdict({ rainInches: 0.05, forecastRainInches: 0.8, targetInches: 0.75, grassLabel: 'St. Augustine', restriction: unrestricted });
    expect(forecastFree).toContain('If ½" or more falls before you water, skip your run. Otherwise run one normal watering cycle. Start watering between 4 and 6 AM');
    expect(forecastFree).not.toMatch(/allowed day/i);
  });

  test('customerHasActiveNewSod uses Eastern calendar days (0..45) and respects rooted date', () => {
    expect(customerHasActiveNewSod({ sod_laid_on: '2026-11-20', sod_rooted_on: null }, now)).toBe(true);
    expect(customerHasActiveNewSod({ sod_laid_on: '2026-11-20', sod_rooted_on: '2026-12-01' }, now)).toBe(false);
    expect(customerHasActiveNewSod({ sod_laid_on: '2026-09-01', sod_rooted_on: null }, now)).toBe(false);
    expect(customerHasActiveNewSod({ sod_laid_on: '2026-12-08', sod_rooted_on: null }, now)).toBe(false);
  });

  test('template migrations add {{verdict_callout}}, trim blog dump to 1 link, and update custom text bodies', () => {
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

    expect(finalizeMigration.__private.withTextBody('Custom body')).toBe('{{verdict_callout}}\n\nCustom body');
    expect(finalizeMigration.__private.withTextBody('{{verdict_callout}}\n\nAlready has it')).toBe('{{verdict_callout}}\n\nAlready has it');
    expect(finalizeMigration.__private.withTextBody(null)).toBeNull();
  });
});
