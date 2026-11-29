const logger = require('../services/logger');
const { isGa4MeasurementProtocolLive, knownGateCatalog } = require('../config/feature-gates');
const ga4Mp = require('../services/analytics/ga4-measurement-protocol');
const bq = require('../services/analytics/bigquery-export');

describe('GATE_GA4_MEASUREMENT_PROTOCOL', () => {
  const originalGate = process.env.GATE_GA4_MEASUREMENT_PROTOCOL;

  afterEach(() => {
    if (originalGate === undefined) delete process.env.GATE_GA4_MEASUREMENT_PROTOCOL;
    else process.env.GATE_GA4_MEASUREMENT_PROTOCOL = originalGate;
  });

  test('is dark/off by default and strictly requires "true"', () => {
    delete process.env.GATE_GA4_MEASUREMENT_PROTOCOL;
    expect(isGa4MeasurementProtocolLive()).toBe(false);

    process.env.GATE_GA4_MEASUREMENT_PROTOCOL = '1';
    expect(isGa4MeasurementProtocolLive()).toBe(false);

    process.env.GATE_GA4_MEASUREMENT_PROTOCOL = 'true';
    expect(isGa4MeasurementProtocolLive()).toBe(true);
  });

  test('is registered in knownGateCatalog as a boolean gate', () => {
    const entry = knownGateCatalog().get('GATE_GA4_MEASUREMENT_PROTOCOL');
    expect(entry).toBeDefined();
    expect(entry.kind).toBe('boolean');
    expect(entry.boolean).toBe(true);
  });
});

