'use strict';

/** New termite bait plans are checked once a year, older ones quarterly, and the stations are Trelona (owner 2026-12-02). */
jest.mock('../models/db', () => Object.assign(jest.fn(), { raw: jest.fn(), schema: {} }));
jest.mock('../middleware/auth', () => new Proxy({}, { get: () => (_req, _res, next) => next && next() }));

const express = require('express');

test('the app FAQ is true for a yearly and a quarterly plan, and names the stations we install', async () => {
  const app = express().use('/feed', require('../routes/feed'));
  const server = app.listen(0);
  try {
    const { categories } = await (await fetch(`http://127.0.0.1:${server.address().port}/feed/faq`)).json();
    const { a } = categories.flatMap((c) => c.questions).find(({ q }) => /bait stations be checked/.test(q));
    expect(a).toMatch(/every station we can reach once a year/);
    expect(a).toMatch(/quarterly, we check every three months/);
    expect(a).toMatch(/Trelona/);
    expect(JSON.stringify(categories)).not.toMatch(/Sentricon/);
  } finally {
    server.close();
  }
});
