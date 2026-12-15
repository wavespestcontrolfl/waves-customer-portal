#!/usr/bin/env node
'use strict';
/**
 * Fast plain-Node pre-push static ratchet check (~0.1s, no Jest/jest-slot wait).
 *
 * Enforces the 5 repo-wide source-scan ratchets against committed git blobs at
 * `--head <sha>` BEFORE local Codex or CI runs:
 *   1. internal-compat-shim (scripts/compat-shim-baseline.json)
 *   2. admin-alert-raw-callsite (server/tests/fixtures/admin-alert-raw-callsites.json)
 *   3. billing-rule-home (server/tests/fixtures/billing-rule-homes.json)
 *   4. date-arithmetic-home (server/tests/fixtures/date-arithmetic-homes.json)
 *   5. invoice-amount-owed (server/tests/fixtures/credit-applied-not-owed-sites.json)
 */
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { isExcludedSource, scanSource, compareAgainstBaseline } = require('./lib/compat-shim-scan');

const COMPAT_BASELINE = 'scripts/compat-shim-baseline.json';
const ADMIN_ALERT_BASELINE = 'server/tests/fixtures/admin-alert-raw-callsites.json';
const BILLING_BASELINE = 'server/tests/fixtures/billing-rule-homes.json';
const DATE_BASELINE = 'server/tests/fixtures/date-arithmetic-homes.json';
const INVOICE_BASELINE = 'server/tests/fixtures/credit-applied-not-owed-sites.json';
const ALL_BASELINES = new Set([COMPAT_BASELINE, ADMIN_ALERT_BASELINE, BILLING_BASELINE, DATE_BASELINE, INVOICE_BASELINE]);

