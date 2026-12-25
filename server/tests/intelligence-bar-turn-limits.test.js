const { create, TIME_LIMIT_MS, WRAP_UP_AT_MS } = require('../services/intelligence-bar/turn-limits');

const NOTHING = { choices: null, cards: 0, saved: 0, uncertain: false };
const history = [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: '{}' }] }];
function limitsAt(maxRounds = 12) {
  const clock = { ms: 0 };
  return { clock, limits: create({ maxRounds, startedAt: 0, now: () => clock.ms }) };
}

test('time: the next turn after 48 s is the last and has tools off; past 60 s no turn starts at all', () => {
  const { clock, limits } = limitsAt();
  expect(limits.mayStart(0)).toBe(true);
  expect(limits.turn()).toMatchObject({ toolsOff: false, toolChoice: {} });
  clock.ms = WRAP_UP_AT_MS;
  expect(limits.mayStart(1)).toBe(true);
  const last = limits.turn();
  expect(last.toolChoice).toEqual({ tool_choice: { type: 'none' } });
  expect(last.messages(history).at(-1).content.at(-1).text).toMatch(/^\[Time limit reached/);
  expect(limits.mayStart(2)).toBe(false);

  const slow = limitsAt();
  slow.limits.mayStart(0); slow.limits.turn();
  slow.clock.ms = TIME_LIMIT_MS;
  expect(slow.limits.mayStart(1)).toBe(false);
  expect(slow.limits.stepLimitReached).toBe(false);
  expect(slow.limits.closing({ ...NOTHING, saved: 1, cards: 2 }))
    .toBe('I stopped at the 60 second limit, before I had an answer. 1 change was saved. 2 cards wait for your Confirm.');
});

test('what ended a question with no answer is named for the gap list; an answered one has none', () => {
  const { limits } = limitsAt(2);
  limits.mayStart(0); limits.turn(); limits.noteReply('');
  limits.mayStart(1); limits.turn(); limits.noteReply('');
  expect(limits.ending()).toBe('tool_loop_exhausted');
  expect(limits.ending(['Friday', 'Monday'])).toBeNull(); // buttons are on screen: a question, not a failure
  expect(limits.ending(['Friday', 'Monday'], 1)).toBe('tool_loop_exhausted'); // a card took their place
  const slow = limitsAt();
  slow.limits.mayStart(0); slow.limits.turn();
  slow.clock.ms = TIME_LIMIT_MS;
  slow.limits.mayStart(1);
  expect(slow.limits.ending()).toBe('answer_time_limit');
  const fine = limitsAt();
  fine.limits.mayStart(0); fine.limits.turn(); fine.limits.noteReply('Friday.');
  expect(fine.limits.ending()).toBeNull();
});

test('a slow first turn is never refused: a question always gets one', () => {
  const { clock, limits } = limitsAt();
  clock.ms = TIME_LIMIT_MS * 2;
  expect(limits.mayStart(0)).toBe(true);
});

test('only the last step says that every step was used', () => {
  const { limits } = limitsAt(2);
  limits.mayStart(0); limits.turn();
  expect(limits.stepLimitReached).toBe(false);
  limits.mayStart(1); limits.turn();
  expect(limits.stepLimitReached).toBe(true);
  expect(limits.mayStart(2)).toBe(false);
  expect(limits.closing(NOTHING)).toBe('I used all 2 steps and still had no answer. Try a smaller question. Nothing was changed.');
});

test('an empty reply is asked again once, and with tools off as soon as any tool has run', () => {
  const { limits } = limitsAt();
  limits.mayStart(0); limits.turn();
  limits.noteCall('a', 'Look up a customer', false);
  limits.mayStart(1); limits.turn();
  limits.noteReply('  ');
  expect(limits.mayStart(2)).toBe(true);
  expect(limits.turn().toolsOff).toBe(true);
  limits.noteReply('');
  expect(limits.mayStart(3)).toBe(false);
  expect(limits.noReply).toBe(true);
  expect(limits.closing({ ...NOTHING, uncertain: true })).toContain('Check it before you ask again.');
});

test('two different failures go on; the same one twice does not', () => {
  const { limits } = limitsAt();
  limits.mayStart(0); limits.turn();
  limits.noteCall('a', 'Look up a customer', true);
  limits.noteCall('b', 'Look up a customer', true);
  limits.mayStart(1);
  expect(limits.turn().toolsOff).toBe(false);
  limits.noteCall('a', 'Look up a customer', true);
  limits.mayStart(2);
  expect(limits.turn().toolsOff).toBe(true);
  expect(limits.closing(NOTHING)).toMatch(/^I stopped because the same step failed twice: Look up a customer\./);
});

test('an answer ends the question; a card beside choices is what the closing text names', () => {
  const { limits } = limitsAt();
  limits.mayStart(0); limits.turn();
  limits.noteReply('Done.');
  expect(limits.mayStart(1)).toBe(false);
  expect(limits.noReply).toBe(false);
  expect(limits.closing({ ...NOTHING, choices: ['A', 'B'] })).toBe('Which one do you want?');
  expect(limits.closing({ ...NOTHING, choices: ['A', 'B'], cards: 1 })).toContain('1 card waits');
});
