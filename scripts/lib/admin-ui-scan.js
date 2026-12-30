'use strict';
/**
 * Counts seven things the phone-first contract (docs/design/admin-ui-consistency-contract.md) rules out on staff screens.
 * scripts/check-static-ratchets.js compares the counts of each changed file with main, so old ones may stay but none is added.
 *
 * Left out on purpose:
 *   - `font-mono`, `uppercase` and `text-11/12/13` classes: adminTypography.css and index.css already correct them.
 *   - text inside charts and drawings (`tick={{ fontSize: 11 }}`, `<text style>`), and a lone "—" for a missing value.
 *   - checkboxes, circles and a switch's `detail`: the switches changes (#12212, #12216, #12219, #12224) are moving those now.
 *   - `note` and `sub`: on the field guides and charts they hold instructions and numbers, not explanations.
 */
const PARSER_PLUGINS = { sourceType: 'module', plugins: ['jsx'] };

const STAFF_FOLDERS = ['admin', 'analytics', 'dashboard', 'dispatch', 'estimates', 'follow-through', 'payroll', 'protocols',
  'schedule', 'staffDocuments', 'tech', 'techRewards', 'ui', 'visit'];
const STAFF_FILE = new RegExp(`^client/src/(?:pages/admin/|components/(?:${STAFF_FOLDERS.join('|')})/|components/Admin[^/]*$)`);

const isAdminUiFile = (rel) => STAFF_FILE.test(rel) && /\.jsx?$/.test(rel)
  && !/\.(?:test|spec|fixture)\./.test(rel) && !/\/(?:__tests__|__fixtures__|fixtures|_DesignSystem[^/]*)(?:\/|$)/.test(rel);

const RULES = {
  'em-dash': 'em dash in staff text: use a comma, a colon or a new sentence',
  emoji: 'emoji in staff text: use words',
  'small-text': 'inline text under 14px',
  'yellow-box': 'yellow or amber box: a warning is red words on the plain background',
  'old-button': '`secondary` or `danger` button: use `primary`, or `ghost` for a way out',
  'browser-popup': "the browser's own pop-up: use useConfirmDialog",
  'help-text': 'sentence under a label: rename the label',
};

const EMOJI = /\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F|[\u26A0\u2705\u274C]/u;
const YELLOW_BOX = /(?:^|[\s:!])(?:bg-(?:amber|yellow|orange)-(?:50|[123]00)|bg-warn-bg|bg-waves-gold-light|waves-tint-warn)(?![\w-])/;
const HELP_PROP = /^(?:description|subtitle|help|helpText|helper|hint|caption|intro|blurb|explain)$/;
const HELP_WORDS = 5;
const POPUPS = new Set(['alert', 'confirm', 'prompt']);
const COMPARE = new Set(['==', '===', '!=', '!==', 'in']);
// The first thing these get is looked for, not shown.
const TEXT_LOOKUPS = new Set(['includes', 'startsWith', 'endsWith', 'indexOf', 'lastIndexOf', 'split', 'replace', 'replaceAll', 'has', 'get']);
// The sentences the contract allows. `admin-ui-keep: safety` on the line, or the line above, keeps one.
const KEEP = /admin-ui-keep:\s*(?:error|warning|safety|money|confirm)\b/;

const nameOf = (node) => node?.name ?? node?.value;
const isCall = (node) => node.type === 'CallExpression' || node.type === 'OptionalCallExpression';
const isMember = (node) => node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression';

function textOf(node) {
  if (node.type === 'StringLiteral' || node.type === 'JSXText') return node.value;
  if (node.type === 'TemplateLiteral') return node.quasis.map((part) => part.value.cooked ?? part.value.raw).join('…');
  return null;
}

/** Text the code compares, looks up or logs, or that names a module or a key. Nobody reads it on a screen. */
function isHiddenText(node, parent) {
  if (!parent) return false;
  if (/^(?:Import|Export)/.test(parent.type)) return true;
  if (parent.type === 'BinaryExpression') return COMPARE.has(parent.operator);
  if (parent.type === 'SwitchCase') return parent.test === node;
  if (parent.type === 'ObjectProperty') return parent.key === node && !parent.computed;
  if (!isCall(parent) || !isMember(parent.callee)) return false;
  if (nameOf(parent.callee.object) === 'console') return true;
  return parent.arguments[0] === node && TEXT_LOOKUPS.has(nameOf(parent.callee.property));
}

/** A dash alone stands for a missing value. Between two other things it is punctuation. */
function isLoneDash(node, parent) {
  if (node.type !== 'JSXText') return node.value === '—';
  return node.value.trim() === '—' && !parent.children.some((child) => child !== node && !(child.type === 'JSXText' && !child.value.trim()));
}

function pixels(node) {
  if (node.type === 'NumericLiteral') return node.value;
  if (node.type === 'StringLiteral' && /^\s*[\d.]+(?:px)?\s*$/.test(node.value)) return parseFloat(node.value);
  return null;
}

/** Every value an expression can give: both sides of `a ? b : c` and `a || b`, never the condition. */
function results(node) {
  if (!node) return [];
  if (node.type === 'JSXExpressionContainer') return results(node.expression);
  if (node.type === 'ConditionalExpression') return [...results(node.consequent), ...results(node.alternate)];
  if (node.type === 'LogicalExpression') return [...results(node.left), ...results(node.right)];
  return [node];
}

/** Inline style on the page itself. A chart passes its text size in props such as `tick`, or styles an SVG `<text>`. */
function isPageStyle(ancestors) {
  const attribute = ancestors.findLast((node) => node.type === 'JSXAttribute');
  if (!attribute) return true;
  const tag = nameOf(ancestors[ancestors.indexOf(attribute) - 1]?.name);
  return nameOf(attribute.name) === 'style' && !/^(?:svg|g|text|tspan)$/.test(tag);
}

