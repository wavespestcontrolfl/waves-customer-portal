'use strict';
/**
 * Rule 20: no-unwrapped-paid-sdk (Phase 1 Step 2A, owner 2026-12-15, Fable 5.2 advised).
 *
 * Pure-AST static tripwire blocking new runtime `server/` imports of paid AI SDKs
 * (`@anthropic-ai/sdk`, `openai`, `@google/genai`, `@google/generative-ai`) or raw
 * provider endpoints (`api.anthropic.com`, `api.openai.com`, `generativelanguage.googleapis.com`)
 * outside the canonical wrapper directory `server/services/llm/`.
 *
 * Explicitly left out on purpose (static tripwire boundaries):
 *   - dynamic `require(envVar)` / non-literal module specifiers
 *   - env-var overridden base URLs (`process.env.OPENAI_BASE_URL`)
 *   - Bedrock / Vertex / third-party wrapper SDKs
 *
 * Existing legacy call sites are pinned in the shrink-only baseline
 * `server/tests/fixtures/paid-sdk-baseline.json` (locked in `scripts/check-ai-fences.js`).
 */
const fs = require('fs');
const path = require('path');
const { parse: babelParse } = require('@babel/parser');

const ROOT = path.resolve(__dirname, '../..');
const PAID_SDK_BASELINE_REL = 'server/tests/fixtures/paid-sdk-baseline.json';
const PAID_SDK_BASELINE_PATH = path.join(ROOT, PAID_SDK_BASELINE_REL);

