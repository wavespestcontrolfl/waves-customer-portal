#!/usr/bin/env node
'use strict';

/**
 * Deterministic fail-open CI scope classifier for `.github/workflows/tests.yml`.
 * Outputs: mobile ('true'|'false'), client ('full'|'parity'|'false'),
 * server_db ('true'|'false'), server_unit ('true'|'client'|'false'), browser ('true'|'false').
 * Fails open on empty/unreadable diffs, manifest edits, or unresolved imports.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const MANIFEST_RE = /(^|\/)package(-lock)?\.json$/;
const CLIENT_TEST_RE = /^client\/src\/.*\.test\.[^/]+$/;
const SAFE_MOBILE_WITH_SERVER = /^(server|docs|\.claude|ops|video|wiki)\/|^[^/]+\.md$/;
const SAFE_MOBILE_NO_SERVER = /^(docs|\.claude|ops|video|wiki)\/|^[^/]+\.md$/;
// What the native builds read. The apps load the portal from the web, so screens and shared code are not in them
// (client/capacitor.config.json `server.url`, webDir native-shell). A PR builds them only for these (owner 2026-12-24).
const NATIVE_BUILD_RE = /^(scripts\/mobile\/|client\/(ios|android|resources|native-shell)\/|client\/(capacitor\.config\.|google-services\.json$)|scripts\/ci-scope-check\.js$|\.github\/workflows\/tests\.yml$|\.nvmrc$|(.*\/)?\.npmrc$)/;
const SAFE_CLIENT_SKIP_RE = /^(server\/tests\/|docs\/.*\.md$|\.claude\/.*\.md$|scripts\/mobile\/|[^/]+\.md$)/;
const SAFE_CLIENT_PARITY_RE = /^(server\/|docs\/.*\.md$|\.claude\/.*\.md$|scripts\/mobile\/|[^/]+\.md$)/;
const SAFE_SERVER_DB_RE = /^(client\/|docs\/.*\.md$|\.claude\/.*\.md$|scripts\/mobile\/|[^/]+\.md$)/;
const SAFE_SERVER_UNIT_RE = /^(docs\/.*\.md$|\.claude\/.*\.md$|[^/]+\.md$|client\/src\/.*\.test\.[^/]+$)/;
const SAFE_BROWSER_RE = /^(server\/tests\/|client\/src\/.*\.test\.[^/]+$|docs\/.*\.md$|\.claude\/.*\.md$|scripts\/mobile\/|[^/]+\.md$)/;

const RESOLVE_EXTS = ['', '.js', '.cjs', '.mjs', '.ts', '.tsx', '.json', '/index.js', '/index.cjs', '/index.mjs', '/index.ts', '/index.tsx'];
const SERVER_REF_RE = /(?:\.\.\/)+server\/[A-Za-z0-9_./-]+/g;
const RELATIVE_SPEC_RE = /(?:require\(\s*|from\s+|import\(\s*)['"](\.\.?\/[^'"]+)['"]/g;
const DYNAMIC_REQUIRE_RE = /\brequire\(\s*(?!['"])/;
const DB_ENV_GUARD_RE = /process\.env\.[A-Z0-9_]*DATABASE_URL/;
const CLIENT_JOIN_RE = /['"]client['"]\s*,\s*['"]src['"]([^)]*)\)/g;

function toPosix(p) {
  return String(p || '').replace(/\\/g, '/');
}

function resolveRepoFile(repoRoot, candidateRel) {
  const clean = toPosix(candidateRel).replace(/^\/+/, '');
  for (const ext of RESOLVE_EXTS) {
    const rel = clean + ext;
    const abs = path.join(repoRoot, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      return toPosix(path.relative(repoRoot, abs));
    }
  }
  return null;
}

function walkFiles(dirAbs, out = []) {
  if (!fs.existsSync(dirAbs)) return out;
  for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
    const full = path.join(dirAbs, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function extractDirectServerRefs(repoRoot, sourceFiles) {
  const resolved = new Set();
  let unresolved = false;
  for (const fileAbs of sourceFiles) {
    if (!/\.(?:[cm]?[jt]sx?|json)$/.test(fileAbs)) continue;
    let text;
    try { text = fs.readFileSync(fileAbs, 'utf8'); } catch { unresolved = true; continue; }
    const matches = text.match(SERVER_REF_RE) || [];
    for (const raw of matches) {
      const target = raw.replace(/^(?:\.\.\/)+/, '');
      const hit = resolveRepoFile(repoRoot, target);
      if (hit) resolved.add(hit);
      else unresolved = true;
    }
  }
  return { resolved, unresolved };
}

function expandClosure(repoRoot, seeds) {
  const visited = new Set();
  const queue = [...seeds];
  let unresolved = false;
  while (queue.length > 0) {
    const rel = queue.pop();
    if (visited.has(rel)) continue;
    visited.add(rel);
    if (!/\.[cm]?[jt]sx?$/.test(rel)) continue;
    let text;
    try { text = fs.readFileSync(path.join(repoRoot, rel), 'utf8'); } catch { unresolved = true; continue; }
    if (DYNAMIC_REQUIRE_RE.test(text)) unresolved = true;
    const dirRel = path.posix.dirname(rel);
    for (const match of text.matchAll(RELATIVE_SPEC_RE)) {
      const joined = path.posix.normalize(path.posix.join(dirRel, match[1]));
      const hit = resolveRepoFile(repoRoot, joined);
      if (!hit) { unresolved = true; continue; }
      if (hit.startsWith('server/') && !visited.has(hit)) queue.push(hit);
    }
  }
  return { files: visited, unresolved };
}

function collectRuntimeClientServerDeps(repoRoot) {
  const sharedFiles = walkFiles(path.join(repoRoot, 'shared'));
  const clientSrcFiles = walkFiles(path.join(repoRoot, 'client', 'src')).filter((f) => !/\.test\.[^/]+$/.test(f));
  const viteCfg = path.join(repoRoot, 'client', 'vite.config.js');
  const runtimeFiles = [...sharedFiles, ...clientSrcFiles, ...(fs.existsSync(viteCfg) ? [viteCfg] : [])];
  const direct = extractDirectServerRefs(repoRoot, runtimeFiles);
  const closure = expandClosure(repoRoot, direct.resolved);
  const nonJson = [...direct.resolved].some((f) => !f.endsWith('.json'));
  return { files: closure.files, unresolved: direct.unresolved || closure.unresolved, nonJson };
}

function extractClientJoinRefs(repoRoot, text) {
  const hits = [];
  let unresolved = false;
  let matched = false;
  for (const m of text.matchAll(CLIENT_JOIN_RE)) {
    matched = true;
    const parts = (m[1] || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length === 0 || parts.some((p) => !/^['"][A-Za-z0-9_.-]+['"]$/.test(p))) {
      unresolved = true;
      continue;
    }
    const hit = resolveRepoFile(repoRoot, `client/src/${parts.map((p) => p.slice(1, -1)).join('/')}`);
    if (hit) hits.push(hit);
    else unresolved = true;
  }
  return { hits, unresolved: unresolved || !matched };
}

function collectServerClientRefs(repoRoot) {
  const dbTestClientRefs = new Set();
  const unitTestClientTestRefs = new Set();
  let dbClientUnresolved = false;
  const recordHit = (isDb, hit) => {
    if (isDb) dbTestClientRefs.add(hit);
    if (CLIENT_TEST_RE.test(hit)) unitTestClientTestRefs.add(hit);
  };
  for (const fileAbs of walkFiles(path.join(repoRoot, 'server', 'tests'))) {
    if (!/\.[cm]?[jt]s$/.test(fileAbs)) continue;
    let text;
    try { text = fs.readFileSync(fileAbs, 'utf8'); } catch { dbClientUnresolved = true; continue; }
    const isDb = DB_ENV_GUARD_RE.test(text);
    if (text.includes('client/src/')) {
      for (const raw of text.match(/client\/src\/[A-Za-z0-9_./-]+/g) || []) {
        const normalized = raw.replace(/[.,;:'")\]}]+$/, '');
        const hit = resolveRepoFile(repoRoot, normalized);
        if (hit) recordHit(isDb, hit);
        else if (isDb) dbClientUnresolved = true;
        else recordHit(false, normalized);
      }
    }
    if (/['"]client['"]\s*,\s*['"]src['"]/.test(text)) {
      const joined = extractClientJoinRefs(repoRoot, text);
      for (const hit of joined.hits) recordHit(isDb, hit);
      if (isDb && joined.unresolved) dbClientUnresolved = true;
    }
  }
  return { dbTestClientRefs, unitTestClientTestRefs, dbClientUnresolved };
}

function classifyMobile(mobileFiles, runtimeDeps) {
  if (!mobileFiles || mobileFiles.length === 0) return true;
  if (mobileFiles.some((f) => MANIFEST_RE.test(f))) return true;
  const safeRe = runtimeDeps.nonJson ? SAFE_MOBILE_NO_SERVER : SAFE_MOBILE_WITH_SERVER;
  for (const f of mobileFiles) {
    if (!safeRe.test(f)) return true;
    if (runtimeDeps.files.has(f)) return true;
    if (runtimeDeps.unresolved && f.startsWith('server/')) return true;
  }
  return false;
}

/** Main still builds both apps after any change under client/ or shared/ (classifyMobile), before a release uses it. */
function classifyMobileForPr(files) {
  return files.length === 0 || files.some((f) => MANIFEST_RE.test(f) || NATIVE_BUILD_RE.test(f));
}

