#!/usr/bin/env node
'use strict';
/**
 * Pre-push check (Codex lessons Nov 30 Draft #7):
 * Compares per-handler public-route contract signals (GATE_* reads, `code: '...'`
 * literals, `.status(4xx|5xx)` responses, and dotted `.json({ ... })` response
 * key paths) between merge-base and pushed head across both revisions' allowlisted
 * public routers, their direct relative `require` modules, and allowlisted public
 * mount guards in `server/index.js`.
 *
 * Bypass: SKIP_PUBLIC_CONTRACT_CHECK=1 git push
 */
const path = require('path');
const { execFileSync } = require('child_process');
const acorn = require('acorn');
const { reportOutcome } = require('./lib/check-outcome');

const REPO_ROOT = path.resolve(__dirname, '..');
const ALLOWLIST_REL = 'server/config/public-route-allowlist.json';
const CONTRACTS_DOC = 'docs/public-route-contracts.md';
const GATE_RE = /^GATE_[A-Z0-9_]+$/;
const SERVER_JS_RE = /^server\/.*\.(?:js|cjs|mjs)$/;
const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'all', 'use']);

function parseArgs(argv) {
  const opts = { base: 'origin/main', head: 'HEAD' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--base') opts.base = argv[++i];
    else if (a.startsWith('--base=')) opts.base = a.slice(7);
    else if (a === '--head') opts.head = argv[++i];
    else if (a.startsWith('--head=')) opts.head = a.slice(7);
    else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

function resolveRelativeModule(fromRel, spec, existsFn) {
  if (!spec || (!spec.startsWith('./') && !spec.startsWith('../'))) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
  const candidates = [`${base}.js`, `${base}.cjs`, `${base}.mjs`, `${base}/index.js`, base];
  return candidates.find((c) => existsFn(c)) || null;
}

function extractRelativeRequires(sourceText) {
  const specs = [];
  const re = /\brequire\(\s*['"](\.\.?\/[^'"]+)['"]\s*\)/g;
  for (const m of String(sourceText || '').matchAll(re)) specs.push(m[1]);
  return specs;
}

const AUTH_MIDDLEWARE_RE = /\b(?:authenticate|adminAuthenticate|requireAdmin|requireStaff|requireTech)\b/;

function extractRouterAllowedSuffixes(allowlist) {
  const byRouter = new Map();
  for (const m of (allowlist && allowlist.mounts) || []) {
    if (!m.router || m.router === 'server/index.js') continue;
    if (!byRouter.has(m.router)) byRouter.set(m.router, new Set());
    const mount = String(m.mount || '').replace(/\/+$/, '');
    for (const r of m.routes || []) {
      const match = /^(?:USE|GET|POST|PUT|PATCH|DELETE|ALL)\s+(\/\S*)/.exec(String(r || ''));
      if (!match) continue;
      const fullPath = match[1];
      byRouter.get(m.router).add(fullPath);
      if (mount && fullPath.startsWith(mount)) {
        const rel = fullPath.slice(mount.length) || '/';
        byRouter.get(m.router).add(rel);
      }
    }
  }
  return byRouter;
}

function walkAstNodes(node, visitor) {
  if (!node || typeof node !== 'object') return;
  visitor(node);
  for (const val of Object.values(node)) {
    const items = Array.isArray(val) ? val : [val];
    for (const item of items) {
      if (item && typeof item.type === 'string') walkAstNodes(item, visitor);
    }
  }
}

function extractRequireSpec(node) {
  if (!node) return null;
  if (node.type === 'MemberExpression') return extractRequireSpec(node.object);
  if (node.type !== 'CallExpression') return null;
  if (!node.callee || node.callee.type !== 'Identifier' || node.callee.name !== 'require') return null;
  const arg0 = node.arguments && node.arguments[0];
  const spec = arg0 && arg0.type === 'Literal' && typeof arg0.value === 'string' ? arg0.value : null;
  return spec && (spec.startsWith('./') || spec.startsWith('../')) ? spec : null;
}

function bindPatternNames(idNode, spec, bindings) {
  if (!idNode) return;
  if (idNode.type === 'Identifier') {
    bindings.set(idNode.name, spec);
    return;
  }
  if (idNode.type !== 'ObjectPattern') return;
  for (const prop of idNode.properties || []) {
    if (prop.type === 'Property' && prop.value && prop.value.type === 'Identifier') {
      bindings.set(prop.value.name, spec);
    }
  }
}

function collectIndexRequireBindings(ast) {
  const bindings = new Map();
  walkAstNodes(ast, (node) => {
    if (node.type !== 'VariableDeclarator') return;
    const spec = extractRequireSpec(node.init);
    if (spec) bindPatternNames(node.id, spec, bindings);
  });
  return bindings;
}

function collectNodeSpecsAndIds(argNode, bindings, specs) {
  walkAstNodes(argNode, (node) => {
    const spec = extractRequireSpec(node);
    if (spec) specs.add(spec);
    if (node.type === 'Identifier' && bindings.has(node.name)) {
      specs.add(bindings.get(node.name));
    }
  });
}

function pathMatchesPrefixes(routePath, prefixes) {
  return Boolean(routePath) && prefixes.some(
    (p) => routePath === p || routePath.startsWith(`${p}/`) || p.startsWith(`${routePath}/`),
  );
}

function extractIndexPublicRequires(sourceText, indexPrefixes) {
  if (!sourceText || !indexPrefixes || indexPrefixes.length === 0) return [];
  const ast = parseScriptAst(sourceText);
  const bindings = collectIndexRequireBindings(ast);
  const specs = new Set();
  walkAstNodes(ast, (node) => {
    const bases = expressRouteBases(node);
    if (bases.length === 0) return;
    const hasMatch = bases.some((b) => pathMatchesPrefixes(b.replace(/^\S+\s+/, ''), indexPrefixes));
    if (!hasMatch) return;
    for (const arg of (node.arguments || []).slice(1)) {
      collectNodeSpecsAndIds(arg, bindings, specs);
    }
  });
  return [...specs];
}

/**
 * Build Map<relPath, Set<owner>> covering allowlisted routers, their relative
 * `require` modules, and relative modules mounted on allowlisted paths inside
 * server/index.js (without expanding unrelated admin requires in server/index.js).
 */
function buildPublicSurfaceMap(allowlist, readFileFn, existsFn) {
  const routers = [...new Set((allowlist && allowlist.mounts || []).map((m) => m.router).filter(Boolean))];
  const indexPrefixes = extractIndexAllowlistPrefixes(allowlist);
  const watched = new Map();
  const add = (file, owner) => {
    if (!watched.has(file)) watched.set(file, new Set());
    watched.get(file).add(owner);
  };

  for (const router of routers) {
    add(router, router);
    const text = readFileFn(router);
    if (!text) continue;
    const specs = router === 'server/index.js'
      ? extractIndexPublicRequires(text, indexPrefixes)
      : extractRelativeRequires(text);
    for (const spec of specs) {
      const resolved = resolveRelativeModule(router, spec, existsFn);
      if (resolved) add(resolved, router);
    }
  }
  return watched;
}

function mergeSurfaceMaps(a, b) {
  const out = new Map();
  for (const src of [a, b]) {
    if (!src) continue;
    for (const [file, owners] of src.entries()) {
      if (!out.has(file)) out.set(file, new Set());
      for (const o of owners) out.get(file).add(o);
    }
  }
  return out;
}

function parseScriptAst(sourceText) {
  try {
    return acorn.parse(sourceText, { ecmaVersion: 'latest', sourceType: 'script' });
  } catch {
    return acorn.parse(sourceText, { ecmaVersion: 'latest', sourceType: 'module' });
  }
}

function propertyKeyString(key) {
  if (!key) return null;
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'Literal' && key.value !== undefined) return String(key.value);
  return null;
}

function collectObjectKeyPaths(objNode, out, prefix = '') {
  if (!objNode || objNode.type !== 'ObjectExpression') return;
  for (const prop of objNode.properties || []) {
    if (prop.type !== 'Property') continue;
    const name = propertyKeyString(prop.key);
    if (!name) continue;
    const fullPath = prefix ? `${prefix}.${name}` : name;
    out.add(fullPath);
    if (prop.value && prop.value.type === 'ObjectExpression') {
      collectObjectKeyPaths(prop.value, out, fullPath);
    }
  }
}

function recordCallContract(node, snap) {
  const callee = node.callee;
  if (!callee || callee.type !== 'MemberExpression') return;
  const method = propertyKeyString(callee.property);
  const arg0 = node.arguments && node.arguments[0];
  if (!arg0) return;
  if (method === 'status' && arg0.type === 'Literal' && typeof arg0.value === 'number' && arg0.value >= 400 && arg0.value < 600) {
    snap.statuses.add(String(arg0.value));
  } else if (method === 'json' && arg0.type === 'ObjectExpression') {
    collectObjectKeyPaths(arg0, snap.jsonKeys);
  }
}

function recordNodeContract(node, snap) {
  if (node.type === 'Identifier' && GATE_RE.test(node.name)) snap.gates.add(node.name);
  else if (node.type === 'Literal' && typeof node.value === 'string' && GATE_RE.test(node.value)) snap.gates.add(node.value);
  else if (node.type === 'Property' && propertyKeyString(node.key) === 'code'
      && node.value && node.value.type === 'Literal' && typeof node.value.value === 'string') {
    snap.codes.add(node.value.value);
  } else if (node.type === 'CallExpression') {
    recordCallContract(node, snap);
  }
}

function extractLiteralPaths(arg0) {
  if (!arg0) return [];
  const items = arg0.type === 'ArrayExpression' ? (arg0.elements || []) : [arg0];
  return items
    .filter((el) => el && el.type === 'Literal' && typeof el.value === 'string' && el.value.startsWith('/'))
    .map((el) => el.value);
}

function expressRouteBases(node) {
  if (node.type !== 'CallExpression') return [];
  const callee = node.callee;
  if (!callee || callee.type !== 'MemberExpression') return [];
  const obj = callee.object;
  if (!obj || obj.type !== 'Identifier' || (obj.name !== 'router' && obj.name !== 'app')) return [];
  const method = propertyKeyString(callee.property);
  if (!method || !HTTP_METHODS.has(method)) return [];
  const arg0 = node.arguments && node.arguments[0];
  const paths = extractLiteralPaths(arg0);
  if (paths.length === 0 && method === 'use' && arg0) return ['USE /'];
  return paths.map((p) => `${method.toUpperCase()} ${p}`);
}

function middlewareArgsOf(node) {
  const args = (node && node.arguments) || [];
  return extractLiteralPaths(args[0]).length > 0 ? args.slice(1) : args;
}

function hasAuthMiddlewareArg(node) {
  return middlewareArgsOf(node).some((a) => {
    if (a.type === 'Identifier') return AUTH_MIDDLEWARE_RE.test(a.name);
    if (a.type === 'CallExpression' && a.callee && a.callee.type === 'Identifier') {
      return AUTH_MIDDLEWARE_RE.test(a.callee.name);
    }
    return false;
  });
}

function routeScopeLabels(node, counts) {
  const bases = expressRouteBases(node);
  if (bases.length > 0) {
    const authed = hasAuthMiddlewareArg(node);
    return bases.map((base) => {
      const n = (counts.get(base) || 0) + 1;
      counts.set(base, n);
      return { label: `${base}#${n}`, authed };
    });
  }
  if ((node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression') && node.id && node.id.name) {
    const base = `fn:${node.id.name}`;
    const n = (counts.get(base) || 0) + 1;
    counts.set(base, n);
    return [{ label: `${base}#${n}`, authed: false }];
  }
  return [];
}

function emptySnap() {
  return {
    gates: new Set(),
    statuses: new Set(),
    codes: new Set(),
    jsonKeys: new Set(),
    middlewares: [],
  };
}

function formatMiddlewareArg(arg) {
  if (!arg) return null;
  if (arg.type === 'Identifier') return arg.name;
  const reqSpec = extractRequireSpec(arg);
  if (arg.type === 'CallExpression' && reqSpec) return `require('${reqSpec}')`;
  if (arg.type === 'MemberExpression') {
    const obj = formatMiddlewareArg(arg.object);
    const prop = propertyKeyString(arg.property);
    return obj && prop ? `${obj}.${prop}` : obj;
  }
  if (arg.type === 'CallExpression') {
    const callee = formatMiddlewareArg(arg.callee);
    return callee ? `${callee}()` : null;
  }
  return null;
}

function recordRouteMiddlewares(node, snap) {
  if (!node || node.type !== 'CallExpression') return;
  for (const arg of middlewareArgsOf(node)) {
    const mw = formatMiddlewareArg(arg);
    if (mw) snap.middlewares.push(mw);
  }
}

function extractIndexAllowlistPrefixes(allowlist) {
  const prefixes = new Set();
  for (const m of (allowlist && allowlist.mounts) || []) {
    if (m.mount && m.mount !== '/') prefixes.add(m.mount);
    if (m.router !== 'server/index.js') continue;
    for (const r of m.routes || []) {
      const match = /^(?:USE|GET|POST|PUT|PATCH|DELETE|ALL)\s+(\/\S*)/.exec(String(r || ''));
      if (match && match[1] !== '/') prefixes.add(match[1]);
    }
  }
  return [...prefixes].sort();
}

function walkScopedAst(node, scopes, counts, byScope, authedScopes) {
  if (!node || typeof node !== 'object') return;
  const labels = routeScopeLabels(node, counts);
  const activeScopes = labels.length > 0 ? labels.map((l) => l.label) : scopes;
  for (const item of labels) {
    if (item.authed) authedScopes.add(item.label);
  }
  for (const s of activeScopes) {
    if (!byScope.has(s)) byScope.set(s, emptySnap());
    const snap = byScope.get(s);
    recordNodeContract(node, snap);
    if (labels.length > 0) recordRouteMiddlewares(node, snap);
  }

  for (const val of Object.values(node)) {
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item && typeof item.type === 'string') walkScopedAst(item, activeScopes, counts, byScope, authedScopes);
      }
    } else if (val && typeof val.type === 'string') {
      walkScopedAst(val, activeScopes, counts, byScope, authedScopes);
    }
  }
}

