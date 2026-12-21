'use strict';
/**
 * Rule 21: no-direct-visit-move (Phase 1 Step 3B, owner 2026-12-15, Fable 5.2 advised).
 *
 * Pure-AST static guard flagging any runtime `server/` write that updates
 * `scheduled_services` date/window columns (`scheduled_date`, `window_start`,
 * `window_end`, `time_window`, `window_display`, `estimated_arrival`) or passes
 * a dynamic/spread/computed `.update(...)` / `.merge(...)` payload, or issues
 * raw SQL `UPDATE scheduled_services SET ... <slot_col>`.
 *
 * No file-level exemption: even canonical writers (`rebooker.js`,
 * `day-replan/apply.js`) have their exact update-site counts pinned in the
 * shrink-only baseline `server/tests/fixtures/direct-visit-move-baseline.json`
 * (locked in `scripts/check-ai-fences.js`), so new unguarded writes inside any
 * file fail CI immediately.
 *
 * Accepted static-analysis boundaries (explicitly left out on purpose):
 *   - cancel-plus-insert moves
 *   - a caller that mislabels its `initiatedBy`
 *   - standalone scripts outside runtime `server/` (`server/scripts/`, `server/migrations/`)
 */
const fs = require('fs');
const path = require('path');
const { parse: babelParse } = require('@babel/parser');

const ROOT = path.resolve(__dirname, '../..');
const DIRECT_MOVE_BASELINE_REL = 'server/tests/fixtures/direct-visit-move-baseline.json';
const DIRECT_MOVE_BASELINE_PATH = path.join(ROOT, DIRECT_MOVE_BASELINE_REL);

const SLOT_COLUMNS = new Set([
  'scheduled_date',
  'window_start',
  'window_end',
  'time_window',
  'window_display',
  'estimated_arrival',
]);
const TABLE_NAME_RX = /^(?:public\.)?scheduled_services(?:\s+as\s+\w+|\s+\w+)?$/i;
const RAW_SQL_UPDATE_RX = /\bUPDATE\s+(?:public\.)?"?scheduled_services"?(?:\s+(?:AS\s+)?[a-z_]\w*)?\s+SET\b([\s\S]*?)(?:\b(?:WHERE|FROM|RETURNING)\b|;|$)/gi;
const RAW_SQL_SLOT_ASSIGN_RX = /(?:\b(?:scheduled_date|window_start|window_end|time_window|window_display|estimated_arrival)"?\s*=|\([^)]*\b(?:scheduled_date|window_start|window_end|time_window|window_display|estimated_arrival)\b[^)]*\)\s*=)/i;
const QUERY_TARGET = Symbol('scheduled_services_query');
const SKIP_KEYS = new Set(['loc', 'start', 'end', 'leadingComments', 'trailingComments', 'innerComments', 'tokens', 'comments']);
const SCOPE_TYPES = new Set([
  'Program', 'BlockStatement', 'FunctionDeclaration', 'FunctionExpression',
  'ArrowFunctionExpression', 'ClassMethod', 'ObjectMethod', 'ForStatement',
  'ForInStatement', 'ForOfStatement', 'CatchClause',
]);

function isExemptPath(relPath) {
  if (!relPath.startsWith('server/')) return true;
  if (relPath.startsWith('server/tests/') || relPath.startsWith('server/scripts/')
    || relPath.startsWith('server/migrations/') || relPath.startsWith('server/models/migrations/')) return true;
  return false;
}

function parseCodeAst(src) {
  try {
    return babelParse(src, {
      sourceType: 'unambiguous',
      allowReturnOutsideFunction: true,
      errorRecovery: false,
      plugins: ['jsx', 'typescript', 'classProperties', 'optionalChaining', 'nullishCoalescingOperator', 'dynamicImport'],
    });
  } catch {
    return null;
  }
}

function excerptAt(lines, lineNum) {
  return String(lines[Math.max(0, (lineNum || 1) - 1)] || '').trim().slice(0, 140);
}

function lookupConst(name, scopes) {
  for (let i = scopes.length - 1; i >= 0; i -= 1) {
    if (scopes[i].has(name)) return scopes[i].get(name);
  }
  return null;
}

function resolveTemplate(node, scopes, depth, loose) {
  let out = '';
  for (let i = 0; i < node.quasis.length; i += 1) {
    out += node.quasis[i].value?.cooked ?? node.quasis[i].value?.raw ?? '';
    if (i >= node.expressions.length) continue;
    const expr = resolveConstString(node.expressions[i], scopes, depth + 1, loose);
    if (expr == null && !loose) return null;
    out += expr == null ? ' ' : expr;
  }
  return out;
}

function resolveConstString(node, scopes, depth = 0, loose = false) {
  if (!node || depth > 8) return null;
  if (node.type === 'StringLiteral') return node.value;
  if (node.type === 'TemplateLiteral') return resolveTemplate(node, scopes, depth, loose);
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const left = resolveConstString(node.left, scopes, depth + 1, loose);
    const right = resolveConstString(node.right, scopes, depth + 1, loose);
    return left != null && right != null ? left + right : null;
  }
  if (node.type === 'Identifier') {
    const val = lookupConst(node.name, scopes);
    return typeof val === 'string' ? val : null;
  }
  return null;
}

