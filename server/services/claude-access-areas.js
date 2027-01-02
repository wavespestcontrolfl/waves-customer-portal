'use strict';

/**
 * Which area switches a look-up, or a change Claude asks for (claude-changes.js), needs (services/claude-access.js). A look-up that answers from two areas needs both, so
 * an area that is off is never read or changed through another one. Anything not placed here by name needs every area and connection.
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
// Outside services, each with its own switch (owner "Yes." 2026-12-30). They hold back Claude only: the portal's own texts,
// payments and posts keep running. Ids never repeat an area's, so one list of what is off covers both.
const CONNECTIONS = Object.freeze([
  { id: 'ai', label: 'AI companies' },
  { id: 'app_stores', label: 'App stores' },
  { id: 'apify', label: 'Apify' },
  { id: 'bank', label: 'Bank (Plaid and Mercury)' },
  { id: 'bouncie', label: 'Bouncie' },
  { id: 'cloudflare', label: 'Cloudflare' },
  { id: 'dataforseo', label: 'DataForSEO' },
  { id: 'github', label: 'GitHub' },
  { id: 'gmail', label: 'Gmail' },
  { id: 'gmail_postmaster', label: 'Gmail Postmaster' },
  { id: 'google_ads', label: 'Google Ads' },
  { id: 'google_analytics', label: 'Google Analytics' },
  { id: 'google_business', label: 'Google Business Profile' },
  { id: 'growthbook', label: 'GrowthBook' },
  { id: 'indexnow', label: 'IndexNow' },
  { id: 'linkedin', label: 'LinkedIn' },
  { id: 'local_services', label: 'Local Services Ads' },
  { id: 'meta', label: 'Meta' },
  { id: 'railway', label: 'Railway' },
  { id: 'sam_gov', label: 'SAM.gov' },
  { id: 'search_console', label: 'Search Console' },
  { id: 'sendgrid', label: 'SendGrid' },
  { id: 'sentry', label: 'Sentry' },
  { id: 'sticker_mule', label: 'Sticker Mule' },
  { id: 'stripe', label: 'Stripe' },
  { id: 'twilio', label: 'Twilio' },
  { id: 'zernio', label: 'X and TikTok (Zernio)' },
  { id: 'youtube', label: 'YouTube' },
]);
const EVERY_AREA = AREAS.map(({ id }) => id);
const EVERY = [...EVERY_AREA, ...CONNECTIONS.map(({ id }) => id)];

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
  ['staff', 'search_staff_documents read_staff_document'],
  ['equipment', 'query_vendors query_stock get_tool_issues get_product_info'],
  ['marketing', `get_dataforseo_balance get_ga4_snapshot get_gbp_status get_google_ads_disapprovals get_meta_ads_issues get_social_channel_status get_youtube_stats get_indexnow_status get_review_stats get_review_trends
    query_gsc_performance query_top_queries query_top_pages query_seo_rankings check_site_health query_blog_performance get_content_pipeline get_backlink_overview
    compare_domains get_content_decay_alerts get_semantic_concept_map score_page_refresh_priority get_content_workflow_brief inspect_url scan_url_issues indexation_report
    canonical_conflicts sitemap_validation detect_duplicates intent_routing_report seo_action_queue seo_experiment_results internal_link_graph`],
  ['systems', `get_apify_status get_cloudflare_zones get_cloudflare_pages_builds get_cloudflare_edge_errors get_recent_merged_prs get_commit_info get_growthbook_experiments
    get_growthbook_features get_scheduled_job_health get_managed_agent_runs get_sentry_top_issues get_sentry_new_issues get_sentry_issue_detail get_app_store_status
    get_play_store_status get_integration_token_health get_railway_deployments get_railway_logs get_railway_status get_railway_variable_names explain_switch`],
  ['messages marketing', 'get_gmail_reputation'],
  ['customers money staff', 'get_bank_accounts'],
  ['customers schedule', 'get_recent_completions cancel_and_reschedule_far_out get_zone_density find_available_slots get_service_history'],
  ['customers messages', `draft_sms get_conversation_thread get_call_log get_open_commitments get_customer_text_status search_messages get_unanswered_threads list_queued_messages
    list_agent_review_drafts list_call_partners get_partner_call_history get_response_times get_inbox_summary search_emails get_email_thread get_email_stats
    get_email_suppressions check_email_suppression get_twilio_failed_messages get_customer_texts`],
  ['customers money', `find_duplicates query_revenue get_payout_details get_stripe_payment_intents get_estimate_funnel get_churn_analysis
    get_outstanding_balances get_payer_ar_aging get_ar_aging find_similar_estimates list_commercial_proposals get_lead_funnel get_lost_analysis`],
  ['customers marketing', 'get_velocity_pipeline get_unresponded_reviews search_reviews draft_review_reply'],
  ['schedule money', 'get_protocol get_service_mix get_revenue_overview get_service_line_pnl compare_revenue_periods'],
  ['schedule staff', 'find_schedule_gaps'],
  ['schedule equipment', 'get_truck_kit'],
  ['messages money', 'get_vendor_invoices'],
  ['money staff', 'get_expenses get_pnl get_mercury_account'],
  ['money equipment', `get_equipment query_products compare_vendor_pricing find_cheapest_vendor get_approval_queue get_price_trends get_unpriced_summary get_restock_queue
    get_equipment_depreciation`],
  ['money marketing', 'get_local_services_ads_results get_google_ads_serving_status get_meta_ads_delivery_status'],
  ['money systems', 'get_stripe_webhook_endpoints get_stripe_webhook_failures'],
  ['staff equipment', 'get_truck_status get_truck_trips'],
  ['customers schedule messages', 'get_report_engagement'],
  ['customers schedule money', `get_schedule_view check_customer_status query_customers get_customer_invoices get_invoice_detail get_revenue_breakdown
    get_top_revenue_customers match_existing_customer get_customer_estimate_context get_estimate_detail get_customer_detail find_overdue_customers
    get_kpi_snapshot compare_periods get_closeout_bill_preview get_visit_prices get_customer_billing`],
  ['customers schedule equipment', 'get_mix_sheet'],
  ['schedule money equipment', 'search_knowledge_base search_field_intelligence analyze_margins quote_margin'],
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
  [EVERY_AREA.join(' '), 'get_todays_activity get_today_briefing list_gap_reports needs_me explain_alert list_field_dev_notes search_ib_history'],
  ['', 'find_admin_reads find_admin_edits'], // name screens, read none
  ['money equipment', 'get_sticker_mule_orders'],
];

// Every change that goes behind a card, under every area it writes to or whose records its card reads. A bill is Money
// and its customer; a text or email to a customer is Messages too; what a plan change does to visits is Schedule.
const CHANGE_PLACES = [
  ['customers', `add_customer_property update_customer_property set_primary_property remove_customer_property create_customer update_property_access
    add_house_note update_customer_irrigation link_customer_family unlink_customer_family set_customer_service_contact remember_customer_decision`],
  ['messages', 'block_sender unblock_sender'],
  ['money', 'send_payout cancel_payout enter_expense run_tax_advisor set_learned_price'],
  ['staff', 'staff_login draft_staff_document issue_staff_document'],
  ['equipment', 'adjust_stock save_shelf_counts create_restock_request update_restock_request'],
  ['marketing', 'submit_gsc_sitemap hold_newsletter open_blog_preview publish_blog_post post_to_social unschedule_social_post'],
  ['systems', `redeploy_railway_service restart_railway_service set_railway_gate resolve_sentry_issue ignore_sentry_issue assign_sentry_issue purge_cloudflare_cache
    retry_cloudflare_pages_build rerun_failed_github_checks add_github_pr_label request_codex_review set_growthbook_feature_environment save_field_dev_note`],
  ['customers schedule', 'switch_appointment_property optimize_all_routes optimize_tech_route assign_technician swap_tech_assignments resolve_dispatch_alert label_visit_photo'],
  ['customers messages', 'send_sms send_email_reply reply_via_sms cancel_queued_message place_call schedule_sms compose_email approve_agent_review_draft revise_agent_review_draft ignore_agent_review_draft'],
  ['customers money', `save_customer_estimate update_customer bulk_update_customers create_pending_estimate create_agent_estimate_draft toggle_estimate_v2_view set_estimate_presentation
    toggle_show_one_time_option correct_invoice_address remove_saved_payment_method void_invoice apply_account_credit change_invoice_amounts edit_invoice archive_invoice
    unarchive_invoice unvoid_invoice cancel_payment_plan create_payment_plan set_customer_bill_to record_payment refund_payment charge_saved_card`],
  ['customers marketing', 'submit_review_reply'],
  ['money equipment', 'approve_price run_price_lookup price_store_order buy_store_order'],
  ['customers schedule messages', 'move_stops_to_day quick_move mark_en_route trigger_review_request'],
  ['customers schedule money', 'reprice_future_visits add_visit_service switch_visit_to_annual_prepay create_invoice split_visit'],
  ['customers messages money', `create_customer_link send_autopay_setup_link resend_receipt send_estimate send_invoice pause_invoice_reminders resume_invoice_reminders
    stop_invoice_reminders send_invoice_reminder_now schedule_invoice_send update_lead_status bulk_update_leads update_lead_contact send_contract new_contract`],
  ['customers schedule messages money', 'create_appointment reschedule_appointment cancel_appointment change_linked_visits cancel_plan repair_closeout book_plan_visits accept_estimate complete_visit convert_lead'],
  // A merge or delete moves every kind of record a customer has; the general admin edit reaches any screen on its list.
  [EVERY_AREA.join(' '), 'merge_customers delete_duplicate_customer'],
  [EVERY.join(' '), 'propose_admin_edit'],
];
// The connections a look-up or a change needs, beside its areas above: one whose answer is mainly that service's data (our
// saved copy included), or that acts through it at once. A mixed answer from our own records (a customer's history, a
// visit's closeout) needs none. A change that may text or email needs both Twilio and SendGrid.
const CONNECTION_PLACES = [
  ['app_stores', 'get_app_store_status get_play_store_status'],
  ['apify', 'get_apify_status'],
  ['bank', 'get_bank_accounts get_mercury_account'],
  ['bouncie', 'get_truck_status get_truck_trips get_customer_visit_gps_proof get_mileage_summary'],
  ['cloudflare', 'get_cloudflare_zones get_cloudflare_pages_builds get_cloudflare_edge_errors purge_cloudflare_cache retry_cloudflare_pages_build'],
  ['dataforseo', 'get_dataforseo_balance query_seo_rankings get_backlink_overview'],
  ['github', 'get_recent_merged_prs get_commit_info rerun_failed_github_checks add_github_pr_label request_codex_review open_blog_preview publish_blog_post'],
  ['gmail', `get_inbox_summary search_emails get_email_thread get_email_stats get_vendor_invoices get_blocked_senders draft_email_reply
    send_email_reply compose_email block_sender unblock_sender`],
  ['gmail_postmaster', 'get_gmail_reputation'],
  ['google_ads', 'get_google_ads_serving_status get_google_ads_disapprovals'],
  ['google_ads meta', 'get_ad_attribution'],
  ['google_analytics', 'get_ga4_snapshot'],
  ['google_business', 'get_gbp_status get_review_stats get_unresponded_reviews search_reviews get_review_trends draft_review_reply submit_review_reply'],
  ['growthbook', 'get_growthbook_experiments get_growthbook_features set_growthbook_feature_environment'],
  ['indexnow', 'get_indexnow_status'],
  ['local_services', 'get_local_services_ads_results'],
  ['meta', 'get_meta_ads_delivery_status get_meta_ads_issues'],
  ['railway', `get_railway_status get_railway_deployments get_railway_logs get_railway_variable_names redeploy_railway_service restart_railway_service
    set_railway_gate`],
  ['search_console', `query_gsc_performance query_top_queries query_top_pages compare_domains inspect_url indexation_report canonical_conflicts
    submit_gsc_sitemap score_page_refresh_priority get_semantic_concept_map seo_experiment_results scan_url_issues intent_routing_report
    get_content_decay_alerts`],
  ['search_console dataforseo', 'get_content_workflow_brief'],
  ['sendgrid', 'get_email_suppressions check_email_suppression update_customer bulk_update_customers'],
  ['sentry', 'get_sentry_top_issues get_sentry_new_issues get_sentry_issue_detail resolve_sentry_issue ignore_sentry_issue assign_sentry_issue'],
  ['sticker_mule', 'get_sticker_mule_orders'],
  ['stripe', `get_stripe_balance get_payout_history get_payout_details get_cash_flow get_fee_analysis list_pending_payouts get_unreconciled_payouts
    export_payouts get_stripe_webhook_endpoints get_stripe_webhook_failures get_stripe_payment_intents send_payout cancel_payout
    remove_saved_payment_method void_invoice unvoid_invoice merge_customers delete_duplicate_customer
    apply_account_credit set_customer_bill_to switch_visit_to_annual_prepay`],
  ['twilio', `get_twilio_alerts get_twilio_failed_messages get_sms_stats get_conversation_thread get_unanswered_threads search_messages get_customer_texts
    get_customer_text_status get_call_log get_partner_call_history list_call_partners get_todays_activity list_agent_review_drafts draft_sms draft_sms_reply list_queued_messages send_sms reply_via_sms
    schedule_sms approve_agent_review_draft revise_agent_review_draft place_call`],
  ['twilio sendgrid', `trace_message trigger_review_request send_autopay_setup_link send_estimate send_contract new_contract resend_receipt
    create_appointment reschedule_appointment move_stops_to_day quick_move
    book_plan_visits mark_en_route`],
  ['stripe twilio sendgrid', `charge_saved_card record_payment refund_payment create_payment_plan cancel_plan cancel_appointment change_linked_visits complete_visit
    repair_closeout accept_estimate send_invoice send_invoice_reminder_now schedule_invoice_send`],
  ['youtube', 'get_youtube_stats'],
];
// Where a social post goes decides what it needs. A page not named here needs every switch.
const SOCIAL_CONNECTIONS = { facebook: ['meta'], linkedin: ['linkedin'], google: ['google_business'], x: ['zernio'] };
const listed = (areas) => areas.split(/\s+/).filter(Boolean);

// Made for the bar's own screen or for a technician's own day: nothing to answer here.
const NOT_FOR_CLAUDE = new Set(['offer_choices', 'make_chart', 'get_my_route', 'get_my_truck_kit', 'get_my_cart', 'get_mix_coach', 'get_stop_details', 'get_lawn_stop_context']);

// The same for the screens read_admin_data opens, by exact endpoint (after `/admin/`), areas and connections together: saved
// cards are Stripe's, texts, calls and recordings Twilio's, and where a truck is now Bouncie's.
const SCREEN_PLACES = [
  ['customers', 'neighborhood-access/customers/:customerId/properties'],
  ['schedule', 'schedule/blackout-dates job-forms/templates/by-service/:serviceType protocols/scripts protocols/seasonal-index'],
  ['messages', 'email-templates sms-templates'],
  ['messages twilio', 'call-recordings/stats'],
  ['money', `discounts discounts/stacking discounts/stats invoices/stats kpi-targets pricing-config/discount-rules
    pricing-config/lawn-brackets pricing/offers pricing/upsell-rules revenue/settings`],
  ['customers schedule', 'customers/:id/latest-scheduled-service dispatch/:serviceId/tech-tips'],
  ['customers messages twilio', 'communications/blocked-numbers'],
  ['customers messages twilio sendgrid gmail', 'customers/:id/comms'],
  ['customers money stripe', 'customers/:id/autopay-state customers/:id/cards'],
  ['customers money', `customers/:id/collection-holds customers/:id/credits
    customers/:id/deposit-credit invoices/:id/attachments invoices/:id/credit-context invoices/:id/receipt-address
    invoices/:id/recipients invoices/customers/search payers payers/:id payers/ar-aging`],
  ['schedule money', 'schedule/annual-prepay-availability'],
  ['schedule staff', 'dispatch/technicians'],
  ['schedule equipment', 'protocols/equipment'],
  ['money equipment', 'dispatch/products/catalog'],
  ['money marketing google_ads', 'ads/campaigns'],
  ['customers schedule money', `customers invoices invoices/:id invoices/service-records/:customerId schedule/list
    schedule/next-visit dispatch/jobs/:id`],
  ['customers schedule staff', 'dispatch/alerts timetracking/daily timetracking/entries'],
  ['customers schedule staff bouncie', 'dispatch/board dispatch/techs/:id'],
  ['customers messages money', 'customers/:id/estimates-summary'],
  ['customers messages staff', 'csr/overview'],
  ['customers money marketing', 'estimates/source-performance leads/analytics/by-source referrals/payouts'],
  ['customers schedule messages money', 'estimates leads health/scores/:customerId'],
  ['customers schedule messages money twilio', 'leads/:id'],
  ['customers messages money marketing', 'leads/analytics/overview'],
  [EVERY_AREA.join(' '), 'customers/:id/timeline'],
];
const byName = (places) => new Map(places.flatMap(([areas, names]) => listed(names).map((name) => [name, listed(areas)])));
const TOOL_AREAS = byName([...PLACES, ...CHANGE_PLACES]);
const TOOL_CONNECTIONS = byName(CONNECTION_PLACES);
const SCREEN_AREAS = byName(SCREEN_PLACES);

// A screen not placed by name needs every area, and the connections its section uses: one that is off closes that
// service's own screens, never the rest (owner 2026-12-30, "Yes."). By the start of its endpoint after `/admin/`; every line that fits counts.
const SECTION_CONNECTIONS = [
  [/^agents\/(control\/usage|models)(\/|$)/, ['ai']],
  [/^(tax\/(bank-import|filings|shared-bills|worksheets)|accounting|banking|payroll)(\/|$)/, ['bank']],
  [/^(mileage|vehicles|tax\/(mileage|dashboard)|equipment-maintenance\/:id\/mileage|schedule\/vehicle-location)(\/|$)/, ['bouncie']],
  [/^(seo|seo-diagnosis|content-registry|content|backlink-agent)(\/|$)/, ['dataforseo', 'search_console']],
  [/^(content|content-registry)(\/|$)/, ['github', 'indexnow']],
  [/^email(\/|$)/, ['gmail']],
  [/^(ads|analytics)(\/|$)/, ['google_ads', 'meta']],
  [/^ads(\/|$)/, ['local_services']],
  [/^analytics(\/|$)/, ['google_analytics']],
  [/^(gbp|reviews|review-requests|social-media|social-videos|dashboard\/review-trend|seo\/(gbp|geo-grid))(\/|$)/, ['google_business']],
  [/^(social-media|social-videos|settings\/linkedin)(\/|$)/, ['linkedin']],
  [/^(social-media|social-videos)(\/|$)/, ['meta', 'youtube', 'zernio']],
  [/^(bid-desk|bid-kit)(\/|$)/, ['sam_gov']],
  [/^(newsletter|automations|email-templates\/suppressions)(\/|$)/, ['sendgrid']],
  [/^(banking|billing-health|billing-recovery|payments|customers\/:id\/payment-methods)(\/|$)/, ['stripe']],
  [/^(agent-decisions|communications|dashboard\/calls-by-source|dashboard-ops\/inbox|call-recordings|voicemail|portal-inbox|triage|mic-test|settings\/call-routing|schedule\/(:id\/visit-texts|new-caller|cancel-call-notice))(\/|$)/, ['twilio']],
];
// Nearly any save can text, email or charge someone, so one not placed by name needs these too.
const ANY_SAVE = ['gmail', 'sendgrid', 'stripe', 'twilio'];
const afterAdmin = (endpoint) => String(endpoint).replace(/^\/admin\//, '');
const unplacedScreen = (path, always = []) => [...new Set([...EVERY_AREA, ...always, ...SECTION_CONNECTIONS.flatMap(([starts, ids]) => (starts.test(path) ? ids : []))])];

/** The areas and connections a look-up or change needs. `input` matters to read_admin_data, where each screen has its own, and to post_to_social. */
function areasFor(action, input = null) {
  if (action.id === 'read_admin_data') {
    if (!input) return []; // offered whenever a key works; each screen is checked when it is asked for
    const path = afterAdmin(input.endpoint);
    return SCREEN_AREAS.get(path) || unplacedScreen(path);
  }
  const areas = TOOL_AREAS.get(action.id);
  if (!areas) return EVERY;
  if (action.id === 'post_to_social') return [...areas, ...[].concat(input?.places ?? []).flatMap((place) => SOCIAL_CONNECTIONS[place] || EVERY)];
  return [...areas, ...(TOOL_CONNECTIONS.get(action.id) || [])];
}

// The areas a screen change needs (claude-screen-changes.js), by the start of its endpoint after `/admin/`. Every other
// screen needs all of them, and the connections above.
const SCREEN_CHANGE_AREAS = [
  [/^(equipment\/(equipment|tank-mixes)|equipment-maintenance|equipment-systems|vehicles)(\/|$)/, ['equipment']],
  [/^inventory(\/|$)/, ['money', 'equipment']],
];
const areasForScreenChange = (endpoint) => SCREEN_CHANGE_AREAS.find(([starts]) => starts.test(afterAdmin(endpoint)))?.[1] || unplacedScreen(afterAdmin(endpoint), ANY_SAVE);

const labelOf = (id) => [...AREAS, ...CONNECTIONS].find((area) => area.id === id).label;

module.exports = { AREAS, CONNECTIONS, NOT_FOR_CLAUDE, PLACES, CHANGE_PLACES, CONNECTION_PLACES, SECTION_CONNECTIONS, SCREEN_PLACES, areasFor, areasForScreenChange, labelOf };
