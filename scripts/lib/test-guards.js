'use strict';
/**
 * Fail-closed AST test guardrails (owner 2026-12-04 "ship guards"):
 *   - Rule 14 (`no-muted-tests`, zero bypass)
 *   - Rule 15 (`no-feature-gates-mock`, shrink-only baseline)
 *   - Rule 16 (`no-source-char-slice-guard`, shrink-only baseline)
 */
const fs = require('fs');
const path = require('path');
const { parse: babelParse } = require('@babel/parser');

const ROOT = path.resolve(__dirname, '../..');
const BASELINE_REL = 'server/tests/fixtures/test-guard-baselines.json';
const BASELINE_PATH = path.join(ROOT, BASELINE_REL);
const LOCKED_GOLDEN_REL = 'scripts/locked-golden-files.json';
const LOCKED_GOLDEN_PATH = path.join(ROOT, LOCKED_GOLDEN_REL);
const TEST_FILE_NAME_RX = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const TEST_FILE_PATH_RX = /^(?:server\/tests|client\/src)\/.*\.(?:test|spec)\.[cm]?[jt]sx?$/;

const TEST_RUNNER_PKGS = new Set(['vitest', '@jest/globals']);
const TEST_ROOTS = new Set(['test', 'it', 'describe', 'suite']);
const TEST_CHAIN_PROPS = new Set(['concurrent', 'sequential', 'each', 'failing', 'fails', 'extend', 'scoped', 'for']);
const MUTED_PROPS = new Set(['skip', 'only', 'todo']);
const COND_MUTED_PROPS = new Set(['skipIf', 'runIf']);
const ALWAYS_MUTED_IDS = new Set(['xit', 'xtest', 'xdescribe', 'fdescribe', 'ftest']);
const MOCK_OWNERS = new Set(['jest', 'vi']);
const MOCK_METHODS = new Set(['mock', 'doMock', 'setMock', 'unstable_mockModule']);
const SLICE_METHODS = new Set(['indexOf', 'lastIndexOf', 'slice', 'substring']);
const CONST_IDS = new Set(['undefined', 'NaN', 'Infinity']);
const CONST_CAST_FNS = new Set(['Boolean', 'Number', 'String']);
const SKIP_KEYS = new Set(['loc', 'start', 'end', 'tokens', 'comments', 'extra', 'leadingComments', 'trailingComments', 'innerComments']);
const SCOPE_NODES = new Set(['Program', 'BlockStatement', 'FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression', 'CatchClause', 'ForStatement', 'ForInStatement', 'ForOfStatement']);

const MUTED_PRECHECK_RX = /\??\.\s*(?:skip|only|todo|skipIf|runIf)\b|\b(?:xit|xtest|xdescribe|fdescribe|ftest)\b|\bfit\s*\(|\b(?:test|it|describe|suite|global|globalThis)\s*\[|=\s*(?:test|it|describe|suite|global|globalThis)\b|\bReflect\s*\.\s*get\s*\(|['"`](?:vitest|@jest\/globals)['"`]/;
const FEATURE_GATES_SPEC_RX = /(?:^|\/)config\/feature-gates(?:\.[cm]?js)?$/;
const NON_CODE_ASSET_RX = /(?:\.(?:json|md|txt|csv|sql|html|xml|png|jpg|jpeg|gif|pdf|svg|ya?ml|env|ics|wav|mp3)|fixtures?|__fixtures__|baseline)/i;

function parseTestAst(src, filePath = '') {
  const ext = path.extname(filePath).toLowerCase();
  const plugins = (ext === '.ts' || ext === '.mts' || ext === '.cts') ? ['typescript']
    : (ext === '.tsx' ? ['jsx', 'typescript'] : ['jsx']);
  try { return babelParse(src, { sourceType: 'unambiguous', plugins }); } catch { return null; }
}

function walkAst(node, visit, parent = null) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const c of node) walkAst(c, visit, parent); return; }
  if (node.type && visit(node, parent) === false) return;
  for (const key of Object.keys(node)) {
    if (SKIP_KEYS.has(key)) continue;
    const val = node[key];
    if (val && typeof val === 'object') walkAst(val, visit, node.type ? node : parent);
  }
}

const isMemberLike = (n) => Boolean(n && (n.type === 'MemberExpression' || n.type === 'OptionalMemberExpression'));
const isCallLike = (n) => Boolean(n && (n.type === 'CallExpression' || n.type === 'OptionalCallExpression'));
const isGlobalObj = (n) => Boolean(n?.type === 'Identifier' && (n.name === 'global' || n.name === 'globalThis'));
const lineExcerpt = (lines, lineNum) => (lines[(lineNum || 1) - 1] || '').trim().slice(0, 120);

function staticStringValue(node) {
  if (!node) return null;
  if (node.type === 'StringLiteral') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis.map((q) => (q.value.cooked ?? q.value.raw)).join('');
  }
  return null;
}

