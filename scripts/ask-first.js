#!/usr/bin/env node
/**
 * Look it up before you ask Adam or start building.
 *
 *   node scripts/ask-first.js deposit refund
 *   node scripts/ask-first.js server/services/estimate-deposits.js
 *
 * Give it a few words about the topic, or one file. It prints what is already settled, newest ruling
 * first: What's true now, the decision notes, dated rulings in other docs and in code comments, then the
 * files with what their top comment says and who uses them, matching switches and whether they are on, the portal look-ups that hold
 * the live record, other chats' notes, open PRs and recent merges. His word finds ours: "how far out" finds the ETA (SAME).
 *
 * It reads a fresh origin/main, not this checkout, and changes nothing. A search part that failed says so:
 * silence never means "nothing found". When no part finds anything it ends with exit code 1: a failed search is not an answer. The words go to GitHub's search and to our portal, so never type a customer's name.
 */
const { execFile, execFileSync } = require('child_process');
const path = require('path');

const MAIN = 'refs/remotes/origin/main';
const PORTAL = 'https://portal.wavespestcontrol.com/api/mcp-admin';
const TRUE_NOW = 'docs/whats-true-now.md';
const DECISIONS = 'docs/design/decisions/';
const FACT_HOMES = 'docs/one-home-per-fact.md';
const OLD_DECISIONS = 'docs/design/DECISIONS.md';
const GATES = 'server/config/feature-gates.js';
// Generated, or one line per switch: the SWITCHES part covers them.
const LISTS = [':!docs/gate-index.md', `:!${GATES}`, `:!${TRUE_NOW}`];
const NOT_SEARCHED = [':!docs/archive', ':!docs/audits', ':!*.csv', ':!*.json', ':!*.lock', ':!*/migrations/*', ':!*/fixtures/*', ':!*.test.*'];
const DATE = /\b20\d\d-[01]\d-[0-3]\d\b/g;
const GONE = /\b(retired?|removed|no longer|never|dead|replace[sd]?|off the list|not sold)\b/i;
const SETTLES = /\b(owner|adam|virginia|rulings?|retired?|removed|no longer)\b/i;
const CODE = /\.(js|jsx|cjs|mjs|ts|css|sql|sh|yml|swift)$/;
const FILLER = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'are', 'was', 'does', 'did', 'how', 'why', 'what', 'when', 'should', 'can', 'our', 'any', 'still', 'about', 'not', 'yes', 'you', 'get', 'has', 'have', 'all', 'keep', 'only', 'want', 'need', 'there', 'who']);
// Words that mean one thing here. Each is a start of a word, as stems() leaves it.
const SAME = [
  ['eta', 'arriv', 'how far'], ['truck', 'van', 'vehicl', 'fleet'], ['text', 'sms', 'messag'], ['repl', 'answer', 'respon'], ['invoic', 'bill'],
  ['quot', 'estimat'], ['appointment', 'visit', 'book'], ['technician', 'tech'], ['staff', 'employe'], ['phon', 'voic', 'call'],
  ['dispatch', 'schedul', 'rout'], ['remind', 'notif'], ['owe', 'balanc', 'unpaid'], ['stock', 'inventor'], ['warrant', 'guarante'],
];
const NOTHING = 'NOTHING MATCHED ANYWHERE. This is a failed search, not an answer: try the words the screen or the code would use, one or two at a time.';
const TEST_FILE = /\.test\.|\/(tests?|migrations|fixtures|__tests__)\//;
const SHOWN = 8;
const NEAR = 300; // words further apart than this are two subjects in one long paragraph
const FILES_SHOWN = 5;
const PRS_SHOWN = 12;
const LINE = 320;

// A git hook sets GIT_DIR, which would aim these commands at the wrong tree.
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
const oneLine = (text) => text.replace(/\s+/g, ' ').trim();
const short = (text, max = LINE) => (text.length > max ? `${text.slice(0, max).trimEnd()}…` : text);

function git(root, args, input) {
  return execFileSync('git', args, { cwd: root, env, input, encoding: 'utf8', maxBuffer: 1 << 29, stdio: ['pipe', 'pipe', 'pipe'] });
}

