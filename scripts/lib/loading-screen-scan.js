/**
 * Finds staff screens that replace themselves with a loading message: `if (loading) return <Loading />`. The frame and the
 * buttons disappear, then everything drops in at once and pushes the screen down (contract rule 28).
 *
 * It sees one shape only: an `if` whose condition is true while something loads, and which returns JSX. A `loading ? … : …`
 * inside the page is fine when its placeholder has the size of what replaces it, which a scan cannot judge.
 */
const fs = require('node:fs');
const path = require('node:path');
const parser = require('@babel/parser');

const SCREEN_DIRS = ['client/src/pages/admin', 'client/src/components/admin', 'client/src/components/schedule', 'client/src/components/tech'];
const LOADING_NAME = /(?<!up|down)loading$/i;
const COMPARISONS = new Set(['==', '===']);

function isLoadingTest(node) {
  if (!node) return false;
  if (node.type === 'Identifier') return LOADING_NAME.test(node.name);
  if (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression') return isLoadingTest(node.property);
  if (node.type === 'LogicalExpression') return isLoadingTest(node.left) || isLoadingTest(node.right);
  if (node.type !== 'BinaryExpression' || !COMPARISONS.has(node.operator)) return false;
  return [node.left, node.right].some((side) => side.type === 'StringLiteral' && LOADING_NAME.test(side.value));
}

function givesJsx(node) {
  if (!node) return false;
  if (node.type === 'JSXElement' || node.type === 'JSXFragment') return true;
  if (node.type === 'ConditionalExpression') return givesJsx(node.consequent) || givesJsx(node.alternate);
  if (node.type === 'LogicalExpression') return givesJsx(node.right);
  return false;
}

function returnsJsx(statement) {
  const last = statement.type === 'BlockStatement' ? statement.body.at(-1) : statement;
  return last?.type === 'ReturnStatement' && givesJsx(last.argument);
}

function loadingScreenLines(source) {
  const lines = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (typeof node.type !== 'string') return;
    if (node.type === 'IfStatement' && isLoadingTest(node.test) && returnsJsx(node.consequent)) lines.push(node.loc.start.line);
    for (const [key, value] of Object.entries(node)) if (key !== 'loc') visit(value);
  };
  visit(parser.parse(source, { sourceType: 'module', plugins: ['jsx'] }).program);
  return lines;
}

function screenFiles(root) {
  const below = (dir) => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return below(rel);
    return /\.jsx$/.test(entry.name) && !/\.test\./.test(entry.name) ? [rel] : [];
  });
  return SCREEN_DIRS.flatMap(below).sort();
}

/** { file: [line, …] } for every screen file that has one. */
function scanLoadingScreens(root) {
  return Object.fromEntries(screenFiles(root)
    .map((file) => [file, loadingScreenLines(fs.readFileSync(path.join(root, file), 'utf8'))])
    .filter(([, lines]) => lines.length));
}

module.exports = { loadingScreenLines, scanLoadingScreens };
