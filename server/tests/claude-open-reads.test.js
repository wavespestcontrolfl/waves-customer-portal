/** The screens the owner may open, in the bar and by the full Claude key, besides the reviewed catalog (scripts/build-claude-open-reads.js). */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { answersItself, buildOpenReads, isPlainRead } = require('../../scripts/build-claude-open-reads');
const listed = require('../services/intelligence-bar/claude-open-reads.json');
const catalog = require('../services/intelligence-bar/admin-read-catalog.json');
const rules = require('../utils/admin-read-rules');
const { executeAdminReadTool } = require('../services/intelligence-bar/admin-read-tools');

const AUTH = 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJ0ZXN0IjoidG9rZW4ifQ.c2lnbmF0dXJl';
const reviewed = new Set(catalog.entries.map(entry => entry.endpoint));
const extra = listed.filter(entry => !reviewed.has(entry.endpoint));
const PLAIN = extra.find(entry => !entry.endpoint.includes(':'));
const KEYED = extra.find(entry => entry.blocked.length && rules.patternParams(entry.endpoint).length === 1);
const owner = { fullAccess: true, isAdmin: true, staffAuthorization: AUTH };
const claude = { ...owner, claudeKey: true };
const answer = body => ({ status: 200, headers: { get: key => (key.toLowerCase() === 'content-type' ? 'application/json' : null) }, text: async () => JSON.stringify(body) });
const read = (input, context = claude) => executeAdminReadTool('read_admin_data', input, context);

const env = { ...process.env };
beforeEach(() => {
  Object.assign(process.env, { GATE_IB_GENERAL_READ: 'true', GATE_IB_PLATFORM: 'true' });
  global.fetch = jest.fn(async () => answer({ ok: true }));
});
afterAll(() => { process.env = env; });

test('every listed screen is still a plain read. If this fails: npm run claude:open-reads, and commit the result', () => {
  const now = new Map(buildOpenReads().map(entry => [entry.endpoint, JSON.stringify(entry)]));
  expect(listed.filter(entry => now.get(entry.endpoint) !== JSON.stringify(entry)).map(entry => entry.endpoint)).toEqual([]);
}, 120000);

test.each([
  ['a write', ['write:insert']], ['a paid or outside service', ['outside_service:services/stripe.js']], ['a signed file link', ['signed_url:getSignedUrl']],
  ['a file', ['no_json_response']], ['a new customer link', ['credential_link:mintLeadConsultationToken']],
])('%s keeps a screen off the list', (_name, signals) => {
  expect(isPlainRead({ signals, unresolved: [] })).toBe(false);
});

test('a call the scan cannot follow keeps a screen off the list; a secret-looking name does not', () => {
  expect(isPlainRead({ signals: [], unresolved: ['services/x.js#mystery'] })).toBe(false);
  expect(isPlainRead({ signals: ['credential_table:customers', 'credential_field:session'], unresolved: [] })).toBe(true);
  expect(isPlainRead({ reason: 'denied_prefix' })).toBe(false);
});

test('AI spend, models and draft scores are open; the price pull is not', () => {
  const open = new Set(listed.map(entry => entry.endpoint));
  expect(['/admin/agents/control/usage', '/admin/agents/models', '/admin/agents/shadow-scores'].filter(screen => !open.has(screen))).toEqual([]);
  expect(isPlainRead({ signals: ['outside_service:llm-cost'], unresolved: [] })).toBe(true);
  expect(isPlainRead({ signals: ['outside_service:llm-cost', 'write:insert'], unresolved: [] })).toBe(false);
});

test('Margins and Price check are open; a write or another outside service would shut them, and no other screen gets their pass', () => {
  const open = new Set(listed.map(entry => entry.endpoint));
  const [margins, priceCheck] = ['/admin/job-costs/margins', '/admin/job-costs/margins/price-check'];
  expect([margins, priceCheck].filter(screen => !open.has(screen))).toEqual([]);
  expect(open.has('/admin/job-costs/margins/customers')).toBe(false);
  const seen = { signals: ['write:transaction', 'outside_service:twilio'], unresolved: ['services/x.js#mystery'] };
  expect(isPlainRead(seen, margins)).toBe(true);
  expect(isPlainRead(seen, '/admin/job-costs/margins/customers')).toBe(false);
  expect(isPlainRead({ ...seen, signals: ['write:insert'] }, margins)).toBe(false);
  expect(isPlainRead({ ...seen, signals: ['outside_service:stripe'] }, priceCheck)).toBe(false);
});

