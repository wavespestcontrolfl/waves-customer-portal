/**
 * fast-mode.js (INTELLIGENCE_BAR_EFFORT): the Intelligence Bar call helper and
 * per-call effort override.
 */
const MODELS = require('../config/models');
const { createIbMessage, ibRequestedEffort } = require('../services/intelligence-bar/fast-mode');

function makeAnthropic() {
  return {
    messages: { create: jest.fn(async () => ({ id: 'std', usage: {} })) },
    beta: { messages: { create: jest.fn(async () => ({ id: 'beta', usage: {} })) } },
  };
}

const SAMPLE_PARAMS = {
  model: MODELS.FLAGSHIP,
  max_tokens: 1024,
  messages: [{ role: 'user', content: 'hi' }],
};

describe('createIbMessage', () => {
  test('calls the plain standard messages.create with params and options', async () => {
    const anthropic = makeAnthropic();
    const opts = { headers: { 'anthropic-beta': 'inline-tools-2026-09-15' } };
    const res = await createIbMessage(anthropic, SAMPLE_PARAMS, opts);
    expect(res.id).toBe('std');
    expect(anthropic.messages.create).toHaveBeenCalledWith(SAMPLE_PARAMS, opts);
    expect(anthropic.beta.messages.create).not.toHaveBeenCalled();
  });
});

describe('ibRequestedEffort', () => {
  test('unset, empty or invalid reads undefined; valid effort levels pass through lowercased', () => {
    expect(ibRequestedEffort({})).toBeUndefined();
    expect(ibRequestedEffort({ INTELLIGENCE_BAR_EFFORT: '' })).toBeUndefined();
    expect(ibRequestedEffort({ INTELLIGENCE_BAR_EFFORT: 'ultra' })).toBeUndefined();
    for (const [raw, want] of [['low', 'low'], ['HIGH', 'high'], [' xhigh ', 'xhigh'], ['max', 'max']]) {
      expect(ibRequestedEffort({ INTELLIGENCE_BAR_EFFORT: raw })).toBe(want);
    }
  });
});