function buildScopeMap(scopeNode, parentScopes) {
  const map = new Map();
  const body = scopeNode.type === 'Program' || scopeNode.type === 'BlockStatement' ? scopeNode.body : [];
  for (const stmt of body || []) {
    if (stmt.type !== 'VariableDeclaration') continue;
    for (const decl of stmt.declarations || []) {
      if (decl.id?.type !== 'Identifier') continue;
      const nextScopes = [...parentScopes, map];
      const str = stmt.kind === 'const' ? resolveConstString(decl.init, nextScopes) : null;
      map.set(decl.id.name, str ?? (chainTargetsScheduledServices(decl.init, nextScopes) ? QUERY_TARGET : null));
    }
  }
  return map;
}

function chainTargetsScheduledServices(expr, scopes, depth = 0) {
  let cur = expr;
  for (let hops = 0; cur && hops < 25 && depth < 8; hops += 1) {
    if (cur.type === 'Identifier') return lookupConst(cur.name, scopes) === QUERY_TARGET;
    if (cur.type === 'CallExpression') {
      const first = resolveConstString(cur.arguments?.[0], scopes);
      if (first && TABLE_NAME_RX.test(first.trim())) return true;
      if (cur.callee?.type !== 'MemberExpression') return (cur.arguments || []).some((a) => chainTargetsScheduledServices(a, scopes, depth + 1));
      cur = cur.callee.object;
    } else if (cur.type === 'MemberExpression') cur = cur.object;
    else break;
  }
  return false;
}

function propKeyName(prop) {
  if (prop.key?.type === 'Identifier') return prop.key.name;
  return prop.key?.type === 'StringLiteral' ? prop.key.value : null;
}

function classifyObjectPayload(argNode, columns = SLOT_COLUMNS, directKind = 'direct-slot-update', flagDynamic = true) {
  let dynamic = false;
  for (const prop of argNode.properties || []) {
    if (prop.type === 'SpreadElement' || prop.computed) { dynamic = true; continue; }
    const key = propKeyName(prop);
    if (key && columns.has(key)) return directKind;
  }
  return flagDynamic && dynamic ? 'dynamic-slot-payload' : null;
}

function classifyUpdatePayload(argNode, scopes, opts = {}) {
  const columns = opts.columns || SLOT_COLUMNS;
  const directKind = opts.directKind || 'direct-slot-update';
  const flagDynamic = opts.flagDynamic !== false;
  if (!argNode) return null;
  if (argNode.type === 'ObjectExpression') return classifyObjectPayload(argNode, columns, directKind, flagDynamic);
  const str = resolveConstString(argNode, scopes);
  if (str) return columns.has(str) ? directKind : null;
  return flagDynamic ? 'dynamic-slot-payload' : null;
}

function walkScoped(node, visit, scopes) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach((c) => walkScoped(c, visit, scopes)); return; }
  const pushed = Boolean(node.type && SCOPE_TYPES.has(node.type));
  if (pushed) scopes.push(buildScopeMap(node, scopes));
  if (!node.type || visit(node, scopes) !== false) {
    for (const k of Object.keys(node)) {
      if (!SKIP_KEYS.has(k) && node[k] && typeof node[k] === 'object') walkScoped(node[k], visit, scopes);
    }
  }
  if (pushed) scopes.pop();
}

function isKnexWriteMethod(callee) {
  if (!callee || callee.type !== 'MemberExpression' || callee.computed) return false;
  const name = callee.property?.name;
  return name === 'update' || name === 'merge';
}