test('a route that only checks and passes the request on hides nothing written after it', () => {
  const { table } = require('../../scripts/build-ib-admin-read-catalog').routeTable();
  const first = full => table.find(route => route.full === full);
  expect(answersItself(table.find(route => route.file.endsWith('admin-equipment-maintenance.js') && /\/mileage$/.test(route.full)))).toBe(false);
  expect(answersItself(first('/admin/leads/sources'))).toBe(true);
  // Its real handler sits behind a table set-up step that writes, so the screen stays shut.
  expect(listed.some(entry => entry.endpoint === '/admin/equipment-maintenance/:id/mileage')).toBe(false);
});

test('a bid draft opens as a look-up; the file downloads its paid read makes would shut it', () => {
  const endpoint = '/admin/bid-desk/:id/draft';
  expect(listed.some(entry => entry.endpoint === endpoint)).toBe(true);
  for (const signal of ['outside:fetch', 'write:update', 'outside_service:gmail']) expect(isPlainRead({ signals: [signal], unresolved: [] }, endpoint)).toBe(false);
});

describe('screens read to the end by hand (scripts/claude-read-by-hand.json)', () => {
  const byHand = require('../../scripts/claude-read-by-hand.json');
  const rows = Object.entries(byHand);

  test('no row passes a write, an outside service or a new customer link, and each says why', () => {
    const passed = rows.flatMap(([, { seen }]) => seen).filter(item => !item.includes('#'));
    expect(passed.filter(item => !/^(signed_url:|write:transaction$|no_json_response$|outside_service:admin-alert-names$)/.test(item))).toEqual([]);
    expect(rows.filter(([, { why }]) => !why)).toEqual([]);
  });

  test('anything new on such a screen shuts it, and its pass is for that screen only', () => {
    const [endpoint, { seen }] = rows.find(([, row]) => row.seen.includes('write:transaction'));
    const verdict = { signals: seen.filter(item => !item.includes('#')), unresolved: seen.filter(item => item.includes('#')) };
    expect(isPlainRead(verdict, endpoint)).toBe(true);
    expect(isPlainRead(verdict, '/admin/another-screen')).toBe(false);
    for (const signal of ['write:insert', 'write:raw_sql', 'outside_service:twilio']) expect(isPlainRead({ ...verdict, signals: [...verdict.signals, signal] }, endpoint)).toBe(false);
    expect(isPlainRead({ ...verdict, unresolved: [...verdict.unresolved, 'services/x.js#mystery'] }, endpoint)).toBe(false);
  });
});

test('a raw UPDATE reads as a write and a waiting lock keeps a screen shut; a try-lock does neither', () => {
  const { SQL_WRITE_RE, SQL_LOCK_RE } = require('../../scripts/build-ib-admin-read-catalog');
  for (const sql of ['UPDATE newsletter_subscribers SET x = 1', 'update public.leads set a = 1']) expect(sql).toMatch(SQL_WRITE_RE);
  expect('select pg_advisory_xact_lock(1)').toMatch(SQL_LOCK_RE);
  expect(isPlainRead({ signals: ['write:advisory_lock'], unresolved: [] })).toBe(false);
  for (const sql of ['SELECT pg_try_advisory_xact_lock(1)', 'select updated_at from leads', 'select last_update from leads']) {
    expect(sql).not.toMatch(SQL_WRITE_RE);
    expect(sql).not.toMatch(SQL_LOCK_RE);
  }
});

test('filters a handler hands on are declared, so a chart period, a builder name or a status reaches the screen', async () => {
  const filters = endpoint => listed.find(entry => entry.endpoint === endpoint).query;
  const charts = listed.filter(entry => entry.endpoint.endsWith('/charts'));
  expect(charts.length).toBeGreaterThan(5);
  expect(charts.filter(entry => !entry.query.includes('period'))).toEqual([]);
  expect(filters('/admin/prospects/builders/permits')).toEqual(['builder', 'kind']);
  expect(filters('/admin/requests')).toEqual(['customerId', 'limit', 'openOnly', 'page', 'status']);
  const payLines = require('fs').readFileSync(require.resolve('../services/payroll-pay-lines'), 'utf8').match(/const listSchema = Joi\.object\(\{([\s\S]*?)\n\}\)/)[1];
  expect(filters('/admin/payroll/pay-lines')).toEqual([...payLines.matchAll(/^ {2}(\w+): Joi/gm)].map(match => match[1]).sort());
  await read({ endpoint: '/admin/customers/charts', query: { period: 'last_year' } });
  expect(String(global.fetch.mock.calls[0][0])).toContain('/admin/customers/charts?period=last_year');
  expect(await read({ endpoint: '/admin/customers/charts', query: { perod: 'year' } })).toMatchObject({ code: 'invalid_input' });
});

