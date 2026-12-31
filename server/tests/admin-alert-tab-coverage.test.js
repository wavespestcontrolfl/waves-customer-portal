/**
 * Every server-built /admin/<page>?tab=<key> or /admin/<page>#tab=<key> link
 * must resolve to a tab accepted by that admin page. admin-link-route-coverage
 * checks only the path; without this guard, deleting or renaming a tab leaves
 * live notifications silently falling back to the page's default tab.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const SERVER = path.join(ROOT, 'server');
const SKIP_DIRS = new Set(['tests', '__tests__', 'node_modules', 'migrations']);

// Canonical accepted URL/hash tab keys per admin page (includes hidden-from-nav
// tabs that still render via bookmark/alert links, and Customer 360 sub-tabs on
// /admin/customers?customerId=...&tab=comms).
const ACCEPTED_PAGE_TABS = {
  accounting: new Set(['reports', 'coa', 'journal', 'reconcile', 'close']),
  agents: new Set(['needs-you', 'checking', 'overview', 'activity', 'dispatch', 'drafts', 'shadow', 'models']),
  banking: new Set(['payouts', 'cashflow', 'reconciliation', 'exports', 'forecast']),
  'billing-recovery': new Set(['visits', 'drafts', 'unpaid', 'at-risk']),
  bids: new Set(['desk', 'kit', 'sites', 'contracts', 'builders', 'restaurants', 'mail']),
  blog: new Set(['posts', 'calendar', 'audit', 'autopilot', 'published', 'drafts', 'queued', 'ideas']),
  communications: new Set(['need', 'sms', 'calls', 'voicemail', 'email', 'owed', 'triage', 'portal', 'templates', 'email_templates', 'call_routing', 'events']),
  compliance: new Set(['dashboard', 'log', 'limits', 'licenses', 'credentials', 'field-ai']),
  contracts: new Set(['templates', 'requests']),
  customers: new Set(['directory', 'map', 'intelligence', 'comms', 'billing']),
  dispatch: new Set(['scoreboard', 'board', 'schedule', 'protocols', 'gate-codes', 'truck']),
  equipment: new Set(['assets', 'maintenance', 'analytics', 'tank-mixes', 'job-costs', 'calibrations', 'equipment', 'fleet', 'vehicles', 'mileage']),
  inventory: new Set(['products', 'mapping', 'approvals', 'vendors', 'forecast', 'missed-stock', 'limits', 'unit-review', 'restock', 'price-match', 'rebates', 'registry', 'lawnFacts', 'lawnContent', 'protocols']),
  knowledge: new Set(['articles', 'company-facts', 'health']),
  'lawn-assessments': new Set(['funnel', 'field']),
  newsletter: new Set(['dashboard', 'history', 'subscribers', 'events', 'automations']),
  pipeline: new Set(['dashboard', 'leads', 'estimates', 'new']),
  ppc: new Set(['ppc-dashboard', 'overview', 'call-bridge', 'service-lines', 'advisor', 'route-fill', 'capacity']),
  'pricing-logic': new Set(['prices', 'margins', 'rate-review', 'notices']),
  referrals: new Set(['dashboard', 'queue', 'promoters', 'payouts', 'analytics', 'settings']),
  reviews: new Set(['reviews', 'responded', 'removed', 'all', 'requests', 'pipeline', 'never', 'activity', 'incentives', 'texts']),
  'service-library': new Set(['catalog', 'protocols', 'discounts']),
  settings: new Set(['general', 'integrations', 'gates', 'link-library', 'service-reports', 'blackout-days', 'day-start', 'kpi-targets', 'operating-costs', 'system', 'usage']),
  tax: new Set(['overview', 'rates', 'services', 'exemptions', 'equipment', 'expenses', 'bankimport', 'ledger', 'return', 'salestax', 'form1099', 'mileage', 'pnl', 'filings', 'advisor', 'exports']),
  timetracking: new Set(['dashboard', 'recruiting', 'approvals', 'entries', 'analytics', 'team', 'documents', 'protocol-audit', 'payroll', 'payroll-employees', 'payroll-leave', 'payroll-share', 'payroll-forms', 'pay-stubs', 'scoreboard-preview']),
};

// Tabs permanently deleted from the UI must never be emitted by server code.
const RETIRED_PAGE_TABS = new Set([
  'pipeline:pricing',
  'tax:revenue',
  'tax:ar',
  'communications:csr',
  'communications:notifications',
  'communications:queue',
  'agents:typed',
  'agents:hygiene',
  'agents:queue',
  'dispatch:revenue',
  'dispatch:capacity',
  'dispatch:scorecard',
  'inventory:margins',
  'inventory:scrape',
  'inventory:price-sync',
  'timetracking:scoreboard',
  'timetracking:timesheet',
  'reviews:outreach',
  'reviews:drafts',
  'reviews:gbp',
  'reviews:info',
  'reviews:hours',
  'reviews:services',
  'reviews:photos',
  'reviews:queue',
  'reviews:history',
]);

const TAB_LINK_RE = /[`'"](?:https?:\/\/[^/\s`'"]+)?\/admin\/([a-z0-9-]+)(?:[^`'"\s]*?)(?:[?#&])tab=([a-z0-9_-]+)/gi;
const NOT_A_LINK = /\b(router|app)\.(get|post|put|patch|delete|use|all)\(|\bendpoint\b/;

function serverSources(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) serverSources(full, out);
    else if (entry.name.endsWith('.js') && !entry.name.endsWith('.test.js')) out.push(full);
  }
  return out;
}

test('every server-built /admin tab link resolves to an accepted tab on its target page', () => {
  const broken = [];
  const retired = [];
  for (const file of serverSources(SERVER)) {
    const rel = path.relative(ROOT, file);
    fs.readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
      const code = line.trim();
      if (/^(\/\/|\/\*|\*)/.test(code) || NOT_A_LINK.test(code)) return;
      for (const match of code.matchAll(TAB_LINK_RE)) {
        const page = match[1].toLowerCase();
        const tab = match[2];
        const key = `${page}:${tab}`;
        if (RETIRED_PAGE_TABS.has(key)) {
          retired.push(`${rel}:${index + 1} /admin/${page} tab=${tab}`);
          continue;
        }
        const allowed = ACCEPTED_PAGE_TABS[page];
        if (!allowed || !allowed.has(tab)) {
          broken.push(`${rel}:${index + 1} /admin/${page} tab=${tab}`);
        }
      }
    });
  }
  expect(retired).toEqual([]);
  expect(broken).toEqual([]);
});
