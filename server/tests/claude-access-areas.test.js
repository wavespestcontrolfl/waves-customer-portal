/** Which area switches each look-up needs (services/claude-access-areas.js), against the real tools and screens. */
const { AREAS, CONNECTIONS, CONNECTION_PLACES, SECTION_CONNECTIONS, NOT_FOR_CLAUDE, PLACES, CHANGE_PLACES, SCREEN_PLACES, areasFor, areasForScreenChange } = require('../services/claude-access-areas');
const policy = require('../services/intelligence-bar/action-policy.json');
const catalog = require('../services/intelligence-bar/admin-read-catalog.json');
const openReads = require('../services/intelligence-bar/claude-open-reads.json');
const openWrites = require('../services/intelligence-bar/claude-open-writes.json');
const { ADMIN_INTEGRATIONS } = require('../config/integration-registry');

const actions = (Array.isArray(policy) ? policy : policy.actions || Object.entries(policy).map(([id, row]) => ({ id, ...row })));
const action = (id) => actions.find((row) => row.id === id);
const EVERY = [...AREAS, ...CONNECTIONS].map(({ id }) => id);
const EVERY_AREA = AREAS.map(({ id }) => id);
const screen = (endpoint) => areasFor(action('read_admin_data'), { endpoint: `/admin/${endpoint}` });

const reads = actions.filter((row) => row.kind === 'read' && !row.approval && !NOT_FOR_CLAUDE.has(row.id) && row.id !== 'read_admin_data');

test('a look-up nobody placed needs every area and connection, whatever its group', () => {
  expect(areasFor({ id: 'made_up_tool', domain: 'procurement' })).toEqual(EVERY);
});

test('a screen nobody placed needs every area, and only the connections its section uses', () => {
  expect(screen('made-up')).toEqual(EVERY_AREA);
  expect(screen('payroll/runs')).toEqual([...EVERY_AREA, 'bank']);
  expect(screen('agents/control/usage')).toEqual([...EVERY_AREA, 'ai']);
  expect(screen('bid-desk/:id')).toEqual([...EVERY_AREA, 'sam_gov']);
  expect(screen('bid-desks')).toEqual(EVERY_AREA);
  expect(areasForScreenChange('/admin/pricing-config/:key')).toEqual([...EVERY_AREA, 'gmail', 'sendgrid', 'stripe', 'twilio']);
});

// Turning Apify off once closed nearly every screen (2026-12-30).
test('no connection closes most of the screens', () => {
  for (const { id } of CONNECTIONS) {
    const shut = openReads.filter(({ endpoint }) => areasFor(action('read_admin_data'), { endpoint }).includes(id));
    expect({ id, most: shut.length > openReads.length / 6 }).toEqual({ id, most: false });
  }
});

test('every section with a connection matches a real screen or change', () => {
  const real = [...openReads, ...openWrites].map(({ endpoint }) => endpoint.replace('/admin/', ''));
  expect(SECTION_CONNECTIONS.filter(([starts]) => !real.some((endpoint) => starts.test(endpoint))).map(([starts]) => String(starts))).toEqual([]);
  expect(SECTION_CONNECTIONS.flatMap(([, ids]) => ids).filter((id) => !CONNECTIONS.some((row) => row.id === id))).toEqual([]);
});

test('every real look-up is placed by name, once, under real areas', () => {
  const placed = PLACES.flatMap(([, ids]) => ids.split(/\s+/));
  expect([...placed].sort()).toEqual(reads.map((row) => row.id).sort());
  expect(PLACES.flatMap(([areas]) => areas.split(' ')).filter((id) => id && !EVERY.includes(id))).toEqual([]);
});

test('every change behind a card is placed by name, once, under real areas', () => {
  const placed = CHANGE_PLACES.flatMap(([, ids]) => ids.split(/\s+/));
  expect([...placed].sort()).toEqual(actions.filter((row) => row.approval === 'ui_confirm' && row.role !== 'technician').map((row) => row.id).sort());
  expect(CHANGE_PLACES.flatMap(([areas]) => areas.split(' ')).filter((id) => !EVERY.includes(id))).toEqual([]);
});

