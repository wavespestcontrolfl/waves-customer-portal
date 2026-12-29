/**
 * Reads the `cond ? describe : describe.skip` conditions that make a Postgres suite skip itself without its database.
 * Used by ci-db-suites-reached.test.js (every such suite runs in some CI step) and by unit-test-filter.js (the unit
 * shards leave out the suites that would only skip).
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const acorn = require('acorn');
const acornWalk = require('acorn-walk');

// A variable that points a suite at a database or switches a database suite on.
const DB_VAR = /(?:DATABASE_URL|_DATABASE|_DB_URL|_TEST_DB|_POSTGRES)$/;

const SUITE_FNS = new Set(['describe', 'test', 'it']);
const isSkipFn = (node) => node.type === 'MemberExpression' && !node.computed && node.property.name === 'skip'
  && node.object.type === 'Identifier' && SUITE_FNS.has(node.object.name);
const isRunFn = (node) => node.type === 'Identifier' && SUITE_FNS.has(node.name);

const parse = (source) => acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowReturnOutsideFunction: true, allowHashBang: true });

// The file of a `require('./helpers/x')` call in a test in `dir`, else null.
function helperFile(node, dir) {
  const request = node?.type === 'CallExpression' && node.callee.name === 'require' && node.arguments[0]?.value;
  return /^\.\/helpers\/[\w-]+$/.test(request) ? path.join(dir, `${request}.js`) : null;
}

// The names a statement takes from a tests/helpers module: `const { databaseUrl } = require('./helpers/property-db')`.
function helperImports(statement, dir) {
  if (!dir || statement.type !== 'VariableDeclaration') return [];
  return statement.declarations.flatMap(({ id, init }) => {
    const file = id.type === 'ObjectPattern' && helperFile(init, dir);
    if (!file) return [];
    return id.properties.filter((p) => p.type === 'Property').map((p) => ({ name: p.value.name, imported: p.key.name, file }));
  });
}

// Top-level names of the file: { statement }, or for one taken from a helper { imported, file }.
function topLevelNames(ast, dir) {
  const names = new Map();
  for (const statement of ast.body) {
    if (statement.type === 'VariableDeclaration') {
      for (const d of statement.declarations) if (d.id.type === 'Identifier') names.set(d.id.name, { statement });
    } else if (statement.type === 'FunctionDeclaration' && statement.id) {
      names.set(statement.id.name, { statement });
    }
    for (const { name, imported, file } of helperImports(statement, dir)) names.set(name, { imported, file });
  }
  return names;
}

// The declarations `root` reads, as code; a name taken from a helper brings the helper's own declaration.
function declarationsOf(root, source, names) {
  const needed = new Set();
  const fromHelpers = new Map();
  const collect = (node) => acornWalk.full(node, (n) => {
    const found = n.type === 'Identifier' && names.get(n.name);
    if (!found) return;
    if (found.file) fromHelpers.set(n.name, found);
    else if (!needed.has(found.statement)) { needed.add(found.statement); collect(found.statement); }
  });
  collect(root);
  const own = [...needed].sort((a, b) => a.start - b.start).map((s) => source.slice(s.start, s.end));
  return [...[...fromHelpers].map(([name, found]) => helperDeclaration(name, found)), ...own].join('\n');
}

function helperDeclaration(name, { imported, file }) {
  const source = fs.readFileSync(file, 'utf8');
  const names = topLevelNames(parse(source));
  const wanted = acorn.parse(imported, { ecmaVersion: 'latest' });
  return `const ${name} = (() => { ${declarationsOf(wanted, source, names)}\nreturn ${imported}; })();`;
}

/**
 * Each `cond ? describe : describe.skip` (either order) in the file, as code that evaluates the condition after the
 * top-level declarations it reads. `dbVars` are the database variables among the `envVars` it reads. With `dir`, the
 * folder of the test file, a name the file takes from ./helpers is followed there.
 */
