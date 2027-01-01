process.env.JWT_SECRET = 'synthetic-ib-test';
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const registry = require('../services/intelligence-bar/action-registry');
const { tierFor } = require('../services/intelligence-bar/authorization-contract');

test('every tool-bearing module in the existing tool census joins the registry', () => {
  const fs = require('fs'), path = require('path');
  const directory = path.join(__dirname, '../services/intelligence-bar');
  for (const file of fs.readdirSync(directory).filter(name => name === 'tools.js' || name.endsWith('-tools.js'))) {
    const definitions = Object.values(require(path.join(directory, file))).filter(Array.isArray).flat()
      .filter(tool => tool && typeof tool.name === 'string' && tool.input_schema?.type === 'object');
    for (const definition of definitions) expect(registry.actions.get(definition.name)?.module).toBe(file);
  }
});

test('no wire tool definition carries oneOf/anyOf/allOf at the top level of input_schema', () => {
  // 2026-09-22: compare_vendor_pricing's top-level anyOf made Anthropic reject
  // every request that loaded it ("input_schema does not support oneOf,
  // allOf, or anyOf at the top level") — a prod 500 on the Intelligence Bar.
  const combinators = ['oneOf', 'anyOf', 'allOf'];
  const offenders = [...registry.actions.values()]
    .filter(action => combinators.some(key => key in (action.definition.input_schema || {})))
    .map(action => action.id);
  expect(offenders).toEqual([]);
  for (const scope of [{ role: 'admin', context: 'inventory' }, { role: 'admin', context: 'platform' }]) {
    for (const tool of registry.initialTools(scope.context, scope)) {
      expect(combinators.some(key => key in (tool.input_schema || {}))).toBe(false);
    }
  }
  // The stripped constraint survives in the server-side validator.
  const stripped = registry.actions.get('compare_vendor_pricing');
  expect('anyOf' in stripped.schema).toBe(true);
  expect('anyOf' in stripped.definition.input_schema).toBe(false);
});

test('a proposal-pinned customer id validates for reply_via_sms while a forged one fails', () => {
  const scope = { role: 'admin', context: 'platform' };
  const pinned = { email_id: '10000000-0000-4000-8000-000000000001', message: 'On our way', customer_id: '10000000-0000-4000-8000-000000000002' };
  expect(registry.validateInput('reply_via_sms', pinned, scope)).toBeNull();
  expect(registry.validateInput('reply_via_sms', { ...pinned, customer_id: 'not-a-uuid' }, scope)).toMatchObject({ code: 'invalid_input' });
});

test('send_autopay_setup_link validates delivery "link" so its coded refusal is reachable (Codex #6371 r23)', async () => {
  const scope = { role: 'admin', context: 'platform' };
  const input = { customer_id: '10000000-0000-4000-8000-000000000002', delivery: 'link' };
  expect(registry.validateInput('send_autopay_setup_link', input, scope)).toBeNull();
  expect(registry.validateInput('send_autopay_setup_link', { ...input, delivery: 'carrier pigeon' }, scope)).toMatchObject({ code: 'invalid_input' });
  const refused = await require('../services/intelligence-bar/customer-link-tools').executeCustomerLinkTool('send_autopay_setup_link', input, { isAdmin: true });
  expect(refused).toMatchObject({ code: 'autopay_link_only_unsupported' });
});

test('every existing tool has an explicit valid policy and a concrete executor', () => {
  expect(registry.policyErrors).toEqual([]);
  expect(registry.actions.size).toBe(Object.keys(require('../services/intelligence-bar/action-policy.json')).length);
  for (const action of registry.actions.values()) {
    expect(typeof action.executor).toBe('function');
    if (action.kind !== 'read') expect(action.approval).toMatch(/^(ui_confirm|confirmed_endpoint)$/);
  }
});

test('explain_alert rides a question that came from the bell, and a typed one finds it by discovery', () => {
  const scope = { role: 'admin', context: 'estimates' };
  const names = (extra) => registry.initialTools('estimates', { ...scope, ...extra }).map((t) => t.name);
  expect(names({ pageData: { alert_id: 'a1' } })).toContain('explain_alert');
  expect(names({})).not.toContain('explain_alert');
  expect(registry.discover({ query: 'what is this alert' }, scope).definitions[0].name).toBe('explain_alert');
});

test('Estimates can discover real inventory executors without preloading every definition', () => {
  const scope = { role: 'admin', context: 'estimates' };
  const initial = registry.initialTools(scope.context, scope);
  expect(initial.length).toBeLessThan(40);
  expect(initial.some(t => t.name === 'create_restock_request')).toBe(false);
  const found = registry.discover({ query: 'save inventory restock request', domain: 'procurement' }, scope);
  expect(found.definitions.some(t => t.name === 'create_restock_request')).toBe(true);
  expect(found.result.capabilities).toContainEqual({ id: 'create_restock_request', availability: 'loaded' });
});

describe('a search stays small (owner 2026-12-24)', () => {
  const scope = { role: 'admin', context: 'dispatch', fullAccess: true };
  const names = found => found.definitions.map(d => d.name);

  test('at most 4 definitions; the result repeats no description and names the next matches', () => {
    const found = registry.discover({ query: 'customer invoice payment text message' }, scope);
    expect(found.definitions).toHaveLength(4);
    for (const { description } of found.definitions) expect(JSON.stringify(found.result)).not.toContain(description.slice(0, 60));
    expect(found.result.capabilities.every(c => Object.keys(c).join() === 'id,availability')).toBe(true);
    expect(found.result.more_names).toHaveLength(8);
    expect(found.result.more_names.some(name => names(found).includes(name))).toBe(false);
  });

  test('every loadable tool can be loaded by its exact name, so none is out of reach', () => {
    for (const action of registry.actions.values()) {
      if (!registry.allowed(action, scope) || action.approval === 'confirmed_endpoint') continue;
      expect(names(registry.discover({ query: action.id }, scope))[0]).toBe(action.id);
    }
  });

  test('a tool the model already holds takes none of the 4 places', () => {
    const query = 'customer invoice payment text message';
    const [first] = names(registry.discover({ query }, scope));
    const again = registry.discover({ query }, scope, new Set([first]));
    expect(again.result.capabilities[0]).toEqual({ id: first, availability: 'loaded' });
    expect(names(again).filter(name => name !== first)).toHaveLength(4);
  });
});

