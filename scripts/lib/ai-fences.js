'use strict';
/**
 * Pure AST & diff helpers for Waves AI code fences (owner 2026-12-06 "fence now"):
 *   - Rule 17 (`no-new-cron-schedule`, shrink-only baseline)
 *   - Rule 18 (`no-new-internals-export`, shrink-only baseline)
 *   - God-file growth cap (>75 net lines on >=1,000-LOC prod files)
 *   - Shrink-only protection for `server/tests/fixtures/ai-fence-baselines.json`
 */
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
const SKIP_KEYS = new Set(['loc', 'start', 'end', 'tokens', 'comments', 'extra', 'leadingComments', 'trailingComments', 'innerComments']);

const isMember = (n) => Boolean(n && (n.type === 'MemberExpression' || n.type === 'OptionalMemberExpression'));
const isCall = (n) => Boolean(n && (n.type === 'CallExpression' || n.type === 'OptionalCallExpression'));
const excerptAt = (lines, line) => (lines[(line || 1) - 1] || '').trim().slice(0, 120);
const staticStr = (n) => (n?.type === 'StringLiteral' ? n.value : (n?.type === 'TemplateLiteral' && n.expressions.length === 0 ? n.quasis.map((q) => q.value.cooked ?? q.value.raw).join('') : null));
const keyName = (n) => (!n ? null : (!n.computed && n.key?.type === 'Identifier' ? n.key.name : staticStr(n.key)));
const memberProp = (n) => (!isMember(n) ? null : (!n.computed && n.property?.type === 'Identifier' ? n.property.name : (n.computed ? staticStr(n.property) : null)));

function walk(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach((c) => walk(c, visit)); return; }
  if (node.type && visit(node) === false) return;
  for (const k of Object.keys(node)) {
    if (!SKIP_KEYS.has(k) && node[k] && typeof node[k] === 'object') walk(node[k], visit);
  }
}

const isCronReq = (n) => isCall(n) && n.callee?.type === 'Identifier' && n.callee.name === 'require' && CRON_MODULE_RX.test(staticStr(n.arguments?.[0]) || '');

function recordCronImport(node, ns, fns) {
  if (!CRON_MODULE_RX.test(staticStr(node.source) || '')) return;
  for (const s of node.specifiers || []) {
    if (s.type === 'ImportDefaultSpecifier' || s.type === 'ImportNamespaceSpecifier') ns.add(s.local.name);
    else if (s.type === 'ImportSpecifier' && (s.imported?.name || staticStr(s.imported)) === 'schedule') fns.add(s.local.name);
  }
}

const isCronSource = (n, ns) => Boolean(n && (isCronReq(n) || (n.type === 'Identifier' && ns.has(n.name))));

function recordCronDestructure(idNode, fns) {
  for (const p of idNode.properties || []) {
    if (p.type === 'ObjectProperty' && keyName(p) === 'schedule' && p.value?.type === 'Identifier') fns.add(p.value.name);
  }
}

function recordCronVar(node, ns, fns) {
  if (!node.init) return;
  if (isCronSource(node.init, ns)) {
    if (node.id?.type === 'Identifier') ns.add(node.id.name);
    else if (node.id?.type === 'ObjectPattern') recordCronDestructure(node.id, fns);
    return;
  }
  const isScheduleProp = isMember(node.init) && isCronSource(node.init.object, ns) && memberProp(node.init) === 'schedule';
  if (isScheduleProp && node.id?.type === 'Identifier') fns.add(node.id.name);
}

const resolveAst = (file, src, pre) => (typeof pre === 'function' ? pre() : (pre === undefined ? parseCodeAst(src, file) : pre));

