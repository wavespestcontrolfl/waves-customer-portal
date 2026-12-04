/**
 * Regression: #2814 moved WORKHORSE from claude-opus-4-8 to claude-sonnet-5
 * (2026-07-18). On real feed-sized inputs that model can lead with a thinking
 * block, which has no `.text` — so `response.content[0].text` read as '' and
 * extractEventsWithClaude threw "Claude did not return parseable JSON" while a
 * complete extraction sat in content[1].
 *
 * Effect in prod: every Claude-backed event source failed 7 consecutive days
 * (10 sources, last good pull 2026-07-17), which starved the newsletter
 * autopilot to 1 eligible event and skipped the week of 07-21. Only the ical
 * sources — which never call Claude — kept succeeding.
 */

const mockCreate = jest.fn();

jest.mock('@anthropic-ai/sdk', () => {
  return jest.fn().mockImplementation(() => ({
    messages: { create: mockCreate },
  }));
});
jest.mock('../services/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));
jest.mock('../models/db', () => jest.fn());
// Keep the real ledger helpers, but spy on failCall so the "answered nothing
// usable" tests below can assert dispatchWithFallback flips the ledger row.
jest.mock('../services/llm-dispatch-metrics', () => {
  const actual = jest.requireActual('../services/llm-dispatch-metrics');
  return { ...actual, recordCall: jest.fn(() => 'call-row-1'), failCall: jest.fn() };
});

const { extractEventsWithClaude } = require('../services/event-ingestion');
const { failCall, recordCall } = require('../services/llm-dispatch-metrics');

const SOURCE = { id: 'src-1', name: 'Manatee Chamber — Upcoming Events', coverage_geo: ['bradenton'] };
const OPTS = { mode: 'articles', maxEvents: 15 };
// In the prompt's own event shape (title / startAt / city) — malformed
// members are filtered out of the extraction since Codex review on #4884.
const EVENTS_JSON = JSON.stringify({
  events: [
    { title: 'Business After Hours', startAt: '2026-08-05T17:30:00-04:00', city: 'bradenton' },
    { title: 'Chamber Breakfast', startAt: '2026-08-12T07:30:00-04:00', city: 'bradenton' },
  ],
});

describe('event extraction: thinking-block tolerance', () => {
  const OLD_KEY = process.env.ANTHROPIC_API_KEY;
  const OLD_OPENAI = process.env.OPENAI_API_KEY;
  beforeAll(() => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    delete process.env.OPENAI_API_KEY;
  });
  afterAll(() => {
    if (OLD_KEY === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = OLD_KEY;
    if (OLD_OPENAI === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = OLD_OPENAI;
  });
  beforeEach(() => jest.clearAllMocks());

  test('extracts when the model leads with a thinking block (the 07-18 regression)', async () => {
    mockCreate.mockResolvedValue({
      content: [
        { type: 'thinking', thinking: 'Let me scan the feed for dated events…' },
        { type: 'text', text: EVENTS_JSON },
      ],
    });

    const events = await extractEventsWithClaude(SOURCE, '<item>…</item>', OPTS);
    expect(events).toHaveLength(2);
    expect(events[0].title).toBe('Business After Hours');
  });

  test('redacted_thinking is tolerated the same way', async () => {
    mockCreate.mockResolvedValue({
      content: [
        { type: 'redacted_thinking', data: 'xxx' },
        { type: 'text', text: EVENTS_JSON },
      ],
    });

    await expect(extractEventsWithClaude(SOURCE, '<item>…</item>', OPTS)).resolves.toHaveLength(2);
  });

  test('a plain text-first response is unchanged', async () => {
    mockCreate.mockResolvedValue({ content: [{ type: 'text', text: EVENTS_JSON }] });

    await expect(extractEventsWithClaude(SOURCE, '<item>…</item>', OPTS)).resolves.toHaveLength(2);
  });

  test('a genuinely unusable response still throws (the guard is not swallowing failures)', async () => {
    mockCreate.mockResolvedValue({
      content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'I could not find any events.' }],
    });

    await expect(extractEventsWithClaude(SOURCE, '<item>…</item>', OPTS))
      .rejects.toThrow('LLM did not return parseable JSON for event extraction');
    expect(failCall).toHaveBeenCalledWith('call-row-1', 'invalid_json', { validator: true });
  });

  test('uses OpenAI primary via eventsIngest when OPENAI_API_KEY is set, and falls back to Anthropic on failure', async () => {
    const prevFetch = global.fetch;
    process.env.OPENAI_API_KEY = 'test-openai-key';
    const upcomingEventsJson = JSON.stringify({
      events: [
        { title: 'Business After Hours', startAt: new Date(Date.now() + 7 * 86400000).toISOString(), city: 'bradenton' },
        { title: 'Chamber Breakfast', startAt: new Date(Date.now() + 14 * 86400000).toISOString(), city: 'bradenton' },
      ],
    });
    try {
      global.fetch = jest.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: 'resp_1', model: 'gpt-6.2-sol', status: 'completed', output_text: upcomingEventsJson }),
      });
      const events = await extractEventsWithClaude(SOURCE, '<item>…</item>', OPTS);
      expect(events).toHaveLength(2);
      expect(mockCreate).not.toHaveBeenCalled();
      expect(recordCall).toHaveBeenCalledWith(expect.objectContaining({ provider: 'openai', laneId: 'events', ok: true }));

      // OpenAI returns invalid JSON → rejected in ledger, Anthropic fallback answers cleanly.
      jest.clearAllMocks();
      global.fetch = jest.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: 'resp_2', model: 'gpt-6.2-sol', status: 'completed', output_text: 'not json at all' }),
      });
      mockCreate.mockResolvedValueOnce({ content: [{ type: 'text', text: upcomingEventsJson }] });
      const recovered = await extractEventsWithClaude(SOURCE, '<item>…</item>', OPTS);
      expect(recovered).toHaveLength(2);
      expect(failCall).toHaveBeenCalledWith('call-row-1', 'invalid_json', { validator: true });
      expect(mockCreate).toHaveBeenCalledTimes(1);
    } finally {
      delete process.env.OPENAI_API_KEY;
      global.fetch = prevFetch;
    }
  });

  test('recovers complete events from token-limit stops (OpenAI incomplete & Anthropic max_tokens)', async () => {
    const prevFetch = global.fetch;
    process.env.OPENAI_API_KEY = 'test-openai-key';
    const futureIso = new Date(Date.now() + 7 * 86400000).toISOString();
    const truncated = `{"events":[{"title":"Sunset Concert","startAt":"${futureIso}","city":"bradenton"},{"title":"Cut Off`;
    try {
      // OpenAI hits max_output_tokens (status: incomplete); Anthropic errors -> partial events still recovered.
      global.fetch = jest.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          id: 'resp_inc',
          model: 'gpt-6.2-sol',
          status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' },
          output_text: truncated,
        }),
      });
      mockCreate.mockRejectedValueOnce(new Error('Anthropic 503'));
      const fromOpenAI = await extractEventsWithClaude(SOURCE, '<item>…</item>', OPTS);
      expect(fromOpenAI).toEqual([{ title: 'Sunset Concert', startAt: futureIso, city: 'bradenton' }]);

      // Anthropic hits max_tokens when OpenAI fails -> partial events still recovered.
      jest.clearAllMocks();
      global.fetch = jest.fn().mockResolvedValueOnce({ ok: false, status: 503 });
      mockCreate.mockResolvedValueOnce({ stop_reason: 'max_tokens', content: [{ type: 'text', text: truncated }] });
      const fromAnthropic = await extractEventsWithClaude(SOURCE, '<item>…</item>', OPTS);
      expect(fromAnthropic).toEqual([{ title: 'Sunset Concert', startAt: futureIso, city: 'bradenton' }]);

      // OpenAI content_filter incomplete MUST NOT recover partial filtered output and surfaces provider reasons.
      jest.clearAllMocks();
      global.fetch = jest.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          id: 'resp_cf',
          model: 'gpt-6.2-sol',
          status: 'incomplete',
          incomplete_details: { reason: 'content_filter' },
          output_text: truncated,
        }),
      });
      mockCreate.mockRejectedValueOnce(new Error('Anthropic 503'));
      await expect(extractEventsWithClaude(SOURCE, '<item>…</item>', OPTS))
        .rejects.toThrow(/Event extraction LLM unavailable \(openai:openai_incomplete, anthropic:/);

      // Truncated primary salvaged usable events; fallback returns valid empty [] -> keep salvaged events.
      jest.clearAllMocks();
      global.fetch = jest.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          id: 'resp_inc_empty_fb',
          model: 'gpt-6.2-sol',
          status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' },
          output_text: truncated,
        }),
      });
      mockCreate.mockResolvedValueOnce({ content: [{ type: 'text', text: '{"events":[]}' }] });
      const kept = await extractEventsWithClaude(SOURCE, '<item>…</item>', OPTS);
      expect(kept).toEqual([{ title: 'Sunset Concert', startAt: futureIso, city: 'bradenton' }]);
    } finally {
      delete process.env.OPENAI_API_KEY;
      global.fetch = prevFetch;
    }
  });

  test('empty primary salvage does not discard usable fallback events', async () => {
    const prevFetch = global.fetch;
    process.env.OPENAI_API_KEY = 'test-openai-key';
    const futureIso = new Date(Date.now() + 7 * 86400000).toISOString();
    try {
      global.fetch = jest.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: 'resp_empty', model: 'gpt-6.2-sol', status: 'completed', output_text: '{"wrong_key":true}' }),
      });
      mockCreate.mockResolvedValueOnce({
        content: [{ type: 'text', text: JSON.stringify({ events: [{ title: 'Sunset Market', startAt: futureIso, city: 'bradenton' }, {}] }) }],
      });
      const events = await extractEventsWithClaude(SOURCE, '<item>…</item>', OPTS);
      expect(events).toEqual([{ title: 'Sunset Market', startAt: futureIso, city: 'bradenton' }]);
    } finally {
      delete process.env.OPENAI_API_KEY;
      global.fetch = prevFetch;
    }
  });

  test('an empty-but-valid extraction is not an error', async () => {
    mockCreate.mockResolvedValue({
      content: [{ type: 'thinking', thinking: 'nothing dated here' }, { type: 'text', text: '{"events": []}' }],
    });

    await expect(extractEventsWithClaude(SOURCE, '<item>…</item>', OPTS)).resolves.toEqual([]);
    expect(failCall).not.toHaveBeenCalled();
  });

  // Codex r8 on #4884: {"events":[{}]} used to pass as a successful ledger
  // call even though upsertExtractedEvents (event-ingestion.js ~705) drops
  // every entry that fails normalizeExtractedEvent — a nonempty batch that
  // answers nothing usable must record a failure, not a success.
  describe('nonempty-but-unusable batches (Codex r8 on #4884)', () => {
    test('a batch of bare objects normalizes to nothing and is flagged as a failure', async () => {
      mockCreate.mockResolvedValue({ content: [{ type: 'text', text: '{"events":[{},{}]}' }] });

      const events = await extractEventsWithClaude(SOURCE, '<item>…</item>', OPTS);
      // Malformed members never reach the caller.
      expect(events).toEqual([]);
      expect(failCall).toHaveBeenCalledWith('call-row-1', 'schema_invalid', { validator: true });
    });

    test('junk members are dropped and fail the row; the usable entry is still returned', async () => {
      mockCreate.mockResolvedValue({
        content: [{ type: 'text', text: '{"events":[{},{"title":"Sunset Market"}]}' }],
      });

      const events = await extractEventsWithClaude(SOURCE, '<item>…</item>', OPTS);
      expect(events).toEqual([{ title: 'Sunset Market' }]);
      expect(failCall).toHaveBeenCalledWith('call-row-1', 'schema_invalid', { validator: true });
    });

    // A null member used to throw inside the usability check / mid-upsert
    // after the call was accepted; a non-string title or description was
    // stored as "[object Object]".
    test.each([
      ['a null member', null],
      ['an object title', { title: { en: 'Boat Parade' } }],
      ['an object description', { title: 'Boat Parade', description: {} }],
      ['an unparseable startAt', { title: 'Boat Parade', startAt: 'next-ish Tuesday' }],
    ])('%s is dropped (no throw) and fails the row', async (_label, member) => {
      mockCreate.mockResolvedValue({ content: [{ type: 'text', text: JSON.stringify({ events: [member, { title: 'Sunset Market' }] }) }] });
      const events = await extractEventsWithClaude(SOURCE, '<item>…</item>', OPTS);
      expect(events).toEqual([{ title: 'Sunset Market' }]);
      expect(failCall).toHaveBeenCalledWith('call-row-1', 'schema_invalid', { validator: true });
    });

    test('a batch of only well-formed entries is not flagged', async () => {
      mockCreate.mockResolvedValue({ content: [{ type: 'text', text: '{"events":[{"title":"Sunset Market","venueName":null,"description":"Fresh produce."}]}' }] });
      const events = await extractEventsWithClaude(SOURCE, '<item>…</item>', OPTS);
      expect(events).toHaveLength(1);
      expect(failCall).not.toHaveBeenCalled();
    });

    test('requireStart (news-RSS contract): a title-only entry with no date is unusable under that contract', async () => {
      mockCreate.mockResolvedValue({ content: [{ type: 'text', text: '{"events":[{"title":"Some Article"}]}' }] });

      const events = await extractEventsWithClaude(SOURCE, '<item>…</item>', { ...OPTS, requireStart: true });
      expect(events).toHaveLength(1); // still returned — the caller's upsertExtractedEvents drops it
      expect(failCall).toHaveBeenCalledWith('call-row-1', 'schema_invalid', { validator: true });
    });

    test('requireStart: the SAME title-only entry is usable in page mode (no requireStart)', async () => {
      mockCreate.mockResolvedValue({ content: [{ type: 'text', text: '{"events":[{"title":"Some Article"}]}' }] });

      const events = await extractEventsWithClaude(SOURCE, '<item>…</item>', { mode: 'page', maxEvents: 15 });
      expect(events).toHaveLength(1);
      expect(failCall).not.toHaveBeenCalled();
    });
  });
});

// events_raw.event_url / image_url are varchar(1024): a longer URL would fail
// the upsert and abort the pull, so it is dropped like an unsafe one.
describe('normalizeExtractedEvent — URL column limits', () => {
  const { normalizeExtractedEvent } = require('../services/event-ingestion');
  test('an over-long event / image URL is dropped; a normal one is kept', () => {
    const long = `https://example.com/${'e'.repeat(1100)}`;
    const out = normalizeExtractedEvent(SOURCE, { title: 'Sunset Market', eventUrl: long, imageUrl: 'https://example.com/i.jpg' }, Date.now());
    expect(out.row.event_url).toBeNull();
    expect(out.row.image_url).toBe('https://example.com/i.jpg');
  });
});
