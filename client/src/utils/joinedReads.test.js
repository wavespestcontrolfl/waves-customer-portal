// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { adminFetch } from './admin-fetch';

const sourceList = (file) => {
  const source = readFileSync(new URL(file, import.meta.url), 'utf8');
  return source.match(/const LISTS = (?:new Set\()?\[([\s\S]*?)\]/)[1].match(/'[^']+'/g).map((path) => path.replace("'/api/", "'/"));
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const askedOf = (url) => new URL(url, 'https://portal.test').searchParams.getAll('ask');
// A server that answers every list with its own address, on the joined request and alone. `own` changes one list's answer.
function server({ own = {}, leaveOut = [], joined } = {}) {
  const answer = (path) => own[path] || { status: 200, body: { from: path } };
  return vi.fn(async (url) => {
    if (!url.startsWith('/api/admin/schedule/side-lists')) { const { status, body } = answer(url.slice('/api'.length)); return json(body, status); }
    if (joined) return joined(url);
    return new Response(askedOf(url).filter((path) => !leaveOut.includes(path)).map((path) => `${JSON.stringify({ path, ...answer(path) })}\n`).join(''));
  });
}
const use = (fetch) => { vi.stubGlobal('fetch', fetch); return () => fetch.mock.calls.map(([url]) => url); };
const HOLD = '/admin/schedule/on-hold';
const CALLERS = '/admin/schedule/held-visits?date=2027-01-04';
const ALERTS = '/admin/dispatch/alerts?limit=200&offset=0';

describe('the small lists around Schedule', () => {
  beforeEach(() => localStorage.setItem('waves_admin_token', 'token-1'));
  afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });

  it('names the same lists as the server', () => {
    expect(sourceList('./joinedReads.js')).toEqual(sourceList('../../../server/routes/admin-side-lists.js'));
  });

  it('go out as one request when they are asked for in the same moment, and each caller gets its own', async () => {
    const urls = use(server());
    const read = await Promise.all([HOLD, CALLERS, ALERTS].map((path) => adminFetch(path)));
    expect(read).toEqual([HOLD, CALLERS, ALERTS].map((from) => ({ from })));
    expect(urls()).toHaveLength(1);
    expect(askedOf(urls()[0])).toEqual([HOLD, CALLERS, ALERTS]);
    expect(fetch.mock.calls[0][1].headers.Authorization).toBe('Bearer token-1');
  });

  it('a list asked for alone, or later, goes to its own address', async () => {
    const urls = use(server());
    await adminFetch(HOLD);
    await adminFetch(CALLERS);
    expect(urls()).toEqual([`/api${HOLD}`, `/api${CALLERS}`]);
  });

  it('leaves every other read and every change alone', async () => {
    const urls = use(server());
    await Promise.all([adminFetch('/admin/schedule?date=2027-01-04'), adminFetch(HOLD, { method: 'POST', body: '{}' }), adminFetch(CALLERS, { signal: new AbortController().signal }), adminFetch(HOLD)]);
    expect(urls().filter((url) => url.includes('side-lists'))).toEqual([]);
    expect(urls()).toHaveLength(4);
  });

  it('a refused or broken list fails alone, with its own words and code', async () => {
    use(server({ own: { [HOLD]: { status: 404, body: { error: 'Holds are off', enabled: false } }, [ALERTS]: { status: 403, body: { error: 'Admin access required', code: 'ADMIN_ONLY' } } } }));
    const [hold, callers, alerts] = await Promise.allSettled([HOLD, CALLERS, ALERTS].map((path) => adminFetch(path)));
    expect(callers.value).toEqual({ from: CALLERS });
    expect(hold.reason).toMatchObject({ status: 404, details: { enabled: false } });
    expect(alerts.reason).toMatchObject({ status: 403, code: 'ADMIN_ONLY', message: 'Admin access required' });
  });

  it.each([
    ['its line did not come', { leaveOut: [CALLERS] }, [CALLERS]],
    ['the joined request is refused', { joined: async () => json({ error: 'no' }, 500) }, [HOLD, CALLERS, ALERTS]],
    ['the joined request does not get through', { joined: async () => { throw new TypeError('offline'); } }, [HOLD, CALLERS, ALERTS]],
    ['the line breaks halfway', { joined: async () => new Response(`${JSON.stringify({ path: HOLD, status: 200, body: { from: HOLD } })}\n{"path"`) }, [CALLERS, ALERTS]],
  ])('a list asks for itself when %s', async (_why, options, alone) => {
    const urls = use(server(options));
    const read = await Promise.all([HOLD, CALLERS, ALERTS].map((path) => adminFetch(path)));
    expect(read.map(({ from }) => from)).toEqual([HOLD, CALLERS, ALERTS]);
    expect(urls().slice(1)).toEqual(alone.map((path) => `/api${path}`));
  });

  it('does not wait on a silent connection', async () => {
    vi.useFakeTimers();
    try {
      const urls = use(vi.fn(async (url, init) => (url.includes('side-lists')
        ? new Promise((_, reject) => { init.signal.addEventListener('abort', () => reject(new Error('stopped'))); }) : json({ from: url }))));
      const read = Promise.all([adminFetch(HOLD), adminFetch(CALLERS)]);
      await vi.advanceTimersByTimeAsync(5100);
      expect(await read).toHaveLength(2);
      expect(urls()).toHaveLength(3);
    } finally { vi.useRealTimers(); }
  });

  it('one list asked for twice at once is still read twice, as before', async () => {
    const urls = use(server());
    await Promise.all([adminFetch(HOLD), adminFetch(HOLD), adminFetch(CALLERS)]);
    expect(urls()).toHaveLength(2);
    expect(urls().filter((url) => url === `/api${HOLD}`)).toHaveLength(1);
  });

  it('never sends two sign-ins on one request', async () => {
    const urls = use(server());
    const first = [adminFetch(HOLD), adminFetch(CALLERS)];
    localStorage.setItem('waves_admin_token', 'token-2');
    await Promise.all([...first, adminFetch(ALERTS)]);
    expect(askedOf(urls().find((url) => url.includes('side-lists')))).toEqual([HOLD, CALLERS]);
    expect(fetch.mock.calls.find(([url]) => url === `/api${ALERTS}`)[1].headers.Authorization).toBe('Bearer token-2');
  });
});
