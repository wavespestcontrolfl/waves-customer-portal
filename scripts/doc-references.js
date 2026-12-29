#!/usr/bin/env node
/**
 * Finds what the current docs name that is no longer in the code: a file, a
 * GATE_* switch, an /api route, or a link to another doc.
 *
 * npm run check:domain-rules fails on any miss that is not in
 * scripts/doc-references-baseline.json, so a PR that removes or renames
 * something also corrects the docs that name it. The baseline only shrinks.
 *
 * A doc may still name a removed thing when it says so right there ("retired",
 * "removed", "replaced by"...). History is not checked: audits, design
 * decisions, dated files and docs/archive/ record what was true then.
 *
 *   node scripts/doc-references.js          list every miss
 *   node scripts/doc-references.js --trim   drop fixed entries from the baseline
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { scanGates } = require('./lib/gate-scan');

const ROOT = path.join(__dirname, '..');
const BASELINE_FILE = path.join(__dirname, 'doc-references-baseline.json');

const HISTORY = /^docs\/(audits|hermes|archive|design\/decisions)\/|^docs\/design\/DECISIONS\.md$|^docs\/(gate-index|sweep-notes)\.md$|\d{4}-\d{2}-\d{2}/;
// The word on its own, never as part of a name (retired-list.js, /removed/).
const SAYS_GONE = /(?<![-\w/])(removed|retired|deleted|gone|no longer|never built|not built|superseded|replaced?|replaces|renamed|former|formerly|proposed|planned|does not exist)(?![-\w/]|\.\w)/i;
const NEAR = 160;
const FILE_EXTENSIONS = 'js|jsx|cjs|mjs|ts|css|md|json|sql|sh|yml|swift|csv|html|py';
const REPO_PATH = new RegExp(`^(server|client|shared|scripts|ops|docs|packages|ios|android|deploy|\\.claude|\\.github)/[\\w./-]*\\.(${FILE_EXTENSIONS})$`);
const BARE_SCRIPT = /^[\w-]+(\.[\w-]+)*\.(js|jsx|cjs|mjs)$/;
// Part of a path, from any folder down (services/x.js). Code only: a partial
// .md, .json or .ts path is often a file in the website's repo.
const PARTIAL_PATH = /^([\w-][\w.-]*\/)+[\w.-]+\.(js|jsx|cjs|mjs|css|sql|sh)$/;
const COMMENTS = /^\s*\/\*[\s\S]*?\*\/|^\s*(\/\/|\*|#(?!!)).*$|\s\/\/\s.*$/gm;
const PLACEHOLDER = /YYYY|\.\.\./;
const EXAMPLE_GATE = /^GATE_(X|NAME)$/;

// A git hook sets GIT_DIR and GIT_INDEX_FILE, which would aim these commands at
// the wrong tree, so they are left out.
function git(root, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_(DIR|INDEX_FILE|WORK_TREE|PREFIX)$/.test(name)));
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, env, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
}

function repoFiles(root) {
  const out = git(root, 'ls-files', '-co', '--exclude-standard');
  return out.split('\n').filter((f) => f && fs.existsSync(path.join(root, f)));
}

// A doc can name a file by any trailing part of its path.
function pathSuffixes(files) {
  const known = new Set();
  for (const file of files) {
    const parts = file.split('/');
    for (let i = 0; i < parts.length; i += 1) known.add(parts.slice(i).join('/'));
  }
  return known;
}

function liveCode(root, file) {
  return fs.readFileSync(path.join(root, file), 'utf8').replace(COMMENTS, '');
}

// ── routes ──────────────────────────────────────────────────────────────

const STRING = /['"`]([^'"`]*)['"`]/g;
const ANY_ROUTER = '\\w+';
const PATH_ARG = '(\\[[^\\]]*\\]|[\'"`][^\'"`]*[\'"`])';
const strings = (text) => [...text.matchAll(STRING)].map((m) => m[1]);

// Every parameter, placeholder or wildcard segment becomes ":x".
function plainRoute(route) {
  const clean = route.replace(/\([^)]*\)/g, '').replace(/\$?\{[^}]*\}|<[^>]*>/g, ':x');
  const parts = clean.split('/').filter(Boolean);
  return `/${parts.map((p) => (/[:*]/.test(p) ? ':x' : p.toLowerCase())).join('/')}`;
}

function resolveModule(fromFile, spec, files) {
  const base = path.posix.join(path.posix.dirname(fromFile), spec);
  return [base, `${base}.js`, `${base}/index.js`].find((f) => files.has(f)) || null;
}

// Each name a file gets from require(): the file it comes from, and which export it is.
function requiredNames(source, fromFile, files) {
  const byName = new Map();
  for (const m of source.matchAll(/(?:const|let|var)\s+(\{[^}]*\}|\w+)\s*=\s*require\(['"](\.[^'"]+)['"]\)(?:\.(\w+))?/g)) {
    const file = resolveModule(fromFile, m[2], files);
    if (!m[1].startsWith('{')) byName.set(m[1], { file, member: m[3] });
    else for (const part of m[1].matchAll(/(\w+)(?:\s*:\s*(\w+))?/g)) byName.set(part[2] || part[1], { file, member: part[1] });
  }
  return byName;
}

// The router files one `use(path, ...)` call hands the request to, with the export it names.
function mountTargets(args, fromFile, names, files) {
  const inline = [...args.matchAll(/require\(['"](\.[^'"]+)['"]\)(?:\.(\w+))?/g)]
    .map((m) => ({ file: resolveModule(fromFile, m[1], files), member: m[2] }));
  const named = [...args.replace(/require\([^)]*\)(\.\w+)?|['"`][^'"`]*['"`]/g, '').matchAll(/(?<![.\w])(\w+)(?:\.(\w+))?/g)]
    .filter((m) => names.has(m[1]))
    .map((m) => ({ file: names.get(m[1]).file, member: m[2] || names.get(m[1]).member }));
  return [...inline, ...named].filter((target) => target.file);
}

// The variable behind an export, when it is a router. A module also exports
// guards and helpers, and mounting one of those serves none of its routes.
function exportedRouter(source, member) {
  const isRouter = (name) => new RegExp(`\\b${name}\\s*=\\s*(?:\\w+\\.)?Router\\(`).test(source);
  if (!member) {
    const name = source.match(/module\.exports\s*=\s*(\w+)\s*;/)?.[1];
    return name && isRouter(name) ? name : ANY_ROUTER;
  }
  const renamed = source.match(new RegExp(`\\b${member}\\s*:\\s*(\\w+)|exports\\.${member}\\s*=\\s*(\\w+)`));
  const name = renamed?.[1] || renamed?.[2] || member;
  if (isRouter(name)) return name;
  return /router$/i.test(member) ? ANY_ROUTER : null;
}

function addUnder(routes, prefix, subRoutes) {
  for (const sub of subRoutes) routes.add(plainRoute(`${prefix}/${sub}`));
}

/** Every route a file serves, through the routers it mounts. */
function makeRouteReader(root, files) {
  const known = new Map();
  const mountedRoutes = ({ file, member }) => {
    const router = exportedRouter(liveCode(root, file), member);
    return router ? routesIn(file, router) : [];
  };
  function routesIn(file, router) {
    const key = `${file} ${router}`;
    if (known.has(key)) return known.get(key);
    const routes = new Set();
    known.set(key, routes);
    const source = liveCode(root, file);
    for (const m of source.matchAll(new RegExp(`\\b${router}\\s*\\.(?:get|post|put|patch|delete|all|route)\\(\\s*${PATH_ARG}`, 'g'))) {
      strings(m[1]).filter((route) => /^[/*]/.test(route)).forEach((route) => routes.add(plainRoute(route)));
    }
    const names = requiredNames(source, file, files);
    for (const m of source.matchAll(new RegExp(`\\b${router}\\.use\\(\\s*(?:${PATH_ARG}\\s*,)?([^;]*)`, 'g'))) {
      const served = mountTargets(m[2], file, names, files).map(mountedRoutes);
      for (const prefix of m[1] ? strings(m[1]) : ['']) served.forEach((sub) => addUnder(routes, prefix, sub));
    }
    return routes;
  }
  return routesIn;
}

// A route a doc names is live when a real route equals it, or continues it
// (docs often name the shared beginning of a family of routes). A plain word
// fills a parameter only in a whole route: /pets/naps is not the start of
// /pets/:id/photos.
function matchesRoute(parts, route) {
  if (route.length < parts.length) return false;
  const whole = route.length === parts.length;
  return parts.every((part, i) => part === route[i] || part === ':x' || (whole && route[i] === ':x'));
}

function routeChecker(routes) {
  const split = [...routes].map((r) => r.split('/').slice(1));
  return (named) => {
    const parts = plainRoute(named).split('/').slice(1);
    return split.some((route) => matchesRoute(parts, route));
  };
}

// ── what a doc names ────────────────────────────────────────────────────

const ROUTE_NAME = /^(?:[A-Z]+(?:\/[A-Z]+)*\s+)?(\/api\/[^\s?#]+)/;
const ROUTE_SHORTHAND = /[*…|,[\]]|\.\.\./;

function codeSpanReference(span, live) {
  const route = span.match(ROUTE_NAME);
  if (route) {
    const named = route[1].replace(/[.;:)]+$/, '').replace(/\/$/, '');
    return ROUTE_SHORTHAND.test(named) || live.route(named) ? null : named;
  }
  const file = span.replace(/:\d[\d,:–-]*$/, '').replace(/[#?].*$/, '').replace(/^\.\//, '');
  if (PLACEHOLDER.test(file) || ![REPO_PATH, BARE_SCRIPT, PARTIAL_PATH].some((shape) => shape.test(file))) return null;
  return live.files.has(file) ? null : file;
}

function gateReference(gate, live) {
  return live.gates.has(gate) || EXAMPLE_GATE.test(gate) ? null : gate;
}

function linkReference(target, doc, live) {
  const file = path.posix.join(path.posix.dirname(doc), decodeURI(target));
  return file.startsWith('..') || live.paths.has(file) ? null : file;
}

// A ruling keeps its words, so its retirement stands in the paragraph right after it.
const GONE_NOTE = /^\s*(?:> |\*\*)?(?:Retired|Removed) \d{4}-\d{2}-\d{2}/;

/** Does the text around a match, or a dated note right after its paragraph, say the thing is gone? */
function saysGone(text, m) {
  if (SAYS_GONE.test(text.slice(Math.max(0, m.index - NEAR), m.index + m[0].length + NEAR))) return true;
  const end = text.indexOf('\n\n', m.index);
  return end !== -1 && GONE_NOTE.test(text.slice(end, end + 40));
}

function missingInDoc(doc, text, live) {
  const missing = new Set();
  const note = (m, reference) => {
    if (reference && !saysGone(text, m)) missing.add(reference);
  };
  for (const m of text.matchAll(/`([^`\n]+)`/g)) note(m, codeSpanReference(m[1].trim(), live));
  for (const m of text.matchAll(/\bGATE_[A-Z0-9_]*[A-Z0-9](?![A-Z0-9_*{<])/g)) note(m, gateReference(m[0], live));
  for (const m of text.matchAll(/\]\((?![a-z]+:|#|\/)([^)\s#?]+\.md)[^)]*\)/g)) note(m, linkReference(m[1], doc, live));
  return [...missing];
}

function liveNames(root, files) {
  const paths = new Set(files);
  const routes = makeRouteReader(root, paths)('server/index.js', 'app');
  return { paths, files: pathSuffixes(files), gates: scanGates(root), route: routeChecker(routes), routeCount: routes.size };
}

function currentDocs(files) {
  return files.filter((f) => f.endsWith('.md') && !HISTORY.test(f));
}

function missingReferences(root = ROOT, files = repoFiles(root)) {
  const live = liveNames(root, files);
  return currentDocs(files).flatMap((doc) => missingInDoc(doc, fs.readFileSync(path.join(root, doc), 'utf8'), live).map((ref) => `${doc} :: ${ref}`)).sort();
}

function loadBaseline() {
  return JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8')).references;
}

function newMisses(missing, baseline) {
  const accepted = new Set(baseline);
  return missing.filter((entry) => !accepted.has(entry));
}

/** The misses of the repo as it was at one commit, read from a temporary checkout. */
function missingAt(root, commit) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-refs-at-'));
  const tree = path.join(dir, 'tree');
  try {
    git(root, 'worktree', 'add', '--detach', '--quiet', tree, commit);
    return missingReferences(tree);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    git(root, 'worktree', 'prune');
  }
}

/** Where this change left main, or null in a checkout without main's history (the CI client build has one). */
function baseOnMain(root = ROOT) {
  try {
    return execFileSync('git', ['merge-base', 'origin/main', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

/**
 * The misses outside the baseline, split by who made them. Only this change's
 * own may fail a check. Two PRs can each pass and clash once both are on main;
 * failing there would hold every release, and failing the next PRs for it would
 * stop every lane over one sentence.
 */
function judgeMisses({ root = ROOT, env = process.env, baseline = loadBaseline() } = {}) {
  const fresh = newMisses(missingReferences(root), baseline);
  if (!fresh.length) return { own: [], onMain: [] };
  // Without main, nobody can tell whose miss it is. The CI gates job has the full history and judges every PR.
  const base = env.GITHUB_REF === 'refs/heads/main' ? null : baseOnMain(root);
  if (!base) return { own: [], onMain: fresh };
  const before = new Set(missingAt(root, base));
  return { own: fresh.filter((entry) => !before.has(entry)), onMain: fresh.filter((entry) => before.has(entry)) };
}

function trimBaseline(missing) {
  const still = new Set(missing);
  const before = loadBaseline();
  const references = before.filter((entry) => still.has(entry));
  fs.writeFileSync(BASELINE_FILE, `${JSON.stringify({ references }, null, 2)}\n`);
  return before.length - references.length;
}

module.exports = { baseOnMain, currentDocs, saysGone, missingReferences, missingInDoc, liveNames, repoFiles, loadBaseline, newMisses, missingAt, judgeMisses };

if (require.main === module) {
  const missing = missingReferences();
  if (process.argv.includes('--trim')) console.log(`${trimBaseline(missing)} fixed entries dropped from the baseline.`);
  console.log(missing.join('\n'));
  console.log(`${missing.length} outdated mentions in current docs.`);
}