test('set_customer_service_contact is found for its own searches and stays out of the customer edit searches (IB gap #28)', () => {
  // Offered only on the platform path, like create_invoice.
  const prior = process.env.GATE_IB_PLATFORM;
  process.env.GATE_IB_PLATFORM = 'true';
  const scope = { role: 'admin', context: 'customers', fullAccess: true };
  const ids = (query) => registry.discover({ query }, scope).result.capabilities.map((c) => c.id);
  try {
    expect(ids('add secondary contact to customer account')[0]).toBe('set_customer_service_contact');
    expect(ids('add authorized family member')).toContain('set_customer_service_contact');
    for (const query of ['update customer', 'update customer fields', 'bulk update customers', 'reviewed admin edit confirm card']) {
      expect(ids(query)).not.toContain('set_customer_service_contact');
    }
  } finally {
    if (prior === undefined) delete process.env.GATE_IB_PLATFORM;
    else process.env.GATE_IB_PLATFORM = prior;
  }
});

test('list_commercial_proposals is found for its own searches and never pushes the estimate tools out of a customer estimate search', () => {
  const scope = { role: 'admin', context: 'procurement', fullAccess: true };
  const ids = (query) => registry.discover({ query }, scope).result.capabilities.map((c) => c.id);
  expect(ids('commercial proposals')).toContain('list_commercial_proposals');
  expect(ids('customer estimate')).toEqual(expect.arrayContaining(['get_customer_estimate_context', 'save_customer_estimate']));
  expect(ids('customer estimate')).not.toContain('list_commercial_proposals');
});

test('get_sprinkler_timer_counts leads its own searches and stays out of unrelated customer searches', () => {
  const scope = { role: 'admin', context: 'dashboard', fullAccess: true };
  const ids = (query) => registry.discover({ query }, scope).result.capabilities.map((c) => c.id);
  for (const query of ['sprinkler timer counts', 'how many customers have a Hunter X2', 'how many use the Hydrawise app']) {
    expect(ids(query)[0]).toBe('get_sprinkler_timer_counts');
  }
  for (const query of ['add customer property', 'customer estimate', 'call log', 'why is a customer not getting texts']) {
    expect(ids(query)).not.toContain('get_sprinkler_timer_counts');
  }
});

test('get_customer_text_status is loaded by the search the bar ran before gap #23 and stays out of unrelated customer searches', () => {
  const scope = { role: 'admin', context: 'dashboard', fullAccess: true };
  const ids = (query) => registry.discover({ query }, scope).result.capabilities.map((c) => c.id);
  expect(ids('SMS delivery failures, opt-out status, conversation thread for a customer')).toContain('get_customer_text_status');
  expect(ids('why is a customer not getting texts')[0]).toBe('get_customer_text_status');
  // Each of these lost a tool to an earlier wording of the description (property, appointment, call).
  for (const query of ['add customer property', 'switch appointment property', 'call log']) {
    expect(ids(query)).not.toContain('get_customer_text_status');
  }
  expect(ids('add customer property')).toContain('remove_customer_property');
  expect(ids('call log')[0]).toBe('get_call_log');
});

test('Quick Links load on the pages that write texts, emails, blog posts and schedule notes, not on Estimates', () => {
  const names = (context) => registry.initialTools(context, { role: 'admin', context }).map(t => t.name);
  for (const context of ['comms', 'customers', 'dashboard', 'schedule', 'dispatch', 'seo', 'blog', 'email', 'reviews', 'leads']) {
    expect(names(context)).toContain('search_quick_links');
  }
  expect(names('estimates')).not.toContain('search_quick_links');
  expect(names('tech')).not.toContain('search_quick_links');
});

test('the dedicated agent estimate workflow preloads its permitted draft tool', () => {
  const scope = { role: 'admin', context: 'agent_estimate' };
  expect(registry.initialTools(scope.context, scope).some(tool => tool.name === 'create_agent_estimate_draft')).toBe(true);
  expect(registry.initialTools('estimates', { ...scope, context: 'estimates' }).some(tool => tool.name === 'create_agent_estimate_draft')).toBe(false);
});

test('vendor price comparison preserves the documented product ID or name alternatives', () => {
  const scope = { role: 'admin', context: 'inventory' };
  expect(registry.validateInput('compare_vendor_pricing', { product_id: '10000000-0000-4000-8000-000000000001' }, scope)).toBeNull();
  expect(registry.validateInput('compare_vendor_pricing', { product_name: 'Synthetic product' }, scope)).toBeNull();
  expect(registry.validateInput('compare_vendor_pricing', {}, scope)).toMatchObject({ code: 'invalid_input' });
  expect(registry.validateInput('compare_vendor_pricing', { product_id: 'invalid' }, scope)).toMatchObject({ code: 'invalid_input' });
});

