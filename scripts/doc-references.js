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
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const BASELINE_FILE = path.join(__dirname, 'doc-references-baseline.json');

const HISTORY = /^docs\/(audits|hermes|archive|design\/decisions)\/|^docs\/design\/DECISIONS\.md$|^docs\/(gate-index|sweep-notes)\.md$|\d{4}-\d{2}-\d{2}/;
const SAYS_GONE = /\b(removed|retired|deleted|gone|no longer|never built|not built|superseded|replaced|renamed|formerly|proposed|planned|does not exist)\b/i;
const NEAR = 160;
const FILE_EXTENSIONS = 'js|jsx|cjs|mjs|ts|css|md|json|sql|sh|yml|swift|csv|html|py';
const REPO_PATH = new RegExp(`^(server|client|shared|scripts|ops|docs|packages|ios|android|deploy|\\.claude|\\.github)/[\\w./-]*\\.(${FILE_EXTENSIONS})$`);
const BARE_SCRIPT = /^[\w-]+(\.[\w-]+)*\.(js|jsx|cjs|mjs)$/;
const CODE_FILE = /^(server|client|shared|scripts|ops|packages|ios|android|deploy|\.github)\/.*\.(js|jsx|cjs|mjs|ts|tsx|swift|kt|yml|sh|json|toml|py)$/;
// Tests, comments and generated lists go on naming things after they are gone.
const COMMENT_LINE = /^\s*(\/\/|\*|\/\*|#(?!!)).*$/gm;
const PLACEHOLDER = /YYYY|\.\.\./;
const NOT_LIVE_CODE = /\.test\.|(^|\/)(tests?|fixtures?|migrations)\/|gate-index|-baselines?\.json$/;

function repoFiles(root) {
  const out = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 });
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

// ── routes ──────────────────────────────────────────────────────────────

const STRING = /['"`]([^'"`]*)['"`]/g;
const PATH_ARG = '(\\[[^\\]]*\\]|[\'"`][^\'"`]*[\'"`])';
const strings = (text) => [...text.matchAll(STRING)].map((m) => m[1]);

// Every parameter, placeholder or wildcard segment becomes ":x".
function plainRoute(route) {
  const clean = route.replace(/\([^)]*\)/g, '').replace(/\$?\{[^}]*\}|<[^>]*>/g, ':x');
  const parts = clean.split('/').filter(Boolean);
  return `/${parts.map((p) => (/[:*]/.test(p) ? ':x' : p.toLowerCase())).join('/')}`;
}

function requiredFiles(source, fromFile, files) {
  const byName = new Map();
  for (const m of source.matchAll(/const\s+(\{[^}]*\}|\w+)\s*=\s*require\(['"](\.[^'"]+)['"]\)/g)) {
    const file = resolveModule(fromFile, m[2], files);
    for (const name of m[1].match(/\w+/g) || []) byName.set(name, file);
  }
  return byName;
}

function resolveModule(fromFile, spec, files) {
  const base = path.posix.join(path.posix.dirname(fromFile), spec);
  return [base, `${base}.js`, `${base}/index.js`].find((f) => files.has(f)) || null;
}

// The router files one `use(path, ...)` call hands the request to.
function mountTargets(args, fromFile, names, files) {
  const inline = [...args.matchAll(/require\(['"](\.[^'"]+)['"]\)/g)].map((m) => resolveModule(fromFile, m[1], files));
  const named = (args.replace(/['"`][^'"`]*['"`]/g, '').match(/\w+/g) || []).map((n) => names.get(n));
  return [...inline, ...named].filter(Boolean);
}

function addUnder(routes, prefix, subRoutes) {
  for (const sub of subRoutes) routes.add(plainRoute(`${prefix}/${sub}`));
}

function makeRouteReader(root, files) {
  const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
  const known = new Map();
  return function routesIn(file) {
    if (known.has(file)) return known.get(file);
    const routes = new Set();
    known.set(file, routes);
    const source = read(file);
    for (const m of source.matchAll(new RegExp(`\\.(?:get|post|put|patch|delete|all|route)\\(\\s*${PATH_ARG}`, 'g'))) {
      for (const route of strings(m[1])) if (/^[/*]/.test(route)) routes.add(plainRoute(route));
    }
    const names = requiredFiles(source, file, files);
    for (const m of source.matchAll(new RegExp(`\\b(?:app|\\w*[rR]outer)\\.use\\(\\s*(?:${PATH_ARG}\\s*,)?([^;]*)`, 'g'))) {
      const prefixes = m[1] ? strings(m[1]) : [''];
      for (const target of mountTargets(m[2], file, names, files)) {
        for (const prefix of prefixes) addUnder(routes, prefix, routesIn(target));
      }
    }
    return routes;
  };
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
  if (PLACEHOLDER.test(file) || (!REPO_PATH.test(file) && !BARE_SCRIPT.test(file))) return null;
  return live.files.has(file) ? null : file;
}

function gateReference(gate, live) {
  return live.words.has(gate) || live.words.has(gate.slice('GATE_'.length)) ? null : gate;
}

function linkReference(target, doc, live) {
  const file = path.posix.join(path.posix.dirname(doc), decodeURI(target));
  return file.startsWith('..') || live.paths.has(file) ? null : file;
}

function missingInDoc(doc, text, live) {
  const missing = new Set();
  const note = (m, reference) => {
    if (!reference) return;
    const around = text.slice(Math.max(0, m.index - NEAR), m.index + m[0].length + NEAR);
    if (!SAYS_GONE.test(around)) missing.add(reference);
  };
  for (const m of text.matchAll(/`([^`\n]+)`/g)) note(m, codeSpanReference(m[1].trim(), live));
  for (const m of text.matchAll(/\bGATE_[A-Z0-9_]*[A-Z0-9](?![A-Z0-9_*{<])/g)) note(m, gateReference(m[0], live));
  for (const m of text.matchAll(/\]\((?![a-z]+:|#|\/)([^)\s#?]+\.md)[^)]*\)/g)) note(m, linkReference(m[1], doc, live));
  return [...missing];
}

function liveNames(root, files) {
  const paths = new Set(files);
  const words = new Set();
  for (const file of files.filter((f) => CODE_FILE.test(f) && !NOT_LIVE_CODE.test(f) && f !== 'scripts/doc-references.js')) {
    const code = fs.readFileSync(path.join(root, file), 'utf8').replace(COMMENT_LINE, '');
    for (const m of code.matchAll(/[A-Z][A-Z0-9_]{4,}/g)) words.add(m[0]);
  }
  const routes = makeRouteReader(root, paths)('server/index.js');
  return { paths, files: pathSuffixes(files), words, route: routeChecker(routes), routeCount: routes.size };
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

function trimBaseline(missing) {
  const still = new Set(missing);
  const before = loadBaseline();
  const references = before.filter((entry) => still.has(entry));
  fs.writeFileSync(BASELINE_FILE, `${JSON.stringify({ references }, null, 2)}\n`);
  return before.length - references.length;
}

module.exports = { currentDocs, missingReferences, missingInDoc, liveNames, repoFiles, loadBaseline, newMisses };

if (require.main === module) {
  const missing = missingReferences();
  if (process.argv.includes('--trim')) console.log(`${trimBaseline(missing)} fixed entries dropped from the baseline.`);
  console.log(missing.join('\n'));
  console.log(`${missing.length} outdated mentions in current docs.`);
}
