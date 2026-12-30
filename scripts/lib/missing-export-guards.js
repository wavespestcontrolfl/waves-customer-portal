'use strict';
/**
 * Rule 26: no-missing-export (weekly sweep 2026-12-30, issue #12119 B6).
 *
 * A name taken from a relative `require` must be on what that module exports. The mistake reads as `undefined`, throws
 * only when the line runs, and a test that mocks the module with the name in it stays green.
 *
 * Seen: `const { a } = require('./m')`, `const M = require('./m')` then `M.a` or `const { a } = M`, and
 * `require('./m').a`, in runtime server code. Names are read from the source; no module is loaded.
 *
 * Not seen, on purpose: a module whose exports the source does not spell out (`module.exports = make()`), a name held in
 * a variable (`M[name]`), a module put in a variable later (`let M; M = require('./m')`), `.default` (the
 * `M.default || M` way to load either module format), and client code, where the Vite build already refuses an import
 * that is not exported.
 *
 * The misses that stood on 2026-12-30 are in a shrink-only baseline, locked in scripts/check-ai-fences.js.
 */
const fs = require('fs');
const path = require('path');
const { parseTestAst: parseCodeAst } = require('./test-guards');

const ROOT = path.resolve(__dirname, '../..');
const MISSING_EXPORT_BASELINE_REL = 'server/tests/fixtures/missing-export-baseline.json';
const MISSING_EXPORT_BASELINE_PATH = path.join(ROOT, MISSING_EXPORT_BASELINE_REL);

const SKIP_KEYS = new Set(['loc', 'start', 'end', 'tokens', 'comments', 'extra', 'leadingComments', 'trailingComments', 'innerComments']);
const SCOPE_TYPES = /^(?:Program|BlockStatement|SwitchStatement|StaticBlock|CatchClause|For(?:In|Of)?Statement|.*Function.*|ClassMethod|ClassPrivateMethod|ObjectMethod)$/;
// On every object, and on a module that exports a function or a class. `default`: see above.
const BUILT_IN = new Set([...Object.getOwnPropertyNames(Object.prototype), ...Object.getOwnPropertyNames(Function.prototype), 'prototype', 'default']);
// What express.Router() gives, for `module.exports = router`.
const ROUTER_NAMES = ['all', 'delete', 'get', 'handle', 'param', 'patch', 'post', 'put', 'route', 'stack', 'use'];

const isMember = (n) => n?.type === 'MemberExpression' || n?.type === 'OptionalMemberExpression';
const isId = (n, name) => n?.type === 'Identifier' && n.name === name;
// The literal name of a property or member, or null when it is worked out at run time.
function nameOf(key, computed) {
  if (!computed && key.type === 'Identifier') return key.name;
  return key.type === 'StringLiteral' ? key.value : null;
}
const memberName = (n) => nameOf(n.property, n.computed);
const isExports = (n) => isId(n, 'exports') || (isMember(n) && isId(n.object, 'module') && memberName(n) === 'exports');

function requiredSpec(n) {
  if (n?.type !== 'CallExpression' || !isId(n.callee, 'require')) return null;
  const spec = n.arguments[0]?.type === 'StringLiteral' ? n.arguments[0].value : '';
  return /^\.\.?(?:\/|$)/.test(spec) ? spec : null;
}

function children(node) {
  return Object.keys(node).filter((key) => !SKIP_KEYS.has(key)).flatMap((key) => node[key]).filter((n) => n && typeof n.type === 'string');
}

function patternNames(p) {
  if (!p) return [];
  if (p.type === 'Identifier') return [p.name];
  if (p.type === 'ObjectPattern') return p.properties.flatMap((prop) => patternNames(prop.value || prop.argument));
  if (p.type === 'ArrayPattern') return p.elements.flatMap(patternNames);
  return patternNames(p.left || p.argument);
}

function declare(statement, names) {
  if (statement?.type === 'VariableDeclaration') {
    for (const d of statement.declarations) {
      patternNames(d.id).forEach((name) => names.set(name, null));
      if (d.id.type === 'Identifier' && statement.kind === 'const') names.set(d.id.name, d.init);
    }
  } else if (/^(?:Function|Class)Declaration$/.test(statement?.type)) names.set(statement.id.name, statement);
}

