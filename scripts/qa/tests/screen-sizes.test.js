'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { sizes, judge } = require('../../check-screen-sizes');

const kb = (count) => 'x'.repeat(count * 1000);

test('a part counts every file it needs at once, and none that every visitor already has', () => {
  const files = new Map([
    ['index-AAAAAAAA.js', `import"./react-AAAAAAAA.js";const a=()=>import("./Plan-AAAAAAAA.js");${kb(200)}`],
    ['react-AAAAAAAA.js', kb(180)],
    ['Plan-AAAAAAAA.js', `import{a}from"./react-AAAAAAAA.js";import{b}from"./shared-AAAAAAAA.js";const p=()=>import(\`./Panel-AAAA_-AA.js\`);${kb(40)}`],
    ['shared-AAAAAAAA.js', `import"./Plan-AAAAAAAA.js";${kb(30)}`],
    ['Panel-AAAA_-AA.js', `import"./shared-AAAAAAAA.js";${kb(5)}`],
  ]);
  const parts = sizes(files, 'index-AAAAAAAA.js');
  assert.deepEqual(Object.keys(parts).sort(), ['Panel', 'Plan']);
  assert.equal(parts.Plan, 71);
  // Plan, which opens it, has the shared file already.
  assert.equal(parts.Panel, 6);
});

test('a part that two screens open counts what only one of them has', () => {
  const files = new Map([
    ['index-AAAAAAAA.js', 'const a=()=>import("./Plan-AAAAAAAA.js"),b=()=>import("./Visits-AAAAAAAA.js");'],
    ['Plan-AAAAAAAA.js', 'import"./shared-AAAAAAAA.js";const p=()=>import("./Panel-AAAAAAAA.js");'],
    ['Visits-AAAAAAAA.js', 'const p=()=>import("./Panel-AAAAAAAA.js");'],
    ['shared-AAAAAAAA.js', kb(30)],
    ['Panel-AAAAAAAA.js', `import"./shared-AAAAAAAA.js";${kb(5)}`],
  ]);
  assert.equal(sizes(files, 'index-AAAAAAAA.js').Panel, 36);
});

test('a new part stops at 500 kB, and an older one may grow by 5 percent', () => {
  const older = { Schedule: 2000, Plan: 800, Gone: 600 };
  assert.deepEqual(judge({ Schedule: 2100, Plan: 800, Leads: 500 }, older).tooLarge, []);
  const { tooLarge } = judge({ Schedule: 2101, Plan: 800, Leads: 501 }, older);
  assert.deepEqual(tooLarge.map((line) => line.split(' ')[0]), ['Schedule', 'Leads']);
});

test('a part that got lighter is named, so its number can go down', () => {
  const { tooLarge, lighter } = judge({ Schedule: 1200, Plan: 450 }, { Schedule: 2000, Plan: 800, Gone: 600 });
  assert.deepEqual(tooLarge, []);
  assert.deepEqual(lighter, ['Schedule: 2000 -> 1200', 'Plan: 800 -> remove the line', 'Gone: 600 -> remove the line']);
});