function classifyInsertArg(arg, scopes, opts = {}) {
  const directKind = opts.directKind || 'direct-slot-update';
  const flagDynamic = opts.flagDynamic !== false;
  if (!arg) return flagDynamic ? 'dynamic-slot-payload' : null;
  const items = arg.type === 'ArrayExpression' ? (arg.elements || []) : [arg];
  const kinds = items.map((el) => classifyUpdatePayload(el, scopes, opts));
  if (kinds.includes(directKind)) return directKind;
  return flagDynamic && kinds.includes('dynamic-slot-payload') ? 'dynamic-slot-payload' : null;
}

function findInsertCallArg(expr) {
  let cur = expr;
  for (let hops = 0; cur && hops < 25; hops += 1) {
    if (cur.type === 'CallExpression' && cur.callee?.type === 'MemberExpression') {
      if (!cur.callee.computed && cur.callee.property?.name === 'insert') return cur.arguments?.[0] || null;
      cur = cur.callee.object;
    } else if (cur.type === 'MemberExpression') {
      cur = cur.object;
    } else break;
  }
  return null;
}

function isStringLikeExpr(node) {
  return node.type === 'StringLiteral' || node.type === 'TemplateLiteral'
    || (node.type === 'BinaryExpression' && node.operator === '+');
}

function hasRawSqlColumnAssignment(text, assignRx = RAW_SQL_SLOT_ASSIGN_RX) {
  RAW_SQL_UPDATE_RX.lastIndex = 0;
  let match = RAW_SQL_UPDATE_RX.exec(text);
  while (match) {
    if (assignRx.test(match[1])) return true;
    match = RAW_SQL_UPDATE_RX.exec(text);
  }
  return false;
}

const DEFAULT_SCAN_OPTS = {
  columns: SLOT_COLUMNS,
  rawSqlAssignRx: RAW_SQL_SLOT_ASSIGN_RX,
  directKind: 'direct-slot-update',
  rawSqlKind: 'raw-sql-slot-update',
  directMessage: 'Direct scheduled_services slot update bypasses the visit-move promise chokepoint (use SmartRebooker or day-replan/apply).',
  rawSqlMessage: 'Raw SQL UPDATE scheduled_services touching date/window columns bypasses the visit-move promise chokepoint.',
  flagDynamic: true,
};

function checkNode(node, scopes, emit, opts = DEFAULT_SCAN_OPTS) {
  if (node.type === 'CallExpression' && isKnexWriteMethod(node.callee) && chainTargetsScheduledServices(node.callee.object, scopes)) {
    const isArglessMerge = node.callee.property?.name === 'merge' && !node.arguments?.[0];
    const kind = isArglessMerge
      ? classifyInsertArg(findInsertCallArg(node.callee.object), scopes, opts)
      : classifyUpdatePayload(node.arguments?.[0], scopes, opts);
    if (kind === opts.directKind) {
      emit(kind, node, opts.directMessage);
    } else if (kind === 'dynamic-slot-payload') {
      emit(kind, node, 'Dynamic/spread scheduled_services update payload cannot prove date/window columns are untouched (use literal non-slot keys or canonical mover).');
    }
    return undefined;
  }
  if (isStringLikeExpr(node)) {
    const text = resolveConstString(node, scopes, 0, true);
    if (text && hasRawSqlColumnAssignment(text, opts.rawSqlAssignRx)) {
      emit(opts.rawSqlKind, node, opts.rawSqlMessage);
      return false;
    }
  }
  return undefined;
}

function scanScheduledServicesColumns(relPath, src, opts = DEFAULT_SCAN_OPTS) {
  if (isExemptPath(relPath)) return [];
  const lines = src.split('\n');
  const ast = parseCodeAst(src);
  if (!ast) return [{ kind: 'parse-error', line: 1, excerpt: excerptAt(lines, 1), message: 'Failed to parse file; fix syntax so scheduled_services write checks can verify it.', parseError: true }];
  const hits = [];
  const seenSites = new Set();
  const emit = (kind, node, message) => {
    const ln = node?.loc?.start?.line || 1;
    const pos = node?.start ?? `${ln}:${node?.loc?.start?.column ?? 0}`;
    const key = `${kind}:${pos}`;
    if (seenSites.has(key)) return;
    seenSites.add(key);
    hits.push({ kind, line: ln, excerpt: excerptAt(lines, ln), message });
  };
  walkScoped(ast, (n, scopes) => checkNode(n, scopes, emit, opts), []);
  return hits;
}