const PAID_SDK_PACKAGES = new Set([
  '@anthropic-ai/sdk',
  'openai',
  '@google/genai',
  '@google/generative-ai',
]);
const RAW_PROVIDER_URL_RX = /\b(?:https?|wss?):\/\/(?:api\.anthropic\.com|api\.openai\.com|generativelanguage\.googleapis\.com)(?:[/:?#]|$)/i;
const PAID_SDK_PRECHECK_RX = /(?:@anthropic-ai|openai|@google\/gen|anthropic\.com|openai\.com|googleapis\.com)/i;
const SKIP_KEYS = new Set(['loc', 'start', 'end', 'leadingComments', 'trailingComments', 'innerComments', 'tokens', 'comments']);
const SCOPE_TYPES = new Set([
  'Program', 'BlockStatement', 'FunctionDeclaration', 'FunctionExpression',
  'ArrowFunctionExpression', 'ClassMethod', 'ObjectMethod', 'ForStatement',
  'ForInStatement', 'ForOfStatement', 'CatchClause',
]);

function isExemptPath(relPath) {
  if (!relPath.startsWith('server/')) return true;
  if (relPath.startsWith('server/services/llm/')) return true;
  if (relPath.startsWith('server/tests/') || relPath.startsWith('server/scripts/')) return true;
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

function isPaidSdkPackage(spec) {
  if (typeof spec !== 'string') return false;
  const trimmed = spec.trim();
  for (const pkg of PAID_SDK_PACKAGES) {
    if (trimmed === pkg || trimmed.startsWith(`${pkg}/`)) return true;
  }
  return false;
}

function lookupConst(name, scopes) {
  for (let i = scopes.length - 1; i >= 0; i -= 1) {
    if (scopes[i].has(name)) return scopes[i].get(name);
  }
  return null;
}

function resolveTemplateString(node, scopes, depth) {
  let out = '';
  for (let i = 0; i < node.quasis.length; i += 1) {
    out += node.quasis[i].value?.cooked ?? node.quasis[i].value?.raw ?? '';
    if (i < node.expressions.length) {
      const expr = resolveConstString(node.expressions[i], scopes, depth + 1);
      out += expr == null ? '${_}' : expr;
    }
  }
  return out;
}

function resolveConstString(node, scopes, depth = 0) {
  if (!node || depth > 8) return null;
  if (node.type === 'StringLiteral') return node.value;
  if (node.type === 'TemplateLiteral') return resolveTemplateString(node, scopes, depth);
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const left = resolveConstString(node.left, scopes, depth + 1);
    const right = resolveConstString(node.right, scopes, depth + 1);
    return left != null && right != null ? left + right : null;
  }
  return node.type === 'Identifier' ? lookupConst(node.name, scopes) : null;
}

function buildScopeMap(scopeNode, parentScopes) {
  const map = new Map();
  const body = scopeNode.type === 'Program' || scopeNode.type === 'BlockStatement' ? scopeNode.body : [];
  for (const stmt of body || []) {
    if (stmt.type !== 'VariableDeclaration') continue;
    for (const decl of stmt.declarations || []) {
      if (decl.id?.type !== 'Identifier') continue;
      if (stmt.kind === 'const') {
        const val = resolveConstString(decl.init, [...parentScopes, map]);
        map.set(decl.id.name, val);
      } else {
        map.set(decl.id.name, null);
      }
    }
  }
  return map;
}

function isRequireLikeCallee(callee) {
  if (!callee) return false;
  if (callee.type === 'Import') return true;
  if (callee.type === 'Identifier' && callee.name === 'require') return true;
  return callee.type === 'CallExpression' && callee.callee?.type === 'Identifier' && callee.callee.name === 'createRequire';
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

const MODULE_DECL_TYPES = new Set(['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration']);

function checkStringForProviderUrl(node, scopes, emit) {
  const text = resolveConstString(node, scopes);
  if (!text || !RAW_PROVIDER_URL_RX.test(text)) return undefined;
  emit('raw-provider-url', node.loc?.start?.line, 'Raw paid AI provider URL outside server/services/llm/ bypasses the shared LLM router & spend guard.');
  return false;
}

const isStringExpr = (node) => node.type === 'StringLiteral' || node.type === 'TemplateLiteral' || (node.type === 'BinaryExpression' && node.operator === '+');

function checkNode(node, scopes, emit) {
  if (MODULE_DECL_TYPES.has(node.type)) {
    const spec = node.source?.value;
    if (spec && isPaidSdkPackage(spec)) {
      emit('paid-sdk-import', node.loc?.start?.line, `Import of '${spec}' outside server/services/llm/ bypasses the shared LLM router & spend guard.`);
    }
    return false;
  }
  if (node.type === 'CallExpression' && isRequireLikeCallee(node.callee)) {
    const spec = resolveConstString(node.arguments?.[0], scopes);
    if (isPaidSdkPackage(spec)) {
      emit('paid-sdk-import', node.loc?.start?.line, `Require/import of '${spec}' outside server/services/llm/ bypasses the shared LLM router & spend guard.`);
    }
    return undefined;
  }
  return isStringExpr(node) ? checkStringForProviderUrl(node, scopes, emit) : undefined;
}

function checkPaidSdkInSource(relPath, src) {
  if (isExemptPath(relPath) || !PAID_SDK_PRECHECK_RX.test(src)) return [];
  const lines = src.split('\n');
  const ast = parseCodeAst(src);
  if (!ast) return [{ kind: 'parse-error', line: 1, excerpt: excerptAt(lines, 1), message: 'Failed to parse file; fix syntax so paid-SDK checks can verify it.', parseError: true }];
  const hits = [];
  const seenLines = new Set();
  const emit = (kind, line, message) => {
    const ln = line || 1;
    const key = `${kind}:${ln}`;
    if (seenLines.has(key)) return;
    seenLines.add(key);
    hits.push({ kind, line: ln, excerpt: excerptAt(lines, ln), message });
  };
  walkScoped(ast, (n, scopes) => checkNode(n, scopes, emit), []);
  return hits;
}

function loadPaidSdkBaseline(filePath = PAID_SDK_BASELINE_PATH) {
  if (!fs.existsSync(filePath)) return { files: {} };
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  return { files: parsed.files && typeof parsed.files === 'object' ? parsed.files : {} };
}

function groupPaidSdkHits(hits) {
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

function reportPaidSdkViolations(relPath, src, baseline, scanned = null) {
  const { parseHits, byKind } = groupPaidSdkHits(checkPaidSdkInSource(relPath, src));
  if (scanned && byKind.size > 0) {
    scanned[relPath] = Object.fromEntries([...byKind.entries()].map(([k, list]) => [k, list.length]));
  }
  let violations = 0;
  for (const h of parseHits) {
    violations += 1;
    console.error(`${relPath}:${h.line}  [no-unwrapped-paid-sdk:parse-error]\n    ${h.excerpt}\n    ${h.message}\n`);
  }
  const caps = baseline?.files?.[relPath] || {};
  for (const [kind, list] of byKind.entries()) {
    const cap = Number.isInteger(caps[kind]) && caps[kind] > 0 ? caps[kind] : 0;
    for (const h of list.slice(cap)) {
      violations += 1;
      console.error(`${relPath}:${h.line}  [no-unwrapped-paid-sdk:${kind}]\n    ${h.excerpt}\n    ${h.message} (count=${list.length}, baseline=${cap}; route through server/services/llm/call.js or deep.js).\n`);
    }
  }
  return violations;
}

function reportStalePaidSdkBaseline(baseline, scanned) {
  let violations = 0;
  for (const [file, caps] of Object.entries(baseline?.files || {})) {
    for (const [kind, cap] of Object.entries(caps || {})) {
      const actual = scanned?.[file]?.[kind] || 0;
      if (!Number.isInteger(cap) || cap <= 0) {
        violations += 1;
        console.error(`${PAID_SDK_BASELINE_REL}  [no-unwrapped-paid-sdk:invalid-cap]\n    ${file}.${kind}=${cap} must be a positive integer.\n`);
      } else if (actual < cap) {
        violations += 1;
        console.error(`${PAID_SDK_BASELINE_REL}  [no-unwrapped-paid-sdk:stale-cap]\n    ${file}.${kind} dropped ${cap} -> ${actual}; shrink ${PAID_SDK_BASELINE_REL}.\n`);
      }
    }
  }
  return violations;
}

function checkPaidSdkBaselineGrowth(base, head) {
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
  PAID_SDK_BASELINE_REL,
  PAID_SDK_BASELINE_PATH,
  PAID_SDK_PACKAGES,
  checkPaidSdkInSource,
  loadPaidSdkBaseline,
  reportPaidSdkViolations,
  reportStalePaidSdkBaseline,
  checkPaidSdkBaselineGrowth,
};
