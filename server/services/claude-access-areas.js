'use strict';

/**
 * Which area switches a look-up needs (services/claude-access.js). A look-up that answers from two areas needs both, so
 * an area that is off is never read through another one. Anything not placed here needs every area.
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

const DOMAIN_AREAS = {
  customers: 'customers', leads: 'customers', estimate: 'customers money',
  schedule: 'schedule', closeout: 'schedule money',
  comms: 'messages', email: 'messages', 'sendgrid-ops': 'messages', 'twilio-ops': 'messages',
  banking: 'money', dashboard: 'money', revenue: 'money', tax: 'money', 'stripe-ops': 'money',
  procurement: 'equipment', 'bouncie-ops': 'equipment staff',
  review: 'marketing', 'ga4-ops': 'marketing', 'gbp-ops': 'marketing', 'google-ads-ops': 'marketing', 'meta-ads-ops': 'marketing', 'social-ops': 'marketing',
  seo: 'marketing', 'dataforseo-ops': 'marketing', 'apify-ops': 'systems', 'store-ops': 'systems', 'cloudflare-ops': 'systems', 'github-ops': 'systems',
  growthbook: 'systems', 'token-health': 'systems', 'managed-agents-ops': 'systems', 'job-health': 'systems', 'sentry-ops': 'systems',
};

// A look-up whose answer is not only its domain's.
const TOOL_AREAS = {
  get_customer_detail: 'customers schedule money', get_customer_history: 'customers schedule messages money',
  query_customers: 'customers money', find_duplicates: 'customers money', find_overdue_customers: 'customers schedule money',
  get_customer_invoices: 'customers money', get_invoice_detail: 'customers money', query_revenue: 'money',
  get_recent_completions: 'customers schedule', get_schedule_view: 'customers schedule', compare_technicians: 'staff schedule money',
  search_field_intelligence: 'customers schedule', draft_sms: 'customers messages',
  query_leads: 'customers money', get_lead_overview: 'customers money', get_lead_funnel: 'customers money', get_lost_analysis: 'customers money',
  get_stale_leads: 'customers money', get_source_performance: 'customers marketing money',
  get_day_summary: 'customers schedule money', cancel_and_reschedule_far_out: 'customers schedule', get_zone_density: 'customers schedule', find_schedule_gaps: 'schedule staff',
  get_csr_overview: 'messages staff', get_todays_activity: EVERY.join(' '),
  get_conversation_thread: 'customers messages', get_call_log: 'customers messages', get_open_commitments: 'customers messages',
  get_customer_text_status: 'customers messages', search_messages: 'customers messages', get_unanswered_threads: 'customers messages', draft_sms_reply: 'customers messages',
  get_vendor_invoices: 'messages money',
  get_today_briefing: EVERY.join(' '), get_report_engagement: 'customers', get_churn_analysis: 'customers money', get_outstanding_balances: 'customers money', get_payer_ar_aging: 'customers money',
  get_customer_acquisition: 'customers marketing money', get_top_revenue_customers: 'customers money', get_ar_aging: 'customers money',
  get_tech_revenue_performance: 'staff money', get_ad_attribution: 'marketing money', get_mileage_summary: 'equipment money', get_equipment_depreciation: 'equipment money',
  analyze_margins: 'equipment money', get_closeout_bill_preview: 'customers schedule money', get_closeout_status: 'customers schedule money', list_open_closeouts: 'customers schedule money',
  get_outreach_candidates: 'customers marketing', get_velocity_pipeline: 'customers marketing', get_customer_visit_gps_proof: 'customers schedule equipment staff',
  get_product_info: 'equipment', get_protocol: 'schedule', get_mix_sheet: 'equipment', get_weather_conditions: 'schedule', search_knowledge_base: 'schedule',
  check_customer_status: 'customers schedule', get_service_history: 'customers schedule', search_staff_documents: 'staff',
  find_admin_reads: '', list_commercial_proposals: 'customers money',
  get_railway_deployments: 'systems', get_railway_logs: 'systems', get_railway_status: 'systems', get_railway_variable_names: 'systems', explain_switch: 'systems',
};

// Made for the bar's own screen or for a technician's own day: nothing to answer here.
const NOT_FOR_CLAUDE = new Set(['offer_choices', 'make_chart', 'find_admin_edits', 'get_my_route', 'get_my_truck_kit', 'get_mix_coach', 'get_stop_details', 'get_lawn_stop_context']);

// The admin screen reads (admin-read-catalog.json), first match wins.
const SCREEN_AREAS = [
  [/^\/admin\/customers\/:id\/comms$/, 'customers messages'],
  [/^\/admin\/customers\/:id\/latest-scheduled-service$/, 'customers schedule'],
  [/^\/admin\/customers\/:id\/timeline$/, EVERY.join(' ')],
  [/^\/admin\/(customers|estimates|invoices|payers|leads)(\/|$)/, 'customers money'],
  [/^\/admin\/(health\/scores|neighborhood-access)\//, 'customers'],
  [/^\/admin\/dispatch\/products\//, 'equipment'],
  [/^\/admin\/dispatch\/tech/, 'staff schedule'],
  [/^\/admin\/(dispatch|schedule)\//, 'customers schedule money'],
  [/^\/admin\/(job-forms|protocols)\//, 'schedule'],
  [/^\/admin\/csr\//, 'messages staff'],
  [/^\/admin\/(call-recordings|communications|email-templates|sms-templates)(\/|$)/, 'messages'],
  [/^\/admin\/(discounts|kpi-targets|pricing|pricing-config|revenue)(\/|$)/, 'money'],
  [/^\/admin\/ads\//, 'marketing money'],
  [/^\/admin\/referrals\//, 'customers marketing money'],
  [/^\/admin\/timetracking\//, 'staff'],
];

const listed = (areas) => (areas ? areas.split(' ') : []);

/** The areas a look-up needs. `input` matters only to read_admin_data, where each screen has its own. */
function areasFor(action, input = null) {
  if (action.id === 'read_admin_data') {
    if (!input) return []; // offered whenever a key works; each screen is checked when it is asked for
    const match = SCREEN_AREAS.find(([pattern]) => pattern.test(String(input.endpoint)));
    return match ? listed(match[1]) : EVERY;
  }
  if (Object.hasOwn(TOOL_AREAS, action.id)) return listed(TOOL_AREAS[action.id]);
  return Object.hasOwn(DOMAIN_AREAS, action.domain) ? listed(DOMAIN_AREAS[action.domain]) : EVERY;
}

const labelOf = (id) => AREAS.find((area) => area.id === id).label;

module.exports = { AREAS, NOT_FOR_CLAUDE, areasFor, labelOf };