const wordCount = (text) => text.split(/\s+/).filter((word) => /\p{L}/u.test(word)).length;

function longestText(node) {
  if (node.type === 'BinaryExpression') return longestText(node.left) + longestText(node.right);
  if (node.type === 'JSXElement' || node.type === 'JSXFragment') return node.children.flatMap(results).reduce((sum, child) => sum + longestText(child), 0);
  return wordCount(textOf(node) ?? '');
}

/** Names the file declares itself, so `const [confirm] = useConfirmDialog()` is not the browser's confirm. */
function declaredPopups(nodes) {
  const own = new Set();
  const add = (node) => {
    if (!node) return;
    if (node.type === 'Identifier') { if (POPUPS.has(node.name)) own.add(node.name); return; }
    [node.value, node.left, node.argument, ...(node.elements ?? []), ...(node.properties ?? [])]
      .forEach((part) => part && typeof part === 'object' && add(part));
  };
  for (const { node } of nodes) {
    if (node.type === 'VariableDeclarator') add(node.id);
    if (/^Import.*Specifier$/.test(node.type)) add(node.local);
    if (/Function/.test(node.type)) { add(node.id); node.params.forEach(add); }
  }
  return own;
}

function isBrowserPopup(node, own) {
  if (!isCall(node)) return false;
  const { callee } = node;
  if (callee.type === 'Identifier') return POPUPS.has(callee.name) && !own.has(callee.name);
  return isMember(callee) && /^(?:window|globalThis|self)$/.test(nameOf(callee.object)) && POPUPS.has(nameOf(callee.property));
}

function flatten(program) {
  const nodes = [];
  const visit = (node, ancestors) => {
    if (typeof node?.type !== 'string') return;
    nodes.push({ node, ancestors });
    const inside = [...ancestors, node];
    for (const [key, value] of Object.entries(node)) {
      if (key === 'loc' || key.endsWith('Comments')) continue;
      if (Array.isArray(value)) value.forEach((child) => visit(child, inside));
      else if (value && typeof value === 'object') visit(value, inside);
    }
  };
  visit(program, []);
  return nodes;
}

function textRules(node, ancestors) {
  const text = textOf(node);
  const parent = ancestors.at(-1);
  if (!text?.trim() || isHiddenText(node, parent)) return [];
  return [
    text.includes('—') && !isLoneDash(node, parent) && 'em-dash',
    EMOJI.test(text) && 'emoji',
    YELLOW_BOX.test(text) && 'yellow-box',
  ];
}

/** `fontSize: 12` and `variant="danger"`, written as a prop or as an object key. */
function valueRules(node, ancestors) {
  if (node.type !== 'JSXAttribute' && node.type !== 'ObjectProperty') return [];
  const name = nameOf(node.type === 'JSXAttribute' ? node.name : node.key);
  const values = results(node.value);
  if (name === 'variant') return [values.some((value) => /^(?:secondary|danger)$/.test(textOf(value) ?? '')) && 'old-button'];
  if (name === 'fontSize' && node.type === 'ObjectProperty') {
    return [isPageStyle(ancestors) && values.some((value) => (pixels(value) ?? 14) < 14) && 'small-text'];
  }
  return [node.type === 'JSXAttribute' && HELP_PROP.test(name) && values.some((value) => longestText(value) >= HELP_WORDS) && 'help-text'];
}

/** [{ rule, line }] for one file. Throws when the file does not parse. */
function scanAdminUi(source) {
  // Loaded here so a push that changes no staff screen needs no installed packages.
  const nodes = flatten(require('@babel/parser').parse(source, PARSER_PLUGINS).program);
  const own = declaredPopups(nodes);
  const lines = source.split('\n');
  const kept = (line) => KEEP.test(lines[line - 1]) || KEEP.test(lines[line - 2] ?? '');
  return nodes.flatMap(({ node, ancestors }) => [
    ...textRules(node, ancestors),
    ...valueRules(node, ancestors),
    isBrowserPopup(node, own) && 'browser-popup',
  ].filter(Boolean).map((rule) => ({ rule, line: node.loc.start.line })))
    .filter(({ rule, line }) => rule !== 'help-text' || !kept(line));
}

/**
 * What a set of changed files adds. Each entry is { file, before, after }: the text on main and in the commit, or null.
 * A file main already has may not gain any. A new file may only hold what the same change took out of another file, so
 * splitting a big screen in two stays possible.
 */
function addedAdminUi(changes) {
  const count = (hits, rule) => hits.filter((hit) => hit.rule === rule).length;
  const scanned = changes.map(({ file, before, after }) => ({
    file, isNew: before == null, was: before == null ? [] : scanAdminUi(before), now: after == null ? [] : scanAdminUi(after),
  }));
  return Object.keys(RULES).flatMap((rule) => {
    const grown = scanned.map((entry) => ({ ...entry, was: count(entry.was, rule), hits: entry.now.filter((hit) => hit.rule === rule) }));
    let moved = grown.reduce((sum, { was, hits }) => sum + Math.max(0, was - hits.length), 0);
    return grown.flatMap(({ file, isNew, was, hits }) => {
      const extra = hits.length - was;
      if (extra <= 0) return [];
      if (isNew && extra <= moved) { moved -= extra; return []; }
      return [{ file, rule, was, lines: hits.map((hit) => hit.line) }];
    });
  });
}

module.exports = { RULES, isAdminUiFile, scanAdminUi, addedAdminUi };