test('technicians cannot discover admin tools or forge a tool scope', async () => {
  const scope = { role: 'technician', context: 'estimates' };
  expect(registry.discover({ query: 'customer inventory' }, scope).result.code).toBe('permission_denied');
  expect(registry.validateInput('update_customer', { customer_id: 'fixture' }, scope).code).toBe('permission_denied');
  expect(await registry.execute('send_sms', {}, scope)).toMatchObject({ code: 'permission_denied' });
  expect(registry.initialTools('tech', { role: 'technician', context: 'tech' }).some(t => t.name === 'discover_capabilities')).toBe(false);
  expect(registry.initialTools('tech', { role: 'admin', context: 'tech' }).some(t => t.name === 'discover_capabilities')).toBe(false);
});

test('list_gap_reports is offered to admins on every page and never to technicians', () => {
  expect(registry.initialTools('dashboard', { role: 'admin', context: 'dashboard' }).map(t => t.name)).toContain('list_gap_reports');
  expect(registry.initialTools('schedule', { role: 'admin', context: 'schedule' }).map(t => t.name)).toContain('list_gap_reports');
  expect(registry.initialTools('tech', { role: 'technician', context: 'tech' }).map(t => t.name)).not.toContain('list_gap_reports');
});

test('execute validates raw model arguments before a two-step executor can see approval fields', async () => {
  const action = registry.actions.get('create_customer');
  const original = action.executor;
  action.executor = jest.fn(async (_name, input) => ({ confirmed: input.confirmed }));
  const scope = { role: 'admin', context: 'customers' };
  const input = { first_name: 'Synthetic', last_name: 'Person', phone: '+15550101234' };
  try {
    expect(await registry.execute('create_customer', { ...input, confirmed: true }, scope)).toMatchObject({ code: 'invalid_input' });
    expect(await registry.execute('create_customer', { ...input, _approved: true }, scope)).toMatchObject({ code: 'invalid_input' });
    expect(action.executor).not.toHaveBeenCalled();
    expect(await registry.execute('create_customer', input, scope)).toEqual({ confirmed: false });
    expect(await registry.execute('create_customer', input, { ...scope, actionContext: { confirmed: true,
      executionPins: { _ib_customer_version: 'server-version', confirmed: false } } })).toEqual({ confirmed: true });
    expect(action.executor.mock.calls.at(-1)[1]).toMatchObject({ _ib_customer_version: 'server-version', confirmed: true });
  } finally { action.executor = original; }
});

test('unknown classification, coerced quantities, and injected approval/actor fields fail closed', () => {
  const scope = { role: 'admin', context: 'estimates' };
  expect(registry.validateInput('arbitrary_action', {}, scope).code).toBe('capability_unimplemented');
  expect(registry.validateInput('query_products', { limit: '10' }, scope).code).toBe('invalid_input');
  expect(registry.validateInput('query_products', { actorId: 'another-actor' }, scope).code).toBe('invalid_input');
  expect(registry.validateInput('query_products', { _approved: true }, scope).code).toBe('invalid_input');
  expect(tierFor('arbitrary_action')).toBe('unknown');
});

test('a legacy bare write cannot execute through the registry without server confirmation', async () => {
  expect(await registry.execute('send_sms', { confirmed: true }, { role: 'admin', context: 'customers' }))
    .toMatchObject({ code: 'approval_required' });
});

test('restricted owner actions remain in their existing workflow and do not become query tools', () => {
  const found = registry.discover({ query: 'request instant payout', domain: 'banking' }, { role: 'admin', context: 'customers' });
  expect(found.definitions.some(t => t.name === 'request_instant_payout')).toBe(false);
  expect(found.result.capabilities).toContainEqual({ id: 'request_instant_payout', availability: 'requires_existing_owner_workflow' });
});


test('merge_customers is allowed on the platform path only while GATE_IB_MERGE_CUSTOMERS is on (Codex r14 P1)', async () => {
  const action = registry.actions.get('merge_customers');
  expect(action).toBeTruthy();
  const scope = { role: 'admin', context: 'customers' };
  const original = process.env.GATE_IB_MERGE_CUSTOMERS;
  try {
    delete process.env.GATE_IB_MERGE_CUSTOMERS;
    expect(registry.allowed(action, scope)).toBe(false);
    expect(registry.initialTools('customers', scope).map(t => t.name)).not.toContain('merge_customers');
    expect(await registry.execute('merge_customers', { winner_customer_id: '10000000-0000-4000-8000-000000000001', loser_customer_id: '10000000-0000-4000-8000-000000000002' }, { ...scope, actionContext: { confirmed: true } }))
      .toMatchObject({ code: 'permission_denied' });
    process.env.GATE_IB_MERGE_CUSTOMERS = 'true';
    expect(registry.allowed(action, scope)).toBe(true);
  } finally {
    if (original === undefined) delete process.env.GATE_IB_MERGE_CUSTOMERS; else process.env.GATE_IB_MERGE_CUSTOMERS = original;
  }
});

