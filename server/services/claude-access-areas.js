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
// names the customer, the visit and the cost. A technician's name on a visit or a truck is not Staff; a person's paid
// hours, pay, scores, workload and where they drove are. The company's labor rate and costs are Money. The services
// someone has or had are Schedule. The day of the last contact and how a customer found Waves are Customers; what was
// said is Messages.
const PLACES = [
  ['customers', 'check_address get_sprinkler_timer_counts lookup_property get_neighborhood_grass_profile'],
  ['schedule', 'get_weather_conditions'],
  ['messages', 'get_sms_stats get_blocked_senders get_twilio_alerts search_quick_links'],
  ['money', `get_stripe_balance get_payout_history get_cash_flow get_fee_analysis list_pending_payouts get_unreconciled_payouts export_payouts
    get_mrr_trend compute_estimate read_pricing_config recent_pricing_changes get_waveguard_tiers get_filing_deadlines get_quarterly_estimate get_advisor_alerts`],
  ['staff', 'search_staff_documents'],
  ['equipment', 'query_vendors query_stock get_tool_issues get_product_info'],
  ['marketing', `get_dataforseo_balance get_ga4_snapshot get_gbp_status get_google_ads_disapprovals get_meta_ads_issues get_social_channel_status get_review_stats get_review_trends
    query_gsc_performance query_top_queries query_top_pages query_seo_rankings check_site_health query_blog_performance get_content_pipeline get_backlink_overview
    compare_domains get_content_decay_alerts get_semantic_concept_map score_page_refresh_priority get_content_workflow_brief inspect_url scan_url_issues indexation_report
    canonical_conflicts sitemap_validation detect_duplicates intent_routing_report seo_action_queue seo_experiment_results internal_link_graph`],
  ['systems', `get_apify_status get_cloudflare_zones get_cloudflare_pages_builds get_cloudflare_edge_errors get_recent_merged_prs get_commit_info get_growthbook_experiments
    get_growthbook_features get_scheduled_job_health get_managed_agent_runs get_sentry_top_issues get_sentry_new_issues get_sentry_issue_detail get_app_store_status
    get_play_store_status get_integration_token_health get_railway_deployments get_railway_logs get_railway_status get_railway_variable_names explain_switch`],
  ['customers schedule', 'get_recent_completions cancel_and_reschedule_far_out get_zone_density find_available_slots get_service_history'],
  ['customers messages', `draft_sms get_conversation_thread get_call_log get_open_commitments get_customer_text_status search_messages get_unanswered_threads list_queued_messages
    list_agent_review_drafts list_call_partners get_partner_call_history get_response_times get_inbox_summary search_emails get_email_thread get_email_stats
    get_email_suppressions check_email_suppression get_twilio_failed_messages`],
  ['customers money', `find_duplicates query_revenue get_payout_details get_stripe_payment_intents get_estimate_funnel get_churn_analysis
    get_outstanding_balances get_payer_ar_aging get_ar_aging find_similar_estimates list_commercial_proposals get_lead_funnel get_lost_analysis`],
  ['customers marketing', 'get_velocity_pipeline get_unresponded_reviews search_reviews draft_review_reply'],
  ['schedule money', 'get_protocol get_service_mix get_revenue_overview get_service_line_pnl compare_revenue_periods'],
  ['schedule staff', 'find_schedule_gaps'],
  ['schedule equipment', 'get_truck_kit'],
  ['messages money', 'get_vendor_invoices'],
  ['money staff', 'get_expenses get_pnl'],
  ['money equipment', `query_products compare_vendor_pricing find_cheapest_vendor get_approval_queue get_price_trends get_unpriced_summary get_restock_queue
    get_equipment_depreciation`],
  ['money marketing', 'get_google_ads_serving_status get_meta_ads_delivery_status'],
  ['money systems', 'get_stripe_webhook_endpoints get_stripe_webhook_failures'],
  ['staff equipment', 'get_truck_status get_truck_trips'],
  ['customers schedule messages', 'get_report_engagement'],
  ['customers schedule money', `get_schedule_view check_customer_status query_customers get_customer_invoices get_invoice_detail get_revenue_breakdown
    get_top_revenue_customers match_existing_customer get_customer_estimate_context get_estimate_detail get_customer_detail find_overdue_customers
    get_kpi_snapshot compare_periods get_closeout_bill_preview`],
  ['customers schedule equipment', 'get_mix_sheet'],
  ['schedule money equipment', 'search_knowledge_base search_field_intelligence analyze_margins'],
  ['customers schedule marketing', 'get_outreach_candidates'],
  ['customers messages money', 'query_leads get_stale_leads'],
  ['customers messages staff', 'get_csr_overview'],
  ['customers money marketing', 'get_source_performance get_customer_acquisition get_ad_attribution'],
  ['schedule money staff', 'get_tech_revenue_performance'],
  ['money staff equipment', 'get_tax_dashboard get_mileage_summary'],
  ['customers messages money marketing', 'get_lead_overview'],
  ['customers schedule messages money', 'get_closeout_status list_open_closeouts get_customer_history trace_message draft_sms_reply draft_email_reply'],
  ['customers schedule money staff', 'get_day_summary compare_technicians'],
  ['customers schedule money equipment', 'get_stock_movements'],
  ['customers schedule staff equipment', 'get_customer_visit_gps_proof'],
  [EVERY.join(' '), 'get_todays_activity get_today_briefing list_gap_reports needs_me explain_alert list_field_dev_notes search_ib_history'],
  ['', 'find_admin_reads'], // names screens, reads none
];
const listed = (areas) => areas.split(/\s+/).filter(Boolean);