function classifyClient(files, runtimeDeps) {
  if (!files || files.length === 0) return 'full';
  if (files.some((f) => MANIFEST_RE.test(f))) return 'full';
  if (runtimeDeps.unresolved && files.some((f) => f.startsWith('server/'))) return 'full';
  if (files.every((f) => SAFE_CLIENT_SKIP_RE.test(f) && !runtimeDeps.files.has(f))) return 'false';
  for (const f of files) {
    if (!SAFE_CLIENT_PARITY_RE.test(f)) return 'full';
    if (runtimeDeps.files.has(f)) return 'full';
  }
  return 'parity';
}

function classifyServerDb(files, dbTestClientRefs, dbClientUnresolved = false) {
  if (!files || files.length === 0) return true;
  if (files.some((f) => MANIFEST_RE.test(f))) return true;
  for (const f of files) {
    if (f === 'docs/public-route-contracts.md') return true;
    if (!SAFE_SERVER_DB_RE.test(f)) return true;
    if (dbClientUnresolved && f.startsWith('client/')) return true;
    if (dbTestClientRefs.has(f)) return true;
  }
  return false;
}

/** 'client': a PR that changes only screen code (client/src) needs just the server tests that read it (unit-test-filter.js). */
function classifyServerUnit(files, unitTestClientTestRefs, pullRequest) {
  if (!files || files.length === 0) return true;
  if (files.some((f) => MANIFEST_RE.test(f))) return true;
  const relevant = files.filter((f) => !SAFE_SERVER_UNIT_RE.test(f) || f === 'docs/public-route-contracts.md' || unitTestClientTestRefs.has(f));
  if (relevant.length === 0) return false;
  return pullRequest && relevant.every((f) => f.startsWith('client/src/')) ? 'client' : true;
}

