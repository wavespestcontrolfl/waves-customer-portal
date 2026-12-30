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
// Files that only staff screens use, in folders customers share. NotificationBell and the rest there are on customer pages too.
const STAFF_ALONE = ['components/EquipmentPicture', 'components/KeptRoom', 'components/PdfActions', 'components/PdfViewer', 'components/PhotoViewer',
  'components/ProductPhoto', 'components/ProductWarnings', 'components/StationMarkingControls', 'components/VisitDiagnoses',
  'components/ZeroChemPromptBanner', 'components/lawn/LawnAssessmentCompletionBlock', 'components/lawn/LawnSideBySideSlots',
  'components/lawn/LawnVisitReview', 'hooks/useAdminNavigation', 'hooks/useReportFields', 'hooks/useRowDialogs', 'hooks/useVisitDialogs'];
const STAFF_FILE = new RegExp(`^client/src/(?:pages/(?:admin|tech)/|components/(?:${STAFF_FOLDERS.join('|')})/|(?:pages|components)/Admin[^/]*$`
  + `|(?:${STAFF_ALONE.join('|')})\\.jsx$)`);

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

const EMOJI = /\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F|[\u26A0\u2705\u274C]/gu;
const YELLOW_BOX = /(?:^|[\s:!])(?:bg-(?:amber|yellow|orange)-(?:50|[123]00)|bg-warn-bg|bg-waves-gold-light|waves-tint-warn)(?![\w-])|--[a-z-]*warn-bg(?![\w-])/g;
const HELP_PROP = /^(?:description|subtitle|help|helpText|helper|hint|caption|intro|blurb|explain)$/;
// In an object, `description` and the others are often saved data, so only the names that always mean help count there.
const HELP_KEY = /^(?:help|helpText|hint)$/;
const HELP_WORDS = 5;
const POPUPS = new Set(['alert', 'confirm', 'prompt']);
const COMPARE = new Set(['==', '===', '!=', '!==', 'in']);
// The first thing these get is looked for, not shown.
const TEXT_LOOKUPS = new Set(['includes', 'startsWith', 'endsWith', 'indexOf', 'lastIndexOf', 'split', 'replace', 'replaceAll', 'has', 'get']);
// The sentences the contract allows. A comment `admin-ui-keep: safety` keeps one, on its own line or, alone on a line, the next.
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

/** A short text that ends like a sentence is one too: "Blank is none." counts as a full sentence. */
function wordCount(text) {
  const words = text.split(/\s+/).filter((word) => /\p{L}/u.test(word)).length;
  return words >= 3 && /[.!?]\s*$/.test(text) ? Math.max(words, HELP_WORDS) : words;
}

const sum = (numbers) => numbers.reduce((total, number) => total + number, 0);

/** Words in the longest version of this text. One side of a condition shows at a time, so sides are never added up. */
function longestText(node) {
  if (!node) return 0;
  if (node.type === 'JSXExpressionContainer') return longestText(node.expression);
  if (node.type === 'JSXElement' || node.type === 'JSXFragment') return sum(node.children.map(longestText));
  if (node.type === 'BinaryExpression') return longestText(node.left) + longestText(node.right);
  const sides = results(node);
  return sides[0] === node ? wordCount(textOf(node) ?? '') : Math.max(...sides.map(longestText));
}

const declaresName = (pattern, name) => {
  if (!pattern) return false;
  if (pattern.type === 'Identifier') return pattern.name === name;
  return [pattern.left, pattern.argument, pattern.type === 'ObjectProperty' && pattern.value, ...(pattern.elements ?? []), ...(pattern.properties ?? [])]
    .some((part) => part && declaresName(part, name));
};

function statementDeclares(statement, name) {
  const made = statement.declaration ?? statement;
  if (made.type === 'ImportDeclaration') return made.specifiers.some((part) => part.local.name === name);
  if (made.type === 'VariableDeclaration') return made.declarations.some((part) => declaresName(part.id, name));
  return /^(?:Function|Class)Declaration$/.test(made.type) && made.id?.name === name;
}

/** Whether a scope around the call names it, so `const [confirm] = useConfirmDialog()` covers its own component only. */
function scopeDeclares(scope, name) {
  if (scope.type === 'Program' || scope.type === 'BlockStatement') return scope.body.some((statement) => statementDeclares(statement, name));
  if (!/Function|ObjectMethod|ClassMethod/.test(scope.type)) return false;
  return scope.params.some((param) => declaresName(param, name)) || (scope.type === 'FunctionExpression' && scope.id?.name === name);
}

