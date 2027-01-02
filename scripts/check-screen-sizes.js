#!/usr/bin/env node
'use strict';

/**
 * How much code each part of the portal loads (docs/speed-rules.md). Run it after `npm run build` in client/.
 *
 * A part is anything the app loads when it is needed: a screen, or a panel inside one. Its size is its own file and every
 * file that one needs at once, less what is there already: what every visitor has (the first file of the app and the files
 * it needs), and what every file that opens the part has loaded itself.
 * A new part may be LIMIT_KB. One that was over it before has its size in screen-sizes.json and may grow by GROWTH.
 */
const fs = require('fs');
const path = require('path');

const LIMIT_KB = 500;
const GROWTH = 1.05;
const DIST = path.join(__dirname, '../client/dist');
const OLDER = path.join(__dirname, 'screen-sizes.json');

const names = (source, pattern) => [...source.matchAll(pattern)].map((match) => match[1]);
const neededAtOnce = (source) => names(source, /(?:from|import)\s*["'`]\.\/([^"'`]+\.js)["'`]/g);
const loadedLater = (source) => names(source, /import\(\s*["'`]\.\/([^"'`]+\.js)["'`]\s*\)/g);
// "DispatchPageV2-BXlU_yAq.js" is DispatchPageV2: the eight characters after it change with every edit.
const partName = (file) => file.replace(/-[\w-]{8}\.js$/, '');

/** `files` is a Map of file name to source; `entry` is the app's first file. Answers { part: kB }, one line for each. */
function sizes(files, entry) {
  const together = (file, seen = new Set()) => {
    if (!files.has(file) || seen.has(file)) return seen;
    seen.add(file);
    neededAtOnce(files.get(file)).forEach((next) => together(next, seen));
    return seen;
  };
  const everyone = together(entry);
  const openers = {};
  for (const [opener, source] of files) loadedLater(source).forEach((file) => { (openers[file] ||= []).push(together(opener)); });
  const parts = {};
  for (const [file, opened] of Object.entries(openers)) {
    const there = (one) => everyone.has(one) || opened.every((loaded) => loaded.has(one));
    const bytes = [...together(file)].filter((one) => !there(one)).reduce((sum, one) => sum + Buffer.byteLength(files.get(one)), 0);
    parts[partName(file)] = Math.max(parts[partName(file)] || 0, Math.ceil(bytes / 1000));
  }
  return parts;
}

/** What is too large, in words, and which older sizes can go down. */
function judge(parts, older) {
  const tooLarge = Object.entries(parts)
    .filter(([name, kb]) => kb > Math.max(LIMIT_KB, (older[name] || 0) * GROWTH))
    .map(([name, kb]) => `${name} loads ${kb} kB. Its limit is ${Math.floor(Math.max(LIMIT_KB, (older[name] || 0) * GROWTH))} kB.`);
  const lighter = Object.keys(older)
    .filter((name) => !parts[name] || parts[name] <= LIMIT_KB || parts[name] < older[name] * 0.95)
    .map((name) => `${name}: ${older[name]} -> ${!parts[name] || parts[name] <= LIMIT_KB ? 'remove the line' : parts[name]}`);
  return { tooLarge, lighter };
}

function readBuild(dist) {
  const entry = fs.readFileSync(path.join(dist, 'index.html'), 'utf8').match(/src="\/assets\/([^"]+\.js)"/)?.[1];
  const files = new Map(fs.readdirSync(path.join(dist, 'assets')).filter((name) => name.endsWith('.js'))
    .map((name) => [name, fs.readFileSync(path.join(dist, 'assets', name), 'utf8')]));
  if (!files.has(entry)) throw new Error(`The build in ${dist} names no first file. Run npm run build in client/.`);
  return { entry, files };
}

function main() {
  const { entry, files } = readBuild(DIST);
  const parts = sizes(files, entry);
  // A build tool that writes its imports another way would make every part look empty.
  if (Object.keys(parts).length < 50) throw new Error(`Found only ${Object.keys(parts).length} parts in the build. Fix how this script reads it.`);
  const { tooLarge, lighter } = judge(parts, JSON.parse(fs.readFileSync(OLDER, 'utf8')));
  Object.entries(parts).sort((a, b) => b[1] - a[1]).slice(0, 15).forEach(([name, kb]) => console.log(`${String(kb).padStart(5)} kB  ${name}`));
  if (lighter.length) console.log(`\nLighter now. Lower these in scripts/screen-sizes.json:\n  ${lighter.join('\n  ')}`);
  if (!tooLarge.length) return;
  console.error(`\nToo much code loads at once:\n  ${tooLarge.join('\n  ')}\nLoad a part only when it is opened (lazyWithRetry, or import() in the handler). Never raise a number.`);
  process.exitCode = 1;
}

if (require.main === module) main();

module.exports = { sizes, judge };