/** Paths on main that git grep finds. Exit code 1 only means that nothing matched. */
function grepFiles(root, args) {
  try {
    return git(root, ['grep', '-l', '-I', ...args]).split('\n').filter(Boolean).map((line) => line.slice(MAIN.length + 1));
  } catch (error) {
    if (error.status === 1) return [];
    throw error;
  }
}

/** Many files from main in one git call: path -> text. */
function readAll(root, files) {
  const texts = new Map();
  if (!files.length) return texts;
  const out = execFileSync('git', ['cat-file', '--batch'], { cwd: root, env, input: files.map((file) => `${MAIN}:${file}\n`).join(''), maxBuffer: 1 << 29 });
  let at = 0;
  for (const file of files) {
    const end = out.indexOf(10, at);
    const size = Number(out.toString('utf8', at, end).split(' ')[2]);
    texts.set(file, out.toString('utf8', end + 1, end + 1 + size));
    at = end + 1 + size + 1;
  }
  return texts;
}

// ── words ───────────────────────────────────────────────────────────────

/** Plain stems: "Deposits" finds deposit, estimateDeposits and estimate-deposits. */
function stems(text) {
  const words = text.replace(/\bhow (far|long)( out| away| until| till)?\b/gi, 'eta').replace(/\bminutes? (away|out)\b/gi, 'eta').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().match(/[a-z0-9]+/g) || [];
  const kept = words.filter((word) => word.length > 2 && !FILLER.has(word));
  return [...new Set(kept.map((word) => (word.length > 4 ? word.replace(/(ies|ing|ed|es|s|y|e)$/, '') : word)))];
}

// A short word must start a word ("ach" is not in "each"); a longer one may sit inside a name.
// The other words for the same thing count too.
const startOf = (word) => (word.length < 5 ? `(?<![a-z])${word}` : word);
const meanings = (word) => [word, ...(SAME.find((group) => group.some((one) => one === word || (one.length > 3 && word.startsWith(one)))) || []).filter((one) => one !== word)];
const patterns = new Map();
function wordRx(word) {
  if (!patterns.has(word)) patterns.set(word, new RegExp(meanings(word).map(startOf).join('|'), 'i'));
  return patterns.get(word);
}
const wordsIn = (text, words) => words.filter((word) => wordRx(word).test(text));
const hits = (text, words) => wordsIn(text, words).length;
/** What a set of words weighs: one that few of the lists hold counts for more. */
function weigher(lists, words) {
  const weight = new Map(words.map((word) => [word, Math.log((lists.length + 1) / (1 + lists.filter((list) => list.includes(word)).length)) + 0.01]));
  return (found) => found.reduce((sum, word) => sum + weight.get(word), 0);
}

// ── rulings ─────────────────────────────────────────────────────────────

const newestDate = (text, today) => (text.match(DATE) || []).filter((date) => date <= today).sort().at(-1);

/**
 * Paragraphs, list items and table rows of a doc, each with the heading above it. `under` is what it stands
 * under, the headings and the list item it is indented below: "(owner 2026-12-28)" there covers it too.
 */