test('every screen is placed by its exact name, once', () => {
  const placed = SCREEN_PLACES.flatMap(([, names]) => names.split(/\s+/).map((name) => `/admin/${name}`));
  expect([...placed].sort()).toEqual(catalog.entries.map((row) => row.endpoint).sort());
  expect(SCREEN_PLACES.flatMap(([areas]) => areas.split(' ')).filter((id) => !EVERY.includes(id))).toEqual([]);
});

test.each([
  ['get_customer_detail', 'money'], ['query_customers', 'money'], ['get_invoice_detail', 'money'], ['get_day_summary', 'money'], ['get_pnl', 'money'],
  ['get_stock_movements', 'customers'], ['get_stock_movements', 'schedule'], ['get_stock_movements', 'money'], ['get_payout_details', 'customers'], ['get_restock_queue', 'money'], ['get_invoice_detail', 'schedule'], ['get_protocol', 'money'], ['get_mix_sheet', 'schedule'], ['search_knowledge_base', 'money'], ['get_closeout_status', 'messages'], ['get_expenses', 'staff'],
  ['compare_technicians', 'staff'], ['search_staff_documents', 'staff'], ['get_truck_trips', 'staff'], ['get_conversation_thread', 'messages'], ['get_customer_history', 'messages'],
  ['send_sms', 'messages'], ['refund_payment', 'money'], ['cancel_plan', 'schedule'], ['staff_login', 'staff'], ['merge_customers', 'staff'], ['send_invoice', 'messages'], ['reschedule_appointment', 'money'],
])('%s is closed while %s is off', (id, area) => {
  expect(areasFor(action(id))).toContain(area);
});

test.each([['/admin/invoices/service-records/:customerId', 'schedule'], ['/admin/customers/:id/estimates-summary', 'messages'], ['/admin/dispatch/board', 'staff'], ['/admin/invoices/:id', 'money'], ['/admin/customers/:id/comms', 'messages'], ['/admin/timetracking/entries', 'staff'], ['/admin/payers', 'money']])('the screen %s is closed while %s is off', (endpoint, area) => {
  expect(areasFor(action('read_admin_data'), { endpoint })).toContain(area);
});

test('every connection has a look-up, change or section of its own, each real, placed once and never under an area', () => {
  const placed = CONNECTION_PLACES.flatMap(([, ids]) => ids.split(/\s+/));
  expect(placed.filter((id) => !action(id))).toEqual([]);
  expect(new Set(placed).size).toBe(placed.length);
  expect([...new Set([...CONNECTION_PLACES.flatMap(([ids]) => ids.split(' ')), ...SECTION_CONNECTIONS.flatMap(([, ids]) => ids)])].sort()).toEqual(CONNECTIONS.map(({ id }) => id).sort());
  expect(new Set(EVERY).size).toBe(EVERY.length);
});

// Tool files that ask an outside account themselves: a tool added to one needs its connection.
test.each([
  ['apify-ops-tools.js', 'apify'], ['bouncie-ops-tools.js', 'bouncie'], ['cloudflare-ops-tools.js', 'cloudflare'], ['dataforseo-ops-tools.js', 'dataforseo'],
  ['github-ops-tools.js', 'github'], ['google-ads-ops-tools.js', 'google_ads'], ['ga4-ops-tools.js', 'google_analytics'], ['gbp-ops-tools.js', 'google_business'],
  ['growthbook-tools.js', 'growthbook'], ['meta-ads-ops-tools.js', 'meta'], ['ops-tools.js', 'railway'], ['sendgrid-ops-tools.js', 'sendgrid'],
  ['sentry-ops-tools.js', 'sentry'], ['store-ops-tools.js', 'app_stores'], ['stripe-ops-tools.js', 'stripe'], ['twilio-ops-tools.js', 'twilio'],
  ['banking-tools.js', 'stripe'], ['email-tools.js', 'gmail'],
])('every tool in %s is closed while %s is off', (file, connection) => {
  const own = actions.filter((row) => row.module === file && row.id !== 'reply_via_sms');
  expect(own.length).toBeGreaterThan(0);
  expect(own.filter((row) => !areasFor(row).includes(connection)).map((row) => row.id)).toEqual([]);
});

