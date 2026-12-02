#!/usr/bin/env node
'use strict';
/**
 * Pre-push check (Codex lessons Nov 30 Draft #7):
 * When the branch touches an allowlisted public route handler (or a module it
 * directly requires) and adds/removes a GATE_* read, `code: '...'` literal,
 * `res.status(4xx|5xx)`, or `res.json({ ... })` key without touching
 * `docs/public-route-contracts.md`, exit 1 and list the affected files.
 *
 * Bypass: SKIP_PUBLIC_CONTRACT_CHECK=1 git push
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const ALLOWLIST_PATH = path.join(REPO_ROOT, 'server', 'config', 'public-route-allowlist.json');
const CONTRACTS_DOC = 'docs/public-route-contracts.md';

const CONTRACT_SIGNAL_RE = new RegExp([
  '\\bGATE_[A-Z0-9_]+\\b',
  "\\bcode\\s*:\\s*['\"][A-Za-z0-9_:-]+['\"]",
  '\\.status\\(\\s*[45]\\d\\d\\s*\\)',
  '\\.json\\(\\s*\\{',
].join('|'));

function parseArgs(argv) {
  const opts = { base: 'origin/main', head: 'HEAD' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--base') opts.base = argv[++i];
    else if (a.startsWith('--base=')) opts.base = a.slice(7);
    else if (a === '--head') opts.head = argv[++i];
    else if (a.startsWith('--head=')) opts.head = a.slice(7);
    else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

function resolveRelativeModule(fromRel, spec, existsFn) {
  if (!spec || (!spec.startsWith('./') && !spec.startsWith('../'))) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
  const candidates = [base, `${base}.js`, `${base}.cjs`, `${base}.mjs`, `${base}/index.js`];
  return candidates.find((c) => existsFn(c)) || null;
}

function extractRelativeRequires(sourceText) {
  const specs = [];
  const re = /\brequire\(\s*['"](\.\.?\/[^'"]+)['"]\s*\)/g;
  for (const m of String(sourceText || '').matchAll(re)) specs.push(m[1]);
  return specs;
}

/**
 * Build Map<watchedRelPath, Set<owningRouterRelPath>> from public-route-allowlist.json.
 * Excludes server/index.js from direct-require expansion so admin routes mounted
 * in server/index.js are not misclassified as public route dependencies.
 */
function buildPublicSurfaceMap(allowlist, readFileFn, existsFn) {
  const routers = [...new Set((allowlist && allowlist.mounts || []).map((m) => m.router).filter(Boolean))];
  const watched = new Map();
  const add = (file, owner) => {
    if (!watched.has(file)) watched.set(file, new Set());
    watched.get(file).add(owner);
  };

  for (const router of routers) {
    add(router, router);
    if (router === 'server/index.js') continue;
    const text = readFileFn(router);
    if (!text) continue;
    for (const spec of extractRelativeRequires(text)) {
      const resolved = resolveRelativeModule(router, spec, existsFn);
      if (resolved) add(resolved, router);
    }
  }
  return watched;
}

function parseAddedRemovedDiffLines(diffText) {
  const byFile = new Map();
  let current = null;
  for (const line of String(diffText || '').split('\n')) {
    if (line.startsWith('+++ ')) {
      const target = line.slice(4).trim().replace(/^"(.*)"$/, '$1');
      current = target === '/dev/null' ? null : target.replace(/^b\//, '');
      if (current && !byFile.has(current)) byFile.set(current, []);
      continue;
    }
    if (!current) continue;
    if ((line.startsWith('+') && !line.startsWith('+++')) || (line.startsWith('-') && !line.startsWith('---'))) {
      byFile.get(current).push(line.slice(1));
    }
  }
  return byFile;
}

function findContractTouchViolations(changedFiles, diffByFile, watchedMap) {
  if ((changedFiles || []).includes(CONTRACTS_DOC)) return [];
  const violations = [];
  for (const file of changedFiles || []) {
    const owners = watchedMap.get(file);
    if (!owners) continue;
    const lines = diffByFile.get(file) || [];
    const hit = lines.find((l) => CONTRACT_SIGNAL_RE.test(l));
    if (hit) {
      violations.push({
        file,
        owners: [...owners].sort(),
        sample: hit.trim().slice(0, 100),
      });
    }
  }
  return violations;
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`[public-contract] note: ${e.message} — skipping.`);
    return 0;
  }
  if (!fs.existsSync(ALLOWLIST_PATH)) {
    console.error('[public-contract] allowlist missing — skipping.');
    return 0;
  }

  let changed;
  let diffText;
  try {
    const mergeBase = execFileSync('git', ['merge-base', opts.base, opts.head], {
      cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    changed = execFileSync('git', ['diff', '--name-only', '--diff-filter=ACMR', mergeBase, opts.head], {
      cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).split('\n').map((s) => s.trim()).filter(Boolean);
    diffText = execFileSync('git', ['diff', '-U0', '--no-color', '--diff-filter=ACMR', mergeBase, opts.head, '--', 'server/'], {
      cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    console.error(`[public-contract] note: git diff failed (${e.message}) — skipping.`);
    return 0;
  }

  const allowlist = JSON.parse(fs.readFileSync(ALLOWLIST_PATH, 'utf8'));
  const readRel = (rel) => {
    try { return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8'); } catch { return ''; }
  };
  const existsRel = (rel) => {
    try { return fs.statSync(path.join(REPO_ROOT, rel)).isFile(); } catch { return false; }
  };
  const watched = buildPublicSurfaceMap(allowlist, readRel, existsRel);
  const violations = findContractTouchViolations(changed, parseAddedRemovedDiffLines(diffText), watched);
  if (violations.length === 0) {
    console.error('[public-contract] OK: no undocumented public-route contract touches.');
    return 0;
  }

  console.error(`[public-contract] BLOCKED: public route contract signals changed without updating ${CONTRACTS_DOC}:`);
  for (const v of violations) {
    console.error(`[public-contract]   ${v.file} (routes: ${v.owners.join(', ')})  sample: ${v.sample}`);
  }
  console.error(`[public-contract] Update ${CONTRACTS_DOC} in the same PR (or bypass with SKIP_PUBLIC_CONTRACT_CHECK=1).`);
  return 1;
}

if (require.main === module) {
  process.exit(main());
}

module.exports = {
  CONTRACTS_DOC,
  CONTRACT_SIGNAL_RE,
  buildPublicSurfaceMap,
  parseAddedRemovedDiffLines,
  findContractTouchViolations,
};