test('outside-service writes are full-access-only on the platform path (IB scope expansion item 1, owner ruling 2026-09-28)', async () => {
  const action = registry.actions.get('resolve_sentry_issue');
  expect(action).toBeTruthy();
  expect(action.approval).toBe('ui_confirm'); // structurally two-step, NOT confirmed_endpoint
  const scope = { role: 'admin', context: 'customers' };

  // Listing: absent without fullAccess, present with it. Infra-ops tools
  // (this module included) reach the model via discover(), not the fixed
  // initialTools() list — mirrored here rather than initialTools.
  expect(registry.allowed(action, scope)).toBe(false);
  expect(registry.allowed(action, { ...scope, fullAccess: true })).toBe(true);
  const foundNoAccess = registry.discover({ query: 'resolve sentry issue' }, scope);
  expect(foundNoAccess.definitions.some(t => t.name === 'resolve_sentry_issue')).toBe(false);
  // Unlike a red-tier (confirmed_endpoint) tool, which stays visible in
  // discover()'s capabilities summary even when its definition is withheld,
  // a non-full-access request never even hears this one named.
  expect(foundNoAccess.result.capabilities.some(c => c.id === 'resolve_sentry_issue')).toBe(false);
  const foundFullAccess = registry.discover({ query: 'resolve sentry issue' }, { ...scope, fullAccess: true });
  expect(foundFullAccess.definitions.some(t => t.name === 'resolve_sentry_issue')).toBe(true);

  // Execution: refused for a non-full-access actor even with a forced call;
  // fullAccess travels on actionContext, mirroring how confirmed does.
  const denied = await registry.execute('resolve_sentry_issue', { issue_short_id: 'WAVES-PORTAL-1A' }, { ...scope, actionContext: {} });
  expect(denied).toMatchObject({ code: 'permission_denied' });

  // A full-access actor reaches the tool's own executor (which refuses on
  // its own dark-config/network path here — a real outcome, not a
  // permission_denied — proving allowed() let it through).
  const admitted = await registry.execute('resolve_sentry_issue', { issue_short_id: 'WAVES-PORTAL-1A' }, { ...scope, actionContext: { fullAccess: true } });
  expect(admitted.code).not.toBe('permission_denied');
});

test('dedicated estimate cabinet excludes every unrelated write and admin discovery', async () => {
  const scope = { role: 'admin', context: 'agent_estimate' };
  const names = require('../services/intelligence-bar/agent-estimate-policy');
  for (const context of [undefined, 'estimates', 'agent_estimate']) {
    expect(registry.initialTools('agent_estimate', { role: 'admin', context }).map(t => t.name).sort()).toEqual([...names].sort());
  }
  expect(registry.discover({ query: 'create estimate inventory' }, scope).result.code).toBe('permission_denied');
  for (const action of registry.actions.values()) {
    if (names.has(action.id)) continue;
    expect(registry.allowed(action, scope)).toBe(false);
    expect(await registry.execute(action.id, {}, { ...scope, actionContext: { confirmed: true } }))
      .toMatchObject({ code: 'permission_denied' });
  }
});

test('technician execution cannot fall through to the unscoped admin executor', async () => {
  const action = registry.actions.get('get_my_route'), original = action.executor;
  action.executor = jest.fn(async (_name, _input, context) => ({ techId: context.techId || null }));
  const scope = { role: 'technician', context: 'tech' };
  try {
    for (const techContext of [undefined, {}, { techId: '' }, { techId: ' ' }, { techName: 'Synthetic' }]) {
      expect(await registry.execute(action.id, {}, { ...scope, techContext })).toMatchObject({ code: 'permission_denied' });
    }
    expect(action.executor).not.toHaveBeenCalled();
    const techId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    expect(await registry.execute(action.id, {}, { ...scope, techContext: { techId } })).toEqual({ techId });
    expect(await registry.execute(action.id, {}, { role: 'admin', context: 'tech' })).toEqual({ techId: null });
  } finally { action.executor = original; }
});

test('sender blocking declares its Gmail filter side effect', () => {
  expect(registry.actions.get('block_sender')).toMatchObject({ kind: 'external_action', approval: 'ui_confirm' });
});


test('initial and discovered model tools exclude local contract metadata', () => {
  const scope = { role: 'admin', context: 'schedule' };
  for (const action of registry.actions.values()) {
    expect(Object.keys(action.definition).filter(key => key.startsWith('_'))).toEqual([]);
  }
  const initial = registry.initialTools('schedule', scope);
  expect(initial.some(tool => tool.name === 'switch_appointment_property')).toBe(true);
  const discovered = registry.discover({ query: 'switch appointment property', domain: 'schedule' }, scope).definitions;
  expect(discovered.some(tool => tool.name === 'switch_appointment_property')).toBe(true);
  for (const tool of [...initial, ...discovered]) {
    expect(Object.keys(tool).filter(key => key.startsWith('_'))).toEqual([]);
  }
  const original = require('../services/intelligence-bar/schedule-tools').SCHEDULE_TOOLS
    .find(tool => tool.name === 'switch_appointment_property');
  expect(original._sideEffects).toBe(true);
});

test('registry cannot directly execute owner-endpoint actions even with confirmation', async () => {
  for (const action of registry.actions.values()) {
    if (action.approval !== 'confirmed_endpoint') continue;
    const original = action.executor;
    action.executor = jest.fn();
    try {
      for (const confirmed of [false, true]) {
        expect(await registry.execute(action.id, {}, { role: 'admin', context: action.domain,
          actionContext: { confirmed, requestedBy: 'synthetic-owner' } }))
          .toMatchObject({ code: 'requires_existing_owner_workflow' });
      }
      expect(action.executor).not.toHaveBeenCalled();
    } finally { action.executor = original; }
  }
});


test('discovery requires meaningful whole-word matches instead of stopword substrings', () => {
  const scope = { role: 'admin', context: 'customers' };
  for (const query of ['do a frobnicate', 'I would like to frobnicate', 'a I the', 'frobnicate']) {
    expect(registry.discover({ query }, scope)).toMatchObject({ definitions: [], result: { status: 'capability_unimplemented' } });
  }
  expect(registry.discover({ query: 'please create a restock request', domain: 'procurement' }, scope).definitions
    .some(tool => tool.name === 'create_restock_request')).toBe(true);
});

test('appointment cancellation declares its possible Stripe follow-through effect', () => {
  expect(registry.actions.get('cancel_appointment')).toMatchObject({ kind: 'external_action', approval: 'ui_confirm' });
});