const ADMIN_SKIP_DIRS = new Set(['node_modules', 'tests', '__tests__', 'migrations', 'coverage', 'dist']);
const ADMIN_EXCLUDED = new Set(['services/notification-service.js', 'services/admin-alert-compose.js']);
const RAW_NOTIFY_RE = /\bnotifyAdmin\s*\(/g;

const BILLING_SKIP_DIRS = new Set([...ADMIN_SKIP_DIRS, '__mocks__', 'fixtures', 'contract-tests', 'seeds']);
const BILLING_HELPER_HOMES = {
  dateOnlyString: 'utils/date-only.js',
  completionInvoiceAmount: 'services/billing-lane.js',
  membershipDuesCoverVisit: 'services/billing-lane.js',
  siblingInvoiceCoverageVerdict: 'services/billing-lane.js',
  applyOpenSelfPayPredicates: 'services/open-balance.js',
  resolveForInvoice: 'services/payer.js',
  computeChargeAmount: 'services/stripe-pricing.js',
};
const BILLING_HELPER_DEF = new RegExp(
  `(?:\\bfunction\\s+|\\b(?:const|let|var)\\s+)(${Object.keys(BILLING_HELPER_HOMES).join('|')})\\b(?!\\s*=\\s*require)`,
  'g',
);
const BILLING_RULES = [
  {
    id: 'combined-invoice-coverage',
    re: /\bfirst_application_invoice_id\b/g,
    homes: ['services/billing-lane.js', 'services/estimate-converter.js', 'services/estimate-first-application-invoice.js', 'services/first-application-sibling-split.js'],
    use: 'Use siblingInvoiceCoverageVerdict (server/services/billing-lane.js).',
  },
  {
    id: 'payer-withdrawn-stamp',
    re: /(?:['"`]|\/\^)payer_billed:/g,
    homes: ['services/invoice-helpers.js', 'services/open-balance.js', 'services/visit-completion-packets.js', 'services/visit-linked-invoice-withdrawal.js'],
    use: 'Use applyOpenSelfPayPredicates / invoiceWithdrawnFromCustomer.',
  },
  {
    id: 'pg-date-string-slice',
    re: /\bString\([^()]*(?:\([^()]*\))?[^()]*\)\.slice\(\s*0\s*,\s*10\s*\)/g,
    homes: ['utils/date-only.js', 'utils/datetime-et.js'],
    use: 'Use dateOnlyString (server/utils/date-only.js).',
  },
  {
    id: 'home-helper-copy',
    countLine: (rel, line) => [...line.matchAll(BILLING_HELPER_DEF)].filter((m) => BILLING_HELPER_HOMES[m[1]] !== rel).length,
    homes: [],
    use: 'Import the shared billing/date helper from its home module.',
  },
];

const DATE_HOMES = ['utils/datetime-et.js', 'utils/staff-time-work-date.js', 'utils/date-only.js'];
const DATE_HOME_RELS = new Set(DATE_HOMES.map((h) => `server/${h}`));
const ONE_DAY_MS = '(?:86400000|86_400_000|864e5|8\\.64e7|24 *\\* *60 *\\* *60 *\\* *1000|60 *\\* *60 *\\* *24 *\\* *1000|1000 *\\* *60 *\\* *60 *\\* *24|60 *\\* *24 *\\* *60 *\\* *1000|24 *\\* *3600 *\\* *1000|3600 *\\* *24 *\\* *1000|1000 *\\* *3600 *\\* *24|86400 *\\* *1000|1000 *\\* *86400)';
const ANY_DAY_MS = new RegExp(`(?<![\\w.])${ONE_DAY_MS}(?![\\w.])`, 'g');
const DAY_MS_NAME = /\b(?:(?:[A-Z][A-Z0-9_]*_)?DAY_?(?:MS|MILLIS|MILLISECONDS)|(?:MS|MILLIS)_(?:PER|IN)_DAY|ONE_DAY\w*|dayMs|DAY_IN_MS)\b\b/g;
const DAY_STEP = '(?:add|plus)(?:[A-Z]\\w*)?Days(?:[A-Z]\\w*)?';
const ADD_DAYS_DEF = new RegExp([
  `\\bfunction\\s+(${DAY_STEP})\\b`,
  `\\b(?:const|let|var)\\s+(${DAY_STEP})\\b(?!\\s*=\\s*require)`,
  `\\.(${DAY_STEP})\\s*=\\s*(?:async\\s+)?(?:function\\b|\\(|\\w+\\s*=>)`,
  `^\\s*(${DAY_STEP})\\s*:\\s*(?:async\\s+)?(?:function\\b|\\(|\\w+\\s*=>)`,
  `^\\s*(?:async\\s+)?(${DAY_STEP})\\s*\\([^)]*\\)\\s*\\{`,
].join('|'), 'g');
const DATE_ONLY_RE = /\/\^\(?(?:\\d|\[0-9\])\{4\}\)?-\(?(?:\\d|\[0-9\])\{2\}\)?-\(?(?:\\d|\[0-9\])\{2\}\)?\$?\/[a-z]*|RegExp\(\s*['"`]\^\(?(?:\\\\d|\[0-9\])\{4\}\)?-\(?(?:\\\\d|\[0-9\])\{2\}\)?-\(?(?:\\\\d|\[0-9\])\{2\}\)?\$?['"`]/g;

const INVOICE_SKIP_DIRS = new Set([...ADMIN_SKIP_DIRS, 'fixtures']);
const SOURCE_EXT = /\.(?:js|jsx|mjs|cjs)$/;
const TEST_FILE = /\.(?:test|spec)\./;
const CLEAN_GIT_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
const GIT_OPTS = { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], env: CLEAN_GIT_ENV };

const gitStrict = (cwd, args) => execFileSync('git', args, { cwd, ...GIT_OPTS });
const gitProbe = (cwd, args) => { try { return gitStrict(cwd, args); } catch { return null; } };
const hasSkipDir = (rel, skipDirs) => rel.split('/').slice(0, -1).some((p) => skipDirs.has(p));

function batchReadBlobs(cwd, headRef, relPaths) {
  const unique = [...new Set(relPaths.filter(Boolean))];
  const map = new Map();
  if (unique.length === 0) return map;
  const input = `${unique.map((rel) => `${headRef}:${rel}`).join('\n')}\n`;
  const buf = execFileSync('git', ['cat-file', '--batch'], {
    cwd, input, maxBuffer: 256 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'], env: CLEAN_GIT_ENV,
  });
  let offset = 0;
  for (const rel of unique) {
    const nl = buf.indexOf(10, offset);
    if (nl < 0) break;
    const header = buf.toString('utf8', offset, nl);
    offset = nl + 1;
    if (header.endsWith(' missing')) {
      map.set(rel, null);
      continue;
    }
    const parts = header.split(' ');
    const type = parts[1];
    const size = Number.parseInt(parts[2], 10);
    const body = type === 'blob' ? buf.toString('utf8', offset, offset + size) : null;
    map.set(rel, body);
    offset += size + 1;
  }
  return map;
}

function readJsonFromMap(blobs, rel) {
  const text = blobs.get(rel);
  return text == null ? null : JSON.parse(text);
}

function isServerJs(rel, skipDirs) {
  if (!rel.startsWith('server/')) return false;
  const sub = rel.slice(7);
  const base = path.posix.basename(sub);
  return base.endsWith('.js') && !base.includes('.test.') && !hasSkipDir(sub, skipDirs);
}

function isInvoiceSource(rel) {
  const sub = rel.startsWith('server/') ? rel.slice(7) : (rel.startsWith('client/src/') ? rel.slice(11) : null);
  if (!sub) return false;
  const base = path.posix.basename(sub);
  return SOURCE_EXT.test(base) && !TEST_FILE.test(base) && !hasSkipDir(sub, INVOICE_SKIP_DIRS);
}

function isCompatSource(rel) {
  return (rel.startsWith('server/') || rel.startsWith('client/src/')) && !isExcludedSource(rel);
}

const simpleCodeLines = (src) => src.split('\n').filter((line) => !/^\s*(?:\/\/|\/?\*)/.test(line));

function stripComments(src) {
  const out = [];
  let inBlock = false;
  for (const raw of src.split('\n')) {
    let line = raw;
    if (inBlock) {
      const end = line.indexOf('*/');
      if (end < 0) continue;
      line = line.slice(end + 2);
      inBlock = false;
    }
    line = line.replace(/\/\*.*?\*\//g, ' ');
    if (/^\s*\/\*/.test(line)) { inBlock = true; continue; }
    if (/^\s*\/\//.test(line)) continue;
    out.push(line.replace(/\s\/\/\s.*$/, ''));
  }
  return out;
}

function countRule(rule, rel, lines) {
  if (rule.countLine) return lines.reduce((sum, line) => sum + rule.countLine(rel, line), 0);
  return lines.reduce((sum, line) => sum + (line.match(rule.re) || []).length, 0);
}

function evalCommittedModule(blobs, rel, cache) {
  if (cache.has(rel)) return cache.get(rel);
  const src = blobs.get(rel);
  if (src == null) return {};
  const mod = { exports: {} };
  cache.set(rel, mod.exports);
  const dir = path.posix.dirname(rel);
  const localRequire = (spec) => {
    if (spec.startsWith('.')) {
      const joined = path.posix.normalize(path.posix.join(dir, spec));
      const hit = blobs.has(joined) ? joined : `${joined}.js`;
      if (blobs.has(hit)) return evalCommittedModule(blobs, hit, cache);
    }
    return require(spec);
  };
  const fn = new Function('require', 'module', 'exports', src);
  fn(localRequire, mod, mod.exports);
  cache.set(rel, mod.exports);
  return mod.exports;
}

function buildDateRules(blobs) {
  const modCache = new Map();
  const sinks = [...new Set(DATE_HOMES.flatMap((home) => {
    const exp = evalCommittedModule(blobs, `server/${home}`, modCache);
    return Object.keys(exp).filter((n) => typeof exp[n] === 'function' && /date|day/i.test(n));
  }))];
  const sinkPart = sinks.length ? `\\b(?:${sinks.join('|')})\\(|` : '';
  const daySinkRe = new RegExp(`${sinkPart}\\.toISOString\\(\\)\\s*\\.(?:slice|substring|split)\\(|\\.slice\\(\\s*0\\s*,\\s*10\\s*\\)`);
  return [
    { id: 'add-days-function', countLine: (_r, l) => [...l.matchAll(ADD_DAYS_DEF)].length, use: 'Use shared date helpers in server/utils/datetime-et.js or date-only.js.' },
    { id: 'calendar-day-mutation', re: /\bset(?:UTC)?Date\((?:(?!\bset(?:UTC)?Date\()[^;])*?\bget(?:UTC)?Date\(\)\s*[+-]/g, use: 'Use addETDays / addStaffWorkDays instead of setDate(getDate() + n).' },
    { id: 'day-ms-math', countLine: (_r, l) => (daySinkRe.test(l) ? (l.match(ANY_DAY_MS) || []).length + (l.match(DAY_MS_NAME) || []).length : 0), use: 'Use addETDays instead of n * 86400000 for calendar days.' },
    { id: 'date-only-regex', re: DATE_ONLY_RE, use: 'Use validDateOnly / dateOnlyString (server/utils/date-only.js).' },
  ];
}

function invoiceOwedLines(src) {
  const lines = src.split('\n');
  const found = [];
  lines.forEach((line, i) => {
    if (/^\s*(?:\/\/|\/?\*)/.test(line) || !/\bcredit_applied\b|\bcreditApplied\b/.test(line)) return;
    if (/amount_paid|amountPaid/.test(lines.slice(Math.max(0, i - 4), i + 15).join('\n'))) return;
    if (/\btotal\b/i.test(lines.slice(Math.max(0, i - 4), i + 5).join('\n'))) found.push(i + 1);
  });
  return found;
}

function parseNameStatusZ(raw) {
  const parts = String(raw || '').split('\0').filter(Boolean);
  const out = [];
  for (let i = 0; i < parts.length;) {
    const status = parts[i++];
    if (status.startsWith('R') || status.startsWith('C')) {
      out.push({ status, oldPath: parts[i], newPath: parts[i + 1] });
      i += 2;
    } else {
      out.push({ status, oldPath: parts[i], newPath: parts[i] });
      i += 1;
    }
  }
  return out;
}

function checkCompatShims(blobs, files) {
  const baseline = readJsonFromMap(blobs, COMPAT_BASELINE);
  if (!baseline) return [];
  const byFile = {};
  for (const rel of files) {
    if (!isCompatSource(rel)) continue;
    const src = blobs.get(rel);
    if (src == null) continue;
    const hits = scanSource(src, rel);
    if (hits.length > 0) byFile[rel] = hits;
  }
  return compareAgainstBaseline(byFile, baseline).map(
    (r) => `[internal-compat-shim] ${r.file}: ${r.count} > ${r.cap} (${r.hits.map((h) => `L${h.line}:${h.kind}`).join(', ')})`,
  );
}

function checkAdminAlerts(blobs, files) {
  const baseline = readJsonFromMap(blobs, ADMIN_ALERT_BASELINE);
  if (!baseline) return [];
  const out = [];
  for (const rel of files) {
    if (!isServerJs(rel, ADMIN_SKIP_DIRS)) continue;
    const sub = rel.slice(7);
    if (ADMIN_EXCLUDED.has(sub)) continue;
    const src = blobs.get(rel);
    if (src == null) continue;
    const n = simpleCodeLines(src).reduce((s, l) => s + (l.match(RAW_NOTIFY_RE) || []).length, 0);
    if (n > (baseline[sub] || 0)) out.push(`[admin-alert-raw-callsite] ${sub}: ${n} raw notifyAdmin( call(s), baseline ${baseline[sub] || 0} — use raiseAdminAlert`);
  }
  return out;
}

function checkBillingRules(blobs, files) {
  const baseline = readJsonFromMap(blobs, BILLING_BASELINE);
  if (!baseline) return [];
  const out = [];
  for (const rel of files) {
    if (!isServerJs(rel, BILLING_SKIP_DIRS)) continue;
    const sub = rel.slice(7);
    const src = blobs.get(rel);
    if (src == null) continue;
    const lines = simpleCodeLines(src);
    for (const rule of BILLING_RULES) {
      if (rule.homes.includes(sub)) continue;
      const n = countRule(rule, sub, lines);
      const cap = (baseline[rule.id] && baseline[rule.id][sub]) || 0;
      if (n > cap) out.push(`[billing-rule-home:${rule.id}] ${sub}: ${n} (baseline ${cap}) — ${rule.use}`);
    }
  }
  return out;
}

function checkDateFile(sub, src, baseline, dateRules) {
  const out = [];
  const lines = stripComments(src);
  for (const rule of dateRules) {
    const ruleMap = baseline[rule.id] || {};
    const n = countRule(rule, sub, lines);
    const cap = ruleMap[sub] || 0;
    if (n > cap) out.push(`[date-arithmetic-home:${rule.id}] ${sub}: ${n} (baseline ${cap}) — ${rule.use}`);
    else if (n === 0 && Object.prototype.hasOwnProperty.call(ruleMap, sub)) {
      out.push(`[date-arithmetic-home:${rule.id}] ${sub}: count dropped to 0 — remove stale entry from ${DATE_BASELINE}`);
    }
  }
  return out;
}

function checkDateArithmetic(blobs, files, deletedFiles, dateRules) {
  const baseline = readJsonFromMap(blobs, DATE_BASELINE);
  if (!baseline) return [];
  const known = new Set(dateRules.map((r) => r.id));
  const out = Object.keys(baseline).filter((id) => !known.has(id)).map((id) => `[date-arithmetic-home] unknown rule "${id}" in ${DATE_BASELINE}`);
  const homeSet = new Set(DATE_HOMES);
  for (const rel of files) {
    if (!isServerJs(rel, BILLING_SKIP_DIRS)) continue;
    const sub = rel.slice(7);
    if (homeSet.has(sub)) continue;
    const src = blobs.get(rel);
    if (src != null) out.push(...checkDateFile(sub, src, baseline, dateRules));
  }
  for (const rel of deletedFiles) {
    if (!rel.startsWith('server/')) continue;
    const sub = rel.slice(7);
    for (const rule of dateRules) {
      if (Object.prototype.hasOwnProperty.call(baseline[rule.id] || {}, sub)) {
        out.push(`[date-arithmetic-home:${rule.id}] ${sub}: deleted file still listed in ${DATE_BASELINE}`);
      }
    }
  }
  return out;
}

function checkInvoiceOwed(blobs, files, deletedFiles, checkAll) {
  const allowlist = readJsonFromMap(blobs, INVOICE_BASELINE);
  if (!allowlist) return [];
  const out = [];
  for (const rel of files) {
    if (!isInvoiceSource(rel)) continue;
    const src = blobs.get(rel);
    if (src == null) continue;
    const n = invoiceOwedLines(src).length;
    const cap = (allowlist[rel] && allowlist[rel].max) || 0;
    if (n > cap) out.push(`[invoice-amount-owed] ${rel}: ${n} line(s) read credit_applied beside total without amount_paid (baseline ${cap})`);
  }
  const deletedSet = new Set(deletedFiles);
  const toVerify = checkAll ? Object.keys(allowlist) : Object.keys(allowlist).filter((rel) => deletedSet.has(rel));
  for (const rel of toVerify) {
    if (blobs.get(rel) == null) out.push(`[invoice-amount-owed] ${rel}: missing file still listed in ${INVOICE_BASELINE}`);
  }
  return out;
}

function classifyDiffEntries(entries) {
  const changedFiles = [];
  const deletedFiles = [];
  let needFullScan = false;
  for (const e of entries) {
    if (ALL_BASELINES.has(e.oldPath) || ALL_BASELINES.has(e.newPath)) needFullScan = true;
    if (DATE_HOME_RELS.has(e.oldPath) || DATE_HOME_RELS.has(e.newPath)) needFullScan = true;
    if (e.status === 'D') deletedFiles.push(e.oldPath);
    else {
      if (e.status.startsWith('R') && e.oldPath !== e.newPath) deletedFiles.push(e.oldPath);
      changedFiles.push(e.newPath);
    }
  }
  return { changedFiles: [...new Set(changedFiles)], deletedFiles, needFullScan };
}

function runStaticRatchets({ cwd, base, head }) {
  const mergeBase = (gitProbe(cwd, ['merge-base', base, head]) || '').trim();
  if (!mergeBase) return { ok: true, skipped: true, failures: [] };
  const entries = parseNameStatusZ(gitStrict(cwd, ['diff', '-z', '--name-status', '--diff-filter=AMDRTC', mergeBase, head]));
  if (entries.length === 0) return { ok: true, skipped: false, failures: [] };

  const { changedFiles, deletedFiles, needFullScan } = classifyDiffEntries(entries);
  const rawTargets = needFullScan
    ? gitStrict(cwd, ['ls-tree', '-r', '-z', '--name-only', head, '--', 'server', 'client/src']).split('\0').filter(Boolean)
    : changedFiles;
  const targetFiles = rawTargets.filter((rel) => isCompatSource(rel) || isServerJs(rel, ADMIN_SKIP_DIRS) || isInvoiceSource(rel));
  const relevant = needFullScan || deletedFiles.length > 0 || targetFiles.length > 0;
  if (!relevant) return { ok: true, skipped: false, failures: [] };

  const baseAndHelpers = [...ALL_BASELINES, ...DATE_HOME_RELS];
  const initialBlobs = batchReadBlobs(cwd, head, [...baseAndHelpers, ...targetFiles]);
  const invoiceAllowlist = readJsonFromMap(initialBlobs, INVOICE_BASELINE) || {};
  const extraVerify = (needFullScan ? Object.keys(invoiceAllowlist) : deletedFiles.filter((f) => Object.prototype.hasOwnProperty.call(invoiceAllowlist, f)))
    .filter((f) => !initialBlobs.has(f));
  if (extraVerify.length > 0) {
    for (const [k, v] of batchReadBlobs(cwd, head, extraVerify)) initialBlobs.set(k, v);
  }

  const dateRules = buildDateRules(initialBlobs);
  const failures = [
    ...checkCompatShims(initialBlobs, targetFiles),
    ...checkAdminAlerts(initialBlobs, targetFiles),
    ...checkBillingRules(initialBlobs, targetFiles),
    ...checkDateArithmetic(initialBlobs, targetFiles, deletedFiles, dateRules),
    ...checkInvoiceOwed(initialBlobs, targetFiles, deletedFiles, needFullScan),
  ];
  return { ok: failures.length === 0, skipped: false, failures };
}

function parseArgs(argv) {
  const opts = { base: 'origin/main', head: 'HEAD', cwd: path.resolve(__dirname, '..') };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--base') opts.base = argv[++i];
    else if (a.startsWith('--base=')) opts.base = a.slice(7);
    else if (a === '--head') opts.head = argv[++i];
    else if (a.startsWith('--head=')) opts.head = a.slice(7);
    else if (a === '--cwd') opts.cwd = path.resolve(argv[++i]);
    else if (a.startsWith('--cwd=')) opts.cwd = path.resolve(a.slice(6));
    else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (e) { console.error(`[static-ratchets] ${e.message}`); return 0; }
  const res = runStaticRatchets(opts);
  if (!res.ok) {
    console.error('[static-ratchets] BLOCKED — static ratchet violation(s) in pushed commit:');
    for (const msg of res.failures) console.error(`  • ${msg}`);
    console.error('[static-ratchets] Fix before pushing so CI does not fail 7 minutes later (bypass: SKIP_STATIC_RATCHETS=1).');
    return 1;
  }
  return 0;
}

if (require.main === module) process.exit(main());
module.exports = { runStaticRatchets };