function memberPropName(node) {
  if (!isMemberLike(node)) return null;
  if (!node.computed && node.property?.type === 'Identifier') return node.property.name;
  return node.computed ? staticStringValue(node.property) : null;
}

function addPatternKind(pat, kind, map) {
  if (!pat) return;
  if (pat.type === 'Identifier') map.set(pat.name, kind);
  else if (pat.type === 'AssignmentPattern') addPatternKind(pat.left, kind, map);
  else if (pat.type === 'RestElement') addPatternKind(pat.argument, kind, map);
  else if (pat.type === 'ArrayPattern') (pat.elements || []).forEach((e) => addPatternKind(e, kind, map));
  else if (pat.type === 'ObjectPattern') (pat.properties || []).forEach((p) => addPatternKind(p.type === 'RestElement' ? p.argument : p.value, kind, map));
}

function isRunnerRequireCall(init) {
  return isCallLike(init) && init.callee?.type === 'Identifier' && init.callee.name === 'require'
    && TEST_RUNNER_PKGS.has(staticStringValue(init.arguments?.[0]));
}

function addRunnerDestructureKinds(idNode, map, rootAliases, mutedAliases) {
  for (const p of idNode.properties || []) {
    const local = p.type === 'ObjectProperty' && p.value?.type === 'Identifier' ? p.value.name : null;
    if (local) map.set(local, mutedAliases.has(local) ? 'muted' : (rootAliases.has(local) ? 'alias' : 'local'));
  }
}

function isConditionalTestAlias(node, rootAliases, runnerNs, scopes = null) {
  if (!node || node.type !== 'ConditionalExpression') return false;
  const ok = (b) => isTestRootChain(b, rootAliases, runnerNs, scopes)
    || (isMemberLike(b) && isTestRootChain(b.object, rootAliases, runnerNs, scopes) && memberPropName(b) === 'skip');
  return ok(node.consequent) && ok(node.alternate);
}

function isRunnerInitExpr(init, rootAliases, runnerNs, scopes = null) {
  return isTestRootChain(init, rootAliases, runnerNs, scopes) || isConditionalTestAlias(init, rootAliases, runnerNs, scopes);
}

function addSingleVarDeclKind(d, map, rootAliases, runnerNs, mutedAliases, stack) {
  const isRunnerReq = isRunnerRequireCall(d.init);
  if (d.id?.type === 'Identifier') {
    const isMutedAlias = mutedAliases.has(d.id.name) && Boolean(d.init);
    const isRootAlias = Boolean(d.init && (isRunnerReq || isRunnerInitExpr(d.init, rootAliases, runnerNs, stack)));
    map.set(d.id.name, isMutedAlias ? 'muted' : (isRootAlias ? 'alias' : 'local'));
  } else if (isRunnerReq && d.id?.type === 'ObjectPattern') {
    addRunnerDestructureKinds(d.id, map, rootAliases, mutedAliases);
  } else {
    addPatternKind(d.id, 'local', map);
  }
}

function addVarDeclKinds(decl, map, rootAliases, runnerNs, mutedAliases = new Set(), stack = null) {
  if (decl?.type !== 'VariableDeclaration') return;
  for (const d of decl.declarations || []) addSingleVarDeclKind(d, map, rootAliases, runnerNs, mutedAliases, stack);
}

