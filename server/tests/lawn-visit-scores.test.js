const visit = require('../services/lawn-visit-scores');
const { NO_OBSERVATIONS } = require('../services/lawn-visit-customer-copy');
const { sev, complete } = require('./helpers/lawn-visit-fixtures');

describe('legacy score derivation', () => {
  test('preserves the existing units and derives stress from the worst known signal', () => {
    const result = visit.deriveLegacyScores(complete(
      sev({ fungal_activity: 'minor', insect_damage: 'unknown', drought_stress: 'moderate', mechanical_damage: 'none', thatch_visibility: 'moderate', overwatering_signal: 'yes' }),
    ));
    expect(result).toEqual({
      fungus_control: 75, thatch_level: 60, stress_damage: 50,
      overwatering_signal: true, drought_stress: 'moderate', observations: NO_OBSERVATIONS,
    });
  });

  test('unknown signals and unavailable analysis never become healthy defaults', () => {
    const result = visit.deriveLegacyScores(complete(
      sev({ fungal_activity: 'unknown', insect_damage: 'unknown', drought_stress: 'unknown', mechanical_damage: 'unknown', thatch_visibility: 'unknown', overwatering_signal: 'unknown' }),
    ));
    expect(result).toMatchObject({ fungus_control: null, thatch_level: null, stress_damage: null, drought_stress: null, overwatering_signal: false });
    expect(visit.deriveLegacyScores({ status: 'unavailable' })).toBeNull();
    expect(visit.deriveLegacyScores(null)).toBeNull();
  });

  test('what the assessment row keeps: the words, never a number, and never the raw model prose', () => {
    const analysis = { ...complete(sev({ drought_stress: 'minor', overwatering_signal: 'yes', fungal_activity: 'severe' })), observations: 'Private field notes that must stay internal.' };
    expect(visit.withoutScores(visit.deriveLegacyScores(analysis))).toEqual({ overwatering_signal: true, drought_stress: 'minor', observations: NO_OBSERVATIONS });
    expect(visit.withoutScores(null)).toBeNull();
  });
});

test('calibration leaves out a sub-score that holds no reading, so one Condition entry counts once', () => {
  const final = { turf_density: 70, fungus_control: 80, thatch_level: 85, stress_damage: 80 };
  expect(visit.calibrationScores(final, ['fungus_control', 'thatch_level'])).toEqual({ ...final, fungus_control: null, thatch_level: null });
  expect(visit.calibrationScores(final, undefined)).toEqual(final);
});