function scopePathOf(scope) {
  const m = /^(?:USE|GET|POST|PUT|PATCH|DELETE|ALL)\s+(\/\S*?)#\d+$/.exec(scope);
  return m ? m[1] : null;
}

function matchesAllowlistedPrefix(scope, prefixes) {
  return pathMatchesPrefixes(scopePathOf(scope), prefixes);
}

function useScopeCoversAllowed(scope, sp, routerPaths) {
  if (!/^USE\s/.test(scope)) return false;
  if (sp === '/') return true;
  for (const rp of routerPaths) {
    if (rp === sp || rp.startsWith(`${sp}/`)) return true;
  }
  return false;
}

function extractScopedSnapshots(sourceText, fileRel = '', filterOpts = {}) {
  const byScope = new Map();
  if (!sourceText) return byScope;
  const ast = parseScriptAst(sourceText);
  const authedScopes = new Set();
  walkScopedAst(ast, ['(module)'], new Map(), byScope, authedScopes);

  const indexPrefixes = filterOpts.indexPrefixes || [];
  if (fileRel === 'server/index.js') {
    for (const scope of [...byScope.keys()]) {
      if (!matchesAllowlistedPrefix(scope, indexPrefixes)) byScope.delete(scope);
    }
    return byScope;
  }

  const routerPaths = filterOpts.routerAllowed && filterOpts.routerAllowed.get(fileRel);
  if (routerPaths && routerPaths.size > 0) {
    for (const scope of [...byScope.keys()]) {
      const sp = scopePathOf(scope);
      if (sp && !routerPaths.has(sp) && authedScopes.has(scope) && !useScopeCoversAllowed(scope, sp, routerPaths)) {
        byScope.delete(scope);
      }
    }
  }
  return byScope;
}