// Made for the bar's own screen or for a technician's own day: nothing to answer here.
const NOT_FOR_CLAUDE = new Set(['offer_choices', 'make_chart', 'find_admin_edits', 'get_my_route', 'get_my_truck_kit', 'get_mix_coach', 'get_stop_details', 'get_lawn_stop_context']);

// The same for the screens read_admin_data opens, by exact endpoint.
const SCREEN_PLACES = [
  ['customers', '/admin/neighborhood-access/customers/:customerId/properties'],
  ['schedule', '/admin/schedule/blackout-dates /admin/job-forms/templates/by-service/:serviceType /admin/protocols/scripts /admin/protocols/seasonal-index'],
  ['messages', '/admin/call-recordings/stats /admin/email-templates /admin/sms-templates'],
  ['money', `/admin/discounts /admin/discounts/stacking /admin/discounts/stats /admin/invoices/stats /admin/kpi-targets /admin/pricing-config/discount-rules
    /admin/pricing-config/lawn-brackets /admin/pricing/offers /admin/pricing/upsell-rules /admin/revenue/settings`],
  ['customers schedule', '/admin/customers/:id/latest-scheduled-service'],
  ['customers messages', '/admin/customers/:id/comms /admin/communications/blocked-numbers'],
  ['customers money', `/admin/customers/:id/autopay-state /admin/customers/:id/cards /admin/customers/:id/collection-holds /admin/customers/:id/credits
    /admin/customers/:id/deposit-credit /admin/invoices/:id/attachments /admin/invoices/:id/credit-context /admin/invoices/:id/receipt-address
    /admin/invoices/:id/recipients /admin/invoices/customers/search /admin/payers /admin/payers/:id /admin/payers/ar-aging`],
  ['schedule money', '/admin/schedule/annual-prepay-availability'],
  ['schedule staff', '/admin/dispatch/technicians'],
  ['schedule equipment', '/admin/protocols/equipment'],
  ['money equipment', '/admin/dispatch/products/catalog'],
  ['money marketing', '/admin/ads/campaigns'],
  ['customers schedule money', `/admin/customers /admin/invoices /admin/invoices/:id /admin/invoices/service-records/:customerId /admin/schedule/list
    /admin/schedule/next-visit /admin/dispatch/jobs/:id`],
  ['customers schedule staff', '/admin/dispatch/alerts /admin/dispatch/board /admin/dispatch/techs/:id /admin/timetracking/daily /admin/timetracking/entries'],
  ['customers messages money', '/admin/customers/:id/estimates-summary'],
  ['customers messages staff', '/admin/csr/overview'],
  ['customers money marketing', '/admin/estimates/source-performance /admin/leads/analytics/by-source /admin/referrals/payouts'],
  ['customers schedule messages money', '/admin/estimates /admin/leads /admin/leads/:id /admin/health/scores/:customerId'],
  ['customers messages money marketing', '/admin/leads/analytics/overview'],
  [EVERY.join(' '), '/admin/customers/:id/timeline'],
];
const byName = (places) => new Map(places.flatMap(([areas, names]) => listed(names).map((name) => [name, listed(areas)])));
const TOOL_AREAS = byName(PLACES);
const SCREEN_AREAS = byName(SCREEN_PLACES);

/** The areas a look-up needs. `input` matters only to read_admin_data, where each screen has its own. */
function areasFor(action, input = null) {
  if (action.id === 'read_admin_data') {
    if (!input) return []; // offered whenever a key works; each screen is checked when it is asked for
    return SCREEN_AREAS.get(input.endpoint) || EVERY;
  }
  return TOOL_AREAS.get(action.id) || EVERY;
}

const labelOf = (id) => AREAS.find((area) => area.id === id).label;

module.exports = { AREAS, NOT_FOR_CLAUDE, PLACES, SCREEN_PLACES, areasFor, labelOf };