test('generic lookup verbs cannot make an unsupported capability appear discovered', () => {
  for (const verb of ['get', 'find', 'show', 'search', 'list']) {
    expect(registry.discover({ query: `${verb} a frobnicate` }, { role: 'admin', context: 'customers' }))
      .toMatchObject({ definitions: [], result: { status: 'capability_unimplemented' } });
  }
  expect(registry.discover({ query: 'get inventory stock' }, { role: 'admin', context: 'customers' })
    .definitions.length).toBeGreaterThan(0);
});

// ─── Data-scope catalog (scope-policy.js) ───────────────────────────────
// Membership lives in action-policy.json. These lists are the frozen policy
// snapshot: a tool cannot silently leave a class or join the registry without
// one. Change a list here first, then the policy file.
const SCOPE_SNAPSHOT = {
  broad: [
    'cancel_and_reschedule_far_out', 'export_payouts', 'find_duplicates', 'find_overdue_customers', 'find_similar_estimates',
    'get_ar_aging', 'get_blocked_senders', 'get_churn_analysis', 'get_csr_overview', 'get_day_summary', 'get_email_suppressions',
    'get_expenses', 'get_inbox_summary', 'get_my_route', 'get_outreach_candidates', 'get_outstanding_balances', 'get_payer_ar_aging',
    'get_payout_details', 'get_recent_completions', 'get_revenue_breakdown', 'get_stock_movements', 'get_stripe_payment_intents',
    'get_today_briefing', 'get_top_revenue_customers', 'get_truck_status', 'get_twilio_failed_messages', 'get_unanswered_threads',
    'get_unresponded_reviews', 'get_vendor_invoices', 'get_zone_density', 'list_call_partners', 'list_commercial_proposals', 'list_open_closeouts', 'search_reviews',
    // Provider and operations text that can echo customer identifiers (the
    // route's PII list): alert bodies, error text, log lines, targeting
    // predicates, trip traces, redacted call quotes still keyed by call id.
    'explain_switch', 'get_growthbook_experiments', 'get_growthbook_features', 'get_managed_agent_runs', 'get_railway_logs', 'get_scheduled_job_health',
    'get_sentry_issue_detail', 'get_sentry_new_issues', 'get_sentry_top_issues', 'get_truck_trips', 'get_twilio_alerts',
    // list_gap_reports' free-text summary/attempted fields are cleaned but not
    // customer-proven — a gap report can still carry an operator's phrasing.
    'list_gap_reports',
    // needs_me returns alert headlines and reasons, which name customers.
    'needs_me',
    // Operator free text passed through verbatim (a name or address can be
    // typed into any of these): technician notes and call snippets, restock
    // reasons, the pricing changelog, estimate service_interest, lost reasons.
    'get_estimate_funnel', 'get_lost_analysis', 'get_restock_queue', 'recent_pricing_changes', 'search_field_intelligence', 'search_knowledge_base', 'search_staff_documents',
    // customers.lead_source is operator free text ("Referral — <name>"); commit
    // messages and PR titles are developer free text where customer details
    // have appeared (AGENTS.md).
    'get_ad_attribution', 'get_customer_acquisition', 'get_commit_info', 'get_recent_merged_prs',
    // Social post titles and Google Business Profile post summaries are
    // business-authored free text a customer name or address can be typed into.
    'get_gbp_status', 'get_social_channel_status',
    // Blog and page titles, target keywords and concept labels are
    // operator-authored strings returned verbatim.
    'get_content_decay_alerts', 'get_content_pipeline', 'get_content_workflow_brief', 'get_semantic_concept_map', 'inspect_url',
    'query_blog_performance', 'query_seo_rankings',
    // Raw search queries, ad campaign/ad-group names and provider issue
    // messages, and deployment branch names are human-typed strings.
    'get_cloudflare_pages_builds', 'get_google_ads_disapprovals', 'get_google_ads_serving_status', 'get_meta_ads_delivery_status',
    'get_meta_ads_issues', 'intent_routing_report', 'query_top_queries',
    // Third-party anchor text + agent-written strategy summaries, provider
    // error messages, human-typed Play release names.
    'get_backlink_overview', 'get_integration_token_health', 'get_play_store_status',
    // read_admin_data returns whatever a catalog admin endpoint returns, which
    // can list any customer's rows (owner ruling 2026-10-12).
    'read_admin_data',
    // list_field_dev_notes returns free-form owner notes and context IDs across customers.
    'list_field_dev_notes',
    // read_staff_document returns the stored wording of any staff document.
    'read_staff_document',
    // Bank lines and memos can name a customer; video titles and page addresses are typed text.
    'get_bank_accounts', 'get_mercury_account', 'get_youtube_stats', 'get_indexnow_status',
  ],
  scoped: ['draft_email_reply', 'get_email_thread', 'get_schedule_view', 'get_stale_leads', 'match_existing_customer', 'query_customers', 'query_leads', 'search_emails'],
  actor_wide: ['search_ib_history'],
  phone_keyed: ['get_partner_call_history'],
  email_keyed: ['check_email_suppression'],
  address_keyed: ['lookup_property'],
  // unblock_sender (the blocklist is not one customer's record): refused inside a customer-scoped task rather than classed as none.
  route_wide: ['optimize_all_routes', 'optimize_tech_route', 'swap_tech_assignments', 'unblock_sender'],
  record: [
    // reads: a customer or record selector confines the rows to one customer
    'check_customer_status', 'compute_estimate', 'draft_review_reply', 'list_agent_review_drafts', 'draft_sms', 'draft_sms_reply', 'find_available_slots', 'find_schedule_gaps',
    'get_call_log', 'get_closeout_bill_preview', 'get_closeout_status', 'get_conversation_thread', 'get_customer_detail', 'get_customer_estimate_context', 'get_customer_history', 'explain_alert', 'get_customer_text_status', 'get_customer_visit_gps_proof', 'get_estimate_detail',
    'get_open_commitments', 'get_service_history',
    // billing readers (W9): one customer's invoices / one invoice, by customer or invoice selector
    'get_customer_invoices', 'get_invoice_detail',
    // one customer's messages, by customer selector
    'trace_message',
    'get_stop_details', 'get_mix_sheet', 'get_visit_prices', 'get_customer_billing', 'get_customer_texts', 'get_lawn_stop_context', 'query_revenue', 'search_messages', 'list_queued_messages',
    // writes: specific customer records proven by validateRecordTarget
    // block_sender carries no record id; validateSenderBlock binds it to the task customer's own address.
    // merge_customers' winner/loser ids are mapped to the customer collection by validateRecordTarget
    // (CUSTOMER_PAIR_SELECTORS), so both halves must belong to the task's customers.
    // repair_closeout's service_id is mapped to the appointment (APPOINTMENT_SELECTORS).
    // cancel_queued_message carries customer_id directly (its message_id is
    // not a mapped selector — the executor's own read binds the message to
    // that customer and refuses a mismatch before ever reaching a card).
    // resend_receipt's invoice_id (or invoice_number, bound by validateRecordTarget) is the invoice record.
    // remove_saved_payment_method / correct_invoice_address carry customer_id / invoice_id (validateRecordTarget
    // reads both); correct_invoice_address's invoice_number is resolved to invoice_id by the route before validation.
    // accept_estimate carries estimate_id + customer_id (validateRecordTarget binds the estimate to that customer).
    'repair_closeout', 'resend_receipt', 'cancel_queued_message', 'remove_saved_payment_method', 'correct_invoice_address', 'accept_estimate',
    // send_estimate carries estimate_id (+ optional customer_id): validateRecordTarget binds the estimate to the named customer.
    'send_estimate',
    // create_customer_link carries customer_id: the link is that customer's own.
    'create_customer_link', 'send_autopay_setup_link',
    // send_invoice carries invoice_id (or invoice_number, bound like resend_receipt's).
    'send_invoice',
    // record_payment carries invoice_id (or invoice_number, bound like send_invoice's).
    'record_payment',
    // propose_admin_edit carries customer_id for a customer or visit scoped edit (the tool binds it to the record in the endpoint);
    // a broad edit (template, timesheet) carries none and touches no customer record.
    'propose_admin_edit',
    // convert_lead carries lead_id + customer_id (validateRecordTarget binds both to the task customer).
    'convert_lead',
    'void_invoice',
    // refund_payment carries customer_id: the payment it refunds is that customer's own (refund-tools.js choosePayment).
    'refund_payment',
    // charge_saved_card carries invoice_id: the saved method must be that invoice's customer's.
    'charge_saved_card',
    // apply_account_credit carries invoice_id: the credit used is that invoice's own customer's.
    'apply_account_credit',
    // change_invoice_amounts carries invoice_id: only that invoice's own lines change.
    'change_invoice_amounts',
    // switch_visit_to_annual_prepay carries appointment_id (validateRecordTarget binds the visit to the task customer).
    'switch_visit_to_annual_prepay',
    // The invoice edit cards carry invoice_id (or invoice_number, bound like send_invoice's).
    'edit_invoice', 'archive_invoice', 'unarchive_invoice', 'unvoid_invoice',
    // The invoice reminder and payment-plan cards carry invoice_id (or invoice_number, bound like send_invoice's).
    'pause_invoice_reminders', 'resume_invoice_reminders', 'stop_invoice_reminders', 'send_invoice_reminder_now', 'schedule_invoice_send',
    'create_payment_plan', 'cancel_payment_plan',
    // create_invoice carries customer_id: the draft invoice is that customer's own.
    'create_invoice',
    // compose_email carries customer_id when it names a customer (validateRecordTarget); a typed address is held to the task customer's own by validateComposeRecipient.
    'compose_email',
    // set_customer_bill_to carries customer_id: the Bill-To and invoices it moves are that customer's own.
    'set_customer_bill_to',
    // set_customer_service_contact carries customer_id: the contacts it changes are that customer's own.
    'set_customer_service_contact',
    // update_customer_irrigation carries customer_id (and optional property_id): the irrigation record it updates is that customer's own.
    'update_customer_irrigation',
    // place_call carries customer_id or lead_id: the number called is that record's own.
    'place_call',
    // send_contract carries customer_id: the document must be that customer's own.
    'send_contract',
    // new_contract carries customer_id: the document is made for that customer.
    'new_contract',
    // schedule_sms carries customer_id: the queued text is that customer's own.
    'schedule_sms',
    // mark_en_route carries appointment_id: the visit is that customer's own.
    'mark_en_route',
    // split_visit carries appointment_id: the visit is that customer's own.
    'split_visit',
    // add_visit_service carries appointment_id: the visit is that customer's own.
    'add_visit_service',
    // label_visit_photo carries appointment_id: the photo is on that customer's own visit.
    'label_visit_photo',
    // complete_visit carries appointment_id: the visit is that customer's own.
    'complete_visit',
    // add_house_note carries customer_id: the note is that customer's own.
    'add_house_note',
    // message_office carries an optional service_id: one of the technician's own visits.
    'message_office',
    // add_customer references no record: it makes one.
    'add_customer',
    // book_visit carries service_id or customer_id: the app books it only for that customer.
    'book_visit',
    // A technician's own visit: each carries service_id (the payment also invoice_id), bound to its customer (APPOINTMENT_SELECTORS).
    'cancel_my_visit', 'change_visit_price', 'take_visit_payment',
    // remember_customer_decision carries customer_id, and its targets must be that customer's own (planDecision).
    'remember_customer_decision',
    // The Agent Review draft cards carry decision_id: a decision_id is a task record (validateRecordTarget binds the decision's customer to the task customer).
    'approve_agent_review_draft', 'revise_agent_review_draft', 'ignore_agent_review_draft',
    // resolve_dispatch_alert carries alert_id or job_id: inside a customer-specific task validateRecordTarget binds it to the alert's own visit (alertVisitBinding), so only that customer's alert passes.
    'resolve_dispatch_alert',
    // link_customer_family carries customer_id + other_customer_id (CUSTOMER_PAIR_SELECTORS reads both as customer records); unlink_customer_family carries customer_id.
    'link_customer_family', 'unlink_customer_family',
    'add_customer_property', 'assign_technician', 'block_sender', 'bulk_update_customers', 'bulk_update_leads', 'cancel_appointment', 'cancel_plan',
    'create_agent_estimate_draft',
    // reprice_future_visits carries customer_id; every visit it changes is that customer's own.
    'reprice_future_visits',
    // book_plan_visits carries customer_id (and an optional property_id); the series it books is that customer's own.
    'book_plan_visits',
    // quick_move carries appointment_id; it moves that one visit (and the plan visits the card lists).
    'quick_move',
    // change_linked_visits carries appointment_id; the jobs it also changes are linked to that visit, one customer's.
    'change_linked_visits',
    'create_appointment', 'create_customer', 'create_pending_estimate', 'merge_customers', 'move_stops_to_day', 'reply_via_sms', 'reschedule_appointment',
    'save_customer_estimate', 'send_email_reply', 'send_sms', 'set_estimate_presentation', 'set_primary_property', 'remove_customer_property', 'submit_review_reply',
    'switch_appointment_property', 'toggle_estimate_v2_view', 'toggle_show_one_time_option', 'trigger_review_request', 'update_customer',
    'update_customer_property', 'update_lead_contact', 'update_lead_status', 'update_property_access',
    // delete_duplicate_customer carries customer_id directly (the empty duplicate record).
    'delete_duplicate_customer',
  ],
};

