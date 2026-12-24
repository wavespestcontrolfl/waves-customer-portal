/**
 * Reads the `cond ? describe : describe.skip` conditions that make a Postgres suite skip itself without its database.
 * Used by ci-db-suites-reached.test.js (every such suite runs in some CI step) and by unit-test-filter.js (the unit
 * shards leave out the suites that would only skip).
 */
const vm = require('vm');
const acorn = require('acorn');
const acornWalk = require('acorn-walk');

// A variable that points a suite at a database or switches a database suite on.
const DB_VAR = /(?:DATABASE_URL|_DATABASE|_DB_URL|_TEST_DB|_POSTGRES)$/;

const SUITE_FNS = new Set(['describe', 'test', 'it']);
const isSkipFn = (node) => node.type === 'MemberExpression' && !node.computed && node.property.name === 'skip'
  && node.object.type === 'Identifier' && SUITE_FNS.has(node.object.name);
const isRunFn = (node) => node.type === 'Identifier' && SUITE_FNS.has(node.name);

// Each `cond ? describe : describe.skip` (either order) in the file, as code that
// evaluates the condition after the top-level declarations it reads.
const parse = (source) => acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowReturnOutsideFunction: true, allowHashBang: true });

function skipGates(source, ast = parse(source)) {
  const declarations = new Map();
  for (const statement of ast.body) {
    if (statement.type === 'VariableDeclaration') {
      for (const d of statement.declarations) if (d.id.type === 'Identifier') declarations.set(d.id.name, statement);
    } else if (statement.type === 'FunctionDeclaration' && statement.id) {
      declarations.set(statement.id.name, statement);
    }
  }
  const gates = [];
  acornWalk.full(ast, (node) => {
    if (node.type !== 'ConditionalExpression') return;
    const skipWhenTrue = isSkipFn(node.consequent) && isRunFn(node.alternate);
    if (!skipWhenTrue && !(isRunFn(node.consequent) && isSkipFn(node.alternate))) return;
    const needed = new Set();
    const collect = (root) => acornWalk.full(root, (n) => {
      const statement = n.type === 'Identifier' && declarations.get(n.name);
      if (statement && !needed.has(statement)) { needed.add(statement); collect(statement); }
    });
    collect(node.test);
    const prelude = [...needed].sort((a, b) => a.start - b.start).map((s) => source.slice(s.start, s.end)).join('\n');
    const code = `${prelude}\n;(${source.slice(node.test.start, node.test.end)})`;
    const dbVars = [...new Set([...code.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)/g)].map((m) => m[1]))].filter((n) => DB_VAR.test(n));
    gates.push({ node, code, skipWhenTrue, dbVars });
  });
  return gates;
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

module.exports = { DB_VAR, skipGates, gateRuns, onlySkips };
