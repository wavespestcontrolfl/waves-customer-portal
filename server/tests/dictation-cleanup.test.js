const {
  cleanupDictationTranscript,
  shouldSkipShortCleanup,
  MIN_CLEANUP_CHARS,
  _extractOutputText,
  _isPlausibleCleanup,
} = require('../services/dictation-cleanup');

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

describe('dictation-cleanup', () => {
  const originalKey = process.env.OPENAI_API_KEY;
  const originalModel = process.env.OPENAI_DICTATION_CLEANUP_MODEL;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.OPENAI_API_KEY = 'test-key';
    delete process.env.OPENAI_DICTATION_CLEANUP_MODEL;
  });

  afterAll(() => {
    if (originalKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalKey;
    if (originalModel === undefined) delete process.env.OPENAI_DICTATION_CLEANUP_MODEL;
    else process.env.OPENAI_DICTATION_CLEANUP_MODEL = originalModel;
  });

  test('skips short transcripts under MIN_CLEANUP_CHARS without calling OpenAI', async () => {
    const fetchImpl = jest.fn();
    const res = await cleanupDictationTranscript('Done.', { fetchImpl });
    expect(res).toEqual({ text: 'Done.', cleaned: false });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(MIN_CLEANUP_CHARS).toBe(12);
  });

  test('returns raw text when OPENAI_API_KEY is missing', async () => {
    delete process.env.OPENAI_API_KEY;
    const fetchImpl = jest.fn();
    const res = await cleanupDictationTranscript('Um treated the lanai for ghost ants', { fetchImpl });
    expect(res).toEqual({ text: 'Um treated the lanai for ghost ants', cleaned: false });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('cleans fillers and self-corrections on happy path with store: false', async () => {
    const fetchImpl = jest.fn(async () => ({
      ok: true,
      json: async () => ({ status: 'completed', output_text: 'Move the visit to Wednesday morning.' }),
    }));
    const res = await cleanupDictationTranscript('Um move the visit to Tuesday, no wait Wednesday morning', { fetchImpl });
    expect(res).toEqual({ text: 'Move the visit to Wednesday morning.', cleaned: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetchImpl.mock.calls[0][1].body);
    expect(body.model).toBe('gpt-5.6-luna');
    expect(body.store).toBe(false);
    expect(body.reasoning).toEqual({ effort: 'none' });
    expect(body.max_output_tokens).toBeGreaterThanOrEqual(1024);
  });

  test('passes verified customer/staff names and SMS channel into instructions and rejects mutated facts', async () => {
    const fetchImpl = jest.fn(async () => ({
      ok: true,
      json: async () => ({ status: 'completed', output_text: 'Hi Toma, see you tomorrow at 7 AM.' }),
    }));
    const res = await cleanupDictationTranscript('Hi Thomas, see you tomorrow at 7 AM.', {
      fetchImpl,
      channel: 'sms',
      context: { customerNames: ['Toma Popescu', 'Toma'], staffNames: ['Adam Benetti'] },
    });
    expect(res).toEqual({ text: 'Hi Toma, see you tomorrow at 7 AM.', cleaned: true });
    const body = JSON.parse(fetchImpl.mock.calls[0][1].body);
    expect(body.instructions).toContain('Toma Popescu');
    expect(body.instructions).toContain('Channel: Customer SMS reply');

    // Rejects cleanup if it alters a protected dollar amount, gate code, or negation.
    const badPriceFetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ status: 'completed', output_text: 'The quote is $61.00 and I did treat the yard.' }),
    }));
    const rawFact = 'The quote is $61.33 and I did not treat the yard.';
    expect(await cleanupDictationTranscript(rawFact, { fetchImpl: badPriceFetch })).toEqual({ text: rawFact, cleaned: false });
  });

  test('rejects incomplete responses with partial text and returns the full original transcript', async () => {
    const raw = 'Treated the kitchen, garage, and perimeter for ghost ants and swept all eaves.';
    const incompleteFetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output_text: 'Treated the kitchen,' }),
    }));
    expect(await cleanupDictationTranscript(raw, { fetchImpl: incompleteFetch })).toEqual({ text: raw, cleaned: false });
  });

  test('fails open to raw text on HTTP error or network failure', async () => {
    const raw = 'Uh customer wants us back on Friday afternoon.';
    const badHttp = jest.fn(async () => ({ ok: false, status: 503 }));
    expect(await cleanupDictationTranscript(raw, { fetchImpl: badHttp })).toEqual({ text: raw, cleaned: false });

    const netErr = jest.fn(async () => { throw new Error('timeout'); });
    expect(await cleanupDictationTranscript(raw, { fetchImpl: netErr })).toEqual({ text: raw, cleaned: false });
  });

  test('fails open when output is implausibly long or has meta-commentary', async () => {
    const raw = 'Um treated the kitchen for ants.';
    const metaFetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ output_text: 'Here is the cleaned text: Treated the kitchen for ants.' }),
    }));
    expect(await cleanupDictationTranscript(raw, { fetchImpl: metaFetch })).toEqual({ text: raw, cleaned: false });

    const hugeFetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ status: 'completed', output_text: 'Treated the kitchen for ants. '.repeat(20) }),
    }));
    expect(await cleanupDictationTranscript(raw, { fetchImpl: hugeFetch })).toEqual({ text: raw, cleaned: false });

    const truncatedFetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ status: 'completed', output_text: 'Treated.' }),
    }));
    const longRaw = 'Treated the kitchen, swept the eaves, and checked all exterior bait stations.';
    expect(await cleanupDictationTranscript(longRaw, { fetchImpl: truncatedFetch })).toEqual({ text: longRaw, cleaned: false });
  });

  test('extracts nested output[].content[].text and validates plausibility', () => {
    expect(_extractOutputText({ output: [{ content: [{ text: 'Clean note.' }] }] })).toBe('Clean note.');
    expect(_isPlausibleCleanup('short raw note here', '')).toBe(false);
    expect(_isPlausibleCleanup('short raw note here', 'Clean note.')).toBe(true);
  });

  test('skips LLM cleanup for clean <=5-word clips while keeping fillers, self-corrections, and uncertain names', async () => {
    const fetchImpl = jest.fn();
    expect(shouldSkipShortCleanup('On my way now.')).toBe(true);
    expect(shouldSkipShortCleanup('Gate code is 4829#.')).toBe(true);
    expect(shouldSkipShortCleanup('Um on my way now')).toBe(false);
    expect(shouldSkipShortCleanup('Tuesday, no wait Wednesday')).toBe(false);
    expect(shouldSkipShortCleanup('Tomorrow, make that today')).toBe(false);
    expect(shouldSkipShortCleanup('Outside, make that inside')).toBe(false);
    expect(shouldSkipShortCleanup('Appointment scheduled tomorrow, correction, today.')).toBe(false);
    expect(shouldSkipShortCleanup('Hi Thomas, see you soon', { customerNames: ['Toma Popescu'] })).toBe(false);
    expect(shouldSkipShortCleanup('Hi thomas, see you tomorrow.', { customerNames: ['Toma Popescu'] })).toBe(false);
    expect(shouldSkipShortCleanup('Hi, thomas, see you tomorrow.', { customerNames: ['Toma Popescu'] })).toBe(false);
    expect(shouldSkipShortCleanup('Hi Jo, thanks.', { customerNames: ['Joe Sample'] })).toBe(false);
    expect(shouldSkipShortCleanup('Hi Bo, thanks.', { customerNames: ['Beau Sample'] })).toBe(false);
    expect(shouldSkipShortCleanup('Hi An, thanks.', { customerNames: ['Ann Sample'] })).toBe(false);
    expect(shouldSkipShortCleanup('Good morning Jo.', { customerNames: ['Joe Sample'] })).toBe(false);
    expect(shouldSkipShortCleanup('Hey, Mr. Jo.', { customerNames: ['Joe Sample'] })).toBe(false);
    expect(shouldSkipShortCleanup('See you soon Bo.', { customerNames: ['Beau Sample'] })).toBe(false);
    expect(shouldSkipShortCleanup('Bo, see you tomorrow.', { customerNames: ['Beau Sample'] })).toBe(false);
    expect(shouldSkipShortCleanup('Thank you, bo.', { customerNames: ['Beau Sample'] })).toBe(false);
    expect(shouldSkipShortCleanup('Thomas, see you soon', { customerNames: ['Toma Popescu'] })).toBe(false);
    expect(shouldSkipShortCleanup('On my way now.', { customerNames: ['Toma Popescu'] })).toBe(true);
    expect(shouldSkipShortCleanup('Gate locked and all set.', { customerNames: ['Toma Popescu'] })).toBe(true);

    const res = await cleanupDictationTranscript('On my way there now.', { fetchImpl });
    expect(res).toEqual({ text: 'On my way there now.', cleaned: false });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
