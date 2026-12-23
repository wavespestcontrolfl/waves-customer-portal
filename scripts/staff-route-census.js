#!/usr/bin/env node
// Staff route census: renders the technician allow-list
// (server/middleware/technician-scope.js) against every mounted staff route and
// writes docs/technician-reachable-routes.md. `--check` exits 1 when the
// committed file is stale, so a review always sees the reach a change grants.
//
// The file holds only the routes a technician reaches today, with no totals,
// so that two PRs merged side by side still add up to exactly what this
// script writes. The admin-only routes (most of the app) and the totals used
// to be in it: any new admin route, on any PR, then made the file stale on
// main and failed the gates job for every open PR (2026-10-03). `--all`
// prints the admin-only table to the terminal instead.
//
// Static, read-only: parses server/index.js for app.use('<mount>', <router>)
// and each router file for router.<method>('<path>', ...). "Today" reach is an
// approximation (router-wide or per-route requireAdmin); inline techRole
// branches inside handlers are not modelled, so a route marked reachable today
// may already self-scope. The "after flip" column is exact: it is the same
// matcher the middleware runs.
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const INDEX = path.join(ROOT, 'server', 'index.js');
const ROUTES = path.join(ROOT, 'server', 'routes');
const OUT = path.join(ROOT, 'docs', 'technician-reachable-routes.md');
const { technicianMayReach, TECHNICIAN_ALLOW_LIST } = require('../server/middleware/technician-scope');

// Core staff mounts: every route counts. Mixed mounts (customer + staff
// routers, or a staff router under a public prefix): only routes that run
// adminAuthenticate (directly, via the router, or via an authStack) count.
const STAFF_PREFIX = /^\/api\/(admin|tech|dispatch|knowledge)(\/|$)/;
// /api/ai carries customer-authenticated routes (/chat) beside staff ones:
// only its adminAuthenticate routes are staff reach (codex #5568 r11).
const MIXED_MOUNTS = new Set(['/api', '/api/ai', '/api/stripe/terminal', '/api/service/records']);

function readIndexMounts() {
  const src = fs.readFileSync(INDEX, 'utf8');
  const vars = new Map();
  for (const m of src.matchAll(/const\s+(\w+)\s*=\s*require\('\.\/routes\/([\w-]+)'\)/g)) vars.set(m[1], m[2]);
  const mounts = [];
  const re = /app\.use\(\s*'([^']+)'\s*,([^;]*?)\);/gs;
  for (const m of src.matchAll(re)) {
    const mount = m[1];
    if (!STAFF_PREFIX.test(mount) && !MIXED_MOUNTS.has(mount)) continue;
    const expr = m[2];
    const files = new Set();
    for (const r of expr.matchAll(/require\('\.\/routes\/([\w-]+)'\)(\.(\w+))?/g)) files.add(r[3] ? `${r[1]}#${r[3]}` : r[1]);
    for (const v of expr.matchAll(/\b(\w+)\b/g)) if (vars.has(v[1])) files.add(vars.get(v[1]));
    for (const f of files) mounts.push({ mount, file: f });
  }
  return mounts;
}

