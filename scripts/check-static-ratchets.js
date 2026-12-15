#!/usr/bin/env node
'use strict';
/**
 * Fast plain-Node pre-push static ratchet check (~0.1s, no Jest/jest-slot wait).
 * Enforces all 5 repo-wide source-scan ratchets against committed blobs at `--head`:
 * internal-compat-shim, admin-alert-raw-callsite, billing-rule-home,
 * date-arithmetic-home, and invoice-amount-owed.
 */
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const acorn = require('acorn');
const { isExcludedSource, scanSource, compareAgainstBaseline } = require('./lib/compat-shim-scan');

const COMPAT_BASELINE = 'scripts/compat-shim-baseline.json';
const ADMIN_ALERT_BASELINE = 'server/tests/fixtures/admin-alert-raw-callsites.json';
const BILLING_BASELINE = 'server/tests/fixtures/billing-rule-homes.json';
const DATE_BASELINE = 'server/tests/fixtures/date-arithmetic-homes.json';
const INVOICE_BASELINE = 'server/tests/fixtures/credit-applied-not-owed-sites.json';
const ALL_BASELINES = new Set([COMPAT_BASELINE, ADMIN_ALERT_BASELINE, BILLING_BASELINE, DATE_BASELINE, INVOICE_BASELINE]);

