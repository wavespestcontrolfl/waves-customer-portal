/** What a social video keeps of a clip, and the words drawn on it. */
const { planCut, captionScript } = require('../services/social-videos/cut');
const { transcribeGeminiClip } = require('../services/llm/gemini-transcribe');

const say = (...parts) => parts.map(([text, start, end = start + 0.3]) => ({ text, start, end }));
const rounded = (value) => JSON.parse(JSON.stringify(value, (_key, v) => (typeof v === 'number' ? Math.round(v * 100) / 100 : v)));
const spokenLines = (script) => script.split('\n').filter((line) => line.includes(',Caption,'));

describe('planCut', () => {
  it('drops the start, an um and a long pause, and moves the words to match', () => {
    const plan = rounded(planCut(say(['This', 2], ['um,', 2.4], ['is', 2.8], ['it.', 3.2], ['Now', 6])));
    expect(plan.keep).toEqual([{ start: 1.88, end: 2.4 }, { start: 2.7, end: 3.62 }, { start: 5.88, end: 6.42 }]);
    expect(plan.words).toEqual([
      { text: 'This', start: 0.12, end: 0.42 }, { text: 'is', start: 0.62, end: 0.92 }, { text: 'it.', start: 1.02, end: 1.32 }, { text: 'Now', start: 1.56, end: 1.86 },
    ]);
    expect(plan.seconds).toBe(1.98);
  });

  it('keeps a short pause', () => {
    expect(planCut(say(['one', 1], ['two', 1.8])).keep).toHaveLength(1);
  });

  it('takes the sound of an um out also when it sits tight between two words', () => {
    const plan = planCut(say(['This', 1, 1.3], ['um', 1.31, 1.4], ['works', 1.41, 1.8]));
    expect(rounded(plan.keep)).toEqual([{ start: 0.88, end: 1.31 }, { start: 1.4, end: 1.92 }]);
    expect(rounded(planCut(say(['one', 1, 1.3], ['uh', 1.28, 1.45], ['two', 1.42, 1.7])).keep)).toEqual([{ start: 0.88, end: 1.3 }, { start: 1.42, end: 1.82 }]);
  });

  it('keeps nothing of a clip with only ums, or of words without times', () => {
    expect(planCut(say(['Um', 1], ['uhh', 2])).keep).toEqual([]);
    expect(planCut([{ text: 'hello', start: NaN, end: NaN }]).words).toEqual([]);
  });
});

describe('captionScript', () => {
  it('lights the word being said and starts a new caption after a sentence', () => {
    const lines = spokenLines(captionScript({ words: say(['Hi', 0], ['there.', 0.4], ['Next', 1]) }));
    expect(lines).toEqual([
      'Dialogue: 0,0:00:00.00,0:00:00.40,Caption,,0,0,0,,{\\c&H0000D7FF&}Hi{\\c&H00FFFFFF&} there.',
      'Dialogue: 0,0:00:00.40,0:00:01.00,Caption,,0,0,0,,Hi {\\c&H0000D7FF&}there.{\\c&H00FFFFFF&}',
      'Dialogue: 0,0:00:01.00,0:00:01.90,Caption,,0,0,0,,{\\c&H0000D7FF&}Next{\\c&H00FFFFFF&}',
    ]);
  });

  it('puts the headline up first, in two even lines, and none without one', () => {
    expect(captionScript({ words: [], headline: 'Wasps by your front door?' }))
      .toContain('0:00:00.00,0:00:02.50,Headline,,0,0,0,,Wasps by your\\Nfront door?');
    expect(captionScript({ words: say(['Hi', 0]) })).not.toContain(',Headline,,');
  });

  it('draws spoken braces and slashes as spaces, never as commands', () => {
    expect(spokenLines(captionScript({ words: say(['{\\fs400}big', 0]) }))[0]).not.toContain('\\fs400');
  });
});

describe('word times from Gemini Transcribe', () => {
  const word = (text, start, end) => ({ type: 'word_info', text, start_offset: start, end_offset: end });
  const hear = async (options) => {
    const fetchImpl = jest.fn(async () => ({
      ok: true,
      json: async () => ({ status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Hi there', annotations: [word('Hi', '0.100s', '0.4s'), word('there', '0.5s', '1s')] }] }] }),
    }));
    const heard = await transcribeGeminiClip({ buffer: Buffer.from('x'), apiKey: 'k', fetchImpl, ...options });
    return { heard, config: JSON.parse(fetchImpl.mock.calls[0][1].body).generation_config.transcription_config };
  };

  it('asks for them only when wanted, and reads them as seconds', async () => {
    const { heard, config } = await hear({ wordTimes: true });
    expect(config.mode).toEqual({ type: 'verbatim', timestamp_granularities: ['word'] });
    expect(heard.timedWords).toEqual([{ text: 'Hi', start: 0.1, end: 0.4 }, { text: 'there', start: 0.5, end: 1 }]);
    const plain = await hear();
    expect(plain.config).toEqual({ language_codes: ['en-US'] });
    expect(plain.heard).not.toHaveProperty('timedWords');
  });
});
