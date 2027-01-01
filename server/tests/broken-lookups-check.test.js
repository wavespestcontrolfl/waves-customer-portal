/**
 * broken-lookups-check: every free look-up that needs no details is run each night; one that fails twice is listed for
 * Claude, kept for the morning email, and retired when it works again.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/ops-digest', () => ({ deliverOpsDigest: jest.fn(async () => ({ ok: true, channel: 'in_app', id: 'n1' })) }));
jest.mock('../services/ops-digest-fall-off', () => ({ retireIfClean: jest.fn(async () => 0) }));

const db = require('../models/db');
const { deliverOpsDigest } = require('../services/ops-digest');
const { retireIfClean } = require('../services/ops-digest-fall-off');
const registry = require('../services/intelligence-bar/action-registry');
const { runBrokenLookupsCheck, OPS_KEY, RINGS, PORTAL, OUTSIDE, LEFT_OUT } = require('../services/broken-lookups-check');

const saved = [];
beforeEach(() => {
  jest.clearAllMocks();
  saved.length = 0;
  db.mockImplementation(() => ({ insert: (row) => { saved.push(JSON.parse(row.value)); return { onConflict: () => ({ merge: async () => {} }) }; } }));
});
afterEach(() => jest.restoreAllMocks());
const wait = jest.fn(async () => {});

test('every read look-up that needs no details is tested or left out with a reason, once', () => {
  const free = [...registry.actions.values()]
    .filter((a) => a.kind === 'read' && a.approval === null && !(a.definition.input_schema.required || []).length).map((a) => a.id).sort();
  expect([...RINGS, ...PORTAL, ...OUTSIDE, ...Object.keys(LEFT_OUT)].sort()).toEqual(free);
});

test('a look-up that fails once and then answers is not reported', async () => {
  const seen = new Set();
  const ask = async (name) => name !== 'query_leads' || seen.size === seen.add(name).size;
  expect(await runBrokenLookupsCheck({ ask, wait })).toEqual({ broken: [] });
  expect(wait).toHaveBeenCalledWith(60000);
  expect(saved[0].broken).toEqual([]);
  expect(retireIfClean).toHaveBeenCalledWith(OPS_KEY);
  expect(deliverOpsDigest).not.toHaveBeenCalled();
});

test.each([
  ['a failed listing read', { connected: true, listing_state_error: 'invalid_grant', recent_posts: [] }, ['get_gbp_status']],
  ['a failed posts read', { connected: true, listing_state: {}, posts_error: 'HTTP 500' }, ['get_gbp_status']],
  ['a failed sign-in check', { connected: false, error: 'timed out' }, ['get_gbp_status']],
  ['a place that is not connected', { connected: false, note: 'Not connected' }, []],
])('Google Business Profile: %s inside the answer', async (_what, place, expected) => {
  jest.spyOn(registry, 'execute').mockImplementation(async (name) => (name === 'get_gbp_status' ? { locations: [{ connected: true, listing_state: {} }, place] } : { ok: true }));
  expect((await runBrokenLookupsCheck({ wait })).broken).toEqual(expected);
});

test('one that fails twice goes to Claude by name only: an error or a throw counts, a switched-off one does not', async () => {
  jest.spyOn(registry, 'execute').mockImplementation(async (name) => {
    if (name === 'get_lost_analysis') return { error: 'no column for Pat Sample 941-555-0100' };
    if (name === 'get_play_store_status') throw new Error('Unexpected end of JSON input');
    if (name === 'list_field_dev_notes') return { error: 'Capability is unavailable to this actor', code: 'permission_denied' };
    return { ok: true };
  });
  const result = await runBrokenLookupsCheck({ wait });
  expect(result.broken).toEqual(['get_lost_analysis', 'get_play_store_status']);
  expect(saved[0].broken).toEqual(result.broken);
  const digest = deliverOpsDigest.mock.calls[0][0];
  expect(digest).toMatchObject({ key: OPS_KEY, dedupeKey: OPS_KEY, refreshOnDedupe: true, fallOff: true, count: 2, itemKeys: result.broken, subject: 'FIX: 2 look-ups broken' });
  expect(JSON.stringify([digest, saved])).not.toMatch(/Pat Sample|555-0100/);
});

describe('a look-up whose key the 7 AM check already reported', () => {
  const withRefused = (...platforms) => db.mockImplementation((table) => (table === 'token_credentials'
    ? { where: () => ({ select: async () => platforms.map((platform) => ({ platform })) }) }
    : { insert: (row) => { saved.push(JSON.parse(row.value)); return { onConflict: () => ({ merge: async () => {} }) }; } }));
  const ask = async (name) => !['get_mercury_account', 'query_leads'].includes(name);

  test('is left out of the alert and kept for the morning email', async () => {
    withRefused('mercury');
    await runBrokenLookupsCheck({ ask, wait });
    expect(saved[0].broken.sort()).toEqual(['get_mercury_account', 'query_leads']);
    expect(deliverOpsDigest.mock.calls[0][0].itemKeys).toEqual(['query_leads']);
  });
  test('alone, it raises no alert and closes the old one', async () => {
    withRefused('mercury');
    await runBrokenLookupsCheck({ ask: async (name) => name !== 'get_mercury_account', wait });
    expect(deliverOpsDigest).not.toHaveBeenCalled();
    expect(retireIfClean).toHaveBeenCalledWith(OPS_KEY);
  });
  test('with a working key, it is reported', async () => {
    withRefused('stripe');
    await runBrokenLookupsCheck({ ask: async (name) => name !== 'get_mercury_account', wait });
    expect(deliverOpsDigest.mock.calls[0][0].itemKeys).toEqual(['get_mercury_account']);
  });
});
