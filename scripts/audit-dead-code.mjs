#!/usr/bin/env node
/**
 * Free, deterministic dead-code & conflicting-engine finder for the Waves portal.
 *
 * Scans runtime reachability across server/, client/src/, scripts/, ops/, and
 * package.json — handling relative require/import, Vite aliases, worker_threads
 * path.join(__dirname, ...), ops/agents server(...) helpers, and dynamic
 * template-literal loaders — with zero network or LLM calls ($0).
 *
 * Usage:
 *   node scripts/audit-dead-code.mjs [--json] [--live-only] [--root <dir>]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CODE_EXTS = ['.js', '.jsx', '.cjs', '.mjs', '.ts', '.tsx', '.json'];
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.tmp', 'coverage']);

const STATIC_IMPORT_RXS = [
  /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\brequire\.resolve\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\bimport\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g,
  /\bexport\s+[\s\S]*?\s+from\s+['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
];

const LEGACY_PATTERNS = [
  ['v1_or_v2', /(^|[-_.])v[12]([-_.]|$)/i],
  ['legacy_or_old', /(legacy|deprecated|obsolete)/i],
  ['shadow', /shadow/i],
  ['retired', /retired/i],
];

const IGNORE_EXPORTS = new Set([
  'default', 'run', 'init', 'start', 'stop', 'get', 'set', 'list', 'create',
  'update', 'delete', 'remove', 'check', 'build', 'format', 'parse', 'validate',
  'normalize', 'clamp', 'round2', 'round', 'render', 'send', 'handle', 'execute',
  'process', 'main', 'status', 'health', 'config', 'constants', 'WEIGHTS',
  'DEFAULTS', 'LIMITS', 'MODES', 'TYPES', 'STATUSES', 'CATEGORY', 'DEDUPE_KEY',
  'KEY_PREFIX', 'OPS_KEY', 'WINDOW_DAYS', 'TEMPLATE_KEY', 'SYSTEM_PROMPT',
  '__private', '_private', '_internal', 'DEFAULT_LIMIT', 'MAX_ATTEMPTS', 'SOURCES', 'SOURCE',
  'enabled', 'summarize', 'isConfigured', 'evaluate', 'specFor', 'dedupeKeyFor', 'buildPrompt',
  'PROMPT_VERSION', 'SCHEMA_VERSION', 'VERDICTS', 'cardLines', 'alertSpec',
]);

export function isTestFile(rel) {
  return /(^|\/)(tests|__tests__|__fixtures__|contract-tests|fixtures)\/|(\.test\.|\.spec\.|\.fixture\.|vitest|jest\.|playwright)/.test(rel)
    || rel.startsWith('scripts/qa/');
}

function walkRepo(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkRepo(full, out);
    else out.push(full);
  }
  return out;
}

function loadViteAliases(rootDir) {
  const aliases = {};
  const viteCfg = path.join(rootDir, 'client/vite.config.js');
  if (!fs.existsSync(viteCfg)) return aliases;
  const txt = fs.readFileSync(viteCfg, 'utf8');
  for (const m of txt.matchAll(/'(@[^']+)':\s*fileURLToPath\(new URL\('([^']+)',\s*import\.meta\.url\)\)/g)) {
    aliases[m[1]] = path.normalize(path.join('client', m[2]));
  }
  return aliases;
}

function resolveCandidate(basePath, relSet) {
  const candidates = [
    basePath,
    ...CODE_EXTS.map((ext) => basePath + ext),
    ...CODE_EXTS.map((ext) => path.join(basePath, 'index' + ext)),
  ];
  for (const c of candidates) {
    if (relSet.has(c)) return c;
  }
  return null;
}

function resolveImportSpec(fromRel, spec, relSet, viteAliases) {
  if (!spec || spec.startsWith('http://') || spec.startsWith('https://') || spec.startsWith('node:')) return null;
  if (spec.startsWith('.')) {
    return resolveCandidate(path.normalize(path.join(path.dirname(fromRel), spec)), relSet);
  }
  if (viteAliases[spec]) return resolveCandidate(viteAliases[spec], relSet);
  for (const [alias, target] of Object.entries(viteAliases)) {
    if (spec.startsWith(`${alias}/`)) {
      return resolveCandidate(path.normalize(path.join(target, spec.slice(alias.length + 1))), relSet);
    }
  }
  return null;
}

function extractPathJoinTargets(rel, txt, relSet) {
  const targets = [];
  // Matches path.join(__dirname, 'a', 'b') — covers require(...) AND new Worker(path.join(...))
  for (const m of txt.matchAll(/path\.join\s*\(\s*__dirname\s*,([^)]+)\)/g)) {
    const segs = [...m[1].matchAll(/['"]([^'"]+)['"]/g)].map((x) => x[1]);
    if (segs.length) {
      const hit = resolveCandidate(path.normalize(path.join(path.dirname(rel), ...segs)), relSet);
      if (hit) targets.push(hit);
    }
  }
  // Matches path.join(REPO_ROOT, 'server', 'services', ...) in ops/ scripts
  for (const m of txt.matchAll(/path\.join\s*\(\s*REPO_ROOT\s*,([^)]+)\)/g)) {
    const segs = [...m[1].matchAll(/['"]([^'"]+)['"]/g)].map((x) => x[1]);
    if (segs.length) {
      const hit = resolveCandidate(path.normalize(path.join(...segs)), relSet);
      if (hit) targets.push(hit);
    }
  }
  // Matches ops/agents helper: server('services', 'content', ...)
  for (const m of txt.matchAll(/\bserver\s*\(([^)]+)\)/g)) {
    const segs = [...m[1].matchAll(/['"]([^'"]+)['"]/g)].map((x) => x[1]);
    if (segs.length >= 2) {
      const hit = resolveCandidate(path.normalize(path.join('server', ...segs)), relSet);
      if (hit) targets.push(hit);
    }
  }
  return targets;
}

function findFiniteRegistryStrings(txt, varName) {
  const loopRx = new RegExp(`(?:for\\s*\\([^)]*\\b${varName}\\b[^)]*\\bof\\s+|\\b([A-Za-z_$][\\w$]*)\\s*\\.(?:map|forEach)\\s*\\(\\s*\\(?\\s*(?:\\[\\s*)?${varName}\\b)([A-Za-z_$][\\w$]*)?`);
  const lm = loopRx.exec(txt);
  const arrName = lm && (lm[1] || lm[2]);
  if (!arrName) return null;
  const decl = new RegExp(`\\b(?:const|let|var)\\s+${arrName}\\s*=\\s*\\[([\\s\\S]*?)\\n\\s*\\]`).exec(txt)
    || new RegExp(`\\b(?:const|let|var)\\s+${arrName}\\s*=\\s*\\[([^\\]]*)\\]`).exec(txt);
  return decl ? [...decl[1].matchAll(/['"]([A-Za-z0-9_./-]+)['"]/g)].map((m) => m[1]) : null;
}

function extractDynamicEdges(rel, txt, relSet) {
  const resolved = new Set();
  const wildcardDirs = [];
  if (isTestFile(rel)) return { resolved, wildcardDirs };
  for (const tm of txt.matchAll(/\b(?:require|import)\s*\(\s*`([^`$]+)\$\{([^}]+)\}/g)) {
    const prefix = tm[1];
    if (!prefix.startsWith('.')) continue;
    const base = prefix.endsWith('/') ? prefix : path.dirname(prefix);
    const dir = path.normalize(path.join(path.dirname(rel), base)).replace(/\/$/, '');
    const expr = tm[2].trim();
    const names = /^[A-Za-z_$][\w$]*$/.test(expr) ? findFiniteRegistryStrings(txt, expr) : null;
    const explicit = (names || []).map((s) => resolveCandidate(path.normalize(path.join(dir, s)), relSet)).filter((h) => h && h !== rel && !isTestFile(h));
    if (names && explicit.length) explicit.forEach((h) => resolved.add(h));
    else wildcardDirs.push(dir);
  }
  return { resolved, wildcardDirs };
}

function buildGraph(rootDir, codeFiles, relSet, viteAliases) {
  const edges = new Map();
  const wildcardEdges = new Map();
  const revEdges = new Map();
  const dynamicDirs = new Set();
  const texts = new Map();

  for (const full of codeFiles) {
    const rel = path.relative(rootDir, full);
    let txt;
    try { txt = fs.readFileSync(full, 'utf8'); } catch { continue; }
    texts.set(rel, txt);

    const out = new Set();
    for (const rx of STATIC_IMPORT_RXS) {
      for (const m of txt.matchAll(rx)) {
        const hit = resolveImportSpec(rel, m[1], relSet, viteAliases);
        if (hit) out.add(hit);
      }
    }
    for (const hit of extractPathJoinTargets(rel, txt, relSet)) out.add(hit);
    if (/try\s*\{\s*mod\s*=\s*require\s*\(\s*path\s*\)/.test(txt)) {
      for (const sm of txt.matchAll(/['"](\.\.?\/[A-Za-z0-9_./-]+)['"]/g)) {
        const hit = resolveImportSpec(rel, sm[1], relSet, viteAliases);
        if (hit) out.add(hit);
      }
    }
    const { resolved: dynResolved, wildcardDirs } = extractDynamicEdges(rel, txt, relSet);
    for (const hit of dynResolved) out.add(hit);
    const wildOut = new Set(out);
    for (const d of wildcardDirs) {
      dynamicDirs.add(d);
      for (const target of relSet) {
        if (target.startsWith(`${d}/`) && !isTestFile(target)) wildOut.add(target);
      }
    }

    edges.set(rel, out);
    wildcardEdges.set(rel, wildOut);
    for (const target of out) {
      if (!revEdges.has(target)) revEdges.set(target, new Set());
      revEdges.get(target).add(rel);
    }
  }
  return { edges, wildcardEdges, revEdges, dynamicDirs, texts };
}

function collectRuntimeRoots(rootDir, relSet, liveOnly = false) {
  const roots = new Set([
    'server/index.js',
    'server/instrument.js',
    'server/knexfile.js',
    'server/scripts/run-seo-pipeline-worker.js',
    'client/src/main.jsx',
    'client/src/App.jsx',
    'client/vite.config.js',
    'client/src/tech-capture-preview-entry.jsx',
  ]);
  if (liveOnly) return roots;
  const pkgPath = path.join(rootDir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    const pkgTxt = fs.readFileSync(pkgPath, 'utf8');
    for (const m of pkgTxt.matchAll(/\b((?:server|client|scripts|packages|shared|ops)\/[A-Za-z0-9_./-]+\.(?:js|cjs|mjs|jsx|ts|tsx))\b/g)) {
      if (relSet.has(m[1])) roots.add(m[1]);
    }
  }
  for (const rel of relSet) {
    if (
      rel.startsWith('ops/')
      || rel.startsWith('server/scripts/')
      || rel.startsWith('scripts/')
      || rel.startsWith('server/models/migrations/')
      || rel.startsWith('server/models/seeds/')
    ) {
      if (!isTestFile(rel)) roots.add(rel);
    }
  }
  return roots;
}

function bfsReachable(roots, edges, relSet) {
  const visited = new Set();
  const queue = [...roots].filter((r) => relSet.has(r));
  for (const r of queue) visited.add(r);
  while (queue.length) {
    const cur = queue.shift();
    for (const nxt of (edges.get(cur) || [])) {
      if (!visited.has(nxt)) {
        visited.add(nxt);
        queue.push(nxt);
      }
    }
  }
  return visited;
}

function classifyPrefix(prefix, relSet, reached, confirmedLive, liveReached, revEdges, texts) {
  const zeroCallers = [];
  const testOnly = [];
  const scriptOnly = [];
  const dynamicUncertain = [];
  let total = 0;
  let reachedCount = 0;
  let liveReachedCount = 0;

  for (const rel of relSet) {
    if (!rel.startsWith(prefix) || !CODE_EXTS.includes(path.extname(rel)) || isTestFile(rel)) continue;
    total++;
    const lines = (texts.get(rel) || '').split('\n').length;
    if (confirmedLive.has(rel)) {
      liveReachedCount++;
      reachedCount++;
      continue;
    }
    if (liveReached.has(rel)) {
      reachedCount++;
      dynamicUncertain.push({ file: rel, lines });
      continue;
    }
    if (reached.has(rel)) {
      reachedCount++;
      scriptOnly.push({ file: rel, lines });
      continue;
    }
    const callers = [...(revEdges.get(rel) || [])];
    const tests = callers.filter(isTestFile);
    if (tests.length > 0) testOnly.push({ file: rel, lines, test_callers: tests.slice(0, 5) });
    else zeroCallers.push({ file: rel, lines });
  }
  zeroCallers.sort((a, b) => b.lines - a.lines);
  testOnly.sort((a, b) => b.lines - a.lines);
  scriptOnly.sort((a, b) => b.lines - a.lines);
  dynamicUncertain.sort((a, b) => b.lines - a.lines);
  return { total, reached: reachedCount, live_reached: liveReachedCount, dynamic_uncertain: dynamicUncertain, script_only: scriptOnly, zero_callers: zeroCallers, test_only: testOnly };
}

function findDuplicateExports(relSet, reached, texts) {
  const exportMap = new Map();
  for (const rel of relSet) {
    if (!rel.startsWith('server/services/') || !rel.endsWith('.js') || !reached.has(rel)) continue;
    const m = (texts.get(rel) || '').match(/module\.exports\s*=\s*\{([\s\S]*?)\};?/);
    if (!m) continue;
    const keys = [...m[1].matchAll(/(?:^|[,{\s])([a-zA-Z_][a-zA-Z0-9_]{5,})\s*(?=[,}:])/g)].map((x) => x[1]);
    for (const k of new Set(keys)) {
      if (IGNORE_EXPORTS.has(k)) continue;
      if (!exportMap.has(k)) exportMap.set(k, []);
      exportMap.get(k).push(rel);
    }
  }
  return [...exportMap.entries()]
    .filter(([, files]) => files.length >= 2)
    .map(([symbol, files]) => ({ symbol, count: files.length, files: files.sort() }))
    .sort((a, b) => b.count - a.count || a.symbol.localeCompare(b.symbol))
    .slice(0, 30);
}

function findLegacyModules(relSet, reached, texts) {
  const out = {};
  for (const [label] of LEGACY_PATTERNS) out[label] = [];
  for (const rel of relSet) {
    if (!rel.startsWith('server/services/') || !rel.endsWith('.js') || isTestFile(rel)) continue;
    const base = path.basename(rel);
    const lines = (texts.get(rel) || '').split('\n').length;
    for (const [label, rx] of LEGACY_PATTERNS) {
      const target = label === 'v1_or_v2' ? base : rel;
      if (rx.test(target)) out[label].push({ file: rel, reached: reached.has(rel), lines });
    }
  }
  return out;
}

export function auditDeadCode(rootDir, opts = {}) {
  const allFiles = walkRepo(rootDir);
  const relSet = new Set(allFiles.map((f) => path.relative(rootDir, f)));
  const codeFiles = allFiles.filter((f) => CODE_EXTS.includes(path.extname(f)));
  const viteAliases = loadViteAliases(rootDir);
  const { edges, wildcardEdges, revEdges, dynamicDirs, texts } = buildGraph(rootDir, codeFiles, relSet, viteAliases);
  const liveRoots = collectRuntimeRoots(rootDir, relSet, true);
  const confirmedLive = bfsReachable(liveRoots, edges, relSet);
  const liveReached = bfsReachable(liveRoots, wildcardEdges, relSet);
  const allRoots = collectRuntimeRoots(rootDir, relSet, false);
  const allReached = bfsReachable(allRoots, wildcardEdges, relSet);
  const scopeReached = opts.liveOnly ? liveReached : allReached;

  const scopes = {
    server_services: classifyPrefix('server/services/', relSet, allReached, confirmedLive, liveReached, revEdges, texts),
    server_routes: classifyPrefix('server/routes/', relSet, allReached, confirmedLive, liveReached, revEdges, texts),
    server_utils: classifyPrefix('server/utils/', relSet, allReached, confirmedLive, liveReached, revEdges, texts),
    client_pages: classifyPrefix('client/src/pages/', relSet, allReached, confirmedLive, liveReached, revEdges, texts),
    client_components: classifyPrefix('client/src/components/', relSet, allReached, confirmedLive, liveReached, revEdges, texts),
  };

  return {
    root: rootDir,
    live_only: Boolean(opts.liveOnly),
    dynamic_loader_dirs: [...dynamicDirs].sort(),
    scopes,
    duplicate_exports: findDuplicateExports(relSet, scopeReached, texts),
    legacy_modules: findLegacyModules(relSet, scopeReached, texts),
  };
}

function formatSummary(report) {
  const lines = [`Waves Portal Dead-Code & Duplicate Engine Audit ($0 deterministic${report.live_only ? ', --live-only' : ''})`, ''];
  for (const [name, s] of Object.entries(report.scopes)) {
    lines.push(`${name}: total=${s.total} live_reached=${s.live_reached} reached=${s.reached} script_only=${s.script_only.length} zero_callers=${s.zero_callers.length} test_only=${s.test_only.length}`);
    for (const z of s.zero_callers.slice(0, 10)) lines.push(`  [ZERO] ${z.lines}L ${z.file}`);
    for (const t of s.test_only.slice(0, 10)) lines.push(`  [TEST-ONLY] ${t.lines}L ${t.file} (${t.test_callers.map((x) => path.basename(x)).join(', ')})`);
    for (const sc of s.script_only.slice(0, report.live_only ? 20 : 5)) lines.push(`  [SCRIPT-ONLY] ${sc.lines}L ${sc.file}`);
  }
  lines.push('', `Duplicate exported symbols (top ${Math.min(10, report.duplicate_exports.length)}):`);
  for (const d of report.duplicate_exports.slice(0, 10)) {
    lines.push(`  ${d.symbol} (${d.count}x): ${d.files.map((f) => f.replace('server/services/', '')).join(', ')}`);
  }
  return lines.join('\n');
}

function main(argv) {
  const json = argv.includes('--json');
  const liveOnly = argv.includes('--live-only');
  const rootIdx = argv.indexOf('--root');
  const rootDir = rootIdx >= 0 && argv[rootIdx + 1]
    ? path.resolve(argv[rootIdx + 1])
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const report = auditDeadCode(rootDir, { liveOnly });
  console.log(json ? JSON.stringify(report, null, 2) : formatSummary(report));
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2));
}
