'use strict';
/**
 * Pre-launch static fences (owner 2026-12-21):
 *   Rule 22: no-direct-visit-status      — shrink-only fence on direct scheduled_services.status writes
 *   Rule 23: no-duplicate-stop-durations — single stop-duration table (service-time-standards.js)
 *   Rule 24: client-ui-hygiene           — shrink-only fence on browser pop-ups & raw admin/field #hex colors
 */
const fs = require('fs');
const path = require('path');
const {
  parseCodeAst,
  isExemptPath,
  excerptAt,
  scanScheduledServicesColumns,
} = require('./direct-visit-move-guards');

const ROOT = path.resolve(__dirname, '../..');
const PRELAUNCH_BASELINE_REL = 'server/tests/fixtures/prelaunch-fence-baselines.json';
const PRELAUNCH_BASELINE_PATH = path.join(ROOT, PRELAUNCH_BASELINE_REL);

const STATUS_SCAN_OPTS = {
  columns: new Set(['status']),
  rawSqlAssignRx: /(?:\bstatus"?\s*=|\([^)]*\bstatus\b[^)]*\)\s*=)/i,
  directKind: 'direct-status-update',
  rawSqlKind: 'raw-sql-status-update',
  directMessage: 'Direct scheduled_services.status update bypasses the visit-status chokepoint (use track-transitions.js or job-status.js).',
  rawSqlMessage: 'Raw SQL UPDATE scheduled_services setting status bypasses the visit-status chokepoint.',
  flagDynamic: false,
};

const CANONICAL_DURATION_FILES = new Set([
  'server/services/scheduling/service-time-standards.js',
  'server/services/scheduling/planning-minutes.js',
]);
const DURATION_TABLE_NAMES = new Set(['PLANNING_MINUTES', 'SERVICE_TIME_STANDARDS']);
const DURATION_TABLE_KEYS = new Set([
  'recurringPest', 'recurringLawn', 'quarterlyPest', 'biMonthlyPest',
  'monthlyPest', 'monthlyLawn', 'lawnRound', 'pestReService',
  'lawnSpot', 'oneTimePest', 'semiannualPest',
]);
const ADMIN_FLOOR_CONST_RX = /^ADMIN_(?:RECURRING_)?(?:PEST|LAWN|STOP|MIN|FLOOR)_[A-Z0-9_]*MINUTES$/;
const DURATION_PRECHECK_RX = new RegExp(
  `\\b(?:${[...DURATION_TABLE_NAMES, ...DURATION_TABLE_KEYS].join('|')}|ADMIN_(?:RECURRING_)?(?:PEST|LAWN|STOP|MIN|FLOOR)_[A-Z0-9_]*MINUTES)\\b`,
);

const POPUP_GLOBALS = new Set(['window', 'globalThis', 'self']);
const POPUP_METHODS = new Set(['confirm', 'alert', 'prompt']);
const POPUP_PRECHECK_RX = /\b(?:confirm|alert|prompt)\s*(?:\?\.)?\(|\[\s*['"`](?:confirm|alert|prompt)['"`]\s*\]/;
const ADMIN_FIELD_HEX_SCOPE_RX = /^client\/src\/(?:pages\/(?:admin|tech)|components\/(?:admin|tech|schedule|dispatch|dashboard))\//;
const RAW_HEX_RX = /(?<![0-9a-zA-Z_-])#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})(?![0-9a-zA-Z_-])/g;
const HEX_SKIP_STRING_RX = /^(?:https?:\/\/|data:image\/svg)/i;

const SKIP_AST_KEYS = new Set(['loc', 'start', 'end', 'leadingComments', 'trailingComments', 'innerComments', 'tokens', 'comments']);
const SCOPE_NODE_TYPES = new Set([
  'Program', 'BlockStatement', 'FunctionDeclaration', 'FunctionExpression',
  'ArrowFunctionExpression', 'ClassMethod', 'ObjectMethod', 'CatchClause',
  'ForStatement', 'ForInStatement', 'ForOfStatement',
]);

function walkAst(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach((c) => walkAst(c, visit)); return; }
  if (node.type && visit(node) === false) return;
  for (const k of Object.keys(node)) {
    if (!SKIP_AST_KEYS.has(k) && node[k] && typeof node[k] === 'object') walkAst(node[k], visit);
  }
}

function collectPatternNames(pattern, out) {
  if (!pattern) return;
  if (pattern.type === 'Identifier') { out.add(pattern.name); return; }
  if (pattern.type === 'ArrayPattern') { (pattern.elements || []).forEach((e) => collectPatternNames(e, out)); return; }
  if (pattern.type === 'ObjectPattern') { (pattern.properties || []).forEach((p) => collectPatternNames(p.value || p.argument, out)); return; }
  if (pattern.type === 'AssignmentPattern') { collectPatternNames(pattern.left, out); return; }
  if (pattern.type === 'RestElement') collectPatternNames(pattern.argument, out);
}

function collectStmtBindings(stmt, names) {
  if (stmt.type === 'VariableDeclaration') {
    (stmt.declarations || []).forEach((d) => collectPatternNames(d.id, names));
  } else if (stmt.type === 'FunctionDeclaration' && stmt.id?.name) {
    names.add(stmt.id.name);
  } else if (stmt.type === 'ImportDeclaration') {
    (stmt.specifiers || []).forEach((s) => { if (s.local?.name) names.add(s.local.name); });
  }
}

function collectScopeBindings(node) {
  const names = new Set();
  if (node.id?.type === 'Identifier') names.add(node.id.name);
  if (Array.isArray(node.params)) node.params.forEach((p) => collectPatternNames(p, names));
  if (node.param) collectPatternNames(node.param, names);
  const stmts = Array.isArray(node.body) ? node.body : (node.init?.type === 'VariableDeclaration' ? [node.init] : []);
  stmts.forEach((stmt) => collectStmtBindings(stmt, names));
  return names;
}

function walkLexical(node, visit, scopes = []) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach((c) => walkLexical(c, visit, scopes)); return; }
  const pushed = Boolean(node.type && SCOPE_NODE_TYPES.has(node.type));
  if (pushed) scopes.push(collectScopeBindings(node));
  if (!node.type || visit(node, scopes) !== false) {
    for (const k of Object.keys(node)) {
      if (!SKIP_AST_KEYS.has(k) && node[k] && typeof node[k] === 'object') walkLexical(node[k], visit, scopes);
    }
  }
  if (pushed) scopes.pop();
}

function isBoundInScopes(name, scopes) {
  for (let i = scopes.length - 1; i >= 0; i -= 1) {
    if (scopes[i].has(name)) return true;
  }
  return false;
}

function unwrapObjectInit(node) {
  if (!node) return null;
  if (node.type === 'ObjectExpression') return node;
  if (node.type === 'CallExpression' && node.callee?.type === 'MemberExpression'
    && node.callee.object?.name === 'Object' && node.callee.property?.name === 'freeze'
    && node.arguments?.[0]?.type === 'ObjectExpression') {
    return node.arguments[0];
  }
  return null;
}

function isNumericDurationValue(valNode) {
  if (!valNode) return false;
  if (valNode.type === 'NumericLiteral') return true;
  const obj = unwrapObjectInit(valNode);
  if (!obj) return false;
  return (obj.properties || []).some((p) => {
    const k = p.key?.name || p.key?.value;
    return (k === 'planMinutes' || k === 'workMinutes') && p.value?.type === 'NumericLiteral';
  });
}

function countDurationTableKeys(objNode) {
  let count = 0;
  for (const prop of objNode.properties || []) {
    if (prop.type !== 'ObjectProperty' || prop.computed) continue;
    const key = prop.key?.type === 'Identifier' ? prop.key.name : (prop.key?.type === 'StringLiteral' ? prop.key.value : null);
    if (key && DURATION_TABLE_KEYS.has(key) && isNumericDurationValue(prop.value)) count += 1;
  }
  return count;
}

function checkDirectVisitStatusInSource(relPath, src) {
  if (!/scheduled_services/i.test(src) || !/status/i.test(src)) return [];
  return scanScheduledServicesColumns(relPath, src, STATUS_SCAN_OPTS);
}

function checkDuplicateStopDurationsInSource(relPath, src) {
  if (isExemptPath(relPath) || CANONICAL_DURATION_FILES.has(relPath)) return [];
  if (!DURATION_PRECHECK_RX.test(src)) return [];
  const lines = src.split('\n');
  const ast = parseCodeAst(src);
  if (!ast) return [{ kind: 'parse-error', line: 1, excerpt: excerptAt(lines, 1), message: 'Failed to parse file; fix syntax so stop-duration checks can verify it.', parseError: true }];
  const hits = [];
  const flaggedObjs = new Set();
  const push = (kind, node, message) => {
    const line = node?.loc?.start?.line || 1;
    hits.push({ kind, line, excerpt: excerptAt(lines, line), message });
  };
  walkAst(ast, (node) => {
    if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier') {
      const name = node.id.name;
      const obj = unwrapObjectInit(node.init);
      if (DURATION_TABLE_NAMES.has(name) && obj) {
        flaggedObjs.add(obj);
        push('duplicate-duration-table', node, `Duplicate ${name} table outside service-time-standards.js.`);
      } else if (ADMIN_FLOOR_CONST_RX.test(name) && (node.init?.type === 'NumericLiteral' || obj)) {
        if (obj) flaggedObjs.add(obj);
        push('admin-duration-floor', node, `Duplicate admin stop-duration floor (${name}); every technician plans the same minutes from service-time-standards.js.`);
      }
      return;
    }
    if (node.type === 'ObjectExpression' && !flaggedObjs.has(node) && countDurationTableKeys(node) >= 2) {
      push('duplicate-duration-table', node, 'Duplicate stop-duration literal map; import SERVICE_TIME_STANDARDS or PLANNING_MINUTES from server/services/scheduling/service-time-standards.js.');
    }
  });
  return hits;
}

