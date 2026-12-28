'use strict';

/**
 * Which area switches a look-up needs (services/claude-access.js). A look-up that answers from two areas needs both, so
 * an area that is off is never read through another one. Anything not placed here by name needs every area.
 */
const AREAS = Object.freeze([
  { id: 'customers', label: 'Customers' },
  { id: 'schedule', label: 'Schedule' },
  { id: 'messages', label: 'Messages and calls' },
  { id: 'money', label: 'Money' },
  { id: 'staff', label: 'Staff' },
  { id: 'equipment', label: 'Equipment and inventory' },
  { id: 'marketing', label: 'Marketing' },
  { id: 'systems', label: 'Website and systems' },
]);
const EVERY = AREAS.map(({ id }) => id);

// Every look-up by name, under every area its answer holds. Read what it returns before placing one: a stock movement
// names the customer, the visit and the cost. A technician's name on a visit or a truck is not Staff; hours, pay,
// scores, workload and where they drove are.
const PLACES = [
  ['customers', 'check_address get_sprinkler_timer_counts lookup_property get_neighborhood_grass_profile'],
  ['schedule', 'get_protocol get_weather_conditions'],
  ['messages', 'get_sms_stats get_blocked_senders get_twilio_alerts search_quick_links'],
  ['money', `get_stripe_balance get_payout_history get_cash_flow get_fee_analysis list_pending_payouts get_unreconciled_payouts export_payouts
    get_mrr_trend compute_estimate read_pricing_config recent_pricing_changes get_waveguard_tiers get_filing_deadlines get_quarterly_estimate get_advisor_alerts`],
  ['staff', 'search_staff_documents'],
  ['equipment', 'query_vendors query_stock get_truck_kit get_tool_issues get_product_info get_mix_sheet'],
  ['marketing', `get_dataforseo_balance get_ga4_snapshot get_gbp_status get_google_ads_disapprovals get_meta_ads_issues get_social_channel_status get_review_stats get_review_trends
    query_gsc_performance query_top_queries query_top_pages query_seo_rankings check_site_health query_blog_performance get_content_pipeline get_backlink_overview
    compare_domains get_content_decay_alerts get_semantic_concept_map score_page_refresh_priority get_content_workflow_brief inspect_url scan_url_issues indexation_report
    canonical_conflicts sitemap_validation detect_duplicates intent_routing_report seo_action_queue seo_experiment_results internal_link_graph`],
  ['systems', `get_apify_status get_cloudflare_zones get_cloudflare_pages_builds get_cloudflare_edge_errors get_recent_merged_prs get_commit_info get_growthbook_experiments
    get_growthbook_features get_scheduled_job_health get_managed_agent_runs get_sentry_top_issues get_sentry_new_issues get_sentry_issue_detail get_app_store_status
    get_play_store_status get_integration_token_health get_railway_deployments get_railway_logs get_railway_status get_railway_variable_names explain_switch`],
  ['customers schedule', 'get_schedule_view get_recent_completions cancel_and_reschedule_far_out get_zone_density find_available_slots check_customer_status get_service_history'],
  ['customers messages', `draft_sms get_conversation_thread get_call_log get_open_commitments get_customer_text_status search_messages get_unanswered_threads list_queued_messages
    list_agent_review_drafts list_call_partners get_partner_call_history get_response_times get_inbox_summary search_emails get_email_thread get_email_stats
    get_email_suppressions check_email_suppression get_twilio_failed_messages`],
  ['customers money', `query_customers find_duplicates get_customer_invoices get_invoice_detail query_revenue get_payout_details get_stripe_payment_intents get_revenue_breakdown
    get_estimate_funnel get_churn_analysis get_outstanding_balances get_payer_ar_aging get_ar_aging get_top_revenue_customers get_customer_estimate_context get_estimate_detail
    find_similar_estimates match_existing_customer list_commercial_proposals get_lead_funnel get_lost_analysis`],
  ['customers marketing', 'get_velocity_pipeline get_unresponded_reviews search_reviews draft_review_reply'],
  ['schedule money', 'get_service_mix get_revenue_overview get_service_line_pnl compare_revenue_periods'],
  ['schedule staff', 'find_schedule_gaps'],
  ['schedule equipment', 'search_knowledge_base search_field_intelligence'],
  ['messages money', 'get_vendor_invoices'],
  ['money staff', 'get_expenses get_pnl'],
  ['money equipment', `query_products compare_vendor_pricing find_cheapest_vendor get_approval_queue get_price_trends get_unpriced_summary analyze_margins get_restock_queue
    get_tax_dashboard get_equipment_depreciation`],
  ['money marketing', 'get_google_ads_serving_status get_meta_ads_delivery_status'],
  ['money systems', 'get_stripe_webhook_endpoints get_stripe_webhook_failures'],
  ['staff equipment', 'get_truck_status get_truck_trips'],
  ['customers schedule messages', 'get_report_engagement'],
  ['customers schedule money', `get_customer_detail find_overdue_customers get_day_summary get_kpi_snapshot compare_periods get_closeout_bill_preview get_closeout_status
    list_open_closeouts`],
  ['customers schedule marketing', 'get_outreach_candidates'],
  ['customers messages money', 'query_leads get_stale_leads get_lead_overview'],
  ['customers messages staff', 'get_csr_overview'],
  ['customers money marketing', 'get_source_performance get_customer_acquisition get_ad_attribution'],
  ['schedule money staff', 'get_tech_revenue_performance'],
  ['money staff equipment', 'get_mileage_summary'],
  ['customers schedule messages money', 'get_customer_history trace_message draft_sms_reply draft_email_reply'],
  ['customers schedule money staff', 'compare_technicians'],
  ['customers schedule money equipment', 'get_stock_movements'],
  ['customers schedule staff equipment', 'get_customer_visit_gps_proof'],
  [EVERY.join(' '), 'get_todays_activity get_today_briefing list_gap_reports needs_me explain_alert list_field_dev_notes search_ib_history'],
  ['', 'find_admin_reads'], // names screens, reads none
];
const listed = (areas) => areas.split(/\s+/).filter(Boolean);
const TOOL_AREAS = new Map(PLACES.flatMap(([areas, ids]) => listed(ids).map((id) => [id, listed(areas)])));

