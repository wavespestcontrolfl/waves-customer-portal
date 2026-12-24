const {
  ACTIVITY_SCALE_LABELS, ACTIVITY_SCALE_NAMES, activityRatingAllowed, loadActivityRatingSettings,
} = require('../services/technician-activity-rating');

function fakeKnex(rowOrError) {
  const builder = {
    where: jest.fn(() => builder),
    first: jest.fn(async () => {
      if (rowOrError instanceof Error) throw rowOrError;
      return rowOrError;
    }),
  };
  return jest.fn(() => builder);
}

describe('technician activity rating settings', () => {
  test('six fixed names, one per tap', () => {
    expect(ACTIVITY_SCALE_LABELS).toEqual(['None', 'Very Low', 'Low', 'Moderate', 'Elevated', 'High']);
    expect(ACTIVITY_SCALE_NAMES).toEqual(['none', 'very low', 'low', 'moderate', 'elevated', 'high']);
  });

  test('the saved choice still decides who may rate, and on which lines', async () => {
    const off = await loadActivityRatingSettings(fakeKnex({ allow_technician_client_rating_entry: false, enabled_service_lines: ['pest'] }));
    expect(activityRatingAllowed({ settings: off, serviceLine: 'pest' })).toBe(false);
    const on = await loadActivityRatingSettings(fakeKnex({ allow_technician_client_rating_entry: true, enabled_service_lines: ['pest'] }));
    expect(activityRatingAllowed({ settings: on, serviceLine: 'pest' })).toBe(true);
    expect(activityRatingAllowed({ settings: on, serviceLine: 'mosquito' })).toBe(false);
  });

  test('no saved row, or a failed read: pest and mosquito', async () => {
    for (const source of [undefined, new Error('relation does not exist')]) {
      const settings = await loadActivityRatingSettings(fakeKnex(source));
      expect(activityRatingAllowed({ settings, serviceLine: 'pest' })).toBe(true);
      expect(activityRatingAllowed({ settings, serviceLine: 'mosquito' })).toBe(true);
      expect(activityRatingAllowed({ settings, serviceLine: 'lawn' })).toBe(false);
    }
  });

  test('an empty line list means every line; no settings means no', () => {
    expect(activityRatingAllowed({ settings: { entryAllowed: true, enabledServiceLines: [] }, serviceLine: 'lawn' })).toBe(true);
    expect(activityRatingAllowed({ serviceLine: 'pest' })).toBe(false);
  });
});