function classifyBrowser(files) {
  if (!files || files.length === 0) return true;
  if (files.some((f) => MANIFEST_RE.test(f))) return true;
  return files.some((f) => !SAFE_BROWSER_RE.test(f));
}

function classifyScope({ files, mobileFiles = files, runtimeDeps, dbTestClientRefs = new Set(), unitTestClientTestRefs = new Set(), dbClientUnresolved = false, pullRequest = false }) {
  const norm = (list) => (Array.isArray(list) ? list.map(toPosix).filter(Boolean) : []);
  const mainFiles = norm(files);
  const mobFiles = norm(mobileFiles);
  return {
    mobile: pullRequest ? classifyMobileForPr(mobFiles) : classifyMobile(mobFiles, runtimeDeps),
    client: classifyClient(mainFiles, runtimeDeps),
    server_db: classifyServerDb(mainFiles, dbTestClientRefs, dbClientUnresolved),
    server_unit: classifyServerUnit(mainFiles, unitTestClientTestRefs, pullRequest),
    browser: classifyBrowser(mainFiles),
  };
}

function runMobileJobsHealthy(jobs, runConclusion = 'failure') {
  if (!Array.isArray(jobs) || jobs.length === 0) return false;
  const byName = new Map(jobs.map((j) => [j.name, j]));
  const scopeJob = byName.get('scope');
  const ios = byName.get('native-ios');
  const android = byName.get('native-android');
  if (!scopeJob || scopeJob.status !== 'completed' || scopeJob.conclusion !== 'success') return false;
  if (!ios || !android || ios.status !== 'completed' || android.status !== 'completed') return false;
  if (ios.conclusion === 'success' && android.conclusion === 'success') return true;
  if (ios.conclusion === 'skipped' && android.conclusion === 'skipped') {
    return runConclusion === 'failure' && !jobs.some((j) => j.conclusion === 'cancelled');
  }
  return false;
}