// Name -> what it was declared as, for one scope. null: declared here, but not as something this check can follow.
function scopeNames(node) {
  const names = new Map();
  [...(node.params || []), node.param].forEach((p) => patternNames(p).forEach((name) => names.set(name, null)));
  if (/Expression$/.test(node.type) && node.id) names.set(node.id.name, null);
  const cases = (node.cases || []).flatMap((c) => c.consequent);
  [node.init, node.left, ...cases, ...(Array.isArray(node.body) ? node.body : [])].forEach((s) => declare(s, names));
  return names;
}

function lookup(name, scopes) {
  const scope = scopes.findLast((names) => names.has(name));
  return scope ? scope.get(name) : null;
}

const specOf = (n, scopes) => requiredSpec(n?.type === 'Identifier' ? lookup(n.name, scopes) : n);

function takenNames(node, parent, scopes) {
  if (isMember(node)) {
    // `M.a = ...` adds the name; it does not read it.
    const written = parent?.type === 'AssignmentExpression' && parent.left === node;
    return written ? null : { spec: specOf(node.object, scopes), names: [memberName(node)] };
  }
  const [pattern, from] = node.type === 'VariableDeclarator' ? [node.id, node.init] : [node.left, node.right];
  if (pattern?.type !== 'ObjectPattern') return null;
  return { spec: specOf(from, scopes), names: pattern.properties.filter((p) => p.key).map((p) => nameOf(p.key, p.computed)) };
}

// ---- What a module exports ----

// Adds what `value` puts on the exports. False: the source does not spell it out.
function addValue(shape, value, top) {
  const node = value?.type === 'Identifier' ? top.get(value.name) : value;
  if (value?.type === 'Identifier') shape.aliases.add(value.name);
  const spec = requiredSpec(node);
  if (spec) { shape.from.push(spec); return true; }
  if (node?.type === 'ObjectExpression') return addProperties(shape, node.properties, top);
  if (/^Class/.test(node?.type)) return addMembers(shape, node, true);
  if (node?.type === 'NewExpression') return addInstance(shape, top.get(node.callee.name));
  return node?.type === 'CallExpression' ? addCall(shape, node, top) : /Function/.test(node?.type);
}

function addCall(shape, { callee, arguments: args }, top) {
  const method = isMember(callee) ? memberName(callee) : callee.name;
  if (method === 'Router') return ROUTER_NAMES.every((name) => addName(shape, name));
  return method === 'freeze' && isId(callee.object, 'Object') && addValue(shape, args[0], top);
}

function addProperties(shape, properties, top) {
  return properties.every((p) => (p.type === 'SpreadElement' ? addValue(shape, p.argument, top) : addName(shape, nameOf(p.key, p.computed))));
}

const addName = (shape, name) => Boolean(name && shape.names.add(name));
function addMembers(shape, cls, isStatic) {
  const named = cls.body.body.filter((m) => Boolean(m.static) === isStatic && m.key && m.key.type !== 'PrivateName');
  return !cls.superClass && named.every((m) => addName(shape, nameOf(m.key, m.computed)));
}

// One instance of a class of this file: its methods, its fields and every `this.x = ...` in it.
function addInstance(shape, cls) {
  if (cls?.type !== 'ClassDeclaration') return false;
  const addThis = (n) => {
    if (n.type === 'AssignmentExpression' && isMember(n.left) && n.left.object.type === 'ThisExpression') addName(shape, memberName(n.left));
    children(n).forEach(addThis);
  };
  addThis(cls.body);
  return addMembers(shape, cls, false);
}

function readExports(ast, assignments, calls) {
  const top = scopeNames(ast.program);
  const shape = { names: new Set(), from: [], aliases: new Set(), open: false };
  const add = (ok) => { if (!ok) shape.open = true; };
  const whole = assignments.filter((n) => isExports(n.left) && !isExports(n.right));
  whole.forEach((n) => add(addValue(shape, n.right.type === 'AssignmentExpression' ? n.right.right : n.right, top)));
  const onExports = (n) => isExports(n) || (n?.type === 'Identifier' && shape.aliases.has(n.name));
  assignments.filter((n) => isMember(n.left) && onExports(n.left.object)).forEach((n) => add(addName(shape, memberName(n.left))));
  for (const { callee, arguments: args } of calls) {
    if (!args.some(onExports)) continue;
    const method = isMember(callee) && isId(callee.object, 'Object') ? memberName(callee) : null;
    if (method === 'assign') add(args.slice(1).every((arg) => addValue(shape, arg, top)));
    else if (method === 'defineProperty') add(addName(shape, args[1].value));
    else if (method !== 'freeze') shape.open = shape.open || args.some(isExports);
  }
  return shape;
}