function setsDiffer(a, b) {
  if (a.size !== b.size) return true;
  for (const v of a) if (!b.has(v)) return true;
  return false;
}

function arraysDiffer(a, b) {
  if (a.length !== b.length) return true;
  return a.some((v, i) => v !== b[i]);
}

function diffSingleScope(baseSnap, headSnap) {
  const reasons = [];
  if (setsDiffer(baseSnap.gates, headSnap.gates)) reasons.push('GATE_* reads changed');
  if (setsDiffer(baseSnap.statuses, headSnap.statuses)) reasons.push('4xx/5xx status codes changed');
  if (setsDiffer(baseSnap.codes, headSnap.codes)) reasons.push('error code literals changed');
  if (setsDiffer(baseSnap.jsonKeys, headSnap.jsonKeys)) reasons.push('.json() response keys changed');
  if (arraysDiffer(baseSnap.middlewares, headSnap.middlewares)) reasons.push('route middleware/handlers changed');
  return reasons;
}

function isRouteScope(scope) {
  return /^(?:GET|POST|PUT|PATCH|DELETE|ALL|USE)\s/.test(scope);
}

function diffScopedSnapshots(baseMap, headMap) {
  const scopes = new Set([...baseMap.keys(), ...headMap.keys()]);
  const notes = [];
  for (const scope of [...scopes].sort()) {
    const inBase = baseMap.has(scope);
    const inHead = headMap.has(scope);
    if (isRouteScope(scope) && inBase !== inHead) {
      notes.push(`${scope}: route ${inHead ? 'added' : 'removed'}`);
      continue;
    }
    const reasons = diffSingleScope(baseMap.get(scope) || emptySnap(), headMap.get(scope) || emptySnap());
    if (reasons.length > 0) notes.push(`${scope}: ${reasons.join(', ')}`);
  }
  return notes;
}

