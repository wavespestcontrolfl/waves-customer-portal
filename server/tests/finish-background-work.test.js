/**
 * A finished visit's cost is worked out after the visit's answer, and nothing waits for it. Left running when its test
 * file ends, it loads a file too late: Jest then fails the job with every test green (2027-01-02, server-db lane 4).
 * helpers/finish-background-work.js holds each one. These tests keep that true for every file, new ones too.
 */
const fs = require('node:fs');
const path = require('node:path');
const { parse } = require('@babel/parser');
const JobCosting = require('../services/job-costing');

const MOCKS = new Set(['mock', 'doMock', 'setMock', 'unstable_mockModule']);
const UNMOCKS = new Set(['unmock', 'dontMock', 'deepUnmock']);

function* nodesOf(node) {
  if (!node || typeof node !== 'object') return;
  if (typeof node.type === 'string') yield node;
  for (const child of Object.values(node)) yield* nodesOf(child);
}

// A stand-in written as `() => ({ ..., calculateJobCost: jest.fn(...) })`. Any other shape does not count.
function replacesTheCost(factory) {
  if (factory?.type !== 'ArrowFunctionExpression' || factory.body.type !== 'ObjectExpression') return false;
  const names = factory.body.properties.map((property) => property.key?.name);
  const at = names.indexOf('calculateJobCost');
  if (at < 0 || factory.body.properties.slice(at).some((property) => property.type === 'SpreadElement')) return false;
  const { value } = factory.body.properties[at];
  return value?.type === 'CallExpression' && value.callee.object?.name === 'jest' && value.callee.property?.name === 'fn';
}

// Lines where a test file takes the shared hold off job costing without putting its own stand-in there.
function linesThatLetTheCostRun(source) {
  if (!source.includes('job-costing')) return [];
  const lines = [];
  for (const node of nodesOf(parse(source, { sourceType: 'unambiguous' }).program)) {
    if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression') continue;
    const name = node.callee.property.name ?? node.callee.property.value;
    const target = node.arguments[0];
    if (target?.type !== 'StringLiteral' || !/\/job-costing(\.js)?$/.test(target.value)) continue;
    if (UNMOCKS.has(name) || (MOCKS.has(name) && !replacesTheCost(node.arguments[1]))) lines.push(node.loc.start.line);
  }
  return lines;
}

test.each([
  ['the real module put back whole', "jest.mock('../services/job-costing', () => jest.requireActual('../services/job-costing'));"],
  ['the real module without a stand-in', "jest.mock('../services/job-costing', () => ({ ...jest.requireActual('../services/job-costing'), calcLaborCost: jest.fn() }));"],
  ['the real module spread over the stand-in', "jest.mock('../services/job-costing', () => ({ calculateJobCost: jest.fn(), ...jest.requireActual('../services/job-costing') }));"],
  ['the real calculation named', "jest.doMock('../services/job-costing', () => ({ calculateJobCost: jest.requireActual('../services/job-costing').calculateJobCost }));"],
  ['a stand-in this check cannot read', "jest.mock('../services/job-costing', () => { const real = {}; return real; });"],
  ['no stand-in given', "jest.mock('../services/job-costing');"],
  ['the hold taken off', "jest.unmock('../services/job-costing');"],
])('the check catches %s', (_, source) => {
  expect(linesThatLetTheCostRun(source)).toEqual([1]);
});

test('no test file takes the hold off a cost calculation', () => {
  const found = fs.readdirSync(__dirname, { recursive: true })
    .filter((file) => file.endsWith('.js') && !/^(helpers[\\/]finish-background-work\.js|finish-background-work\.test\.js)$/.test(file))
    .flatMap((file) => linesThatLetTheCostRun(fs.readFileSync(path.join(__dirname, file), 'utf8')).map((line) => `${file}:${line}`));
  // Put `calculateJobCost: jest.fn(async () => {})` last in that stand-in, or drop the stand-in: the shared one waits.
  expect(found).toEqual([]);
});

test('a timer nothing waits for never goes off after its file; one that holds the process open still does its work', async () => {
  const Environment = require('./helpers/stops-timers-environment');
  const projectConfig = { testEnvironmentOptions: {}, globals: {}, fakeTimers: {} };
  const environment = new Environment({ projectConfig, globalConfig: {} }, {});
  const wentOff = [];
  environment.global.setTimeout(() => wentOff.push('timeout'), 40).unref();
  environment.global.setInterval(() => wentOff.push('interval'), 40).unref();
  environment.global.setTimeout(() => wentOff.push('closes idle connections'), 40);
  await environment.teardown();
  await new Promise((resolve) => { setTimeout(resolve, 120); });
  expect(wentOff).toEqual(['closes idle connections']);
});

// Keep these two tests last: the file must end while the calculation and the banner still wait on their database.
const SLOW_DATABASE_MS = 600;
let costEnded = false;
let bannerEnded = false;

test('a cost calculation nobody waits for is started', () => {
  const noSuchVisit = { where: () => noSuchVisit, first: () => new Promise((resolve) => { setTimeout(resolve, SLOW_DATABASE_MS); }) };
  void JobCosting.calculateJobCost('a-visit', () => noSuchVisit).catch((error) => { costEnded = /not found/.test(error.message); });
  expect(costEnded).toBe(false);
});

test('the phone banner of an alert nobody waits for is started', () => {
  const db = require('../models/db');
  jest.spyOn(db.client, 'runner').mockImplementation(() => ({ run: () => new Promise((_resolve, reject) => {
    setTimeout(() => { bannerEnded = true; reject(new Error('no database here')); }, SLOW_DATABASE_MS);
  }) }));
  const banner = require('../services/bell-banners').bannerAfterWrite({ id: 'an-alert', metadata: {} }, { metadata: { triggerKey: 'sandy_transfer_no_context' } });
  expect([typeof banner?.then, bannerEnded]).toEqual(['function', false]);
});

// The shared clean-up's own afterAll is registered first, so it has run by now.
afterAll(() => { expect([costEnded, bannerEnded]).toEqual([true, true]); });
