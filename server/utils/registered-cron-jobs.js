/**
 * Active scheduled/advisory-locked job registry discovered from source code.
 *
 * `job_health` keeps one row per job name forever unless deleted. When a cron
 * is retired from the codebase, its historical row would otherwise stay stale
 * or failing forever in `getScheduledJobHealth()` and `failing-jobs-check.js`.
 *
 * This module scans `server/services`, `server/routes`, and `server/utils`
 * once per process for static `runExclusive('...')` / `runWithHealth('...')` / `recordLeaseFreeJobEnd('...')`
 * / `recordJobStart('...')` / `recordJobEnd('...')` job names and template
 * prefixes (e.g. `data-manager-upload:${...}`), so any retired job disappears
 * from active health alerts automatically.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const SERVER_ROOT = path.resolve(__dirname, '..');
const SCAN_DIRS = ['services', 'routes', 'utils'];
const SCAN_FILES = ['index.js'];
const CALL_SITES = '(?:runExclusive|runWithHealth|recordLeaseFreeJobEnd|recordJobStart|recordJobEnd|recordMissedTick)';
const STATIC_JOB_RE = new RegExp(`\\b${CALL_SITES}\\(\\s*['"\`]([a-z0-9:_-]+)['"\`]`, 'gi');
const DYNAMIC_PREFIX_RE = new RegExp(`\\b${CALL_SITES}\\(\\s*\`([a-z0-9:_-]+)\\$\\{`, 'gi');
const IDENT_JOB_RE = new RegExp(`\\b${CALL_SITES}\\(\\s*([A-Z][A-Z0-9_]*)\\b`, 'g');
const CONST_STRING_RE = /\bconst\s+([A-Z][A-Z0-9_]*)\s*=\s*['"]([a-z0-9:_-]+)['"]/g;

let cachedRegistry = null;

function walkJsFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkJsFiles(full));
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

function scanRegisteredCronJobs(rootDir = SERVER_ROOT) {
  const exact = new Set();
  const prefixes = new Set();
  const files = [
    ...SCAN_DIRS.flatMap((sub) => walkJsFiles(path.join(rootDir, sub))),
    ...SCAN_FILES.map((f) => path.join(rootDir, f)).filter((f) => fs.existsSync(f)),
  ];
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    const consts = new Map();
    let m;
    CONST_STRING_RE.lastIndex = 0;
    while ((m = CONST_STRING_RE.exec(src))) consts.set(m[1], m[2]);
    STATIC_JOB_RE.lastIndex = 0;
    while ((m = STATIC_JOB_RE.exec(src))) exact.add(m[1]);
    DYNAMIC_PREFIX_RE.lastIndex = 0;
    while ((m = DYNAMIC_PREFIX_RE.exec(src))) prefixes.add(m[1]);
    IDENT_JOB_RE.lastIndex = 0;
    while ((m = IDENT_JOB_RE.exec(src))) {
      const resolved = consts.get(m[1]);
      if (resolved) exact.add(resolved);
    }
  }
  return { exact, prefixes: [...prefixes] };
}

function getRegisteredCronJobs() {
  if (!cachedRegistry) cachedRegistry = scanRegisteredCronJobs();
  return cachedRegistry;
}

function isRegisteredCronJob(jobName) {
  const name = String(jobName || '').trim();
  if (!name) return false;
  const { exact, prefixes } = getRegisteredCronJobs();
  if (exact.has(name)) return true;
  return prefixes.some((prefix) => name.startsWith(prefix));
}

module.exports = {
  getRegisteredCronJobs,
  isRegisteredCronJob,
  _scanRegisteredCronJobs: scanRegisteredCronJobs,
};
