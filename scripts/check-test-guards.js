#!/usr/bin/env node
'use strict';
/**
 * Pre-push deterministic test guardrails (owner 2026-12-04 "ship guards"):
 *   1. Owner-only lock on `scripts/locked-golden-files.json` (bypass requires
 *      `ALLOW_GOLDEN_EDIT=1`, blocked for agents in `~/.claude/bin/guard-bash`).
 *   2. Shrink-only guard on `server/tests/fixtures/test-guard-baselines.json`.
 *   3. Fast diff-only AST checks on added/modified test files (Rules 14–16).
 */
const { execFileSync } = require('child_process');
const path = require('path');
const {
  BASELINE_REL, LOCKED_GOLDEN_REL, parseTestAst,
  checkMutedTestsInSource, checkFeatureGatesMockInSource,
  checkSourceCharSliceInSource, checkBaselineGrowth,
} = require('./lib/test-guards');

const TEST_FILE_RX = /^(?:server\/tests|client\/src)\/.*\.test\.jsx?$/;

function git(cwd, args) {
  try { return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); } catch { return null; }
}
const gitBlobText = (cwd, ref, rel) => git(cwd, ['show', `${ref}:${rel}`]);
const gitBlobOid = (cwd, ref, rel) => (git(cwd, ['rev-parse', '--verify', '-q', `${ref}:${rel}`]) || '').trim() || null;
const parseJson = (text) => { try { return text ? JSON.parse(text) : null; } catch { return null; } };

function parseNameStatusZ(raw) {
  if (!raw) return [];
  const parts = raw.split('\0').filter(Boolean);
  const out = [];
  for (let i = 0; i < parts.length;) {
    const status = parts[i++];
    if (status.startsWith('R') || status.startsWith('C')) {
      out.push({ status, oldPath: parts[i], newPath: parts[i + 1] });
      i += 2;
    } else {
      out.push({ status, oldPath: parts[i], newPath: parts[i] });
      i += 1;
    }
  }
  return out;
}

function loadLockedSet(cwd, baseRef, mergeBase, headRef) {
  const locked = new Set();
  for (const ref of [baseRef, mergeBase]) {
    const data = ref ? parseJson(gitBlobText(cwd, ref, LOCKED_GOLDEN_REL)) : null;
    if (Array.isArray(data?.files)) data.files.forEach((f) => locked.add(f));
  }
  if (locked.size > 0) { locked.add(LOCKED_GOLDEN_REL); return locked; }
  const headData = parseJson(gitBlobText(cwd, headRef, LOCKED_GOLDEN_REL));
  if (Array.isArray(headData?.files)) headData.files.filter((f) => f !== LOCKED_GOLDEN_REL).forEach((f) => locked.add(f));
  return locked;
}

function loadBaselineFromRefs(cwd, refs) {
  for (const ref of refs) {
    if (!ref) continue;
    const raw = gitBlobText(cwd, ref, BASELINE_REL);
    if (raw !== null) return parseJson(raw) || { featureGatesMocks: {}, sourceCharSlice: {} };
  }
  return { featureGatesMocks: {}, sourceCharSlice: {} };
}

function isIdenticalToFreshMain(cwd, mainFresh, baseRef, headRef, relPath) {
  if (!mainFresh || !baseRef) return false;
  const a = gitBlobOid(cwd, headRef, relPath);
  return Boolean(a && a === gitBlobOid(cwd, baseRef, relPath));
}

function checkLockedGoldenDiff(cwd, baseRef, mergeBase, headRef, mainFresh) {
  const locked = loadLockedSet(cwd, baseRef, mergeBase, headRef);
  if (locked.size === 0 || !mergeBase) return [];
  const raw = git(cwd, ['diff', '-z', '--name-status', '--diff-filter=AMDRTC', mergeBase, headRef]);
  const hits = [];
  for (const e of parseNameStatusZ(raw)) {
    if (!locked.has(e.oldPath) && !locked.has(e.newPath)) continue;
    if (e.status === 'A' && (!baseRef || !gitBlobOid(cwd, baseRef, e.newPath))) continue;
    if ((e.status === 'M' || e.status === 'A') && isIdenticalToFreshMain(cwd, mainFresh, baseRef, headRef, e.newPath)) continue;
    hits.push(`${e.status}\t${e.oldPath === e.newPath ? e.newPath : `${e.oldPath} -> ${e.newPath}`}`);
  }
  return hits;
}

function checkBaselineFileChange(cwd, baseRef, mergeBase, headRef, mainFresh) {
  if (!mergeBase) return [];
  const entries = parseNameStatusZ(git(cwd, ['diff', '-z', '--name-status', '--diff-filter=MDRTC', mergeBase, headRef, '--', BASELINE_REL]));
  if (entries.length === 0) return [];
  if (entries.every((e) => e.status === 'M') && isIdenticalToFreshMain(cwd, mainFresh, baseRef, headRef, BASELINE_REL)) return [];
  if (entries.some((e) => e.status === 'D' || e.status.startsWith('R'))) return [`${BASELINE_REL} cannot be deleted or renamed without ALLOW_GOLDEN_EDIT=1`];
  const baseParsed = parseJson(gitBlobText(cwd, baseRef, BASELINE_REL) ?? gitBlobText(cwd, mergeBase, BASELINE_REL));
  const headParsed = parseJson(gitBlobText(cwd, headRef, BASELINE_REL));
  if (!headParsed) return [`${BASELINE_REL} is not valid JSON`];
  if (!baseParsed) return [];
  return checkBaselineGrowth(baseParsed, headParsed).map((r) => `${r.section}[${r.file}]: ${r.headVal} > ${r.baseVal} (${r.reason})`);
}

