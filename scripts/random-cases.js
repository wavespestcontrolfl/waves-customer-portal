#!/usr/bin/env node
'use strict';
/**
 * Runs the property tests (the ones that use server/tests/helpers/fast-check-params.js) on cases nobody has tried: a new
 * seed, 3,000 cases for each rule. Part of the weekly job in docs/ci-flakes.md; pull requests keep the fixed seed.
 *
 *   node scripts/random-cases.js [seed]
 *
 * Exit 0 and no output: every rule held. Exit 1: a rule broke, with its seed and smallest case. Exit 2: the run proves nothing.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomInt } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const SERVER = path.resolve(__dirname, '..', 'server');
const RUNS = 3000;
const SETTINGS = 'fast-check-params';

function propertyFiles(dir = path.join(SERVER, 'tests')) {
  return fs.readdirSync(dir).filter((name) => name.endsWith('.test.js') && fs.readFileSync(path.join(dir, name), 'utf8').includes(`helpers/${SETTINGS}`)).sort();
}

// What broke, from Jest's own report: the test, and fast-check's lines from the seed to the reason.
function brokenRules(report) {
  return report.testResults.flatMap((file) => {
    const failed = file.assertionResults.filter((test) => test.status === 'failed');
    const name = path.basename(file.name);
    if (!failed.length && file.status === 'failed') return [{ file: name, test: '(the file did not run)', why: file.message }];
    return failed.map((test) => ({ file: name, test: test.fullName, why: test.failureMessages.join('\n') }));
  }).map((rule) => ({ ...rule, why: rule.why.replace(/\x1b\[[0-9;]*m/g, '').split('\n').filter((line) => line.trim() && !/^\s+at /.test(line)).slice(0, 12).join('\n') }));
}

function verdict(report, files, seed, jest = { status: 0, output: '' }) {
  if (!report) return { code: 2, text: `The random cases did not run: Jest left no report.\n${jest.output.trim().split('\n').slice(-20).join('\n')}`.trim() };
  const broken = brokenRules(report);
  if (broken.length) {
    return { code: 1, text: broken.map((rule) => `${rule.file}: ${rule.test}\n${rule.why}\nAgain: node scripts/random-cases.js ${seed}`).join('\n\n') };
  }
  if (!files.length || report.testResults.length !== files.length || !report.numPassedTests) {
    return { code: 2, text: `The random cases did not all run: ${report.testResults.length} of ${files.length} files, ${report.numPassedTests} tests passed.` };
  }
  // Jest also fails when work was still running after a file ended, with every test passed.
  if (jest.status !== 0) {
    return { code: 2, text: `Every rule held, but Jest ended with ${jest.status ?? 'a kill'}:\n${jest.output.trim().split('\n').slice(-20).join('\n')}` };
  }
  return { code: 0, text: '' };
}

function run(seed) {
  const files = propertyFiles();
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'random-cases-'));
  const reportFile = path.join(out, 'report.json');
  const slot = path.join(os.homedir(), '.claude', 'bin', 'jest-slot');
  const jest = fs.existsSync(slot) ? slot : path.resolve(SERVER, '..', 'node_modules', '.bin', 'jest');
  const { DATABASE_URL: _never, ...env } = process.env; // these rules need no database
  const ended = spawnSync(jest, ['--runInBand', '--silent', '--testTimeout=120000', '--json', `--outputFile=${reportFile}`, ...files.map((name) => `tests/${name}`)], {
    cwd: SERVER, env: { ...env, PBT_SEED: String(seed), PBT_RUNS: String(RUNS) }, encoding: 'utf8', maxBuffer: 1 << 28,
  });
  const report = fs.existsSync(reportFile) ? JSON.parse(fs.readFileSync(reportFile, 'utf8')) : null;
  fs.rmSync(out, { recursive: true, force: true });
  return verdict(report, files, seed, { status: ended.status, output: `${ended.stderr || ended.error || ''}` });
}

if (require.main === module) {
  const seed = process.argv[2] === undefined ? randomInt(1, 2 ** 31 - 1) : Number(process.argv[2]);
  if (!Number.isInteger(seed)) {
    console.error('The seed must be a whole number.');
    process.exit(2);
  }
  const { code, text } = run(seed);
  if (text) console.log(text);
  process.exit(code);
}

module.exports = { propertyFiles, verdict };