function addStmtDeclKinds(stmts, map, rootAliases, runnerNs, mutedAliases, stack) {
  for (const s of stmts || []) {
    if (s.type === 'FunctionDeclaration' || s.type === 'ClassDeclaration') {
      if (s.id?.type === 'Identifier') map.set(s.id.name, 'local');
    } else if (s.type === 'ImportDeclaration') {
      const pkg = staticStringValue(s.source);
      const isRunner = Boolean(pkg && TEST_RUNNER_PKGS.has(pkg));
      for (const sp of s.specifiers || []) {
        const name = sp.local?.name;
        if (!name) continue;
        const kind = !isRunner ? 'local' : (mutedAliases.has(name) ? 'muted' : (rootAliases.has(name) ? 'alias' : 'local'));
        map.set(name, kind);
      }
    } else {
      addVarDeclKinds(s, map, rootAliases, runnerNs, mutedAliases, stack);
    }
  }
}

function collectScopeDecls(node, rootAliases = new Set(), runnerNs = new Set(), mutedAliases = new Set(), parentScopes = []) {
  const map = new Map();
  if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
    if (node.id?.type === 'Identifier') map.set(node.id.name, 'local');
    (node.params || []).forEach((p) => addPatternKind(p, 'local', map));
  }
  if (node.type === 'CatchClause' && node.param) addPatternKind(node.param, 'local', map);
  const stack = [...parentScopes, map];
  const stmts = Array.isArray(node.body) ? node.body : [];
  addStmtDeclKinds(stmts, map, rootAliases, runnerNs, mutedAliases, stack);
  addVarDeclKinds(node.init, map, rootAliases, runnerNs, mutedAliases, stack);
  addVarDeclKinds(node.left, map, rootAliases, runnerNs, mutedAliases, stack);
  return map;
}

function isConstCastCall(node, constNames) {
  return isCallLike(node) && node.callee?.type === 'Identifier'
    && CONST_CAST_FNS.has(node.callee.name) && (node.arguments || []).every((a) => isConstantExpr(a, constNames));
}

function isConstantExpr(node, constNames = new Set()) {
  if (!node) return true;
  if (node.type === 'TemplateLiteral') return (node.expressions || []).every((e) => isConstantExpr(e, constNames));
  if (node.type.endsWith('Literal') || node.type === 'NullLiteral') return true;
  if (node.type === 'Identifier') return CONST_IDS.has(node.name) || Boolean(resolveScopeKind(node.name, constNames));
  if (node.type === 'UnaryExpression') return isConstantExpr(node.argument, constNames);
  if (node.type === 'BinaryExpression' || node.type === 'LogicalExpression') {
    return isConstantExpr(node.left, constNames) && isConstantExpr(node.right, constNames);
  }
  if (node.type === 'ConditionalExpression') {
    return isConstantExpr(node.test, constNames) && isConstantExpr(node.consequent, constNames) && isConstantExpr(node.alternate, constNames);
  }
  return isConstCastCall(node, constNames);
}

function evalConstBool(node, constValues) {
  if (!node) return null;
  if (node.type === 'BooleanLiteral') return node.value;
  if (node.type === 'NumericLiteral') return Boolean(node.value);
  if (node.type === 'StringLiteral') return Boolean(node.value);
  if (node.type === 'NullLiteral') return false;
  const cv = node.type === 'Identifier' ? resolveScopeKind(node.name, constValues) : null;
  if (cv && cv.bool !== null) return cv.bool;
  if (node.type === 'UnaryExpression' && node.operator === '!') {
    const inner = evalConstBool(node.argument, constValues);
    return inner === null ? null : !inner;
  }
  return null;
}

function resolveScopeKind(name, scopes) {
  for (let i = (scopes ? scopes.length : 0) - 1; i >= 0; i -= 1) {
    if (scopes[i].has(name)) return scopes[i].get(name);
  }
  return null;
}

function isTestRootChain(node, rootAliases, runnerNs = new Set(), scopes = null) {
  if (!node) return false;
  if (node.type === 'Identifier') {
    if (scopes && resolveScopeKind(node.name, scopes) === 'local') return false;
    return rootAliases.has(node.name);
  }
  if (isCallLike(node)) return isTestRootChain(node.callee, rootAliases, runnerNs, scopes);
  if (isMemberLike(node)) {
    const prop = memberPropName(node);
    const isNsObj = node.object?.type === 'Identifier' && runnerNs.has(node.object.name);
    if ((isGlobalObj(node.object) || isNsObj) && prop && TEST_ROOTS.has(prop)) return true;
    if (prop && (TEST_CHAIN_PROPS.has(prop) || COND_MUTED_PROPS.has(prop))) return isTestRootChain(node.object, rootAliases, runnerNs, scopes);
  }
  return false;
}