function checkDirectVisitMovesInSource(relPath, src) {
  return scanScheduledServicesColumns(relPath, src, DEFAULT_SCAN_OPTS);
}

function loadDirectVisitMoveBaseline(filePath = DIRECT_MOVE_BASELINE_PATH) {
  if (!fs.existsSync(filePath)) return { files: {} };
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  return { files: parsed.files && typeof parsed.files === 'object' ? parsed.files : {} };
}

function groupHits(hits) {
  const parseHits = [];
  const byKind = new Map();
  for (const h of hits) {
    if (h.parseError) { parseHits.push(h); continue; }
    const list = byKind.get(h.kind) || [];
    list.push(h);
    byKind.set(h.kind, list);
  }
  return { parseHits, byKind };
}

function reportDirectVisitMoveViolations(relPath, src, baseline, scanned = null) {
  const { parseHits, byKind } = groupHits(checkDirectVisitMovesInSource(relPath, src));
  if (scanned && byKind.size > 0) {
    scanned[relPath] = Object.fromEntries([...byKind.entries()].map(([k, list]) => [k, list.length]));
  }
  let violations = 0;
  for (const h of parseHits) {
    violations += 1;
    console.error(`${relPath}:${h.line}  [no-direct-visit-move:parse-error]\n    ${h.excerpt}\n    ${h.message}\n`);
  }
  const caps = baseline?.files?.[relPath] || {};
  for (const [kind, list] of byKind.entries()) {
    const cap = Number.isInteger(caps[kind]) && caps[kind] > 0 ? caps[kind] : 0;
    for (const h of list.slice(cap)) {
      violations += 1;
      console.error(`${relPath}:${h.line}  [no-direct-visit-move:${kind}]\n    ${h.excerpt}\n    ${h.message} (count=${list.length}, baseline=${cap}).\n`);
    }
  }
  return violations;
}

function reportStaleDirectVisitMoveBaseline(baseline, scanned) {
  let violations = 0;
  for (const [file, caps] of Object.entries(baseline?.files || {})) {
    for (const [kind, cap] of Object.entries(caps || {})) {
      const actual = scanned?.[file]?.[kind] || 0;
      if (!Number.isInteger(cap) || cap <= 0) {
        violations += 1;
        console.error(`${DIRECT_MOVE_BASELINE_REL}  [no-direct-visit-move:invalid-cap]\n    ${file}.${kind}=${cap} must be a positive integer.\n`);
      } else if (actual < cap) {
        violations += 1;
        console.error(`${DIRECT_MOVE_BASELINE_REL}  [no-direct-visit-move:stale-cap]\n    ${file}.${kind} dropped ${cap} -> ${actual}; shrink ${DIRECT_MOVE_BASELINE_REL}.\n`);
      }
    }
  }
  return violations;
}

function checkDirectVisitMoveBaselineGrowth(base, head) {
  const out = [];
  const baseFiles = base?.files || {};
  const headFiles = head?.files || {};
  for (const [file, kinds] of Object.entries(headFiles)) {
    const baseKinds = baseFiles[file] || {};
    for (const [kind, headVal] of Object.entries(kinds || {})) {
      const baseVal = Number.isInteger(baseKinds[kind]) ? baseKinds[kind] : 0;
      if (!Number.isInteger(headVal) || headVal <= 0) {
        out.push({ file, kind, baseVal, headVal, reason: 'invalid non-positive cap' });
      } else if (headVal > baseVal) {
        out.push({ file, kind, baseVal, headVal, reason: baseVal === 0 ? 'new baseline entry forbidden' : 'cap increased' });
      }
    }
  }
  return out;
}

module.exports = {
  DIRECT_MOVE_BASELINE_REL,
  DIRECT_MOVE_BASELINE_PATH,
  SLOT_COLUMNS,
  parseCodeAst,
  isExemptPath,
  excerptAt,
  scanScheduledServicesColumns,
  checkDirectVisitMovesInSource,
  loadDirectVisitMoveBaseline,
  reportDirectVisitMoveViolations,
  reportStaleDirectVisitMoveBaseline,
  checkDirectVisitMoveBaselineGrowth,
};