// ---- One file, read once: the names it takes and the names it gives ----

function readModule(file, src) {
  const ast = parseCodeAst(src, file);
  if (!ast) return null;
  const [taken, assignments, calls] = [[], [], []];
  const visit = (node, parent, scopes) => {
    const inner = SCOPE_TYPES.test(node.type) ? [...scopes, scopeNames(node)] : scopes;
    if (node.type === 'AssignmentExpression') assignments.push(node);
    if (node.type === 'CallExpression') calls.push(node);
    const use = isMember(node) || node.type === 'VariableDeclarator' || node.type === 'AssignmentExpression' ? takenNames(node, parent, inner) : null;
    if (use?.spec) use.names.filter(Boolean).forEach((name) => taken.push({ spec: use.spec, name, line: node.loc.start.line }));
    children(node).forEach((child) => visit(child, node, inner));
  };
  visit(ast.program, null, []);
  return { taken, exports: readExports(ast, assignments, calls) };
}

// ---- Joining the two ----

function resolveJs(spec, fromFile) {
  const base = path.resolve(path.dirname(fromFile), spec);
  const found = [base, `${base}.js`, `${base}.cjs`, path.join(base, 'index.js')].find((file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile());
  return /\.c?js$/.test(found) ? found : null;
}

function moduleReader() {
  const read = new Map();
  const moduleAt = (file) => {
    if (!read.has(file)) read.set(file, readModule(file, fs.readFileSync(file, 'utf8')));
    return read.get(file);
  };
  // Every name the module exports, or null when the source does not say.
  const namesOf = (file, seen = new Set()) => {
    if (!file) return null;
    if (seen.has(file)) return new Set();
    seen.add(file);
    const shape = moduleAt(file)?.exports;
    if (!shape || shape.open) return null;
    const from = shape.from.map((spec) => namesOf(resolveJs(spec, file), seen));
    return from.includes(null) ? null : new Set([...shape.names, ...from.flatMap((names) => [...names])]);
  };
  return { moduleAt, namesOf };
}

/** Every name the files take that its module does not export: [{ file, line, key }]. */
function findMissingExports(files, root = ROOT) {
  const { moduleAt, namesOf } = moduleReader();
  const relative = (file) => path.relative(root, file).split(path.sep).join('/');
  return files.flatMap((file) => {
    const module = moduleAt(file);
    if (!module) return [{ file: relative(file), line: 1, key: 'does not parse' }];
    return module.taken.flatMap(({ spec, name, line }) => {
      const target = resolveJs(spec, file);
      const names = namesOf(target);
      if (!names || names.has(name) || BUILT_IN.has(name)) return [];
      return [{ file: relative(file), line, key: `${relative(target)}#${name}` }];
    });
  });
}

const loadMissingExportBaseline = () => JSON.parse(fs.readFileSync(MISSING_EXPORT_BASELINE_PATH, 'utf8'));

function reportMissingExports(files, { root = ROOT, baseline = loadMissingExportBaseline() } = {}) {
  const hits = findMissingExports(files, root);
  const count = (file, key) => hits.filter((hit) => hit.file === file && hit.key === key).length;
  const fresh = hits.filter(({ file, key }) => count(file, key) > (baseline.files[file]?.[key] || 0));
  for (const { file, line, key } of fresh) {
    console.error(`${file}:${line}  [no-missing-export]\n    ${key}`);
    console.error('    The module does not export this name, so it is undefined when the line runs. Export it, or use what the module does export.\n');
  }
  const stale = Object.entries(baseline.files)
    .flatMap(([file, keys]) => Object.entries(keys).map(([key, cap]) => ({ file, key, cap })))
    .filter(({ file, key, cap }) => count(file, key) < cap);
  for (const { file, key } of stale) {
    console.error(`${MISSING_EXPORT_BASELINE_REL}  [no-missing-export:stale]\n    ${file} takes ${key} fewer times now (or never). Lower or remove its entry.\n`);
  }
  return fresh.length + stale.length;
}

module.exports = { MISSING_EXPORT_BASELINE_REL, findMissingExports, reportMissingExports };