function recordRunnerImportBinding(importedName, localName, rootAliases, mockAliases, mutedAliases) {
  if (!localName) return;
  if (TEST_ROOTS.has(importedName)) rootAliases.add(localName);
  if (MOCK_OWNERS.has(importedName)) mockAliases.add(localName);
  if (ALWAYS_MUTED_IDS.has(importedName) || importedName === 'fit') mutedAliases.add(localName);
}

function recordImportDeclBindings(node, rootAliases, mockAliases, runnerNs, mutedAliases) {
  const pkg = staticStringValue(node.source);
  if (!pkg || !TEST_RUNNER_PKGS.has(pkg)) return;
  for (const spec of node.specifiers || []) {
    if (spec.type === 'ImportSpecifier') {
      const imp = spec.imported?.type === 'Identifier' ? spec.imported.name : staticStringValue(spec.imported);
      recordRunnerImportBinding(imp, spec.local?.name, rootAliases, mockAliases, mutedAliases);
    } else if (spec.type === 'ImportNamespaceSpecifier' && spec.local?.name) {
      runnerNs.add(spec.local.name);
    }
  }
}

function recordRequireRunnerBindings(node, rootAliases, mockAliases, runnerNs, mutedAliases) {
  if (!isRunnerRequireCall(node.init)) return;
  if (node.id?.type === 'Identifier') {
    runnerNs.add(node.id.name);
  } else if (node.id?.type === 'ObjectPattern') {
    for (const p of node.id.properties || []) {
      if (p.type !== 'ObjectProperty') continue;
      const key = p.key?.type === 'Identifier' && !p.computed ? p.key.name : staticStringValue(p.key);
      const local = p.value?.type === 'Identifier' ? p.value.name : null;
      recordRunnerImportBinding(key, local, rootAliases, mockAliases, mutedAliases);
    }
  }
}

function collectAliasesAndConsts(ast) {
  const rootAliases = new Set(TEST_ROOTS);
  const mockAliases = new Set(MOCK_OWNERS);
  const mutedAliases = new Set();
  const runnerNs = new Set();
  const constNames = new Set();
  const constValues = new Map();
  const aliasDecls = [];
  const constDecls = [];
  const mutated = new Set();
  walkAst(ast, (node, parent) => {
    if (node.type === 'ImportDeclaration') recordImportDeclBindings(node, rootAliases, mockAliases, runnerNs, mutedAliases);
    if (node.type === 'AssignmentExpression' && node.left?.type === 'Identifier') mutated.add(node.left.name);
    if (node.type === 'UpdateExpression' && node.argument?.type === 'Identifier') mutated.add(node.argument.name);
    if (node.type === 'VariableDeclarator' && node.init) {
      recordRequireRunnerBindings(node, rootAliases, mockAliases, runnerNs, mutedAliases);
      if (node.id?.type === 'Identifier') {
        aliasDecls.push([node.id.name, node.init]);
        if (parent?.kind === 'const') constDecls.push([node.id.name, node.init]);
      }
    }
  });
  for (let pass = 0; pass < 4; pass += 1) {
    let grew = false;
    for (const [name, init] of aliasDecls) {
      if (!rootAliases.has(name) && isRunnerInitExpr(init, rootAliases, runnerNs)) { rootAliases.add(name); grew = true; }
    }
    for (const [name, init] of constDecls) {
      if (!constNames.has(name) && !mutated.has(name) && isConstantExpr(init, constNames)) {
        constNames.add(name);
        const bv = evalConstBool(init, constValues);
        if (bv !== null) constValues.set(name, bv);
        grew = true;
      }
    }
    if (!grew) break;
  }
  return { rootAliases, mockAliases, mutedAliases, runnerNs, constNames, constValues };
}

