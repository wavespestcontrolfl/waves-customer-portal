#!/usr/bin/env node
'use strict';
/**
 * Pre-push check (Codex lessons Nov 30 Draft #7):
 * When the branch touches an allowlisted public route handler (or a module it
 * directly requires) and changes GATE_* reads, `code: '...'` literals,
 * `.status(4xx|5xx)` responses, or `.json({ ... })` response keys (including
 * multiline responses) without updating `docs/public-route-contracts.md`,
 * exit 1 and list the affected files.
 *
 * Bypass: SKIP_PUBLIC_CONTRACT_CHECK=1 git push
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const acorn = require('acorn');

const REPO_ROOT = path.resolve(__dirname, '..');
const ALLOWLIST_PATH = path.join(REPO_ROOT, 'server', 'config', 'public-route-allowlist.json');
const CONTRACTS_DOC = 'docs/public-route-contracts.md';
const GATE_RE = /^GATE_[A-Z0-9_]+$/;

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
  const candidates = [base, `${base}.js`, `${base}.cjs`, `${base}.mjs`, `${base}/index.js`];
  return candidates.find((c) => existsFn(c)) || null;
}

function extractRelativeRequires(sourceText) {
  const specs = [];
  const re = /\brequire\(\s*['"](\.\.?\/[^'"]+)['"]\s*\)/g;
  for (const m of String(sourceText || '').matchAll(re)) specs.push(m[1]);
  return specs;
}

/**
 * Build Map<watchedRelPath, Set<owningRouterRelPath>> from public-route-allowlist.json.
 * Excludes server/index.js from direct-require expansion so admin routes mounted
 * in server/index.js are not misclassified as public route dependencies.
 */
function buildPublicSurfaceMap(allowlist, readFileFn, existsFn) {
  const routers = [...new Set((allowlist && allowlist.mounts || []).map((m) => m.router).filter(Boolean))];
  const watched = new Map();
  const add = (file, owner) => {
    if (!watched.has(file)) watched.set(file, new Set());
    watched.get(file).add(owner);
  };

  for (const router of routers) {
    add(router, router);
    if (router === 'server/index.js') continue;
    const text = readFileFn(router);
    if (!text) continue;
    for (const spec of extractRelativeRequires(text)) {
      const resolved = resolveRelativeModule(router, spec, existsFn);
      if (resolved) add(resolved, router);
    }
  }
  return watched;
}

function parseScriptAst(sourceText) {
  try {
    return acorn.parse(sourceText, { ecmaVersion: 'latest', sourceType: 'script' });
  } catch {
    return acorn.parse(sourceText, { ecmaVersion: 'latest', sourceType: 'module' });
  }
}

function walkAst(node, visitor) {
  if (!node || typeof node !== 'object') return;
  visitor(node);
  for (const val of Object.values(node)) {
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item && typeof item.type === 'string') walkAst(item, visitor);
      }
    } else if (val && typeof val.type === 'string') {
      walkAst(val, visitor);
    }
  }
}

function propertyKeyString(key) {
  if (!key) return null;
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'Literal' && key.value !== undefined) return String(key.value);
  return null;
}

function collectObjectKeys(objNode, out) {
  if (!objNode || objNode.type !== 'ObjectExpression') return;
  for (const prop of objNode.properties || []) {
    if (prop.type !== 'Property') continue;
    const name = propertyKeyString(prop.key);
    if (name) out.add(name);
    if (prop.value && prop.value.type === 'ObjectExpression') {
      collectObjectKeys(prop.value, out);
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
    collectObjectKeys(arg0, snap.jsonKeys);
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

function extractContractSnapshot(sourceText) {
  const snap = { gates: new Set(), statuses: new Set(), codes: new Set(), jsonKeys: new Set() };
  if (!sourceText) return snap;
  const ast = parseScriptAst(sourceText);
  walkAst(ast, (node) => recordNodeContract(node, snap));
  return snap;
}

function setsDiffer(a, b) {
  if (a.size !== b.size) return true;
  for (const v of a) if (!b.has(v)) return true;
  return false;
}

function diffContractSnapshots(baseSnap, headSnap) {
  const reasons = [];
  if (setsDiffer(baseSnap.gates, headSnap.gates)) reasons.push('GATE_* reads changed');
  if (setsDiffer(baseSnap.statuses, headSnap.statuses)) reasons.push('4xx/5xx status codes changed');
  if (setsDiffer(baseSnap.codes, headSnap.codes)) reasons.push('error code literals changed');
  if (setsDiffer(baseSnap.jsonKeys, headSnap.jsonKeys)) reasons.push('.json() response keys changed');
  return reasons;
}

function findContractTouchViolations(changedFiles, readBaseFn, readHeadFn, watchedMap) {
  if ((changedFiles || []).includes(CONTRACTS_DOC)) return [];
  const violations = [];
  for (const file of changedFiles || []) {
    const owners = watchedMap.get(file);
    if (!owners) continue;
    try {
      const baseSnap = extractContractSnapshot(readBaseFn(file));
      const headSnap = extractContractSnapshot(readHeadFn(file));
      const reasons = diffContractSnapshots(baseSnap, headSnap);
      if (reasons.length > 0) {
        violations.push({ file, owners: [...owners].sort(), sample: reasons.join(', ') });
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

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`[public-contract] note: ${e.message} — skipping.`);
    return 0;
  }
  if (!fs.existsSync(ALLOWLIST_PATH)) {
    console.error('[public-contract] allowlist missing — skipping.');
    return 0;
  }

  let mergeBase;
  let changed;
  try {
    mergeBase = execFileSync('git', ['merge-base', opts.base, opts.head], {
      cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    changed = execFileSync('git', ['diff', '--name-only', '--diff-filter=ACMR', mergeBase, opts.head], {
      cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).split('\n').map((s) => s.trim()).filter(Boolean);
  } catch (e) {
    console.error(`[public-contract] note: git diff failed (${e.message}) — skipping.`);
    return 0;
  }

  const allowlist = JSON.parse(fs.readFileSync(ALLOWLIST_PATH, 'utf8'));
  const readHead = (rel) => gitShow(opts.head, rel);
  const readBase = (rel) => gitShow(mergeBase, rel);
  const existsRel = (rel) => {
    try { return fs.statSync(path.join(REPO_ROOT, rel)).isFile(); } catch { return false; }
  };
  const watched = buildPublicSurfaceMap(allowlist, (rel) => readHead(rel) || readBase(rel), existsRel);
  const violations = findContractTouchViolations(changed, readBase, readHead, watched);
  if (violations.length === 0) {
    console.error('[public-contract] OK: no undocumented public-route contract touches.');
    return 0;
  }

  console.error(`[public-contract] BLOCKED: public route contract signals changed without updating ${CONTRACTS_DOC}:`);
  for (const v of violations) {
    console.error(`[public-contract]   ${v.file} (routes: ${v.owners.join(', ')})  detail: ${v.sample}`);
  }
  console.error(`[public-contract] Update ${CONTRACTS_DOC} in the same PR (or bypass with SKIP_PUBLIC_CONTRACT_CHECK=1).`);
  return 1;
}

if (require.main === module) {
  process.exit(main());
}

module.exports = {
  CONTRACTS_DOC,
  buildPublicSurfaceMap,
  extractContractSnapshot,
  diffContractSnapshots,
  findContractTouchViolations,
};
