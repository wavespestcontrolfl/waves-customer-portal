#!/usr/bin/env node
'use strict';
// Pre-push AI code fences: god-file growth cap + shrink-only baseline (owner 2026-12-06).
const { execFileSync } = require('child_process');
const { AI_FENCE_BASELINE_REL, DEFAULT_GOD_FILE_MIN_LINES, DEFAULT_GOD_FILE_NET_CAP, countLines, parseNumstatZ, evaluateGodFileGrowth, checkAiFenceBaselineGrowth } = require('./lib/ai-fences');
const { DEAD_BELL_BASELINE_REL, checkDeadBellBaselineGrowth } = require('./lib/dead-bell-guards');
const { PAID_SDK_BASELINE_REL, checkPaidSdkBaselineGrowth } = require('./lib/paid-sdk-guards');
const { DIRECT_MOVE_BASELINE_REL, checkDirectVisitMoveBaselineGrowth } = require('./lib/direct-visit-move-guards');
const { PRELAUNCH_BASELINE_REL, checkPrelaunchFenceBaselineGrowth } = require('./lib/prelaunch-fences');
const { MISSING_EXPORT_BASELINE_REL } = require('./lib/missing-export-guards');
const { runCodeHealth } = require('./lib/code-health-fences');
const { reportOutcome } = require('./lib/check-outcome');
const GIT_OPTS = { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] };
const ZERO_SHA = '0000000000000000000000000000000000000000';
const gitStrict = (cwd, args, env) => execFileSync('git', args, { cwd, ...GIT_OPTS, ...(env ? { env } : {}) });
const gitProbe = (cwd, args, env) => { try { return gitStrict(cwd, args, env); } catch { return null; } };
const gitBlob = (cwd, ref, rel, env) => (ref && rel ? gitProbe(cwd, ['show', `${ref}:${rel}`], env) : null);
const parseJson = (text) => { try { return text ? JSON.parse(text) : null; } catch { return null; } };
function checkOneShrinkBaseline(cwd, mergeBase, headRef, relPath, growthCheck, formatRow, env) {
  let raw;
  try { raw = gitStrict(cwd, ['diff', '--name-status', '--diff-filter=AMDRTC', mergeBase, headRef, '--', relPath], env); }
  catch (err) { return [`cannot compare ${relPath} against ${mergeBase.slice(0, 9)}: ${err.message}`]; }
  if (!raw.trim()) return [];
  if (raw.trim().split('\n').some((l) => l.startsWith('D\t') || l.startsWith('R'))) return [`${relPath} cannot be deleted or renamed without AI_FENCE_BASELINE_ACCEPTED`];
  const baseRaw = gitBlob(cwd, mergeBase, relPath, env);
  if (baseRaw === null) return [];
  const headParsed = parseJson(gitBlob(cwd, headRef, relPath, env));
  if (!headParsed) return [`${relPath} is not valid JSON`];
  return growthCheck(parseJson(baseRaw), headParsed).map(formatRow);
}
function checkBaselineDiff(cwd, mergeBase, headRef, env) {
  return [
    ...checkOneShrinkBaseline(
      cwd, mergeBase, headRef, AI_FENCE_BASELINE_REL, checkAiFenceBaselineGrowth,
      (r) => `${r.section}[${r.file}]: ${r.headVal} > ${r.baseVal} (${r.reason})`, env,
    ),
    ...checkOneShrinkBaseline(
      cwd, mergeBase, headRef, DEAD_BELL_BASELINE_REL, checkDeadBellBaselineGrowth,
      (r) => `deadBell[${r.file}.${r.kind}]: ${r.headVal} > ${r.baseVal} (${r.reason})`, env,
    ),
    ...checkOneShrinkBaseline(
      cwd, mergeBase, headRef, PAID_SDK_BASELINE_REL, checkPaidSdkBaselineGrowth,
      (r) => `paidSdk[${r.file}.${r.kind}]: ${r.headVal} > ${r.baseVal} (${r.reason})`, env,
    ),
    ...checkOneShrinkBaseline(
      cwd, mergeBase, headRef, DIRECT_MOVE_BASELINE_REL, checkDirectVisitMoveBaselineGrowth,
      (r) => `directVisitMove[${r.file}.${r.kind}]: ${r.headVal} > ${r.baseVal} (${r.reason})`, env,
    ),
    ...checkOneShrinkBaseline(
      cwd, mergeBase, headRef, PRELAUNCH_BASELINE_REL, checkPrelaunchFenceBaselineGrowth,
      (r) => `prelaunchFence.${r.section}[${r.file}.${r.kind}]: ${r.headVal} > ${r.baseVal} (${r.reason})`, env,
    ),
    // The same file > key > count shape as the paid-SDK baseline.
    ...checkOneShrinkBaseline(
      cwd, mergeBase, headRef, MISSING_EXPORT_BASELINE_REL, checkPaidSdkBaselineGrowth,
      (r) => `missingExport[${r.file}.${r.kind}]: ${r.headVal} > ${r.baseVal} (${r.reason})`, env,
    ),
  ];
}
function resolveBaselineRefs(cwd, remoteSha, mergeBase, env) {
  const refs = mergeBase ? [mergeBase] : [];
  const errors = [];
  if (remoteSha && remoteSha !== ZERO_SHA && remoteSha !== mergeBase) {
    if (gitProbe(cwd, ['cat-file', '-e', `${remoteSha}^{commit}`], env) !== null) refs.push(remoteSha);
    else errors.push(`cannot resolve remote tip ${remoteSha.slice(0, 9)} — run git fetch`);
  }
  return { refs, errors };
}
function checkGodFileDiff(cwd, mergeBase, headRef, opts, env) {
  if (opts.skipGodFile || !mergeBase) return { violations: [], acceptedHits: [] };
  const entries = parseNumstatZ(gitStrict(cwd, ['diff', '--numstat', '-z', '-M', '--diff-filter=AMR', mergeBase, headRef], env));
  return evaluateGodFileGrowth(entries, (p) => countLines(gitBlob(cwd, mergeBase, p, env)), {
    minLines: opts.minLines ?? DEFAULT_GOD_FILE_MIN_LINES,
    maxNetGrowth: opts.maxNetGrowth ?? DEFAULT_GOD_FILE_NET_CAP,
    acceptedRaw: opts.godAcceptedRaw || '',
  });
}