function isNonRefId(node, parent) {
  if (!parent) return false;
  if (parent.type === 'ObjectProperty' && parent.key === node && !parent.computed) return true;
  if (isMemberLike(parent) && parent.property === node && !parent.computed) return true;
  return (parent.type === 'FunctionDeclaration' || parent.type === 'ClassDeclaration' || parent.type === 'VariableDeclarator') && parent.id === node;
}

function isGlobalDestructureMuted(node) {
  if (node.type !== 'VariableDeclarator' || node.id?.type !== 'ObjectPattern' || !isGlobalObj(node.init)) return false;
  return (node.id.properties || []).some((p) => {
    if (p.type === 'RestElement') return true;
    const key = p.key?.type === 'Identifier' && !p.computed ? p.key.name : staticStringValue(p.key);
    return !key || TEST_ROOTS.has(key) || ALWAYS_MUTED_IDS.has(key) || key === 'fit';
  });
}

function isGlobalOrNsMutedMember(node, runnerNs) {
  const isNs = node.object?.type === 'Identifier' && runnerNs.has(node.object.name);
  if (!isMemberLike(node) || (!isGlobalObj(node.object) && !isNs)) return null;
  const p = memberPropName(node);
  return (p && (ALWAYS_MUTED_IDS.has(p) || p === 'fit')) ? p : null;
}

function isReflectGetOnTestRoot(node, ctx) {
  return isCallLike(node) && isMemberLike(node.callee) && node.callee.object?.type === 'Identifier'
    && node.callee.object.name === 'Reflect' && memberPropName(node.callee) === 'get'
    && isTestRootChain(node.arguments?.[0], ctx.rootAliases, ctx.runnerNs, ctx.scopes);
}

function isAllowedConditionalSkip(node, parent, ctx) {
  if (!parent || parent.type !== 'ConditionalExpression') return false;
  if (parent.consequent !== node && parent.alternate !== node) return false;
  if (isConstantExpr(parent.test, ctx.constNames)) return false;
  const other = parent.consequent === node ? parent.alternate : parent.consequent;
  return isTestRootChain(other, ctx.rootAliases, ctx.runnerNs, ctx.scopes);
}

function isAllowedSkipOrRunIf(node, parent, prop, ctx) {
  if (!isCallLike(parent) || parent.callee !== node || (parent.arguments || []).length < 1) return false;
  const arg = parent.arguments[0];
  if (!isConstantExpr(arg, ctx.constNames)) return true;
  const bv = evalConstBool(arg, ctx.constValues);
  return (prop === 'skipIf' && bv === false) || (prop === 'runIf' && bv === true);
}

function mutedMemberReason(node, parent, ctx) {
  if (!isMemberLike(node) || !isTestRootChain(node.object, ctx.rootAliases, ctx.runnerNs, ctx.scopes)) return null;
  const prop = memberPropName(node);
  if (node.computed && prop === null) return 'dynamic computed property on test/it/describe/suite';
  if (prop && COND_MUTED_PROPS.has(prop)) {
    return isAllowedSkipOrRunIf(node, parent, prop, ctx) ? null : `unconditional .${prop}() that skips test`;
  }
  if (!prop || !MUTED_PROPS.has(prop)) return null;
  if (prop === 'skip' && isAllowedConditionalSkip(node, parent, ctx)) return null;
  return `unconditional .${prop} on test/it/describe/suite`;
}

function isMutedIdRef(node, parent, ctx) {
  if (node.type !== 'Identifier' || isNonRefId(node, parent)) return false;
  const kind = resolveScopeKind(node.name, ctx.scopes);
  if (kind === 'muted') return true;
  if (kind !== null) return false;
  return ALWAYS_MUTED_IDS.has(node.name);
}

function isUnshadowedFitCall(node, ctx) {
  if (!isCallLike(node) || node.callee?.type !== 'Identifier') return false;
  const name = node.callee.name;
  const kind = resolveScopeKind(name, ctx.scopes);
  return (name === 'fit' && kind === null) || kind === 'muted';
}

