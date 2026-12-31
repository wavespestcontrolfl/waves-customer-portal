const { CALL_MOVE_SCHEMA, buildCallMoveText, checkCallMove } = require('../services/call-move-reader');

// Monday, 10 AM Eastern.
const now = new Date('2026-11-09T15:00:00Z');
const transcript = 'Agent: Can you do tomorrow at two?\nCaller: Yes, two o\'clock works.\nAgent: Great, I\'ll see you then.';
const visit = (over = {}) => ({
  id: 'v1', scheduled_date: '2026-11-12', window_start: '09:00:00', status: 'confirmed', service_type: 'Quarterly Pest Control', address: '1 Test St', ...over,
});
const answer = (over = {}) => ({
  verdict: 'move', visit_id: 'v1', new_date: '2026-11-10', time: 'exact', new_start: '14:00',
  staff_quote: 'Great, I’ll see you then', caller_quote: 'yes two o’clock works', day_quote: 'tomorrow at two', reason: 'Both agreed.', ...over,
});
const check = (over = {}, visits = [visit()], said = transcript) => checkCallMove({ answer: answer(over), visits, transcript: said, now });

describe('checkCallMove', () => {
  test('moves the named visit to the agreed hour', () => {
    expect(check()).toEqual({
      action: 'move', visitId: 'v1', from: { date: '2026-11-12', start: '09:00' }, newDate: '2026-11-10', time: 'exact', newStart: '14:00',
    });
  });

  test('moves a visit Waves missed on an earlier day', () => {
    expect(check({}, [visit({ scheduled_date: '2026-11-07' })])).toMatchObject({ action: 'move', from: { date: '2026-11-07' } });
  });

  test('keeps a loose time open for the route to pick', () => {
    expect(check({ time: 'morning', new_start: null })).toMatchObject({ action: 'move', time: 'morning', newStart: null });
  });

  test('takes a one-word yes from the customer', () => {
    const said = 'Agent: Can you do tomorrow at two?\nCaller: Okay.\nAgent: Great, I\'ll see you then.';
    expect(check({ caller_quote: 'Okay.' }, [visit()], said)).toMatchObject({ action: 'move', newDate: '2026-11-10' });
  });

  test('does nothing when the visit already has that time', () => {
    expect(check({}, [visit({ scheduled_date: '2026-11-10', window_start: '14:00:00' })])).toEqual({ action: 'none' });
    expect(check({ verdict: 'none' })).toEqual({ action: 'none' });
  });

  test.each([['afternoon', '14:00:00', 'none'], ['any', '14:00:00', 'none'], ['morning', '14:00:00', 'move'], ['afternoon', '09:00:00', 'move']])(
    'the same day, "%s", for a visit at %s: %s', (time, start, action) => {
      expect(check({ time, new_start: null }, [visit({ scheduled_date: '2026-11-10', window_start: start })]).action).toBe(action);
    });

  test.each([
    ['reader_not_sure', { verdict: 'person' }],
    ['visit_not_on_books', { visit_id: 'made-up' }],
    ['time_unclear', { time: null }],
    ['time_unclear', { time: 'morning', new_start: '09:00' }],
    ['start_not_on_the_hour', { new_start: '14:30' }],
    ['start_outside_work_hours', { new_start: '02:00' }],
    ['day_unclear', { new_date: 'Tuesday' }],
    ['new_day_has_passed', { new_date: '2026-11-08' }],
    ['new_day_too_far', { new_date: '2027-03-01' }],
    ['new_time_has_passed', { new_date: '2026-11-09', new_start: '09:00' }],
    ['staff_words_not_found', { staff_quote: 'We moved it for you' }],
    ['caller_words_not_found', { caller_quote: null }],
    ['caller_words_not_found', { caller_quote: '...' }],
    ['caller_words_not_found', { caller_quote: 'works' }],
    ['caller_words_not_found', { caller_quote: 'Okay' }],
    ['staff_words_not_found', { staff_quote: 'Yes' }],
    ['day_words_not_found', { day_quote: 'yes' }],
    ['day_words_not_found', { day_quote: 'Friday at two' }],
  ])('sends it to a person: %s', (reason, over) => {
    expect(check(over)).toEqual({ action: 'person', reason });
  });

  test.each([
    ['visit_not_movable', [visit({ status: 'completed' })]],
    ['grouped_visit', [visit({ visit_id: 'g1' })]],
    ['visit_too_old', [visit({ scheduled_date: '2026-09-01' })]],
    ['more_than_one_home', [visit(), visit({ id: 'v2', scheduled_date: '2026-11-20', address: '2 Test St' })]],
    ['two_visits_that_day', [visit(), visit({ id: 'v2' })]],
    ['already_a_visit_that_day', [visit(), visit({ id: 'v2', scheduled_date: '2026-11-10' })]],
  ])('sends it to a person: %s', (reason, visits) => {
    expect(check({}, visits)).toEqual({ action: 'person', reason });
  });
});

describe('buildCallMoveText', () => {
  test('shows the call in Eastern time and marks a missed visit', () => {
    const text = buildCallMoveText({ callAt: '2026-11-10T03:00:00Z', direction: 'inbound', visits: [visit({ scheduled_date: '2026-11-07' })], transcript });
    expect(text).toContain('Monday, November 9, 2026 at 10:00 PM Eastern (2026-11-09)');
    expect(text).toContain('Saturday 2026-11-07 09:00 | Quarterly Pest Control | still open, day has passed');
    expect(text).toContain(transcript);
  });
});

test('every answer field is required, so a skipped one is refused', () => {
  expect([...CALL_MOVE_SCHEMA.required].sort()).toEqual(Object.keys(CALL_MOVE_SCHEMA.properties).sort());
});
