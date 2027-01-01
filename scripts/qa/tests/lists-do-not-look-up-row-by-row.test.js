'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { MORE_ROWS, ALLOWED_GROWTH, madeUpRows, lookupsIn, grewWithRows, problemsOf } = require('../journeys/lists-do-not-look-up-row-by-row');

test('the count comes from the header the server sends; no header is no count', () => {
  assert.equal(lookupsIn('total;dur=21.7, db;dur=20.3;desc="queries=6"'), 6);
  assert.ok(Number.isNaN(lookupsIn(null)));
});

test('a read with one more lookup per row fails, a few more pass, and a route is named once by its worst address', () => {
  const before = { '/api/admin/list?day=1': 5, '/api/admin/list?day=2': 5, '/api/admin/steady': 20 };
  const grew = grewWithRows(before, { '/api/admin/list?day=1': 5 + MORE_ROWS, '/api/admin/list?day=2': 30, '/api/admin/steady': 20 + ALLOWED_GROWTH });
  assert.deepEqual(grew, { '/api/admin/list': { before: 5, after: 5 + MORE_ROWS } });
  assert.match(problemsOf(grew).join(), /\/api\/admin\/list: 5 lookups, 45 with 40 more rows/);
});

test('every kind of row is made up, and every address is one that cannot receive anything', () => {
  const rows = madeUpRows({ serviceId: 'service', technicianId: 'tech' });
  for (const [table, made] of Object.entries(rows)) assert.ok(made.length >= MORE_ROWS / 2, table);
  const people = [...rows.customers, ...rows.leads];
  assert.ok(people.every(({ email, phone }) => email.endsWith('@example.invalid') && /^\+1941555|^\+1941557/.test(phone)));
});