test('every tool declares a data scope that is valid for its kind', () => {
  const scopePolicy = require('../services/intelligence-bar/scope-policy');
  const policy = require('../services/intelligence-bar/action-policy.json');
  for (const [name, entry] of Object.entries(policy)) {
    expect({ name, valid: scopePolicy.validScope(entry) }).toEqual({ name, valid: true });
    expect({ name, scope: scopePolicy.scopeOf(name) }).toEqual({ name, scope: entry.scope });
    expect(registry.actions.get(name).scope).toBe(entry.scope);
  }
  expect(scopePolicy.scopeOf('arbitrary_action')).toBeNull();
});

test('the non-trivial scope classes match the frozen snapshot and no tool sits in two of them', () => {
  const { toolsWithScope, READ_SCOPES, WRITE_SCOPES } = require('../services/intelligence-bar/scope-policy');
  for (const [scope, names] of Object.entries(SCOPE_SNAPSHOT)) expect(toolsWithScope(scope)).toEqual([...names].sort());
  const classified = Object.values(SCOPE_SNAPSHOT).flat();
  expect(new Set(classified).size).toBe(classified.length);
  const policy = require('../services/intelligence-bar/action-policy.json');
  for (const name of Object.keys(policy)) {
    if (!classified.includes(name)) expect({ name, scope: policy[name].scope }).toEqual({ name, scope: 'none' });
  }
  expect(READ_SCOPES).toEqual(['none', 'record', 'scoped', 'broad', 'actor_wide', 'phone_keyed', 'email_keyed', 'address_keyed']);
  expect(WRITE_SCOPES).toEqual(['none', 'record', 'route_wide']);
});

