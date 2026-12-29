#!/usr/bin/env node
/**
 * Work lists for keeping the docs true. A script finds the candidates, so an
 * agent reads only those. How to use each list: docs/doc-upkeep.md
 *
 *   node scripts/doc-audit.js daily [hours]   what the last merges may have made untrue (default 26 hours)
 *   node scripts/doc-audit.js area [date]     this week's area and its docs
 *   node scripts/doc-audit.js score           outdated mentions now and 7 days ago
 *   node scripts/doc-audit.js check           fails when this branch altered a ruling, or a file that is not a doc
 *
 * Reads git and files only. Writes nothing in the checkout.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { currentDocs, missingAt, missingReferences, repoFiles, saysGone } = require('./doc-references');

const ROOT = path.join(__dirname, '..');
const MAIN = 'origin/main';
const DAY_MS = 24 * 60 * 60 * 1000;
const NAME = /[A-Za-z_][A-Za-z0-9_]{5,}/g;
const CODE = /\.(js|jsx|cjs|mjs|ts|json|yml|sh|swift)$/;
const CODE_FOLDERS = ['server', 'client', 'shared', 'scripts', 'ops', 'packages', 'ios'];
const TEST = /\.test\.|(^|\/)(tests?|fixtures?)\//;
// Titles that announce a new rule, not only a repair.
const CHANGES_A_RULE = /\b(retire[sd]?|remove[sd]?|delete[sd]?|drop(s|ped)?|replace[sd]?|rename[sd]?|instead|no longer|stop(s|ped)?|never|always|only|must|default|now|moves?|moved|gone|turn(s|ed)? (on|off)|owner)\b/i;
const NAMED_BY_AT_MOST = 4; // a file more docs than this name is shared plumbing, and says little about one doc

// The weekly deep audit takes one area at a time. A doc belongs to the first
// area whose pattern matches its path; the last area takes the rest.
const AREAS = [
  ['Admin alerts', /admin-notifications/i],
  ['Email replies and texts', /email|sms|communications|gratitude|twilio-studio/i],
  ['Lawn, plants and pests', /lawn|irrigation|plant|photo-id|species|bug-identifier|tree-shrub|pest-forecast|specialty|termite|treatment|label-weather|mosquito|incident-eval/i],
  ['Prices and estimates', /pric|estimat|bid-|commercial-bid|discount|recovery-attribution|onetime-services/i],
  ['Money', /billing|payer|invoice|prepay|card-|card_|deposit|WavesPay|quarterly-tax/i],
  ['Calls and voice', /call|voice|sandy|conversationrelay/i],
  ['Schedule and visits', /schedul|dispatch|visit|rider|trip-link|combined-service|closeout|routing-rules|property|county-map/i],
  ['Website, content and search', /blog|content|seo|GSC|backlink|editorial|affiliate|entity-consensus|citation|newsletter|growthbook|posthog|PR1_SCOPE|cloudflare/i],
  ['Assistant and AI', /intelligence-bar|waves-ib|waves-llm|chief-of-staff|INTELLIGENCE|claude-portal/i],
  ['Screens, phone app and field work', /design|mobile|ui-|admin-sidebar|tech-|technician|tool-inventory|journey|glass-audit|staff/i],
  ['How we work and shared lists', /./],
];

function git(root, ...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 29 });
}

const read = (root, file) => fs.readFileSync(path.join(root, file), 'utf8');

// ── daily ───────────────────────────────────────────────────────────────

/** First-parent commits on main since a time, newest first, with the files each one changed. */
function mergesSince(root, hours, now = Date.now()) {
  const since = new Date(now - hours * 60 * 60 * 1000).toISOString();
  const log = git(root, 'log', '--first-parent', '-m', `--since=${since}`, '--name-only', '--format=%x01%H%x02%s', MAIN);
  return log.split('\x01').slice(1).map((entry) => {
    const [head, ...files] = entry.split('\n').filter(Boolean);
    const [sha, title] = head.split('\x02');
    return { sha, title, files };
  });
}

