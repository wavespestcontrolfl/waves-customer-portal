'use strict';
// Warn-only code health checks: layer direction + copied functions (owner 2026-12-22). Compares merge-base with head; no baseline file.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { parseTestAst: parseAst } = require('./test-guards');
const CODE_RX = /^(?:server|client\/src|packages|shared)\/.*\.[cm]?[jt]sx?$/;
const SKIP_RX = /(?:^|\/)(?:tests|__tests__|__mocks__|__fixtures__|contract-tests|fixtures|dev-preview)\/|\.(?:test|spec)\.[^/]+$|^server\/models\/(?:migrations|seeds)\/|^server\/scripts\/|^packages\/[^/]+\/scripts\//;
const FN_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression', 'ObjectMethod', 'ClassMethod']);
const SKIP_KEYS = new Set(['type', 'loc', 'start', 'end', 'range', 'extra', 'tokens', 'comments', 'errors', 'leadingComments', 'trailingComments', 'innerComments', 'shorthand']);
const CACHE_FILE = 'code-similarity-cache-v1.json';
const ANON = '(anonymous)';
const ADVICE = 'Reuse an existing helper if practical, or leave untouched copies alone in a hotfix — do not migrate unrelated callers.';
const isRuntimeFile = (file) => CODE_RX.test(file) && !SKIP_RX.test(file);
const LAYER_RULES = [
  { id: 'no-cross-side', from: /^client\/src\//, to: /^server(?:\/|$)/ },
  { id: 'no-cross-side', from: /^server\//, to: /^client\/src(?:\/|$)/ },
  { id: 'no-package-leak', from: /^(?:packages|shared)\//, to: /^(?:server|client\/src)(?:\/|$)/ },
  { id: 'no-low-to-service', from: /^server\/(?:(?:config|utils|models|schemas|constants|data)\/|knexfile\.js$|services\/logger\.js$)/, to: /^server\/(?:services|routes|sockets|middleware)(?:\/|$)/, allowed: /^server\/services\/logger(?:\.js)?$/ },
  { id: 'no-service-to-http', from: /^server\/services\/(?!(?:logger|scheduler)\.js$)/, to: /^server\/(?:routes|sockets|middleware)(?:\/|$)/ },
  { id: 'no-client-low-to-pages', from: /^client\/src\/(?!lib\/adminRoutePreload\.js$)(?:lib|utils|hooks|components\/ui)\//, to: /^client\/src\/pages(?:\/|$)/ },
];
const layerRule = (from, to) => LAYER_RULES.find((r) => r.from.test(from) && r.to.test(to) && !r.allowed?.test(to))?.id || null;
const stripExt = (file) => file.replace(/(?:\/index)?\.[cm]?[jt]sx?$/, '');
function walk(node, visit, parent = null, depth = 0) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const child of node) walk(child, visit, parent, depth); return; }
  if (node.type) visit(node, parent, depth);
  const inner = FN_TYPES.has(node.type) || node.type === 'ClassPrivateMethod' ? depth + 1 : depth;
  for (const key of Object.keys(node)) if (!SKIP_KEYS.has(key)) walk(node[key], visit, node, inner);
}
/** [{ spec, kind, line }]. import('...') is left out on purpose: lazy route chunks may point anywhere. */
function extractImports(ast) {
  const out = [];
  walk(ast, (n, parent, depth) => {
    if (/^(?:Import|ExportNamed|ExportAll)Declaration$/.test(n.type) && n.source) {
      if (n.importKind !== 'type' && n.exportKind !== 'type') out.push({ spec: n.source.value, kind: 'load-time', line: n.loc.start.line });
    } else if (n.type === 'CallExpression' && n.callee.name === 'require' && n.arguments[0]?.type === 'StringLiteral') {
      out.push({ spec: n.arguments[0].value, kind: depth ? 'lazy' : 'load-time', line: n.loc.start.line });
    }
  });
  return out;
}
function resolveSpec(file, rawSpec, aliases = new Map()) {
  const spec = rawSpec.replace(/\?.*$/, '');
  if (spec.startsWith('.')) return path.posix.join(path.posix.dirname(file), spec);
  return spec.startsWith('@waves/') ? `packages/${spec.slice(7)}` : aliases.get(spec) || null;
}
const layerInversions = (file, imports, aliases) => imports.flatMap((imp) => {
  const target = resolveSpec(file, imp.spec, aliases);
  const rule = target && layerRule(file, target);
  return rule ? [{ rule, file, line: imp.line, kind: imp.kind, target }] : [];
});
function patternNames(p, out) {
  if (p?.type === 'Identifier') out.add(p.name);
  else if (p) (p.properties || p.elements || [p.value || p.left || p.argument]).forEach((x) => patternNames(x, out));
}
function localNames(fn) {
  const names = new Set();
  walk(fn, (n) => {
    if (FN_TYPES.has(n.type)) n.params.forEach((p) => patternNames(p, names));
    if (n.type === 'CatchClause') patternNames(n.param, names);
    if (['VariableDeclarator', 'FunctionDeclaration', 'FunctionExpression', 'ClassDeclaration'].includes(n.type)) patternNames(n.id, names);
  });
  return new Map([...names].map((name) => [name, null]));
}
const LEAVES = {
  StringLiteral: (n) => [`S:${n.value}`, 'STR'],
  NumericLiteral: (n) => [`N:${n.value}`, 'NUM'],
  TemplateElement: (n) => [`T:${n.value.raw}`, 'TPL'],
  JSXText: (n) => (n.value.trim() ? [`J:${n.value.trim().replace(/\s+/g, ' ')}`, 'JTXT'] : []),
  Identifier: (n, ctx) => {
    if (n.name === ctx.self) return ['$self'];
    if (!ctx.locals.has(n.name)) return [`I:${n.name}`];
    if (ctx.locals.get(n.name) === null) { ctx.locals.set(n.name, `$${ctx.next}`); ctx.next += 1; }
    return [`I:${n.name}`, ctx.locals.get(n.name)];
  },
};
const keyText = (key) => key?.name ?? key?.value ?? key?.id?.name;
function serialize(node, ctx) {
  const emit = (exact, shape = exact) => { ctx.exact.push(exact); ctx.shape.push(shape); };
  if (node === null || typeof node !== 'object') { emit(`=${node}`); return; }
  if (Array.isArray(node)) { emit('['); node.forEach((c) => serialize(c, ctx)); emit(']'); return; }
  ctx.nodes += 1;
  const leaf = LEAVES[node.type]?.(node, ctx);
  if (leaf) { if (leaf.length) emit(...leaf); return; }
  emit(node.type);
  const keyField = node.computed ? null : (/MemberExpression$/.test(node.type) ? 'property' : (node.key && 'key'));
  if (keyField) emit(`PK:${keyText(node[keyField])}`);
  for (const key of Object.keys(node)) {
    if (SKIP_KEYS.has(key) || key === keyField || node[key] === undefined) continue;
    emit(key);
    serialize(node[key], ctx);
  }
}
function hashFunction(fn, self) {
  const ctx = { self, locals: localNames(fn), next: 0, nodes: 0, exact: [], shape: [] };
  serialize([Boolean(fn.async), Boolean(fn.generator), fn.params, fn.body], ctx);
  const sha1 = (tokens) => crypto.createHash('sha1').update(tokens.join('\u0001')).digest('hex');
  return { nodes: ctx.nodes, exactHash: sha1(ctx.exact), shapeHash: sha1(ctx.shape) };
}
/** `router.get('/x', fn)` is named "get /x", so one route handler is never confused with another. */
function functionName(fn, parent) {
  const route = parent?.type === 'CallExpression' && parent.arguments[0]?.value;
  if (route) return `${keyText(parent.callee.property || parent.callee) || 'call'} ${route}`;
  return String([fn.id, fn.key, parent?.id, parent?.key, parent?.left?.property, parent?.left].map(keyText).find((name) => name !== undefined) ?? ANON);
}
/** codeLines[n] = lines up to n that hold more than whitespace or a comment. */
function codeLineCounts(src, comments) {
  let text = ''; let at = 0;
  for (const c of comments || []) { text += src.slice(at, c.start) + src.slice(c.start, c.end).replace(/[^\n]/g, ' '); at = c.end; }
  const counts = [0];
  (text + src.slice(at)).split('\n').forEach((l) => counts.push(counts[counts.length - 1] + (l.trim() ? 1 : 0)));
  return counts;
}
function extractFunctions(ast, src) {
  const counts = codeLineCounts(src, ast.comments);
  const out = [];
  walk(ast, (n, parent) => {
    if (!FN_TYPES.has(n.type)) return;
    const startLine = n.loc.start.line; const lines = n.loc.end.line - startLine + 1;
    if (lines < 10 || counts[n.loc.end.line] - counts[startLine - 1] < 7) return;
    const name = functionName(n, parent);
    const { nodes, exactHash, shapeHash } = hashFunction(n, name);
    if (nodes >= 30) out.push({ name, startLine, lines, exactHash, shapeHash });
  });
  return out;
}
function analyzeSource(src, file) {
  const ast = parseAst(src, file);
  return ast ? { imports: extractImports(ast), fns: extractFunctions(ast, src) } : { imports: [], fns: [] };
}
const checkDeadline = (deadline) => { if (Date.now() >= deadline) throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }); };
function makeGit(cwd, env = process.env, deadline = Infinity) {
  return (args, input = '') => {
    checkDeadline(deadline);
    return execFileSync('git', args, { cwd, env, input, timeout: deadline === Infinity ? undefined : Math.max(1, deadline - Date.now()), maxBuffer: 1024 ** 3, stdio: ['pipe', 'pipe', 'ignore'] });
  };
}
/** [{ status, oldPath, oldSha, file, sha }] for merge-base..head. */
function changedFiles(git, mergeBase, headRef) {
  const parts = git(['diff', '--raw', '-z', '--no-abbrev', '-M', '--diff-filter=AMDR', mergeBase, headRef]).toString().split('\0');
  const out = [];
  for (let i = 0; i + 1 < parts.length;) {
    const [, , oldSha, sha, code] = parts[i].split(' ');
    const names = code[0] === 'R' ? 2 : 1;
    out.push({ status: code[0], oldPath: parts[i + 1], oldSha, file: parts[i + names], sha });
    i += names + 1;
  }
  return out;
}
/** Map of runtime file -> blob sha. */
function listTree(git, ref) {
  return new Map(git(['ls-tree', '-r', '-z', ref, '--', 'server', 'client/src', 'packages', 'shared']).toString().split('\0').flatMap((row) => {
    const [meta, file] = row.split('\t');
    return file && meta.startsWith('100') && isRuntimeFile(file) ? [[file, meta.split(' ')[2]]] : [];
  }));
}
function readBlobs(git, shas, onBlob) {
  for (let i = 0; i < shas.length; i += 100) {
    const buf = git(['cat-file', '--batch'], shas.slice(i, i + 100).join('\n'));
    for (let pos = 0; pos < buf.length;) {
      const eol = buf.indexOf(10, pos);
      const [sha, type, size] = buf.toString('utf8', pos, eol).split(' ');
      if (type !== 'blob') throw new Error(`cannot read ${sha}`);
      const end = eol + 1 + Number(size);
      onBlob(sha, buf.toString('utf8', eol + 1, end));
      pos = end + 1;
    }
  }
}
const commonDir = (git, cwd) => path.resolve(cwd, git(['rev-parse', '--git-common-dir']).toString().trim());
function readCache(file) {
  try { const c = JSON.parse(fs.readFileSync(file, 'utf8')); return c.blobs && typeof c.blobs === 'object' ? c.blobs : {}; } catch { return {}; }
}
function writeCache(file, blobs, live) {
  const keys = Object.keys(blobs);
  const kept = keys.length > 20000 ? Object.fromEntries(keys.filter((k) => live.has(k)).map((k) => [k, blobs[k]])) : blobs;
  const tmp = `${file}.${process.pid}.tmp`;
  try { fs.writeFileSync(tmp, JSON.stringify({ blobs: kept })); fs.renameSync(tmp, file); } catch { fs.rmSync(tmp, { force: true }); }
}
/** blob sha -> { imports, fns } for every [file, sha]. What was parsed is saved even when time runs out, so the next run gets further. */
function analyzeBlobs(git, cwd, entries, deadline = Infinity) {
  const cacheFile = path.join(commonDir(git, cwd), CACHE_FILE);
  const blobs = readCache(cacheFile);
  const fileOf = new Map(entries.map(([file, sha]) => [sha, file]));
  const missing = [...fileOf.keys()].filter((sha) => !Array.isArray(blobs[sha]?.fns) || !Array.isArray(blobs[sha]?.imports));
  try {
    readBlobs(git, missing, (sha, src) => { checkDeadline(deadline); blobs[sha] = analyzeSource(src, fileOf.get(sha)); });
  } finally { if (missing.length) writeCache(cacheFile, blobs, fileOf); }
  return blobs;
}
/** Vite's '@name' -> repo path. */
function readAliases(git, ref) {
  try {
    const src = git(['show', `${ref}:client/vite.config.js`]).toString();
    return new Map([...src.matchAll(/'(@[\w-]+)':\s*fileURLToPath\(new URL\('([^']+)'/g)].map((m) => [m[1], path.posix.join('client', m[2])]));
  } catch { return new Map(); }
}
/** Forbidden imports that head has and the same file at the merge-base did not. A moved target is not a new import. */
function diffLayerInversions(cwd, mergeBase, headRef, env) {
  const git = makeGit(cwd, env);
  const all = changedFiles(git, mergeBase, headRef);
  const changed = all.filter((c) => c.status !== 'D' && isRuntimeFile(c.file));
  if (!changed.length) return [];
  const aliases = readAliases(git, headRef);
  const moved = new Map(all.filter((c) => c.status === 'R').map((c) => [stripExt(c.oldPath), stripExt(c.file)]));
  const src = new Map();
  readBlobs(git, [...new Set(changed.flatMap((c) => (c.status === 'A' ? [c.sha] : [c.sha, c.oldSha])))], (sha, text) => src.set(sha, text));
  const edges = (sha, file) => { const ast = parseAst(src.get(sha), file); return ast ? layerInversions(file, extractImports(ast), aliases) : []; };
  return changed.flatMap((c) => {
    const before = new Set(c.status === 'A' ? [] : edges(c.oldSha, c.oldPath).map((e) => `${e.rule}|${moved.get(stripExt(e.target)) || stripExt(e.target)}`));
    return edges(c.sha, c.file).filter((e) => !before.has(`${e.rule}|${stripExt(e.target)}`));
  });
}
/** 'E:<exact>' and 'S:<shape>' -> [{ file, fn }] */
function groupByHash(tree, blobs) {
  const groups = new Map();
  const add = (key, member) => { if (groups.has(key)) groups.get(key).push(member); else groups.set(key, [member]); };
  for (const [file, sha] of tree) for (const fn of blobs[sha].fns) { add(`E:${fn.exactHash}`, { file, fn }); add(`S:${fn.shapeHash}`, { file, fn }); }
  return groups;
}
const fileCount = (members) => new Set((members || []).map((m) => m.file)).size;
const inside = (fn, ranges) => ranges.some((r) => r.startLine <= fn.startLine && fn.startLine + fn.lines <= r.startLine + r.lines);
const biggestFirst = (fns) => [...fns].sort((a, b) => b.lines - a.lines);
// A function without a name cannot be followed from one version to the next.
const sameNamed = (fn, fns) => (fn.name === ANON ? [] : fns.filter((f) => f.name === fn.name));
function newCopies(c, ctx) {
  const reported = [];
  for (const fn of biggestFirst(c.fns)) {
    const grew = (key) => fileCount(ctx.head.get(key)) >= 2 && fileCount(ctx.head.get(key)) > fileCount(ctx.base.get(key));
    const key = [`E:${fn.exactHash}`, `S:${fn.shapeHash}`].find(grew);
    const wasCopy = sameNamed(fn, c.baseFns).some((b) => fileCount(ctx.base.get(`S:${b.shapeHash}`)) >= 2);
    if (!key || wasCopy || inside(fn, reported)) continue;
    reported.push(fn);
    if (ctx.seen.has(`S:${fn.shapeHash}`)) continue;
    ctx.seen.add(`S:${fn.shapeHash}`);
    ctx.warnings.push({ kind: key[0] === 'E' ? 'Identical' : 'Same shape', file: c.file, name: fn.name, line: fn.startLine, lines: fn.lines, others: ctx.head.get(key).filter((m) => m.file !== c.file) });
  }
  return reported;
}
/** An edited function whose OLD text still lives in other files: the fix may be needed there too. Copies this branch also edited are left out. */
function siblingAlerts(c, ctx, flagged) {
  const reported = [];
  for (const old of biggestFirst(c.baseFns)) {
    const now = sameNamed(old, c.fns)[0];
    if (!now || inside(old, reported) || flagged.some((f) => f.name === old.name) || c.fns.some((f) => f.exactHash === old.exactHash)) continue;
    const others = (ctx.head.get(`S:${old.shapeHash}`) || []).filter((m) => m.file !== c.file && m.fn.exactHash !== now.exactHash && ctx.base.has(`E:${m.fn.exactHash}`));
    if (!others.length) continue;
    reported.push(old);
    ctx.siblings.push({ kind: 'Sibling copy', file: c.file, name: now.name, line: now.startLine, lines: now.lines, others });
  }
}
/** { skipped, reason?, warnings, siblings }. Never throws: any problem, or running past the budget, is a skip. */
function diffCodeSimilarity(cwd, mergeBase, headRef, { env, budgetMs = 15000 } = {}) {
  const deadline = Date.now() + budgetMs;
  try {
    const git = makeGit(cwd, env, deadline);
    const changed = changedFiles(git, mergeBase, headRef);
    const live = changed.filter((c) => c.status !== 'D' && isRuntimeFile(c.file));
    if (!live.length) return { skipped: false, warnings: [], siblings: [] };
    const head = listTree(git, headRef);
    const base = new Map(head);
    changed.forEach((c) => base.delete(c.file));
    changed.filter((c) => c.status !== 'A' && isRuntimeFile(c.oldPath)).forEach((c) => base.set(c.oldPath, c.oldSha));
    const blobs = analyzeBlobs(git, cwd, [...base, ...head], deadline);
    const ctx = { warnings: [], siblings: [], seen: new Set(), head: groupByHash(head, blobs), base: groupByHash(base, blobs) };
    const files = live.filter((c) => head.has(c.file)).map((c) => ({ file: c.file, fns: blobs[c.sha].fns, baseFns: c.status === 'A' ? [] : blobs[c.oldSha]?.fns || [] }));
    files.forEach((c) => siblingAlerts(c, ctx, newCopies(c, ctx)));
    return { skipped: false, warnings: ctx.warnings, siblings: ctx.siblings };
  } catch (err) {
    return { skipped: true, reason: err.code === 'ETIMEDOUT' ? 'timeout' : String(err.message).split('\n')[0], warnings: [], siblings: [] };
  }
}
function formatCopy(w) {
  const more = w.others.length > 4 ? ` (+${w.others.length - 4} more)` : '';
  return `${w.kind}: ${w.name} (${w.lines} lines) at ${w.file}:${w.line} also at ${w.others.slice(0, 4).map((m) => `${m.file}:${m.fn.startLine}`).join(', ')}${more}. ${ADVICE}`;
}
/** One line per run that warned, so the Jan 19 review can count false alarms. */
function logWarnings(cwd, headRef, env, { inversions, copies, messages }) {
  try {
    const git = makeGit(cwd, env);
    const count = (kind) => copies.warnings.filter((w) => w.kind === kind).length;
    fs.appendFileSync(path.join(commonDir(git, cwd), 'code-health-warnings.jsonl'), `${JSON.stringify({
      ts: new Date().toISOString(), sha: git(['rev-parse', headRef]).toString().trim(), branch: git(['branch', '--show-current']).toString().trim(),
      newLayerInversions: inversions.length, newIdentical: count('Identical'), newSameShape: count('Same shape'), siblingAlerts: copies.siblings.length, sample: messages[0],
    })}\n`);
  } catch { /* the log never changes a check */ }
}
/** Warns only, until CODE_HEALTH_BLOCK=1 makes new wrong-way imports stop the push. Copies are checked before a push, not in CI. */
function runCodeHealth(cwd, mergeBase, headRef, { env, skipSimilarity } = {}) {
  const res = { inversions: [], copies: { warnings: [], siblings: [] }, messages: [], notes: [], blocking: 0 };
  if (!mergeBase) return res;
  try { res.inversions = diffLayerInversions(cwd, mergeBase, headRef, env); } catch (err) { res.notes.push(`layer check skipped: ${String(err.message).split('\n')[0]}`); }
  if (!process.env.CI && !process.env.GITHUB_ACTIONS && !skipSimilarity) res.copies = diffCodeSimilarity(cwd, mergeBase, headRef, { env });
  if (res.copies.skipped) res.notes.push(`copied-function check skipped: ${res.copies.reason} (npm run audit:duplicates fills its cache)`);
  res.messages = [...res.inversions.map((v) => `${v.rule} (${v.kind}): ${v.file}:${v.line} imports ${v.target}`), ...[...res.copies.warnings, ...res.copies.siblings].map(formatCopy)];
  if (process.env.CODE_HEALTH_BLOCK === '1') res.blocking = res.inversions.length;
  if (res.messages.length) logWarnings(cwd, headRef, env, res);
  return res;
}
module.exports = {
  ADVICE, CACHE_FILE, LAYER_RULES, isRuntimeFile, resolveSpec, layerInversions, analyzeSource, makeGit, listTree, readAliases,
  analyzeBlobs, groupByHash, fileCount, inside, diffLayerInversions, diffCodeSimilarity, runCodeHealth,
};