test('a reader whose schema takes a customer selector is never scope none', () => {
  for (const action of registry.actions.values()) {
    if (action.kind !== 'read') continue;
    const selector = ['customer_id', 'customer_name'].some(key => action.schema.properties?.[key]);
    if (selector) expect({ id: action.id, scope: action.scope }).toMatchObject({ id: action.id, scope: expect.stringMatching(/^(record|scoped)$/) });
  }
});

test('a tool with a missing or invalid scope never joins the registry', () => {
  const policy = require('../services/intelligence-bar/action-policy.json');
  const { scope: _dropped, ...unscoped } = policy.query_products;
  // Each entry is validated independently in the registry loop, so one
  // isolated load with four distinct broken tools proves every case.
  const broken = {
    query_products: unscoped, // missing
    query_vendors: { ...policy.query_vendors, scope: 'everything' }, // unknown class
    query_stock: { ...policy.query_stock, scope: 'route_wide' }, // write class on a read
    adjust_stock: { ...policy.adjust_stock, scope: 'broad' }, // read class on a write
  };
  jest.isolateModules(() => {
    jest.doMock('../services/intelligence-bar/action-policy.json', () => ({ ...policy, ...broken }));
    const isolated = require('../services/intelligence-bar/action-registry');
    expect([...isolated.policyErrors].sort()).toEqual(Object.keys(broken).sort());
    for (const name of Object.keys(broken)) {
      expect(isolated.actions.has(name)).toBe(false);
      expect(isolated.validateInput(name, {}, { role: 'admin', context: 'procurement' })).toMatchObject({ code: 'capability_unimplemented' });
    }
    expect(isolated.actions.size).toBe(Object.keys(policy).length - Object.keys(broken).length);
    jest.dontMock('../services/intelligence-bar/action-policy.json');
  });
});

