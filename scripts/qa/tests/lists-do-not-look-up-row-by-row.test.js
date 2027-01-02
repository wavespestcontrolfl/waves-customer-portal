'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { MORE_ROWS, ALLOWED_GROWTH, madeUpRows, lookupsIn, lookupsOf, grewWithRows, problemsOf } = require('../journeys/lists-do-not-look-up-row-by-row');

test('the count comes from the header the server sends; no header is no count', () => {
  assert.equal(lookupsIn('total;dur=21.7, db;dur=20.3;desc="queries=6"'), 6);
  assert.ok(Number.isNaN(lookupsIn(null)));
});

test('a read with one more lookup per row fails, a few more pass, and a route is named once by its worst address', () => {
  const before = { '/api/admin/list?day=1': 5, '/api/admin/list?day=2': 5, '/api/admin/steady': 20 };
  const after = { '/api/admin/list?day=1': 5 + MORE_ROWS, '/api/admin/list?day=2': 30, '/api/admin/steady': 20 + ALLOWED_GROWTH };
  assert.deepEqual(grewWithRows(before, after), { '/api/admin/list': { before: 5, after: 5 + MORE_ROWS } });
  assert.match(problemsOf(before, after).join(), /\/api\/admin\/list: 5 lookups, 45 with 40 more rows/);
});

test('a read that stops answering once the rows are there fails', () => {
  assert.match(problemsOf({ '/api/admin/list': 5 }, {}).join(), /\/api\/admin\/list: no answer to measure/);
  assert.deepEqual(problemsOf({ '/api/admin/list': 5 }, { '/api/admin/list': 5 }), []);
});

test('every kind of row is made up, and every address is one that cannot receive anything', () => {
  const rows = madeUpRows({ serviceId: 'service', technicianId: 'tech' });
  for (const [table, made] of Object.entries(rows)) assert.ok(made.length >= MORE_ROWS / 2, table);
  const people = [...rows.customers, ...rows.leads];
  assert.ok(people.every(({ email, phone }) => email.endsWith('@example.invalid') && /^\+1941555|^\+1941557/.test(phone)));
});

test('an answer the server had to work out again has not grown; a list read row by row still has', async () => {
  let rows = 0;
  let remembered = false;
  const counts = {
    '/remembered': () => { const count = remembered ? 15 : 121; remembered = true; return count; },
    '/row-by-row': () => 5 + rows,
  };
  const server = http.createServer((request, response) => {
    response.setHeader('Server-Timing', `total;dur=1.0, db;dur=1.0;desc="queries=${counts[request.url]()}"`);
    response.end('{}');
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const read = () => lookupsOf(Object.keys(counts), `http://127.0.0.1:${server.address().port}`, 'token');
  try {
    const before = await read();
    rows = MORE_ROWS;
    remembered = false; // its 30 seconds ran out while the rows were added
    assert.deepEqual(grewWithRows(before, await read()), { '/row-by-row': { before: 5, after: 5 + MORE_ROWS } });
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