function staticPropName(member) {
  if (!member.computed) return member.property?.type === 'Identifier' ? member.property.name : null;
  return member.property?.type === 'StringLiteral' ? member.property.value : null;
}

function popupCallMatch(callee, scopes) {
  if (!callee) return false;
  if (callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression') {
    const objName = callee.object?.type === 'Identifier' ? callee.object.name : null;
    const propName = staticPropName(callee);
    return Boolean(objName && POPUP_GLOBALS.has(objName) && propName && POPUP_METHODS.has(propName));
  }
  return callee.type === 'Identifier' && POPUP_METHODS.has(callee.name) && !isBoundInScopes(callee.name, scopes);
}

function collectHexHitsFromText(text, startLine, lines, hits) {
  if (!text || !text.includes('#') || HEX_SKIP_STRING_RX.test(text.trim())) return;
  if (/data:image\/svg/i.test(text)) return;
  RAW_HEX_RX.lastIndex = 0;
  let m;
  while ((m = RAW_HEX_RX.exec(text)) !== null) {
    const lineOffset = text.slice(0, m.index).split('\n').length - 1;
    const line = (startLine || 1) + lineOffset;
    hits.push({
      kind: 'raw-hex-color',
      line,
      excerpt: excerptAt(lines, line),
      message: `Raw hex color ${m[0]} in admin/field UI; use Waves theme CSS tokens or Tailwind semantic classes.`,
    });
  }
}

