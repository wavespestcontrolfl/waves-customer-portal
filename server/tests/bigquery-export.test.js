const logger = require('../services/logger');
const bq = require('../services/analytics/bigquery-export');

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