const ADMIN_SKIP_DIRS = new Set(['node_modules', 'tests', '__tests__', 'migrations', 'coverage', 'dist']);
const ADMIN_EXCLUDED = new Set(['services/notification-service.js', 'services/admin-alert-compose.js']);
const RAW_NOTIFY_RE = /\bnotifyAdmin\s*\(/g;

const BILLING_SKIP_DIRS = new Set([...ADMIN_SKIP_DIRS, '__mocks__', 'fixtures', 'contract-tests', 'seeds']);
const BILLING_HELPER_HOMES = {
  dateOnlyString: 'utils/date-only.js', completionInvoiceAmount: 'services/billing-lane.js',
  membershipDuesCoverVisit: 'services/billing-lane.js', siblingInvoiceCoverageVerdict: 'services/billing-lane.js',
  applyOpenSelfPayPredicates: 'services/open-balance.js', resolveForInvoice: 'services/payer.js', computeChargeAmount: 'services/stripe-pricing.js',
};
const BILLING_HELPER_DEF = new RegExp(`(?:\\bfunction\\s+|\\b(?:const|let|var)\\s+)(${Object.keys(BILLING_HELPER_HOMES).join('|')})\\b(?!\\s*=\\s*require)`, 'g');
const BILLING_RULES = [
  { id: 'combined-invoice-coverage', re: /\bfirst_application_invoice_id\b/g, homes: ['services/billing-lane.js', 'services/estimate-converter.js', 'services/estimate-first-application-invoice.js', 'services/first-application-sibling-split.js'], use: 'Use siblingInvoiceCoverageVerdict (server/services/billing-lane.js).' },
  { id: 'payer-withdrawn-stamp', re: /(?:['"`]|\/\^)payer_billed:/g, homes: ['services/invoice-helpers.js', 'services/open-balance.js', 'services/visit-completion-packets.js', 'services/visit-linked-invoice-withdrawal.js'], use: 'Use applyOpenSelfPayPredicates / invoiceWithdrawnFromCustomer.' },
  { id: 'pg-date-string-slice', re: /\bString\([^()]*(?:\([^()]*\))?[^()]*\)\.slice\(\s*0\s*,\s*10\s*\)/g, homes: ['utils/date-only.js', 'utils/datetime-et.js'], use: 'Use dateOnlyString (server/utils/date-only.js).' },
  { id: 'home-helper-copy', countLine: (rel, line) => [...line.matchAll(BILLING_HELPER_DEF)].filter((m) => BILLING_HELPER_HOMES[m[1]] !== rel).length, homes: [], use: 'Import the shared billing/date helper from its home module.' },
];

const BILLING_HOME_RELS = [...new Set([...BILLING_RULES.flatMap((r) => r.homes), ...Object.values(BILLING_HELPER_HOMES)].map((h) => `server/${h}`))];

const DATE_HOMES = ['utils/datetime-et.js', 'utils/staff-time-work-date.js', 'utils/date-only.js'];
const DATE_HOME_RELS = new Set(DATE_HOMES.map((h) => `server/${h}`));
const INVOICE_REQUIRED_READERS = [
  'server/services/invoice-helpers.js', 'server/services/open-balance.js', 'server/routes/billing-v2.js',
  'server/routes/admin-customers.js', 'server/services/intelligence-bar/dashboard-tools.js', 'server/services/intelligence-bar/tax-tools.js',
];
const FULL_SCAN_TRIGGERS = new Set([...ALL_BASELINES, ...DATE_HOME_RELS, 'scripts/lib/compat-shim-scan.js']);
const REQUIRED_DATE_EXPORTS = {
  'server/utils/datetime-et.js': ['addETDays', 'etDateString', 'formatETDate', 'etCalendarDaysUntil', 'validCalendarDate'],
  'server/utils/date-only.js': ['dateOnlyString', 'validDateOnly'],
  'server/utils/staff-time-work-date.js': ['addStaffWorkDays', 'staffWorkDate'],
};
const ONE_DAY_MS = '(?:86400000|86_400_000|864e5|8\\.64e7|24 *\\* *60 *\\* *60 *\\* *1000|60 *\\* *60 *\\* *24 *\\* *1000|1000 *\\* *60 *\\* *60 *\\* *24|60 *\\* *24 *\\* *60 *\\* *1000|24 *\\* *3600 *\\* *1000|3600 *\\* *24 *\\* *1000|1000 *\\* *3600 *\\* *24|86400 *\\* *1000|1000 *\\* *86400)';
const ANY_DAY_MS = new RegExp(`(?<![\\w.])${ONE_DAY_MS}(?![\\w.])`, 'g');
const DAY_MS_NAME = /\b(?:(?:[A-Z][A-Z0-9_]*_)?DAY_?(?:MS|MILLIS|MILLISECONDS)|(?:MS|MILLIS)_(?:PER|IN)_DAY|ONE_DAY\w*|dayMs|DAY_IN_MS)\b\b/g;
const DAY_STEP = '(?:add|plus)(?:[A-Z]\\w*)?Days(?:[A-Z]\\w*)?';
const ADD_DAYS_DEF = new RegExp([
  `\\bfunction\\s+(${DAY_STEP})\\b`, `\\b(?:const|let|var)\\s+(${DAY_STEP})\\b(?!\\s*=\\s*require)`,
  `\\.(${DAY_STEP})\\s*=\\s*(?:async\\s+)?(?:function\\b|\\(|\\w+\\s*=>)`,
  `^\\s*(${DAY_STEP})\\s*:\\s*(?:async\\s+)?(?:function\\b|\\(|\\w+\\s*=>)`, `^\\s*(?:async\\s+)?(${DAY_STEP})\\s*\\([^)]*\\)\\s*\\{`,
].join('|'), 'g');
const DATE_ONLY_RE = /\/\^\(?(?:\\d|\[0-9\])\{4\}\)?-\(?(?:\\d|\[0-9\])\{2\}\)?-\(?(?:\\d|\[0-9\])\{2\}\)?\$?\/[a-z]*|RegExp\(\s*['"`]\^\(?(?:\\\\d|\[0-9\])\{4\}\)?-\(?(?:\\\\d|\[0-9\])\{2\}\)?-\(?(?:\\\\d|\[0-9\])\{2\}\)?\$?['"`]/g;

const INVOICE_SKIP_DIRS = new Set([...ADMIN_SKIP_DIRS, 'fixtures']);
const SOURCE_EXT = /\.(?:js|jsx|mjs|cjs)$/;
const TEST_FILE = /\.(?:test|spec)\./;
const CLEAN_GIT_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
const GIT_OPTS = { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], env: CLEAN_GIT_ENV };

const gitStrict = (cwd, args) => execFileSync('git', args, { cwd, ...GIT_OPTS });
const gitProbe = (cwd, args) => { try { return gitStrict(cwd, args); } catch { return null; } };
const hasSkipDir = (rel, skipDirs) => rel.split('/').slice(0, -1).some((p) => skipDirs.has(p));
const isPlainObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const simpleCodeLines = (src) => src.split('\n').filter((line) => !/^\s*(?:\/\/|\/?\*)/.test(line));
const countRule = (rule, rel, lines) => lines.reduce((sum, l) => sum + (rule.countLine ? rule.countLine(rel, l) : (l.match(rule.re) || []).length), 0);

function batchReadBlobs(cwd, headRef, relPaths) {
  const unique = [...new Set(relPaths.filter(Boolean))];
  const map = new Map();
  if (unique.length === 0) return map;
  const buf = execFileSync('git', ['cat-file', '--batch'], {
    cwd, input: `${unique.map((rel) => `${headRef}:${rel}`).join('\n')}\n`, maxBuffer: 256 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'], env: CLEAN_GIT_ENV,
  });
  let offset = 0;
  for (const rel of unique) {
    const nl = buf.indexOf(10, offset);
    if (nl < 0) break;
    const header = buf.toString('utf8', offset, nl);
    offset = nl + 1;
    if (header.endsWith(' missing')) { map.set(rel, null); continue; }
    const [, type, sizeText] = header.split(' ');
    const size = Number.parseInt(sizeText, 10);
    map.set(rel, type === 'blob' ? buf.toString('utf8', offset, offset + size) : null);
    offset += size + 1;
  }
  return map;
}

function tryParseJsonObj(text) {
  if (text == null) return { ok: false, reason: 'missing' };
  try {
    const parsed = JSON.parse(text);
    return isPlainObj(parsed) ? { ok: true, value: parsed } : { ok: false, reason: 'not a JSON object' };
  } catch (err) { return { ok: false, reason: err.message }; }
}

function requireBaseline(blobs, rel, label, out) {
  const res = tryParseJsonObj(blobs.get(rel));
  if (res.ok) return res.value;
  out.push(`[${label}] missing or invalid baseline ${rel} (${res.reason})`);
  return null;
}

function isServerJs(rel, skipDirs) {
  if (!rel.startsWith('server/')) return false;
  const sub = rel.slice(7);
  const base = path.posix.basename(sub);
  return base.endsWith('.js') && !base.includes('.test.') && !hasSkipDir(sub, skipDirs);
}

function isInvoiceSource(rel) {
  const sub = rel.startsWith('server/') ? rel.slice(7) : (rel.startsWith('client/src/') ? rel.slice(11) : null);
  if (!sub) return false;
  const base = path.posix.basename(sub);
  return SOURCE_EXT.test(base) && !TEST_FILE.test(base) && !hasSkipDir(sub, INVOICE_SKIP_DIRS);
}

function isCompatSource(rel) {
  if (!rel.startsWith('server/') && !rel.startsWith('client/src/')) return false;
  return !rel.split('/').some((p) => p === 'node_modules' || p.startsWith('.')) && !isExcludedSource(rel);
}

function stripComments(src) {
  const out = [];
  let inBlock = false;
  for (const raw of src.split('\n')) {
    let line = raw;
    if (inBlock) {
      const end = line.indexOf('*/');
      if (end < 0) continue;
      line = line.slice(end + 2);
      inBlock = false;
    }
    line = line.replace(/\/\*.*?\*\//g, ' ');
    if (/^\s*\/\*/.test(line)) { inBlock = true; continue; }
    if (/^\s*\/\//.test(line)) continue;
    out.push(line.replace(/\s\/\/\s.*$/, ''));
  }
  return out;
}

const propKey = (n, computed) => (!computed && n?.type === 'Identifier' ? n.name : (n?.type === 'Literal' ? String(n.value) : null));
const reqSpec = (n) => (n?.type === 'CallExpression' && n.callee?.name === 'require' && n.arguments.length === 1 && n.arguments[0]?.type === 'Literal' && typeof n.arguments[0].value === 'string' ? n.arguments[0].value : null);
const isModExports = (n) => Boolean(n?.type === 'MemberExpression' && !n.computed && n.object?.name === 'module' && n.property?.name === 'exports');
const isExportsObj = (n) => isModExports(n) || (n?.type === 'Identifier' && n.name === 'exports');
const isObjMethodCall = (n, method) => Boolean(n?.type === 'CallExpression' && n.callee?.type === 'MemberExpression' && !n.callee.computed && n.callee.object?.name === 'Object' && n.callee.property?.name === method);
const unwrapObj = (n) => (n?.arguments?.length === 1 && (isObjMethodCall(n, 'freeze') || isObjMethodCall(n, 'seal')) ? n.arguments[0] : n);

function isFnValue(node, st) {
  if (!node) return false;
  if (node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') return true;
  if (node.type === 'Identifier') return st.fns.has(node.name);
  if (node.type !== 'MemberExpression') return false;
  const prop = propKey(node.property, node.computed);
  if (!prop) return false;
  if (node.object.type === 'Identifier') return Boolean(st.objs.get(node.object.name)?.has(prop));
  const spec = reqSpec(node.object);
  return Boolean(spec && st.resolve(spec).has(prop));
}

function objFnKeys(rawNode, st) {
  const node = unwrapObj(rawNode);
  const spec = reqSpec(node);
  if (spec) return new Set(st.resolve(spec));
  if (node?.type === 'Identifier') return new Set(st.objs.get(node.name) || []);
  if (node?.type !== 'ObjectExpression') return new Set();
  const out = new Set();
  for (const prop of node.properties) {
    if (prop.type === 'SpreadElement') objFnKeys(prop.argument, st).forEach((k) => out.add(k));
    else if (prop.type === 'Property') {
      const k = propKey(prop.key, prop.computed);
      if (k && (prop.method || isFnValue(prop.value, st))) out.add(k);
    }
  }
  return out;
}

function recordDeclarator(decl, st) {
  if (!decl.init) return;
  if (decl.id.type === 'Identifier') {
    const spec = reqSpec(decl.init);
    if (spec) { st.objs.set(decl.id.name, st.resolve(spec)); return; }
    if (isFnValue(decl.init, st)) { st.fns.add(decl.id.name); return; }
    const keys = objFnKeys(decl.init, st);
    if (keys.size > 0) st.objs.set(decl.id.name, keys);
    return;
  }
  if (decl.id.type !== 'ObjectPattern') return;
  const srcFns = objFnKeys(decl.init, st);
  for (const prop of decl.id.properties) {
    if (prop.type !== 'Property') continue;
    const k = propKey(prop.key, prop.computed);
    const target = prop.value.type === 'AssignmentPattern' ? prop.value.left : prop.value;
    if (k && target.type === 'Identifier' && srcFns.has(k)) st.fns.add(target.name);
  }
}

const setMembership = (set, key, add) => (add ? set.add(key) : set.delete(key));

function recordAssignment(expr, st) {
  if (isModExports(expr.left)) { st.exported = objFnKeys(expr.right, st); st.reassigned = true; return; }
  const targetsLiveExports = st.reassigned ? isModExports(expr.left.object) : isExportsObj(expr.left.object);
  if (expr.left.type === 'MemberExpression' && targetsLiveExports) {
    const k = propKey(expr.left.property, expr.left.computed);
    if (k) setMembership(st.exported, k, isFnValue(expr.right, st));
    return;
  }
  if (expr.left.type === 'Identifier') setMembership(st.fns, expr.left.name, isFnValue(expr.right, st));
}

function recordExportExpr(expr, st) {
  if (expr.type === 'AssignmentExpression' && expr.operator === '=') { recordAssignment(expr, st); return; }
  const target = expr.arguments?.[0];
  const targetsLiveExports = st.reassigned ? isModExports(target) : isExportsObj(target);
  if (isObjMethodCall(expr, 'assign') && expr.arguments.length >= 2 && targetsLiveExports) {
    for (const arg of expr.arguments.slice(1)) objFnKeys(arg, st).forEach((k) => st.exported.add(k));
  }
}

function recordEsmDeclaration(decl, st) {
  if (decl.type === 'FunctionDeclaration' && decl.id) { st.fns.add(decl.id.name); st.exported.add(decl.id.name); return; }
  if (decl.type !== 'VariableDeclaration') return;
  for (const d of decl.declarations) {
    recordDeclarator(d, st);
    if (d.id.type === 'Identifier' && st.fns.has(d.id.name)) st.exported.add(d.id.name);
  }
}

function recordEsmExport(stmt, st) {
  if (stmt.declaration) recordEsmDeclaration(stmt.declaration, st);
  for (const spec of stmt.specifiers || []) {
    if (spec.local.type === 'Identifier' && spec.exported.type === 'Identifier' && st.fns.has(spec.local.name)) {
      st.exported.add(spec.exported.name);
    }
  }
}

function parseJsAst(src) {
  try { return acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true }); } catch (scriptErr) {
    try { return acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true }); } catch { throw scriptErr; }
  }
}

function resolveRelativeExports(ctx, fromRel, spec) {
  if (!spec || !spec.startsWith('.')) return new Set();
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
  if (base === '..' || base.startsWith('../')) return new Set();
  const candidates = [base, `${base}.js`, `${base}.json`, `${base}/index.js`, `${base}/index.json`];
  const uncached = candidates.filter((c) => !ctx.blobs.has(c));
  if (uncached.length > 0) batchReadBlobs(ctx.cwd, ctx.head, uncached).forEach((v, k) => ctx.blobs.set(k, v));
  const hit = candidates.find((c) => ctx.blobs.get(c) != null);
  if (!hit || hit.endsWith('.json')) return new Set();
  return extractExportedFunctions(ctx, hit) || new Set();
}

function extractExportedFunctions(ctx, rel) {
  if (ctx.cache.has(rel)) return ctx.cache.get(rel);
  if (ctx.visiting.has(rel)) return new Set();
  const src = ctx.blobs.get(rel);
  if (src == null) return null;
  let ast;
  try { ast = parseJsAst(src); } catch (err) {
    ctx.errors.push(`[date-arithmetic-home] failed to parse ${rel}: ${err.message}`);
    ctx.cache.set(rel, new Set());
    return ctx.cache.get(rel);
  }
  ctx.visiting.add(rel);
  const st = { fns: new Set(), objs: new Map(), exported: new Set(), reassigned: false, resolve: (spec) => resolveRelativeExports(ctx, rel, spec) };
  for (const s of ast.body) { if (s.type === 'FunctionDeclaration' && s.id) st.fns.add(s.id.name); }
  for (const s of ast.body) {
    if (s.type === 'VariableDeclaration') s.declarations.forEach((d) => recordDeclarator(d, st));
    else if (s.type === 'ExpressionStatement') recordExportExpr(s.expression, st);
    else if (s.type === 'ExportNamedDeclaration') recordEsmExport(s, st);
  }
  ctx.visiting.delete(rel);
  ctx.cache.set(rel, st.exported);
  return st.exported;
}

function buildDateRules(cwd, head, blobs) {
  const ctx = { cwd, head, blobs, cache: new Map(), visiting: new Set(), errors: [] };
  const sinkSet = new Set();
  for (const home of DATE_HOMES) {
    const rel = `server/${home}`;
    const fns = extractExportedFunctions(ctx, rel);
    if (!fns) { ctx.errors.push(`[date-arithmetic-home] missing home file ${rel}`); continue; }
    for (const reqName of REQUIRED_DATE_EXPORTS[rel] || []) {
      if (!fns.has(reqName)) ctx.errors.push(`[date-arithmetic-home] ${rel}: missing required export ${reqName}`);
    }
    fns.forEach((name) => { if (/date|day/i.test(name)) sinkSet.add(name); });
  }
  const escapedSinks = [...sinkSet].map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const sinkPart = escapedSinks.length ? `\\b(?:${escapedSinks.join('|')})\\(|` : '';
  const daySinkRe = new RegExp(`${sinkPart}\\.toISOString\\(\\)\\s*\\.(?:slice|substring|split)\\(|\\.slice\\(\\s*0\\s*,\\s*10\\s*\\)`);
  return {
    errors: ctx.errors,
    rules: [
      { id: 'add-days-function', countLine: (_r, l) => [...l.matchAll(ADD_DAYS_DEF)].length, use: 'Use shared date helpers in server/utils/datetime-et.js or date-only.js.' },
      { id: 'calendar-day-mutation', re: /\bset(?:UTC)?Date\((?:(?!\bset(?:UTC)?Date\()[^;])*?\bget(?:UTC)?Date\(\)\s*[+-]/g, use: 'Use addETDays / addStaffWorkDays instead of setDate(getDate() + n).' },
      { id: 'day-ms-math', countLine: (_r, l) => (daySinkRe.test(l) ? (l.match(ANY_DAY_MS) || []).length + (l.match(DAY_MS_NAME) || []).length : 0), use: 'Use addETDays instead of n * 86400000 for calendar days.' },
      { id: 'date-only-regex', re: DATE_ONLY_RE, use: 'Use validDateOnly / dateOnlyString (server/utils/date-only.js).' },
    ],
  };
}

function invoiceOwedLines(src) {
  const lines = src.split('\n');
  const found = [];
  lines.forEach((line, i) => {
    if (/^\s*(?:\/\/|\/?\*)/.test(line) || !/\bcredit_applied\b|\bcreditApplied\b/.test(line)) return;
    if (/amount_paid|amountPaid/.test(lines.slice(Math.max(0, i - 4), i + 15).join('\n'))) return;
    if (/\btotal\b/i.test(lines.slice(Math.max(0, i - 4), i + 5).join('\n'))) found.push(i + 1);
  });
  return found;
}

function parseNameStatusZ(raw) {
  const parts = String(raw || '').split('\0').filter(Boolean);
  const out = [];
  for (let i = 0; i < parts.length;) {
    const status = parts[i++];
    if (status.startsWith('R') || status.startsWith('C')) { out.push({ status, oldPath: parts[i], newPath: parts[i + 1] }); i += 2; }
    else { out.push({ status, oldPath: parts[i], newPath: parts[i] }); i += 1; }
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
    if (!isCompatSource(rel)) continue;
    const src = blobs.get(rel);
    if (src == null) continue;
    const hits = scanSource(src, rel);
    if (hits.length > 0) byFile[rel] = hits;
  }
  return compareAgainstBaseline(byFile, baseline).map((r) => `[internal-compat-shim] ${r.file}: ${r.count} > ${r.cap} (${r.hits.map((h) => `L${h.line}:${h.kind}`).join(', ')})`);
}

function checkAdminAlerts(blobs, files) {
  const out = [];
  const baseline = requireBaseline(blobs, ADMIN_ALERT_BASELINE, 'admin-alert-raw-callsite', out);
  if (!baseline) return out;
  for (const rel of files) {
    if (!isServerJs(rel, ADMIN_SKIP_DIRS)) continue;
    const sub = rel.slice(7);
    const src = ADMIN_EXCLUDED.has(sub) ? null : blobs.get(rel);
    if (src == null) continue;
    const n = simpleCodeLines(src).reduce((s, l) => s + (l.match(RAW_NOTIFY_RE) || []).length, 0);
    if (n > (baseline[sub] || 0)) out.push(`[admin-alert-raw-callsite] ${sub}: ${n} raw notifyAdmin( call(s), baseline ${baseline[sub] || 0} — use raiseAdminAlert`);
  }
  return out;
}

function checkBillingRules(blobs, files) {
  const out = [];
  for (const homeRel of BILLING_HOME_RELS) {
    if (blobs.get(homeRel) == null) out.push(`[billing-rule-home] missing home file ${homeRel}`);
  }
  const baseline = requireBaseline(blobs, BILLING_BASELINE, 'billing-rule-home', out);
  if (!baseline) return out;
  for (const rel of files) {
    if (!isServerJs(rel, BILLING_SKIP_DIRS)) continue;
    const sub = rel.slice(7);
    const src = blobs.get(rel);
    if (src == null) continue;
    const lines = simpleCodeLines(src);
    for (const rule of BILLING_RULES) {
      if (rule.homes.includes(sub)) continue;
      const n = countRule(rule, sub, lines);
      const cap = (isPlainObj(baseline[rule.id]) && baseline[rule.id][sub]) || 0;
      if (n > cap) out.push(`[billing-rule-home:${rule.id}] ${sub}: ${n} (baseline ${cap}) — ${rule.use}`);
    }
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
    const n = countRule(rule, sub, lines);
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
    if (!isServerJs(rel, BILLING_SKIP_DIRS)) continue;
    const sub = rel.slice(7);
    const src = homeSet.has(sub) ? null : blobs.get(rel);
    if (src != null) checkDateFileRules(sub, stripComments(src), baseline, dateRules, countsByRule, checkAll, out);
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

function validateInvoiceAllowlistEntry(rel, entry, blobs, mustExist, out) {
  if (!isPlainObj(entry)) {
    out.push(`[invoice-amount-owed] ${rel}: allowlist entry in ${INVOICE_BASELINE} must be an object with reason and positive integer max`);
  } else {
    if (typeof entry.reason !== 'string' || entry.reason.length <= 20) {
      out.push(`[invoice-amount-owed] ${rel}: allowlist entry in ${INVOICE_BASELINE} must include a reason longer than 20 chars`);
    }
    if (!Number.isInteger(entry.max) || entry.max <= 0) {
      out.push(`[invoice-amount-owed] ${rel}: allowlist entry in ${INVOICE_BASELINE} must have a positive integer max`);
    }
  }
  if (mustExist && blobs.get(rel) == null) out.push(`[invoice-amount-owed] ${rel}: missing file still listed in ${INVOICE_BASELINE}`);
}

function checkInvoiceOwed(blobs, files, deletedFiles, checkAll) {
  const out = [];
  for (const rel of INVOICE_REQUIRED_READERS) {
    const src = blobs.get(rel);
    if (src == null) out.push(`[invoice-amount-owed] missing required owed-amount reader ${rel}`);
    else if (!/amount_paid/.test(src)) out.push(`[invoice-amount-owed] ${rel}: required owed-amount reader must carry amount_paid`);
  }
  const allowlist = requireBaseline(blobs, INVOICE_BASELINE, 'invoice-amount-owed', out);
  if (!allowlist) return out;
  const deletedSet = new Set(deletedFiles);
  for (const [rel, entry] of Object.entries(allowlist)) {
    validateInvoiceAllowlistEntry(rel, entry, blobs, checkAll || deletedSet.has(rel), out);
  }
  for (const rel of files) {
    if (!isInvoiceSource(rel)) continue;
    const src = blobs.get(rel);
    if (src == null) continue;
    const n = invoiceOwedLines(src).length;
    const entry = allowlist[rel];
    const cap = isPlainObj(entry) && Number.isInteger(entry.max) && entry.max > 0 ? entry.max : 0;
    if (n > cap) out.push(`[invoice-amount-owed] ${rel}: ${n} line(s) read credit_applied beside total without amount_paid (baseline ${cap})`);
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

function runStaticRatchets({ cwd, base, head }) {
  const mergeBase = (gitProbe(cwd, ['merge-base', base, head]) || '').trim();
  if (!mergeBase) return { ok: true, skipped: true, failures: [] };
  const entries = parseNameStatusZ(gitStrict(cwd, ['diff', '-z', '--name-status', '--diff-filter=AMDRTC', mergeBase, head]));
  if (entries.length === 0) return { ok: true, skipped: false, failures: [] };

  const { changedFiles, deletedFiles, needFullScan } = classifyDiffEntries(entries);
  const rawTargets = needFullScan
    ? gitStrict(cwd, ['ls-tree', '-r', '-z', '--name-only', head, '--', 'server', 'client/src']).split('\0').filter(Boolean)
    : changedFiles;
  const targetFiles = rawTargets.filter((rel) => isCompatSource(rel) || isServerJs(rel, ADMIN_SKIP_DIRS) || isInvoiceSource(rel));
  if (!needFullScan && deletedFiles.length === 0 && targetFiles.length === 0) return { ok: true, skipped: false, failures: [] };

  const blobs = batchReadBlobs(cwd, head, [...ALL_BASELINES, ...DATE_HOME_RELS, ...BILLING_HOME_RELS, ...INVOICE_REQUIRED_READERS, ...targetFiles]);
  const parsedInvoice = tryParseJsonObj(blobs.get(INVOICE_BASELINE));
  const invoiceKeys = parsedInvoice.ok ? Object.keys(parsedInvoice.value) : [];
  const extraVerify = (needFullScan ? invoiceKeys : deletedFiles.filter((f) => parsedInvoice.ok && hasOwn(parsedInvoice.value, f))).filter((f) => !blobs.has(f));
  if (extraVerify.length > 0) batchReadBlobs(cwd, head, extraVerify).forEach((v, k) => blobs.set(k, v));

  const { rules: dateRules, errors: dateRuleErrors } = buildDateRules(cwd, head, blobs);
  const failures = [
    ...dateRuleErrors,
    ...checkCompatShims(blobs, targetFiles),
    ...checkAdminAlerts(blobs, targetFiles),
    ...checkBillingRules(blobs, targetFiles),
    ...checkDateArithmetic(blobs, targetFiles, deletedFiles, dateRules, needFullScan),
    ...checkInvoiceOwed(blobs, targetFiles, deletedFiles, needFullScan),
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
