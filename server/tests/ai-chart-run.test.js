/** One asked-for chart, from the words to the rows: the repair round, columns that do not match, and the hourly limit. */
const mockGenerate = jest.fn();
const mockIntent = jest.fn();
const mockQuery = jest.fn();
const mockFlag = jest.fn();
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/ai-chart-builder', () => ({ generateChartSpec: (...a) => mockGenerate(...a), extractImageIntent: (...a) => mockIntent(...a) }));
jest.mock('../services/analytics-sql-sandbox', () => ({ runReadOnlyAnalyticsQuery: (...a) => mockQuery(...a) }));
jest.mock('../services/feature-flags', () => ({ isUserFeatureEnabled: (...a) => mockFlag(...a) }));

const { aiChartsEnabled, runChart, HOURLY_LIMIT, MAX_ROWS } = require('../services/ai-chart-run');

const spec = (over = {}) => ({ sql: 'SELECT 1 AS a FROM ai_leads', chartType: 'bar', title: 'Leads by source', x: 'source', y: ['leads'], yFormat: 'count', explanation: '', ...over });
const rows = [{ source: 'Google', leads: 3 }];
const answer = { rows, fields: ['source', 'leads'] };
let person = 0;
const run = (over = {}) => runChart({ technicianId: `p${++person}`, request: 'leads by source', ...over });

beforeEach(() => { jest.resetAllMocks(); mockGenerate.mockResolvedValue({ ok: true, spec: spec() }); mockQuery.mockResolvedValue(answer); });

test('answers with the spec and the rows its query returned', async () => {
  expect(await run()).toEqual({ ok: true, chart: { spec: spec(), rows, fields: answer.fields, more: false } });
  expect(mockGenerate).toHaveBeenCalledTimes(1);
  expect(mockIntent).not.toHaveBeenCalled();
});

test('a query that does not run is written again once, with the reason; a second failure is told plainly', async () => {
  mockQuery.mockRejectedValueOnce(new Error('column "x" does not exist'));
  expect((await run()).ok).toBe(true);
  expect(mockGenerate.mock.calls[1][1]).toEqual({ intent: null, errorContext: 'column "x" does not exist' });

  mockQuery.mockRejectedValue(new Error('column "x" does not exist'));
  mockGenerate.mockClear();
  expect(await run()).toEqual({ ok: false, code: 'chart_query_failed', message: 'The question could not be turned into a query that runs.' });
  expect(mockGenerate).toHaveBeenCalledTimes(2);
});

test('a chart that names a column that did not come back is pointed at one that did', async () => {
  mockGenerate.mockResolvedValue({ ok: true, spec: spec({ x: 'origin', y: ['total'] }) });
  expect((await run()).chart.spec).toMatchObject({ x: 'source', y: ['leads'] });
  expect(mockGenerate).toHaveBeenCalledTimes(2);
  // The repair could not be read: the first rows are still the answer.
  mockGenerate.mockReset().mockResolvedValueOnce({ ok: true, spec: spec({ y: ['total'] }) }).mockResolvedValueOnce({ ok: false, reason: 'llm_error' });
  expect((await run()).chart).toMatchObject({ rows, spec: { y: ['leads'] } });
});

test('what the numbers cannot answer is said in words, and no query runs', async () => {
  mockGenerate.mockResolvedValue({ ok: false, reason: 'unanswerable', message: 'No weather data.' });
  expect(await run()).toEqual({ ok: false, code: 'chart_not_answerable', message: 'No weather data.' });
  expect(mockQuery).not.toHaveBeenCalled();
});

test('a picture is read for what it asks, three at most', async () => {
  mockIntent.mockResolvedValue({ metric: 'leads' });
  await run({ images: [1, 2, 3, 4].map((n) => ({ mimeType: 'image/png', data: `${n}` })) });
  expect(mockIntent.mock.calls[0][0]).toHaveLength(3);
  expect(mockGenerate.mock.calls[0][1]).toEqual({ intent: { metric: 'leads' } });
});

test('a very long answer is cut and says so', async () => {
  mockQuery.mockResolvedValue({ rows: Array(MAX_ROWS + 1).fill(rows[0]), fields: answer.fields });
  const { chart } = await run();
  expect(chart.rows).toHaveLength(MAX_ROWS);
  expect(chart.more).toBe(true);
});

test('one person gets the hourly number of charts, then no model call is made', async () => {
  for (let i = 0; i < HOURLY_LIMIT; i += 1) expect((await run({ technicianId: 'busy' })).ok).toBe(true);
  mockGenerate.mockClear();
  expect(await run({ technicianId: 'busy' })).toMatchObject({ ok: false, code: 'too_many_charts' });
  expect(mockGenerate).not.toHaveBeenCalled();
  expect((await run()).ok).toBe(true);
});

test('the feature is off when it cannot be read', async () => {
  mockFlag.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('down'));
  expect(await aiChartsEnabled('p')).toBe(true);
  expect(await aiChartsEnabled('p')).toBe(false);
});
