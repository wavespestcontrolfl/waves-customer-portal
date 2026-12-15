#!/usr/bin/env node
'use strict';
/**
 * Fast plain-Node pre-push static ratchet check (~0.1s incremental, no Jest/jest-slot wait).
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
  ADMIN_ALERT_SKIP_DIRS,
  ADMIN_ALERT_EXCLUDED,
  countRawNotifyCalls,
  DATE_SKIP_DIRS,
  DATE_HOMES,
  REQUIRED_DATE_EXPORTS,
  stripDateComments,
  buildDateRules,
  countDateRuleLines,
} = require('./lib/static-ratchet-matchers');

const COMPAT_BASELINE = 'scripts/compat-shim-baseline.json';
const ADMIN_ALERT_BASELINE = 'server/tests/fixtures/admin-alert-raw-callsites.json';
const DATE_BASELINE = 'server/tests/fixtures/date-arithmetic-homes.json';
const ALL_BASELINES = new Set([COMPAT_BASELINE, ADMIN_ALERT_BASELINE, DATE_BASELINE]);

const MATCHER_FILES = ['scripts/lib/compat-shim-scan.js', 'scripts/lib/static-ratchet-matchers.js'];
const LOADED_MATCHER_TEXT = new Map(
  MATCHER_FILES.map((rel) => [rel, fs.readFileSync(path.resolve(__dirname, '..', rel), 'utf8')]),
);
const DATE_HOME_RELS = new Set(DATE_HOMES.map((h) => `server/${h}`));
const FULL_SCAN_TRIGGERS = new Set([
  ...ALL_BASELINES,
  ...DATE_HOME_RELS,
  ...MATCHER_FILES,
  'scripts/check-static-ratchets.js',
  'server/tests/internal-compat-shim-ratchet.test.js',
  'server/tests/admin-alert-raw-callsite-ratchet.test.js',
  'server/tests/date-arithmetic-home-ratchet.test.js',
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
  const buf = execFileSync('git', ['cat-file', '--batch', '-Z'], {
    cwd,
    input: `${unique.map((r) => `${headRef}:${r}`).join('\0')}\0`,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: CLEAN_GIT_ENV,
  });
  let offset = 0;
  for (const rel of unique) {
    const nul = buf.indexOf(0, offset);
    if (nul < 0) throw new Error(`truncated git cat-file header for ${rel}`);
    const header = buf.toString('utf8', offset, nul);
    offset = nul + 1;
    if (header.endsWith(' missing')) { map.set(rel, null); continue; }
    const parts = header.split(' ');
    const size = parts.length === 3 && /^\d+$/.test(parts[2]) ? Number.parseInt(parts[2], 10) : -1;
    if (size < 0 || offset + size >= buf.length || buf[offset + size] !== 0) {
      throw new Error(`malformed git cat-file body for ${rel}`);
    }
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
const reqSpec = (n) => (n?.type === 'CallExpression' && n.callee?.name === 'require' && n.arguments.length === 1 && n.arguments[0]?.type === 'Literal' && typeof n.arguments[0].value === 'string' ? n.arguments[0].value : null);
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

function returnsOnlyConstValue(fnDecl) {
  const returns = [];
  walk.simple(fnDecl.body, { ReturnStatement(node) { returns.push(node.argument); } });
  return returns.length > 0 && returns.every((arg) => arg && (arg.type === 'Literal' || arg.type === 'TemplateLiteral'));
}

function isProvableConstExpr(node, safeConsts, constReturnFns) {
  if (!node) return false;
  if (node.type === 'Literal' || node.type === 'TemplateLiteral') return true;
  if (node.type === 'Identifier') return safeConsts.has(node.name);
  if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && constReturnFns.has(node.callee.name)) return true;
  const spec = reqSpec(node);
  return Boolean(spec && spec.endsWith('.json'));
}

function collectTopBindings(body) {
  const fns = new Set();
  const constReturnFns = new Set();
  const safeConsts = new Set();
  for (const s of body) {
    if (s.type !== 'FunctionDeclaration' || !s.id) continue;
    fns.add(s.id.name);
    if (returnsOnlyConstValue(s)) constReturnFns.add(s.id.name);
  }
  for (const s of body) {
    if (s.type !== 'VariableDeclaration') continue;
    for (const d of s.declarations) {
      if (d.id.type !== 'Identifier' || !d.init) continue;
      if (d.init.type === 'FunctionExpression' || d.init.type === 'ArrowFunctionExpression' || (d.init.type === 'Identifier' && fns.has(d.init.name))) {
        fns.add(d.id.name);
      } else if (isProvableConstExpr(d.init, safeConsts, constReturnFns)) {
        safeConsts.add(d.id.name);
      }
    }
  }
  return { fns, safeConsts };
}

function auditModuleAst(ast, rel, allowedModNode, errors) {
  const mutated = new Set();
  let badExport = false;
  walk.ancestor(ast, {
    AssignmentExpression(node) { if (node.left.type === 'Identifier') mutated.add(node.left.name); },
    Identifier(node, ancestors) {
      const parent = ancestors[ancestors.length - 2];
      if (badExport || isPropertyKeyRef(node, parent)) return;
      if (node.name === 'exports') {
        errors.push(`[date-arithmetic-home] ${rel}: unsupported dynamic export using "exports" — use a single top-level module.exports = { ... }`);
        badExport = true;
      } else if (node.name === 'module' && node !== allowedModNode && !isReadOnlyMainCmp(node, parent)) {
        errors.push(`[date-arithmetic-home] ${rel}: unsupported dynamic export using "module" — use a single top-level module.exports = { ... }`);
        badExport = true;
      }
    },
  });
  return { mutated, badExport };
}

function classifyLiteralExportValue(prop, k, rel, bindings, mutated, errors) {
  const val = prop.value;
  if (prop.method || val.type === 'FunctionExpression' || val.type === 'ArrowFunctionExpression') return true;
  if (val.type === 'Identifier' && bindings.fns.has(val.name) && !mutated.has(val.name)) return true;
  const isProvableConst = val.type === 'Literal' || val.type === 'TemplateLiteral'
    || (val.type === 'Identifier' && bindings.safeConsts.has(val.name) && !mutated.has(val.name));
  if (/date|day/i.test(k) && !isProvableConst) {
    errors.push(`[date-arithmetic-home] ${rel}: cannot statically verify dynamic or non-constant date/day export "${k}"`);
  }
  return false;
}

function readLiteralExportMap(objExpr, rel, bindings, mutated, errors) {
  const exportMap = new Map();
  for (const prop of objExpr.properties) {
    if (prop.type !== 'Property') {
      errors.push(`[date-arithmetic-home] ${rel}: unsupported spread in module.exports — list exports explicitly`);
      return new Map();
    }
    const k = propKey(prop.key, prop.computed);
    if (!k) {
      errors.push(`[date-arithmetic-home] ${rel}: unsupported computed key in module.exports`);
      return new Map();
    }
    if (prop.kind !== 'init') {
      errors.push(`[date-arithmetic-home] ${rel}: unsupported accessor "${k}" in module.exports`);
      return new Map();
    }
    exportMap.set(k, classifyLiteralExportValue(prop, k, rel, bindings, mutated, errors));
  }
  return exportMap;
}

function extractExportedFunctions(ctx, rel) {
  if (ctx.cache.has(rel)) return ctx.cache.get(rel);
  const src = ctx.blobs.get(rel);
  if (src == null) return null;
  let ast;
  try { ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true }); } catch (err) {
    ctx.errors.push(`[date-arithmetic-home] failed to parse ${rel}: ${err.message}`);
    ctx.cache.set(rel, new Set());
    return ctx.cache.get(rel);
  }
  const exportAssignments = ast.body
    .filter((s) => s.type === 'ExpressionStatement' && s.expression.type === 'AssignmentExpression' && s.expression.operator === '=' && isModExports(s.expression.left))
    .map((s) => s.expression);
  const rhs = exportAssignments.length === 1 ? (isObjWrapper(exportAssignments[0].right) ? exportAssignments[0].right.arguments[0] : exportAssignments[0].right) : null;
  if (!rhs || rhs.type !== 'ObjectExpression') {
    ctx.errors.push(`[date-arithmetic-home] ${rel}: unsupported export form — use a single top-level module.exports = { ... } literal`);
    ctx.cache.set(rel, new Set());
    return ctx.cache.get(rel);
  }
  const bindings = collectTopBindings(ast.body);
  const { mutated, badExport } = auditModuleAst(ast, rel, exportAssignments[0].left.object, ctx.errors);
  const exportMap = badExport ? new Map() : readLiteralExportMap(rhs, rel, bindings, mutated, ctx.errors);
  const out = new Set();
  exportMap.forEach((isFn, k) => { if (isFn) out.add(k); });
  ctx.cache.set(rel, out);
  return out;
}

function resolveDateRules(blobs) {
  const ctx = { blobs, cache: new Map(), errors: [] };
  const sinkSet = new Set();
  for (const home of DATE_HOMES) {
    const rel = `server/${home}`;
    const fns = extractExportedFunctions(ctx, rel);
    if (!fns) { ctx.errors.push(`[date-arithmetic-home] missing home file ${rel}`); continue; }
    for (const reqName of REQUIRED_DATE_EXPORTS[home] || []) {
      if (!fns.has(reqName)) ctx.errors.push(`[date-arithmetic-home] ${rel}: missing required export ${reqName}`);
    }
    fns.forEach((name) => { if (/date|day/i.test(name)) sinkSet.add(name); });
  }
  return { rules: buildDateRules([...sinkSet]), errors: ctx.errors };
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

function checkDateArithmetic(blobs, files, deletedFiles, dateRules, checkAll) {
  const out = [];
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
  for (const e of entries) {
    if (FULL_SCAN_TRIGGERS.has(e.oldPath) || FULL_SCAN_TRIGGERS.has(e.newPath)) needFullScan = true;
    if (e.status === 'D') deletedFiles.push(e.oldPath);
    else {
      if (e.status.startsWith('R') && e.oldPath !== e.newPath) deletedFiles.push(e.oldPath);
      changedFiles.push(e.newPath);
    }
  }
  return { changedFiles: [...new Set(changedFiles)], deletedFiles, needFullScan };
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
    if (committed !== LOADED_MATCHER_TEXT.get(rel)) {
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
  const { changedFiles, deletedFiles, needFullScan } = classifyDiffEntries(entries);
  const rawTargets = needFullScan ? gitStrict(cwd, ['ls-tree', '-r', '-z', '--name-only', head, '--', 'server', 'client/src']).split('\0').filter(Boolean) : changedFiles;
  const targetFiles = rawTargets.filter((rel) => isCompatSource(rel) || isServerJs(rel, ADMIN_ALERT_SKIP_DIRS));
  if (!needFullScan && deletedFiles.length === 0 && targetFiles.length === 0) return { ok: true, skipped: false, failures: [] };
  const blobs = batchReadBlobs(cwd, head, [...MATCHER_FILES, ...ALL_BASELINES, ...DATE_HOME_RELS, ...targetFiles]);
  const matcherErrors = checkMatcherParity(blobs, deletedFiles, head);
  if (matcherErrors.length > 0) return { ok: false, skipped: false, failures: matcherErrors };
  const { rules: dateRules, errors: dateRuleErrors } = resolveDateRules(blobs);
  const failures = [
    ...dateRuleErrors,
    ...checkCompatShims(blobs, targetFiles),
    ...checkAdminAlerts(blobs, targetFiles),
    ...checkDateArithmetic(blobs, targetFiles, deletedFiles, dateRules, needFullScan),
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
module.exports = { runStaticRatchets, extractExportedFunctions };
