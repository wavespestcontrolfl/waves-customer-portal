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
  BASELINE_REL, LOCKED_GOLDEN_REL, TEST_FILE_PATH_RX, parseTestAst,
  checkMutedTestsInSource, checkFeatureGatesMockInSource,
  checkSourceCharSliceInSource, checkBaselineGrowth,
} = require('./lib/test-guards');

const ZERO_SHA = '0000000000000000000000000000000000000000';
const GIT_OPTS = { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] };

function gitStrict(cwd, args) { return execFileSync('git', args, { cwd, ...GIT_OPTS }); }
function gitProbe(cwd, args) { try { return gitStrict(cwd, args); } catch { return null; } }
const gitBlobOid = (cwd, ref, rel) => (gitProbe(cwd, ['rev-parse', '--verify', '-q', `${ref}:${rel}`]) || '').trim() || null;
function gitBlobText(cwd, ref, rel) {
  if (!ref || !gitBlobOid(cwd, ref, rel)) return null;
  return gitStrict(cwd, ['show', `${ref}:${rel}`]);
}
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

function loadLockedSet(cwd, refs, headRef) {
  const locked = new Set();
  for (const ref of refs) {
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

function entryMatchesFreshMain(cwd, mainFresh, baseRef, headRef, entry) {
  if (!mainFresh || !baseRef) return false;
  const oldMatch = gitBlobOid(cwd, headRef, entry.oldPath) === gitBlobOid(cwd, baseRef, entry.oldPath);
  const newMatch = entry.oldPath === entry.newPath
    ? oldMatch
    : gitBlobOid(cwd, headRef, entry.newPath) === gitBlobOid(cwd, baseRef, entry.newPath);
  return oldMatch && newMatch;
}

function collectGoldenDiffs(cwd, fromRef, headRef, baseRef, mainFresh, locked, seen, hits) {
  if (!fromRef) return;
  const raw = gitStrict(cwd, ['diff', '-z', '--name-status', '--diff-filter=AMDRTC', fromRef, headRef]);
  const prevMb = gitMergeBase(cwd, baseRef, fromRef);
  for (const e of parseNameStatusZ(raw)) {
    if (!locked.has(e.oldPath) && !locked.has(e.newPath)) continue;
    if (e.status === 'A' && (!baseRef || !gitBlobOid(cwd, baseRef, e.newPath))) continue;
    const moved = Boolean(prevMb && (gitBlobOid(cwd, baseRef, e.oldPath) !== gitBlobOid(cwd, prevMb, e.oldPath) || gitBlobOid(cwd, baseRef, e.newPath) !== gitBlobOid(cwd, prevMb, e.newPath)));
    if (moved && entryMatchesFreshMain(cwd, mainFresh, baseRef, headRef, e)) continue;
    const entry = `${e.status}\t${e.oldPath === e.newPath ? e.newPath : `${e.oldPath} -> ${e.newPath}`}`;
    if (!seen.has(entry)) { seen.add(entry); hits.push(entry); }
  }
}

function isFastForwardFollowUp(cwd, remoteSha, headRef, remoteRef) {
  if (!remoteSha || remoteRef === 'main' || remoteRef === 'refs/heads/main') return false;
  return gitProbe(cwd, ['merge-base', '--is-ancestor', remoteSha, headRef]) !== null;
}

function checkLockedGoldenDiff(cwd, baseRef, mergeBase, remoteSha, headRef, mainFresh, remoteRef = '') {
  const locked = loadLockedSet(cwd, [baseRef, mergeBase, remoteSha], headRef);
  if (locked.size === 0) return [];
  const seen = new Set();
  const hits = [];
  if (isFastForwardFollowUp(cwd, remoteSha, headRef, remoteRef)) {
    collectGoldenDiffs(cwd, remoteSha, headRef, baseRef, mainFresh, locked, seen, hits);
    return hits;
  }
  collectGoldenDiffs(cwd, mergeBase, headRef, baseRef, mainFresh, locked, seen, hits);
  if (remoteSha && remoteSha !== mergeBase) {
    collectGoldenDiffs(cwd, remoteSha, headRef, baseRef, mainFresh, locked, seen, hits);
  }
  return hits;
}

function gitMergeBase(cwd, a, b) {
  if (!a || !b) return null;
  return (gitProbe(cwd, ['merge-base', a, b]) || '').trim() || null;
}

function checkBaselineFileChange(cwd, baseRef, mergeBase, remoteSha, headRef, mainFresh, remoteRef = '') {
  const ffFollowUp = isFastForwardFollowUp(cwd, remoteSha, headRef, remoteRef);
  const diffRefs = ffFollowUp ? [remoteSha] : [mergeBase, remoteSha].filter(Boolean);
  if (diffRefs.length === 0) return [];
  const entries = diffRefs.flatMap((ref) => parseNameStatusZ(
    gitStrict(cwd, ['diff', '-z', '--name-status', '--diff-filter=AMDRTC', ref, headRef, '--', BASELINE_REL]),
  ));
  if (entries.length === 0) return [];
  const prevMergeBase = ffFollowUp ? gitMergeBase(cwd, baseRef, remoteSha) : mergeBase;
  const mainMoved = Boolean(prevMergeBase && gitBlobOid(cwd, baseRef, BASELINE_REL) !== gitBlobOid(cwd, prevMergeBase, BASELINE_REL));
  if (mainMoved && entries.every((e) => entryMatchesFreshMain(cwd, mainFresh, baseRef, headRef, e))) return [];
  if (entries.some((e) => e.status === 'D' || e.status.startsWith('R'))) return [`${BASELINE_REL} cannot be deleted or renamed without ALLOW_GOLDEN_EDIT=1`];
  const headParsed = parseJson(gitBlobText(cwd, headRef, BASELINE_REL));
  if (!headParsed) return [`${BASELINE_REL} is not valid JSON`];
  const compareRefs = ffFollowUp ? [remoteSha] : [baseRef, mergeBase, remoteSha].filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const ref of compareRefs) {
    const cmpParsed = parseJson(gitBlobText(cwd, ref, BASELINE_REL));
    if (!cmpParsed) continue;
    for (const r of checkBaselineGrowth(cmpParsed, headParsed)) {
      const msg = `${r.section}[${r.file}]: ${r.headVal} > ${r.baseVal} (${r.reason})`;
      if (!seen.has(msg)) { seen.add(msg); out.push(msg); }
    }
  }
  return out;
}

function listChangedTestFiles(cwd, diffBase, headRef) {
  const raw = diffBase
    ? gitStrict(cwd, ['diff', '-z', '--name-only', '--diff-filter=ACMR', diffBase, headRef])
    : gitStrict(cwd, ['ls-tree', '-r', '--name-only', '-z', headRef]);
  return raw.split('\0').filter((f) => TEST_FILE_PATH_RX.test(f));
}

function collectTightenedFiles(baseData, headData) {
  const out = [];
  if (!baseData || !headData) return out;
  for (const section of ['featureGatesMocks', 'sourceCharSlice']) {
    const bMap = baseData[section] || {};
    const hMap = headData[section] || {};
    for (const [file, bVal] of Object.entries(bMap)) {
      const hVal = Object.prototype.hasOwnProperty.call(hMap, file) ? hMap[file] : 0;
      if (typeof hVal === 'number' && hVal < bVal && TEST_FILE_PATH_RX.test(file)) out.push(file);
    }
  }
  return out;
}

function effectiveCap(baseData, headData, section, relPath, allowGoldenEdit) {
  const baseVal = baseData[section]?.[relPath] || 0;
  const headVal = headData[section]?.[relPath] || 0;
  return allowGoldenEdit ? headVal : Math.min(baseVal, headVal);
}

function checkChangedTests(cwd, baseRef, mergeBase, remoteSha, headRef, allowGoldenEdit = false, remoteRef = '') {
  const ffFollowUp = isFastForwardFollowUp(cwd, remoteSha, headRef, remoteRef);
  const baseBaseline = loadBaselineFromRefs(cwd, ffFollowUp ? [remoteSha, baseRef, mergeBase, headRef] : [baseRef, mergeBase, remoteSha, headRef]);
  const headBaseline = parseJson(gitBlobText(cwd, headRef, BASELINE_REL)) || baseBaseline;
  const fileSet = new Set(listChangedTestFiles(cwd, mergeBase || remoteSha || baseRef, headRef));
  collectTightenedFiles(baseBaseline, headBaseline).forEach((f) => fileSet.add(f));
  const muted = [];
  const brittle = [];
  for (const relPath of fileSet) {
    const src = gitBlobText(cwd, headRef, relPath);
    if (src === null) continue;
    const absPath = path.join(cwd, relPath);
    const ast = parseTestAst(src, absPath);
    for (const h of checkMutedTestsInSource(absPath, src, ast)) muted.push(`${relPath}:${h.line} [no-muted-tests] ${h.reason} — ${h.excerpt}`);
    const fg = checkFeatureGatesMockInSource(absPath, src, ast);
    const fgCap = effectiveCap(baseBaseline, headBaseline, 'featureGatesMocks', relPath, allowGoldenEdit);
    if (fg.length > fgCap) brittle.push(`${relPath}:${fg[0].line} [no-feature-gates-mock] ${fg.length} > baseline ${fgCap}`);
    const sl = checkSourceCharSliceInSource(absPath, src, ast);
    const slCap = effectiveCap(baseBaseline, headBaseline, 'sourceCharSlice', relPath, allowGoldenEdit);
    if (sl.length > slCap) brittle.push(`${relPath}:${sl[0].line} [no-source-char-slice-guard] ${sl.length} > baseline ${slCap}`);
  }
  return { muted, brittle };
}

function resolveComparisonRefs(cwd, baseRef, remoteSha, headRef) {
  const hasRemote = Boolean(remoteSha && remoteSha !== ZERO_SHA);
  const validRemote = hasRemote && gitProbe(cwd, ['cat-file', '-e', `${remoteSha}^{commit}`]) !== null;
  if (hasRemote && !validRemote) {
    return { error: `[test-guards] BLOCKED — destination tip ${remoteSha.slice(0, 9)} is not fetched locally. Run git fetch and retry.` };
  }
  const hasBase = Boolean(baseRef && gitProbe(cwd, ['rev-parse', '--verify', '-q', baseRef]) !== null);
  const hasAnyRemoteRef = Boolean((gitProbe(cwd, ['for-each-ref', '--count=1', 'refs/remotes']) || '').trim());
  if (!hasBase && (hasRemote || hasAnyRemoteRef)) {
    return { error: `[test-guards] BLOCKED — ${baseRef || 'origin/main'} is missing locally in an existing repo. Run git fetch origin main and retry.` };
  }
  const base = hasBase ? baseRef : null;
  const mergeBase = gitMergeBase(cwd, base, headRef);
  if (base && !mergeBase) {
    return { error: `[test-guards] BLOCKED — no merge-base between ${base} and ${headRef.slice(0, 9)}. Fetch/sync origin/main and retry.` };
  }
  return { error: null, base, mergeBase, remote: validRemote ? remoteSha : null };
}

function runChecks({ cwd, baseRef, headRef, remoteSha = '', remoteRef = '', mainFresh = false, allowGoldenEdit = false }) {
  const refs = resolveComparisonRefs(cwd, baseRef, remoteSha, headRef);
  if (refs.error) return { ok: false, errors: [refs.error], goldenHits: [], baselineHits: [], muted: [], brittle: [] };
  const goldenHits = checkLockedGoldenDiff(cwd, refs.base, refs.mergeBase, refs.remote, headRef, mainFresh, remoteRef);
  const baselineHits = checkBaselineFileChange(cwd, refs.base, refs.mergeBase, refs.remote, headRef, mainFresh, remoteRef);
  const { muted, brittle } = checkChangedTests(cwd, refs.base, refs.mergeBase, refs.remote, headRef, allowGoldenEdit, remoteRef);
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
  const opts = { base: 'origin/main', head: 'HEAD', remote: '', remoteRef: '', mainFresh: false, allowGoldenEdit: process.env.ALLOW_GOLDEN_EDIT === '1' };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--base') opts.base = argv[++i];
    else if (argv[i] === '--head') opts.head = argv[++i];
    else if (argv[i] === '--remote') opts.remote = argv[++i];
    else if (argv[i] === '--remote-ref') opts.remoteRef = argv[++i];
    else if (argv[i] === '--main-fresh') opts.mainFresh = argv[++i] === '1';
  }
  const res = runChecks({ cwd: process.cwd(), baseRef: opts.base, headRef: opts.head, remoteSha: opts.remote, remoteRef: opts.remoteRef, mainFresh: opts.mainFresh, allowGoldenEdit: opts.allowGoldenEdit });
  if (!res.ok) { res.errors.forEach((l) => console.error(l)); process.exit(1); }
}

if (require.main === module) main();
module.exports = { runChecks, checkLockedGoldenDiff, checkBaselineFileChange, checkChangedTests };