test.each([
  ['send_sms', 'twilio'], ['reply_via_sms', 'twilio'], ['place_call', 'twilio'], ['send_invoice', 'sendgrid'], ['refund_payment', 'stripe'], ['charge_saved_card', 'stripe'],
  ['score_page_refresh_priority', 'search_console'], ['get_content_workflow_brief', 'dataforseo'], ['get_content_decay_alerts', 'search_console'], ['trace_message', 'twilio'], ['list_agent_review_drafts', 'twilio'],
  ['accept_estimate', 'twilio'], ['accept_estimate', 'sendgrid'], ['complete_visit', 'stripe'], ['cancel_appointment', 'twilio'], ['compose_email', 'gmail'], ['submit_review_reply', 'google_business'], ['submit_gsc_sitemap', 'search_console'], ['publish_blog_post', 'github'],
])('%s is closed while the connection %s is off', (id, connection) => {
  expect(areasFor(action(id))).toContain(connection);
});

test('our own records stay open with every connection off', () => {
  const connections = CONNECTIONS.map(({ id }) => id);
  for (const id of ['query_customers', 'get_schedule_view', 'query_stock', 'get_customer_history', 'add_house_note', 'needs_me']) {
    expect(areasFor(action(id)).filter((area) => connections.includes(area))).toEqual([]);
  }
});

test('a social post needs only the pages it goes to, and a page with no switch needs them all', () => {
  const post = (places) => areasFor(action('post_to_social'), { places });
  expect(post(['facebook'])).toEqual(['marketing', 'meta']);
  expect(post(['linkedin', 'google'])).toEqual(['marketing', 'linkedin', 'google_business']);
  expect(post(['x'])).toEqual(['marketing', 'zernio']);
  expect(post(['myspace'])).toEqual(expect.arrayContaining(EVERY));
  expect(areasFor(action('post_to_social'))).toEqual(['marketing']);
});

// A screen that shows a service's data, our saved copy included.
test.each([
  ['customers/:id/cards', ['stripe']], ['customers/:id/autopay-state', ['stripe']], ['customers/:id/comms', ['twilio', 'sendgrid', 'gmail']],
  ['communications/blocked-numbers', ['twilio']], ['call-recordings/stats', ['twilio']], ['leads/:id', ['twilio']],
  ['dispatch/board', ['bouncie']], ['dispatch/techs/:id', ['bouncie']], ['ads/campaigns', ['google_ads']], ['invoices/:id', []], ['schedule/list', []],
])('the screen %s needs the connections %j', (endpoint, needs) => {
  const connections = CONNECTIONS.map(({ id }) => id);
  expect(areasFor(action('read_admin_data'), { endpoint: `/admin/${endpoint}` }).filter((id) => connections.includes(id))).toEqual(needs);
});