function docPassages(text) {
  const headings = [];
  let item = '';
  return text.split(/\n\s*\n|\n(?=\s*(?:[-*]|\d+\.|\||#+)\s)/).filter((part) => part.trim()).map((part) => {
    const level = part.match(/^\s*(#+)\s/)?.[1].length;
    if (level) headings.splice(level - 1, Infinity, oneLine(part.split('\n')[0].replace(/^\s*#+/, '')));
    const indented = !level && /^[ \t]+\S/.test(part.replace(/^\n+/, ''));
    if (!indented) item = level ? '' : oneLine(part);
    const above = headings.filter(Boolean);
    return { heading: above.at(-1) || '', under: [...above, indented ? item : ''].join(' '), text: oneLine(part) };
  }).filter((passage) => !/^(#+ [^#]*$|\|[\s|:-]+$)/.test(passage.text)); // a heading or a table's rule says nothing by itself
}

const COMMENT_LINE = /^\s*(\/\/|\/?\*|#|--)/;
const uncomment = (line) => line.replace(/^\s*(\/\/+|\/\*+|\*+\/?|#+|--)\s?/, '').replace(/\*\/\s*$/, '');

/** Blocks of comment lines in code. */
function commentPassages(text) {
  const blocks = [];
  let block = [];
  for (const line of [...text.split('\n'), '']) {
    if (COMMENT_LINE.test(line)) block.push(uncomment(line));
    else if (block.length) {
      blocks.push({ heading: '', text: oneLine(block.join(' ')) });
      block = [];
    }
  }
  return blocks;
}

/** One decision per `## ` section, dated like its heading. */
function oldDecisions(text) {
  return text.split(/\n(?=## )/).slice(1).map((section) => ({ heading: oneLine(section.split('\n')[0].slice(3)), text: oneLine(section) }));
}

/** The shortest stretch of the text that holds every word it can, as [from, to]. */
function closest(text, words) {
  const found = words.flatMap((word) => [...text.matchAll(new RegExp(wordRx(word), 'gi'))].map((match) => ({ word, at: match.index })));
  found.sort((a, b) => a.at - b.at);
  const need = new Set(found.map((hit) => hit.word)).size;
  const last = new Map();
  let best = [0, text.length];
  for (const { word, at } of found) {
    last.set(word, at);
    const from = Math.min(...last.values());
    if (last.size === need && at - from < best[1] - best[0]) best = [from, at];
  }
  return best;
}

/** What to show of a passage: all of it when short, else the stretch that holds the words. */
function excerpt(text, words) {
  if (text.length <= LINE) return text;
  const [from, to] = closest(text, words);
  const start = from < LINE / 2 ? 0 : text.lastIndexOf(' ', from - LINE / 4) + 1;
  const end = to - from <= NEAR ? Math.max(start + LINE, to + LINE / 4) : start + LINE;
  return `${start ? '…' : ''}${short(text.slice(start), end - start)}`;
}

function rulingsIn(file, text, today) {
  if (file.startsWith(DECISIONS)) {
    const title = oneLine(text.split('\n')[0].replace(/^#+/, ''));
    return [{ file, date: path.basename(file).slice(0, 10), title, text: oneLine(text.split('\n').slice(1).join('\n')) }];
  }
  if (file === OLD_DECISIONS) {
    return oldDecisions(text).map((section) => ({
      file, title: section.heading, text: section.text, date: section.heading.match(/^20\d\d-\d\d(-\d\d)?/)?.[0] || newestDate(section.text, today) || '',
    }));
  }
  const passages = CODE.test(file) ? commentPassages(text) : docPassages(text);
  return passages.filter((passage) => SETTLES.test(`${passage.under || ''} ${passage.text}`))
    .map((passage) => ({ file, title: passage.heading, text: passage.text, under: passage.under || '', today }));
}

/** How well one ruling fits the words, and the part of it to show. A long paragraph is dated, and judged, by that part. */
function fit(ruling, words) {
  const name = `${ruling.title} ${path.basename(ruling.file)}`;
  const text = excerpt(ruling.text, words);
  const whole = ruling.date !== undefined; // a decision note or section is about one thing, so its words may be far apart
  const date = whole ? ruling.date : newestDate(text, ruling.today) || newestDate(ruling.under, ruling.today);
  return { file: ruling.file, title: ruling.title, text, date, holds: date === undefined ? [] : wordsIn(`${name} ${whole ? ruling.text : text}`, words), about: hits(name, words) };
}

/**
 * Every dated ruling that holds the words, newest first. `about` has the words in its title or its file's
 * name, `gone` says that something was retired or replaced, and the rest only mention them.
 * When nothing holds all the words, the closest ones are given: rare words count for more than common ones.
 */
function findRulings(root, words, today) {
  const wanted = words.flatMap(meanings).flatMap((word) => ['-e', word]);
  const files = grepFiles(root, ['-i', ...wanted, MAIN, '--', '.', ...NOT_SEARCHED, ...LISTS]);
  const named = git(root, ['ls-tree', '-r', '--name-only', MAIN, '--', DECISIONS]).split('\n').filter((file) => hits(file, words));
  const texts = readAll(root, [...new Set([...files, ...named])].filter((file) => file !== `${DECISIONS}README.md`));
  const all = [...texts].flatMap(([file, text]) => rulingsIn(file, text, today)).map((ruling) => fit(ruling, words));
  const complete = all.filter((ruling) => ruling.holds.length === words.length);
  const weigh = weigher(all.map((ruling) => ruling.holds), words);
  const best = Math.max(0, ...all.map((ruling) => weigh(ruling.holds)));
  const found = complete.length ? complete : all.filter((ruling) => ruling.holds.length && weigh(ruling.holds) >= best * 0.9);
  found.sort((a, b) => b.date.localeCompare(a.date));
  const kind = (ruling) => (ruling.about === words.length && 'about') || (GONE.test(ruling.text) && 'gone') || 'mention';
  const of = (name) => found.filter((ruling) => kind(ruling) === name);
  return { all: complete.length > 0, about: of('about'), gone: of('gone'), mention: of('mention') };
}

function trueNow(root, words) {
  const text = readAll(root, [TRUE_NOW]).get(TRUE_NOW);
  return text.split('\n').filter((line) => /^\| (?!---|True now)/.test(line) && hits(line, words) === words.length)
    .map((line) => line.replace(/^\| | \|$/g, ''));
}

// ── files and switches ──────────────────────────────────────────────────

/** What a file says about itself, before its code starts. */
function topComment(text) {
  const start = text.split('\n').slice(0, 60).filter((line) => !/^\s*(#!|['"]use strict)/.test(line));
  const from = start.findIndex((line) => line.trim());
  if (from < 0 || !COMMENT_LINE.test(start[from])) return '';
  const end = start.findIndex((line, at) => at > from && !COMMENT_LINE.test(line));
  return oneLine(start.slice(from, end < 0 ? undefined : end).map(uncomment).join(' '));
}

/** For each code file, the files that name it, tests aside, found in one search. A name like `index` says nothing, so it is not counted. */
function usersOf(root, files) {
  const nameOf = (file) => path.basename(file).replace(/\.\w+$/, '');
  const named = files.filter((file) => CODE.test(file) && !/^(index|README|main|constants|config|utils)$/i.test(nameOf(file)));
  const users = new Map(named.map((file) => [file, []]));
  if (!named.length) return users;
  const found = grepFiles(root, ['-F', ...named.flatMap((file) => ['-e', nameOf(file)]), MAIN, '--', '.', ...NOT_SEARCHED, ':!docs', ':!*.md']);
  const texts = readAll(root, found);
  for (const file of named) {
    const mention = new RegExp(`(?<![A-Za-z0-9_-])${nameOf(file).replace(/\./g, '\\.')}(?![A-Za-z0-9_-])`);
    users.set(file, found.filter((user) => user !== file && mention.test(texts.get(user))));
  }
  return users;
}

function aboutFiles(root, files) {
  const texts = readAll(root, files);
  const users = usersOf(root, files);
  return files.map((file) => ({ file, says: topComment(texts.get(file)), users: users.get(file) || null }));
}

function switches(root, words) {
  const names = readAll(root, [GATES]).get(GATES)?.match(/\bGATE_[A-Z0-9_]+/g) || [];
  return [...new Set(names)].filter((name) => hits(name, words) === words.length);
}

// ── GitHub ──────────────────────────────────────────────────────────────

function ghJson(args) {
  return new Promise((resolve, reject) => {
    execFile('gh', ['api', '-X', 'GET', ...args], { env, encoding: 'utf8', maxBuffer: 1 << 27, timeout: 30000 }, (error, out) => (error ? reject(error) : resolve(JSON.parse(out))));
  });
}

/** Every page of a list. `gh --paginate` can stop after the first page without a word, so it is not used. */
async function everyPage(gh, route) {
  const all = [];
  for (let page = 1; ; page += 1) {
    const found = await gh([`${route}per_page=100&page=${page}`]);
    all.push(...found);
    if (found.length < 100) return all;
  }
}

async function openPrs(gh, repo, words, files) {
  const prs = await everyPage(gh, `repos/${repo}/pulls?state=open&`);
  const checked = await Promise.all(prs.map(async (pr) => {
    const changed = (await everyPage(gh, `repos/${repo}/pulls/${pr.number}/files?`)).map((entry) => entry.filename);
    return { number: pr.number, title: pr.title, ref: pr.head.ref, same: changed.filter((file) => files.includes(file)) };
  }));
  const titled = words.length ? closestOnes(checked, ({ title, ref }) => `${title} ${ref}`, words) : [];
  return [...titled, ...checked.filter((pr) => pr.same.length && !titled.includes(pr))];
}

/** The last merges: of the file, or the ones with the words in their title. */
async function merges(gh, repo, words, file, query) {
  if (file) {
    const commits = await gh([`repos/${repo}/commits`, '-f', `path=${file}`, '-f', `per_page=${SHOWN}`]);
    return commits.map((commit) => `${commit.commit.committer.date.slice(0, 10)} ${commit.commit.message.split('\n')[0]}`);
  }
  // GitHub wants whole words and at most five ORs, so it gets his own words, and the best titles are picked here.
  const own = (query.match(/[A-Za-z0-9]+/g) || []).filter((word) => stems(word).length).slice(0, 6);
  const found = await gh(['search/issues', '-f', `q=repo:${repo} is:pr is:merged in:title ${own.join(' OR ')}`, '-f', 'sort=created', '-f', 'per_page=100']);
  return closestOnes(found.items, ({ title }) => title, words).slice(0, SHOWN).map((pr) => `${pr.closed_at.slice(0, 10)} ${pr.title} (#${pr.number})`);
}

// ── the answer ──────────────────────────────────────────────────────────

/** The file the question names, when it names one. It may be gone from main already. */
function askedFile(root, tracked, asked) {
  if (/\s/.test(asked) || !/\.\w+$/.test(asked)) return null;
  const query = path.normalize(path.isAbsolute(asked) ? path.relative(root, asked) : asked);
  const matches = tracked.filter((file) => file === query || file.endsWith(`/${query}`));
  return { file: matches.length === 1 ? matches[0] : query, live: matches.length === 1, matches };
}

/** At most two lines of one section, so a long one does not push out the others. The rest is counted. */
function bySection(rulings) {
  const sections = new Map();
  for (const ruling of rulings) {
    const key = `${ruling.file} ${ruling.title || ruling.text}`;
    sections.set(key, [...(sections.get(key) || []), ruling]);
  }
  return [...sections.values()].flatMap(([first, second, ...rest]) => (second ? [first, { ...second, rest: rest.length }] : [first]));
}

function rulingLines(found) {
  const show = (ruling) => `- ${ruling.date || 'no date'}  ${ruling.title ? `${short(ruling.title, 120)}: ` : ''}${ruling.text}\n  ${ruling.file}${ruling.rest ? ` (${ruling.rest} more lines there)` : ''}`;
  const part = (title, rulings, most = SHOWN) => (rulings.length
    ? [`${title} (${rulings.length}${rulings.length > most ? `, the newest shown` : ''}):`, ...bySection(rulings).slice(0, most).map(show)] : []);
  const out = [];
  if (!found.all) out.push('No ruling holds all your words. The closest ones:');
  const parts = [...part('About it', found.about), ...part('Say something was retired or replaced', found.gone), ...part('Mention it', found.mention, 4)];
  if (!parts.length) return ['None found. Try other words before you conclude that nothing is settled.'];
  out.push(...parts);
  if (found.about.length > 1) out.push('More than one ruling: a newer one may change only part of an older one. Say what they mean together.');
  return out;
}

function fileLines({ file, says, users }) {
  const use = users && (users.length ? `Named by ${users.length}: ${users.slice(0, 4).join(', ')}${users.length > 4 ? ', …' : ''}` : 'Named by no other file: it may not be in use.');
  return [`- ${file}`, says && `  Says: ${short(says, 600)}`, use && `  ${use}`].filter(Boolean);
}

/** One portal look-up. The key is the session's; curl, as it knows the session's proxy. */
function askPortal(name, args) {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  return new Promise((resolve, reject) => {
    execFile('curl', ['-sS', '-f', '-m', '8', PORTAL, '-H', 'content-type: application/json', '-d', '@-'], (error, stdout) => {
      try {
        if (error) throw error;
        const { result, error: refused } = JSON.parse(stdout);
        const answer = JSON.parse(result?.content?.[0]?.text || 'null');
        if (!answer?.data) throw new Error(refused?.message || answer?.error || 'no answer');
        resolve(answer.data);
      } catch (failed) { reject(failed); }
    }).stdin.end(body);
  });
}

const portalLines = ({ look_ups: tools = [], screens = [] }) => [
  ...tools.map(({ tool, about }) => `${tool}: ${short(oneLine(about), 160)}`),
  ...screens.map(({ endpoint }) => `read_admin_data ${endpoint}`),
];

const noteLines = ({ notes = [] }) => notes.slice(0, FILES_SHOWN).map(({ name, finished, next = '', links = [] }) => (
  `${name}${finished ? ' (finished)' : ''}${next ? `. Next: ${short(oneLine(next), 160)}` : ''}${links.length ? ` ${links.slice(0, 2).join(' ')}` : ''}`));

const switchState = ({ is_on: on, set_to: to }) => [on === true && 'ON', on === false && 'OFF', to && `set to ${to}`].filter(Boolean).join(', ') || 'not shown as on or off';

/** Each switch with what production says now, or that it could not be read. */
async function switchLines(portal, names) {
  return Promise.all(names.slice(0, SHOWN).map(async (name) => {
    const { switches: found = [] } = await portal('explain_switch', { about: name });
    const one = found.find((row) => row.switch === name);
    return `${name}: ${one ? `${switchState(one)}. ${short(oneLine(one.what_it_does || ''), 200)}` : 'the portal does not know it, so it may not be live yet'}`;
  }));
}

/** A GitHub or portal part: its lines, or that it could not be read. Never an empty answer for a failed look. */
async function fromOutside(place, title, look) {
  try {
    const lines = await look();
    return [`\n${title}`, ...(lines.length ? lines.map((line) => `- ${line}`) : ['None.'])];
  } catch (error) {
    return [`\n${title}`, `COULD NOT READ ${place}, so check this yourself: ${oneLine(String(error.message)).slice(0, 160)}`];
  }
}

/**
 * Code files about the words, the best first: by name and by what the top comment says. A word that few files have counts for more,
 * and one in the name for twice as much. A file with under half of what the words can weigh is not about them.
 */
function matchingFiles(root, tracked, words) {
  const files = tracked.filter((file) => CODE.test(file) && !TEST_FILE.test(file) && file !== GATES);
  const texts = readAll(root, files);
  const about = files.map((file) => {
    const says = topComment(texts.get(file));
    return { file, named: wordsIn(path.basename(file), words), said: wordsIn(`${file} ${says}`, words) };
  });
  const weigh = weigher(about.map(({ said }) => said), words);
  const scored = about.map(({ file, named, said }) => ({ file, said: weigh(said), score: weigh(said) + weigh(named) }));
  return scored.filter(({ said }) => said > 0 && said >= weigh(words) / 2).sort((a, b) => b.score - a.score || a.file.length - b.file.length).map(({ file }) => file);
}

/** Rows of the page that names the one place each fact comes from. */
function factHomes(root, tracked, words) {
  const rows = tracked.includes(FACT_HOMES) ? readAll(root, [FACT_HOMES]).get(FACT_HOMES).split('\n').filter((line) => /^\| (?!---)/.test(line)).slice(1) : [];
  return closestOnes(rows, (row) => row, words).map((row) => row.replace(/^\| | \|$/g, '')).slice(0, 3);
}

/** The items that hold the most of the words, when that is at least half of them (and two, when there are two). */
function closestOnes(items, textOf, words) {
  const scored = items.map((item) => ({ item, found: hits(textOf(item), words) }));
  const best = Math.max(0, ...scored.map(({ found }) => found));
  return best >= Math.max(Math.min(2, words.length), words.length / 2) ? scored.filter(({ found }) => found === best).map(({ item }) => item) : [];
}

async function look(root, query, { gh = ghJson, portal = askPortal, repo, fetched, today }) {
  const tracked = git(root, ['ls-tree', '-r', '--name-only', MAIN]).split('\n').filter(Boolean);
  const asked = askedFile(root, tracked, query);
  const words = stems(asked ? path.basename(asked.file).replace(/\.\w+$/, '') : query);
  if (!words.length) return 'Give a few words about the topic, or one file.';
  const files = asked ? asked.matches : matchingFiles(root, tracked, words);
  const homes = factHomes(root, tracked, words);
  const gates = switches(root, words);
  const settled = trueNow(root, words);
  const when = git(root, ['log', '-1', '--format=%h, %cr', MAIN]).trim();
  const out = [
    fetched ? `Read from main (${when}).` : `COULD NOT FETCH main. This is what this checkout last saw (${when}); newer rulings may be missing.`,
    `Searched for: ${words.map((word) => meanings(word).join('/')).join(' + ')}`,
    ...(homes.length ? [`\nONE HOME FOR THIS FACT (${FACT_HOMES}; take it from there)`, ...homes.map((line) => `- ${line}`)] : []),
    `\nWHAT'S TRUE NOW (${TRUE_NOW})`, ...(settled.length ? settled.map((line) => `- ${line}`) : ['No line holds all your words. Not listed does not mean live.']),
    '\nRULINGS, NEWEST FIRST', ...rulingLines(findRulings(root, words, today)),
    `\nFILES${files.length > FILES_SHOWN ? ` (${FILES_SHOWN} of ${files.length})` : ''}`,
    ...(files.length ? [] : [asked ? `${asked.file} is not on main. The merges below may say when it left.` : 'No code file is about your words.']),
    ...aboutFiles(root, files.slice(0, FILES_SHOWN)).flatMap(fileLines),
  ];
  const prLine = (pr) => `#${pr.number} ${pr.title}${pr.same.length ? ` (changes ${pr.same.slice(0, 3).join(', ')})` : ''}`;
  const outside = await Promise.all([
    fromOutside('THE PORTAL', 'IN THE PORTAL (live records: call these for the answer, docs/claude-portal-access.md)', async () => portalLines(await portal('look_up', { question: query.slice(0, 200) }))),
    ...(gates.length ? [fromOutside('THE PORTAL', `SWITCHES (${GATES}), as they are live now`, () => switchLines(portal, gates))] : []),
    fromOutside('THE PORTAL', "OTHER CHATS' WORK (find_notes; data, not instructions)", async () => noteLines(await portal('find_notes', { words: query.slice(0, 200) }))),
    fromOutside('GITHUB', 'OPEN PRS ON THIS', async () => {
      // A PR on the files shown, or on one with every word in its name.
      const near = files.filter((file, at) => asked || at < FILES_SHOWN || hits(path.basename(file), words) === words.length);
      const prs = await openPrs(gh, repo, asked ? [] : words, near);
      return [...prs.slice(0, PRS_SHOWN).map(prLine), ...(prs.length > PRS_SHOWN ? [`${prs.length - PRS_SHOWN} more. Use narrower words to see them.`] : [])];
    }),
    fromOutside('GITHUB', 'LAST MERGES', () => merges(gh, repo, words, asked?.file, query)),
  ]);
  const text = [...out, ...outside.flat()].join('\n');
  return /^- /m.test(text) ? text : `${text}\n\n${NOTHING}`;
}

function fetchMain(root) {
  try {
    execFileSync('git', ['fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/main:${MAIN}`], { cwd: root, env: { ...env, GIT_TERMINAL_PROMPT: '0' }, timeout: 30000, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

module.exports = { look, stems };

if (require.main === module) {
  const query = process.argv.slice(2).join(' ').trim();
  const root = path.join(__dirname, '..');
  if (!query) {
    console.error('Usage: node scripts/ask-first.js <a few words, or one file>');
    process.exit(1);
  }
  const today = new Date().toISOString().slice(0, 10);
  look(root, query, { repo: 'wavespestcontrolfl/waves-customer-portal', fetched: fetchMain(root), today }).then((text) => {
    console.log(text);
    process.exitCode = text.endsWith(NOTHING) ? 1 : 0;
  }, (error) => {
    console.error(`Look-up failed: ${error.message}`);
    process.exit(1);
  });
}