function mutedSpecialReason(node, parent, ctx) {
  if (isMutedIdRef(node, parent, ctx)) return `unconditional ${node.name}() muted/focused test`;
  const nsMuted = isGlobalOrNsMutedMember(node, ctx.runnerNs);
  if (nsMuted) return `unconditional .${nsMuted} muted/focused test`;
  if (isUnshadowedFitCall(node, ctx)) return `unconditional ${node.callee.name}() focused/muted test`;
  if (node.type === 'VariableDeclarator' && node.id?.type === 'ObjectPattern' && isTestRootChain(node.init, ctx.rootAliases, ctx.runnerNs, ctx.scopes)) {
    return 'destructuring from test/it/describe/suite is disallowed';
  }
  if (isGlobalDestructureMuted(node)) return 'destructuring test globals from global/globalThis is disallowed';
  if (isReflectGetOnTestRoot(node, ctx)) return 'Reflect.get() on test/it/describe/suite is disallowed';
  return null;
}

function collectScopeConsts(node, parentConstScopes, declMap) {
  const map = new Map();
  for (const name of declMap.keys()) map.set(name, false);
  const stack = [...parentConstScopes, map];
  for (const s of (Array.isArray(node.body) ? node.body : [])) {
    if (s.type !== 'VariableDeclaration' || s.kind !== 'const') continue;
    for (const d of s.declarations || []) {
      if (d.id?.type === 'Identifier' && d.init && isConstantExpr(d.init, stack)) map.set(d.id.name, { bool: evalConstBool(d.init, stack) });
    }
  }
  return map;
}

function walkScopedAst(node, visit, ctx, parent = null) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const c of node) walkScopedAst(c, visit, ctx, parent); return; }
  const pushed = Boolean(node.type && SCOPE_NODES.has(node.type));
  if (pushed) {
    const decls = collectScopeDecls(node, ctx.rootAliases, ctx.runnerNs, ctx.mutedAliases, ctx.scopes);
    ctx.scopes.push(decls);
    if (ctx.constNames) ctx.constNames.push(collectScopeConsts(node, ctx.constNames, decls));
  }
  if (!node.type || visit(node, parent) !== false) {
    for (const key of Object.keys(node)) {
      if (SKIP_KEYS.has(key)) continue;
      const val = node[key];
      if (val && typeof val === 'object') walkScopedAst(val, visit, ctx, node.type ? node : parent);
    }
  }
  if (pushed) { ctx.scopes.pop(); if (ctx.constNames) ctx.constNames.pop(); }
}

const resolveAst = (file, src, pre) => (typeof pre === 'function' ? pre() : (pre === undefined ? parseTestAst(src, file) : pre));

function checkMutedTestsInSource(file, src, preParsedAst = undefined) {
  if (!MUTED_PRECHECK_RX.test(src)) return [];
  const lines = src.split('\n');
  const ast = resolveAst(file, src, preParsedAst);
  if (!ast) return [{ line: 1, reason: 'test file failed to parse under muted-test guard', excerpt: lineExcerpt(lines, 1) }];
  const { rootAliases, mutedAliases, runnerNs } = collectAliasesAndConsts(ast);
  const constScopes = [];
  const ctx = { rootAliases, mutedAliases, runnerNs, constNames: constScopes, constValues: constScopes, scopes: [] };
  const hits = [];
  const seen = new Set();
  walkScopedAst(ast, (node, parent) => {
    const reason = mutedSpecialReason(node, parent, ctx) || mutedMemberReason(node, parent, ctx);
    if (!reason) return;
    const line = node.loc?.start?.line || 1;
    if (!seen.has(line)) { seen.add(line); hits.push({ line, reason, excerpt: lineExcerpt(lines, line) }); }
  }, ctx);
  return hits;
}

function resolvesToFeatureGates(spec, file) {
  if (!spec) return false;
  if (FEATURE_GATES_SPEC_RX.test(spec)) return true;
  if (!spec.startsWith('./') && !spec.startsWith('../')) return false;
  return FEATURE_GATES_SPEC_RX.test(path.resolve(path.dirname(file), spec).split(path.sep).join('/'));
}

function isMockOwnerExpr(node, mockAliases, runnerNs) {
  if (!node) return false;
  if (node.type === 'Identifier') return mockAliases.has(node.name);
  if (isMemberLike(node) && node.object?.type === 'Identifier' && runnerNs.has(node.object.name)) {
    const p = memberPropName(node);
    return Boolean(p && MOCK_OWNERS.has(p));
  }
  return false;
}

