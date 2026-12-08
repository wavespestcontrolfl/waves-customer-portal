'use strict';
// Pure AST & diff helpers for Waves AI code fences (Rules 17-18, god-file cap, shrink-only baseline).
const fs = require('fs');
const path = require('path');
const { parseTestAst: parseCodeAst } = require('./test-guards');
const ROOT = path.resolve(__dirname, '../..');
const AI_FENCE_BASELINE_REL = 'server/tests/fixtures/ai-fence-baselines.json';
const AI_FENCE_BASELINE_PATH = path.join(ROOT, AI_FENCE_BASELINE_REL);
const DEFAULT_GOD_FILE_MIN_LINES = 1000;
const DEFAULT_GOD_FILE_NET_CAP = 75;
const PROD_CODE_PATH_RX = /^(?:server|client\/src|shared|packages)\/.*\.[cm]?[jt]sx?$/;
const NON_PROD_CODE_PATH_RX = /(?:^|\/)(?:tests?|__tests__|fixtures?|__fixtures__|__mocks__|contract-tests|migrations|seeds|generated|__generated__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/;
const CRON_MODULE_RX = /(?:^|\/)(?:scheduled-cron(?:\.[cm]?[jt]s)?|node-cron(?:\/.*)?)$/;
const CRON_PARAM_RX = /cron/i;
const CRON_METHODS = new Set(['schedule', 'scheduleInterval']);
const SCOPE_TYPES = new Set(['Program', 'BlockStatement', 'FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression', 'ClassMethod', 'ObjectMethod', 'ClassPrivateMethod', 'CatchClause', 'ForStatement', 'ForInStatement', 'ForOfStatement']);
const SKIP_KEYS = new Set(['loc', 'start', 'end', 'tokens', 'comments', 'extra', 'leadingComments', 'trailingComments', 'innerComments']);
const isMember = (n) => Boolean(n && (n.type === 'MemberExpression' || n.type === 'OptionalMemberExpression'));
const isCall = (n) => Boolean(n && (n.type === 'CallExpression' || n.type === 'OptionalCallExpression'));
const excerptAt = (lines, line) => (lines[(line || 1) - 1] || '').trim().slice(0, 120);
const staticStr = (n) => (n?.type === 'StringLiteral' ? n.value : (n?.type === 'TemplateLiteral' && n.expressions.length === 0 ? n.quasis.map((q) => q.value.cooked ?? q.value.raw).join('') : null));
const keyName = (n) => (!n ? null : (!n.computed && n.key?.type === 'Identifier' ? n.key.name : staticStr(n.key)));
const memberProp = (n) => (!isMember(n) ? null : (!n.computed && n.property?.type === 'Identifier' ? n.property.name : (n.computed ? staticStr(n.property) : null)));
const isCronReq = (n) => isCall(n) && n.callee?.type === 'Identifier' && n.callee.name === 'require' && CRON_MODULE_RX.test(staticStr(n.arguments?.[0]) || '');
const scopeKind = (name, scopes) => { for (let i = scopes.length - 1; i >= 0; i -= 1) if (scopes[i].has(name)) return scopes[i].get(name); return null; };
const isScopedCronNs = (n, scopes) => Boolean(n && (isCronReq(n) || (n.type === 'Identifier' && scopeKind(n.name, scopes) === 'ns')));
function bindPat(pat, kind, map, cronParam = false) {
  if (!pat) return;
  if (pat.type === 'Identifier') map.set(pat.name, cronParam && CRON_PARAM_RX.test(pat.name) ? 'ns' : kind);
  else if (pat.type === 'AssignmentPattern') bindPat(pat.left, kind, map, cronParam);
  else if (pat.type === 'RestElement') bindPat(pat.argument, kind, map, cronParam);
  else if (pat.type === 'ArrayPattern') (pat.elements || []).forEach((e) => bindPat(e, kind, map, cronParam));
  else if (pat.type === 'ObjectPattern') (pat.properties || []).forEach((p) => bindPat(p.type === 'RestElement' ? p.argument : p.value, kind, map, cronParam));
}
function bindImport(node, map) {
  const isCron = CRON_MODULE_RX.test(staticStr(node.source) || '');
  for (const s of node.specifiers || []) {
    if (!isCron) { map.set(s.local.name, 'local'); continue; }
    const imp = s.imported?.name || staticStr(s.imported);
    map.set(s.local.name, s.type === 'ImportSpecifier' ? (CRON_METHODS.has(imp) ? 'fn' : 'local') : 'ns');
  }
}
function bindCronObjectPat(pat, map) {
  for (const p of pat.properties || []) {
    if (p.type === 'ObjectProperty' && p.value?.type === 'Identifier') map.set(p.value.name, CRON_METHODS.has(keyName(p)) ? 'fn' : 'local');
    else bindPat(p.type === 'RestElement' ? p.argument : p.value, 'local', map);
  }
}
function bindOneDeclarator(d, map, stack) {
  const init = d.init;
  if (isScopedCronNs(init, stack)) {
    if (d.id?.type === 'Identifier') map.set(d.id.name, 'ns');
    else if (d.id?.type === 'ObjectPattern') bindCronObjectPat(d.id, map);
    else bindPat(d.id, 'local', map);
    return;
  }
  const isFn = (init?.type === 'Identifier' && scopeKind(init.name, stack) === 'fn')
    || (isMember(init) && CRON_METHODS.has(memberProp(init)) && isScopedCronNs(init.object, stack));
  bindPat(d.id, isFn && d.id?.type === 'Identifier' ? 'fn' : 'local', map);
}
function bindStmt(s, map, stack) {
  if (s.type === 'ExportNamedDeclaration' && s.declaration) { bindStmt(s.declaration, map, stack); return; }
  if (s.type === 'ImportDeclaration') bindImport(s, map);
  else if (s.type === 'VariableDeclaration') (s.declarations || []).forEach((d) => bindOneDeclarator(d, map, stack));
  else if ((s.type === 'FunctionDeclaration' || s.type === 'ClassDeclaration') && s.id?.type === 'Identifier') map.set(s.id.name, 'local');
}
function buildScopeMap(node, parentScopes, cronParams = false) {
  const map = new Map();
  if (node.id?.type === 'Identifier') map.set(node.id.name, 'local');
  (node.params || []).forEach((p) => bindPat(p, 'local', map, cronParams));
  if (node.type === 'CatchClause') bindPat(node.param, 'local', map);
  const stack = [...parentScopes, map];
  const stmts = Array.isArray(node.body) ? node.body : [];
  stmts.forEach((s) => bindStmt(s, map, stack));
  if (node.init?.type === 'VariableDeclaration') bindStmt(node.init, map, stack);
  if (node.left?.type === 'VariableDeclaration') bindStmt(node.left, map, stack);
  return map;
}
function walkScoped(node, visit, scopes, cronParams = false) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach((c) => walkScoped(c, visit, scopes, cronParams)); return; }
  const pushed = Boolean(node.type && SCOPE_TYPES.has(node.type));
  if (pushed) scopes.push(buildScopeMap(node, scopes, cronParams));
  if (!node.type || visit(node, scopes) !== false) {
    for (const k of Object.keys(node)) {
      if (!SKIP_KEYS.has(k) && node[k] && typeof node[k] === 'object') walkScoped(node[k], visit, scopes, cronParams);
    }
  }
  if (pushed) scopes.pop();
}
const resolveAst = (file, src, pre) => (typeof pre === 'function' ? pre() : (pre === undefined ? parseCodeAst(src, file) : pre));
function isScopedCronCall(n, scopes) {
  if (!isCall(n)) return false;
  if (n.callee?.type === 'Identifier' && scopeKind(n.callee.name, scopes) === 'fn') return true;
  return isMember(n.callee) && CRON_METHODS.has(memberProp(n.callee)) && isScopedCronNs(n.callee.object, scopes);
}
function checkCronSchedulesInSource(file, src, preAst = undefined) {
  if (!/\bschedule(?:Interval)?\b|['"`]schedule(?:Interval)?['"`]/.test(src)) return [];
  if (!/scheduled-cron|node-cron|\b\w*cron\w*\b/i.test(src)) return [];
  const lines = src.split('\n');
  const ast = resolveAst(file, src, preAst);
  if (!ast) return [{ line: 1, excerpt: excerptAt(lines, 1), parseError: true }];
  const hits = [];
  walkScoped(ast, (n, scopes) => {
    if (!isScopedCronCall(n, scopes)) return;
    const line = n.loc?.start?.line || 1;
    hits.push({ line, excerpt: excerptAt(lines, line) });
  }, [], true);
  return hits;
}

const isFreeId = (name, scopes) => !scopes || scopes.every((m) => !m.has(name));
const isExportsRef = (n, scopes) => Boolean(n && ((n.type === 'Identifier' && n.name === 'exports' && isFreeId('exports', scopes)) || (isMember(n) && n.object?.type === 'Identifier' && n.object.name === 'module' && isFreeId('module', scopes) && memberProp(n) === 'exports')));
const objInternals = (n) => (n?.type === 'ObjectExpression' ? (n.properties || []).find((p) => (p.type === 'ObjectProperty' || p.type === 'ObjectMethod') && keyName(p) === '_internals') || null : null);
function findEsmInternals(n) {
  if (n.declaration?.type === 'VariableDeclaration') {
    const d = (n.declaration.declarations || []).find((x) => x.id?.type === 'Identifier' && x.id.name === '_internals');
    if (d) return d;
  } else if (n.declaration?.id?.name === '_internals') return n.declaration;
  return (n.specifiers || []).find((s) => (s.exported?.name || staticStr(s.exported)) === '_internals') || null;
}
function collectExportedIds(ast) {
  const ids = new Set();
  walkScoped(ast, (n, scopes) => {
    if (n.type === 'AssignmentExpression' && isExportsRef(n.left, scopes) && n.right?.type === 'Identifier') ids.add(n.right.name);
    else if (n.type === 'ExportDefaultDeclaration' && n.declaration?.type === 'Identifier') ids.add(n.declaration.name);
  }, []);
  return ids;
}
const isTopLevelExportId = (n, ids, scopes) => Boolean(n?.type === 'Identifier' && ids.has(n.name) && scopes.slice(1).every((m) => !m.has(n.name)));
const isExportTarget = (n, ids, scopes) => isExportsRef(n, scopes) || isTopLevelExportId(n, ids, scopes);
function findAssignInternals(n, ids, scopes) {
  if (isMember(n.left) && isExportTarget(n.left.object, ids, scopes) && memberProp(n.left) === '_internals') return n.left;
  return isExportsRef(n.left, scopes) ? objInternals(n.right) : null;
}
function findObjectAssignInternals(n, ids, scopes) {
  const ok = isMember(n.callee) && n.callee.object?.name === 'Object'
    && memberProp(n.callee) === 'assign' && isExportTarget(n.arguments?.[0], ids, scopes);
  return ok ? n.arguments.slice(1).map(objInternals).find(Boolean) || null : null;
}
function findExportInternalsHit(n, ids, scopes) {
  if (n.type === 'AssignmentExpression') return findAssignInternals(n, ids, scopes);
  if (n.type === 'VariableDeclarator' && scopes.length === 1 && n.id?.type === 'Identifier' && ids.has(n.id.name)) return objInternals(n.init);
  if (isCall(n)) return findObjectAssignInternals(n, ids, scopes);
  if (n.type === 'ExportDefaultDeclaration') return objInternals(n.declaration);
  return n.type === 'ExportNamedDeclaration' ? findEsmInternals(n) : null;
}
function checkInternalsExportInSource(file, src, preAst = undefined) {
  if (!src.includes('_internals')) return [];
  const lines = src.split('\n');
  const ast = resolveAst(file, src, preAst);
  if (!ast) return [{ line: 1, excerpt: excerptAt(lines, 1), parseError: true }];
  const exportedIds = collectExportedIds(ast);
  const hits = [];
  const seen = new Set();
  walkScoped(ast, (n, scopes) => {
    const hit = findExportInternalsHit(n, exportedIds, scopes);
    const line = hit?.loc?.start?.line || 0;
    if (line && !seen.has(line)) { seen.add(line); hits.push({ line, excerpt: excerptAt(lines, line) }); }
  }, []);
  return hits;
}

function loadAiFenceBaseline(filePath = AI_FENCE_BASELINE_PATH) {
  if (!fs.existsSync(filePath)) return { cronSchedules: {}, internalsExports: {} };
  const p = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  return { cronSchedules: p.cronSchedules || {}, internalsExports: p.internalsExports || {} };
}
function checkAiFenceBaselineGrowth(baseData, headData) {
  const out = [];
  for (const section of ['cronSchedules', 'internalsExports']) {
    const bMap = (baseData && baseData[section]) || {};
    for (const [file, headVal] of Object.entries((headData && headData[section]) || {})) {
      const baseVal = Object.prototype.hasOwnProperty.call(bMap, file) ? bMap[file] : 0;
      if (typeof headVal !== 'number' || !Number.isInteger(headVal) || headVal < 0) out.push({ section, file, baseVal, headVal, reason: 'invalid non-integer cap' });
      else if (headVal > baseVal) out.push({ section, file, baseVal, headVal, reason: 'cap increased' });
    }
  }
  return out;
}
const isProdCodePath = (rel) => PROD_CODE_PATH_RX.test(rel) && !NON_PROD_CODE_PATH_RX.test(rel);
const countLines = (text) => (!text ? 0 : (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n').filter((_, i, a) => !(a.length === 1 && a[0] === '')).length);
function parseNumstatZ(raw) {
  if (!raw) return [];
  const tokens = raw.split('\0');
  const out = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const parts = tokens[i].split('\t');
    if (parts.length < 3) continue;
    const added = parts[0] === '-' ? null : Number(parts[0]);
    const deleted = parts[1] === '-' ? null : Number(parts[1]);
    if (parts[2] === '') {
      if (tokens[i + 1] && tokens[i + 2]) out.push({ added, deleted, oldPath: tokens[i + 1], newPath: tokens[i + 2] });
      i += 2;
    } else out.push({ added, deleted, oldPath: parts[2], newPath: parts[2] });
  }
  return out;
}
const parseAcceptedGodFiles = (raw) => new Set(String(raw || '').split(',').map((p) => p.trim().split(':')[0].trim().replace(/^\.\//, '')).filter(Boolean));
const TRAILER_LINE_RX = /^[A-Za-z][A-Za-z0-9_-]*\s*[:=]\s*\S/;
function extractCommitTrailerOverride(nulSeparatedCommits, key) {
  if (!nulSeparatedCommits || !key) return '';
  const values = [];
  const keyRx = new RegExp(`^${key}\\s*[:=]\\s*(.+)$`);
  for (const rawMsg of String(nulSeparatedCommits).split('\0')) {
    const paragraphs = rawMsg.trimEnd().split(/\r?\n\s*\r?\n/);
    if (paragraphs.length < 2) continue;
    const lines = paragraphs[paragraphs.length - 1].split(/\r?\n/).filter((l) => l.length > 0);
    if (!lines.length || !lines.every((l) => TRAILER_LINE_RX.test(l))) continue;
    for (const line of lines) {
      const m = line.match(keyRx);
      if (!m) continue;
      const val = m[1].trim().replace(/^["']|["']$/g, '').trim();
      if (val) values.push(val);
    }
  }
  return values.join(',');
}
function evaluateGodFileGrowth(entries, getBaseLines, opts = {}) {
  const minLines = opts.minLines ?? DEFAULT_GOD_FILE_MIN_LINES;
  const maxNetGrowth = opts.maxNetGrowth ?? DEFAULT_GOD_FILE_NET_CAP;
  const accepted = parseAcceptedGodFiles(opts.acceptedRaw);
  const violations = [];
  const acceptedHits = [];
  for (const e of entries) {
    if (e.added === null || e.deleted === null || !isProdCodePath(e.newPath)) continue;
    const net = e.added - e.deleted;
    if (net <= maxNetGrowth) continue;
    const baseLines = getBaseLines(e.oldPath);
    if (baseLines < minLines) continue;
    const item = { file: e.newPath, oldPath: e.oldPath, baseLines, added: e.added, deleted: e.deleted, net, maxNetGrowth };
    (accepted.has(e.newPath) || accepted.has(e.oldPath) ? acceptedHits : violations).push(item);
  }
  return { violations, acceptedHits };
}
function checkFenceHits(relPath, hits, cap, rule, limitMsg) {
  const parseErr = hits.some((h) => h.parseError);
  if (!parseErr && hits.length <= cap) return 0;
  const msg = parseErr ? 'Failed to parse file; fix syntax so AI code fences can verify it.' : limitMsg;
  console.error(`${relPath}:${hits[0].line}  [${rule}]\n    ${hits[0].excerpt}\n    ${msg}\n`);
  return 1;
}
function reportAiFenceViolations(relPath, src, baseline, scannedCounts = null) {
  let violations = 0;
  let ast;
  const getAst = () => (ast === undefined ? (ast = parseCodeAst(src, relPath)) : ast);
  if (relPath.startsWith('server/') && relPath !== 'server/utils/scheduled-cron.js') {
    const hits = checkCronSchedulesInSource(relPath, src, getAst);
    const cap = baseline.cronSchedules[relPath] || 0;
    const count = hits.some((h) => h.parseError) ? cap : hits.length;
    if (scannedCounts && count) scannedCounts.cronSchedules[relPath] = count;
    violations += checkFenceHits(relPath, hits, cap, 'no-new-cron-schedule', `Found ${hits.length} cron schedule(s) (baseline cap ${cap}). Reuse an existing job/event path instead (owner 2026-12-06).`);
  }
  const intHits = checkInternalsExportInSource(relPath, src, getAst);
  const intCap = baseline.internalsExports[relPath] || 0;
  const intCount = intHits.some((h) => h.parseError) ? intCap : intHits.length;
  if (scannedCounts && intCount) scannedCounts.internalsExports[relPath] = intCount;
  violations += checkFenceHits(relPath, intHits, intCap, 'no-new-internals-export', `Found ${intHits.length} _internals export(s) (baseline cap ${intCap}). Test public module contracts instead (owner 2026-12-06).`);
  return violations;
}
function reportStaleAiFenceBaseline(baseline, scannedCounts) {
  let violations = 0;
  for (const [section, rule] of [['cronSchedules', 'no-new-cron-schedule'], ['internalsExports', 'no-new-internals-export']]) {
    for (const [file, cap] of Object.entries(baseline[section] || {})) {
      const actual = scannedCounts[section][file] || 0;
      if (actual < cap) {
        violations += 1;
        console.error(`${AI_FENCE_BASELINE_REL}  [${rule}-stale-cap]\n    ${section}[${file}]: scanned ${actual} < baseline ${cap}\n    Lower or remove this cap in ${AI_FENCE_BASELINE_REL} so retired slots cannot be silently reused.\n`);
      }
    }
  }
  return violations;
}
module.exports = { AI_FENCE_BASELINE_REL, AI_FENCE_BASELINE_PATH, DEFAULT_GOD_FILE_MIN_LINES, DEFAULT_GOD_FILE_NET_CAP, parseCodeAst, checkCronSchedulesInSource, checkInternalsExportInSource, loadAiFenceBaseline, reportAiFenceViolations, reportStaleAiFenceBaseline, checkAiFenceBaselineGrowth, isProdCodePath, countLines, parseNumstatZ, parseAcceptedGodFiles, extractCommitTrailerOverride, evaluateGodFileGrowth };
