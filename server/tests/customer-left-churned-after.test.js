// When a churn counts as "after" a call, a text or a promise (customer-stages.js churnedAfter): the one rule every
// staff reminder reads. Times are ET; 2026-12-28 is EST.
const { churnedAfter } = require('../services/customer-stages');

const churned = (over = {}) => ({ pipeline_stage: 'churned', churned_at: '2026-12-28', pipeline_stage_changed_at: '2026-12-28T19:30:00Z', ...over });

describe('churnedAfter', () => {
  test('a churn on a later day counts, with or without the exact time', () => {
    expect(churnedAfter(churned(), '2026-12-23T20:00:00Z')).toBeInstanceOf(Date);
    expect(churnedAfter(churned({ pipeline_stage_changed_at: null }), '2026-12-23T20:00:00Z')).toBeInstanceOf(Date);
  });

  test('on the same day the exact time decides: cancelled later than the call counts, a call after the cancel does not', () => {
    expect(churnedAfter(churned(), '2026-12-28T18:00:00Z')).toEqual(new Date('2026-12-28T19:30:00Z'));
    expect(churnedAfter(churned(), '2026-12-28T21:00:00Z')).toBeNull();
  });

  test('on the same day with no churn time, or a stage changed again since, nothing is assumed', () => {
    expect(churnedAfter(churned({ pipeline_stage_changed_at: null }), '2026-12-28T18:00:00Z')).toBeNull();
    expect(churnedAfter(churned({ pipeline_stage: 'dormant' }), '2026-12-28T18:00:00Z')).toBeNull();
  });

  test('an earlier churn, no churn, no customer and no start time are never "left since"', () => {
    expect(churnedAfter(churned(), '2026-12-29T15:00:00Z')).toBeNull();
    expect(churnedAfter(churned({ churned_at: null }), '2026-12-23T20:00:00Z')).toBeNull();
    expect(churnedAfter(undefined, '2026-12-23T20:00:00Z')).toBeNull();
    expect(churnedAfter(churned(), null)).toBeNull();
  });
});