function gitDiffFiles(repoRoot, range) {
  try {
    const out = execFileSync('git', ['diff', '--name-only', '--no-renames', range], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return out.split('\n').map((s) => s.trim()).filter(Boolean);
  } catch { return []; }
}

function isValidAncestor(repoRoot, sha, target) {
  if (!sha || /^0+$/.test(sha)) return false;
  try {
    execFileSync('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd: repoRoot, stdio: 'ignore' });
    execFileSync('git', ['merge-base', '--is-ancestor', sha, target], { cwd: repoRoot, stdio: 'ignore' });
    return true;
  } catch { return false; }
}

function ghJson(endpoint) {
  try {
    return JSON.parse(execFileSync('gh', ['api', endpoint], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  } catch { return null; }
}

function resolveMainBases(repoRoot, repo, pushAfter) {
  const data = ghJson(`repos/${repo}/actions/workflows/tests.yml/runs?branch=main&event=push&status=completed&per_page=15`);
  const runs = (data && Array.isArray(data.workflow_runs) ? data.workflow_runs : []).filter((r) => r.head_sha && r.head_sha !== pushAfter);
  let baseSha = '';
  let mobileBaseSha = '';
  for (const r of runs) {
    if (!isValidAncestor(repoRoot, r.head_sha, pushAfter)) continue;
    if (!baseSha && r.conclusion === 'success') baseSha = r.head_sha;
    if (!mobileBaseSha) {
      if (r.conclusion === 'success') mobileBaseSha = r.head_sha;
      else if (r.conclusion === 'failure') {
        const jobsData = ghJson(`repos/${repo}/actions/runs/${r.id}/jobs?per_page=100`);
        if (runMobileJobsHealthy(jobsData && jobsData.jobs, r.conclusion)) mobileBaseSha = r.head_sha;
      }
    }
    if (baseSha && mobileBaseSha) break;
  }
  return { baseSha, mobileBaseSha: mobileBaseSha || baseSha };
}

function main() {
  const repoRoot = path.resolve(__dirname, '..');
  const eventName = process.env.EVENT_NAME || '';
  const baseRef = process.env.BASE_REF || 'main';
  const pushAfter = process.env.PUSH_AFTER || 'HEAD';
  const repo = process.env.REPO || '';
  let files = [];
  let mobileFiles = [];
  const pullRequest = ['pull_request', 'workflow_dispatch'].includes(eventName); // the second is a batch of PRs
  if (pullRequest) {
    files = gitDiffFiles(repoRoot, `origin/${baseRef}...HEAD`);
    mobileFiles = files;
  } else if (eventName === 'push' && repo) {
    const { baseSha, mobileBaseSha } = resolveMainBases(repoRoot, repo, pushAfter);
    if (baseSha) files = gitDiffFiles(repoRoot, `${baseSha}..${pushAfter}`);
    if (mobileBaseSha) mobileFiles = gitDiffFiles(repoRoot, `${mobileBaseSha}..${pushAfter}`);
  }
  const runtimeDeps = collectRuntimeClientServerDeps(repoRoot);
  const { dbTestClientRefs, unitTestClientTestRefs, dbClientUnresolved } = collectServerClientRefs(repoRoot);
  const result = classifyScope({ files, mobileFiles, runtimeDeps, dbTestClientRefs, unitTestClientTestRefs, dbClientUnresolved, pullRequest });
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(result).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
  }
  console.log(`scope: mobile=${result.mobile} client=${result.client} server_db=${result.server_db} server_unit=${result.server_unit} browser=${result.browser}`);
}

if (require.main === module) main();
module.exports = { collectRuntimeClientServerDeps, collectServerClientRefs, classifyScope, runMobileJobsHealthy };