function runAiFenceChecks(opts) {
  const cwd = opts.cwd || process.cwd();
  const { env, headRef = 'HEAD', baseRef = 'origin/main', skipGodFile } = opts;
  const mergeBase = (gitProbe(cwd, ['merge-base', baseRef, headRef], env) || '').trim();
  const { refs: baselineRefs, errors: remoteErrors } = resolveBaselineRefs(cwd, opts.remoteSha, mergeBase, env);
  const baseErrors = !skipGodFile && !mergeBase ? [`cannot resolve merge-base against ${baseRef} for god-file growth check — run git fetch origin`] : [];
  if (skipGodFile && !mergeBase && baselineRefs.length === 0 && remoteErrors.length === 0) {
    return { ok: true, skipped: true, godViolations: [], godAccepted: [], baselineErrors: [] };
  }
  const { violations: godViolations, acceptedHits: godAccepted } = checkGodFileDiff(cwd, mergeBase, headRef, opts, env);
  const diffErrors = opts.baselineAccepted ? [] : [...remoteErrors, ...baselineRefs.flatMap((ref) => checkBaselineDiff(cwd, ref, headRef, env))];
  const baselineErrors = [...new Set([...baseErrors, ...diffErrors])];
  const health = runCodeHealth(cwd, mergeBase, headRef, { env, skipSimilarity: opts.skipSimilarity });
  return { ok: godViolations.length === 0 && baselineErrors.length === 0 && health.blocking === 0, skipped: false, godViolations, godAccepted, baselineErrors, health };
}

function outcomeOf(res) {
  if (res.skipped) return ['skipped', 'git found no base to compare with'];
  if (res.ok) return ['ran', 'passed'];
  const checked = res.godViolations.length > 0 || res.health.blocking > 0 || res.baselineErrors.some((e) => !e.startsWith('cannot resolve '));
  return checked
    ? ['blocked', `${res.godViolations.length + res.baselineErrors.length + res.health.blocking} code fence problem(s)`]
    : ['skipped', `${res.baselineErrors[0]} (push stopped)`];
}

function parseArgs(argv) {
  const opts = {
    baseRef: 'origin/main', headRef: 'HEAD', remoteSha: '', skipGodFile: false,
    minLines: Number(process.env.GOD_FILE_MIN_LINES || DEFAULT_GOD_FILE_MIN_LINES),
    maxNetGrowth: Number(process.env.GOD_FILE_NET_CAP || DEFAULT_GOD_FILE_NET_CAP),
    godAcceptedRaw: process.env.GOD_FILE_ACCEPTED || '',
    baselineAccepted: Boolean(process.env.AI_FENCE_BASELINE_ACCEPTED),
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--base') opts.baseRef = argv[++i];
    else if (argv[i] === '--head') opts.headRef = argv[++i];
    else if (argv[i] === '--remote') opts.remoteSha = argv[++i];
    else if (argv[i] === '--skip-god-file') opts.skipGodFile = true;
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const res = runAiFenceChecks({ cwd: process.cwd(), ...opts });
  res.godAccepted.forEach((h) => console.log(`[ai-fences] ACCEPTED (GOD_FILE_ACCEPTED): ${h.file} (+${h.net} net lines on ${h.baseLines}-line file)`));
  if (res.godViolations.length) {
    console.error(`[ai-fences] BLOCKED — god-file growth cap (max +${opts.maxNetGrowth} net lines on >=${opts.minLines}-line files, owner 2026-12-06):`);
    res.godViolations.forEach((v) => console.error(`[ai-fences]   ${v.file}: +${v.added}/-${v.deleted} (net +${v.net} > +${v.maxNetGrowth}) on ${v.baseLines}-line file`));
    console.error('[ai-fences] Extract new logic into a small module (<=300 lines), or set GOD_FILE_ACCEPTED="<file>:<reason>".');
  }
  if (res.baselineErrors.length) {
    console.error(`[ai-fences] BLOCKED — ${AI_FENCE_BASELINE_REL} is shrink-only (no new crons or _internals exports):`);
    res.baselineErrors.forEach((e) => console.error(`[ai-fences]   ${e}`));
    console.error('[ai-fences] Reuse an existing scheduler/public API, or set AI_FENCE_BASELINE_ACCEPTED="<reason>".');
  }
  res.health?.notes.forEach((n) => console.log(`[code-health] ${n}`));
  res.health?.messages.forEach((m) => console.log(`[code-health] ${res.health.blocking ? 'FOUND' : 'WARNING (does not stop the push)'} ${m}`));
  if (res.health?.blocking) console.error(`[ai-fences] BLOCKED — ${res.health.blocking} new import(s) point the wrong way between layers (CODE_HEALTH_BLOCK=1).`);
  reportOutcome(...outcomeOf(res));
  if (!res.ok) process.exit(1);
}

if (require.main === module) main();
module.exports = { runAiFenceChecks, checkBaselineDiff, parseArgs };
