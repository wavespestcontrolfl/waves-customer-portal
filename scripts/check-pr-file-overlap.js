#!/usr/bin/env node
'use strict';
/**
 * Advisory pre-push check: warn if any file touched on this branch is also
 * modified by another open PR in the repository.
 *
 * Fail-open: gh errors, timeouts, or offline state print a short note and exit 0.
 * Always exits 0 (advisory warning only; skip with SKIP_PR_OVERLAP=1).
 */
const path = require('path');
const { execFileSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_REPO = 'wavespestcontrolfl/waves-customer-portal';
const DEPENDABOT_LOCKFILES = new Set([
  'package.json',
  'package-lock.json',
  'client/package-lock.json',
  'server/package-lock.json',
]);

function parseArgs(argv) {
  const opts = { base: 'origin/main', head: 'HEAD', branch: '', repo: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--base') opts.base = argv[++i];
    else if (a.startsWith('--base=')) opts.base = a.slice(7);
    else if (a === '--head') opts.head = argv[++i];
    else if (a.startsWith('--head=')) opts.head = a.slice(7);
    else if (a === '--branch') opts.branch = argv[++i];
    else if (a.startsWith('--branch=')) opts.branch = a.slice(9);
    else if (a === '--repo') opts.repo = argv[++i];
    else if (a.startsWith('--repo=')) opts.repo = a.slice(7);
    else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

function normalizeBranch(branch) {
  return String(branch || '').trim().replace(/^refs\/heads\//, '');
}

function repoFromRemote(remoteUrl) {
  const m = /(?:github\.com[:/])([^/\s]+\/[^/\s]+?)(?:\.git)?$/i.exec(String(remoteUrl || '').trim());
  return m ? m[1] : '';
}

function extractPrFiles(pr) {
  const raw = Array.isArray(pr && pr.files) ? pr.files : [];
  return raw.map((f) => (typeof f === 'string' ? f : f && f.path)).filter(Boolean);
}

/**
 * Match branch-changed files against other open PRs.
 * Skips the current branch's own PR and Dependabot lockfile-only collisions.
 */
function findPrFileOverlaps(changedFiles, openPrs, currentBranch = '') {
  const branch = normalizeBranch(currentBranch);
  const changed = new Set((changedFiles || []).filter(Boolean));
  if (changed.size === 0) return [];

  const byFile = new Map();
  for (const pr of openPrs || []) {
    if (!pr || !pr.number) continue;
    const head = normalizeBranch(pr.headRefName);
    if (branch && head === branch) continue;
    const isDependabot = head.startsWith('dependabot/');
    for (const file of extractPrFiles(pr)) {
      if (!changed.has(file)) continue;
      if (isDependabot && DEPENDABOT_LOCKFILES.has(file)) continue;
      if (!byFile.has(file)) byFile.set(file, []);
      byFile.get(file).push({
        number: pr.number,
        title: String(pr.title || '').trim(),
        headRefName: head,
      });
    }
  }

  return [...byFile.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([file, prs]) => ({ file, prs: prs.sort((a, b) => b.number - a.number) }));
}

function formatOverlaps(overlaps) {
  if (!overlaps || overlaps.length === 0) return ['[pr-overlap] OK: no file overlaps with other open PRs.'];
  const lines = [`[pr-overlap] WARNING: ${overlaps.length} file(s) also edited by other open PR(s):`];
  for (const entry of overlaps) {
    const refs = entry.prs
      .slice(0, 4)
      .map((p) => `#${p.number} (${(p.title || p.headRefName || '').slice(0, 55)})`)
      .join(', ');
    const extra = entry.prs.length > 4 ? `, +${entry.prs.length - 4} more` : '';
    lines.push(`[pr-overlap]   ${entry.file} -> ${refs}${extra}`);
  }
  return lines;
}

function getChangedFiles(base, head) {
  const mergeBase = execFileSync('git', ['merge-base', base, head], {
    cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const out = execFileSync('git', ['diff', '--name-only', '--diff-filter=ACMR', mergeBase, head], {
    cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  return out.split('\n').map((s) => s.trim()).filter(Boolean);
}

function detectRepo(explicitRepo) {
  if (explicitRepo) return explicitRepo;
  try {
    const url = execFileSync('git', ['remote', 'get-url', 'origin'], {
      cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    return repoFromRemote(url) || DEFAULT_REPO;
  } catch {
    return DEFAULT_REPO;
  }
}

function fetchOpenPrs(repo) {
  const raw = execFileSync(
    'gh',
    ['pr', 'list', '-R', repo, '--state', 'open', '--limit', '50', '--json', 'number,title,headRefName,files'],
    { cwd: REPO_ROOT, encoding: 'utf8', timeout: 8000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  return JSON.parse(raw || '[]');
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`[pr-overlap] note: ${e.message} — continuing.`);
    return 0;
  }

  let changed;
  try {
    changed = getChangedFiles(opts.base, opts.head);
  } catch (e) {
    console.error(`[pr-overlap] note: could not diff ${opts.base}...${opts.head} (${e.message}) — continuing.`);
    return 0;
  }
  if (changed.length === 0) {
    console.log('[pr-overlap] OK: no changed files.');
    return 0;
  }

  let openPrs;
  try {
    openPrs = fetchOpenPrs(detectRepo(opts.repo));
  } catch (e) {
    console.error(`[pr-overlap] note: could not query open PRs (${String(e.message || e).split('\n')[0]}) — continuing.`);
    return 0;
  }

  const branch = opts.branch || (() => {
    try {
      return execFileSync('git', ['branch', '--show-current'], { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    } catch {
      return '';
    }
  })();

  const overlaps = findPrFileOverlaps(changed, openPrs, branch);
  for (const line of formatOverlaps(overlaps)) console.error(line);
  return 0;
}

if (require.main === module) {
  process.exit(main());
}

module.exports = {
  parseArgs,
  normalizeBranch,
  repoFromRemote,
  findPrFileOverlaps,
  formatOverlaps,
};
