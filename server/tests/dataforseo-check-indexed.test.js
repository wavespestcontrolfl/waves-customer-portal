const { DataForSEO, _test } = require('../services/seo/dataforseo');

describe('DataForSEO checkIndexed / siteSearchVerdict', () => {
  test('returns unknown when request has no task result', async () => {
    const client = new DataForSEO();
    client.request = jest.fn().mockResolvedValue(null);

    await expect(client.checkIndexedDetailed('https://example.com/resource')).resolves.toEqual({
      verdict: 'unknown',
      cost: 0,
    });
  });

  test('returns unknown with cost 0 on 40101 / null result', async () => {
    const client = new DataForSEO();
    client.request = jest.fn().mockResolvedValue({
      tasks: [{ status_code: 40101, status_message: 'Internal SE Server Error.', cost: 0, result: null }],
    });

    await expect(client.checkIndexedDetailed('https://example.com/resource')).resolves.toEqual({
      verdict: 'unknown',
      cost: 0,
    });
  });

  test('returns indexed when wrapped google.com/goto organic item matches breadcrumb host (ignoring www)', async () => {
    const client = new DataForSEO();
    client.request = jest.fn().mockResolvedValue({
      tasks: [{
        status_code: 20000,
        cost: 0.01,
        result: [{
          items: [
            {
              type: 'paid',
              domain: 'www.google.com',
              url: 'https://www.google.com/webmasters/tools/home',
              breadcrumb: 'www.google.com/webmasters/',
            },
            {
              type: 'organic',
              domain: 'google.com',
              url: 'https://google.com/goto?url=opaque&gsessionid=abc',
              breadcrumb: 'https://www.example.com › resource',
            },
          ],
        }],
      }],
    });

    await expect(client.checkIndexedDetailed('https://example.com/resource')).resolves.toEqual({
      verdict: 'indexed',
      cost: 0.01,
    });
  });

  test('returns not_indexed when only paid promo items appear (zero organic items)', async () => {
    const client = new DataForSEO();
    client.request = jest.fn().mockResolvedValue({
      tasks: [{
        status_code: 20000,
        cost: 0.01,
        result: [{
          items: [
            {
              type: 'paid',
              domain: 'www.google.com',
              url: 'https://www.google.com/webmasters/tools/home',
              breadcrumb: 'www.google.com/webmasters/',
            },
          ],
        }],
      }],
    });

    await expect(client.checkIndexedDetailed('https://example.com/missing')).resolves.toEqual({
      verdict: 'not_indexed',
      cost: 0.01,
    });
  });

  test('returns unknown when organic items belong only to another host (poisoned SERP)', async () => {
    // A site: search cannot legitimately return another host; treat as poisoned/unreadable.
    const client = new DataForSEO();
    client.request = jest.fn().mockResolvedValue({
      tasks: [{ cost: 0.01, result: [{ items: [{ url: 'https://other.example.com/' }] }] }],
    });

    await expect(client.checkIndexedDetailed('https://example.com/resource')).resolves.toEqual({
      verdict: 'unknown',
      cost: 0.01,
    });
  });

  test('returns unknown when wrapped goto organic item has no readable breadcrumb host', () => {
    const result = {
      items: [
        {
          type: 'organic',
          domain: 'google.com',
          url: 'https://google.com/goto?url=opaque',
          breadcrumb: '5 comments',
        },
      ],
    };

    expect(_test.siteSearchVerdict(result, 'example.com/resource')).toBe('unknown');
  });

  test('does not treat sibling URL prefixes on the target host as the checked indexed URL', async () => {
    const client = new DataForSEO();
    client.request = jest.fn().mockResolvedValue({
      tasks: [{ cost: 0.01, result: [{ items: [{ url: 'https://example.com/page-2' }] }] }],
    });

    await expect(client.checkIndexedDetailed('https://example.com/page')).resolves.toEqual({
      verdict: 'not_indexed',
      cost: 0.01,
    });
  });

  test('allows exact matches and true URL boundaries', () => {
    expect(_test.hasUrlBoundary('example.com/page?ref=google', 'example.com/page')).toBe(true);
    expect(_test.hasUrlBoundary('example.com/page#section', 'example.com/page')).toBe(true);
    expect(_test.hasUrlBoundary('example.com/page/child', 'example.com/page')).toBe(true);
    expect(_test.hasUrlBoundary('example.com/page-2', 'example.com/page')).toBe(false);
  });
});