function checkChangedTests(cwd, baseRef, mergeBase, headRef, allowGoldenEdit = false) {
  const diffBase = mergeBase || baseRef;
  const raw = diffBase
    ? git(cwd, ['diff', '-z', '--name-only', '--diff-filter=ACMR', diffBase, headRef])
    : git(cwd, ['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', headRef]);
  const files = (raw || '').split('\0').filter((f) => TEST_FILE_RX.test(f));
  if (files.length === 0) return { muted: [], brittle: [] };
  const baseline = loadBaselineFromRefs(cwd, allowGoldenEdit ? [headRef, baseRef, mergeBase] : [baseRef, mergeBase, headRef]);
  const muted = [];
  const brittle = [];
  for (const relPath of files) {
    const src = gitBlobText(cwd, headRef, relPath);
    if (src === null) continue;
    const absPath = path.join(cwd, relPath);
    const ast = parseTestAst(src, absPath);
    for (const h of checkMutedTestsInSource(absPath, src, ast)) muted.push(`${relPath}:${h.line} [no-muted-tests] ${h.reason} — ${h.excerpt}`);
    const fg = checkFeatureGatesMockInSource(absPath, src, ast);
    const fgCap = baseline.featureGatesMocks?.[relPath] || 0;
    if (fg.length > fgCap) brittle.push(`${relPath}:${fg[0].line} [no-feature-gates-mock] ${fg.length} > baseline ${fgCap}`);
    const sl = checkSourceCharSliceInSource(absPath, src, ast);
    const slCap = baseline.sourceCharSlice?.[relPath] || 0;
    if (sl.length > slCap) brittle.push(`${relPath}:${sl[0].line} [no-source-char-slice-guard] ${sl.length} > baseline ${slCap}`);
  }
  return { muted, brittle };
}

function runChecks({ cwd, baseRef, headRef, mainFresh, allowGoldenEdit }) {
  const hasBase = Boolean(baseRef && git(cwd, ['rev-parse', '--verify', '-q', baseRef]));
  const base = hasBase ? baseRef : null;
  const mergeBase = base ? (git(cwd, ['merge-base', base, headRef]) || '').trim() : null;
  const goldenHits = checkLockedGoldenDiff(cwd, base, mergeBase, headRef, mainFresh);
  const baselineHits = checkBaselineFileChange(cwd, base, mergeBase, headRef, mainFresh);
  const { muted, brittle } = checkChangedTests(cwd, base, mergeBase, headRef, allowGoldenEdit);
  const errors = [];
  if (muted.length) errors.push('[test-guards] BLOCKED — muted/focused tests are forbidden (zero bypass):', ...muted.map((m) => `    ${m}`));
  if (brittle.length) errors.push('[test-guards] BLOCKED — new brittle test pattern exceeds baseline:', ...brittle.map((b) => `    ${b}`));
  if (!allowGoldenEdit && goldenHits.length) {
    errors.push('[golden-lock] BLOCKED — owner-locked pricing baselines / golden safety files:', ...goldenHits.map((g) => `    ${g}`), '[golden-lock] Ask Adam to review and run: ! ALLOW_GOLDEN_EDIT=1 git push');
  }
  if (!allowGoldenEdit && baselineHits.length) {
    errors.push('[golden-lock] BLOCKED — test-guard-baselines.json is shrink-only:', ...baselineHits.map((b) => `    ${b}`), '[golden-lock] Shrink brittle tests instead, or ask Adam to run: ! ALLOW_GOLDEN_EDIT=1 git push');
  }
  return { ok: errors.length === 0, errors, goldenHits, baselineHits, muted, brittle };
}

function main() {
  const opts = { base: 'origin/main', head: 'HEAD', mainFresh: false, allowGoldenEdit: process.env.ALLOW_GOLDEN_EDIT === '1' };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--base') opts.base = argv[++i];
    else if (argv[i] === '--head') opts.head = argv[++i];
    else if (argv[i] === '--main-fresh') opts.mainFresh = argv[++i] === '1';
  }
  const res = runChecks({ cwd: process.cwd(), baseRef: opts.base, headRef: opts.head, mainFresh: opts.mainFresh, allowGoldenEdit: opts.allowGoldenEdit });
  if (!res.ok) { res.errors.forEach((l) => console.error(l)); process.exit(1); }
}

if (require.main === module) main();
module.exports = { runChecks, checkLockedGoldenDiff, checkBaselineFileChange, checkChangedTests };