test('sign-in, credential and file paths are never listed', () => {
  expect(extra.length).toBeGreaterThan(200);
  expect(listed.filter(entry => rules.denyReason(entry.endpoint))).toEqual([]);
});

test('the owner opens and finds the extra screens, by Claude key or in the bar; no other login does', async () => {
  const find = context => executeAdminReadTool('find_admin_reads', { query: PLAIN.endpoint.replace(/[/-]/g, ' ') }, context);
  for (const context of [claude, owner]) {
    expect(await read({ endpoint: PLAIN.endpoint }, context)).toMatchObject({ status: 200, data: { ok: true } });
    expect(JSON.stringify(await find(context))).toContain(`"${PLAIN.endpoint}"`);
  }
  global.fetch.mockClear();
  const office = { isAdmin: true, staffAuthorization: AUTH };
  const technician = { ...office, isAdmin: false };
  for (const context of [office, { ...office, claudeKey: true }, technician, { ...technician, fullAccess: true }]) {
    for (const { endpoint } of extra) expect(await read({ endpoint }, context)).toHaveProperty('error');
    expect(JSON.stringify(await find(context))).not.toContain(`"${PLAIN.endpoint}"`);
  }
  expect(global.fetch).not.toHaveBeenCalled();
});

test('passwords, bank, card and Social Security numbers never reach the bar from these screens', async () => {
  global.fetch = jest.fn(async () => answer({
    id: 'a1', employee: 'Pat Sample', ssn: '123456789', routing_number: '063100277', password: 'hunter2x', hours: 38.5, last_four: '6789',
    note: 'Account number 000123456789, SSN 123-45-6789, card 4242 4242 4242 4242',
  }));
  const { data } = await read({ endpoint: PLAIN.endpoint }, owner);
  expect(data).toMatchObject({ id: 'a1', employee: 'Pat Sample', hours: 38.5, last_four: '6789' });
  expect(JSON.stringify(data)).not.toMatch(/123456789|063100277|hunter2x|123-45-6789|4242 4242 4242/);
});

test('a screen on neither list stays shut, and a value cannot spell another screen', async () => {
  expect(await read({ endpoint: '/admin/feature-flags' })).toHaveProperty('error');
  const [param] = rules.patternParams(KEYED.endpoint);
  const at = rules.splitPath(KEYED.endpoint).indexOf(`:${param}`);
  const spelled = rules.splitPath(KEYED.blocked[0])[at];
  for (const value of [spelled, spelled.toUpperCase(), '..', 'a/b', 'a?b']) {
    expect(await read({ endpoint: KEYED.endpoint, params: { [param]: value } })).toHaveProperty('error');
  }
  expect(global.fetch).not.toHaveBeenCalled();
  for (const value of ['new_lead', '12', 'invoice.sent', 'session.export', 'report.pdf']) {
    expect(await read({ endpoint: KEYED.endpoint, params: { [param]: value } })).toMatchObject({ status: 200 });
  }
});

test('the Claude key gets up to 200,000 characters, the bar still 12,000, and secrets go from both', async () => {
  const rows = count => ({ password: 'hunter2x', rows: Array.from({ length: count }, (_, i) => ({ i, text: 'plain words '.repeat(8) })) });
  const size = result => JSON.stringify(result.data).length;
  global.fetch = jest.fn(async () => answer(rows(1000)));
  const whole = await read({ endpoint: PLAIN.endpoint });
  expect(whole.truncated).toBe(false);
  expect(size(whole)).toBeGreaterThan(100000);
  expect(JSON.stringify(whole)).not.toContain('hunter2x');
  const endpoint = catalog.entries.find(entry => !entry.keep && !entry.params.length).endpoint;
  const bar = await read({ endpoint }, owner);
  expect(bar.truncated).toBe(true);
  expect(size(bar)).toBeLessThanOrEqual(12000);
  expect(size(await read({ endpoint: PLAIN.endpoint }, owner))).toBeLessThanOrEqual(12000);
  global.fetch = jest.fn(async () => answer(rows(5000)));
  const cut = await read({ endpoint: PLAIN.endpoint });
  expect(cut.truncated).toBe(true);
  expect(size(cut)).toBeLessThanOrEqual(200000);
});
