'use strict';

/**
 * Stand-ins for the outside services the owner's operations buttons call (Railway, GitHub, Cloudflare, Sentry, GrowthBook,
 * Search Console). Reads get the fixed answers below; writes are recorded in `asked` as `METHOD path body` and accepted.
 * An address with no answer here falls through to the harness, which blocks it.
 */
const asked = [];
const HOSTS = { railway: 'https://backboard.railway.com', github: 'https://api.github.com', cloudflare: 'https://api.cloudflare.com/client/v4', sentry: 'https://sentry.io/api/0', growthbook: 'https://api.growthbook.io' };
const ENV = {
  RAILWAY_TOKEN: 'stub', RAILWAY_PROJECT_ID: 'project-1', RAILWAY_ENVIRONMENT_ID: 'env-1', RAILWAY_SERVICE_ID: 'svc-1', GITHUB_TOKEN: 'stub', CF_API_TOKEN: 'stub', CF_ACCOUNT_ID: 'acct-1',
  SENTRY_API_TOKEN: 'stub', GROWTHBOOK_API_KEY: 'stub', GOOGLE_SERVICE_ACCOUNT_JSON: '{"client_email":"stub@example.invalid"}',
};
const ISSUE = { id: '77', shortId: 'WAVES-PORTAL-1A', title: 'Fixture error', culprit: 'fixture', level: 'error', status: 'unresolved', permalink: 'https://sentry.example.invalid/77', assignedTo: null };
const RUN = { id: 501, name: 'tests', status: 'completed', conclusion: 'failure', head_sha: 'abc1234567890' };
const READS = [
  [HOSTS.github, /\/pulls\/42$/, { number: 42, title: 'Fixture change', state: 'open', head: { sha: RUN.head_sha }, labels: [] }],
  [HOSTS.github, /\/check-runs/, { check_runs: [{ id: 9, name: 'server', status: 'completed', conclusion: 'failure', app: { slug: 'github-actions' } }] }],
  [HOSTS.github, /\/actions\/runs\/501$/, RUN],
  [HOSTS.github, /\/actions\/runs\?/, { workflow_runs: [RUN] }],
  [HOSTS.github, /\/labels/, [{ name: 'needs-review' }]],
  [HOSTS.cloudflare, /\/zones\?/, { success: true, result: [{ id: 'zone-1', name: 'wavespestcontrol.com' }] }],
  [HOSTS.cloudflare, /\/pages\/projects\?/, { success: true, result: [{ name: 'fixture-site', latest_deployment: { id: 'dep-1', latest_stage: { name: 'build', status: 'failure' } } }] }],
  [HOSTS.sentry, /\/issues\/\?/, [ISSUE]],
  [HOSTS.sentry, /\/members\//, [{ id: '5', email: 'staff@example.invalid', name: 'Fixture Staff', user: { id: '5', username: 'fixture' } }]],
  [HOSTS.growthbook, /\/features\/fixture-flag$/, { feature: { id: 'fixture-flag', valueType: 'boolean', defaultValue: 'false', dateUpdated: '2026-12-01T00:00:00Z', environments: { production: { enabled: false, rules: [] } } } }],
];
const railway = ({ query, variables }) => {
  if (/^\s*mutation/.test(query)) {
    const name = /mutation (\w+)/.exec(query)[1];
    asked.push(`${name} ${JSON.stringify(variables)}`);
    return { data: { [name]: true } };
  }
  if (/variables\(/.test(query)) return { data: { variables: {} } };
  return { data: { environment: { id: 'env-1', name: 'production', serviceInstances: { edges: [{ node: { serviceId: 'svc-1', serviceName: 'waves-customer-portal', latestDeployment: { id: 'dep-9', status: 'SUCCESS', createdAt: '2026-12-01T00:00:00Z' } } }] } } } };
};
/** The answer for one fetch, or null when no stand-in covers it. */
function handle(input, init = {}) {
  const url = String(input && input.url ? input.url : input);
  const method = (init.method || 'GET').toUpperCase();
  const host = Object.values(HOSTS).find((base) => url.startsWith(base));
  if (!host) return null;
  const reply = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  if (host === HOSTS.railway) return reply(railway(JSON.parse(init.body)));
  if (method === 'GET') { const read = READS.find(([base, path]) => base === host && path.test(url)); return read ? reply(read[2]) : null; }
  asked.push(`${method} ${url.slice(host.length)}${init.body ? ` ${init.body}` : ''}`);
  return reply({ success: true, result: { id: 'new-1' }, id: 1 });
}
const searchConsole = {
  sites: { list: async () => ({ data: { siteEntry: [{ siteUrl: 'sc-domain:wavespestcontrol.com', permissionLevel: 'siteOwner' }] } }) },
  sitemaps: { submit: async ({ siteUrl, feedpath }) => { asked.push(`sitemap ${siteUrl} ${feedpath}`); return {}; } },
};
/** The real Twilio client with only "start a call" replaced; anything else it sends meets the harness's network block. */
const phoneSystem = (twilio) => Object.assign((...args) => {
  const create = async ({ to, url }) => { asked.push(`rings ${to}, then ${new URL(url).searchParams.get('customerNumber')}`); return { sid: `CA${'c'.repeat(32)}` }; };
  return Object.defineProperty(twilio(...args), 'calls', { value: { create } });
}, twilio);

module.exports = { asked, handle, searchConsole, phoneSystem, ENV };