describe('DataForSEO 402 Payment Required cooldown circuit breaker', () => {
  const featureGates = require('../config/feature-gates');
  const logger = require('../services/logger');
  const origFetch = global.fetch;
  let gateSpy;
  let warnSpy;
  let errorSpy;

  beforeEach(() => {
    gateSpy = jest.spyOn(featureGates, 'isEnabled').mockReturnValue(true);
    warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    global.fetch = origFetch;
    gateSpy.mockRestore();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  test('pauses outbound requests on HTTP 402, logs one warning, and signals paymentRequired', async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: false,
      status: 402,
      statusText: 'Payment Required',
    });
    global.fetch = fetchMock;

    const client = new DataForSEO();
    client.login = 'test-login';
    client.password = 'test-pass';

    const first = await client.checkIndexedDetailed('https://example.com/one');
    expect(first).toEqual({ verdict: 'unknown', cost: 0, paymentRequired: true });
    expect(client.isPaymentRequired()).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).not.toHaveBeenCalled();

    // Second call during cooldown makes zero HTTP requests and logs zero warnings.
    const second = await client.checkIndexedDetailed('https://example.com/two');
    expect(second).toEqual({ verdict: 'unknown', cost: 0, paymentRequired: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledTimes(1);

    // Direct request() during cooldown also short-circuits cleanly.
    await expect(client.request('/serp/google/organic/live/advanced', [{}])).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // After clearing cooldown, requests resume normally.
    client.clearPaymentRequired();
    expect(client.isPaymentRequired()).toBe(false);
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        status_code: 20000,
        tasks: [{ status_code: 20000, cost: 0.01, result: [{ items: [{ url: 'https://example.com/three' }] }] }],
      }),
    });
    const third = await client.checkIndexedDetailed('https://example.com/three');
    expect(third).toEqual({ verdict: 'indexed', cost: 0.01 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test('pauses outbound requests on HTTP 200 with DataForSEO 40200 Payment Required status_code', async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        status_code: 20000,
        tasks: [{ status_code: 40200, status_message: 'Payment Required.' }],
      }),
    });
    global.fetch = fetchMock;

    const client = new DataForSEO();
    client.login = 'test-login';
    client.password = 'test-pass';

    const first = await client.checkIndexedDetailed('https://example.com/one');
    expect(first).toEqual({ verdict: 'unknown', cost: 0, paymentRequired: true });
    expect(client.isPaymentRequired()).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  test('cancels pending retry attempts when a concurrent request hits 402 during backoff', async () => {
    jest.useFakeTimers();
    try {
      let callCount = 0;
      const fetchMock = jest.fn().mockImplementation(async () => {
        callCount += 1;
        if (callCount === 1) {
          return { ok: false, status: 429, statusText: 'Too Many Requests' };
        }
        if (callCount === 2) {
          return { ok: false, status: 402, statusText: 'Payment Required' };
        }
        throw new Error('should not issue retry fetch after 402 cooldown started');
      });
      global.fetch = fetchMock;

      const client = new DataForSEO();
      client.login = 'test-login';
      client.password = 'test-pass';

      const retryingReq = client.request('/serp/google/organic/live/advanced', [{ keyword: 'a' }], 3);
      await Promise.resolve();
      const failing402Req = client.request('/serp/google/organic/live/advanced', [{ keyword: 'b' }], 3);
      await expect(failing402Req).resolves.toBeNull();
      expect(client.isPaymentRequired()).toBe(true);

      await jest.advanceTimersByTimeAsync(10000);
      await expect(retryingReq).resolves.toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  test('fires onPaymentRequired for 402/cooldown skips, but NOT for a network drop when another request hits 402', async () => {
    let resolveDrop;
    let callCount = 0;
    const fetchMock = jest.fn().mockImplementation(() => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise((_res, rej) => { resolveDrop = () => rej(new Error('socket hang up')); });
      }
      return Promise.resolve({ ok: false, status: 402, statusText: 'Payment Required' });
    });
    global.fetch = fetchMock;

    const client = new DataForSEO();
    client.login = 'test-login';
    client.password = 'test-pass';

    const onDropPr = jest.fn();
    const on402Pr = jest.fn();
    const onCooldownPr = jest.fn();

    const droppedReq = client.request('/serp/google/organic/live/advanced', [{ keyword: 'drop' }], 1, { onPaymentRequired: onDropPr });
    const failed402Req = client.request('/serp/google/organic/live/advanced', [{ keyword: '402' }], 1, { onPaymentRequired: on402Pr });
    await expect(failed402Req).resolves.toBeNull();
    expect(on402Pr).toHaveBeenCalledTimes(1);

    resolveDrop();
    await expect(droppedReq).resolves.toBeNull();
    expect(onDropPr).not.toHaveBeenCalled();

    await expect(client.request('/serp/google/organic/live/advanced', [{ keyword: 'skip' }], 1, { onPaymentRequired: onCooldownPr })).resolves.toBeNull();
    expect(onCooldownPr).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