// Made for the bar's own screen or for a technician's own day: nothing to answer here.
const NOT_FOR_CLAUDE = new Set(['offer_choices', 'make_chart', 'find_admin_edits', 'get_my_route', 'get_my_truck_kit', 'get_mix_coach', 'get_stop_details', 'get_lawn_stop_context']);

// The admin screen reads (admin-read-catalog.json), first match wins.
const SCREEN_AREAS = [
  [/^\/admin\/customers\/:id\/comms$/, 'customers messages'],
  [/^\/admin\/customers\/:id\/latest-scheduled-service$/, 'customers schedule'],
  [/^\/admin\/customers\/:id\/timeline$/, EVERY.join(' ')],
  [/^\/admin\/(estimates\/source-performance|leads\/analytics\/by-source)$/, 'customers money marketing'],
  [/^\/admin\/leads(\/|$)/, 'customers messages money'],
  [/^\/admin\/(customers|estimates|invoices|payers)(\/|$)/, 'customers money'],
  [/^\/admin\/health\/scores\//, 'customers schedule messages money'],
  [/^\/admin\/neighborhood-access\//, 'customers'],
  [/^\/admin\/dispatch\/products\//, 'money equipment'],
  [/^\/admin\/dispatch\/tech/, 'staff schedule'],
  [/^\/admin\/(dispatch|schedule)\//, 'customers schedule money'],
  [/^\/admin\/protocols\/equipment$/, 'schedule equipment'],
  [/^\/admin\/(job-forms|protocols)\//, 'schedule'],
  [/^\/admin\/csr\//, 'customers messages staff'],
  [/^\/admin\/(call-recordings|communications|email-templates|sms-templates)(\/|$)/, 'messages'],
  [/^\/admin\/(discounts|kpi-targets|pricing|pricing-config|revenue)(\/|$)/, 'money'],
  [/^\/admin\/ads\//, 'marketing money'],
  [/^\/admin\/referrals\//, 'customers marketing money'],
  [/^\/admin\/timetracking\//, 'customers schedule staff'],
];

/** The areas a look-up needs. `input` matters only to read_admin_data, where each screen has its own. */
function areasFor(action, input = null) {
  if (action.id === 'read_admin_data') {
    if (!input) return []; // offered whenever a key works; each screen is checked when it is asked for
    const match = SCREEN_AREAS.find(([pattern]) => pattern.test(String(input.endpoint)));
    return match ? listed(match[1]) : EVERY;
  }
  return TOOL_AREAS.get(action.id) || EVERY;
}

const labelOf = (id) => AREAS.find((area) => area.id === id).label;

module.exports = { AREAS, NOT_FOR_CLAUDE, PLACES, areasFor, labelOf };