test('every record reader carries a selector the task-context guards recognize', () => {
  // prepareReadInput binds customer_name/phone and injects the task customer
  // only through customer_id, and admits an unresolved-name call only through
  // hasOwnSelector; a record reader without one of these params would hand a
  // raw model-supplied selector to its executor.
  const selectorKeys = ['customer_id', 'customer_name', 'phone', 'service_id', 'candidate_service_id', 'customer_ids', 'service_ids', 'lead_ids',
    'customer_id', 'property_id', 'appointment_id', 'estimate_id', 'invoice_id', 'product_id', 'lead_id', 'email_id', 'call_id', 'review_id',
    'customerId', 'propertyId', 'appointmentId', 'estimateId', 'invoiceId', 'productId', 'leadId', 'emailId', 'callId', 'reviewId'];
  for (const action of registry.actions.values()) {
    if (action.kind !== 'read' || action.scope !== 'record') continue;
    const keys = Object.keys(action.schema.properties || {});
    expect({ id: action.id, selector: keys.some(key => selectorKeys.includes(key)) }).toEqual({ id: action.id, selector: true });
  }
});

test('every tool with a non-none scope is a PII tool, every reviewed PII tool is non-none, and only reviewed kinds have scopes', () => {
  const { PII_TOOL_NAMES, REVIEWED_PII_TOOL_NAMES, SCOPE_NONE_PII_TOOL_NAMES } = require('../services/intelligence-bar/pii-tools');
  const { scopeOf, scopesFor, validScope } = require('../services/intelligence-bar/scope-policy');
  const policy = require('../services/intelligence-bar/action-policy.json');
  for (const name of REVIEWED_PII_TOOL_NAMES) {
    expect({ name, scope: scopeOf(name) }).toEqual({ name, scope: expect.stringMatching(/^(record|scoped|broad|actor_wide|phone_keyed|email_keyed|address_keyed|route_wide)$/) });
    expect(PII_TOOL_NAMES.has(name)).toBe(true);
  }
  // The route redacts telemetry for the derived set, so a reader that returns
  // customer identities is covered by its scope class, not by a hand-kept list.
  for (const name of Object.keys(policy)) {
    expect({ name, pii: PII_TOOL_NAMES.has(name) }).toEqual({ name, pii: policy[name].scope !== 'none' || SCOPE_NONE_PII_TOOL_NAMES.has(name) });
  }
  for (const name of ['get_ar_aging', 'get_outstanding_balances', 'get_top_revenue_customers', 'get_open_commitments', 'get_truck_status', 'find_schedule_gaps']) {
    expect(PII_TOOL_NAMES.has(name)).toBe(true);
  }
  expect(PII_TOOL_NAMES.has('get_kpi_snapshot')).toBe(false);
  // A scope-none tool with free-form input is a PII tool by name (find_admin_reads takes names and phones).
  expect(policy.find_admin_reads.scope).toBe('none');
  expect(PII_TOOL_NAMES.has('find_admin_reads')).toBe(true);
  for (const name of SCOPE_NONE_PII_TOOL_NAMES) expect({ name, scope: policy[name].scope }).toEqual({ name, scope: 'none' });
  for (const kind of [undefined, '', 'write', 'READ', 'internal-write']) {
    expect(scopesFor(kind)).toEqual([]);
    expect(validScope({ kind, scope: 'none' })).toBe(false);
    expect(validScope({ kind, scope: 'record' })).toBe(false);
  }
  expect(validScope({ kind: 'read', scope: 'route_wide' })).toBe(false);
  expect(validScope({ kind: 'external_action', scope: 'broad' })).toBe(false);
});

// Owner IB history 10-12: on the dashboard the bar searched the "schedule"
// domain for a booking tool, got only schedule-domain tools back and told the
// operator it could not book. Booking is filed under "customers".
test('a domain is a ranking hint, so a schedule search still finds the booking tool', () => {
  const scope = { role: 'admin', context: 'dashboard' };
  const found = registry.discover({ query: 'create a new appointment', domain: 'schedule' }, scope);
  expect(found.result.capabilities.map(c => c.id)).toContain('create_appointment');
  expect(found.definitions.some(tool => tool.name === 'create_appointment')).toBe(true);
  // An unknown domain no longer hides every match.
  expect(registry.discover({ query: 'create a new appointment', domain: 'scheduling' }, scope)
    .result.capabilities.map(c => c.id)).toContain('create_appointment');
});

test('a tool in the named domain outranks an equal match from another domain', () => {
  const scope = { role: 'admin', context: 'dashboard' };
  const ids = registry.discover({ query: 'switch appointment property', domain: 'schedule' }, scope).result.capabilities.map(c => c.id);
  expect(ids[0]).toBe('switch_appointment_property');
});

// Full-access logins receive the ordinary page list and reach other tools via discover_capabilities.
describe('full-access login uses ordinary page list and discover_capabilities', () => {
  const names = list => list.map(t => t.name);
  const plain = context => ({ role: 'admin', context });

  test('full-access login gets the ordinary page list with discover_capabilities on ordinary admin pages', () => {
    for (const context of ['dashboard', 'customers']) {
      expect(registry.initialTools(context, { ...plain(context), fullAccess: true })).toEqual(registry.initialTools(context, plain(context)));
    }
    const list = names(registry.initialTools('dashboard', { ...plain('dashboard'), fullAccess: true }));
    expect(list[0]).toBe('discover_capabilities');
    expect(list.length).toBeLessThan(60);
  });
});