function isBrowserPopup(node, ancestors) {
  if (!isCall(node)) return false;
  const { callee } = node;
  if (callee.type === 'Identifier') return POPUPS.has(callee.name) && !ancestors.some((scope) => scopeDeclares(scope, callee.name));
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
  const each = (pattern, rule) => Array.from(text.matchAll(pattern), () => rule);
  return [
    ...(isLoneDash(node, parent) ? [] : each(/—/g, 'em-dash')),
    ...each(EMOJI, 'emoji'),
    ...each(YELLOW_BOX, 'yellow-box'),
  ];
}

/** `fontSize: 12` and `variant="danger"`, written as a prop or as an object key. */
function valueRules(node, ancestors) {
  if (node.type !== 'JSXAttribute' && node.type !== 'ObjectProperty') return [];
  const name = nameOf(node.type === 'JSXAttribute' ? node.name : node.key);
  const values = results(node.value);
  const helps = node.type === 'JSXAttribute' ? HELP_PROP : HELP_KEY;
  if (name === 'variant') return [values.some((value) => /^(?:secondary|danger)$/.test(textOf(value) ?? '')) && 'old-button'];
  if (name === 'fontSize' && node.type === 'ObjectProperty') {
    return [isPageStyle(ancestors) && values.some((value) => (pixels(value) ?? 14) < 14) && 'small-text'];
  }
  return [helps.test(name) && longestText(node.value) >= HELP_WORDS && 'help-text'];
}

/** Removes the first entry with this text from the list and gives it back. */
function take(list, text) {
  const at = list.findIndex((entry) => entry.text === text);
  return at < 0 ? null : list.splice(at, 1)[0];
}

/** The lines whose sentence a comment keeps, one entry for each comment. */
function keptLines(comments, lines) {
  return comments.filter((comment) => KEEP.test(comment.value)).map(({ loc }) => {
    const alone = !lines[loc.start.line - 1].slice(0, loc.start.column).replace('{', '').trim();
    return alone ? loc.end.line + 1 : loc.start.line;
  });
}

/** [{ rule, line, text }] for one file; `text` is the source it was found in. Throws when the file does not parse. */
function scanAdminUi(source) {
  // Loaded here so a push that changes no staff screen needs no installed packages.
  const { program, comments } = require('@babel/parser').parse(source, PARSER_PLUGINS);
  const nodes = flatten(program);
  const kept = keptLines(comments, source.split('\n')).map((line) => ({ text: line }));
  const hit = (from) => (rule) => ({ rule, from });
  const hits = nodes.flatMap(({ node, ancestors }) => [
    ...[...textRules(node, ancestors), isBrowserPopup(node, ancestors) && 'browser-popup'].filter(Boolean).map(hit(node)),
    // `fontSize: 12` alone says little, so a value is known by the tag or the object it sits in.
    ...valueRules(node, ancestors).filter(Boolean).map(hit(ancestors.at(-1))),
  ].map(({ rule, from }) => ({ rule, line: node.loc.start.line, text: source.slice(from.start, from.end).replace(/\s+/g, ' ') })));
  return hits.filter(({ rule, line }) => rule !== 'help-text' || !take(kept, line));
}

/**
 * What a set of changed files adds. Each entry is { file, before, after }: the text on main and in the commit, or null.
 * A file main already has may not gain any. A new file may only hold what the same change took out of another file, word
 * for word, so splitting a big screen in two stays possible.
 */
function addedAdminUi(changes) {
  const scanned = changes.map(({ file, before, after }) => ({
    file, isNew: before == null, was: before == null ? [] : scanAdminUi(before), now: after == null ? [] : scanAdminUi(after),
  }));
  return Object.keys(RULES).flatMap((rule) => {
    const files = scanned.map((entry) => ({
      ...entry, was: entry.was.filter((hit) => hit.rule === rule), now: entry.now.filter((hit) => hit.rule === rule),
    }));
    // Files with fewer than before give away the text they lost, and no more pieces than they lost, so the total never grows.
    const givers = files.filter(({ was, now }) => now.length < was.length);
    const gone = givers.flatMap(({ was, now }) => {
      const still = now.map(({ text }) => ({ text }));
      return was.filter(({ text }) => !take(still, text));
    });
    let left = sum(givers.map(({ was, now }) => was.length - now.length));
    const cameFromAnother = ({ text }) => left > 0 && take(gone, text) && left--;
    return files.flatMap(({ file, isNew, was, now }) => {
      if (now.length <= was.length || (isNew && now.every(cameFromAnother))) return [];
      return [{ file, rule, was: was.length, lines: now.map((hit) => hit.line) }];
    });
  });
}

module.exports = { RULES, isAdminUiFile, scanAdminUi, addedAdminUi };