// A new look-up that reads a service's saved copy cannot be left off the list: these tables hold nothing else.
test('every SEO look-up that reads a Search Console or ranking table needs that connection', () => {
  const source = require('fs').readFileSync(require.resolve('../services/intelligence-bar/seo-tools.js'), 'utf8');
  const missing = [...source.matchAll(/\nasync function (\w+)\([^]*?\n\}\n/g)].flatMap(([body, name]) => {
    const row = action(name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`));
    if (!row) return [];
    return [['search_console', /db\('gsc_/], ['dataforseo', /db\('seo_(target_keywords|rank_history|backlinks)/]]
      .filter(([id, table]) => table.test(body) && !areasFor(row).includes(id)).map(([id]) => `${row.id} needs ${id}`);
  });
  expect(missing).toEqual([]);
});

// Each of these can text or email the customer and check, charge, refund or cancel a payment at Stripe, in its own handler.
test.each(['refund_payment', 'accept_estimate', 'send_invoice', 'send_invoice_reminder_now', 'schedule_invoice_send', 'repair_closeout', 'record_payment', 'charge_saved_card', 'complete_visit', 'cancel_appointment', 'cancel_plan'])(
  '%s needs Stripe, Twilio and SendGrid', (id) => {
    expect(areasFor(action(id))).toEqual(expect.arrayContaining(['stripe', 'twilio', 'sendgrid']));
  });

test.each(['apply_account_credit', 'set_customer_bill_to', 'switch_visit_to_annual_prepay', 'delete_duplicate_customer', 'merge_customers', 'void_invoice'])(
  '%s can end an open checkout, so it needs Stripe', (id) => { expect(areasFor(action(id))).toContain('stripe'); });

// A service added to Settings > Integrations gets a switch here, or a reason it has none.
const SWITCH_OF = {
  plaid: 'bank', anthropic: 'ai', openai: 'ai', gemini: 'ai', typesafe: 'ai', cloudflare_workers_ai: 'ai', perplexity: 'ai', google_search_console: 'search_console',
  google_lsa: 'local_services', facebook: 'meta', instagram: 'meta', meta_ads: 'meta', meta_capi: 'meta', meta_audiences: 'meta', google_business_profile: 'google_business',
  cloudflare_turnstile: 'cloudflare', cloudflare_browser: 'cloudflare', app_store_connect: 'app_stores', google_play: 'app_stores', google_postmaster: 'gmail_postmaster', google_smtp: 'gmail',
};
const NO_SWITCH = {
  google_apis: 'maps, used inside other look-ups', open_meteo: 'weather, used inside other look-ups', aws_s3: 'file storage', posthog: 'the portal has only a key that sends, not one that reads',
  apns: 'delivers phone alerts', fcm: 'delivers phone alerts', web_push: 'delivers phone alerts', apple_wallet: 'makes passes', google_staff_signin: 'sign-in, closed to Claude',
};
// Keys the code reads that Settings > Integrations does not list: the switch each needs, or why it has none.
const KEY_WITHOUT_A_ROW = {
  ZERNIO_API_KEY: { on: 'zernio' }, STICKERMULE_API_KEY: { on: 'sticker_mule' }, APIFY_API_TOKEN: { on: 'apify' }, BOUNCIE_API_KEY: { on: 'bouncie' }, MERCURY_API_TOKEN: { on: 'bank' },
  GOOGLE_AI_API_KEY: { on: 'ai' }, GOOGLE_ADDRESS_VALIDATION_API_KEY: { why: 'addresses, used inside other look-ups' }, GOOGLE_STATIC_MAPS_API_KEY: { why: 'map pictures' },
  VITE_GOOGLE_MAPS_API_KEY: { why: 'the map in the browser' }, OMEGA_INDEXER_API_KEY: { why: 'only sends, and each one costs money' }, GIPHY_API_KEY: { why: 'picks newsletter pictures' },
  TWITTER_BEARER_TOKEN: { why: 'X charges for each read' }, AMAZON_LWA_CLIENT_SECRET: { why: 'price search, no key yet' },
};
test('every service key the code reads has a switch or a reason it has none', () => {
  const fs = require('fs');
  const path = require('path');
  const known = new Set(ADMIN_INTEGRATIONS.flatMap(({ env = {} }) => Object.values(env).flat()));
  const files = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (/^(node_modules|tests|migrations|fixtures|contract-tests)$/.test(entry.name)) return [];
    const at = path.join(dir, entry.name);
    return entry.isDirectory() ? files(at) : at.endsWith('.js') ? [at] : [];
  });
  const read = files(path.join(__dirname, '..')).flatMap((file) => [...fs.readFileSync(file, 'utf8').matchAll(/\b[A-Z][A-Z0-9_]*_(?:API_KEY|API_TOKEN|CLIENT_SECRET|BEARER_TOKEN)\b/g)].map(([key]) => key));
  expect([...new Set(read)].filter((key) => !known.has(key) && !KEY_WITHOUT_A_ROW[key])).toEqual([]);
  const switches = CONNECTIONS.map(({ id }) => id);
  expect(Object.values(KEY_WITHOUT_A_ROW).filter(({ on, why }) => !(why || switches.includes(on)))).toEqual([]);
});

test('every service in Settings > Integrations has a switch or a reason it has none', () => {
  const switches = CONNECTIONS.map(({ id }) => id);
  const missing = ADMIN_INTEGRATIONS.map(({ id }) => id).filter((id) => !NO_SWITCH[id] && !switches.includes(SWITCH_OF[id] || id));
  expect(missing).toEqual([]);
});