describe('GA4 Measurement Protocol offline events', () => {
  const originalGate = process.env.GATE_GA4_MEASUREMENT_PROTOCOL;

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalGate === undefined) delete process.env.GATE_GA4_MEASUREMENT_PROTOCOL;
    else process.env.GATE_GA4_MEASUREMENT_PROTOCOL = originalGate;
  });

  test('gate-off dry-run returns skipped: "gate_off" with validated payload and zero network calls', async () => {
    delete process.env.GATE_GA4_MEASUREMENT_PROTOCOL;
    const fetchFn = jest.fn();
    const clientId = ga4Mp.hashClientId('customer-42', 'waves-salt');

    const result = await ga4Mp.sendPhoneBooking(
      {
        clientId,
        value: 299,
        params: { service_line: 'general_pest', call_source: 'google_ads' },
      },
      {
        fetchFn,
        env: { GA4_MEASUREMENT_ID: 'G-TEST1234', GA4_API_SECRET: 'super-secret-xyz' },
      }
    );

    expect(fetchFn).not.toHaveBeenCalled();
    expect(result).toEqual({
      sent: false,
      skipped: 'gate_off',
      payload: {
        client_id: clientId,
        events: [
          {
            name: 'phone_booking',
            params: {
              service_line: 'general_pest',
              call_source: 'google_ads',
              value: 299,
              currency: 'USD',
            },
          },
        ],
      },
    });
  });

  test('accepts standard GA4 browser client IDs with 10-digit timestamps', async () => {
    delete process.env.GATE_GA4_MEASUREMENT_PROTOCOL;
    const browserClientId = '1842901234.1732848000';

    const result = await ga4Mp.sendPhoneBooking({
      clientId: browserClientId,
      value: 199,
      params: { service_line: 'general_pest' },
    });

    expect(result.skipped).toBe('gate_off');
    expect(result.payload.client_id).toBe(browserClientId);
  });

  test('gate-on with missing credentials returns skipped: "unconfigured" without network calls', async () => {
    process.env.GATE_GA4_MEASUREMENT_PROTOCOL = 'true';
    const fetchFn = jest.fn();

    const result = await ga4Mp.sendEstimateAccepted(
      { clientId: ga4Mp.hashClientId('est-99'), value: 450 },
      { fetchFn, env: { GA4_MEASUREMENT_ID: 'G-TEST1234' } }
    );

    expect(fetchFn).not.toHaveBeenCalled();
    expect(result.sent).toBe(false);
    expect(result.skipped).toBe('unconfigured');
    expect(result.payload.events[0].name).toBe('estimate_accepted');
  });

  test('gate-on live send posts to /mp/collect for job_completed_revenue', async () => {
    process.env.GATE_GA4_MEASUREMENT_PROTOCOL = 'true';
    const fetchFn = jest.fn().mockResolvedValue({ ok: true, status: 204 });
    const clientId = ga4Mp.hashClientId('cust-777');

    const result = await ga4Mp.sendJobCompletedRevenue(
      {
        clientId,
        value: 149.5,
        currency: 'USD',
        params: { service_line: 'mosquito', transaction_id: 'inv_1001' },
      },
      {
        fetchFn,
        env: { GA4_MEASUREMENT_ID: 'G-WAVES999', GA4_API_SECRET: 'sec_live_abc' },
      }
    );

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [calledUrl, reqInit] = fetchFn.mock.calls[0];
    expect(calledUrl).toBe(
      'https://www.google-analytics.com/mp/collect?measurement_id=G-WAVES999&api_secret=sec_live_abc'
    );
    expect(reqInit.method).toBe('POST');
    expect(JSON.parse(reqInit.body)).toEqual({
      client_id: clientId,
      events: [
        {
          name: 'job_completed_revenue',
          params: {
            service_line: 'mosquito',
            transaction_id: 'inv_1001',
            value: 149.5,
            currency: 'USD',
          },
        },
      ],
    });
    expect(result).toMatchObject({ sent: true, debug: false, status: 204 });
  });

  test('debug: true sends to /debug/mp/collect and returns sent: false with validated flag', async () => {
    process.env.GATE_GA4_MEASUREMENT_PROTOCOL = 'true';
    const fetchFn = jest.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ validationMessages: [] }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ validationMessages: [{ description: 'Bad param' }] }),
      });

    const okRes = await ga4Mp.sendPhoneBooking(
      { clientId: ga4Mp.hashClientId('lead-12'), value: 0, debug: true },
      { fetchFn, env: { GA4_MEASUREMENT_ID: 'G-WAVES999', GA4_API_SECRET: 'sec_dbg_123' } }
    );
    expect(fetchFn.mock.calls[0][0]).toContain('https://www.google-analytics.com/debug/mp/collect?');
    expect(okRes).toMatchObject({ sent: false, debug: true, validated: true, status: 200, validationMessages: [] });

    const badRes = await ga4Mp.sendPhoneBooking(
      { clientId: ga4Mp.hashClientId('lead-12'), value: 0, debug: true },
      { fetchFn, env: { GA4_MEASUREMENT_ID: 'G-WAVES999', GA4_API_SECRET: 'sec_dbg_123' } }
    );
    expect(badRes).toMatchObject({
      sent: false,
      debug: true,
      validated: false,
      validationMessages: [{ description: 'Bad param' }],
    });
  });

  test('redacts api_secret from thrown errors and logs on network and HTTP failures', async () => {
    process.env.GATE_GA4_MEASUREMENT_PROTOCOL = 'true';
    const secret = 'top+secret/val=999';
    const encoded = encodeURIComponent(secret);
    const errSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});

    const failingFetch = jest.fn().mockRejectedValue(
      new Error(`connect ETIMEDOUT https://www.google-analytics.com/mp/collect?measurement_id=G-1&api_secret=${encoded} raw=${secret}`)
    );

    await expect(
      ga4Mp.sendPhoneBooking(
        { clientId: ga4Mp.hashClientId('lead-1'), value: 100 },
        { fetchFn: failingFetch, env: { GA4_MEASUREMENT_ID: 'G-1', GA4_API_SECRET: secret } }
      )
    ).rejects.toThrow(/\[REDACTED\]/);

    const loggedNet = errSpy.mock.calls[0][0];
    expect(loggedNet).not.toContain(secret);
    expect(loggedNet).not.toContain(encoded);

    errSpy.mockClear();
    const httpErrorFetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 403,
      text: async () => `Invalid api_secret=${secret}`,
    });

    let caught;
    try {
      await ga4Mp.sendEstimateAccepted(
        { clientId: ga4Mp.hashClientId('lead-2'), value: 250 },
        { fetchFn: httpErrorFetch, env: { GA4_MEASUREMENT_ID: 'G-1', GA4_API_SECRET: secret } }
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeDefined();
    expect(caught.status).toBe(403);
    expect(caught.message).not.toContain(secret);
    expect(caught.message).toContain('[REDACTED]');
    expect(errSpy.mock.calls[0][0]).not.toContain(secret);
  });

  test('rejects inherited Object.prototype names in both eventName and params allowlists', async () => {
    const validId = ga4Mp.hashClientId('cust-proto');

    for (const inheritedEvent of ['toString', 'constructor', 'valueOf', 'hasOwnProperty']) {
      await expect(
        ga4Mp.sendOfflineEvent({ eventName: inheritedEvent, clientId: validId })
      ).rejects.toThrow(/unsupported event/i);
    }

    for (const inheritedKey of ['toString', 'constructor', 'valueOf', 'hasOwnProperty']) {
      await expect(
        ga4Mp.sendPhoneBooking({ clientId: validId, params: { [inheritedKey]: 'leak' } })
      ).rejects.toThrow(/not allowlisted/i);
    }
  });

  test('enforces strict client_id format, category enums, and structured transaction_id', async () => {
    const validId = ga4Mp.hashClientId('cust-1');

    for (const badId of ['jane@example.com', '941-555-1234', 'Jane Doe', '123 Main St']) {
      await expect(
        ga4Mp.sendPhoneBooking({ clientId: badId, value: 100 })
      ).rejects.toThrow(/client_id must be a valid/i);
    }

    for (const badParams of [
      { notes: 'Jane Doe at 123 Main St' },
      { email: 'jane@example.com' },
      { customer_name: 'Jane Doe' },
      { phone_number: 9415551234 },
    ]) {
      await expect(
        ga4Mp.sendPhoneBooking({ clientId: validId, params: badParams })
      ).rejects.toThrow(/not allowlisted/i);
    }

    // Customer name formatted as slug or phone number as transaction_id must fail
    await expect(
      ga4Mp.sendPhoneBooking({ clientId: validId, params: { call_source: 'jane_doe' } })
    ).rejects.toThrow(/invalid value/i);

    await expect(
      ga4Mp.sendPhoneBooking({ clientId: validId, params: { transaction_id: '941-555-1234' } })
    ).rejects.toThrow(/invalid value/i);

    await expect(
      ga4Mp.sendPhoneBooking({ clientId: validId, params: { service_line: 9415551234 } })
    ).rejects.toThrow(/invalid value/i);
  });

  test('validates event name, currency USD, and finite non-negative value', async () => {
    const validId = ga4Mp.hashClientId('cust-2');

    await expect(
      ga4Mp.sendOfflineEvent({ eventName: 'random_event', clientId: validId })
    ).rejects.toThrow(/unsupported event/i);

    await expect(
      ga4Mp.sendJobCompletedRevenue({ clientId: validId, value: -10 })
    ).rejects.toThrow(/invalid value for param 'value'/i);

    await expect(
      ga4Mp.sendJobCompletedRevenue({ clientId: validId, value: Number.NaN })
    ).rejects.toThrow(/invalid value for param 'value'/i);

    await expect(
      ga4Mp.sendJobCompletedRevenue({ clientId: validId, value: 100, currency: 'EUR' })
    ).rejects.toThrow(/invalid value for param 'currency'/i);
  });

  test('getStatus reports readiness without exposing secret values', () => {
    delete process.env.GATE_GA4_MEASUREMENT_PROTOCOL;
    const status = ga4Mp.getStatus({ GA4_MEASUREMENT_ID: 'G-123', GA4_API_SECRET: 'hidden-secret' });
    expect(status).toEqual({
      gateLive: false,
      configured: true,
      measurementIdSet: true,
      apiSecretSet: true,
      allowedEvents: ga4Mp.ALLOWED_EVENTS,
    });
    expect(JSON.stringify(status)).not.toContain('hidden-secret');
  });
});