function checkCronSchedulesInSource(file, src, preAst = undefined) {
  if (!/\bschedule\b|['"`]schedule['"`]/.test(src) || (!src.includes('scheduled-cron') && !src.includes('node-cron'))) return [];
  const lines = src.split('\n');
  const ast = resolveAst(file, src, preAst);
  if (!ast) return [{ line: 1, excerpt: excerptAt(lines, 1) }];
  const ns = new Set();
  const fns = new Set();
  walk(ast, (n) => {
    if (n.type === 'ImportDeclaration') recordCronImport(n, ns, fns);
    else if (n.type === 'VariableDeclarator') recordCronVar(n, ns, fns);
  });
  const hits = [];
  walk(ast, (n) => {
    if (!isCall(n)) return;
    const direct = n.callee?.type === 'Identifier' && fns.has(n.callee.name);
    const viaMember = isMember(n.callee) && memberProp(n.callee) === 'schedule'
      && ((n.callee.object?.type === 'Identifier' && ns.has(n.callee.object.name)) || isCronReq(n.callee.object));
    if (direct || viaMember) {
      const line = n.loc?.start?.line || 1;
      hits.push({ line, excerpt: excerptAt(lines, line) });
    }
  });
  return hits;
}

const isExportsRef = (n) => Boolean(n && ((n.type === 'Identifier' && n.name === 'exports') || (isMember(n) && n.object?.type === 'Identifier' && n.object.name === 'module' && memberProp(n) === 'exports')));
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
  walk(ast, (n) => {
    if (n.type === 'AssignmentExpression' && isExportsRef(n.left) && n.right?.type === 'Identifier') ids.add(n.right.name);
    else if (n.type === 'ExportDefaultDeclaration' && n.declaration?.type === 'Identifier') ids.add(n.declaration.name);
  });
  return ids;
}

const isExportTarget = (n, ids) => isExportsRef(n) || (n?.type === 'Identifier' && ids.has(n.name));

function findAssignInternals(n, ids) {
  if (isMember(n.left) && isExportTarget(n.left.object, ids) && memberProp(n.left) === '_internals') return n.left;
  return isExportsRef(n.left) ? objInternals(n.right) : null;
}

function findObjectAssignInternals(n, ids) {
  const ok = isMember(n.callee) && n.callee.object?.name === 'Object'
    && memberProp(n.callee) === 'assign' && isExportTarget(n.arguments?.[0], ids);
  return ok ? n.arguments.slice(1).map(objInternals).find(Boolean) || null : null;
}

function findExportInternalsHit(n, exportedIds) {
  if (n.type === 'AssignmentExpression') return findAssignInternals(n, exportedIds);
  if (n.type === 'VariableDeclarator' && n.id?.type === 'Identifier' && exportedIds.has(n.id.name)) return objInternals(n.init);
  if (isCall(n)) return findObjectAssignInternals(n, exportedIds);
  if (n.type === 'ExportDefaultDeclaration') return objInternals(n.declaration);
  return n.type === 'ExportNamedDeclaration' ? findEsmInternals(n) : null;
}

function checkInternalsExportInSource(file, src, preAst = undefined) {
  if (!src.includes('_internals')) return [];
  const lines = src.split('\n');
  const ast = resolveAst(file, src, preAst);
  if (!ast) return [{ line: 1, excerpt: excerptAt(lines, 1) }];
  const exportedIds = collectExportedIds(ast);
  const hits = [];
  const seen = new Set();
  walk(ast, (n) => {
    const hit = findExportInternalsHit(n, exportedIds);
    const line = hit?.loc?.start?.line || 0;
    if (line && !seen.has(line)) { seen.add(line); hits.push({ line, excerpt: excerptAt(lines, line) }); }
  });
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

function reportAiFenceViolations(relPath, src, baseline, scannedCounts = null) {
  let violations = 0;
  let ast;
  const getAst = () => (ast === undefined ? (ast = parseCodeAst(src, relPath)) : ast);
  if (relPath.startsWith('server/') && relPath !== 'server/utils/scheduled-cron.js') {
    const cronHits = checkCronSchedulesInSource(relPath, src, getAst);
    if (scannedCounts && cronHits.length) scannedCounts.cronSchedules[relPath] = cronHits.length;
    const cronCap = baseline.cronSchedules[relPath] || 0;
    if (cronHits.length > cronCap) {
      violations += 1;
      console.error(`${relPath}:${cronHits[0].line}  [no-new-cron-schedule]\n    ${cronHits[0].excerpt}\n    Found ${cronHits.length} cron schedule(s) (baseline cap ${cronCap}). Reuse an existing job/event path instead (owner 2026-12-06).\n`);
    }
  }
  const intHits = checkInternalsExportInSource(relPath, src, getAst);
  if (scannedCounts && intHits.length) scannedCounts.internalsExports[relPath] = intHits.length;
  const intCap = baseline.internalsExports[relPath] || 0;
  if (intHits.length > intCap) {
    violations += 1;
    console.error(`${relPath}:${intHits[0].line}  [no-new-internals-export]\n    ${intHits[0].excerpt}\n    Found ${intHits.length} _internals export(s) (baseline cap ${intCap}). Test public module contracts instead (owner 2026-12-06).\n`);
  }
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

module.exports = {
  AI_FENCE_BASELINE_REL, AI_FENCE_BASELINE_PATH, DEFAULT_GOD_FILE_MIN_LINES, DEFAULT_GOD_FILE_NET_CAP,
  parseCodeAst, checkCronSchedulesInSource, checkInternalsExportInSource, loadAiFenceBaseline,
  reportAiFenceViolations, reportStaleAiFenceBaseline, checkAiFenceBaselineGrowth, isProdCodePath,
  countLines, parseNumstatZ, parseAcceptedGodFiles, evaluateGodFileGrowth,
};