function skipGates(source, ast = parse(source), dir = null) {
  const names = topLevelNames(ast, dir);
  const gates = [];
  acornWalk.full(ast, (node) => {
    if (node.type !== 'ConditionalExpression') return;
    const skipWhenTrue = isSkipFn(node.consequent) && isRunFn(node.alternate);
    if (!skipWhenTrue && !(isRunFn(node.consequent) && isSkipFn(node.alternate))) return;
    const code = `${declarationsOf(node.test, source, names)}\n;(${source.slice(node.test.start, node.test.end)})`;
    const envVars = [...new Set([...code.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)/g)].map((m) => m[1]))];
    gates.push({ node, code, skipWhenTrue, envVars, dbVars: envVars.filter((n) => DB_VAR.test(n)) });
  });
  return gates;
}

// A condition that reads nothing but the environment (one that runs ffmpeg, say, cannot be evaluated here).
function readsOnlyEnv(gate) {
  try { evaluate(gate, {}); return gate.envVars.length > 0; } catch { return false; }
}

/**
 * The gates of a test file that a CI step has to open: those on a database variable, and those on any other variable,
 * whatever it is called, because a suite whose variable no step sets is skipped everywhere (#7246 B1: two suites on a
 * `*_QA_URL`). With those of the ./helpers it requires (one can export a ready `describeDb`).
 */
function suiteGates(file) {
  const source = fs.readFileSync(file, 'utf8');
  const dir = path.dirname(file);
  const ast = parse(source);
  const helpers = new Set();
  acornWalk.full(ast, (node) => { const helper = helperFile(node, dir); if (helper) helpers.add(helper); });
  return [...helpers].map((helper) => fs.readFileSync(helper, 'utf8')).filter((text) => text.includes('.skip'))
    .reduce((gates, text) => gates.concat(skipGates(text)), skipGates(source, ast, dir))
    .filter((gate) => gate.dbVars.length || readsOnlyEnv(gate));
}

function evaluate(gate, env) {
  if (gate.code === null) throw new Error('no condition to evaluate');
  const value = vm.runInNewContext(gate.code, { process: { env: { ...env } }, URL, decodeURIComponent }, { timeout: 100 });
  return gate.skipWhenTrue ? !value : Boolean(value);
}

function gateRuns(gate, env) {
  try { return evaluate(gate, env); } catch { return gate.dbVars.some((name) => env[name] !== undefined); }
}

const HOOKS = new Set(['jest', 'beforeAll', 'afterAll', 'beforeEach', 'afterEach', 'require']);

// `f`, `f.each(rows)`, `f.each`rows`` and `f(...)` all start from f.
function callRoot(node) {
  let root = node;
  while (root.type !== 'Identifier' && root.type !== 'ConditionalExpression') {
    root = { CallExpression: root.callee, MemberExpression: root.object, TaggedTemplateExpression: root.tag }[root.type];
    if (!root) return null;
  }
  return root;
}

/**
 * True when every test of the file sits behind a condition that skips it in this environment. A file that has any other
 * statement that could declare a test, or a condition that cannot be worked out here, gives false: it runs as before.
 */
function onlySkips(source, env) {
  const ast = parse(source);
  const skipping = new Set(skipGates(source, ast).filter((gate) => gate.dbVars.length && !evaluate(gate, env)).map((gate) => gate.node));
  const names = new Set();
  let skipped = 0;
  const harmless = (statement) => {
    if (statement.type === 'FunctionDeclaration' || statement.type === 'ClassDeclaration') return true;
    if (statement.type === 'VariableDeclaration') {
      for (const d of statement.declarations) if (skipping.has(d.init)) names.add(d.id.name);
      return true;
    }
    if (statement.type !== 'ExpressionStatement') return false;
    const { expression } = statement;
    if (expression.type === 'Literal' || expression.type === 'AssignmentExpression') return true;
    const root = expression.type === 'CallExpression' && callRoot(expression);
    if (!root) return false;
    if (skipping.has(root) || names.has(root.name)) { skipped += 1; return true; }
    return HOOKS.has(root.name);
  };
  return ast.body.every(harmless) && skipped > 0;
}

module.exports = { DB_VAR, skipGates, suiteGates, readsOnlyEnv, gateRuns, onlySkips };
