// Nightly check: which look-ups are broken? (owner 2026-12-30: "yes, build the alerts that way")
//
// Ask Waves and Claude read the business through look-up tools. "Why are we losing leads" failed on every call for
// eight months, because a failure was only recorded when someone happened to ask. This runs each free look-up that
// needs no details typed in, once a night after the failing-jobs check, and tries a failure again a minute later.
// What failed twice is one engineering FIX row for Claude (retired on the first clean night), a line in the 5:30 AM
// Morning Ops email until it is fixed (morning-ops-audit-checks.js), and, for the look-ups in RINGS, a ring on the
// owner's phone (broken-work-alert.js).
//
// Read-only and $0: a look-up that calls a paid service, needs a detail or belongs to a technician's route is in
// LEFT_OUT with its reason, and a test fails when a new look-up is on neither list. Error text is never stored or
// shown: it can carry a customer's name. The row names the look-ups only.

const db = require('../models/db');
const logger = require('./logger');
const { postDigest } = require('./failing-jobs-check');
const { runExclusive } = require('../utils/cron-lock');
const { retireIfClean } = require('./ops-digest-fall-off');

const OPS_KEY = 'broken-lookups-check';
const STATE_KEY = 'broken_lookups.state';
const RETRY_DELAY_MS = 60 * 1000;
const TIMEOUT_MS = 30 * 1000;

// Broken, these leave customers, money or today's schedule in the dark, so they ring.
const RINGS = Object.freeze([
  'query_customers', 'get_schedule_view', 'list_open_closeouts',
  'get_unanswered_threads', 'search_messages', 'get_call_log', 'get_open_commitments',
  'get_stripe_balance', 'get_payout_history', 'list_pending_payouts', 'get_unreconciled_payouts', 'get_stripe_webhook_failures',
  'get_outstanding_balances', 'get_ar_aging', 'read_pricing_config', 'get_today_briefing',
]);

// The rest that read our own records.
const PORTAL = Object.freeze([
  'query_revenue', 'compare_technicians', 'get_sprinkler_timer_counts', 'get_recent_completions',
  'find_schedule_gaps', 'search_quick_links', 'get_sms_stats', 'list_call_partners', 'get_csr_overview', 'get_todays_activity', 'list_agent_review_drafts',
  'get_kpi_snapshot', 'get_mrr_trend', 'get_estimate_funnel', 'get_churn_analysis', 'get_service_mix', 'get_report_engagement', 'get_customer_acquisition', 'get_payer_ar_aging',
  'query_gsc_performance', 'query_top_queries', 'query_top_pages', 'query_seo_rankings', 'check_site_health', 'query_blog_performance', 'get_content_pipeline',
  'get_backlink_overview', 'compare_domains', 'get_content_decay_alerts', 'score_page_refresh_priority', 'scan_url_issues', 'indexation_report', 'canonical_conflicts',
  'sitemap_validation', 'detect_duplicates', 'intent_routing_report', 'seo_action_queue', 'seo_experiment_results', 'internal_link_graph',
  'query_products', 'query_vendors', 'find_cheapest_vendor', 'get_approval_queue', 'analyze_margins', 'get_unpriced_summary', 'query_stock', 'get_restock_queue',
  'get_truck_kit', 'get_tool_issues', 'get_equipment',
  'get_revenue_overview', 'get_service_line_pnl', 'get_ad_attribution', 'get_tech_revenue_performance', 'get_top_revenue_customers',
  'get_review_stats', 'get_unresponded_reviews', 'get_outreach_candidates', 'search_reviews', 'get_review_trends', 'get_velocity_pipeline',
  'get_tax_dashboard', 'get_expenses', 'get_equipment_depreciation', 'get_filing_deadlines', 'get_quarterly_estimate', 'get_pnl', 'get_advisor_alerts', 'get_mileage_summary',
  'get_lead_overview', 'query_leads', 'get_stale_leads', 'get_lead_funnel', 'get_source_performance', 'get_lost_analysis', 'get_response_times',
  'get_inbox_summary', 'search_emails', 'get_vendor_invoices', 'get_email_stats', 'get_blocked_senders',
  'recent_pricing_changes', 'find_similar_estimates', 'get_waveguard_tiers', 'list_commercial_proposals', 'list_gap_reports', 'needs_me', 'list_field_dev_notes',
  'get_scheduled_job_health', 'get_integration_token_health',
]);

