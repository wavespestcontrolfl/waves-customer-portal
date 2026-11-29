const logger = require('../services/logger');
const {
  submitGeminiBatch,
  getGeminiBatchStatus,
  cancelGeminiBatch,
} = require('../services/llm/gemini-batch');
const {
  getOrCreateCachedContent,
  deleteCachedContent,
  clearLocalCacheRegistry,
  MIN_CACHE_CHARS,
  EXPIRY_BUFFER_MS,
} = require('../services/llm/gemini-context-cache');
const { callGemini, dispatch } = require('../services/llm/call');
const { PROVIDER } = require('../config/models');

function mockJsonResponse(body, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    json: jest.fn().mockResolvedValue(body),
  };
}

describe('Gemini Batch API (server/services/llm/gemini-batch.js)', () => {
  const originalFetch = global.fetch;
  const originalGeminiKey = process.env.GEMINI_API_KEY;
  const originalGoogleKey = process.env.GOOGLE_API_KEY;

  beforeEach(() => {
    global.fetch = jest.fn();
    process.env.GEMINI_API_KEY = 'secret-gemini-batch-key-xyz';
    delete process.env.GOOGLE_API_KEY;
    jest.spyOn(logger, 'warn').mockImplementation(() => {});
    jest.spyOn(logger, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    global.fetch = originalFetch;
    if (originalGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalGeminiKey;
    if (originalGoogleKey === undefined) delete process.env.GOOGLE_API_KEY;
    else process.env.GOOGLE_API_KEY = originalGoogleKey;
    jest.restoreAllMocks();
  });

  test('submitGeminiBatch sends x-goog-api-key header (never in URL) and maps inline requests cleanly', async () => {
    global.fetch.mockResolvedValueOnce(
      mockJsonResponse({
        name: 'batches/batch-001',
        metadata: { state: 'JOB_STATE_PENDING' },
        done: false,
      })
    );

    const res = await submitGeminiBatch({
      model: 'models/gemini-3.5-flash',
      displayName: 'nightly-protocol-eval',
      requests: [
        {
          key: 'doc-1',
          contents: 'Summarize this pest report.',
          systemInstruction: 'Be concise.',
          generationConfig: { temperature: 0.1, maxOutputTokens: 256 },
        },
        {
          key: 'doc-2',
          contents: [{ role: 'user', parts: [{ text: 'Classify ant species.' }] }],
          systemInstruction: 'Should be omitted when cachedContent is set.',
          cachedContent: 'cachedContents/species-catalog-1',
        },
      ],
    });

    expect(res.ok).toBe(true);
    expect(res.name).toBe('batches/batch-001');
    expect(res.state).toBe('JOB_STATE_PENDING');
    expect(res.done).toBe(false);

    expect(global.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:batchGenerateContent');
    expect(url).not.toContain('key=');
    expect(url).not.toContain('secret-gemini-batch-key-xyz');
    expect(init.method).toBe('POST');
    expect(init.headers['x-goog-api-key']).toBe('secret-gemini-batch-key-xyz');

    const sent = JSON.parse(init.body);
    expect(sent.batch.displayName).toBe('nightly-protocol-eval');
    const items = sent.batch.inputConfig.requests.requests;
    expect(items).toHaveLength(2);
    expect(items[0]).toEqual({
      request: {
        contents: [{ role: 'user', parts: [{ text: 'Summarize this pest report.' }] }],
        systemInstruction: { parts: [{ text: 'Be concise.' }] },
        generationConfig: { temperature: 0.1, maxOutputTokens: 256 },
      },
      metadata: { key: 'doc-1' },
    });
    expect(items[1]).toEqual({
      request: {
        contents: [{ role: 'user', parts: [{ text: 'Classify ant species.' }] }],
        cachedContent: 'cachedContents/species-catalog-1',
      },
      metadata: { key: 'doc-2' },
    });
    expect(items[1].request.systemInstruction).toBeUndefined();
  });

  test('submitGeminiBatch validates inputs and fails closed without throwing', async () => {
    expect(await submitGeminiBatch({ model: 'gemini-3.5-flash', requests: [] })).toEqual({
      ok: false,
      reason: 'empty_requests',
    });
    expect(await submitGeminiBatch({ model: '../bad/model', requests: [{ contents: 'hi' }] })).toEqual({
      ok: false,
      reason: 'invalid_model',
    });
    expect(await submitGeminiBatch({ model: 'gemini-3.5-flash', requests: [{ key: 'missing-contents' }] })).toEqual({
      ok: false,
      reason: 'invalid_requests',
    });

    delete process.env.GEMINI_API_KEY;
    expect(await submitGeminiBatch({ model: 'gemini-3.5-flash', requests: [{ contents: 'hi' }] })).toEqual({
      ok: false,
      reason: 'no_key',
    });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('submitGeminiBatch scrubs API key from error logs on network failure', async () => {
    const key = 'super-secret-key-999';
    global.fetch.mockRejectedValueOnce(new Error(`request failed for ?key=${key} token ${key}`));

    const res = await submitGeminiBatch({
      model: 'gemini-3.5-flash',
      requests: [{ contents: 'hello' }],
      apiKey: key,
    });

    expect(res).toEqual({ ok: false, reason: 'error' });
    const logged = logger.error.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).not.toContain(key);
    expect(logged).toContain('[REDACTED]');
  });

  test('getGeminiBatchStatus normalizes succeeded batch with inline responses', async () => {
    global.fetch.mockResolvedValueOnce(
      mockJsonResponse({
        name: 'batches/batch-001',
        done: true,
        metadata: { state: 'JOB_STATE_SUCCEEDED' },
        response: {
          inlinedResponses: {
            inlinedResponses: [
              {
                metadata: { key: 'doc-1' },
                response: {
                  candidates: [
                    {
                      content: {
                        parts: [
                          { text: 'internal thought', thought: true },
                          { text: '{"verdict":"ok"}' },
                        ],
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      })
    );

    const res = await getGeminiBatchStatus('batches/batch-001');
    expect(res.ok).toBe(true);
    expect(res.name).toBe('batches/batch-001');
    expect(res.state).toBe('JOB_STATE_SUCCEEDED');
    expect(res.done).toBe(true);
    expect(res.succeeded).toBe(true);
    expect(res.failed).toBe(false);
    expect(res.error).toBeNull();
    expect(res.responses).toHaveLength(1);
    expect(res.responses[0].key).toBe('doc-1');
    expect(res.responses[0].text).toBe('{"verdict":"ok"}');

    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/batches/batch-001');
    expect(url).not.toContain('key=');
    expect(init.method).toBe('GET');
    expect(init.headers['x-goog-api-key']).toBe('secret-gemini-batch-key-xyz');
  });

  test('getGeminiBatchStatus normalizes failed batch and rejects unsafe batchName', async () => {
    expect(await getGeminiBatchStatus('batches/../../evil?key=1')).toEqual({
      ok: false,
      reason: 'invalid_batch_name',
    });

    global.fetch.mockResolvedValueOnce(
      mockJsonResponse({
        name: 'batches/batch-err',
        done: true,
        metadata: { state: 'JOB_STATE_FAILED' },
        error: { code: 13, message: 'Internal error with secret-gemini-batch-key-xyz' },
      })
    );

    const res = await getGeminiBatchStatus('batches/batch-err');
    expect(res.ok).toBe(true);
    expect(res.done).toBe(true);
    expect(res.succeeded).toBe(false);
    expect(res.failed).toBe(true);
    expect(res.error).toEqual({
      code: 13,
      message: 'Internal error with [REDACTED]',
    });
  });

  test('cancelGeminiBatch posts to :cancel with x-goog-api-key header and reports pending cancellation', async () => {
    global.fetch.mockResolvedValueOnce(mockJsonResponse({}));

    const res = await cancelGeminiBatch('batches/batch-001');
    expect(res).toEqual({ ok: true, name: 'batches/batch-001', cancellationRequested: true });

    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/batches/batch-001:cancel');
    expect(url).not.toContain('key=');
    expect(init.method).toBe('POST');
    expect(init.headers['x-goog-api-key']).toBe('secret-gemini-batch-key-xyz');
  });

  test('submitGeminiBatch supplies a default displayName when omitted', async () => {
    global.fetch.mockResolvedValueOnce(
      mockJsonResponse({ name: 'batches/batch-default-name', metadata: { state: 'JOB_STATE_PENDING' } })
    );

    const res = await submitGeminiBatch({
      model: 'gemini-3.5-flash',
      requests: [{ contents: 'hello' }],
    });

    expect(res.ok).toBe(true);
    const [, init] = global.fetch.mock.calls[0];
    const sent = JSON.parse(init.body);
    expect(typeof sent.batch.displayName).toBe('string');
    expect(sent.batch.displayName.length).toBeGreaterThan(0);
  });

  test('getGeminiBatchStatus flags MAX_TOKENS and SAFETY per item while preserving valid siblings', async () => {
    global.fetch.mockResolvedValueOnce(
      mockJsonResponse({
        name: 'batches/batch-mixed',
        done: true,
        metadata: { state: 'JOB_STATE_SUCCEEDED' },
        response: {
          inlinedResponses: {
            inlinedResponses: [
              {
                metadata: { key: 'ok-1' },
                response: { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'good answer' }] } }] },
              },
              {
                metadata: { key: 'trunc-2' },
                response: { candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: 'partial...' }] } }] },
              },
              {
                metadata: { key: 'refused-3' },
                response: { candidates: [{ finishReason: 'SAFETY', content: { parts: [] } }] },
              },
              {
                metadata: { key: 'empty-4' },
              },
            ],
          },
        },
      })
    );

    const res = await getGeminiBatchStatus('batches/batch-mixed');
    expect(res.ok).toBe(true);
    expect(res.responses).toHaveLength(4);
    expect(res.responses[0]).toMatchObject({ key: 'ok-1', text: 'good answer', error: null });
    expect(res.responses[1]).toMatchObject({ key: 'trunc-2', text: '', error: { code: 'gemini_incomplete' } });
    expect(res.responses[2]).toMatchObject({ key: 'refused-3', text: '', error: { code: 'gemini_refusal' } });
    expect(res.responses[3]).toMatchObject({ key: 'empty-4', text: '', error: { code: 'invalid_response' } });
  });

  test('cancelGeminiBatch returns failure on non-2xx status or invalid name', async () => {
    expect(await cancelGeminiBatch('bad-name')).toEqual({
      ok: false,
      reason: 'invalid_batch_name',
    });

    global.fetch.mockResolvedValueOnce(mockJsonResponse({}, { ok: false, status: 404 }));
    expect(await cancelGeminiBatch('batches/missing')).toEqual({
      ok: false,
      reason: 'gemini_404',
      status: 404,
    });
  });
});

describe('Gemini Explicit Context Caching (server/services/llm/gemini-context-cache.js)', () => {
  const originalFetch = global.fetch;
  const originalGeminiKey = process.env.GEMINI_API_KEY;
  const largeManual = 'A'.repeat(MIN_CACHE_CHARS + 500);

  beforeEach(() => {
    clearLocalCacheRegistry();
    global.fetch = jest.fn();
    process.env.GEMINI_API_KEY = 'secret-gemini-cache-key-abc';
    jest.spyOn(logger, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    clearLocalCacheRegistry();
    global.fetch = originalFetch;
    if (originalGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalGeminiKey;
    jest.restoreAllMocks();
  });

  test('skips caching and returns null when payload is below MIN_CACHE_CHARS', async () => {
    const name = await getOrCreateCachedContent({
      cacheKey: 'tiny-prompt',
      model: 'gemini-3.5-flash',
      systemInstruction: 'Short system prompt.',
      contents: 'Short context.',
    });

    expect(name).toBeNull();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('creates cache via POST /v1beta/cachedContents with x-goog-api-key and reuses by (cacheKey, model, contentHash)', async () => {
    const expireTime = new Date(Date.now() + 3600 * 1000).toISOString();
    global.fetch.mockResolvedValueOnce(
      mockJsonResponse({ name: 'cachedContents/cache-123', expireTime })
    );

    const first = await getOrCreateCachedContent({
      cacheKey: 'waveguard-protocols',
      model: 'gemini-3.5-flash',
      systemInstruction: 'You are a Florida pest control expert.',
      contents: largeManual,
      ttlSeconds: 3600,
    });
    const second = await getOrCreateCachedContent({
      cacheKey: 'waveguard-protocols',
      model: 'gemini-3.5-flash',
      systemInstruction: 'You are a Florida pest control expert.',
      contents: largeManual,
      ttlSeconds: 3600,
    });

    expect(first).toBe('cachedContents/cache-123');
    expect(second).toBe('cachedContents/cache-123');
    expect(global.fetch).toHaveBeenCalledTimes(1);

    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/cachedContents');
    expect(url).not.toContain('key=');
    expect(init.method).toBe('POST');
    expect(init.headers['x-goog-api-key']).toBe('secret-gemini-cache-key-abc');

    const body = JSON.parse(init.body);
    expect(body.model).toBe('models/gemini-3.5-flash');
    expect(body.displayName).toBe('waveguard-protocols');
    expect(body.ttl).toBe('3600s');
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'You are a Florida pest control expert.' }] });
    expect(body.contents).toEqual([{ role: 'user', parts: [{ text: largeManual }] }]);
  });

  test('deduplicates concurrent in-flight cache creations for the same payload', async () => {
    const expireTime = new Date(Date.now() + 3600 * 1000).toISOString();
    let resolveFetch;
    global.fetch.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveFetch = () => resolve(mockJsonResponse({ name: 'cachedContents/inflight-1', expireTime }));
      })
    );

    const p1 = getOrCreateCachedContent({
      cacheKey: 'species-catalog',
      model: 'gemini-3.5-flash',
      contents: largeManual,
    });
    const p2 = getOrCreateCachedContent({
      cacheKey: 'species-catalog',
      model: 'gemini-3.5-flash',
      contents: largeManual,
    });

    resolveFetch();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe('cachedContents/inflight-1');
    expect(r2).toBe('cachedContents/inflight-1');
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  test('creates a new cache when content hash changes', async () => {
    const expireTime = new Date(Date.now() + 3600 * 1000).toISOString();
    global.fetch
      .mockResolvedValueOnce(mockJsonResponse({ name: 'cachedContents/v1', expireTime }))
      .mockResolvedValueOnce(mockJsonResponse({ name: 'cachedContents/v2', expireTime }));

    const v1 = await getOrCreateCachedContent({
      cacheKey: 'manual',
      model: 'gemini-3.5-flash',
      contents: largeManual,
    });
    const v2 = await getOrCreateCachedContent({
      cacheKey: 'manual',
      model: 'gemini-3.5-flash',
      contents: `${largeManual} updated-section`,
    });

    expect(v1).toBe('cachedContents/v1');
    expect(v2).toBe('cachedContents/v2');
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  test('refreshes cache when fewer than 5 minutes (EXPIRY_BUFFER_MS) remain', async () => {
    const almostExpired = new Date(Date.now() + EXPIRY_BUFFER_MS - 30 * 1000).toISOString();
    const freshExpiry = new Date(Date.now() + 3600 * 1000).toISOString();
    global.fetch
      .mockResolvedValueOnce(mockJsonResponse({ name: 'cachedContents/expiring-soon', expireTime: almostExpired }))
      .mockResolvedValueOnce(mockJsonResponse({ name: 'cachedContents/refreshed-1', expireTime: freshExpiry }));

    const first = await getOrCreateCachedContent({
      cacheKey: 'expiring-manual',
      model: 'gemini-3.5-flash',
      contents: largeManual,
    });
    const second = await getOrCreateCachedContent({
      cacheKey: 'expiring-manual',
      model: 'gemini-3.5-flash',
      contents: largeManual,
    });

    expect(first).toBe('cachedContents/expiring-soon');
    expect(second).toBe('cachedContents/refreshed-1');
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  test('deleteCachedContent calls DELETE and evicts from local registry', async () => {
    const expireTime = new Date(Date.now() + 3600 * 1000).toISOString();
    global.fetch
      .mockResolvedValueOnce(mockJsonResponse({ name: 'cachedContents/to-delete', expireTime }))
      .mockResolvedValueOnce(mockJsonResponse({}))
      .mockResolvedValueOnce(mockJsonResponse({ name: 'cachedContents/recreated', expireTime }));

    const created = await getOrCreateCachedContent({
      cacheKey: 'deletable',
      model: 'gemini-3.5-flash',
      contents: largeManual,
    });
    expect(created).toBe('cachedContents/to-delete');

    const del = await deleteCachedContent('cachedContents/to-delete');
    expect(del).toEqual({ ok: true, name: 'cachedContents/to-delete', deleted: true });
    const [delUrl, delInit] = global.fetch.mock.calls[1];
    expect(delUrl).toBe('https://generativelanguage.googleapis.com/v1beta/cachedContents/to-delete');
    expect(delInit.method).toBe('DELETE');
    expect(delInit.headers['x-goog-api-key']).toBe('secret-gemini-cache-key-abc');

    const recreated = await getOrCreateCachedContent({
      cacheKey: 'deletable',
      model: 'gemini-3.5-flash',
      contents: largeManual,
    });
    expect(recreated).toBe('cachedContents/recreated');
    expect(global.fetch).toHaveBeenCalledTimes(3);
  });

  test('deleteCachedContent rejects invalid cache resource names', async () => {
    expect(await deleteCachedContent('../bad')).toEqual({
      ok: false,
      reason: 'invalid_cache_name',
    });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('scopes cache reuse to the credential fingerprint so distinct API keys do not share cache names', async () => {
    const expireTime = new Date(Date.now() + 3600 * 1000).toISOString();
    global.fetch
      .mockResolvedValueOnce(mockJsonResponse({ name: 'cachedContents/project-a', expireTime }))
      .mockResolvedValueOnce(mockJsonResponse({ name: 'cachedContents/project-b', expireTime }));

    const a = await getOrCreateCachedContent({
      cacheKey: 'shared-name',
      model: 'gemini-3.5-flash',
      contents: largeManual,
      apiKey: 'project-a-key',
    });
    const b = await getOrCreateCachedContent({
      cacheKey: 'shared-name',
      model: 'gemini-3.5-flash',
      contents: largeManual,
      apiKey: 'project-b-key',
    });

    expect(a).toBe('cachedContents/project-a');
    expect(b).toBe('cachedContents/project-b');
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  test('reuses short-TTL caches (<= 5 min) with scaled refresh buffer and skips sub-60s TTLs', async () => {
    const tooShort = await getOrCreateCachedContent({
      cacheKey: 'too-short',
      model: 'gemini-3.5-flash',
      contents: largeManual,
      ttlSeconds: 30,
    });
    expect(tooShort).toBeNull();
    expect(global.fetch).not.toHaveBeenCalled();

    const expireTime = new Date(Date.now() + 180 * 1000).toISOString();
    global.fetch.mockResolvedValueOnce(
      mockJsonResponse({ name: 'cachedContents/short-ttl-1', expireTime })
    );

    const first = await getOrCreateCachedContent({
      cacheKey: 'short-ttl',
      model: 'gemini-3.5-flash',
      contents: largeManual,
      ttlSeconds: 180,
    });
    const second = await getOrCreateCachedContent({
      cacheKey: 'short-ttl',
      model: 'gemini-3.5-flash',
      contents: largeManual,
      ttlSeconds: 180,
    });

    expect(first).toBe('cachedContents/short-ttl-1');
    expect(second).toBe('cachedContents/short-ttl-1');
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  test('does not reuse a shorter-TTL cache for a longer-TTL request and scopes delete eviction to owning key', async () => {
    const shortExp = new Date(Date.now() + 180 * 1000).toISOString();
    const longExp = new Date(Date.now() + 3600 * 1000).toISOString();
    global.fetch
      .mockResolvedValueOnce(mockJsonResponse({ name: 'cachedContents/ttl-180', expireTime: shortExp }))
      .mockResolvedValueOnce(mockJsonResponse({ name: 'cachedContents/ttl-3600', expireTime: longExp }))
      .mockResolvedValueOnce(mockJsonResponse({}, { ok: false, status: 404 }));

    const s = await getOrCreateCachedContent({
      cacheKey: 'ttl-sep',
      model: 'gemini-3.5-flash',
      contents: largeManual,
      ttlSeconds: 180,
      apiKey: 'owner-key',
    });
    const l = await getOrCreateCachedContent({
      cacheKey: 'ttl-sep',
      model: 'gemini-3.5-flash',
      contents: largeManual,
      ttlSeconds: 3600,
      apiKey: 'owner-key',
    });
    expect(s).toBe('cachedContents/ttl-180');
    expect(l).toBe('cachedContents/ttl-3600');

    // A 404 delete from a different credential must not evict owner-key's cache.
    const wrongDel = await deleteCachedContent('cachedContents/ttl-3600', { apiKey: 'other-key' });
    expect(wrongDel).toEqual({ ok: false, reason: 'gemini_404', status: 404 });

    const reused = await getOrCreateCachedContent({
      cacheKey: 'ttl-sep',
      model: 'gemini-3.5-flash',
      contents: largeManual,
      ttlSeconds: 3600,
      apiKey: 'owner-key',
    });
    expect(reused).toBe('cachedContents/ttl-3600');
    expect(global.fetch).toHaveBeenCalledTimes(3);
  });
});

describe('Gemini adapter cachedContent forwarding (server/services/llm/call.js)', () => {
  const originalFetch = global.fetch;
  const originalGeminiKey = process.env.GEMINI_API_KEY;

  beforeEach(() => {
    global.fetch = jest.fn();
    process.env.GEMINI_API_KEY = 'secret-gemini-call-key';
    jest.spyOn(logger, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    global.fetch = originalFetch;
    if (originalGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalGeminiKey;
    jest.restoreAllMocks();
  });

  test('forwards cachedContent and omits systemInstruction when cachedContent is provided', async () => {
    global.fetch.mockResolvedValueOnce(
      mockJsonResponse({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"ok":true}' }] } }],
      })
    );

    const res = await dispatch(
      { provider: PROVIDER.GEMINI, model: 'gemini-3.5-flash' },
      {
        system: 'Static system instructions already in cache.',
        text: 'Answer this question.',
        cachedContent: 'cachedContents/manual-42',
        jsonMode: true,
      }
    );

    expect(res.ok).toBe(true);
    expect(res.json).toEqual({ ok: true });

    const [, init] = global.fetch.mock.calls[0];
    const body = JSON.parse(init.body);
    expect(body.cachedContent).toBe('cachedContents/manual-42');
    expect(body.systemInstruction).toBeUndefined();
    expect(body.contents).toEqual([{ parts: [{ text: 'Answer this question.' }] }]);
  });

  test('keeps systemInstruction unchanged when cachedContent is absent or null', async () => {
    global.fetch.mockResolvedValueOnce(
      mockJsonResponse({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"ok":true}' }] } }],
      })
    );

    const res = await callGemini({
      model: 'gemini-3.5-flash',
      system: 'Normal system prompt.',
      text: 'Hello',
      cachedContent: null,
      jsonMode: true,
    });

    expect(res.ok).toBe(true);
    const [, init] = global.fetch.mock.calls[0];
    const body = JSON.parse(init.body);
    expect(body.cachedContent).toBeUndefined();
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'Normal system prompt.' }] });
  });

  test('ignores malformed cachedContent and falls back to systemInstruction', async () => {
    global.fetch.mockResolvedValueOnce(
      mockJsonResponse({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"ok":true}' }] } }],
      })
    );

    const res = await callGemini({
      model: 'gemini-3.5-flash',
      system: 'Fallback system prompt.',
      text: 'Hello',
      cachedContent: 'not-a-valid-cache-name',
      jsonMode: true,
    });

    expect(res.ok).toBe(true);
    const [, init] = global.fetch.mock.calls[0];
    const body = JSON.parse(init.body);
    expect(body.cachedContent).toBeUndefined();
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'Fallback system prompt.' }] });
    expect(logger.warn).toHaveBeenCalled();
  });

  test('rejects cachedContent on non-Gemini routes so fallbacks cannot silently drop cached context', async () => {
    const res = await dispatch(
      { provider: PROVIDER.OPENAI, model: 'gpt-5.6-luna' },
      {
        text: 'Answer from manual.',
        cachedContent: 'cachedContents/manual-42',
      }
    );

    expect(res).toEqual({ ok: false, reason: 'unsupported_cached_content_provider' });
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