function parseRouter(fileSpec) {
  const [file, exportName] = fileSpec.split('#');
  const p = path.join(ROUTES, `${file}.js`);
  if (!fs.existsSync(p)) return { routes: [], adminWide: false, missing: true };
  const src = fs.readFileSync(p, 'utf8');
  // Router-wide guards: router.use(adminAuthenticate, requireAdmin) with NO
  // path argument. A path-scoped use — router.use('/x', requireAdmin) or
  // router.use(['/x', '/y'], requireAdmin) — guards only those prefixes
  // (admin-equipment, admin-equipment-maintenance), so it is recorded per
  // prefix instead of marking the whole router admin-only.
  // Three shapes carry requireAdmin at router level:
  //   router.use(adminAuthenticate, requireAdmin)         → every route admin-only
  //   router.use('/x', requireAdmin) / (['/x','/y'], …)   → those prefixes only
  //   router.use((req, res, next) => cond ? next() : requireAdmin(…))
  //     → an exemption gate: admin-only EXCEPT the router's own named staff
  //       exemptions (admin-inventory, admin-estimates, admin-invoices, …).
  //       Static reading cannot evaluate the condition, so these routes are
  //       kept in the census flagged "exemption gate" instead of being
  //       wrongly listed as either fully open or fully admin-only.
  // adminWideFrom: the source offset of the first pathless requireAdmin guard.
  // Express applies router.use in registration order, so routes declared
  // BEFORE it are not covered (admin-reviews' /send-time-preview).
  let adminWideFrom = Infinity;
  let exemptionGate = false;
  const adminPrefixes = [];
  // Guards hang off the exported router variable (router, or serviceRouter /
  // propertyRouter for a file exporting several).
  const guardVar = exportName || 'router';
  const useRe = new RegExp(`\\b${guardVar}\\.use\\(([^]*?)\\);`, 'g');
  for (const m of src.matchAll(useRe)) {
    const args = m[1];
    if (!/\brequireAdmin\b/.test(args)) continue;
    const trimmed = args.trim();
    const firstArg = trimmed[0];
    if (firstArg === "'" || firstArg === '"' || firstArg === '`' || firstArg === '[') {
      adminPrefixes.push(...[...args.matchAll(/(['"`])(\/[^'"`]*)\1/g)].map((x) => x[2]));
    } else if (firstArg === '(' || /^(async\s+)?function\b/.test(trimmed) || /=>/.test(trimmed)) {
      exemptionGate = true;
    } else {
      adminWideFrom = Math.min(adminWideFrom, m.index);
    }
  }
  // Where router-wide staff auth starts: a route declared BEFORE the
  // router.use(adminAuthenticate …) line is not behind it (codex #5568 r17).
  // adminAuthenticate itself or a router's own wrapper of it
  // (adminAuthenticateExceptOauthCallback in admin-email).
  const routerAuthMatch = src.match(new RegExp(`\\b${guardVar}\\.use\\([^)]*\\badminAuthenticate\\w*\\b[^)]*\\)`));
  const routerStaffAuth = !!routerAuthMatch;
  const routerAuthFrom = routerAuthMatch ? routerAuthMatch.index : Infinity;
  // Any staff-auth signal at all (router-wide or on some route): then a route
  // counts only when that auth actually covers it. A router with no visible
  // signal keeps the old count-everything rule (unknown, not dropped).
  const anyStaffAuthSignal = routerStaffAuth || /\b(adminAuthenticate|authStack)\b/.test(src.replace(/require\([^)]*\)/g, ''));
  const routes = [];
  // First argument: one quoted path or an array of quoted paths.
  const re = /\b(router|serviceRouter|propertyRouter)\.(get|post|put|patch|delete|all)\(\s*(\[[^\]]*\]|(['"`])[^'"`]+\4)\s*,([^]*?)(?=\n(?:[a-zA-Z/]|\s*\}\);|\s*$))/g;
  for (const m of src.matchAll(re)) {
    const routerVar = m[1];
    if (exportName && routerVar !== exportName && routerVar !== 'router') continue;
    const method = m[2].toUpperCase();
    const pathArg = m[3];
    const routePaths = pathArg.startsWith('[')
      ? [...pathArg.matchAll(/(['"`])([^'"`]+)\1/g)].map((x) => x[2])
      : [pathArg.slice(1, -1)];
    const head = m[5].split('\n').slice(0, 6).join('\n');
    const guards = head.split('async')[0];
    const perRouteAdmin = /\brequireAdmin\b/.test(guards);
    const staffAuth = (routerStaffAuth && m.index > routerAuthFrom) || /\b(adminAuthenticate|authStack)\b/.test(guards);
    const authUnknown = !anyStaffAuthSignal;
    for (const routePath of routePaths) {
      const prefixAdmin = adminPrefixes.some((pre) => routePath === pre || routePath.startsWith(`${pre}/`));
      const guardedByOrder = m.index > adminWideFrom;
      routes.push({ method: method === 'ALL' ? 'GET' : method, routePath, perRouteAdmin: perRouteAdmin || prefixAdmin || guardedByOrder, staffAuth, authUnknown });
    }
  }
  return { routes, adminWide: false, exemptionGate, missing: false };
}

function joinPath(mount, routePath) {
  const base = mount.replace(/\/+$/, '');
  const rest = routePath === '/' ? '' : routePath.replace(/^\/?/, '/');
  return `${base}${rest}` || '/';
}

// Replace :params with a representative value so the regexes see a real path.
function samplePath(p) {
  return p.replace(/:([a-zA-Z_]+)\??/g, (_, name) => (/sid|Sid/.test(name) ? 'CAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' : '11111111-2222-4333-8444-555555555555'))
    .replace(/\*/g, 'x').replace(/\([^)]*\)\??/g, '');
}

// Staff routes declared straight on the app (app.get('/api/...', adminAuthenticate, ...)).
function readDirectAppRoutes() {
  const src = fs.readFileSync(INDEX, 'utf8');
  const rows = [];
  const re = /\bapp\.(get|post|put|patch|delete)\(\s*'([^']+)'\s*,([^]*?)(?=\n(?:app\.|\s*\}\);|\s*$))/g;
  for (const m of src.matchAll(re)) {
    const head = m[3].split('\n').slice(0, 4).join('\n');
    if (!/\badminAuthenticate\b/.test(head)) continue;
    rows.push({ method: m[1].toUpperCase(), path: m[2], file: 'index.js', perRouteAdmin: /\brequireAdmin\b/.test(head.split('async')[0]) });
  }
  return rows;
}

// Routes only a technician who may use office messages reaches (services/tech-messages.js). Each one refuses any other
// technician itself, so it is neither open today nor closed by the flip.
const officeMessagesOnly = (method, fullPath) => !technicianMayReach(method, fullPath) && technicianMayReach(method, fullPath, { officeMessages: true });

function census() {
  const rows = [];
  for (const r of readDirectAppRoutes()) {
    const today = !r.perRouteAdmin;
    rows.push({ method: r.method, path: r.path, file: r.file, today, after: today && technicianMayReach(r.method, samplePath(r.path)), exemptionGate: false });
  }
  for (const { mount, file } of readIndexMounts()) {
    const r = parseRouter(file);
    if (r.missing) continue;
    for (const route of r.routes) {
      if (MIXED_MOUNTS.has(mount) && !route.staffAuth) continue;
      // Core mounts too: a route no staff auth covers (declared before the
      // router-wide adminAuthenticate, or a login/reset route beside per-route
      // staff routes) is not one the gate can affect.
      if (!route.staffAuth && !route.authUnknown) continue;
      const full = joinPath(mount, route.routePath);
      const officeMessages = officeMessagesOnly(route.method, samplePath(full));
      const today = !(r.adminWide || route.perRouteAdmin || officeMessages);
      const after = today && technicianMayReach(route.method, samplePath(full));
      rows.push({ method: route.method, path: full, file, today, after, officeMessages, exemptionGate: r.exemptionGate });
    }
  }
  const seen = new Set();
  return rows.filter((row) => {
    const k = `${row.method} ${row.path} ${row.file}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }).sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
}

function render(rows) {
  const allowed = rows.filter((r) => r.after);
  const newlyDenied = rows.filter((r) => r.today && !r.after);
  const line = (r) => `| ${r.method} | \`${r.path}\` | ${r.file}${r.exemptionGate ? ' (router exemption gate: admin-only unless its named staff exemption applies)' : ''} |`;
  const table = (list) => ['| Method | Path | Router |', '|---|---|---|', ...list.map(line)].join('\n');
  return [
    '# Technician-reachable staff routes',
    '',
    'Generated by `node scripts/staff-route-census.js` from `server/middleware/technician-scope.js` and `server/index.js`. Do not edit by hand; the gates CI job fails when this file is stale.',
    '',
    'Owner ruling 2026-10-02: a technician-role login reaches only its own schedule and visits, own timesheet and mileage, texts with customers on its own visits, promises and proposals, protocols, documents, pay and growth, the knowledge base read-only, and equipment/inventory read-only (owner additions 2026-10-03: the job-card restock request and the texting sender-line and discount-stacking reads; calibration stays admin-only for now). Everything else is admin-only.',
    '',
    'With GATE_STAFF_DEFAULT_DENY on, a technician reaches the routes in the first table. The routes in the second table are open to a technician today and close at the flip. Every other staff route is admin-only already and is not listed here (`node scripts/staff-route-census.js --all` prints them).',
    '',
    'A route being listed as reachable means a technician may call it; routers still scope records to the assigned technician where they did before (schedule, customers, visits, timetracking).',
    '',
    'Routers marked "router exemption gate" (admin-inventory, admin-estimates, admin-invoices, admin-drafts, admin-review-requests, …) run a router-level function that admits a technician only on the router\'s own named exemptions and otherwise requires admin; the static census cannot evaluate that condition, so their routes are listed with the flag and the allow-list match, not as open or closed.',
    '',
    `Allow-list buckets: ${[...new Set(TECHNICIAN_ALLOW_LIST.map((e) => e.bucket))].join(', ')}.`,
    '',
    '## Reachable by a technician after the flip',
    '',
    table(allowed),
    '',
    '## Reachable only with "Can use office messages" on',
    '',
    'A Team tab switch for each technician, off by default (owner 2026-12-22). It also widens the texts and promises in the first table from the technician\'s own route to every customer.',
    '',
    table(rows.filter((r) => r.officeMessages)),
    '',
    '## Open today, closed at the flip',
    '',
    table(newlyDenied),
    '',
  ].join('\n');
}

function renderAdminOnly(rows) {
  const list = rows.filter((r) => !r.today && !r.officeMessages);
  return ['## Admin-only already (unchanged)', '', '| Method | Path | Router |', '|---|---|---|',
    ...list.map((r) => `| ${r.method} | \`${r.path}\` | ${r.file} |`), ''].join('\n');
}

function main() {
  const check = process.argv.includes('--check');
  const rows = census();
  const md = render(rows);
  const counts = { allowed: rows.filter((r) => r.after).length, newlyDenied: rows.filter((r) => r.today && !r.after).length, adminOnly: rows.filter((r) => !r.today).length };
  if (process.argv.includes('--all')) {
    process.stdout.write(renderAdminOnly(rows));
    return;
  }
  if (check) {
    const current = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8') : '';
    if (current !== md) {
      console.error(`technician-routes: docs/technician-reachable-routes.md is stale — run \`node scripts/staff-route-census.js\` and commit the result (${counts.allowed} reachable, ${counts.newlyDenied} newly denied, ${counts.adminOnly} admin-only).`);
      process.exit(1);
    }
    console.log(`technician-routes: up to date (${counts.allowed} reachable, ${counts.newlyDenied} newly denied, ${counts.adminOnly} admin-only).`);
    return;
  }
  fs.writeFileSync(OUT, md);
  console.log(`technician-routes: wrote ${path.relative(ROOT, OUT)} (${counts.allowed} reachable, ${counts.newlyDenied} newly denied, ${counts.adminOnly} admin-only).`);
}

if (require.main === module) main();
module.exports = { census, render, renderAdminOnly, readIndexMounts, parseRouter };