// Free questions to an outside account of ours.
const OUTSIDE = Object.freeze([
  'get_cash_flow', 'get_fee_analysis', 'get_stripe_webhook_endpoints', 'get_stripe_payment_intents',
  'get_railway_status', 'get_railway_deployments', 'get_railway_logs', 'get_railway_variable_names', 'get_sentry_top_issues', 'get_sentry_new_issues',
  'get_cloudflare_zones', 'get_cloudflare_pages_builds', 'get_twilio_alerts', 'get_twilio_failed_messages', 'get_recent_merged_prs', 'get_app_store_status', 'get_play_store_status',
  'get_growthbook_experiments', 'get_growthbook_features', 'get_google_ads_serving_status', 'get_google_ads_disapprovals', 'get_email_suppressions',
  'get_dataforseo_balance', 'get_gbp_status', 'get_ga4_snapshot', 'get_meta_ads_delivery_status', 'get_meta_ads_issues', 'get_truck_status', 'get_truck_trips',
  'get_apify_status', 'get_social_channel_status', 'get_managed_agent_runs',
  'get_bank_accounts', 'get_mercury_account', 'get_youtube_stats', 'get_local_services_ads_results', 'get_gmail_reputation', 'get_indexnow_status', 'get_sticker_mule_orders',
]);

const NEEDS_A_DETAIL = 'needs a customer, visit, product or other detail';
const TECH_ROUTE = "reads one technician's own route";
const LEFT_OUT = Object.freeze({
  ...Object.fromEntries([
    'get_customer_history', 'get_customer_invoices', 'find_available_slots', 'cancel_and_reschedule_far_out', 'get_conversation_thread', 'get_customer_text_status',
    'trace_message', 'compare_vendor_pricing', 'get_price_trends', 'get_stock_movements', 'get_email_thread', 'get_payout_details', 'get_estimate_detail',
    'match_existing_customer', 'explain_alert', 'read_staff_document',
  ].map((name) => [name, NEEDS_A_DETAIL])),
  ...Object.fromEntries([
    'get_my_route', 'get_stop_details', 'get_service_history', 'get_mix_sheet', 'check_customer_status', 'get_my_cart', 'get_my_truck_kit',
    'get_weather_conditions', 'get_lawn_stop_context', 'get_visit_prices', 'get_customer_billing', 'get_customer_texts',
  ].map((name) => [name, TECH_ROUTE])),
  draft_sms_reply: 'paid: a model writes the draft',
  draft_email_reply: 'paid: a model writes the draft',
  export_payouts: 'makes a file',
});

// The key each of these stands on, where the 7 AM check watches that key (token-health.js). While it reads the key as
// refused, the owner's alert already names it, so the look-up gets no second alert (owner 2027-01-01).
const KEY_OF = Object.freeze({
  get_mercury_account: 'mercury', get_railway_status: 'railway', get_railway_deployments: 'railway', get_railway_logs: 'railway',
  get_railway_variable_names: 'railway', get_sentry_top_issues: 'sentry', get_sentry_new_issues: 'sentry',
  get_growthbook_experiments: 'growthbook', get_growthbook_features: 'growthbook', get_dataforseo_balance: 'dataforseo',
  get_apify_status: 'apify', get_sticker_mule_orders: 'sticker_mule', get_ga4_snapshot: 'google_analytics', get_gmail_reputation: 'google_postmaster',
});
async function refusedKeys() {
  const rows = await db('token_credentials').where({ status: 'expired' }).select('platform');
  return new Set(rows.map((row) => row.platform));
}

const PROBES = Object.freeze([...RINGS, ...PORTAL, ...OUTSIDE]);

function withTimeout(promise) {
  let timer;
  const late = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error('timed out')), TIMEOUT_MS); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

// Look-ups that put a failed read inside the answer, not at its top. A place that is only not connected is not a failure.
const FAILED_INSIDE = Object.freeze({
  get_gbp_status: ({ locations = [] }) => locations.some((place) => place.error || place.listing_state_error || place.posts_error),
});