// Names in backticks that look like code (camelCase, snake_case or CAPS), unless the doc says there that they are gone.
function namesInDoc(text) {
  const spans = [...text.matchAll(/`([^`\n]+)`/g)].filter((span) => !saysGone(text, span)).flatMap((span) => span[1].match(NAME) || []);
  return new Set(spans.filter((name) => /[a-z][A-Z]|_/.test(name)));
}

function namesInDocs(root, docs) {
  const names = new Map();
  for (const doc of docs) {
    for (const name of namesInDoc(read(root, doc))) names.set(name, (names.get(name) || new Set()).add(doc));
  }
  return names;
}

/** Newest removal of each file main no longer has: path -> "date commit", in git's order, newest first. */
function removals(root) {
  const removed = new Map();
  const log = git(root, 'log', '--first-parent', '-m', '--diff-filter=D', '--no-renames', '--name-only', '--format=%x01%cs %h', MAIN);
  for (const entry of log.split('\x01').slice(1)) {
    const [when, ...files] = entry.split('\n').filter(Boolean);
    for (const file of files) if (!removed.has(file)) removed.set(file, when);
  }
  return removed;
}

/** The misses, newest removal first. A doc that names one file by a short and a full path gets one line. */
function datedMisses(misses, removed) {
  const lines = new Map();
  const gone = [...removed.keys()];
  for (const miss of misses) {
    const [doc, name] = miss.split(' :: ');
    const at = gone.findIndex((known) => known === name || known.endsWith(`/${name}`));
    const file = gone[at];
    const line = { order: file ? at : gone.length, text: file ? `${miss} (removed ${removed.get(file)})` : miss };
    const key = `${doc} :: ${file || name}`;
    if (!lines.has(key)) lines.set(key, line);
  }
  return [...lines.values()].sort((a, b) => a.order - b.order).map((line) => line.text);
}

/** Names the window's merges took out of the code while a doc still uses them. */
function lostNames(root, merges, files, docs) {
  if (!merges.length) return [];
  const inDocs = namesInDocs(root, docs);
  const oldest = `${merges.at(-1).sha}^`;
  const lines = git(root, 'diff', '-U0', oldest, MAIN, '--', ...CODE_FOLDERS).split('\n').filter((line) => line.startsWith('-'));
  const removed = new Set(lines.flatMap((line) => line.match(NAME) || []).filter((name) => inDocs.has(name)));
  // Still there: in any code or test, or as the name of a file.
  for (const file of files) {
    const text = CODE.test(file) || /\.(plist|pbxproj)$/.test(file) ? read(root, file) : '';
    for (const name of `${file} ${text}`.match(NAME) || []) removed.delete(name);
  }
  return [...removed].sort().map((name) => `${name} :: ${[...inDocs.get(name)].join(', ')}`);
}

/** Merges whose title announces a changed rule, with the docs that name their files and that they left alone. */
function quietRuleChanges(root, merges, docs) {
  const texts = docs.map((doc) => [doc, read(root, doc)]);
  const namedBy = new Map();
  const docsNaming = (file) => {
    const base = path.posix.basename(file);
    if (!namedBy.has(base)) namedBy.set(base, texts.filter(([, text]) => text.includes(base)).map(([doc]) => doc));
    return namedBy.get(base);
  };
  return merges.filter((merge) => CHANGES_A_RULE.test(merge.title)).flatMap(({ sha, title, files }) => {
    const code = files.filter((f) => CODE.test(f) && !TEST.test(f)).map(docsNaming).filter((d) => d.length <= NAMED_BY_AT_MOST);
    const left = [...new Set(code.flat())].filter((doc) => !files.includes(doc));
    return left.length ? [`${sha.slice(0, 9)} ${title} :: ${left.join(', ')}`] : [];
  });
}

function daily(root, hours) {
  const files = repoFiles(root);
  const docs = currentDocs(files);
  const merges = mergesSince(root, hours);
  return {
    merges: merges.length,
    missing: datedMisses(missingReferences(root, files), removals(root)),
    lost: lostNames(root, merges, files, docs),
    changes: quietRuleChanges(root, merges, docs),
  };
}

// ── weekly ──────────────────────────────────────────────────────────────

const areaOf = (doc) => AREAS.find(([, pattern]) => pattern.test(doc))[0];

/** The area for a date. It comes from the calendar, so no run has to remember the last one. */
function areaForDate(date) {
  const week = Math.floor(date.getTime() / (7 * DAY_MS));
  return AREAS[week % AREAS.length][0];
}

function score(root, now = Date.now()) {
  const weekAgo = new Date(now - 7 * DAY_MS).toISOString();
  const before = git(root, 'rev-list', '-1', '--first-parent', `--before=${weekAgo}`, MAIN).trim();
  return { now: missingAt(root, MAIN).length, weekAgo: before ? missingAt(root, before).length : null };
}

// ── check ───────────────────────────────────────────────────────────────

const RULING = /\b(owner|adam|virginia)\b[^\n]{0,80}\d{4}-\d{2}-\d{2}|\brulings?\b|\b(owner|adam) (said|asked|decided|approved|ok|yes)\b/i;
const MAY_CHANGE = /\.md$|^scripts\/doc-references-baseline\.json$/;
const oneLine = (text) => text.replace(/\s+/g, ' ').trim();
const passages = (text) => text.split(/\n\s*\n|\n(?=\s*(?:[-*]|\d+\.|\|)\s)/).map(oneLine).filter(Boolean);

/** The sentences of a passage that are not in the new text word for word. */
function alteredSentences(passage, now) {
  const lost = passage.split(/(?<=[.;:!?]["')*]*) /).filter((sentence) => !now.includes(sentence));
  return lost.length ? lost : [`(words added) ${passage.slice(0, 200)}`];
}

const FILE_NAME = /([\w@./-]*[\w-]\.[A-Za-z]\w*)/;
const endsAs = (file, name) => file === name || file.endsWith(`/${name}`);

/** Where each path that left main went: the path it has now, or null when the file was deleted. */
function leftFiles(root) {
  const fate = new Map(); // what became of a path, read from the newest commit back
  const last = new Map(); // the same for the last file that had that path
  const log = git(root, 'log', '--first-parent', '-m', '-M', '--diff-filter=RD', '--name-status', '--format=', MAIN);
  for (const line of log.split('\n').filter(Boolean)) {
    const [, from, to] = line.split('\t');
    const now = to && fate.has(to) ? fate.get(to) : to || null;
    fate.set(from, now);
    if (!last.has(from)) last.set(from, now);
  }
  return last;
}

/** Is one passage the other with nothing changed but names of moved files (owner 2026-12-28)? A link names one exact path, read from its doc's folder. */
function onlyMovedNames(before, after, { doc, left, live }) {
  const names = (file, name, link) => (link || /^\.\.?\//.test(name) ? file === path.posix.join(path.posix.dirname(doc), name) : endsAs(file, name));
  const swapped = (from, to, link) => {
    const were = [...left].filter(([was]) => names(was, from, link));
    return were.length > 0 && were.every(([, is]) => is && live.has(is) && names(is, to, link))
      && ![...live].some((file) => names(file, from, link));
  };
  const old = before.split(FILE_NAME);
  const now = after.split(FILE_NAME);
  return old.length === now.length && old.every((part, at) => part === now[at] || (at % 2 === 1 && swapped(part, now[at], old[at - 1].endsWith(']('))));
}

/**
 * What this branch did that a doc job may not do alone: change a file that is
 * not a doc, or alter a passage that cites a ruling. The whole passage must
 * still stand as it was, so an exception added at its end counts too. Moved
 * whole to another doc is fine, but not to the archive, which agents ignore.
 * The one edit allowed inside it, in the same doc, is the name of a file main moved or renamed.
 */
function checkBranch(root) {
  const base = git(root, 'merge-base', MAIN, 'HEAD').trim();
  const names = git(root, 'diff', '--no-renames', '--name-only', base, 'HEAD').split('\n').filter(Boolean);
  const docs = names.filter((file) => file.endsWith('.md'));
  const at = (commit, file) => (git(root, 'ls-tree', '--name-only', commit, '--', file).trim() ? git(root, 'show', `${commit}:${file}`) : '');
  const current = docs.filter((doc) => !doc.startsWith('docs/archive/')).map((doc) => at('HEAD', doc));
  const now = current.map(oneLine).join('\n');
  const standing = new Set(current.flatMap(passages));
  const live = new Set(git(root, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n'));
  const left = leftFiles(root);
  const stands = (passage, doc) => standing.has(passage)
    || passages(at('HEAD', doc)).some((other) => onlyMovedNames(passage, other, { doc, left, live }));
  const rulings = docs.filter((doc) => !doc.startsWith('docs/archive/')).flatMap((doc) => passages(at(base, doc))
    .filter((passage) => RULING.test(passage) && !stands(passage, doc))
    .flatMap((passage) => alteredSentences(passage, now).map((sentence) => `${doc} :: ${sentence}`)));
  return { notDocs: names.filter((file) => !MAY_CHANGE.test(file)), rulings };
}

const COMMANDS = {
  daily(hours) {
    const found = daily(ROOT, Number(hours) || 26);
    console.log(`${found.merges} merges looked at.`);
    console.log(`\n1. Docs name something that is gone (${found.missing.length}):\n${found.missing.join('\n')}`);
    console.log(`\n2. Names these merges removed that docs still use (${found.lost.length}):\n${found.lost.join('\n')}`);
    console.log(`\n3. Merges that may have changed a rule, and the docs they left alone (${found.changes.length}):\n${found.changes.join('\n')}`);
  },
  area(date) {
    const area = areaForDate(date ? new Date(date) : new Date());
    const docs = currentDocs(repoFiles(ROOT)).filter((doc) => areaOf(doc) === area);
    console.log(`${area}\n${docs.map((doc) => `${Math.ceil(fs.statSync(path.join(ROOT, doc)).size / 1024)} KB  ${doc}`).join('\n')}`);
  },
  score() {
    const { now, weekAgo } = score(ROOT);
    console.log(`Outdated mentions in current docs: ${now} now, ${weekAgo ?? 'unknown'} a week ago.`);
  },
  check() {
    const { notDocs, rulings } = checkBranch(ROOT);
    if (notDocs.length) console.error(`Not a doc, so not this job's to change:\n${notDocs.join('\n')}`);
    if (rulings.length) console.error(`Text that cites a ruling and is no longer there word for word (${rulings.length}):\n${rulings.join('\n')}`);
    if (notDocs.length || rulings.length) process.exit(1);
    console.log('Only docs changed, and every passage that cites a ruling is untouched.');
  },
};

module.exports = { AREAS, areaForDate, areaOf, checkBranch, daily, score };

if (require.main === module) {
  const command = COMMANDS[process.argv[2]];
  if (!command) {
    console.error('Usage: node scripts/doc-audit.js daily [hours] | area [date] | score | check');
    process.exit(1);
  }
  command(process.argv[3]);
}
