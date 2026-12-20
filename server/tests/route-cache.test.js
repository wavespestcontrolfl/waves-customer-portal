/**
 * The 60-second answer cache of the dashboard feeds: a repeated read gets the
 * same answer, and "Try again" (fetch cache: "reload", which browsers send as
 * Cache-Control: no-cache) gets a fresh one, so a part that failed is read again.
 */
const express = require('express');
const { cacheRoute } = require('../utils/route-cache');

let server; let base; let reads = 0;
beforeAll(async () => {
  const app = express();
  app.get('/feed', cacheRoute(60), (_req, res) => { reads += 1; res.json({ leaderboard: reads === 1 ? null : ['Fixture tech'] }); });
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));

test('a retry reads past a cached answer with a failed part, and later readers get the fresh answer', async () => {
  const read = async (headers = {}) => (await fetch(`${base}/feed`, { headers })).json();
  expect(await read()).toEqual({ leaderboard: null });
  expect(await read()).toEqual({ leaderboard: null }); // cached
  expect(await read({ 'Cache-Control': 'no-cache' })).toEqual({ leaderboard: ['Fixture tech'] });
  expect(await read()).toEqual({ leaderboard: ['Fixture tech'] });
  expect(reads).toBe(2);
});