function checkFeatureGatesMockInSource(file, src, preParsedAst = undefined) {
  if (!src.includes('feature-gates') || !/\b(?:jest|vi)\b|['"`](?:vitest|@jest\/globals)['"`]/.test(src)) return [];
  const lines = src.split('\n');
  const ast = resolveAst(file, src, preParsedAst);
  if (!ast) return [{ line: 1, spec: '<unparsed>', reason: 'failed to parse file mentioning feature-gates', excerpt: lineExcerpt(lines, 1) }];
  const { mockAliases, runnerNs } = collectAliasesAndConsts(ast);
  const hits = [];
  walkAst(ast, (node) => {
    if (!isCallLike(node) || !isMemberLike(node.callee) || !isMockOwnerExpr(node.callee.object, mockAliases, runnerNs)) return;
    const line = node.loc?.start?.line || 1;
    const prop = memberPropName(node.callee);
    if (node.callee.computed && prop === null) {
      hits.push({ line, spec: '<dynamic>', reason: 'dynamic jest/vi[...] call inside file referencing feature-gates', excerpt: lineExcerpt(lines, line) });
      return;
    }
    if (!prop || !MOCK_METHODS.has(prop)) return;
    const args = node.arguments || [];
    if (args.some((a) => a?.type === 'SpreadElement')) {
      hits.push({ line, spec: '<spread>', reason: 'spread args in mock call inside file referencing feature-gates', excerpt: lineExcerpt(lines, line) });
      return;
    }
    const spec = staticStringValue(args[0]);
    if (!spec) hits.push({ line, spec: '<dynamic>', reason: 'dynamic specifier in mock call inside file referencing feature-gates', excerpt: lineExcerpt(lines, line) });
    else if (resolvesToFeatureGates(spec, file)) hits.push({ line, spec, reason: null, excerpt: lineExcerpt(lines, line) });
  });
  return hits;
}

function isReadFileSyncCall(node) {
  if (!isCallLike(node)) return false;
  return (node.callee?.type === 'Identifier' && node.callee.name === 'readFileSync')
    || (isMemberLike(node.callee) && memberPropName(node.callee) === 'readFileSync');
}

function isJsonParseCall(parent) {
  return isCallLike(parent) && isMemberLike(parent.callee)
    && parent.callee.object?.name === 'JSON' && memberPropName(parent.callee) === 'parse';
}

function markSrcBinding(name, kind, scopes) {
  for (let i = scopes.length - 1; i >= 0; i -= 1) {
    if (scopes[i].has(name)) { scopes[i].set(name, kind); return; }
  }
  if (scopes.length > 0) scopes[scopes.length - 1].set(name, kind);
}

function isCodeReadFileSync(node, parent, src) {
  return isReadFileSyncCall(node) && !isJsonParseCall(parent) && !NON_CODE_ASSET_RX.test(src.slice(node.start, node.end));
}

function recordCodeReadNode(node, parent, lines, scopes, hits) {
  if (parent?.type === 'VariableDeclarator' && parent.id?.type === 'Identifier') {
    markSrcBinding(parent.id.name, 'src', scopes);
  } else if (parent?.type === 'AssignmentExpression' && parent.left?.type === 'Identifier') {
    markSrcBinding(parent.left.name, 'src', scopes);
  } else if (isMemberLike(parent) && parent.object === node && SLICE_METHODS.has(memberPropName(parent))) {
    const line = parent.loc?.start?.line || 1;
    hits.push({ line, method: memberPropName(parent), excerpt: lineExcerpt(lines, line) });
  }
}

function checkSliceNodeInScope(node, parent, src, lines, scopes, hits) {
  if (isCodeReadFileSync(node, parent, src)) {
    recordCodeReadNode(node, parent, lines, scopes, hits);
    return;
  }
  if (!isCallLike(node) || !isMemberLike(node.callee)) return;
  const method = memberPropName(node.callee);
  if (method && SLICE_METHODS.has(method) && node.callee.object?.type === 'Identifier'
    && resolveScopeKind(node.callee.object.name, scopes) === 'src') {
    const line = node.loc?.start?.line || 1;
    hits.push({ line, method, excerpt: lineExcerpt(lines, line) });
  }
}

function checkSourceCharSliceInSource(file, src, preParsedAst = undefined) {
  if (!src.includes('readFileSync')) return [];
  if (!/\.(?:indexOf|lastIndexOf|slice|substring)\s*\(|\[['"`](?:indexOf|lastIndexOf|slice|substring)['"`]\]/.test(src)) return [];
  const lines = src.split('\n');
  const ast = resolveAst(file, src, preParsedAst);
  if (!ast) return [{ line: 1, method: '<unparsed>', excerpt: lineExcerpt(lines, 1) }];
  const scopes = [];
  const hits = [];
  const ctx = { rootAliases: new Set(), runnerNs: new Set(), mutedAliases: new Set(), scopes };
  walkScopedAst(ast, (node, parent) => checkSliceNodeInScope(node, parent, src, lines, scopes, hits), ctx);
  return hits;
}

function loadBaseline(filePath = BASELINE_PATH) {
  if (!fs.existsSync(filePath)) return { featureGatesMocks: {}, sourceCharSlice: {} };
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  return { featureGatesMocks: parsed.featureGatesMocks || {}, sourceCharSlice: parsed.sourceCharSlice || {} };
}

function loadLockedGoldenFiles(filePath = LOCKED_GOLDEN_PATH) {
  if (!fs.existsSync(filePath)) return [];
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  return Array.isArray(parsed.files) ? parsed.files : [];
}

function checkBaselineGrowth(baseData, headData) {
  const regressions = [];
  for (const section of ['featureGatesMocks', 'sourceCharSlice']) {
    const baseMap = (baseData && baseData[section]) || {};
    const headMap = (headData && headData[section]) || {};
    for (const [file, headVal] of Object.entries(headMap)) {
      const baseVal = Object.prototype.hasOwnProperty.call(baseMap, file) ? baseMap[file] : 0;
      if (typeof headVal !== 'number' || !Number.isInteger(headVal) || headVal < 0) {
        regressions.push({ section, file, baseVal, headVal, reason: 'invalid non-integer cap' });
      } else if (headVal > baseVal) {
        regressions.push({ section, file, baseVal, headVal, reason: 'cap increased' });
      }
    }
  }
  return regressions;
}

function reportTestGuardViolations(file, relPath, src, baseline) {
  let violations = 0;
  let cachedAst;
  const getAst = () => (cachedAst === undefined ? (cachedAst = parseTestAst(src, file)) : cachedAst);
  for (const hit of checkMutedTestsInSource(file, src, getAst)) {
    violations += 1;
    console.error(`${relPath}:${hit.line}  [no-muted-tests]\n    ${hit.excerpt}\n    Remove muted/focused test (${hit.reason}). Dynamic conditional DB skips stay allowed.\n`);
  }
  const fgHits = checkFeatureGatesMockInSource(file, src, getAst);
  const fgCap = baseline.featureGatesMocks[relPath] || 0;
  if (fgHits.length > fgCap) {
    violations += 1;
    console.error(`${relPath}:${fgHits[0].line}  [no-feature-gates-mock]\n    ${fgHits[0].excerpt}\n    Found ${fgHits.length} feature-gates mock(s) (baseline cap ${fgCap}). Set process.env.GATE_* in beforeEach/afterEach instead.\n`);
  }
  const sliceHits = checkSourceCharSliceInSource(file, src, getAst);
  const sliceCap = baseline.sourceCharSlice[relPath] || 0;
  if (sliceHits.length > sliceCap) {
    violations += 1;
    console.error(`${relPath}:${sliceHits[0].line}  [no-source-char-slice-guard]\n    ${sliceHits[0].excerpt}\n    Found ${sliceHits.length} readFileSync + .${sliceHits[0].method}() check(s) (baseline cap ${sliceCap}). Test behavior instead.\n`);
  }
  return violations;
}

module.exports = {
  BASELINE_PATH, BASELINE_REL, LOCKED_GOLDEN_PATH, LOCKED_GOLDEN_REL,
  TEST_FILE_NAME_RX, TEST_FILE_PATH_RX,
  parseTestAst, checkMutedTestsInSource, checkFeatureGatesMockInSource,
  checkSourceCharSliceInSource, loadBaseline, loadLockedGoldenFiles,
  checkBaselineGrowth, reportTestGuardViolations,
};