describe('BigQuery export read-only query helper', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('returns { configured: false, rows: [] } gracefully when env vars are missing', async () => {
    const fetchFn = jest.fn();

    const gscRes = await bq.queryGscSearchData({ days: 28 }, { fetchFn, env: {} });
    const ga4Res = await bq.queryGa4Attribution({ days: 28 }, { fetchFn, env: {} });

    expect(fetchFn).not.toHaveBeenCalled();
    expect(gscRes).toEqual({ configured: false, rows: [] });
    expect(ga4Res).toEqual({ configured: false, rows: [] });
  });

  test('queryGscSearchData uses parameterized Eastern date bounds, exact hostname match, and server timeout buffer', async () => {
    const fetchFn = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        jobComplete: true,
        cacheHit: false,
        totalBytesProcessed: '4096',
        schema: {
          fields: [
            { name: 'data_date', type: 'DATE' },
            { name: 'site_url', type: 'STRING' },
            { name: 'url', type: 'STRING' },
            { name: 'query', type: 'STRING' },
            { name: 'clicks', type: 'INT64' },
            { name: 'impressions', type: 'INT64' },
            { name: 'ctr', type: 'FLOAT64' },
            { name: 'avg_position', type: 'FLOAT64' },
          ],
        },
        rows: [
          {
            f: [
              { v: '2026-11-28' },
              { v: 'https://www.wavespestcontrol.com/' },
              { v: 'https://www.wavespestcontrol.com/sarasota-pest-control/' },
              { v: 'pest control sarasota' },
              { v: '42' },
              { v: '1200' },
              { v: '0.035' },
              { v: '4.2' },
            ],
          },
        ],
      }),
    });

    const result = await bq.queryGscSearchData(
      { days: 7, domain: 'https://WavesPestControl.com/blog', limit: 25 },
      {
        fetchFn,
        getAccessToken: async () => 'fake-oauth-token',
        now: new Date('2026-11-29T02:00:00Z'), // 2026-11-28 21:00 EST
        timeoutMs: 30000,
        env: {
          GOOGLE_BIGQUERY_PROJECT_ID: 'waves-analytics-prod',
          GSC_BIGQUERY_DATASET: 'searchconsole',
        },
      }
    );

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe('https://bigquery.googleapis.com/bigquery/v2/projects/waves-analytics-prod/queries');
    expect(init.headers.Authorization).toBe('Bearer fake-oauth-token');

    const body = JSON.parse(init.body);
    expect(body.useLegacySql).toBe(false);
    expect(body.parameterMode).toBe('NAMED');
    expect(body.maximumBytesBilled).toBe(String(bq.HARD_MAX_BYTES_BILLED));
    expect(body.timeoutMs).toBe(25000); // shorter than 30000ms client timeout
    expect(body.query).toContain('WHERE data_date BETWEEN @start_date AND @end_date');
    expect(body.query).toContain('NET.HOST(site_url)');
    expect(body.query).not.toContain('wavespestcontrol.com');
    expect(body.queryParameters).toEqual([
      { name: 'start_date', parameterType: { type: 'DATE' }, parameterValue: { value: '2026-11-22' } },
      { name: 'end_date', parameterType: { type: 'DATE' }, parameterValue: { value: '2026-11-28' } },
      { name: 'limit', parameterType: { type: 'INT64' }, parameterValue: { value: '25' } },
      { name: 'domain', parameterType: { type: 'STRING' }, parameterValue: { value: 'wavespestcontrol.com' } },
    ]);

    expect(result).toEqual({
      configured: true,
      rows: [
        {
          data_date: '2026-11-28',
          site_url: 'https://www.wavespestcontrol.com/',
          url: 'https://www.wavespestcontrol.com/sarasota-pest-control/',
          query: 'pest control sarasota',
          clicks: 42,
          impressions: 1200,
          ctr: 0.035,
          avg_position: 4.2,
        },
      ],
      totalBytesProcessed: 4096,
      maximumBytesBilled: bq.HARD_MAX_BYTES_BILLED,
      cacheHit: false,
      jobComplete: true,
    });
  });

  test('handles sc-domain: GSC properties before calling NET.HOST', async () => {
    expect(bq.normalizeDomainFilter('sc-domain:WavesPestControl.com')).toBe('wavespestcontrol.com');

    const fetchFn = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        jobComplete: true,
        cacheHit: false,
        totalBytesProcessed: '1024',
        schema: {
          fields: [
            { name: 'data_date', type: 'DATE' },
            { name: 'site_url', type: 'STRING' },
            { name: 'url', type: 'STRING' },
            { name: 'query', type: 'STRING' },
            { name: 'clicks', type: 'INT64' },
            { name: 'impressions', type: 'INT64' },
            { name: 'ctr', type: 'FLOAT64' },
            { name: 'avg_position', type: 'FLOAT64' },
          ],
        },
        rows: [
          {
            f: [
              { v: '2026-11-28' },
              { v: 'sc-domain:wavespestcontrol.com' },
              { v: 'https://www.wavespestcontrol.com/' },
              { v: 'waves pest control' },
              { v: '18' },
              { v: '200' },
              { v: '0.09' },
              { v: '1.4' },
            ],
          },
        ],
      }),
    });

    const result = await bq.queryGscSearchData(
      { days: 7, domain: 'sc-domain:wavespestcontrol.com', limit: 10 },
      {
        fetchFn,
        getAccessToken: async () => 'token',
        now: new Date('2026-11-29T02:00:00Z'),
        env: {
          GOOGLE_BIGQUERY_PROJECT_ID: 'waves-analytics-prod',
          GSC_BIGQUERY_DATASET: 'searchconsole',
        },
      }
    );

    const body = JSON.parse(fetchFn.mock.calls[0][1].body);
    expect(body.query).toContain("WHEN STARTS_WITH(LOWER(site_url), 'sc-domain:')");
    expect(body.query).toContain("THEN REGEXP_REPLACE(LOWER(site_url), r'^sc-domain:', '')");
    expect(body.query).toContain('ELSE LOWER(NET.HOST(site_url))');
    expect(body.query).not.toContain('COALESCE(NET.HOST(site_url)');
    expect(body.queryParameters).toContainEqual({
      name: 'domain',
      parameterType: { type: 'STRING' },
      parameterValue: { value: 'wavespestcontrol.com' },
    });
    expect(result.rows).toEqual([
      {
        data_date: '2026-11-28',
        site_url: 'sc-domain:wavespestcontrol.com',
        url: 'https://www.wavespestcontrol.com/',
        query: 'waves pest control',
        clicks: 18,
        impressions: 200,
        ctr: 0.09,
        avg_position: 1.4,
      },
    ]);
  });

  test('rejects hostile or wildcard domain filters in queryGscSearchData', async () => {
    for (const badDomain of ["wavespestcontrol.com' OR 1=1 --", '%waves%', 'not_a_domain']) {
      await expect(
        bq.queryGscSearchData(
          { days: 7, domain: badDomain },
          {
            fetchFn: jest.fn(),
            getAccessToken: async () => 'token',
            env: {
              GOOGLE_BIGQUERY_PROJECT_ID: 'waves-analytics-prod',
              GSC_BIGQUERY_DATASET: 'searchconsole',
            },
          }
        )
      ).rejects.toThrow(/invalid domain filter/i);
    }
  });

  test('queryGa4Attribution uses identical inclusive Eastern calendar date bounds as GSC', async () => {
    // 2026-11-29T02:00:00Z is 2026-11-28 21:00 EST -> inclusive 1 day = 2026-11-28..2026-11-28
    expect(bq.buildEasternDateRange(1, new Date('2026-11-29T02:00:00Z'))).toEqual({
      startDate: '2026-11-28',
      endDate: '2026-11-28',
      startSuffix: '20261128',
      endSuffix: '20261128',
    });

    const fetchFn = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        jobComplete: true,
        cacheHit: true,
        totalBytesProcessed: '0',
        schema: {
          fields: [
            { name: 'source', type: 'STRING' },
            { name: 'medium', type: 'STRING' },
            { name: 'campaign', type: 'STRING' },
            { name: 'event_name', type: 'STRING' },
            { name: 'event_count', type: 'INT64' },
            { name: 'users', type: 'INT64' },
            { name: 'total_value', type: 'FLOAT64' },
          ],
        },
        rows: [
          {
            f: [
              { v: 'google' },
              { v: 'organic' },
              { v: '(not set)' },
              { v: 'job_completed_revenue' },
              { v: '7' },
              { v: '6' },
              { v: '1850.5' },
            ],
          },
        ],
      }),
    });

    const result = await bq.queryGa4Attribution(
      { days: 7, limit: 100 },
      {
        fetchFn,
        getAccessToken: async () => 'fake-oauth-token',
        now: new Date('2026-11-29T02:00:00Z'),
        env: {
          GOOGLE_BIGQUERY_PROJECT_ID: 'waves-analytics-prod',
          GA4_BIGQUERY_DATASET: 'analytics_487785917',
        },
      }
    );

    const body = JSON.parse(fetchFn.mock.calls[0][1].body);
    expect(body.parameterMode).toBe('NAMED');
    expect(body.query).toContain('_TABLE_SUFFIX BETWEEN @start_suffix AND @end_suffix');
    expect(body.queryParameters).toEqual([
      { name: 'start_suffix', parameterType: { type: 'STRING' }, parameterValue: { value: '20261122' } },
      { name: 'end_suffix', parameterType: { type: 'STRING' }, parameterValue: { value: '20261128' } },
      { name: 'limit', parameterType: { type: 'INT64' }, parameterValue: { value: '100' } },
    ]);

    expect(result.configured).toBe(true);
    expect(result.cacheHit).toBe(true);
    expect(result.rows).toEqual([
      {
        source: 'google',
        medium: 'organic',
        campaign: '(not set)',
        event_name: 'job_completed_revenue',
        event_count: 7,
        users: 6,
        total_value: 1850.5,
      },
    ]);
  });

  test('polls unfinished jobs and fetches subsequent result pages via getQueryResults', async () => {
    const schema = { fields: [{ name: 'query', type: 'STRING' }, { name: 'clicks', type: 'INT64' }] };
    const fetchFn = jest.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          jobComplete: false,
          jobReference: { jobId: 'job_abc_123', location: 'US' },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          jobComplete: true,
          jobReference: { jobId: 'job_abc_123', location: 'US' },
          schema,
          rows: [{ f: [{ v: 'term one' }, { v: '10' }] }],
          pageToken: 'tok_page_2',
          totalBytesProcessed: '2048',
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          jobComplete: true,
          jobReference: { jobId: 'job_abc_123', location: 'US' },
          schema,
          rows: [{ f: [{ v: 'term two' }, { v: '20' }] }],
          totalBytesProcessed: '2048',
        }),
      });

    const result = await bq.queryGscSearchData(
      { days: 7 },
      {
        fetchFn,
        getAccessToken: async () => 'token',
        env: {
          GOOGLE_BIGQUERY_PROJECT_ID: 'waves-analytics-prod',
          GSC_BIGQUERY_DATASET: 'searchconsole',
        },
      }
    );

    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(fetchFn.mock.calls[1][0]).toContain('/queries/job_abc_123?');
    expect(fetchFn.mock.calls[1][0]).toContain('location=US');
    expect(fetchFn.mock.calls[1][0]).toContain('timeoutMs=25000');
    expect(fetchFn.mock.calls[2][0]).toContain('pageToken=tok_page_2');
    expect(result.rows).toEqual([
      { query: 'term one', clicks: 10 },
      { query: 'term two', clicks: 20 },
    ]);
    expect(result.jobComplete).toBe(true);
  });

  test('preserves unsafe INT64 and exact NUMERIC/BIGNUMERIC decimals as strings', () => {
    const parsed = bq.parseBigQueryRows(
      {
        fields: [
          { name: 'safe_int', type: 'INT64' },
          { name: 'huge_int', type: 'INT64' },
          { name: 'exact_money', type: 'NUMERIC' },
          { name: 'big_dec', type: 'BIGNUMERIC' },
          { name: 'ratio', type: 'FLOAT64' },
        ],
      },
      [
        {
          f: [
            { v: '42' },
            { v: '9007199254740993' }, // > Number.MAX_SAFE_INTEGER
            { v: '12345678901234567890.123456789' },
            { v: '99999999999999999999999999.0001' },
            { v: '0.25' },
          ],
        },
      ]
    );

    expect(parsed).toEqual([
      {
        safe_int: 42,
        huge_int: '9007199254740993',
        exact_money: '12345678901234567890.123456789',
        big_dec: '99999999999999999999999999.0001',
        ratio: 0.25,
      },
    ]);
  });

  test('logs only structured status and reason on BigQuery HTTP errors (no raw error body)', async () => {
    const errSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
    const fetchFn = jest.fn().mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({
        error: {
          code: 403,
          status: 'PERMISSION_DENIED',
          message: 'Access Denied: sa-secret@waves-prod.iam.gserviceaccount.com lacks bigquery.jobs.create',
          errors: [{ reason: 'accessDenied' }],
        },
      }),
    });

    await expect(
      bq.queryGscSearchData(
        { days: 7 },
        {
          fetchFn,
          getAccessToken: async () => 'token',
          env: {
            GOOGLE_BIGQUERY_PROJECT_ID: 'waves-analytics-prod',
            GSC_BIGQUERY_DATASET: 'searchconsole',
          },
        }
      )
    ).rejects.toThrow('BigQuery HTTP 403 (accessDenied)');

    expect(errSpy).toHaveBeenCalledWith('[BigQuery] BigQuery HTTP 403 (accessDenied)');
    expect(errSpy.mock.calls[0][0]).not.toContain('gserviceaccount.com');
  });

  test('enforces maximumBytesBilled <= 1 GiB cap even if caller requests more', async () => {
    expect(bq.clampMaximumBytesBilled()).toBe(bq.HARD_MAX_BYTES_BILLED);
    expect(bq.clampMaximumBytesBilled(500 * 1024 * 1024)).toBe(500 * 1024 * 1024);
    expect(bq.clampMaximumBytesBilled(50 * 1024 * 1024 * 1024)).toBe(bq.HARD_MAX_BYTES_BILLED);
    expect(() => bq.clampMaximumBytesBilled(0)).toThrow(/positive finite/i);
    expect(() => bq.clampMaximumBytesBilled(-1)).toThrow(/positive finite/i);

    const fetchFn = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ schema: { fields: [] }, rows: [], totalBytesProcessed: '0' }),
    });

    const res = await bq.queryGscSearchData(
      { days: 7 },
      {
        fetchFn,
        getAccessToken: async () => 'token',
        maximumBytesBilled: 999 * 1024 * 1024 * 1024,
        env: {
          GOOGLE_BIGQUERY_PROJECT_ID: 'waves-analytics-prod',
          GSC_BIGQUERY_DATASET: 'searchconsole',
        },
      }
    );

    const sentBody = JSON.parse(fetchFn.mock.calls[0][1].body);
    expect(sentBody.maximumBytesBilled).toBe(String(bq.HARD_MAX_BYTES_BILLED));
    expect(res.maximumBytesBilled).toBe(bq.HARD_MAX_BYTES_BILLED);
  });

  test('rejects invalid dataset identifiers and does not expose arbitrary SQL runner', async () => {
    expect(bq.runBigQueryQuery).toBeUndefined();

    await expect(
      bq.queryGscSearchData(
        { days: 7 },
        {
          getAccessToken: async () => 'token',
          fetchFn: jest.fn(),
          env: {
            GOOGLE_BIGQUERY_PROJECT_ID: 'waves-analytics-prod',
            GSC_BIGQUERY_DATASET: 'bad`dataset;drop',
          },
        }
      )
    ).rejects.toThrow(/invalid GSC_BIGQUERY_DATASET/i);
  });

  test('getStatus reports dataset and credential configuration cleanly', () => {
    const status = bq.getStatus({
      GOOGLE_BIGQUERY_PROJECT_ID: 'waves-analytics-prod',
      GSC_BIGQUERY_DATASET: 'searchconsole',
      GOOGLE_SERVICE_ACCOUNT_JSON: '{"client_email":"sa@test.iam.gserviceaccount.com"}',
    });
    expect(status).toEqual({
      configured: true,
      gscConfigured: true,
      ga4Configured: false,
      projectIdSet: true,
      gscDatasetSet: true,
      ga4DatasetSet: false,
      credentialsConfigured: true,
      maxBytesBilled: bq.HARD_MAX_BYTES_BILLED,
    });
  });
});