function isCallNode(node) {
  return node.type === 'CallExpression' || node.type === 'OptionalCallExpression';
}

function recordHexNode(node, lines, hits) {
  if (node.type === 'StringLiteral') collectHexHitsFromText(node.value, node.loc?.start?.line, lines, hits);
  else if (node.type === 'TemplateElement') collectHexHitsFromText(node.value?.cooked ?? node.value?.raw, node.loc?.start?.line, lines, hits);
}

function visitClientHygieneNode(node, scopes, opts, lines, hits) {
  if (opts.checkPopups && isCallNode(node) && popupCallMatch(node.callee, scopes)) {
    const line = node.loc?.start?.line || 1;
    hits.push({
      kind: 'browser-popup',
      line,
      excerpt: excerptAt(lines, line),
      message: 'Native browser pop-up (confirm/alert/prompt); use Waves useConfirmDialog instead.',
    });
  }
  if (opts.checkHex) recordHexNode(node, lines, hits);
}

function checkClientUiHygieneInSource(relPath, src) {
  if (!relPath.startsWith('client/src/') || /\.(?:test|spec)\.[jt]sx?$/.test(relPath) || relPath.includes('/__tests__/')) return [];
  const checkPopups = POPUP_PRECHECK_RX.test(src);
  const checkHex = ADMIN_FIELD_HEX_SCOPE_RX.test(relPath) && src.includes('#');
  if (!checkPopups && !checkHex) return [];
  const lines = src.split('\n');
  const ast = parseCodeAst(src);
  if (!ast) return [{ kind: 'parse-error', line: 1, excerpt: excerptAt(lines, 1), message: 'Failed to parse file; fix syntax so client UI hygiene checks can verify it.', parseError: true }];
  const hits = [];
  const opts = { checkPopups, checkHex };
  walkLexical(ast, (node, scopes) => visitClientHygieneNode(node, scopes, opts, lines, hits));
  return hits;
}

const SECTIONS = [
  { key: 'directVisitStatus', ruleId: 'no-direct-visit-status', check: checkDirectVisitStatusInSource, strictStale: true },
  { key: 'duplicateStopDurations', ruleId: 'no-duplicate-stop-durations', check: checkDuplicateStopDurationsInSource, strictStale: true },
  { key: 'clientUiHygiene', ruleId: 'client-ui-hygiene', check: checkClientUiHygieneInSource, strictStale: false },
];

