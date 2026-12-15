#!/usr/bin/env node
'use strict';
/**
 * Fast plain-Node pre-push static ratchet check (~0.1s incremental, zero external deps).
 * Enforces the 3 shared source-scan ratchets against committed git blobs at `--head` using
 * the exact same pure matchers as their CI Jest suites (owner-locked billing/invoice golden
 * ratchets stay authoritative in Jest):
 *   1. internal-compat-shim (scripts/lib/compat-shim-scan.js)
 *   2. admin-alert-raw-callsite (scripts/lib/static-ratchet-matchers.js)
 *   3. date-arithmetic-home (scripts/lib/static-ratchet-matchers.js)
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const acorn = require('acorn');
const walk = require('acorn-walk');
const { isExcludedSource, scanSource, compareAgainstBaseline } = require('./lib/compat-shim-scan');
const {
  ADMIN_ALERT_SKIP_DIRS, ADMIN_ALERT_EXCLUDED, countRawNotifyCalls,
  DATE_SKIP_DIRS, DATE_HOMES, DATE_SINK_NAMES, DATE_NON_FN_EXPORTS, REQUIRED_DATE_EXPORTS,
  stripDateComments, buildDateRules, countDateRuleLines,
} = require('./lib/static-ratchet-matchers');
const COMPAT_BASELINE = 'scripts/compat-shim-baseline.json';
const ADMIN_ALERT_BASELINE = 'server/tests/fixtures/admin-alert-raw-callsites.json';
const DATE_BASELINE = 'server/tests/fixtures/date-arithmetic-homes.json';
const ALL_BASELINES = new Set([COMPAT_BASELINE, ADMIN_ALERT_BASELINE, DATE_BASELINE]);
const normalizeLf = (text) => text.replace(/\r\n/g, '\n');
const MATCHER_FILES = ['scripts/lib/compat-shim-scan.js', 'scripts/lib/static-ratchet-matchers.js'];
const LOADED_MATCHER_TEXT = new Map(MATCHER_FILES.map((rel) => [rel, normalizeLf(fs.readFileSync(path.resolve(__dirname, '..', rel), 'utf8'))]));
const DATE_HOME_RELS = new Set(DATE_HOMES.map((h) => `server/${h}`));
const DATE_EXPORT_TRIGGERS = new Set([...DATE_HOME_RELS, 'scripts/lib/static-ratchet-matchers.js', 'scripts/check-static-ratchets.js']);
const DATE_RULES = buildDateRules(DATE_SINK_NAMES);
const FULL_SCAN_TRIGGERS = new Set([
  ...ALL_BASELINES, ...DATE_HOME_RELS, ...MATCHER_FILES, 'scripts/check-static-ratchets.js',
  'server/tests/internal-compat-shim-ratchet.test.js', 'server/tests/admin-alert-raw-callsite-ratchet.test.js', 'server/tests/date-arithmetic-home-ratchet.test.js',
]);
const CLEAN_GIT_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
const GIT_OPTS = { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], env: CLEAN_GIT_ENV };
const gitStrict = (cwd, args) => execFileSync('git', args, { cwd, ...GIT_OPTS });
const hasSkipDir = (rel, skipDirs) => rel.split('/').slice(0, -1).some((p) => skipDirs.has(p));
const isPlainObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
function batchReadBlobs(cwd, headRef, relPaths) {
  const unique = [...new Set(relPaths.filter(Boolean))];
  const map = new Map();
  if (unique.length === 0) return map;
  const buf = execFileSync('git', ['cat-file', '--batch', '-Z'], { cwd, input: `${unique.map((r) => `${headRef}:${r}`).join('\0')}\0`, maxBuffer: 256 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'], env: CLEAN_GIT_ENV });
  let offset = 0;
  for (const rel of unique) {
    const nul = buf.indexOf(0, offset);
    if (nul < 0) throw new Error(`truncated git cat-file header for ${rel}`);
    const header = buf.toString('utf8', offset, nul);
    offset = nul + 1;
    if (header.endsWith(' missing')) { map.set(rel, null); continue; }
    const parts = header.split(' ');
    const size = parts.length === 3 && /^\d+$/.test(parts[2]) ? Number.parseInt(parts[2], 10) : -1;
    if (size < 0 || offset + size >= buf.length || buf[offset + size] !== 0) throw new Error(`malformed git cat-file body for ${rel}`);
    map.set(rel, parts[1] === 'blob' ? buf.toString('utf8', offset, offset + size) : null);
    offset += size + 1;
  }
  if (offset !== buf.length) throw new Error('unexpected trailing data from git cat-file --batch -Z');
  return map;
}

function requireBaseline(blobs, rel, label, out) {
  const text = blobs.get(rel);
  if (text == null) { out.push(`[${label}] missing or invalid baseline ${rel} (missing)`); return null; }
  try {
    const parsed = JSON.parse(text);
    if (isPlainObj(parsed)) return parsed;
    out.push(`[${label}] missing or invalid baseline ${rel} (not a JSON object)`);
  } catch (err) {
    out.push(`[${label}] missing or invalid baseline ${rel} (${err.message})`);
  }
  return null;
}

function isServerJs(rel, skipDirs) {
  if (!rel.startsWith('server/')) return false;
  const sub = rel.slice(7);
  const base = path.posix.basename(sub);
  return base.endsWith('.js') && !base.includes('.test.') && !hasSkipDir(sub, skipDirs);
}

const isCompatSource = (rel) => (rel.startsWith('server/') || rel.startsWith('client/src/'))
  && !rel.split('/').some((p) => p === 'node_modules' || p.startsWith('.')) && !isExcludedSource(rel);

const propKey = (n, computed) => (!computed && n?.type === 'Identifier' ? n.name : (n?.type === 'Literal' ? String(n.value) : null));
const isModExports = (n) => Boolean(n?.type === 'MemberExpression' && !n.computed && n.object?.name === 'module' && n.property?.name === 'exports');
const isObjWrapper = (n) => Boolean(n?.type === 'CallExpression' && n.arguments.length === 1 && n.callee?.type === 'MemberExpression' && !n.callee.computed && n.callee.object?.name === 'Object' && (n.callee.property?.name === 'freeze' || n.callee.property?.name === 'seal'));
const isRequireMain = (n) => Boolean(n?.type === 'MemberExpression' && !n.computed && n.object?.name === 'require' && n.property?.name === 'main');
const isReadOnlyMainCmp = (node, parent) => Boolean(
  parent?.type === 'BinaryExpression' && ['===', '!==', '==', '!='].includes(parent.operator)
  && ((parent.left === node && isRequireMain(parent.right)) || (parent.right === node && isRequireMain(parent.left))),
);
const isPropertyKeyRef = (node, parent) => Boolean(
  parent && !parent.computed
  && ((parent.type === 'MemberExpression' && parent.property === node) || ((parent.type === 'Property' || parent.type === 'MethodDefinition') && parent.key === node)),
);

function collectPatternIds(node, out) {
  if (!node) return;
  if (node.type === 'Identifier') { out.add(node.name); return; }
  if (node.type === 'AssignmentPattern') { collectPatternIds(node.left, out); return; }
  if (node.type === 'RestElement') { collectPatternIds(node.argument, out); return; }
  if (node.type === 'ArrayPattern') { node.elements.forEach((el) => collectPatternIds(el, out)); return; }
  if (node.type === 'ObjectPattern') node.properties.forEach((p) => collectPatternIds(p.type === 'RestElement' ? p.argument : p.value, out));
}

function collectBlockDecls(stmts, isFunctionScope, out) {
  for (const s of stmts) {
    if (s.type === 'FunctionDeclaration' && s.id) out.add(s.id.name);
    else if (s.type === 'VariableDeclaration' && (isFunctionScope || s.kind !== 'var')) s.declarations.forEach((d) => collectPatternIds(d.id, out));
  }
}

function collectScopeDecls(node, isFunctionScope, out) {
  if (node.params) node.params.forEach((p) => collectPatternIds(p, out));
  if (node.param) collectPatternIds(node.param, out);
  const loopDecl = node.init?.type === 'VariableDeclaration' ? node.init : (node.left?.type === 'VariableDeclaration' ? node.left : null);
  if (loopDecl) loopDecl.declarations.forEach((d) => collectPatternIds(d.id, out));
  const stmts = node.type === 'BlockStatement' ? node.body : (node.body?.type === 'BlockStatement' ? node.body.body : []);
  collectBlockDecls(stmts, isFunctionScope, out);
}

function isShadowedInAncestors(name, ancestors) {
  for (let i = ancestors.length - 2; i >= 1; i -= 1) {
    const a = ancestors[i];
    const isFn = a.type === 'FunctionDeclaration' || a.type === 'FunctionExpression' || a.type === 'ArrowFunctionExpression';
    if (!isFn && !['BlockStatement', 'CatchClause', 'ForStatement', 'ForInStatement', 'ForOfStatement'].includes(a.type)) continue;
    const decls = new Set();
    collectScopeDecls(a, isFn, decls);
    if (decls.has(name)) return true;
  }
  return false;
}

function auditDateHomeAst(ast, rel, allowedModNode, errors) {
  const mutatedTop = new Set();
  let badExport = false;
  const markWriteTarget = (target, ancestors) => {
    const ids = new Set();
    collectPatternIds(target, ids);
    ids.forEach((id) => { if (!isShadowedInAncestors(id, ancestors)) mutatedTop.add(id); });
  };
  walk.ancestor(ast, {
    AssignmentExpression(node, ancestors) { markWriteTarget(node.left, ancestors); },
    UpdateExpression(node, ancestors) { markWriteTarget(node.argument, ancestors); },
    ForInStatement(node, ancestors) { if (node.left.type !== 'VariableDeclaration') markWriteTarget(node.left, ancestors); },
    ForOfStatement(node, ancestors) { if (node.left.type !== 'VariableDeclaration') markWriteTarget(node.left, ancestors); },
    Identifier(node, ancestors) {
      const parent = ancestors[ancestors.length - 2];
      if (badExport || isPropertyKeyRef(node, parent)) return;
      if (node.name === 'exports' || (node.name === 'module' && node !== allowedModNode && !isReadOnlyMainCmp(node, parent))) {
        errors.push(`[date-arithmetic-home] ${rel}: unsupported dynamic export using "${node.name}" — use a single top-level module.exports = { ... }`);
        badExport = true;
      }
    },
  });
  return { mutatedTop, badExport };
}

function collectCallableDateBindings(body, mutatedTop) {
  const fns = new Set();
  for (const s of body) {
    if (s.type === 'FunctionDeclaration' && s.id && !mutatedTop.has(s.id.name)) fns.add(s.id.name);
  }
  for (const s of body) {
    if (s.type !== 'VariableDeclaration' || s.kind !== 'const') continue;
    for (const d of s.declarations) {
      if (d.id.type !== 'Identifier' || !d.init) continue;
      if (d.init.type === 'FunctionExpression' || d.init.type === 'ArrowFunctionExpression'
        || (d.init.type === 'Identifier' && fns.has(d.init.name))) fns.add(d.id.name);
    }
  }
  return fns;
}

function readLiteralExportInfo(rhs, rel, callable, errors) {
  const exportMap = new Map();
  for (const prop of rhs.properties) {
    if (prop.type !== 'Property' || prop.kind !== 'init') { errors.push(`[date-arithmetic-home] ${rel}: unsupported spread or accessor in module.exports`); return { sinks: new Set(), nonFns: new Set() }; }
    const k = propKey(prop.key, prop.computed);
    if (!k) { errors.push(`[date-arithmetic-home] ${rel}: unsupported computed key in module.exports`); return { sinks: new Set(), nonFns: new Set() }; }
    const v = prop.value;
    const isFn = prop.method || v.type === 'FunctionExpression' || v.type === 'ArrowFunctionExpression' || (v.type === 'Identifier' && callable.has(v.name));
    exportMap.set(k, isFn);
  }
  const sinks = new Set();
  const nonFns = new Set();
  exportMap.forEach((isFn, k) => {
    if (isFn && /date|day/i.test(k)) sinks.add(k);
    else if (!isFn) nonFns.add(k);
  });
  return { sinks, nonFns };
}

function readDateHomeExports(rel, src, errors) {
  let ast;
  try { ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true }); } catch (err) {
    errors.push(`[date-arithmetic-home] failed to parse ${rel}: ${err.message}`);
    return { sinks: new Set(), nonFns: new Set() };
  }
  const exportsList = ast.body.filter((s) => s.type === 'ExpressionStatement' && s.expression.type === 'AssignmentExpression' && s.expression.operator === '=' && isModExports(s.expression.left)).map((s) => s.expression);
  const rhs = exportsList.length === 1 ? (isObjWrapper(exportsList[0].right) ? exportsList[0].right.arguments[0] : exportsList[0].right) : null;
  if (!rhs || rhs.type !== 'ObjectExpression') { errors.push(`[date-arithmetic-home] ${rel}: unsupported export form — use a single top-level module.exports = { ... } literal`); return { sinks: new Set(), nonFns: new Set() }; }
  const { mutatedTop, badExport } = auditDateHomeAst(ast, rel, exportsList[0].left.object, errors);
  return badExport ? { sinks: new Set(), nonFns: new Set() } : readLiteralExportInfo(rhs, rel, collectCallableDateBindings(ast.body, mutatedTop), errors);
}

function compareExportSet(found, expected, label, errors) {
  for (const name of found) {
    if (!expected.has(name)) errors.push(`[date-arithmetic-home] unexpected ${label} "${name}" — update scripts/lib/static-ratchet-matchers.js`);
  }
  for (const name of expected) {
    if (!found.has(name)) errors.push(`[date-arithmetic-home] missing ${label} "${name}" from committed date helpers`);
  }
}

function verifyCommittedDateHomes(blobs, errors) {
  const foundSinks = new Set();
  const foundNonFns = new Set();
  for (const rel of DATE_HOME_RELS) {
    const src = blobs.get(rel);
    if (src == null) continue;
    const { sinks, nonFns } = readDateHomeExports(rel, src, errors);
    for (const reqName of REQUIRED_DATE_EXPORTS[rel] || []) {
      if (!sinks.has(reqName)) errors.push(`[date-arithmetic-home] ${rel}: missing required export ${reqName}`);
    }
    sinks.forEach((s) => foundSinks.add(s));
    nonFns.forEach((n) => foundNonFns.add(n));
  }
  if (errors.length === 0) {
    compareExportSet(foundSinks, new Set(DATE_SINK_NAMES), 'date helper export', errors);
    compareExportSet(foundNonFns, DATE_NON_FN_EXPORTS, 'non-function export', errors);
  }
  return buildDateRules([...new Set([...DATE_SINK_NAMES, ...foundSinks])]);
}

function parseNameStatusZ(raw) {
  const parts = String(raw || '').split('\0').filter(Boolean);
  const out = [];
  for (let i = 0; i < parts.length;) {
    const status = parts[i++];
    const isRenameOrCopy = status.startsWith('R') || status.startsWith('C');
    out.push({ status, oldPath: parts[i], newPath: isRenameOrCopy ? parts[i + 1] : parts[i] });
    i += isRenameOrCopy ? 2 : 1;
  }
  return out;
}

function checkCompatShims(blobs, files) {
  const out = [];
  const baseline = requireBaseline(blobs, COMPAT_BASELINE, 'internal-compat-shim', out);
  if (!baseline) return out;
  if (!isPlainObj(baseline.counts)) return [`[internal-compat-shim] invalid baseline ${COMPAT_BASELINE}: missing counts object`];
  const byFile = {};
  for (const rel of files) {
    const src = isCompatSource(rel) ? blobs.get(rel) : null;
    const hits = src != null ? scanSource(src, rel) : [];
    if (hits.length > 0) byFile[rel] = hits;
  }
  return compareAgainstBaseline(byFile, baseline).map(
    (r) => `[internal-compat-shim] ${r.file}: ${r.count} > ${r.cap} (${r.hits.map((h) => `L${h.line}:${h.kind}`).join(', ')})`,
  );
}

function checkAdminAlerts(blobs, files) {
  const out = [];
  const baseline = requireBaseline(blobs, ADMIN_ALERT_BASELINE, 'admin-alert-raw-callsite', out);
  if (!baseline) return out;
  for (const rel of files) {
    if (!isServerJs(rel, ADMIN_ALERT_SKIP_DIRS)) continue;
    const sub = rel.slice(7);
    const src = ADMIN_ALERT_EXCLUDED.has(sub) ? null : blobs.get(rel);
    if (src == null) continue;
    const n = countRawNotifyCalls(src);
    if (n > (baseline[sub] || 0)) out.push(`[admin-alert-raw-callsite] ${sub}: ${n} raw notifyAdmin( call(s), baseline ${baseline[sub] || 0} — use raiseAdminAlert`);
  }
  return out;
}

function checkRuleStaleEntries(ruleId, ruleMap, counts, out) {
  for (const [sub, cap] of Object.entries(ruleMap)) {
    const now = counts[sub] || 0;
    if (!(now > 0) || !(typeof cap === 'number' && cap > 0)) {
      out.push(`[date-arithmetic-home:${ruleId}] ${sub}: stale or invalid baseline entry (baseline ${cap}, now ${now}) — remove from ${DATE_BASELINE}`);
    }
  }
}

function checkDateFileRules(sub, lines, baseline, dateRules, countsByRule, checkAll, out) {
  for (const rule of dateRules) {
    const ruleMap = isPlainObj(baseline[rule.id]) ? baseline[rule.id] : {};
    const n = countDateRuleLines(rule, sub, lines);
    if (n > 0) countsByRule[rule.id][sub] = n;
    const validCap = typeof ruleMap[sub] === 'number' && ruleMap[sub] > 0;
    const cap = validCap ? ruleMap[sub] : 0;
    if (n > cap) out.push(`[date-arithmetic-home:${rule.id}] ${sub}: ${n} (baseline ${cap}) — ${rule.use}`);
    else if (!checkAll && hasOwn(ruleMap, sub) && (n === 0 || !validCap)) {
      out.push(`[date-arithmetic-home:${rule.id}] ${sub}: count dropped to 0 or invalid cap — update ${DATE_BASELINE}`);
    }
  }
}

function checkDateArithmetic(blobs, files, deletedFiles, checkAll, dateHomeChanged) {
  const out = [];
  for (const rel of DATE_HOME_RELS) {
    if (blobs.get(rel) == null) out.push(`[date-arithmetic-home] missing home file ${rel}`);
  }
  const dateRules = dateHomeChanged ? verifyCommittedDateHomes(blobs, out) : DATE_RULES;
  const baseline = requireBaseline(blobs, DATE_BASELINE, 'date-arithmetic-home', out);
  if (!baseline) return out;
  const known = new Set(dateRules.map((r) => r.id));
  for (const id of Object.keys(baseline)) {
    if (!known.has(id)) out.push(`[date-arithmetic-home] unknown rule "${id}" in ${DATE_BASELINE}`);
    else if (!isPlainObj(baseline[id])) out.push(`[date-arithmetic-home:${id}] baseline entry in ${DATE_BASELINE} must be an object`);
  }
  const homeSet = new Set(DATE_HOMES);
  const countsByRule = Object.fromEntries(dateRules.map((r) => [r.id, {}]));
  for (const rel of files) {
    if (!isServerJs(rel, DATE_SKIP_DIRS)) continue;
    const sub = rel.slice(7);
    const src = homeSet.has(sub) ? null : blobs.get(rel);
    if (src != null) checkDateFileRules(sub, stripDateComments(src), baseline, dateRules, countsByRule, checkAll, out);
  }
  if (checkAll) {
    dateRules.forEach((r) => checkRuleStaleEntries(r.id, isPlainObj(baseline[r.id]) ? baseline[r.id] : {}, countsByRule[r.id], out));
    return out;
  }
  for (const rel of deletedFiles) {
    if (!rel.startsWith('server/')) continue;
    const sub = rel.slice(7);
    dateRules.forEach((r) => {
      if (isPlainObj(baseline[r.id]) && hasOwn(baseline[r.id], sub)) out.push(`[date-arithmetic-home:${r.id}] ${sub}: deleted file still listed in ${DATE_BASELINE}`);
    });
  }
  return out;
}

function classifyDiffEntries(entries) {
  const changedFiles = [];
  const deletedFiles = [];
  let needFullScan = false;
  let dateHomeChanged = false;
  for (const e of entries) {
    if (FULL_SCAN_TRIGGERS.has(e.oldPath) || FULL_SCAN_TRIGGERS.has(e.newPath)) needFullScan = true;
    if (DATE_EXPORT_TRIGGERS.has(e.oldPath) || DATE_EXPORT_TRIGGERS.has(e.newPath)) dateHomeChanged = true;
    if (e.status === 'D') deletedFiles.push(e.oldPath);
    else {
      if (e.status.startsWith('R') && e.oldPath !== e.newPath) deletedFiles.push(e.oldPath);
      changedFiles.push(e.newPath);
    }
  }
  return { changedFiles: [...new Set(changedFiles)], deletedFiles, needFullScan, dateHomeChanged };
}

function checkMatcherParity(blobs, deletedFiles, head) {
  const deletedSet = new Set(deletedFiles);
  const out = [];
  for (const rel of MATCHER_FILES) {
    const committed = blobs.get(rel);
    if (committed == null) {
      if (deletedSet.has(rel)) out.push(`[static-ratchets] required matcher ${rel} was deleted in ${head.slice(0, 9)}`);
      continue;
    }
    if (normalizeLf(committed) !== LOADED_MATCHER_TEXT.get(rel)) {
      out.push(`[static-ratchets] loaded ${rel} differs from committed ${head.slice(0, 9)} — commit/stash matcher edits or check out the pushed branch`);
    }
  }
  return out;
}

function runStaticRatchets({ cwd, base, head }) {
  let mergeBase;
  try { mergeBase = gitStrict(cwd, ['merge-base', base, head]).trim(); } catch (err) {
    return { ok: false, skipped: false, failures: [`[static-ratchets] cannot establish git merge-base between ${base} and ${head}: ${(err.stderr && String(err.stderr).trim()) || err.message}`] };
  }
  if (!mergeBase) return { ok: false, skipped: false, failures: [`[static-ratchets] empty git merge-base between ${base} and ${head}`] };
  const entries = parseNameStatusZ(gitStrict(cwd, ['diff', '-z', '--name-status', '--diff-filter=AMDRTC', mergeBase, head]));
  if (entries.length === 0) return { ok: true, skipped: false, failures: [] };
  const { changedFiles, deletedFiles, needFullScan, dateHomeChanged } = classifyDiffEntries(entries);
  const rawTargets = needFullScan ? gitStrict(cwd, ['ls-tree', '-r', '-z', '--name-only', head, '--', 'server', 'client/src']).split('\0').filter(Boolean) : changedFiles;
  const targetFiles = rawTargets.filter((rel) => isCompatSource(rel) || isServerJs(rel, ADMIN_ALERT_SKIP_DIRS));
  if (!needFullScan && deletedFiles.length === 0 && targetFiles.length === 0) return { ok: true, skipped: false, failures: [] };
  const blobs = batchReadBlobs(cwd, head, [...MATCHER_FILES, ...ALL_BASELINES, ...DATE_HOME_RELS, ...targetFiles]);
  const matcherErrors = checkMatcherParity(blobs, deletedFiles, head);
  if (matcherErrors.length > 0) return { ok: false, skipped: false, failures: matcherErrors };
  const failures = [
    ...checkCompatShims(blobs, targetFiles),
    ...checkAdminAlerts(blobs, targetFiles),
    ...checkDateArithmetic(blobs, targetFiles, deletedFiles, needFullScan, dateHomeChanged),
  ];
  return { ok: failures.length === 0, skipped: false, failures };
}

function parseArgs(argv) {
  const opts = { base: 'origin/main', head: 'HEAD', cwd: path.resolve(__dirname, '..') };
  const keys = { '--base': 'base', '--head': 'head', '--cwd': 'cwd' };
  for (let i = 0; i < argv.length; i += 1) {
    const [flag, eqVal] = argv[i].split(/=(.*)/s);
    const key = keys[flag];
    if (!key) throw new Error(`unknown argument: ${argv[i]}`);
    const val = eqVal !== undefined ? eqVal : argv[++i];
    if (val === undefined) throw new Error(`missing value for ${flag}`);
    opts[key] = key === 'cwd' ? path.resolve(val) : val;
  }
  return opts;
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (e) { console.error(`[static-ratchets] ${e.message}`); return 1; }
  const res = runStaticRatchets(opts);
  if (!res.ok) {
    console.error('[static-ratchets] BLOCKED — static ratchet violation(s) in pushed commit:');
    res.failures.forEach((msg) => console.error(`  • ${msg}`));
    console.error('[static-ratchets] Fix before pushing so CI does not fail 7 minutes later (bypass: SKIP_STATIC_RATCHETS=1).');
    return 1;
  }
  return 0;
}

if (require.main === module) process.exit(main());
module.exports = { runStaticRatchets };