/** True when the look-up answers. An `error` answer is a failure too: most look-ups catch their own. */
async function answers(name) {
  const registry = require('./intelligence-bar/action-registry');
  try {
    const result = await withTimeout(registry.execute(name, {}, {
      role: 'admin', context: 'platform', actionContext: { isAdmin: true, readCustomerIds: [], fullAccess: true, ownerAccess: true },
    }));
    // Switched off for everyone is not broken.
    if (result?.code === 'permission_denied') return true;
    return Boolean(result) && typeof result === 'object' && !result.error && !FAILED_INSIDE[name]?.(result);
  } catch {
    return false;
  }
}

// One at a time, so a night's check never crowds the database.
async function broken(names, ask) {
  const failed = [];
  for (const name of names) if (!await ask(name)) failed.push(name);
  return failed;
}

/** "get_lost_analysis" as staff would say it: "lost analysis". */
const lookupWords = (name) => name.replace(/^(get|query|list|find|read|check|search)_/, '').replace(/_/g, ' ');

function composeDigest(names) {
  const n = names.length;
  const what = `look-up${n === 1 ? '' : 's'}`;
  const intro = `${n} ${what} failed twice tonight, a minute apart:`;
  const where = 'Run each one to see its error, then fix the tool in server/services/intelligence-bar.';
  return {
    subject: `FIX: ${n} ${what} broken`,
    headline: `System — fix ${n} broken ${what}`,
    summary: `${n} ${what} failed twice tonight: ${names.slice(0, 3).map(lookupWords).join(', ')}${n > 3 ? ' and more' : ''}.`,
    text: [intro, '', ...names.map((name) => `- ${name}`), '', where].join('\n'),
    html: `<p>${intro}</p><ul>${names.map((name) => `<li>${name}</li>`).join('')}</ul><p>${where}</p>`,
  };
}

/** What the last check left: { checkedAt, broken } or null before the first one. */
async function readBrokenLookups(conn = db) {
  const row = await conn('system_settings').where({ key: STATE_KEY }).first('value');
  if (!row?.value) return null;
  return typeof row.value === 'string' ? JSON.parse(row.value) : row.value;
}

async function saveState(state) {
  const value = JSON.stringify(state);
  await db('system_settings')
    .insert({ key: STATE_KEY, value, category: 'ops', description: 'Look-ups the nightly check found broken' })
    .onConflict('key').merge({ value });
}

/** One nightly run. Returns { broken, delivery? }. */
async function runBrokenLookupsCheck({ ask = answers, wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }), now = () => new Date(), mailer } = {}) {
  let names = await broken(PROBES, ask);
  if (names.length) {
    await wait(RETRY_DELAY_MS);
    names = await broken(names, ask);
  }
  await saveState({ checkedAt: now().toISOString(), broken: names });
  const refused = names.some((name) => KEY_OF[name]) ? await refusedKeys() : new Set();
  const unsaid = names.filter((name) => !refused.has(KEY_OF[name]));
  if (!unsaid.length) {
    await retireIfClean(OPS_KEY);
    return { broken: names };
  }
  logger.warn(`[broken-lookups-check] ${names.length} broken: ${names.join(', ')}`);
  return { broken: names, delivery: await postDigest({ key: OPS_KEY, composed: composeDigest(unsaid), itemKeys: unsaid }, mailer) };
}

/** The nightly tick, after the failing-jobs check. A finding nobody was told of reads as a failed run. Never throws. */
async function brokenLookupsTick() {
  try {
    await runExclusive('broken-lookups-check', async () => {
      const { broken: names, delivery } = await runBrokenLookupsCheck();
      if (delivery?.ok === false) throw new Error(`${names.length} broken, not delivered (${delivery.error || 'send failed'})`);
    });
  } catch (err) {
    logger.error(`[broken-lookups-check] failed: ${err.message}`);
  }
}

module.exports = { brokenLookupsTick, runBrokenLookupsCheck, readBrokenLookups, lookupWords, OPS_KEY, STATE_KEY, RINGS, PORTAL, OUTSIDE, LEFT_OUT };