function findContractTouchViolations(changedFiles, readBaseFn, readHeadFn, watchedMap, filterOpts = {}, contractsDocExistsAtHead = true) {
  if (contractsDocExistsAtHead && (changedFiles || []).includes(CONTRACTS_DOC)) return [];
  const violations = [];
  for (const file of changedFiles || []) {
    const owners = watchedMap.get(file);
    if (!owners) continue;
    try {
      const notes = diffScopedSnapshots(
        extractScopedSnapshots(readBaseFn(file), file, filterOpts),
        extractScopedSnapshots(readHeadFn(file), file, filterOpts),
      );
      if (notes.length > 0) {
        violations.push({ file, owners: [...owners].sort(), sample: notes.slice(0, 3).join('; ') });
      }
    } catch (e) {
      violations.push({ file, owners: [...owners].sort(), sample: `parse failed: ${e.message}` });
    }
  }
  return violations;
}

function gitShow(rev, file) {
  try {
    return execFileSync('git', ['show', `${rev}:${file}`], {
      cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    return '';
  }
}

function gitBlobSet(rev, subdir = 'server/') {
  try {
    const out = execFileSync('git', ['ls-tree', '-r', '--full-tree', '--name-only', rev, subdir], {
      cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    });
    return new Set(out.split('\n').map((s) => s.trim()).filter(Boolean));
  } catch {
    return new Set();
  }
}

function mergeRouterPaths(a, b) {
  const out = new Map();
  for (const src of [a, b]) {
    if (!src) continue;
    for (const [k, s] of src.entries()) {
      if (!out.has(k)) out.set(k, new Set());
      for (const v of s) out.get(k).add(v);
    }
  }
  return out;
}

function surfaceForRev(rev) {
  const raw = gitShow(rev, ALLOWLIST_REL);
  if (!raw) return { map: new Map(), prefixes: [], routerAllowed: new Map() };
  const allowlist = JSON.parse(raw);
  const blobs = gitBlobSet(rev, 'server/');
  const map = buildPublicSurfaceMap(allowlist, (rel) => gitShow(rev, rel), (rel) => blobs.has(rel));
  return {
    map,
    prefixes: extractIndexAllowlistPrefixes(allowlist),
    routerAllowed: extractRouterAllowedSuffixes(allowlist),
  };
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`[public-contract] note: ${e.message} — skipping.`);
    reportOutcome('crashed', e.message);
    return 0;
  }

  let mergeBase;
  let changed;
  try {
    mergeBase = execFileSync('git', ['merge-base', opts.base, opts.head], {
      cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    changed = execFileSync('git', ['diff', '--name-only', '--diff-filter=ACMRD', mergeBase, opts.head], {
      cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).split('\n').map((s) => s.trim()).filter(Boolean);
  } catch (e) {
    console.error(`[public-contract] note: git diff failed (${e.message}) — skipping.`);
    reportOutcome('skipped', 'git could not compare the commit with the base');
    return 0;
  }

  if (!changed.some((f) => SERVER_JS_RE.test(f))) {
    console.error('[public-contract] OK: no changed server JS files.');
    reportOutcome('none');
    return 0;
  }
  const contractsExistsAtHead = gitBlobSet(opts.head, CONTRACTS_DOC).has(CONTRACTS_DOC);
  if (contractsExistsAtHead && changed.includes(CONTRACTS_DOC)) {
    console.error('[public-contract] OK: public-route-contracts.md updated.');
    reportOutcome('ran', 'contract doc updated');
    return 0;
  }

  const baseInfo = surfaceForRev(mergeBase);
  const headInfo = surfaceForRev(opts.head);
  const watched = mergeSurfaceMaps(baseInfo.map, headInfo.map);
  const filterOpts = {
    indexPrefixes: [...new Set([...baseInfo.prefixes, ...headInfo.prefixes])],
    routerAllowed: mergeRouterPaths(baseInfo.routerAllowed, headInfo.routerAllowed),
  };
  const violations = findContractTouchViolations(
    changed,
    (rel) => gitShow(mergeBase, rel),
    (rel) => gitShow(opts.head, rel),
    watched,
    filterOpts,
    contractsExistsAtHead,
  );
  if (violations.length === 0) {
    console.error('[public-contract] OK: no undocumented public-route contract touches.');
    reportOutcome('ran', 'passed');
    return 0;
  }

  console.error(`[public-contract] BLOCKED: public route contract signals changed without updating ${CONTRACTS_DOC}:`);
  for (const v of violations) {
    console.error(`[public-contract]   ${v.file} (routes: ${v.owners.join(', ')})  detail: ${v.sample}`);
  }
  console.error(`[public-contract] Update ${CONTRACTS_DOC} in the same PR (or bypass with SKIP_PUBLIC_CONTRACT_CHECK=1).`);
  reportOutcome('blocked', `${violations.length} public route file(s) changed without the contract doc`);
  return 1;
}

if (require.main === module) {
  process.exit(main());
}

module.exports = {
  CONTRACTS_DOC,
  buildPublicSurfaceMap,
  extractIndexAllowlistPrefixes,
  extractRouterAllowedSuffixes,
  mergeSurfaceMaps,
  extractScopedSnapshots,
  diffScopedSnapshots,
  findContractTouchViolations,
};