function emptyScanned() {
  return { directVisitStatus: {}, duplicateStopDurations: {}, clientUiHygiene: {} };
}

function loadPrelaunchFenceBaseline(filePath = PRELAUNCH_BASELINE_PATH) {
  const base = emptyScanned();
  if (!fs.existsSync(filePath)) return base;
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  for (const { key } of SECTIONS) {
    if (parsed[key] && typeof parsed[key] === 'object') base[key] = parsed[key];
  }
  return base;
}

function groupByKind(hits) {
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

function reportSectionViolations(relPath, ruleId, hits, sectionBaseline, sectionScanned) {
  const { parseHits, byKind } = groupByKind(hits);
  if (sectionScanned && byKind.size > 0) {
    sectionScanned[relPath] = Object.fromEntries([...byKind.entries()].map(([k, list]) => [k, list.length]));
  }
  let violations = 0;
  for (const h of parseHits) {
    violations += 1;
    console.error(`${relPath}:${h.line}  [${ruleId}:parse-error]\n    ${h.excerpt}\n    ${h.message}\n`);
  }
  const caps = sectionBaseline?.[relPath] || {};
  for (const [kind, list] of byKind.entries()) {
    const cap = Number.isInteger(caps[kind]) && caps[kind] > 0 ? caps[kind] : 0;
    for (const h of list.slice(cap)) {
      violations += 1;
      console.error(`${relPath}:${h.line}  [${ruleId}:${kind}]\n    ${h.excerpt}\n    ${h.message} (count=${list.length}, baseline=${cap}).\n`);
    }
  }
  return violations;
}

function reportPrelaunchFenceViolations(relPath, src, baseline, scanned = null) {
  let violations = 0;
  for (const { key, ruleId, check } of SECTIONS) {
    const hits = check(relPath, src);
    violations += reportSectionViolations(relPath, ruleId, hits, baseline?.[key], scanned?.[key]);
  }
  return violations;
}

function checkStaleFileCaps(section, file, caps, scannedFile) {
  let violations = 0;
  for (const [kind, cap] of Object.entries(caps || {})) {
    const actual = scannedFile?.[kind] || 0;
    if (!Number.isInteger(cap) || cap <= 0) {
      violations += 1;
      console.error(`${PRELAUNCH_BASELINE_REL}  [${section.ruleId}:invalid-cap]\n    ${section.key}.${file}.${kind}=${cap} must be a positive integer.\n`);
    } else if (section.strictStale && actual < cap) {
      violations += 1;
      console.error(`${PRELAUNCH_BASELINE_REL}  [${section.ruleId}:stale-cap]\n    ${section.key}.${file}.${kind} dropped ${cap} -> ${actual}; shrink ${PRELAUNCH_BASELINE_REL}.\n`);
    }
  }
  return violations;
}

function reportStalePrelaunchFenceBaseline(baseline, scanned) {
  let violations = 0;
  for (const section of SECTIONS) {
    for (const [file, caps] of Object.entries(baseline?.[section.key] || {})) {
      violations += checkStaleFileCaps(section, file, caps, scanned?.[section.key]?.[file]);
    }
  }
  return violations;
}

function diffFileGrowth(section, file, baseKinds, headKinds, out) {
  for (const [kind, headVal] of Object.entries(headKinds || {})) {
    const baseVal = Number.isInteger(baseKinds[kind]) ? baseKinds[kind] : 0;
    if (!Number.isInteger(headVal) || headVal <= 0) {
      out.push({ section, file, kind, baseVal, headVal, reason: 'invalid non-positive cap' });
    } else if (headVal > baseVal) {
      out.push({ section, file, kind, baseVal, headVal, reason: baseVal === 0 ? 'new baseline entry forbidden' : 'cap increased' });
    }
  }
}

function checkPrelaunchFenceBaselineGrowth(base, head) {
  const out = [];
  for (const { key } of SECTIONS) {
    const baseFiles = base?.[key] || {};
    for (const [file, kinds] of Object.entries(head?.[key] || {})) {
      diffFileGrowth(key, file, baseFiles[file] || {}, kinds, out);
    }
  }
  return out;
}

module.exports = {
  PRELAUNCH_BASELINE_REL,
  PRELAUNCH_BASELINE_PATH,
  emptyScanned,
  checkDirectVisitStatusInSource,
  checkDuplicateStopDurationsInSource,
  checkClientUiHygieneInSource,
  loadPrelaunchFenceBaseline,
  reportPrelaunchFenceViolations,
  reportStalePrelaunchFenceBaseline,
  checkPrelaunchFenceBaselineGrowth,
};
