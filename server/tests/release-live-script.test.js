const { quietWindow, release } = require('../../scripts/release-live');

const at = (iso) => new Date(iso);
const OPEN = at('2026-12-24T15:21:00Z');

function github({ main = 'new', live = 'old', patchStatus = 200 } = {}) {
  const calls = [];
  const reply = (status, body) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
  const fetchImpl = async (url, { method, body }) => {
    calls.push([method, url.split('/git/')[1], body && JSON.parse(body)]);
    if (method !== 'GET') return reply(patchStatus, {});
    const sha = url.endsWith('/main') ? main : live;
    return sha ? reply(200, { object: { sha } }) : reply(404, {});
  };
  return { fetchImpl, writes: () => calls.filter(([method]) => method !== 'GET') };
}
const run = (gh, extra = {}) => release({ repo: 'o/r', token: 't', now: OPEN, log: () => {}, fetchImpl: gh.fetchImpl, ...extra });

describe('release-live', () => {
  test.each([
    ['2026-12-24T08:49:00Z', false], // 3:49 AM EST
    ['2026-12-24T08:50:00Z', true],
    ['2026-12-24T09:19:00Z', true],
    ['2026-12-24T09:20:00Z', false],
    ['2026-07-02T08:00:00Z', true], // 4:00 AM EDT
    ['2026-12-28T11:40:00Z', true], // Monday 6:40 AM
    ['2026-12-28T12:15:00Z', false],
    ['2026-12-29T11:45:00Z', false], // Tuesday
  ])('quiet window at %s is %s', (iso, quiet) => {
    expect(Boolean(quietWindow(at(iso)))).toBe(quiet);
  });

  test('moves live to main without force', async () => {
    const gh = github();
    await expect(run(gh)).resolves.toBe('released');
    expect(gh.writes()).toEqual([['PATCH', 'refs/heads/live', { sha: 'new', force: false }]]);
  });

  test('creates live the first time', async () => {
    const gh = github({ live: null });
    await run(gh);
    expect(gh.writes()).toEqual([['POST', 'refs', { ref: 'refs/heads/live', sha: 'new' }]]);
  });

  test('writes nothing when live is current', async () => {
    const gh = github({ live: 'new' });
    await expect(run(gh)).resolves.toBe('current');
    expect(gh.writes()).toEqual([]);
  });

  test('waits in a quiet window unless urgent', async () => {
    const now = at('2026-12-24T09:00:00Z');
    const gh = github();
    await expect(run(gh, { now })).resolves.toBe('waiting');
    expect(gh.writes()).toEqual([]);
    await expect(run(gh, { now, urgent: true })).resolves.toBe('released');
  });

  test('fails loudly when live cannot move forward', async () => {
    await expect(run(github({ patchStatus: 422 }))).rejects.toThrow('422');
  });
});
