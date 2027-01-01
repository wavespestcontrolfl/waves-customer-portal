'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { adminScreens, problemsOf, canLower } = require('../journeys/screens-open-with-few-requests');
const limits = require('../screen-request-limits.json');

const sends = (count) => Array.from({ length: count }, (_, i) => `/api/admin/${i}`);

test('a new screen may send 3 requests, not 4, and none twice', () => {
  assert.deepEqual(problemsOf('/admin/new', sends(3)), []);
  assert.match(problemsOf('/admin/new', sends(4))[0], /4 requests, the limit is 3/);
  assert.match(problemsOf('/admin/new', ['/api/a', '/api/a'])[0], /1 repeated, the limit is 0/);
});

test('an old screen keeps its own number and cannot go over it', () => {
  assert.deepEqual(problemsOf('/admin/old', sends(9), { requests: 9 }), []);
  assert.match(problemsOf('/admin/old', sends(10), { requests: 9 })[0], /10 requests, the limit is 9/);
  assert.deepEqual(canLower({ '/admin/old': sends(5) }, { '/admin/old': { requests: 9 } }), ['/admin/old']);
  assert.deepEqual(canLower({ '/admin/old': sends(9) }, { '/admin/old': { requests: 9 } }), []);
});

test('every admin screen in App.jsx is opened, and redirects are not', () => {
  const screens = adminScreens(fs.readFileSync(path.resolve(__dirname, '../../../client/src/App.jsx'), 'utf8'));
  for (const screen of ['/admin/dashboard', '/admin/pipeline', '/admin/dispatch', '/admin/settings']) assert.ok(screens.includes(screen), screen);
  for (const moved of ['/admin/estimates', '/admin/fleet']) assert.ok(!screens.includes(moved), moved);
  for (const name of Object.keys(limits).filter((key) => key.startsWith('/admin/'))) assert.ok(screens.includes(name), `${name} is not a screen now`);
});
