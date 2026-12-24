#!/usr/bin/env node
'use strict';

/**
 * Prints the client test files that import a file of client/coverage-floor-files.json by name, for
 * `npm run test:coverage-floor`. `vitest related` followed every indirect import instead and picked 286 files, which
 * `client-unit` runs as well: 4.7 minutes for the same coverage within a point (2026-12-24). An empty answer runs the
 * whole suite, so the floor is never skipped.
 */

const fs = require('node:fs');
const path = require('node:path');

const CLIENT = path.join(__dirname, '..', 'client');
const SPECIFIER = /(?:from|import|importActual|import\(|importActual(?:<[^>]*>)?\()\s*['"](\.{1,2}\/[^'"]+)['"]/g;
const withoutExt = (file) => file.replace(/\.[jt]sx?$/, '');

function coverageFloorTests(root = CLIENT) {
  const gated = new Set(JSON.parse(fs.readFileSync(path.join(root, 'coverage-floor-files.json'), 'utf8')).map((f) => withoutExt(path.join(root, f))));
  return fs.readdirSync(path.join(root, 'src'), { recursive: true })
    .filter((name) => /\.test\.[jt]sx?$/.test(name))
    .map((name) => path.join(root, 'src', name))
    .filter((file) => [...fs.readFileSync(file, 'utf8').matchAll(SPECIFIER)].some((m) => gated.has(withoutExt(path.resolve(path.dirname(file), m[1])))))
    .map((file) => path.relative(root, file).split(path.sep).join('/'))
    .sort();
}

if (require.main === module) console.log(coverageFloorTests().join('\n'));
module.exports = { coverageFloorTests };
