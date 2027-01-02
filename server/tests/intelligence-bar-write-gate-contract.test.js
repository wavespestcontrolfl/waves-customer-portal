/**
 * Write-gate contract for Intelligence Bar tools — mechanical enforcement of
 * "no new bare writes" (issue #1568).
 *
 * Every registered tool must be classified below. A newly added tool fails
 * this suite until its author classifies it. The UI-backed pending-action
 * mechanism (#1568) is LIVE: a new write goes in WRITE_TWO_STEP (internal
 * preview gate driven by /confirm-action) AND must be added to
 * services/intelligence-bar/write-gates.js so the route intercepts it. No
 * model-facing schema may declare a confirmed boolean. The legacy bare-write set is a frozen by-name
 * snapshot: entries may be REMOVED as tools migrate, but no name may ever be
 * added — a diff that touches FROZEN_LEGACY_BARE_WRITES_2026_06_11 to add a
 * name is a policy violation, not a fix for this test.
 *
 * Tool modules are discovered from the filesystem (every *.js in
 * services/intelligence-bar/ except known non-tool helpers), so a future
 * module wired into admin-intelligence-bar.js is covered automatically.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// send_autopay_setup_link's preview runs the Auto Pay service's own eligibility
// read, which refuses before the channel preflight while the lane is dark.
process.env.GATE_AUTOPAY_SETUP_LINK = 'true';
// Its default delivery (sms) preflights the customer-SMS gate, read-only.
process.env.GATE_AUTOPAY_CUSTOMER_SMS = 'true';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

jest.mock('../models/db', () => {
  const fn = jest.fn();
  fn.transaction = jest.fn();
  fn.raw = jest.fn();
  return fn;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
// submit_gsc_sitemap now resolves the real Search Console property live
// (codex r3 P1 on #5275) — keep that off the network here too, like the
// route-optimizer mock below.
jest.mock('../services/seo/search-console-v2', () => ({
  resolveAccessibleProperty: jest.fn(async (domain) => ({ siteUrl: `https://${domain}/`, permissionLevel: 'siteOwner' })),
}));
// Behavioral tests drive optimize_* far enough to invoke the optimizer —
// keep it off the network.
jest.mock('../services/route-optimizer', () => ({
  HQ: { lat: 27.4, lng: -82.5 },
  haversine: jest.requireActual('../services/route-optimizer').haversine,
  milesToDriveMinutes: jest.requireActual('../services/route-optimizer').milesToDriveMinutes,
  // The route tools now run the shared window-safety guard, which scores
  // orders with the same in-house leg model the nightly pass uses.
  fallbackLegMetrics: jest.requireActual('../services/route-optimizer').fallbackLegMetrics,
  optimizeRoute: jest.fn(async (stops) => ({
    orderedStops: stops,
    totalDistanceMeters: 10000,
    unoptimizedDistanceMeters: 16000,
    totalDurationSeconds: 1200,
    source: 'nearest_neighbor',
  })),
}));

const TOOLS_DIR = path.join(__dirname, '..', 'services', 'intelligence-bar');
// quick_move works on today's route only (ET).
const QM_TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const QM_TOMORROW = (() => { const d = new Date(`${QM_TODAY}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); })();

// cancel_plan (C3) is dark behind GATE_CANCEL_FLOW_V2 — its unconfirmed
// call 404s (a tool error, not a preview) with the gate off, so pin it ON
// here: the contract under test is "no mutation without confirmed", which
// only the live path can prove.
const ORIGINAL_CANCEL_GATE = process.env.GATE_CANCEL_FLOW_V2;
const ORIGINAL_PLATFORM_GATE = process.env.GATE_IB_PLATFORM;
beforeAll(() => {
  // reprice_future_visits is dark behind GATE_IB_REPRICE_VISITS; off, its preview refuses.
  process.env.GATE_IB_REPRICE_VISITS = 'true';
  // message_office is dark behind GATE_OFFICE_CHAT, book_visit behind GATE_TECH_BOOK_VISIT; off, their previews refuse.
  process.env.GATE_TECH_BOOK_VISIT = 'true';
  // The technician's cart is dark behind GATE_TECH_CART_ORDERS.
  process.env.GATE_TECH_CART_ORDERS = 'true';
  process.env.GATE_OFFICE_CHAT = 'true';
  // The technician's own visit: cancel or skip, price and payment are dark behind these.
  process.env.GATE_TECH_CANCEL_VISITS = 'true';
  process.env.GATE_TECH_PRICE_CHANGES = 'true';
  process.env.GATE_TECH_BILLING = 'true';
  process.env.GATE_CONTROLLED_STAFF_DOCUMENTS = 'true';
  // set_learned_price is dark behind GATE_ESTIMATE_LEARNED_PRICES and needs the price raise switch.
  process.env.GATE_ESTIMATE_LEARNED_PRICES = 'true';
  process.env.GATE_ESTIMATE_PRICE_RAISE = 'true';
  // book_plan_visits is dark behind GATE_IB_BOOK_PLAN_VISITS; off, its preview refuses.
  process.env.GATE_IB_BOOK_PLAN_VISITS = 'true';
  // add_visit_service is dark behind GATE_IB_ADD_VISIT_SERVICE; off, its preview refuses.
  process.env.GATE_IB_ADD_VISIT_SERVICE = 'true';
  // quick_move is dark behind GATE_IB_QUICK_MOVE; off, its preview refuses.
  process.env.GATE_IB_QUICK_MOVE = 'true';
  // change_linked_visits is offered while linked visits go together.
  process.env.GATE_LINKED_VISITS_TOGETHER = 'true';
  process.env.GATE_CANCEL_FLOW_V2 = 'true';
  process.env.GATE_IB_PLATFORM = 'true';
  process.env.GATE_IB_MERGE_CUSTOMERS = 'true';
  process.env.GATE_IB_ACCEPT_ESTIMATE = 'true';
  process.env.GATE_IB_SEND_ESTIMATE = 'true';
  process.env.GATE_IB_LEAD_CONVERT = 'true';
  process.env.GATE_IB_VOID_INVOICE = 'true';
  process.env.GATE_IB_REFUND_PAYMENT = 'true';
  process.env.GATE_IB_CHARGE_SAVED_CARD = 'true';
  process.env.GATE_IB_APPLY_CREDIT = 'true';
  process.env.GATE_IB_INVOICE_AMOUNTS = 'true';
  process.env.GATE_IB_PAYOUTS = 'true';
  process.env.GATE_IB_STAFF_LOGINS = 'true';
  process.env.GATE_IB_STORE_ORDERS = 'true';
  process.env.GATE_IB_NEWSLETTER_HOLD = 'true';
  process.env.GATE_IB_BLOG_PUBLISH = 'true';
  process.env.GATE_IB_SOCIAL_POST = 'true';
  process.env.GATE_IB_PREPAY_SWITCH = 'true';
  process.env.GATE_IB_SCHEDULE_SMS = 'true';
  process.env.GATE_IB_EN_ROUTE = 'true';
  process.env.GATE_IB_SPLIT_VISIT = 'true';
  process.env.GATE_IB_LABEL_PHOTO = 'true';
  process.env.GATE_IB_COMPLETE_VISIT = 'true';
  process.env.GATE_IB_PLACE_CALL = 'true';
  process.env.GATE_IB_SEND_CONTRACT = 'true';
  process.env.GATE_IB_NEW_CONTRACT = 'true';
  process.env.GATE_IB_ENTER_EXPENSE = 'true';
  process.env.GATE_IB_INVOICE_EDITS = 'true';
  process.env.GATE_IB_INVOICE_REMINDERS = 'true';
  process.env.GATE_IB_PAYMENT_PLAN = 'true';
  process.env.GATE_IB_COMPOSE_EMAIL = 'true';
  process.env.GATE_IB_SET_BILL_TO = 'true';
  process.env.GATE_IB_AGENT_REVIEW_DRAFTS = 'true';
  process.env.GATE_IB_UNBLOCK_SENDER = 'true';
  // send_invoice is dark behind GATE_IB_INVOICE_ACTIONS; off, its preview refuses.
  process.env.GATE_IB_INVOICE_ACTIONS = 'true';
  process.env.GATE_IB_RECORD_PAYMENT = 'true';
  process.env.GATE_IB_DELETE_CUSTOMER = 'true';
  // propose_admin_edit is dark behind GATE_IB_GENERAL_EDIT (and owner login only); off, its preview refuses.
  process.env.GATE_IB_GENERAL_EDIT = 'true';
  // link_customer_family is offered only with owner-direct on (it names two customers).
  process.env.GATE_IB_OWNER_DIRECT = 'true';
});
afterAll(() => {
  delete process.env.GATE_IB_OWNER_DIRECT;
  delete process.env.GATE_IB_BOOK_PLAN_VISITS;
  delete process.env.GATE_IB_QUICK_MOVE;
  delete process.env.GATE_IB_GENERAL_EDIT;
  delete process.env.GATE_IB_INVOICE_ACTIONS;
  delete process.env.GATE_IB_RECORD_PAYMENT;
  delete process.env.GATE_IB_MERGE_CUSTOMERS;
  delete process.env.GATE_IB_ACCEPT_ESTIMATE;
  delete process.env.GATE_IB_SEND_ESTIMATE;
  delete process.env.GATE_IB_LEAD_CONVERT;
  delete process.env.GATE_IB_VOID_INVOICE;
  delete process.env.GATE_IB_REFUND_PAYMENT;
  delete process.env.GATE_IB_CHARGE_SAVED_CARD;
  delete process.env.GATE_IB_APPLY_CREDIT;
  delete process.env.GATE_IB_INVOICE_AMOUNTS;
  delete process.env.GATE_IB_PAYOUTS;
  delete process.env.GATE_IB_STAFF_LOGINS;
  delete process.env.GATE_IB_STORE_ORDERS;
  delete process.env.GATE_IB_NEWSLETTER_HOLD;
  delete process.env.GATE_IB_BLOG_PUBLISH;
  delete process.env.GATE_IB_SOCIAL_POST;
  delete process.env.GATE_IB_PREPAY_SWITCH;
  delete process.env.GATE_IB_SCHEDULE_SMS;
  delete process.env.GATE_IB_EN_ROUTE;
  delete process.env.GATE_IB_SPLIT_VISIT;
  delete process.env.GATE_IB_LABEL_PHOTO;
  delete process.env.GATE_IB_COMPLETE_VISIT;
  delete process.env.GATE_IB_PLACE_CALL;
  delete process.env.GATE_IB_SEND_CONTRACT;
  delete process.env.GATE_IB_NEW_CONTRACT;
  delete process.env.GATE_IB_ENTER_EXPENSE;
  delete process.env.GATE_IB_INVOICE_EDITS;
  delete process.env.GATE_IB_INVOICE_REMINDERS;
  delete process.env.GATE_IB_PAYMENT_PLAN;
  delete process.env.GATE_IB_COMPOSE_EMAIL;
  delete process.env.GATE_IB_SET_BILL_TO;
  delete process.env.GATE_IB_AGENT_REVIEW_DRAFTS;
  delete process.env.GATE_IB_UNBLOCK_SENDER;
  delete process.env.GATE_IB_DELETE_CUSTOMER;
  if (ORIGINAL_PLATFORM_GATE === undefined) delete process.env.GATE_IB_PLATFORM;
  else process.env.GATE_IB_PLATFORM = ORIGINAL_PLATFORM_GATE;
  if (ORIGINAL_CANCEL_GATE === undefined) delete process.env.GATE_CANCEL_FLOW_V2;
  else process.env.GATE_CANCEL_FLOW_V2 = ORIGINAL_CANCEL_GATE;
  delete process.env.GATE_IB_REPRICE_VISITS;
});


// Helpers in services/intelligence-bar/ that are not tool modules. A new
// non-tool helper added to the directory must be listed here explicitly —
// otherwise the suite fails, which is the safe default.
const NON_TOOL_FILES = new Set(['circuit-breaker.js', 'compared-days.js', 'plain-card.js', 'card-edits.js', 'model-failure.js', 'estimate-detail.js', 'tool-events.js', 'write-gates.js', 'pending-actions.js', 'threads.js', 'authorization-contract.js', 'proposal-pins.js', 'action-registry.js', 'agent-estimate-policy.js', 'outcomes.js', 'task-context.js', 'tasks.js', 'tool-definition.js', 'scope-policy.js', 'pii-tools.js', 'ib-access.js', 'outside-write-pins.js', 'invoice-action-effects.js', 'owner-direct.js', 'price-read-back.js', 'rate-change.js', 'billing-mode-change.js', 'tier-upgrade-email.js', 'name-match.js', 'booking-service-match.js', 'tool-search.js', 'tool-additions.js', 'multi-card.js', 'ib-openai-backup.js', 'openai-tool-adapter.js', 'admin-write-snapshots.js', 'record-payment-fences.js', 'model-context.js', 'series-move.js', 'fast-mode.js', 'service-record-facts.js', 'safety-guards.js', 'lawn-field-tools.js', 'tech-account-reads.js', 'tech-app-call.js', 'tech-book-action.js', 'tech-cart-action.js', 'mix-coach-tools.js', 'voice-waiting.js', 'voice-fields.js', 'voice-spend.js', 'spoken-wallet.js', 'voice-words.js', 'voice-fast.js', 'voice-reply.js', 'turn-limits.js', 'likely-tools.js', 'current-stop-hint.js', 'customer-card.js', 'card-ending.js', 'complete-visit-lines.js', 'answer-stream.js', 'product-rate-card.js', 'matching-totals.js', 'staff-document-search.js', 'field-forecast.js', 'booking-technician.js']);

// On their own lines, so that two branches can each add one.
NON_TOOL_FILES.add('complete-visit-lawn.js');
NON_TOOL_FILES.add('tech-visit-actions.js');
NON_TOOL_FILES.add('approvals-bell.js');
NON_TOOL_FILES.add('earlier-bills.js');
NON_TOOL_FILES.add('report-periods.js');
NON_TOOL_FILES.add('complete-visit-outcomes.js').add('complete-visit-hold.js');
NON_TOOL_FILES.add('voice-known-words.js').add('voice-cover.js');

function isToolShaped(entry) {
  return entry && typeof entry === 'object'
    && typeof entry.name === 'string'
    && entry.input_schema && typeof entry.input_schema === 'object';
}

// Returns [{ module, name, tool }] for every tool exported by every module in
// the directory. Modules may export multiple arrays (e.g. COMMS_TOOLS plus
// the COMMS_READ_TOOLS subset) — names are deduped per module so subset
// re-exports don't count as duplicate registrations.
function discoverAllTools() {
  const all = [];
  const files = fs.readdirSync(TOOLS_DIR).filter(f => f.endsWith('.js'));
  for (const file of files) {
    if (NON_TOOL_FILES.has(file)) continue;
    const mod = require(path.join(TOOLS_DIR, file));
    const seen = new Map();
    for (const value of Object.values(mod)) {
      if (!Array.isArray(value) || !value.length || !value.every(isToolShaped)) continue;
      for (const tool of value) {
        if (!seen.has(tool.name)) seen.set(tool.name, tool);
      }
    }
    if (seen.size === 0) {
      throw new Error(
        `services/intelligence-bar/${file} exports no tool array. ` +
        'If it is a non-tool helper, add it to NON_TOOL_FILES in this test; ' +
        'if it is a tool module, export an array of {name, input_schema} tools.'
      );
    }
    for (const [name, tool] of seen) all.push({ module: file, name, tool });
  }
  return all;
}

// Writes whose executor has an internal preview gate: called without
// confirmed they return a preview and never mutate. Only /confirm-action
// attaches confirmed server-side; the boolean is NOT in any model-facing
// schema. New writes go here + write-gates.js.
const WRITE_TWO_STEP = [
  'save_customer_estimate',
  'reprice_future_visits',
  'add_customer_property',
  'update_customer_property',
  'set_primary_property',
  'remove_customer_property',
  'switch_appointment_property',
  'create_agent_estimate_draft',
  'set_estimate_presentation',
  'create_customer',
  'update_property_access',
  'add_house_note',
  // tech-action-tools.js: a technician's message to the office, technician logins only.
  'message_office',
  // tech-action-tools.js: a technician adds a customer, technician logins only.
  'add_customer',
  // tech-book-action.js: a technician books a visit, technician logins only.
  'book_visit',
  // tech-cart-action.js: a technician's own cart, technician logins only.
  'change_my_cart',
  'order_my_cart',
  // tech-visit-actions.js: a technician's own visit (cancel or skip, price, payment), technician logins only.
  'cancel_my_visit',
  'change_visit_price',
  'take_visit_payment',
  'remember_customer_decision',
  'set_learned_price',
  'optimize_all_routes',
  'optimize_tech_route',
  'assign_technician',
  'move_stops_to_day',
  'swap_tech_assignments',
  'adjust_stock',
  'save_shelf_counts',
  'create_restock_request',
  'update_restock_request',
  'cancel_plan',
  'merge_customers',
  'delete_duplicate_customer',
  'repair_closeout',
  'resend_receipt',
  'create_customer_link',
  'send_autopay_setup_link',
  'remove_saved_payment_method',
  'correct_invoice_address',
  'accept_estimate',
  // book_plan_visits: the Schedule create's own handler behind a card; the unconfirmed call is a preview only.
  'book_plan_visits',
  // quick_move: the Quick Move sheet's own commit behind a card; the unconfirmed call is a preview only.
  'quick_move',
  // change_linked_visits: the screens' own Move both and Cancel both behind a card.
  'change_linked_visits',
  'send_estimate',
  'send_invoice',
  'record_payment',
  'void_invoice',
  'refund_payment',
  'charge_saved_card',
  'apply_account_credit',
  'change_invoice_amounts',
  'send_payout',
  'cancel_payout',
  'staff_login',
  'price_store_order',
  'buy_store_order',
  'hold_newsletter',
  'open_blog_preview',
  'publish_blog_post',
  'post_to_social',
  'unschedule_social_post',
  'switch_visit_to_annual_prepay',
  'schedule_sms',
  'mark_en_route',
  'split_visit',
  // add_visit_service (owner 2026-12-30): one priced line on one booked visit, saved by the Schedule visit edit.
  'add_visit_service',
  'label_visit_photo',
  'complete_visit',
  'place_call',
  'send_contract',
  'new_contract',
  'enter_expense',
  'edit_invoice',
  'archive_invoice',
  'unarchive_invoice',
  'unvoid_invoice',
  'pause_invoice_reminders',
  'resume_invoice_reminders',
  'stop_invoice_reminders',
  'send_invoice_reminder_now',
  'schedule_invoice_send',
  'create_payment_plan',
  'cancel_payment_plan',
  'create_invoice',
  'compose_email',
  'set_customer_bill_to',
  'set_customer_service_contact',
  'update_customer_irrigation',
  'approve_agent_review_draft',
  'revise_agent_review_draft',
  'ignore_agent_review_draft',
  'resolve_dispatch_alert',
  'unblock_sender',
  'link_customer_family',
  'unlink_customer_family',
  'save_field_dev_note',
  'draft_staff_document',
  'issue_staff_document',
  'update_lead_contact',
  // propose_admin_edit (owner ruling 2026-10-12, GATE_IB_GENERAL_EDIT): one reviewed small internal
  // edit, owner login only (FULL_ACCESS_TWO_STEP_TOOL_NAMES), replayed through the screen's own
  // PUT or PATCH after a confirm card.
  'propose_admin_edit',
  'convert_lead',
  // Outside-service writes (IB scope expansion item 1, owner ruling
  // 2026-09-28) — full-access-only (write-gates.js
  // FULL_ACCESS_TWO_STEP_TOOL_NAMES, enforced by the route), PREVIEW ONLY:
  // confirmed:true refuses in every one of these until a follow-up PR.
  'resolve_sentry_issue',
  'ignore_sentry_issue',
  'assign_sentry_issue',
  'purge_cloudflare_cache',
  'retry_cloudflare_pages_build',
  'redeploy_railway_service',
  'restart_railway_service',
  'rerun_failed_github_checks',
  'add_github_pr_label',
  'request_codex_review',
  'submit_gsc_sitemap',
  // Feature switches (owner ruling 2026-09-28, Decision 5) — full-access-only,
  // PREVIEW ONLY: confirmed:true refuses until the commit-path PR.
  'set_railway_gate',
  'set_growthbook_feature_environment',
  'cancel_queued_message',
];

// Writes blocked in the /query tool loop and executable only via /execute
// with server-checked confirmed:true + idempotency key
// (CONFIRMED_ACTION_TOOL_NAMES in routes/admin-intelligence-bar.js).
const CONFIRMED_ENDPOINT_WRITES = [
  'run_seo_pipeline',
  'approve_seo_action',
  'request_instant_payout',
  'request_standard_payout',
  'cancel_pending_payout',
];

// ── FROZEN ── by-name snapshot taken 2026-06-11 (issue #1568). Writes whose
// only confirmation is prompt-level convention. Names may be DELETED as they
// migrate to the UI-backed mechanism. NO NAME MAY EVER BE ADDED.
const FROZEN_LEGACY_BARE_WRITES_2026_06_11 = Object.freeze([
  'update_customer',
  'bulk_update_customers',
  'create_appointment',
  'reschedule_appointment',
  'cancel_appointment',
  'send_sms',
  'update_lead_status',
  'bulk_update_leads',
  'submit_review_reply',
  'trigger_review_request',
  'send_email_reply',
  'reply_via_sms',
  'block_sender',
  'create_pending_estimate',
  'toggle_estimate_v2_view',
  'toggle_show_one_time_option',
  'run_price_lookup',
  'approve_price',
  'run_tax_advisor',
]);

// SHA-256 over the sorted frozen snapshot. The snapshot is a historical
// record and never changes — not even for removals (removals happen in the
// LIVE list below). Editing the snapshot therefore also requires editing
// this constant: tampering is double-entry and unmistakably deliberate.
const FROZEN_SNAPSHOT_SHA256 = '8abf4a31b0c0f6689dd5be9eb675041e4c25cd52bbc0eeae0dcb54d0a576509c';

// LIVE legacy list — maintained separately from the frozen snapshot, and
// must always be a subset of it. When a tool migrates to the #1568
// mechanism or is deleted, remove it HERE (the snapshot above stays put).
const LEGACY_BARE_WRITES = [
  'update_customer',
  'bulk_update_customers',
  'create_appointment',
  'reschedule_appointment',
  'cancel_appointment',
  'send_sms',
  'update_lead_status',
  'bulk_update_leads',
  'submit_review_reply',
  'trigger_review_request',
  'send_email_reply',
  'reply_via_sms',
  'block_sender',
  'create_pending_estimate',
  'toggle_estimate_v2_view',
  'toggle_show_one_time_option',
  'run_price_lookup',
  'approve_price',
  'run_tax_advisor',
];

// Tools that never mutate business data. Drafting tools (draft_sms,
// draft_review_reply, draft_email_reply) and proposal-only tools
// (cancel_and_reschedule_far_out) belong here — they return content for the
// operator, the corresponding send/submit tool is the write.
const READ_ONLY = [
  'get_customer_estimate_context',
  'get_truck_kit', 'get_tool_issues', 'get_equipment', 'get_my_truck_kit', 'get_mix_sheet',
  'search_field_intelligence',
  'query_customers', 'find_overdue_customers', 'get_customer_detail', 'get_schedule_view',
  'query_revenue', 'compare_technicians', 'find_duplicates', 'draft_sms',
  'get_recent_completions',
  'get_sprinkler_timer_counts',
  'search_ib_history',
  'find_schedule_gaps', 'get_day_summary', 'get_zone_density', 'find_available_slots',
  'cancel_and_reschedule_far_out',
  'get_kpi_snapshot', 'compare_periods', 'get_mrr_trend', 'get_revenue_breakdown',
  'get_estimate_funnel', 'get_churn_analysis', 'get_service_mix', 'get_customer_acquisition',
  'get_outstanding_balances', 'get_today_briefing', 'get_payer_ar_aging', 'get_report_engagement',
  'query_gsc_performance', 'query_top_queries', 'query_top_pages', 'query_seo_rankings',
  'check_site_health', 'query_blog_performance', 'get_content_pipeline', 'get_backlink_overview',
  'compare_domains', 'get_content_decay_alerts', 'get_semantic_concept_map',
  'score_page_refresh_priority', 'get_content_workflow_brief', 'inspect_url', 'scan_url_issues',
  'indexation_report', 'canonical_conflicts', 'sitemap_validation', 'detect_duplicates',
  'intent_routing_report', 'seo_action_queue', 'seo_experiment_results', 'internal_link_graph',
  'query_products', 'query_vendors', 'compare_vendor_pricing', 'find_cheapest_vendor',
  'get_approval_queue', 'analyze_margins', 'quote_margin', 'get_price_trends', 'get_unpriced_summary',
  'query_stock', 'get_stock_movements', 'get_restock_queue',
  'get_revenue_overview', 'get_service_line_pnl', 'get_ad_attribution',
  'get_tech_revenue_performance', 'compare_revenue_periods', 'get_top_revenue_customers',
  'get_my_route', 'get_visit_prices', 'get_customer_billing', 'get_customer_texts', 'get_stop_details', 'get_lawn_stop_context', 'get_mix_coach', 'get_service_history', 'get_product_info', 'get_protocol',
  'check_customer_status', 'get_my_cart', 'search_knowledge_base', 'search_staff_documents', 'get_weather_conditions',
  'get_review_stats', 'get_unresponded_reviews', 'draft_review_reply', 'get_outreach_candidates',
  'search_reviews', 'get_review_trends', 'get_velocity_pipeline',
  'get_unanswered_threads', 'get_conversation_thread', 'get_customer_text_status', 'trace_message', 'search_messages', 'get_sms_stats',
  'get_call_log', 'draft_sms_reply', 'get_csr_overview', 'get_todays_activity',
  'list_call_partners', 'get_partner_call_history', 'get_open_commitments', 'list_queued_messages', 'list_agent_review_drafts',
  'get_tax_dashboard', 'get_expenses', 'get_equipment_depreciation', 'get_filing_deadlines',
  'get_quarterly_estimate', 'get_pnl', 'get_advisor_alerts', 'get_mileage_summary', 'get_ar_aging',
  'get_lead_overview', 'query_leads', 'get_stale_leads', 'get_lead_funnel',
  'get_source_performance', 'get_lost_analysis', 'get_response_times',
  'get_inbox_summary', 'search_emails', 'get_email_thread', 'draft_email_reply',
  'get_vendor_invoices', 'get_email_stats', 'get_blocked_senders',
  'get_stripe_balance', 'get_payout_history', 'get_payout_details', 'get_cash_flow',
  'get_fee_analysis', 'get_unreconciled_payouts', 'export_payouts', 'list_pending_payouts',
  'lookup_property', 'compute_estimate', 'read_pricing_config', 'recent_pricing_changes',
  'get_estimate_detail', 'list_commercial_proposals', 'find_similar_estimates', 'match_existing_customer', 'get_waveguard_tiers',
  'get_neighborhood_grass_profile',
  'get_railway_status', 'get_railway_deployments', 'get_railway_logs', 'get_railway_variable_names',
  'get_sentry_top_issues', 'get_sentry_new_issues', 'get_sentry_issue_detail',
  'get_cloudflare_zones', 'get_cloudflare_pages_builds', 'get_cloudflare_edge_errors',
  'get_twilio_alerts', 'get_twilio_failed_messages',
  'get_stripe_webhook_endpoints', 'get_stripe_webhook_failures', 'get_stripe_payment_intents',
  'get_recent_merged_prs', 'get_commit_info',
  'get_app_store_status', 'get_play_store_status',
  'get_growthbook_experiments', 'get_growthbook_features',
  'get_google_ads_serving_status', 'get_google_ads_disapprovals',
  'get_integration_token_health',
  'get_email_suppressions', 'check_email_suppression',
  'get_dataforseo_balance', 'get_gbp_status', 'get_ga4_snapshot',
  'get_meta_ads_delivery_status', 'get_meta_ads_issues',
  'get_truck_status', 'get_truck_trips', 'get_customer_visit_gps_proof',
  'get_apify_status', 'get_social_channel_status', 'get_managed_agent_runs',
  'get_scheduled_job_health', 'explain_switch',
  // closeout-tools.js (#3647 follow-up): read-only surface over closeout-status.
  'get_closeout_status', 'get_closeout_bill_preview', 'list_open_closeouts',
  // gap-report-tools.js: read-only list over agent_gap_reports (rows are
  // written server-side by agent-gap-reports.js, never by a model tool).
  'list_gap_reports',
  // needs-me-tools.js: read-only list over open admin alerts and standing conditions.
  'needs_me', 'explain_alert',
  // choice-tools.js: tap-to-answer buttons for a "which value?" question.
  // Display only: reads no rows, writes nothing, creates no pending action.
  'offer_choices',
  // chart-tools.js: a chart in the answer. Read only: one query in the read-only sandbox, no writes.
  'make_chart',
  // address-tools.js: Google address check. Read only: no rows, no writes.
  'check_address',
  // customer-link-tools.js: the Quick Links library search. Read only: public links, no customer rows.
  'search_quick_links',
  // billing-reader-tools.js (W9): read-only per-customer invoice list and invoice detail
  // with a payments timeline (attempts kept apart from received payments).
  'get_customer_invoices', 'get_invoice_detail',
  // customer-history-tools.js: reads the profile's own timeline and call transcripts; writes nothing.
  'get_customer_history',
  // admin-read-tools.js (GATE_IB_GENERAL_READ, owner ruling 2026-10-12): a catalog search and
  // one loopback GET to a reviewed admin endpoint. Reads only, owner login only (FULL_ACCESS_READ_TOOL_NAMES).
  'find_admin_reads', 'read_admin_data',
  // admin-write-tools.js (GATE_IB_GENERAL_EDIT, owner ruling 2026-10-12): the finder over the
  // reviewed edit list. Reads only, owner login only (FULL_ACCESS_READ_TOOL_NAMES).
  'find_admin_edits',
  // field-dev-notes-tools.js (Waves Vision Wave 2C): capture-only Field Dev Inbox reader, owner login only.
  'list_field_dev_notes',
  'read_staff_document',
  // outside-account-tools.js: bank feed, Mercury, YouTube, Local Services Ads, Postmaster and IndexNow. Reads only; the bank ones owner login only.
  'get_bank_accounts', 'get_mercury_account', 'get_youtube_stats', 'get_local_services_ads_results', 'get_gmail_reputation', 'get_indexnow_status', 'get_sticker_mule_orders',
];

describe('intelligence bar write-gate contract (issue #1568)', () => {
  const allTools = discoverAllTools();
  const byName = new Map(allTools.map(t => [t.name, t.tool]));
  const classified = [
    ...WRITE_TWO_STEP.map(n => ({ name: n, kind: 'two-step' })),
    ...CONFIRMED_ENDPOINT_WRITES.map(n => ({ name: n, kind: 'endpoint' })),
    ...LEGACY_BARE_WRITES.map(n => ({ name: n, kind: 'legacy' })),
    ...READ_ONLY.map(n => ({ name: n, kind: 'read' })),
  ];

  test('discovery finds the known tool modules (sanity floor)', () => {
    const modules = new Set(allTools.map(t => t.module));
    // 14 modules as of 2026-06-11 — a drop below this means discovery broke,
    // not that modules legitimately disappeared.
    expect(modules.size).toBeGreaterThanOrEqual(14);
    expect(allTools.length).toBeGreaterThanOrEqual(149);
  });

  test('no tool name is registered twice across modules', () => {
    const names = allTools.map(t => t.name);
    const dupes = names.filter((n, i) => names.indexOf(n) !== i);
    expect(dupes).toEqual([]);
  });

  test('no tool is classified twice', () => {
    const names = classified.map(c => c.name);
    const dupes = names.filter((n, i) => names.indexOf(n) !== i);
    expect(dupes).toEqual([]);
  });

  test('every registered tool is classified — new tools must be added here with a gate', () => {
    const classifiedNames = new Set(classified.map(c => c.name));
    const unclassified = allTools.filter(t => !classifiedNames.has(t.name))
      .map(t => `${t.module}:${t.name}`);
    // If this fails for a tool you just added: classify it in this file.
    // Reads go in READ_ONLY. New writes MUST use the preview→confirmed
    // two-step (WRITE_TWO_STEP) or the #1568 UI-backed mechanism once it
    // exists. Adding to the frozen legacy snapshot is forbidden — that list
    // only shrinks.
    expect(unclassified).toEqual([]);
  });

  test('classification lists contain no stale entries for removed tools', () => {
    const stale = classified.filter(c => !byName.has(c.name)).map(c => c.name);
    expect(stale).toEqual([]);
  });

  test('NO model-facing schema declares confirmed — the boolean is not a write authority (#1568 PR 4)', () => {
    // The confirmed gate still exists inside the two-step executors, but it
    // is driven exclusively by /confirm-action server-side. Exposing it in a
    // tool schema would re-invite the model to assert its own confirmation.
    const declaring = allTools.filter(t =>
      Object.keys(t.tool.input_schema?.properties || {}).includes('confirmed')
    ).map(t => `${t.module}:${t.name}`);
    expect(declaring).toEqual([]);
  });

  test('two-step writes are present and registered', () => {
    for (const name of WRITE_TWO_STEP) {
      expect(byName.get(name)).toBeDefined();
    }
  });

  test('frozen snapshot is tamper-evident (hash pinned)', () => {
    const digest = crypto.createHash('sha256')
      .update([...FROZEN_LEGACY_BARE_WRITES_2026_06_11].sort().join('\n'))
      .digest('hex');
    // If this fails you edited the frozen snapshot. The snapshot never
    // changes — removals belong in LEGACY_BARE_WRITES, additions are
    // forbidden outright.
    expect(digest).toBe(FROZEN_SNAPSHOT_SHA256);
  });

  test('legacy bare writes are a subset of the frozen 2026-06-11 snapshot — additions are impossible, only removals', () => {
    const frozen = new Set(FROZEN_LEGACY_BARE_WRITES_2026_06_11);
    const added = LEGACY_BARE_WRITES.filter(n => !frozen.has(n));
    // A name here means someone tried to register a NEW bare write. That is
    // forbidden: use WRITE_TWO_STEP or the #1568 UI-backed mechanism.
    expect(added).toEqual([]);
  });
});

// ─── BEHAVIORAL CONTRACT ────────────────────────────────────────
// Schema declaration is not proof: a write could declare `confirmed` and
// ignore it. Exercise every two-step executor WITHOUT confirmed against a
// recording knex mock SEEDED with realistic rows — so every lookup succeeds,
// the executor reaches its confirmation gate (not a "not found" early
// return), and the suite asserts the gate returned a preview/proposal with
// zero mutations reaching the database.

// A write in raw SQL: at the start, or inside a CTE. `FOR UPDATE` and `now()` defaults do not match.
const RAW_WRITE = /(?:^|[;(])\s*(?:insert\s+into|update\s+[\w".]+\s+(?:as\s+)?(?:\w+\s+)?set|delete\s+from|truncate)\b/i;

function makeRecordingDb(seed = {}) {
  const mutations = [];
  const MUTATING_OPS = new Set(['insert', 'update', 'del', 'delete', 'increment', 'decrement', 'truncate', 'upsert']);
  const firstIndex = {}; // rotates .first() rows per table so consecutive lookups differ (e.g. tech A then tech B)

  function makeBuilder(table) {
    const rows = seed[table] || [];
    const state = { single: false };
    const builder = new Proxy(function () {}, {
      get(_target, prop) {
        if (prop === 'then') {
          if (state.single) {
            const i = firstIndex[table] || 0;
            firstIndex[table] = i + 1;
            return (resolve) => resolve(rows.length ? rows[i % rows.length] : undefined);
          }
          return (resolve) => resolve(rows);
        }
        if (prop === 'first') {
          return () => { state.single = true; return builder; };
        }
        if (MUTATING_OPS.has(prop)) {
          return (...args) => { mutations.push({ table, op: String(prop), args }); return builder; };
        }
        // Any other builder method chains.
        return () => builder;
      },
    });
    return builder;
  }

  const db = (table) => makeBuilder(table);
  const raw = (...args) => {
    if (RAW_WRITE.test(String(args[0]))) mutations.push({ op: 'raw', args });
    return { __raw: args };
  };
  db.raw = raw;
  db.schema = { hasTable: async () => false };
  db.transaction = async (cb) => cb(Object.assign((table) => makeBuilder(table), { raw }));
  return { db, mutations };
}

test.each([
  ['optimize_all_routes', []],
  ['optimize_all_routes', [{ id: 'stop-1' }, { id: 'stop-2' }]],
  ['optimize_tech_route', []],
  ['optimize_tech_route', [{ id: 'stop-1' }, { id: 'stop-2' }]],
])('%s reports an unavailable route as blocked without a mutation', async (name, stops) => {
  const { db: recordingDb, mutations } = makeRecordingDb({
    technicians: [{ id: 'tech-fixture', name: 'Synthetic Technician' }], scheduled_services: stops,
  });
  const dbMock = require('../models/db');
  dbMock.mockImplementation(recordingDb);
  dbMock.raw.mockImplementation(recordingDb.raw);
  const result = await require('../services/intelligence-bar/schedule-tools').executeScheduleTool(name, {
    date: '2026-09-01', technician_name: 'Synthetic Technician', confirmed: true,
  });
  expect(result).toMatchObject({ blocked: true });
  expect(require('../services/intelligence-bar/outcomes').executionOutcome(result)).toBe('blocked');
  expect(mutations).toEqual([]);
});

describe('two-step writes do not mutate without confirmed (behavioral)', () => {
  const dbMock = require('../models/db');

  const TECHS = [
    { id: 'tech-1', name: 'Adam' },
    { id: 'tech-2', name: 'Jose' },
  ];
  const STOPS = [
    {
      id: '00000000-0000-0000-0000-000000000001', customer_id: 'cust-1', technician_id: 'tech-1',
      scheduled_date: '2026-06-11', service_type: 'Pest Control', status: 'scheduled',
      lat: 27.39, lng: -82.45, first_name: 'Pat', last_name: 'Tester', city: 'Bradenton',
      address_line1: '1 Test St', state: 'FL', zip: '34208', current_tech_name: 'Adam',
    },
    {
      id: '00000000-0000-0000-0000-000000000002', customer_id: 'cust-2', technician_id: 'tech-1',
      scheduled_date: '2026-06-11', service_type: 'Lawn Care Visit', status: 'scheduled',
      lat: 27.34, lng: -82.53, first_name: 'Sam', last_name: 'Tester', city: 'Sarasota',
      address_line1: '2 Test St', state: 'FL', zip: '34232', current_tech_name: 'Adam',
    },
  ];
  const PRODUCTS = [
    {
      id: 'prod-1', name: 'Bifen XTS', category: 'insecticide', active: true,
      inventory_on_hand: 64, inventory_unit: 'fl_oz', low_stock_threshold: 32,
      best_vendor: 'SiteOne',
    },
  ];
  const RESTOCK_REQUESTS = [
    {
      id: 'req-1', product_id: 'prod-1', status: 'open', priority: 'normal',
      requested_quantity: 128, unit: 'fl_oz',
    },
  ];
  // create_customer's duplicate check must MISS (an existing customer would
  // legitimately stop before the gate), so `customers` stays unseeded.
  // Everything the schedule writes look up is present, so each executor
  // reaches its `confirmed !== true` branch with real work to do.
  const SEED = {
    leads: [{
      id: 'lead-1',
      first_name: 'Road',
      last_name: 'Tester',
      phone: '9415550100',
      email: 'road@example.com',
      address: '1 Test St, Bradenton FL 34208',
      customer_id: null,
      estimate_id: null,
      status: 'new',
    }],
    technicians: TECHS,
    scheduled_services: STOPS,
    products_catalog: PRODUCTS,
    product_restock_requests: RESTOCK_REQUESTS,
    // set_estimate_presentation's lookup + row match must succeed so the
    // executor reaches its confirmation gate (draft status, matchable line).
    estimates: [{
      id: 'est-1',
      token: 'esttoken1',
      status: 'draft',
      customer_name: 'Road Tester',
      estimate_data: {
        engineResult: { lineItems: [{ service: 'pest_control', displayName: 'Pest Control' }] },
      },
    }],
  };

  // Minimal valid inputs per tool, deliberately WITHOUT confirmed.
  const propertySeed = { customers: [{ id: 'cust-property', first_name: 'Fixture' }],
    customer_properties: [{ id: 'prop-saved', customer_id: 'cust-property', active: true,
      address_line1: '1 Example Grove', city: 'Sarasota', state: 'FL', zip: '34201', occupancy_type: 'unknown' }] };
  // One invoice with an active reminder sequence and a customer, shared by the invoice reminder and payment-plan rows below.
const REMINDER_SEED = {
  invoices: [{
    id: '00000000-0000-0000-0000-00000000f401', invoice_number: 'WPC-2099-0401', status: 'sent', customer_id: 'cust-1', payer_id: null,
    total: '129.00', credit_applied: '0', title: 'Pest Control', updated_at: '2026-10-01T00:00:00Z', sent_at: '2026-10-01T00:00:00Z', line_items: [{ description: 'Pest Control', amount: 129 }],
  }],
  customers: [{ id: 'cust-1', first_name: 'Pat', last_name: 'Tester', phone: '9415550100', email: 'pat@example.com' }],
  invoice_followup_sequences: [{
    id: '00000000-0000-0000-0000-00000000f403', invoice_id: '00000000-0000-0000-0000-00000000f401', customer_id: 'cust-1',
    status: 'active', step_index: 0, touches_sent: 0, next_touch_at: '2099-01-01T15:00:00Z', anchor_at: '2026-10-01T00:00:00Z', touch_claimed_at: null,
  }],
};

const UNCONFIRMED_CALLS = [
    ['customer-estimate-tools', 'executeCustomerEstimateTool', 'save_customer_estimate', {
      customer_id: 'cust-estimate', property_id: '00000000-0000-0000-0000-000000000003', lawn_applications: 9,
    }, { customers: [{ id: 'cust-estimate', first_name: 'Estimate', last_name: 'Fixture' }],
      customer_properties: [{ id: '00000000-0000-0000-0000-000000000003', customer_id: 'cust-estimate', address_line1: '1 Example St',
        city: 'Bradenton', state: 'FL', zip: '34208', property_sqft: 5000, lot_sqft: 10000, lawn_type: 'St. Augustine' }],
      // No active service: the shared stops include a lawn visit, which the
      // preview would refuse as a duplicate before reaching its gate.
      scheduled_services: [] }],
    ['property-tools', 'executePropertyTool', 'add_customer_property', { customer_id: 'cust-property',
      address_line1: '2 Example Grove', city: 'Sarasota', state: 'FL', zip: '34201' }, propertySeed],
    ['property-tools', 'executePropertyTool', 'update_customer_property', { customer_id: 'cust-property', property_id: 'prop-saved', label: 'Family' }, propertySeed],
    ['property-tools', 'executePropertyTool', 'set_primary_property', { customer_id: 'cust-property', property_id: 'prop-saved' }, propertySeed],
    ['property-tools', 'executePropertyTool', 'remove_customer_property', { customer_id: 'cust-property', property_id: 'prop-saved' }, propertySeed],
    ['schedule-tools', 'executeScheduleTool', 'switch_appointment_property', {
      appointment_id: '00000000-0000-0000-0000-000000000001', property_id: '00000000-0000-0000-0000-000000000002',
    }, {
      scheduled_services: [{ id: '00000000-0000-0000-0000-000000000001', customer_id: 'fixture-customer', status: 'en_route', scheduled_date: '2099-01-02' }],
      customers: [{ id: 'fixture-customer', address_line1: '100 Test Street' }],
      customer_properties: [{ id: '00000000-0000-0000-0000-000000000002', customer_id: 'fixture-customer', active: true, address_line1: '200 Test Street', city: 'Test City', state: 'FL', zip: '34201' }],
    }],
    ['estimate-tools', 'executeEstimateTool', 'create_agent_estimate_draft', {
      leadId: 'lead-1',
      customerName: 'Road Tester',
      customerPhone: '9415550100',
      address: '1 Test St, Bradenton FL 34208',
      engineInputs: {
        homeSqFt: 2000,
        lotSqFt: 8000,
        services: { pest: { frequency: 'quarterly' } },
      },
      reasoning: 'Behavioral contract preview.',
    }],
    ['estimate-tools', 'executeEstimateTool', 'set_estimate_presentation', {
      estimate_identifier: 'esttoken1',
      service: 'pest_control',
      display_name: 'General Pest Control',
      reason: 'Behavioral contract preview.',
    }],
    ['tools', 'executeTool', 'create_customer', { first_name: 'Contract', phone: '9415550100' }],
    ['tools', 'executeTool', 'update_property_access', { customer_id: 'cust-1', pets_secured_plan: 'Keep screen doors closed' }],
    ['tech-action-tools', 'executeTechActionTool', 'book_visit', { service_id: STOPS[0].id, service: 'Fixture Service', date: '2099-02-03', start: '10:00' }, { customers: [{ id: 'cust-1', first_name: 'Pat', last_name: 'Tester' }] }],
    ['tech-action-tools', 'executeTechActionTool', 'add_customer', { first_name: 'Nia', phone: '9415550142', address: '12 Test Way', city: 'Bradenton', zip: '34205' }],
    ['tech-action-tools', 'executeTechActionTool', 'change_my_cart', { product: 'Fixture Product', count: 2 }],
    ['tech-action-tools', 'executeTechActionTool', 'order_my_cart', {}],
    ['tech-action-tools', 'executeTechActionTool', 'cancel_my_visit', { service_id: STOPS[0].id, action: 'cancel' }],
    ['tech-action-tools', 'executeTechActionTool', 'change_visit_price', { service_id: STOPS[0].id, price: 95, reason: 'Small yard' }],
    ['tech-action-tools', 'executeTechActionTool', 'take_visit_payment', { invoice_id: 'inv-1', how: 'cash' }, {
      invoices: [{ id: 'inv-1', customer_id: 'cust-1', scheduled_service_id: STOPS[0].id, status: 'sent', invoice_number: 'INV-1', total: 117 }],
      customers: [{ id: 'cust-1', first_name: 'Pat', last_name: 'Tester' }], technicians: [{ id: 'tech-1', can_manage_billing: true }],
    }],
    ['tech-action-tools', 'executeTechActionTool', 'message_office', { message: 'The sprayer is leaking' }],
    ['house-note-tools', 'executeHouseNoteTool', 'add_house_note', { customer_id: 'cust-1', note: 'The dog is friendly' }, { customers: [{ id: 'cust-1', first_name: 'Pat', last_name: 'Tester' }] }],
    ['customer-decision-tools', 'executeCustomerDecisionTool', 'remember_customer_decision', { customer_id: 'cust-1', action: 'keep_visit', words: 'Keep it.' }, { customers: [{ id: 'cust-1', first_name: 'Pat', last_name: 'Tester' }] }],
    // The seeded lead's first name differs, so the preview reaches the gate
    // with a real diff to show (an identical value is refused before it).
    ['leads-tools', 'executeLeadsTool', 'update_lead_contact', { lead_id: 'lead-1', first_name: 'Roadie' }],
    ['schedule-tools', 'executeScheduleTool', 'optimize_all_routes', { date: '2026-06-11' }],
    ['schedule-tools', 'executeScheduleTool', 'optimize_tech_route', { date: '2026-06-11', technician_name: 'Adam' }],
    ['schedule-tools', 'executeScheduleTool', 'assign_technician', { service_ids: [STOPS[0].id], technician_name: 'Jose' }],
    // Far-future target: move_stops_to_day now refuses past ET dates before
    // its confirmation gate (schedule small-fixes wave), and this contract
    // must exercise the gate, not the date guard.
    ['schedule-tools', 'executeScheduleTool', 'move_stops_to_day', { service_ids: [STOPS[0].id], new_date: '2099-06-12' }],
    ['schedule-tools', 'executeScheduleTool', 'swap_tech_assignments', { date: '2026-06-11', tech_a_name: 'Adam', tech_b_name: 'Jose' }],
    ['procurement-tools', 'executeProcurementTool', 'adjust_stock', { product_name: 'Bifen', movement_type: 'restock', quantity: 32, unit: 'fl_oz' }],
    ['shelf-count-tools', 'executeShelfCountTool', 'save_shelf_counts', { counts: [{ said: 'Bifen, 32 fl oz' }] }],
    ['procurement-tools', 'executeProcurementTool', 'create_restock_request', { product_name: 'Bifen', quantity: 128, unit: 'fl_oz' }],
    ['procurement-tools', 'executeProcurementTool', 'update_restock_request', { request_id: 'req-1', action: 'receive' }],
    // merge_customers carries its own `customers` seed (the shared SEED
    // deliberately leaves `customers` unseeded for create_customer's
    // duplicate-miss check).
    ['customer-lifecycle-tools', 'executeCustomerLifecycleTool', 'merge_customers', {
      winner_customer_id: '00000000-0000-0000-0000-00000000a001',
      loser_customer_id: '00000000-0000-0000-0000-00000000a002',
    }, {
      customers: [
        { id: '00000000-0000-0000-0000-00000000a001', first_name: 'Real', last_name: 'Winner', phone: '9415550100', email: 'winner@example.com', deleted_at: null },
        { id: '00000000-0000-0000-0000-00000000a002', first_name: 'Unknown', last_name: '', phone: '9415550100', email: null, deleted_at: null },
      ],
    }],
    // delete_duplicate_customer reads the stub (its own seed) and the merge
    // engine's emptiness readers and pair verdicts (spied below — their SQL is covered by
    // customer-dedupe.test.js).
    ['customer-lifecycle-tools', 'executeCustomerLifecycleTool', 'delete_duplicate_customer', {
      customer_id: '00000000-0000-0000-0000-00000000e001',
    }, {
      customers: [
        { id: '00000000-0000-0000-0000-00000000e001', first_name: 'Unknown', last_name: '', phone: '9415550100', email: null, deleted_at: null, version: 'v1', created_at: '2026-10-01T15:00:00Z' },
        { id: '00000000-0000-0000-0000-00000000e002', first_name: 'Real', last_name: 'Keeper', phone: '9415550100', email: null, deleted_at: null, created_at: '2025-01-01T15:00:00Z' },
      ],
    }],
    // cancel_plan's preview needs the customer to EXIST (create_customer's
    // duplicate check needs it to be missing), so it carries its own seed —
    // merged on top of SEED for this call only.
    ['tools', 'executeTool', 'cancel_plan', { customer_id: '00000000-0000-0000-0000-00000000c001', reason_code: 'price' }, {
      customers: [{
        id: '00000000-0000-0000-0000-00000000c001', first_name: 'Pat', last_name: 'Tester',
        phone: '9415550100', email: 'pat@example.com', active: true, pipeline_stage: 'active_customer',
        waveguard_tier: 'Silver', monthly_rate: '89.00', billing_mode: 'monthly_membership',
        autopay_enabled: true, next_charge_date: null, termite_stations_rented: false,
      }],
    }],
    // repair_closeout plans from getCloseoutStatus (spied below — its ~20
    // probes are covered by closeout-status.test.js); the seeded record has
    // no report link, so the plan has a publish step and reaches the gate.
    ['closeout-repair-tools', 'executeCloseoutRepairTool', 'repair_closeout', { service_id: '00000000-0000-0000-0000-00000000d001' }, {
      service_records: [{ id: 'rec-closeout', status: 'completed', report_template_version: 'service_report_v1', report_view_token: null, structured_notes: {} }],
    }],
    // reprice_future_visits' preview reads the customer, the upcoming visits, their
    // invoices and add-on lines, and the Schedule re-price block (spied below).
    ['reprice-visits-tools', 'executeRepriceVisitsTool', 'reprice_future_visits', {
      customer_id: '00000000-0000-0000-0000-00000000b701', service: 'pest', new_price: 49,
    }, {
      customers: [{ id: '00000000-0000-0000-0000-00000000b701', first_name: 'Robin', last_name: 'Sample', billing_mode: 'per_visit', waveguard_tier: 'Gold', monthly_rate: null }],
      scheduled_services: [{
        id: '00000000-0000-0000-0000-00000000b702', customer_id: '00000000-0000-0000-0000-00000000b701', scheduled_date: '2099-05-04',
        status: 'confirmed', service_type: 'Quarterly Pest Control', estimated_price: '55.00', primary_line_price: '55.00', row_version: '1:(0,1)',
      }],
      invoices: [],
      scheduled_service_addons: [],
    }],
    // book_plan_visits' preview reads the customer, the catalog service, the customer's earlier series and
    // property, then plans dates and prices through the Schedule create's own helpers (spied below). It may
    // not write without confirmed (intelligence-bar-book-plan-visits.test.js covers the card itself).
    ['book-plan-visits-tools', 'executeBookPlanVisitsTool', 'book_plan_visits', {
      customer_id: '00000000-0000-0000-0000-00000000c701', service_type: 'Quarterly Pest Control Service',
      scheduled_date: '2099-03-02', time_window: '9:00 AM',
    }, {
      customers: [{ id: '00000000-0000-0000-0000-00000000c701', first_name: 'Robin', last_name: 'Sample', active: true, billing_mode: 'per_visit', payer_id: null, address_line1: '1 Example Way', city: 'Bradenton', state: 'FL', zip: '34205' }],
      services: [{ id: 'svc-quarterly-pest', name: 'Quarterly Pest Control Service', service_key: 'pest_quarterly', billing_type: 'recurring', frequency: 'quarterly', base_price: 89, is_active: true }],
      scheduled_services: [{ id: 'old-parent', customer_id: '00000000-0000-0000-0000-00000000c701', is_recurring: true, recurring_parent_id: null, service_id: 'svc-quarterly-pest', service_type: 'Quarterly Pest Control Service', property_id: '00000000-0000-0000-0000-00000000c702', status: 'completed', scheduled_date: '2098-11-02', estimated_price: 89, primary_line_price: 89, create_invoice_on_complete: true }],
      customer_properties: [{ id: '00000000-0000-0000-0000-00000000c702', customer_id: '00000000-0000-0000-0000-00000000c701', active: true, address_line1: '1 Example Way', city: 'Bradenton', state: 'FL', zip: '34205' }],
    }],
    // quick_move's preview reads the visit, then the Quick Move sheet's own options read and target check (spied
    // below; intelligence-bar-quick-move.test.js runs the real handlers). It may not move or text without confirmed.
    ['quick-move-tools', 'executeQuickMoveTool', 'quick_move', {
      appointment_id: '00000000-0000-0000-0000-00000000d701', reason: 'weather_rain', new_date: QM_TOMORROW, time: '10:00 AM',
    }, {
      scheduled_services: [{ id: '00000000-0000-0000-0000-00000000d701', status: 'confirmed', scheduled_date: QM_TODAY, window_start: '09:00:00', window_end: '10:00:00', technician_id: null, service_type: 'Quarterly Pest Control Service', is_recurring: false, first_name: 'Robin', last_name: 'Sample' }],
    }],
    // change_linked_visits: the links and the board's own plan are spied below (linked-visits-move-postgres.test.js runs them).
    ['linked-visits-tools', 'executeLinkedVisitsTool', 'change_linked_visits', { appointment_id: STOPS[0].id, action: 'move', new_date: '2099-06-01' }],
    // resend_receipt's preview reads the paid invoice and the receipt resolvers
    // (spied below — their own paths are covered by intelligence-bar-receipt-resend.test.js).
    // create_customer_link's preview reads only the customer (the composer
    // handler it runs at commit is never reached unconfirmed).
    ['customer-link-tools', 'executeCustomerLinkTool', 'create_customer_link', { customer_id: '00000000-0000-0000-0000-00000000f101', kind: 'pay_balance' }, {
      customers: [{ id: '00000000-0000-0000-0000-00000000f101', first_name: 'Link', last_name: 'Fixture', phone: '9415550100', email: 'link@example.com', deleted_at: null }],
    }],
    // send_autopay_setup_link's preview runs the service's own setupLinkIneligibility
    // (customer, payer exemption, saved-method reads), the saved-card finder and the
    // channel preflight — all read-only, so an unconfirmed call writes nothing.
    ['customer-link-tools', 'executeCustomerLinkTool', 'send_autopay_setup_link', { customer_id: '00000000-0000-0000-0000-00000000f102' }, {
      customers: [{ id: '00000000-0000-0000-0000-00000000f102', first_name: 'Auto', last_name: 'Fixture', phone: '9415550100', email: 'auto@example.com',
        billing_mode: 'per_application', autopay_enabled: false, autopay_paused_until: null, payer_id: null, deleted_at: null }],
      sms_templates: [{ template_key: 'autopay_setup_link', is_active: true }],
    }],
    ['receipt-resend-tools', 'executeReceiptResendTool', 'resend_receipt', { invoice_id: '00000000-0000-0000-0000-00000000f001' }, {
      invoices: [{ id: '00000000-0000-0000-0000-00000000f001', invoice_number: 'WPC-2026-0900', status: 'paid', receipt_sent_at: null, customer_id: 'cust-1', payer_id: null, paid_at: new Date('2026-10-01T15:00:00Z') }],
      customers: [{ id: 'cust-1', first_name: 'Pat', last_name: 'Tester', email: 'pat@example.com', phone: '9415550100' }],
    }],
    // The billing writes' previews read the customer, saved methods and Auto
    // Pay state (Auto Pay off here, so the plan is the removal alone) / the
    // invoice and its displayed address. Neither may write without confirmed.
    ['billing-write-tools', 'executeBillingWriteTool', 'remove_saved_payment_method', {
      customer_id: '00000000-0000-0000-0000-00000000f001', payment_method_id: '00000000-0000-0000-0000-00000000f002',
    }, {
      customers: [{ id: '00000000-0000-0000-0000-00000000f001', first_name: 'Card', last_name: 'Fixture', email: 'card@example.com', autopay_enabled: false, deleted_at: null }],
      payment_methods: [{
        id: '00000000-0000-0000-0000-00000000f002', customer_id: '00000000-0000-0000-0000-00000000f001', method_type: 'card', card_brand: 'Visa',
        last_four: '4242', exp_month: 12, exp_year: 2032, is_default: true, autopay_enabled: false, processor: 'stripe', stripe_payment_method_id: 'pm_synthetic',
      }],
    }],
    ['billing-write-tools', 'executeBillingWriteTool', 'correct_invoice_address', {
      invoice_id: '00000000-0000-0000-0000-00000000f003', address_line1: '9 New Street', city: 'Bradenton', state: 'FL', zip: '34203',
    }, {
      invoices: [{
        id: '00000000-0000-0000-0000-00000000f003', invoice_number: 'WPC-2099-0001', status: 'paid', customer_id: '00000000-0000-0000-0000-00000000f001',
        customer_address_snapshot: { address_line1: '1 Old Street', address_line2: null, city: 'Sarasota', state: 'FL', zip: '34201' },
      }],
      customers: [{ id: '00000000-0000-0000-0000-00000000f001', first_name: 'Card', last_name: 'Fixture', address_line1: '55 Live Ave', city: 'Venice', state: 'FL', zip: '34285' }],
    }],
    // accept_estimate's preview reads the estimate, the customer, the bill and
    // any visits booked from the estimate; it may not write without confirmed.
    ['estimate-accept-tools', 'executeEstimateAcceptTool', 'accept_estimate', {
      estimate_id: '00000000-0000-0000-0000-00000000e001', customer_id: '00000000-0000-0000-0000-00000000e002',
    }, {
      estimates: [{
        id: '00000000-0000-0000-0000-00000000e001', token: 'acceptfixture1', status: 'sent', customer_id: '00000000-0000-0000-0000-00000000e002',
        monthly_total: 49, onetime_total: 0, waveguard_tier: 'Bronze', updated_at: '2026-10-01T00:00:00Z',
        estimate_data: { recurring: { services: [{ name: 'Quarterly Pest Control', service: 'pest_control', visitsPerYear: 4, monthly: 49 }] } },
      }],
      customers: [{ id: '00000000-0000-0000-0000-00000000e002', first_name: 'Accept', last_name: 'Fixture', email: 'accept@example.com', pipeline_stage: 'lead', monthly_rate: 0 }],
      scheduled_services: [],
    }],
    // send_estimate reads the estimate and the estimate page's own send preview (spied below; the route's preview is
    // covered by admin-estimates-reviewed-send.test.js, the card by intelligence-bar-send-estimate.test.js). It writes nothing.
    ['estimate-send-tools', 'executeEstimateSendTool', 'send_estimate', { estimate_id: '00000000-0000-0000-0000-00000000e101' }, {
      estimates: [{
        id: '00000000-0000-0000-0000-00000000e101', token: 'sendfixture1', status: 'draft', customer_id: null, customer_name: 'Send Fixture',
        monthly_total: 49, annual_total: 588, onetime_total: 0, waveguard_tier: 'Bronze', estimate_group_id: null,
        sent_at: null, scheduled_at: null, archived_at: null, price_locked_at: null, estimate_data: {},
      }],
    }],
    // send_invoice reads the invoice, the hold, the payer ownership and the recipients (the route helpers
    // are spied below — their own paths are covered by intelligence-bar-invoice-actions.test.js). It writes nothing.
    ['invoice-action-tools', 'executeInvoiceActionTool', 'send_invoice', { invoice_id: '00000000-0000-0000-0000-00000000f101' }, {
      invoices: [{ id: '00000000-0000-0000-0000-00000000f101', invoice_number: 'WPC-2099-0101', status: 'sent', customer_id: 'cust-1', payer_id: null, total: '129.00', credit_applied: '0', line_items: [{ description: 'Pest Control', amount: 129 }] }],
      customers: [{ id: 'cust-1', first_name: 'Pat', last_name: 'Tester' }],
    }],
    // record_payment reads the invoice, the customer, the payer ownership, the annual-plan check and the closeout
    // probe (spied below; intelligence-bar-record-payment.test.js covers the card itself). Its preview writes nothing.
    ['record-payment-tools', 'executeRecordPaymentTool', 'record_payment', { invoice_id: '00000000-0000-0000-0000-00000000f102', amount: 129, method: 'check' }, {
      invoices: [{ id: '00000000-0000-0000-0000-00000000f102', invoice_number: 'WPC-2099-0102', status: 'sent', customer_id: 'cust-1', payer_id: null, total: '129.00', credit_applied: '0', updated_at: '2026-10-01T00:00:00Z' }],
      customers: [{ id: 'cust-1', first_name: 'Pat', last_name: 'Tester' }],
    }],
    // refund_payment reads the payment and the customer; intelligence-bar-refund-payment.test.js covers the card. Its preview writes nothing.
    ['refund-tools', 'executeRefundTool', 'refund_payment', { customer_id: '00000000-0000-0000-0000-00000000f301', full_refund: true }, {
      payments: [{ id: '00000000-0000-0000-0000-00000000f302', customer_id: '00000000-0000-0000-0000-00000000f301', processor: 'stripe', stripe_payment_intent_id: 'pi_test', status: 'paid', amount: '129.00', payment_date: '2026-10-01', metadata: {} }],
      customers: [{ id: '00000000-0000-0000-0000-00000000f301', first_name: 'Pat', last_name: 'Tester' }],
    }],
    // charge_saved_card reads the invoice, the saved method, holds and plans; intelligence-bar-charge-saved-card.test.js covers the card.
    ['charge-card-tools', 'executeChargeCardTool', 'charge_saved_card', { invoice_id: '00000000-0000-0000-0000-00000000f401' }, {
      invoices: [{ id: '00000000-0000-0000-0000-00000000f401', invoice_number: 'WPC-2026-0401', customer_id: '00000000-0000-0000-0000-00000000f301', status: 'sent', total: '129.00' }],
      payment_methods: [{ id: '00000000-0000-0000-0000-00000000f402', customer_id: '00000000-0000-0000-0000-00000000f301', method_type: 'card', card_brand: 'Visa', last_four: '4242', stripe_payment_method_id: 'pm_test' }],
      customers: [{ id: '00000000-0000-0000-0000-00000000f301', first_name: 'Pat', last_name: 'Tester' }],
      collections_flags: [], payment_plans: [],
    }],
    // apply_account_credit reads the invoice, the credit balance and the visit; intelligence-bar-apply-credit.test.js covers the card.
    ['apply-credit-tools', 'executeApplyCreditTool', 'apply_account_credit', { invoice_id: '00000000-0000-0000-0000-00000000f501' }, {
      invoices: [{ id: '00000000-0000-0000-0000-00000000f501', invoice_number: 'WPC-2026-0501', customer_id: '00000000-0000-0000-0000-00000000f301', status: 'sent', total: '129.00' }],
      customers: [{ id: '00000000-0000-0000-0000-00000000f301', first_name: 'Pat', last_name: 'Tester', account_credits: '200.00' }], payment_plans: [],
    }],
    // change_invoice_amounts reads the invoice first; intelligence-bar-invoice-amounts.test.js covers the card.
    ['invoice-amounts-tools', 'executeInvoiceAmountsTool', 'change_invoice_amounts', { invoice_id: '00000000-0000-0000-0000-00000000f601', change_lines: [{ line: 1, amount: 99 }] }, {
      invoices: [{ id: '00000000-0000-0000-0000-00000000f601', invoice_number: 'WPC-2026-0601', customer_id: '00000000-0000-0000-0000-00000000f301', status: 'sent', total: '129.00', line_items: [{ description: 'Pest Control', quantity: 1, unit_price: 129, amount: 129 }] }],
      customers: [{ id: '00000000-0000-0000-0000-00000000f301', first_name: 'Pat', last_name: 'Tester' }], payment_plans: [],
    }],
    // send_payout and cancel_payout read Stripe (mocked below); intelligence-bar-payouts.test.js covers the cards.
    ['payout-tools', 'executePayoutTool', 'send_payout', { speed: 'standard', amount: 50 }],
    ['payout-tools', 'executePayoutTool', 'cancel_payout', {}],
    // price_store_order and buy_store_order read the cart through its own readers (stubbed below); intelligence-bar-store-order-postgres.test.js covers them.
    ['store-order-tools', 'executeStoreOrderTool', 'price_store_order', { store: 'Sample Supply' }, {}],
    ['store-order-tools', 'executeStoreOrderTool', 'buy_store_order', { store: 'Sample Supply' }, {}],
    ['newsletter-hold-tools', 'executeNewsletterHoldTool', 'hold_newsletter', {}, { newsletter_sends: [{ id: 'n1', subject: 'Sample Issue', status: 'scheduled', scheduled_for: new Date('2026-12-31T12:00:00Z') }] }],
    // open_blog_preview and publish_blog_post read the post and its preview (stubbed below); intelligence-bar-blog-publish-postgres.test.js covers them.
    ['blog-publish-tools', 'executeBlogPublishTool', 'open_blog_preview', { post: 'Sample Post' }, { blog_posts: [{ id: 'b1', title: 'Sample Post', content: 'Sample text' }] }],
    ['blog-publish-tools', 'executeBlogPublishTool', 'publish_blog_post', { post: 'Sample Post' }, { blog_posts: [{ id: 'b1', title: 'Sample Post', astro_status: 'pr_open', astro_pr_number: 7 }] }],
    // post_to_social reads whether the page can be posted to (stubbed below); intelligence-bar-social-post-postgres.test.js covers it.
    ['social-post-tools', 'executeSocialPostTool', 'post_to_social', { text: 'Sample words', places: ['facebook'] }, {}],
    ['social-unschedule-tools', 'executeSocialUnscheduleTool', 'unschedule_social_post', {}, { social_media_posts: [{ id: 's1', title: 'Sample Post', status: 'scheduled', publish_status: 'pending', scheduled_for: new Date('2026-12-31T17:00:00Z'), platforms_posted: ['gbp'] }] }],
    // staff_login reads the staff rows; intelligence-bar-staff-login-postgres.test.js covers the card.
    ['staff-login-tools', 'executeStaffLoginTool', 'staff_login', { action: 'turn_on', staff_id: '00000000-0000-0000-0000-00000000f701' }, {
      technicians: [{ id: '00000000-0000-0000-0000-00000000f701', name: 'Sam Tester', email: 'sam@example.test', role: 'technician', employment_status: 'inactive', active: false }],
    }],
    // propose_admin_edit validates the body against a reviewed catalog row (a template's wording here,
    // which needs no seeded record) and writes nothing until confirmed; the full allow-list behavior is
    // covered by ib-admin-write-tools.test.js. It runs for the owner login with a bearer on the context.
    ['admin-write-tools', 'executeAdminWriteTool', 'propose_admin_edit', {
      method: 'PUT', endpoint: '/admin/sms-templates/:id', params: { id: '00000000-0000-0000-0000-00000000f201' }, body: { name: 'Synthetic template name' },
    }, {
      sms_templates: [{ id: '00000000-0000-0000-0000-00000000f201', name: 'Synthetic old name', template_key: 'synthetic_key', body: 'Synthetic body', updated_at: '2026-10-10T12:00:00Z' }],
    }],
    // convert_lead's preview reads the lead, the customer, the contact matches, the lead's estimate and its funnel
    // row; it may not write without confirmed (intelligence-bar-lead-convert.test.js covers the card itself).
    ['lead-convert-tools', 'executeLeadConvertTool', 'convert_lead', {
      lead_id: '00000000-0000-0000-0000-00000000d001', customer_id: '00000000-0000-0000-0000-00000000d002',
    }, {
      leads: [{ id: '00000000-0000-0000-0000-00000000d001', first_name: 'Convert', last_name: 'Fixture', phone: '+19415550177', status: 'contacted', updated_at: '2026-10-01T00:00:00Z', estimate_id: null }],
      customers: [{ id: '00000000-0000-0000-0000-00000000d002', first_name: 'Convert', last_name: 'Fixture', phone: '9415550177' }],
      estimates: [],
      ad_service_attribution: [],
    }],
    // void_invoice's preview reads the invoice, its payments, plan and links; it may not write without confirmed
    // (intelligence-bar-void-invoice.test.js covers the card itself).
    ['void-invoice-tools', 'executeVoidInvoiceTool', 'void_invoice', { invoice_id: '00000000-0000-0000-0000-00000000f301' }, {
      invoices: [{ id: '00000000-0000-0000-0000-00000000f301', invoice_number: 'WPC-2099-0301', status: 'sent', customer_id: 'cust-1', total: '129.00', credit_applied: '0', line_items: [{ description: 'Pest Control', amount: 129 }] }],
      customers: [{ id: 'cust-1', first_name: 'Pat', last_name: 'Tester' }],
      payments: [], payment_plans: [], setup_fee_claims: [], annual_prepay_terms: [], scheduled_services: [],
    }],
    // switch_visit_to_annual_prepay's preview reads the visit, the customer and the switch preview; it may not write
    // without confirmed (intelligence-bar-prepay-switch.test.js covers the card itself).
    ['prepay-switch-tools', 'executePrepaySwitchTool', 'switch_visit_to_annual_prepay', { appointment_id: '00000000-0000-0000-0000-00000000f321' }, {
      scheduled_services: [{ id: '00000000-0000-0000-0000-00000000f321', customer_id: 'cust-1', status: 'confirmed', scheduled_date: '2099-02-03', service_type: 'Quarterly Pest Control' }],
      customers: [{ id: 'cust-1', first_name: 'Pat', last_name: 'Tester', billing_mode: 'per_application' }],
    }],
    // schedule_sms's preview reads the customer and the send path's consent checks; it may not write or queue without confirmed
    // (intelligence-bar-schedule-sms.test.js covers the card itself).
    ['schedule-sms-tools', 'executeScheduleSmsTool', 'schedule_sms', { customer_id: '00000000-0000-0000-0000-00000000f311', message: 'Synthetic scheduled text.', send_date: '2099-02-03', send_time: '10:00' }, {
      customers: [{ id: '00000000-0000-0000-0000-00000000f311', first_name: 'Pat', last_name: 'Tester', phone: '+19415550188', deleted_at: null }],
    }],
    // new_contract reads the customer, the template and any open document like it; intelligence-bar-new-contract-postgres.test.js covers the card.
    ['new-contract-tools', 'executeNewContractTool', 'new_contract', { customer_id: '00000000-0000-0000-0000-00000000f371', document: 'treatment_outline.bed_bug', channel: 'sms' }, {
      customers: [{ id: '00000000-0000-0000-0000-00000000f371', first_name: 'Pat', last_name: 'Tester', phone: '+19415550188', address_line1: '1 Test St', deleted_at: null }],
      'document_templates as dt': [{ id: 'tpl-1', template_key: 'treatment_outline.bed_bug', name: 'Bed Bug Preparation', status: 'active', category: 'prep_form', document_type: 'prep_form', active_version__id: 'ver-1', active_version__title: 'Bed Bug Preparation', active_version__body: 'For {{customer.name}}' }],
      document_templates: [{ template_key: 'treatment_outline.bed_bug', name: 'Bed Bug Preparation', category: 'prep_form' }],
      customer_contracts: [], technicians: [],
    }],
    // send_contract reads the customer, the document and the delivery's own checks; intelligence-bar-send-contract-postgres.test.js covers the card.
    ['send-contract-tools', 'executeSendContractTool', 'send_contract', { customer_id: '00000000-0000-0000-0000-00000000f361', contract_id: '00000000-0000-0000-0000-00000000f362', action: 'send', channel: 'sms' }, {
      customers: [{ id: '00000000-0000-0000-0000-00000000f361', first_name: 'Pat', last_name: 'Tester', phone: '+19415550188', deleted_at: null }],
      customer_contracts: [{ id: '00000000-0000-0000-0000-00000000f362', customer_id: '00000000-0000-0000-0000-00000000f361', contract_type: 'document_template', recipient_type: 'customer', title: 'Service Agreement', status: 'sent', updated_at: '2026-12-20T16:00:00Z' }],
      'customer_contracts as cc': [{ id: '00000000-0000-0000-0000-00000000f362', customer_id: '00000000-0000-0000-0000-00000000f361', contract_type: 'document_template', recipient_type: 'customer', title: 'Service Agreement', status: 'sent', updated_at: '2026-12-20T16:00:00Z', customer_first_name: 'Pat', customer_phone: '+19415550188' }],
    }],
    // enter_expense reads the categories and look-alikes; intelligence-bar-enter-expense.test.js covers the card.
    ['enter-expense-tools', 'executeEnterExpenseTool', 'enter_expense', { description: 'Sprayer parts', amount: 42.1, expense_date: '2026-01-05', category: 'Supplies' }, {
      expense_categories: [{ id: 'cat-1', name: 'Supplies', irs_line: '22' }], expenses: [],
    }],
    // place_call reads the customer, the staff phone and any live call; intelligence-bar-place-call.test.js covers the card.
    ['place-call-tools', 'executePlaceCallTool', 'place_call', { customer_id: '00000000-0000-0000-0000-00000000f351' }, {
      customers: [{ id: '00000000-0000-0000-0000-00000000f351', first_name: 'Pat', last_name: 'Tester', phone: '+19415550188', deleted_at: null }], technicians: [], call_log: [],
    }],
    // split_visit reads the service and its stop; intelligence-bar-split-visit.test.js covers the card.
    ['split-visit-tools', 'executeSplitVisitTool', 'split_visit', { appointment_id: '00000000-0000-0000-0000-00000000f332' }, {
      'scheduled_services as s': [{ id: '00000000-0000-0000-0000-00000000f332', visit_id: 'stop-1', status: 'confirmed', scheduled_date: '2027-01-05', service_type: 'Lawn Care', first_name: 'Pat', last_name: 'Tester' }],
      scheduled_services: [{ id: '00000000-0000-0000-0000-00000000f332', service_type: 'Lawn Care' }, { id: '00000000-0000-0000-0000-00000000f333', service_type: 'Pest Control' }],
      service_visits: [{ id: 'stop-1', status: 'open' }], visit_effects: [], visit_completion_packets: [], service_records: [], invoices: [],
    }],
    // add_visit_service reads the visit, its lines and the catalog; the Schedule edit's own preview and money readers are spied
    // below (intelligence-bar-add-visit-service-postgres.test.js runs the real ones).
    ['add-visit-service-tools', 'executeAddVisitServiceTool', 'add_visit_service', { appointment_id: '00000000-0000-0000-0000-00000000f336', service_id: '00000000-0000-0000-0000-00000000f337', price: 95 }, {
      scheduled_services: [{ id: '00000000-0000-0000-0000-00000000f336', customer_id: '00000000-0000-0000-0000-00000000f338', scheduled_date: '2099-05-04', status: 'confirmed', service_type: 'Quarterly Pest Control', estimated_price: '120.00', primary_line_price: '120.00', row_version: '1:(0,1)' }],
      customers: [{ id: '00000000-0000-0000-0000-00000000f338', first_name: 'Pat', last_name: 'Tester', billing_mode: 'per_visit', address_line1: '1 Example Way', city: 'Sampleton', zip: '34205' }],
      services: [{ id: '00000000-0000-0000-0000-00000000f337', service_key: 'nest_removal_test', name: 'Nest Removal', billing_type: 'one_time', pricing_type: 'variable', base_price: null, is_active: true }],
      scheduled_service_addons: [], invoices: [], customer_properties: [],
    }],
    // label_visit_photo reads the visit and its newest waiting photo; intelligence-bar-photo-label.test.js covers the card.
    ['photo-label-tools', 'executePhotoLabelTool', 'label_visit_photo', { appointment_id: '00000000-0000-0000-0000-00000000f334', label: 'Front walk' }, {
      'scheduled_services as s': [{ id: '00000000-0000-0000-0000-00000000f334', service_type: 'Lawn Care', first_name: 'Pat', last_name: 'Tester' }], service_records: [],
      scheduled_service_photo_staging: [{ id: '00000000-0000-0000-0000-00000000f335', caption: null, photo_type: 'progress', captured_at: '2027-01-05T15:00:00Z' }],
    }],
    // complete_visit reads the visit, the recap context and the bill preview (spied below); intelligence-bar-complete-visit.test.js
    // covers the card.
    ['complete-visit-tools', 'executeCompleteVisitTool', 'complete_visit', {
      appointment_id: '00000000-0000-0000-0000-00000000f341', products: [{ name: 'Fixture Spray', amount: 4, unit: 'fl_oz', method: 'perimeter_spray' }], areas: ['Outside'], report: 'Treated the outside of the home.',
    }, {
      scheduled_services: [{ id: '00000000-0000-0000-0000-00000000f341', customer_id: 'cust-1', visit_id: null, status: 'confirmed', scheduled_date: require('../utils/datetime-et').etDateString(), service_type: 'Quarterly Pest Control' }],
      estimate_card_holds: [], scheduled_service_addons: [], staged_service_completions: [], projects: [],
    }],
    // mark_en_route reads the visit and the customer's message setting; intelligence-bar-en-route.test.js covers the card.
    ['en-route-tools', 'executeEnRouteTool', 'mark_en_route', { appointment_id: '00000000-0000-0000-0000-00000000f331' }, {
      'scheduled_services as s': [{ id: '00000000-0000-0000-0000-00000000f331', customer_id: 'cust-1', status: 'confirmed', track_state: 'scheduled', scheduled_date: require('../utils/datetime-et').etDateString(), service_type: 'Pest Control', first_name: 'Pat', last_name: 'Tester' }],
      notification_prefs: [{ customer_id: 'cust-1', tech_en_route: true }],
    }],
    // The invoice edit cards' previews read the invoice, its payments, plan, statement and links; none may write without
    // confirmed (intelligence-bar-invoice-edits.test.js covers the cards themselves).
    ...[
      ['edit_invoice', { due_date: '2099-02-01' }, 'f401'],
      ['archive_invoice', {}, 'f403'],
      ['unarchive_invoice', {}, 'f404'],
      ['unvoid_invoice', {}, 'f405'],
    ].map(([tool, extra, tail]) => ['invoice-edit-tools', 'executeInvoiceEditTool', tool, { invoice_id: `00000000-0000-0000-0000-00000000${tail}`, ...extra }, {
      invoices: [{ id: `00000000-0000-0000-0000-00000000${tail}`, invoice_number: `WPC-2099-${tail}`, status: ['archive_invoice', 'unarchive_invoice', 'unvoid_invoice'].includes(tool) ? 'void' : 'sent', archived_at: tool === 'unarchive_invoice' ? '2099-01-02T00:00:00Z' : null, customer_id: 'cust-1', total: '129.00', credit_applied: '0', due_date: '2099-01-15', line_items: [{ description: 'Pest Control', amount: 129 }] }],
      customers: [{ id: 'cust-1', first_name: 'Pat', last_name: 'Tester' }],
      payments: [], payment_plans: [], payer_statements: [], stripe_invoice_charge_attempts: [], annual_prepay_terms: [], scheduled_services: [], projects: [], customer_credit_ledger: [],
    }]),
    // The invoice reminder and payment-plan previews read the invoice, the customer, the reminder row and the plan rows (the
    // route helpers and the message renderers are spied below; intelligence-bar-invoice-reminders.test.js and
    // intelligence-bar-payment-plan.test.js cover the cards). They write and send nothing without confirmed.
    ['invoice-reminder-tools', 'executeInvoiceReminderTool', 'pause_invoice_reminders', { invoice_id: '00000000-0000-0000-0000-00000000f401' }, REMINDER_SEED],
    ['invoice-reminder-tools', 'executeInvoiceReminderTool', 'resume_invoice_reminders', { invoice_id: '00000000-0000-0000-0000-00000000f401' }, { ...REMINDER_SEED, invoice_followup_sequences: [{ ...REMINDER_SEED.invoice_followup_sequences[0], status: 'paused' }] }],
    ['invoice-reminder-tools', 'executeInvoiceReminderTool', 'stop_invoice_reminders', { invoice_id: '00000000-0000-0000-0000-00000000f401' }, REMINDER_SEED],
    ['invoice-reminder-tools', 'executeInvoiceReminderTool', 'send_invoice_reminder_now', { invoice_id: '00000000-0000-0000-0000-00000000f401' }, REMINDER_SEED],
    ['invoice-reminder-tools', 'executeInvoiceReminderTool', 'schedule_invoice_send', { invoice_id: '00000000-0000-0000-0000-00000000f401', send_at_et: '2099-01-15T09:30' }, { ...REMINDER_SEED, invoices: [{ ...REMINDER_SEED.invoices[0], status: 'draft' }] }],
    ['payment-plan-tools', 'executePaymentPlanTool', 'create_payment_plan', { invoice_id: '00000000-0000-0000-0000-00000000f401', payment_amount: 50, payment_frequency: 'monthly', next_payment_date: '2099-02-01' }, { ...REMINDER_SEED, payment_plans: [] }],
    ['payment-plan-tools', 'executePaymentPlanTool', 'cancel_payment_plan', { invoice_id: '00000000-0000-0000-0000-00000000f401' }, {
      ...REMINDER_SEED,
      payment_plans: [{ id: '00000000-0000-0000-0000-00000000f402', invoice_id: '00000000-0000-0000-0000-00000000f401', status: 'active', total_balance: '129.00', payment_amount: '50.00', payment_frequency: 'monthly', next_payment_date: '2099-02-01' }],
    }],
    // compose_email's preview reads the recipient and runs the link check; it may not send without confirmed
    // (intelligence-bar-compose-email.test.js covers the card itself).
    ['compose-email-tools', 'executeComposeEmailTool', 'compose_email', {
      customer_id: '00000000-0000-0000-0000-00000000f401', subject: 'Visit tomorrow', body: 'Hi Pat, we are coming tomorrow.',
    }, {
      customers: [{ id: '00000000-0000-0000-0000-00000000f401', first_name: 'Pat', last_name: 'Tester', email: 'pat@example.invalid' }],
    }],
    // create_invoice's preview reads the customer and the service's own totals mirror (spied below); it may not write
    // without confirmed (intelligence-bar-create-invoice.test.js covers the card itself).
    ['create-invoice-tools', 'executeCreateInvoiceTool', 'create_invoice', {
      customer_id: '00000000-0000-0000-0000-00000000f401', title: 'Extra visit', line_items: [{ description: 'Extra visit', quantity: 1, unit_price: 85 }],
    }, {
      customers: [{ id: '00000000-0000-0000-0000-00000000f401', first_name: 'Pat', last_name: 'Tester', city: 'Sampleton', property_type: 'residential', payer_id: null }],
    }],
    // set_customer_bill_to's preview reads the customer, the payer and the invoices; it may not write without confirmed
    // (intelligence-bar-bill-to.test.js covers the card itself).
    ['bill-to-tools', 'executeBillToTool', 'set_customer_bill_to', { customer_id: '00000000-0000-0000-0000-00000000b901', payer_id: '7' }, {
      customers: [{ id: '00000000-0000-0000-0000-00000000b901', first_name: 'Pat', last_name: 'Tester', payer_id: null, deleted_at: null }],
      payers: [{ id: 7, display_name: 'Synthetic Property Co', active: true }],
      invoices: [], scheduled_services: [], service_records: [], annual_prepay_terms: [],
    }],
    // The Agent Review draft cards' previews read the decision, the thread's newest inbound text and the customer; they may not
    // write without confirmed (intelligence-bar-agent-review.test.js covers the cards themselves).
    ...['approve_agent_review_draft', 'revise_agent_review_draft', 'ignore_agent_review_draft'].map((name) => ['agent-review-tools', 'executeAgentReviewTool', name, {
      decision_id: '00000000-0000-0000-0000-00000000a701', ...(name === 'revise_agent_review_draft' ? { revised_text: 'Thursday works. See you then.' } : {}),
    }, {
      // The tool reads the decision joined to its inbound text and customer in one aliased query: the recorder keys on that table string.
      'agent_decisions as ad': [{ id: '00000000-0000-0000-0000-00000000a701', status: 'pending_review', workflow: 'synthetic_reply_agent', source_channel: 'sms', customer_id: '00000000-0000-0000-0000-00000000a703', sms_log_id: '00000000-0000-0000-0000-00000000a702', suggested_message: 'Yes, Thursday works. See you then!', input_snapshot: {}, created_at: '2026-10-28T12:00:00Z', sms_from_phone: '+19415550142', sms_to_phone: '+19415550100', inbound_message: 'Can you come Thursday?', first_name: 'Pat', last_name: 'Tester', customer_phone: '+19415550142' }],
      sms_log: [{ id: '00000000-0000-0000-0000-00000000a702' }],
    }]),
    // resolve_dispatch_alert's preview reads the alert, its technician, visit and customer; it may not write without confirmed
    // (intelligence-bar-dispatch-alert.test.js covers the card itself).
    ['dispatch-alert-tools', 'executeDispatchAlertTool', 'resolve_dispatch_alert', { alert_id: '00000000-0000-0000-0000-00000000a901' }, {
      dispatch_alerts: [{ id: '00000000-0000-0000-0000-00000000a901', type: 'tech_late', severity: 'warn', tech_id: 'tech-1', job_id: '00000000-0000-0000-0000-00000000a902', payload: { delay_minutes: 20 }, created_at: new Date('2026-10-28T14:00:00Z'), resolved_at: null, resolved_by: null }],
      scheduled_services: [{ id: '00000000-0000-0000-0000-00000000a902', customer_id: 'cust-1', service_type: 'Pest Control', scheduled_date: '2026-10-28', window_start: '09:00:00', window_end: '11:00:00', status: 'scheduled' }],
    }],
    // unblock_sender's preview reads the blocklist row; it may not write without confirmed
    // (intelligence-bar-unblock-sender.test.js covers the card itself).
    ['unblock-sender-tools', 'executeUnblockSenderTool', 'unblock_sender', { blocked_id: '00000000-0000-0000-0000-00000000a903' }, {
      blocked_email_senders: [{ id: '00000000-0000-0000-0000-00000000a903', email_address: 'noreply@spam.example.invalid', domain: null, reason: 'spam_auto', blocked_count: 3, created_at: new Date('2026-10-01T12:00:00Z'), gmail_filter_id: 'filter-1' }],
    }],
    // set_customer_service_contact's preview reads the customer only; it may not write without confirmed
    // (intelligence-bar-service-contact.test.js covers the card itself).
    ['service-contact-tools', 'executeServiceContactTool', 'set_customer_service_contact', { customer_id: '00000000-0000-0000-0000-00000000c281', action: 'add', relationship: 'family_member', name: 'Sam Example', phone: '+12025550177' }, {
      customers: [{ id: '00000000-0000-0000-0000-00000000c281', first_name: 'Pat', last_name: 'Tester', phone: '+12025550100', deleted_at: null }],
    }],
    // update_customer_irrigation's preview reads the customer, active properties, and property preferences; it may not write without confirmed
    // (waves-vision-wave1-irrigation-write.test.js covers the card itself).
    ['lawn-irrigation-write-tools', 'executeLawnIrrigationWriteTool', 'update_customer_irrigation', {
      customer_id: '00000000-0000-0000-0000-00000000c282',
      zone_minutes: [{ zone: 1, minutes: 15 }, { zone: 2, minutes: 10 }],
    }, {
      customers: [{ id: '00000000-0000-0000-0000-00000000c282', first_name: 'Pat', last_name: 'Tester', address_line1: '100 Palm Dr', city: 'Bradenton', deleted_at: null }],
      customer_properties: [],
      property_preferences: [],
    }],
    // link_customer_family / unlink_customer_family previews read both profiles and their families; they may not write
    // without confirmed (intelligence-bar-family-link.test.js covers the cards themselves).
    ['family-link-tools', 'executeFamilyLinkTool', 'link_customer_family', { customer_id: '00000000-0000-0000-0000-00000000a911', other_customer_id: '00000000-0000-0000-0000-00000000a912' }, {
      customers: [
        { id: '00000000-0000-0000-0000-00000000a911', first_name: 'Pat', last_name: 'Sample', active: true, pipeline_stage: 'active_customer', address_line1: '100 Oak St', deleted_at: null },
        { id: '00000000-0000-0000-0000-00000000a912', first_name: 'Sam', last_name: 'Sample', active: true, pipeline_stage: 'active_customer', address_line1: '200 Pine Ave', deleted_at: null },
      ],
      multi_home_family_members: [],
    }],
    ['family-link-tools', 'executeFamilyLinkTool', 'unlink_customer_family', { customer_id: '00000000-0000-0000-0000-00000000a911' }, {
      customers: [{ id: '00000000-0000-0000-0000-00000000a911', first_name: 'Pat', last_name: 'Tester', active: true, deleted_at: null }],
      multi_home_family_members: [{ id: 1, customer_id: '00000000-0000-0000-0000-00000000a911', family_id: '00000000-0000-0000-0000-00000000a913' }],
    }],
    // save_field_dev_note preview validates inputs and writes nothing without confirmed.
    ['field-dev-notes-tools', 'executeFieldDevNotesTool', 'save_field_dev_note', { category: 'bug', target_lane: 'neon', title: 'Fix map pin label on narrow screens' }, {}],
    ['learned-price-tools', 'executeLearnedPriceTool', 'set_learned_price', { service: 'lawn_care', raise_per_visit: 6 }, {}],
    ['staff-document-draft-tools', 'executeStaffDocumentDraftTool', 'draft_staff_document', { document: 'Phones', edits: [{ old_text: 'Hands free.', new_text: 'Hands free only.' }] }, {
      document_templates: [{ id: 'doc-1', staff_kind: 'policy' }],
      document_template_versions: [{ template_id: 'doc-1', version_id: 'ver-1', version_number: 1, title: 'Phones', body: 'Hands free.', staff_metadata: {}, published_at: null }],
    }],
    ['staff-document-draft-tools', 'executeStaffDocumentDraftTool', 'issue_staff_document', { document: 'Phones' }, {
      document_templates: [{ id: 'doc-1', staff_kind: 'policy', audience: 'staff', staff_access: 'staff' }],
      document_template_versions: [{ id: 'ver-1', template_id: 'doc-1', version_id: 'ver-1', version_number: 1, title: 'Phones', body: '## Phones {#phones}\n\nHands free.',
        staff_metadata: { owner_role: 'Owner', review_on: new Date(Date.now() + 60 * 86400000).toISOString().slice(0, 10), citations: [], fields: [] }, published_at: null }],
    }],
    // Outside-service writes (IB scope expansion item 1) build their preview
    // from a live third-party API call, never the DB — OUTSIDE_WRITE_FIXTURES
    // below supplies the token env vars + mocked fetch responses these rows
    // need. submit_gsc_sitemap is the one exception: it reads fleet_sites.
    ['sentry-ops-tools', 'executeSentryOpsTool', 'resolve_sentry_issue', { issue_short_id: 'WAVES-PORTAL-9Z' }],
    ['sentry-ops-tools', 'executeSentryOpsTool', 'ignore_sentry_issue', { issue_short_id: 'WAVES-PORTAL-9Z' }],
    ['sentry-ops-tools', 'executeSentryOpsTool', 'assign_sentry_issue', { issue_short_id: 'WAVES-PORTAL-9Z', assignee: 'adam@wavespestcontrol.com' }],
    ['cloudflare-ops-tools', 'executeCloudflareOpsTool', 'purge_cloudflare_cache', { zone_name: 'wavespestcontrol.com' }],
    ['cloudflare-ops-tools', 'executeCloudflareOpsTool', 'retry_cloudflare_pages_build', { project_name: 'bradenton-pest-control' }],
    ['ops-tools', 'executeOpsTool', 'redeploy_railway_service', { service_name: 'portal-server' }],
    ['ops-tools', 'executeOpsTool', 'restart_railway_service', { service_name: 'portal-server' }],
    ['ops-tools', 'executeOpsTool', 'set_railway_gate', { gate_name: 'GATE_STAMPED_ZERO_FREE', value: 'true' }],
    ['growthbook-tools', 'executeGrowthbookTool', 'set_growthbook_feature_environment', { feature_id: 'synthetic-flag', enabled: true }],
    ['github-ops-tools', 'executeGithubOpsTool', 'rerun_failed_github_checks', { pr_number: 5230 }],
    ['github-ops-tools', 'executeGithubOpsTool', 'add_github_pr_label', { pr_number: 5230, label: 'needs-review' }],
    ['github-ops-tools', 'executeGithubOpsTool', 'request_codex_review', { pr_number: 5230 }],
    ['seo-tools', 'executeSeoTool', 'submit_gsc_sitemap', { domain: 'bradentonflpestcontrol.com' }, {
      fleet_sites: [{ domain: 'bradentonflpestcontrol.com', name: 'Bradenton Pest Control', area: 'Bradenton' }],
    }],
    // cancel_queued_message's preview reads the pinned sms_log row directly
    // (no confirmed gate needed to find it) and reaches the confirmation
    // gate once the row is still 'scheduled' and belongs to the named
    // customer.
    ['comms-tools', 'executeCommsTool', 'cancel_queued_message', {
      message_id: '00000000-0000-0000-0000-00000000e001',
      customer_id: '00000000-0000-0000-0000-00000000e002',
      channel: 'sms',
    }, {
      sms_log: [{
        id: '00000000-0000-0000-0000-00000000e001', customer_id: '00000000-0000-0000-0000-00000000e002',
        direction: 'outbound', to_phone: '9415550100', message_type: 'manual', status: 'scheduled',
        // Staff-scheduled from the inbox — the only kind the bar may cancel.
        admin_user_id: '44444444-4444-4444-8444-444444444444',
        scheduled_for: new Date('2099-01-01T12:00:00Z'),
      }],
      customers: [{ id: '00000000-0000-0000-0000-00000000e002', first_name: 'Contract', last_name: 'Fixture' }],
    }],
  ];

  // Third-party API fixtures for the outside-write rows above: token env
  // vars the executor's own "not configured" gate needs, and the JSON
  // bodies its sequential fetch() calls receive, in call order.
  function outsideWriteFetchResponse(body, status = 200) {
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  }
  const SENTRY_ISSUE_FIXTURE = [{
    id: '999', shortId: 'WAVES-PORTAL-9Z', title: 'Synthetic issue for the write-gate contract',
    culprit: 'test', level: 'error', count: '1', userCount: 1,
    firstSeen: '2026-01-01T00:00:00Z', lastSeen: '2026-01-01T00:00:00Z', permalink: 'https://sentry.io/x',
  }];
  const GITHUB_PR_FIXTURE = { number: 5230, title: 'Synthetic PR for the write-gate contract', head: { sha: 'abc123def456' }, labels: [] };
  const OUTSIDE_WRITE_FIXTURES = {
    resolve_sentry_issue: { env: { SENTRY_API_TOKEN: 'test-sentry-token' }, responses: [SENTRY_ISSUE_FIXTURE] },
    ignore_sentry_issue: { env: { SENTRY_API_TOKEN: 'test-sentry-token' }, responses: [SENTRY_ISSUE_FIXTURE] },
    // Second response is the org-member roster assign_sentry_issue now
    // resolves the assignee against (codex r2 P2 on #5275).
    assign_sentry_issue: {
      env: { SENTRY_API_TOKEN: 'test-sentry-token' },
      responses: [SENTRY_ISSUE_FIXTURE, [{
        id: 'member-1', email: 'adam@wavespestcontrol.com', name: 'Adam Benetti',
        user: { id: 'user-1', username: 'adam', name: 'Adam Benetti' },
      }]],
    },
    purge_cloudflare_cache: {
      env: { CF_API_TOKEN: 'test-cf-token' },
      responses: [{ success: true, result: [{ id: 'zone-1', name: 'wavespestcontrol.com', status: 'active', paused: false }] }],
    },
    retry_cloudflare_pages_build: {
      env: { CF_API_TOKEN: 'test-cf-token', CF_ACCOUNT_ID: 'acct-1' },
      responses: [{
        success: true,
        result: [{
          name: 'bradenton-pest-control',
          latest_deployment: {
            id: 'cf-dep-1',
            latest_stage: { name: 'deploy', status: 'failure' },
            deployment_trigger: { metadata: { branch: 'main' } },
            created_on: '2026-01-01T00:00:00Z',
          },
        }],
      }],
    },
    redeploy_railway_service: {
      env: { RAILWAY_TOKEN: 'test-railway-token', RAILWAY_PROJECT_ID: 'proj-1', RAILWAY_ENVIRONMENT_ID: 'env-1' },
      responses: [{
        data: {
          environment: {
            name: 'production',
            serviceInstances: { edges: [{ node: { serviceId: 'svc-1', serviceName: 'portal-server', latestDeployment: { id: 'dep-1', status: 'SUCCESS', createdAt: '2026-01-01T00:00:00Z' } } }] },
          },
        },
      }],
    },
    restart_railway_service: {
      env: { RAILWAY_TOKEN: 'test-railway-token', RAILWAY_PROJECT_ID: 'proj-1', RAILWAY_ENVIRONMENT_ID: 'env-1' },
      responses: [{
        data: {
          environment: {
            name: 'production',
            serviceInstances: { edges: [{ node: { serviceId: 'svc-1', serviceName: 'portal-server', latestDeployment: { id: 'dep-1', status: 'SUCCESS', createdAt: '2026-01-01T00:00:00Z' } } }] },
          },
        },
      }],
    },
    set_railway_gate: {
      env: { RAILWAY_TOKEN: 'test-railway-token', RAILWAY_PROJECT_ID: 'proj-1', RAILWAY_ENVIRONMENT_ID: 'env-1', RAILWAY_SERVICE_ID: 'svc-1' },
      responses: [
        {
          data: {
            environment: {
              name: 'production',
              serviceInstances: { edges: [{ node: { serviceId: 'svc-1', serviceName: 'waves-customer-portal', latestDeployment: { id: 'dep-1', status: 'SUCCESS', createdAt: '2026-01-01T00:00:00Z' } } }] },
            },
          },
        },
        { data: { variables: { GATE_STAMPED_ZERO_FREE: 'false' } } },
      ],
    },
    set_growthbook_feature_environment: {
      env: { GROWTHBOOK_API_KEY: 'test-growthbook-key' },
      responses: [{
        feature: {
          id: 'synthetic-flag', archived: false, valueType: 'boolean', defaultValue: 'false',
          dateUpdated: '2026-01-01T00:00:00Z',
          environments: { production: { enabled: false, defaultValue: 'false', rules: [] } },
        },
      }],
    },
    rerun_failed_github_checks: {
      env: { GITHUB_TOKEN: 'test-github-token' },
      // Third response is the /actions/runs?head_sha=… list the executor now
      // resolves the failed check into a rerunnable WORKFLOW-RUN id from
      // (codex r3 P1 on #5275 — a check-run id is not a workflow-run id).
      responses: [
        GITHUB_PR_FIXTURE,
        { check_runs: [{ name: 'tests', status: 'completed', conclusion: 'failure', id: 111, app: { slug: 'github-actions' } }] },
        { workflow_runs: [{ id: 999888, name: 'CI', status: 'completed', conclusion: 'failure' }] },
      ],
    },
    add_github_pr_label: { env: { GITHUB_TOKEN: 'test-github-token' }, responses: [GITHUB_PR_FIXTURE, [{ name: 'needs-review' }]] },
    request_codex_review: { env: { GITHUB_TOKEN: 'test-github-token' }, responses: [GITHUB_PR_FIXTURE] },
    submit_gsc_sitemap: { env: { GOOGLE_SERVICE_ACCOUNT_JSON: '{"type":"service_account"}' }, responses: [] },
  };

  test('harness sanity: the recording db actually records mutations', async () => {
    const { db, mutations } = makeRecordingDb();
    await db('sanity_table').insert({ a: 1 });
    expect(mutations).toEqual([expect.objectContaining({ table: 'sanity_table', op: 'insert' })]);
  });

  test('recording mock captures raw SQL writes, in and out of a transaction, and no raw read', async () => {
    const { db, mutations } = makeRecordingDb({});
    const writes = [
      'UPDATE customers SET name = ?', '\n  update "customers" c\n set name = 1', 'INSERT INTO notes (a) VALUES (1)',
      'DELETE FROM notes', 'WITH gone AS (DELETE FROM notes RETURNING id) SELECT * FROM gone',
    ];
    db.raw(writes[0]);
    await db.transaction(async (trx) => writes.slice(1).forEach((sql) => trx.raw(sql)));
    expect(mutations.map((m) => m.args[0])).toEqual(writes);
    for (const sql of ['SELECT 1 FROM notes FOR UPDATE', 'SELECT pg_advisory_xact_lock(1)', 'updated_at DESC', "coalesce(updated_at, now())"]) db.raw(sql);
    expect(mutations).toHaveLength(writes.length);
  });

  test('every WRITE_TWO_STEP tool is exercised by this behavioral contract', () => {
    expect(UNCONFIRMED_CALLS.map(c => c[2]).sort()).toEqual([...WRITE_TWO_STEP].sort());
  });

  // Every row is padded to the 5-arg shape: jest-each treats a trailing
  // declared parameter with no row value as a done() callback.
  test.each(UNCONFIRMED_CALLS.map((row) => (row.length === 5 ? row : [...row, null])))('%s %s: unconfirmed %s reaches the gate, returns a preview, mutates nothing', async (mod, exec, toolName, input, extraSeed) => {
    const { db, mutations } = makeRecordingDb({ ...SEED, ...(extraSeed || {}) });
    dbMock.mockImplementation(db);
    dbMock.raw.mockImplementation(db.raw);
    dbMock.transaction.mockImplementation(db.transaction);
    dbMock.schema = db.schema;
    const executor = require(path.join(TOOLS_DIR, mod))[exec];
    // This recorder has no pricing_config rows. Live sync success is a
    // controlled prerequisite here; the real-DB estimate suite tests outages.
    const pricingSync = toolName === 'save_customer_estimate'
      ? jest.spyOn(require('../services/pricing-engine'), 'syncConstantsFromDB').mockResolvedValue(true) : null;
    const linked = [{ id: STOPS[0].id, service: 'Pest', start: '09:00' }, { id: STOPS[1].id, service: 'Lawn', start: '10:00' }];
    const linkedMoves = toolName === 'change_linked_visits' ? [
      jest.spyOn(require('../services/linked-visits-move'), 'moveOffer').mockResolvedValue({ stamp: 'shown', day: '2099-05-31', jobs: linked }),
      jest.spyOn(require('../services/linked-visits-move'), 'planTogether').mockResolvedValue(linked.map((job) => ({ job, window: { start: job.start } }))),
      jest.spyOn(require('../services/rebooker'), 'previewMoveConflicts').mockResolvedValue([]),
    ] : [];
    const closeoutStatus = toolName === 'repair_closeout'
      ? jest.spyOn(require('../services/closeout-status'), 'getCloseoutStatus').mockResolvedValue({
        found: true, packet: null, visit: { customerId: 'cust-1', technicianId: 'tech-1' },
        record: { id: 'rec-closeout' },
        reportRecordId: 'rec-closeout',
        summary: { closedOut: false },
        facts: {
          completion: { state: 'done', reason: 'record_completed' },
          report: { state: 'pending', reason: 'no_report_artifact', posture: 'internal_only' },
          reportDelivery: { state: 'not_required', reason: 'frozen_posture_internal_only' },
        },
      }) : null;
    const invoiceActionSpies = toolName === 'send_invoice'
      ? [
        jest.spyOn(require('../services/collections/collection-hold'), 'customerHasActiveMessagingHoldChecked').mockResolvedValue(false),
        jest.spyOn(require('../routes/admin-invoices'), 'getInvoiceDeliveryRecipients')
          .mockResolvedValue({ customerName: 'Pat Tester', primaryContact: { phone: '9415550100' }, emailRecipient: { email: 'pat@example.com' } }),
        // The invoice text as sendViaSMS renders it (the real renderer needs the template tables).
        jest.spyOn(require('../services/invoice'), 'renderInvoiceSmsBody').mockResolvedValue({ body: 'Hi Pat, your invoice is ready: [pay link]', renderedTemplateKey: 'invoice_sent' }),
        // The effects plan's own reads (invoice-action-effects.js) answer "nothing else happens" on this generic stand-in.
        jest.spyOn(require('../services/invoice-payer-ownership'), 'invoicePayerOwnership').mockResolvedValue(null),
        jest.spyOn(require('../services/invoice-followups'), 'planFollowupSequence').mockResolvedValue({ arms: false, state: 'not_schedulable', cadence: [3, 7, 14, 30] }),
        jest.spyOn(require('../services/lead-estimate-link'), 'invoiceSentConversionTargets').mockResolvedValue({ leadIds: [] }),
      ] : [];
    const recordPaymentSpies = toolName === 'record_payment'
      ? [
        jest.spyOn(require('../services/open-balance'), 'rowIsSelfPayDue').mockResolvedValue(true),
        jest.spyOn(require('../services/invoice-prepay'), 'resolveInvoiceTermId').mockResolvedValue(null),
        jest.spyOn(require('../services/invoice-issued-closeout'), 'issuedCloseoutTarget').mockResolvedValue(null),
      ] : [];
    const payoutSpies = ['send_payout', 'cancel_payout'].includes(toolName)
      ? [
        jest.spyOn(require('../services/stripe-banking'), 'getBalance').mockResolvedValue({ total_available: 100, total_instant_available: 0, next_payout: null }),
        jest.spyOn(require('../services/stripe-banking'), 'listPendingPayouts').mockResolvedValue({ payouts: [{ id: 'po_synthetic', amount: 50, arrival_date: null }] }),
      ] : [];
    // unvoid_invoice's setup-fee / dues provenance reads filter by column (a LIKE on invoices.notes), which this recorder does not
    // model; its own cases run against the real function in invoice-bar-expected-version.test.js.
    const unvoidObligation = toolName === 'unvoid_invoice'
      ? jest.spyOn(require('../services/invoice'), '_unvoidObligationReason').mockResolvedValue(null) : null;
    const reminderPlanSpies = ['pause_invoice_reminders', 'resume_invoice_reminders', 'stop_invoice_reminders', 'send_invoice_reminder_now', 'schedule_invoice_send', 'create_payment_plan', 'cancel_payment_plan'].includes(toolName)
      ? [
        jest.spyOn(require('../services/invoice-payer-ownership'), 'invoicePayerOwnership').mockResolvedValue(null),
        jest.spyOn(require('../routes/admin-invoices'), 'getInvoiceDeliveryRecipients')
          .mockResolvedValue({ customerName: 'Pat Tester', primaryContact: { phone: '9415550100' }, emailRecipient: { email: 'pat@example.com' } }),
        jest.spyOn(require('../services/customer-dunning/wiring'), 'customerScheduleSummary').mockResolvedValue(null),
        jest.spyOn(require('../services/customer-dunning/wiring'), 'customerScheduleSummaryForInvoice').mockResolvedValue(null),
        jest.spyOn(require('../services/messaging/send-window'), 'isWithinSendWindowET').mockReturnValue(true),
        jest.spyOn(require('../services/collections/collection-hold'), 'customerHasActiveMessagingHoldChecked').mockResolvedValue(false),
        jest.spyOn(require('../services/customer-credit'), 'autoApplyWouldApply').mockResolvedValue(false),
        jest.spyOn(require('../routes/admin-sms-templates'), 'getTemplate').mockResolvedValue('Hi Pat, a reminder about your invoice: [pay link]'),
        jest.spyOn(require('../services/billing-email-sender'), 'operatorEmailRecipient').mockResolvedValue({ recipient: { name: 'Pat Tester', email: 'pat@example.com' }, to: 'pat@example.com' }),
        jest.spyOn(require('../services/email-template-library'), 'loadTemplateByKey').mockResolvedValue({ template: { template_key: 'invoice.followup_3_day', name: 'Reminder' }, activeVersion: { id: 'v1' } }),
        jest.spyOn(require('../services/email-template-library'), 'templateContentHash').mockReturnValue('hash-1'),
        jest.spyOn(require('../services/email-template-library'), 'renderTemplate').mockReturnValue({ subject: 'A reminder about your invoice', text: 'Hi Pat, a reminder about your invoice.' }),
      ] : [];
    // create_invoice's totals come from the invoice service's mirror of create() and its payer lookup; both are covered by
    // their own suites, so this recorder (no tax or payer tables) answers a residential self-pay customer.
    const createInvoiceSpies = toolName === 'charge_saved_card'
      // The quote reads Stripe for the card's funding; the total itself is covered by its own suites.
      ? [jest.spyOn(require('../services/stripe'), 'quoteInvoiceSavedCardCharge').mockResolvedValue({ base: 129, surcharge: 0, total: 129, projectedCreditApplied: 0, coveredByCredit: false })]
      : toolName === 'create_invoice' ? [
        jest.spyOn(require('../services/invoice'), 'previewInvoiceTotals').mockResolvedValue({ subtotal: 85, tax_rate: 0, tax_amount: 0, total: 85 }),
        jest.spyOn(require('../services/payer'), 'resolveForInvoice').mockResolvedValue({ payerId: null }),
      ] : [];
    // switch_visit_to_annual_prepay prices through the Schedule switch's own preview (schedule-prepay-switch.test.js);
    // this recorder has no series, so the preview answers an eligible year.
    const completeVisitSpies = toolName === 'complete_visit'
      ? [
        jest.spyOn(require('../services/pest-recap'), 'buildRecapContext').mockResolvedValue({
          ok: true, eligible: true, products: [{ id: 'prod-1', name: 'Fixture Spray', formulation: 'SC' }], existingRecord: null,
          service: { id: input.appointment_id, customerId: 'cust-1', customerName: 'Pat Tester', serviceType: 'Quarterly Pest Control', isRecurring: true, hasPhone: true },
        }),
        jest.spyOn(require('../services/pest-recap'), 'resolveEligibility').mockResolvedValue({ ok: true, profile: { category: 'pest_control', serviceKey: 'pest_general_quarterly', companions: [] } }),
        jest.spyOn(require('../services/pest-recap'), 'serviceHasLinkedProject').mockResolvedValue(false),
        jest.spyOn(require('../services/closeout-bill-preview'), 'previewCloseoutBill').mockResolvedValue({ found: true, prediction: 'confident', will_invoice: false, reason: 'covered by monthly dues' }),
      ] : [];
    const prepaySwitchPreview = toolName === 'switch_visit_to_annual_prepay'
      ? jest.spyOn(require('../routes/admin-schedule'), 'computeAnnualPrepayPreview').mockResolvedValue({
        eligible: true, annualBase: 600, discountLabel: '10%', supersedes: [], setupFee: null,
        mintPayload: { amount: 540, visitCount: 4, coverageCadence: 'quarterly', serviceType: 'Quarterly Pest Control', termStart: '2099-02-03' },
      }) : null;
    // book_plan_visits plans its dates, prices the visit and judges the plan sync through the Schedule create's own helpers,
    // each covered by its own suite; this stand-in recorder answers a clean quarterly plan with no billing change.
    const bookPlanSpies = toolName === 'book_plan_visits'
      ? [
        jest.spyOn(require('../routes/admin-schedule'), 'planCreateSeriesDates').mockImplementation(async (_conn, opts) => {
          opts.plannedChildDates.push('2099-06-02', '2099-09-02', '2099-12-02');
          return { plannedCount: 4, rOpts: {}, shiftDir: 'forward', skipWeekendsEffective: false, seriesBlackoutDates: null, shortfallWarning: null };
        }),
        jest.spyOn(require('../routes/admin-schedule'), 'buildAppointmentPricing')
          .mockResolvedValue({ finalPrice: 89, primaryBase: 89, primaryDiscount: null, appointmentDiscount: null, addonLines: [] }),
        jest.spyOn(require('../services/recurring-appointment-seeder'), 'findActiveRecurringSeries').mockResolvedValue([]),
        jest.spyOn(require('../services/self-booking-plan-sync'), 'bookingWouldChangeCustomerPlan').mockResolvedValue({ writes: false, reason: 'no_change' }),
        jest.spyOn(require('../services/service-library'), 'retiredServicesNotHeldBy').mockResolvedValue([]),
        // The prepay-term refresh selection, the direct rodent setup resolver and the per-date overlap probe have their own suites.
        jest.spyOn(require('../services/annual-prepay-renewals'), 'refreshableTermsForCustomer').mockResolvedValue([]),
        jest.spyOn(require('../services/secure-appointment-plans'), 'directRodentSetupForRow').mockResolvedValue(0),
        jest.spyOn(require('../services/inspection-credit'), 'projectRedeemableOfferAmount').mockResolvedValue(0),
        jest.spyOn(require('../services/scheduling/window-rules'), 'probeSlotOverlap').mockResolvedValue([]),
      ] : [];
    // quick_move: the sheet's options read answers one open time and its target check finds no overlap; no linked visit; a commit call fails the row.
    const quickMoveSpies = toolName === 'quick_move'
      ? [
        jest.spyOn(require('../routes/admin-dispatch'), 'quickMoveReply').mockImplementation(async (handler) => {
          if (handler !== 'options') throw new Error('quick_move preview ran the commit handler');
          return { status: 200, json: { ok: true, service: { hasPhone: true }, sameDay: [], days: [], extraReasonsEnabled: true } };
        }),
        jest.spyOn(require('../services/rain-out'), 'checkTarget').mockResolvedValue({ ok: true, conflicts: [], routeConflicts: [] }),
        jest.spyOn(require('../services/intelligence-bar/series-move'), 'linkedVisitRefusal').mockResolvedValue(null),
        jest.spyOn(require('../services/rebooker'), 'previewMoveConflicts').mockResolvedValue([]),
      ] : [];
    const addServiceSpies = toolName === 'add_visit_service'
      ? [
        jest.spyOn(require('../routes/admin-schedule'), 'previewVisitDetails').mockResolvedValue({ status: 200, json: { total: 215, legacyGrossUnknown: false, addons: [{ submittedAddonId: null, serviceName: 'Nest Removal', price: 95 }] } }),
        jest.spyOn(require('../routes/admin-schedule'), 'updateVisitDetails').mockImplementation(async () => { throw new Error('add_visit_service preview ran the save'); }),
        jest.spyOn(require('../routes/admin-schedule'), 'findBillingCoveredVisits').mockResolvedValue(new Map()),
        jest.spyOn(require('../routes/admin-schedule'), 'findEstimateScopedCommitment').mockResolvedValue(null),
        jest.spyOn(require('../routes/admin-schedule'), 'findCompletingCardRequestVisitId').mockResolvedValue(null),
        jest.spyOn(require('../services/staged-service-completion'), 'findActiveCompletionVisits').mockResolvedValue(new Set()),
        jest.spyOn(require('../services/annual-prepay-renewals'), 'refreshableTermsForCustomer').mockResolvedValue([]),
        jest.spyOn(require('../services/payer'), 'resolveForInvoice').mockResolvedValue({ payerId: null }),
        jest.spyOn(require('../services/intelligence-bar/earlier-bills'), 'findEarlierBills').mockResolvedValue([]),
        jest.spyOn(require('../services/closeout-bill-preview'), 'previewCloseoutBill').mockResolvedValue({ will_invoice: true }),
        jest.spyOn(require('../services/service-library'), 'retiredServicesNotHeldBy').mockResolvedValue([]),
        jest.spyOn(require('../services/service-completion-profiles'), 'resolveCompletionProfileForScheduledService').mockResolvedValue({ requiresProject: false, serviceKey: null }),
      ] : [];
    const repriceCoverage = toolName === 'reprice_future_visits'
      ? jest.spyOn(require('../routes/admin-schedule'), 'findBillingCoveredVisits').mockResolvedValue(new Map()) : null;
    // accept_estimate's card is the accept run as a dry run (rolled back in its
    // own transaction); the page handler's own run is covered by
    // estimate-manual-acceptance-effects.test.js. Here the tool itself must
    // write nothing, so the dry run answers a canned effect list.
    const acceptDryRun = toolName === 'accept_estimate'
      ? jest.spyOn(require('../routes/admin-estimates'), 'markEstimateAcceptedAsStaff').mockResolvedValue({
        status: 200,
        json: {
          success: true, dryRun: true, alreadyAccepted: false,
          effects: [
            { kind: 'estimate', action: 'mark_accepted', from_status: 'sent', locks_price: true },
            { kind: 'post_commit', plan: [{ step: 'lead_won' }] },
          ],
        },
      }) : null;
    // send_estimate's card is the estimate page's own send preview, run through the route handler; here the
    // tool itself must send and write nothing, so the preview answers a canned message.
    const sendEstimatePreview = toolName === 'send_estimate'
      ? jest.spyOn(require('../routes/admin-estimates'), 'estimateSendPreviewForBar').mockResolvedValue({
        status: 200,
        json: {
          id: '00000000-0000-0000-0000-00000000e101', status: 'draft', editVersion: 'edit-v1', messageVersion: 'msg-v1',
          customerName: 'Send Fixture', customerPhone: '+19415550177', customerEmail: 'send@example.com', address: '1 Fixture Way',
          smsBlockReason: null, uncertainAttempt: false, messages: { sms: 'Your estimate is ready.', email: { provider: 'sendgrid', subject: 'Your estimate', text: 'Ready.' } },
        },
      }) : null;
    const sendEstimateSend = toolName === 'send_estimate'
      ? jest.spyOn(require('../routes/admin-estimates'), 'sendEstimateFromBar').mockResolvedValue({ status: 200, json: { success: true, sent: true } }) : null;
    const receiptResolvers = toolName === 'resend_receipt'
      ? [
        jest.spyOn(require('../services/invoice-email'), 'resolveReceiptEmailRecipient')
          .mockResolvedValue({ ok: true, recipient: { email: 'pat@example.com' }, customer: { id: 'cust-1', phone: '9415550100' } }),
        jest.spyOn(require('../services/invoice'), 'receiptAmountFor').mockResolvedValue('129.00'),
      ] : [];
    // The channel preflight reads the SMS template table and the messaging validators (their own
    // paths are covered by autopay-setup-link.test.js); this recorder has neither, so it answers
    // "deliverable". Eligibility and the saved-card finder stay real, on the seeded rows.
    const autopayPreflight = toolName === 'send_autopay_setup_link'
      ? jest.spyOn(require('../services/autopay-setup-link'), 'autopayDeliveryPreflight').mockResolvedValue({ ok: true }) : null;
    const gateBlackoutSpy = toolName === 'set_railway_gate'
      ? jest.spyOn(require('../services/gate-list'), 'activeRestartBlackoutWindow').mockReturnValue(null) : null;
    // Outside-write previews call a real third-party API (fetch), never the
    // DB — install this row's token env vars + a fetch mock that answers its
    // calls in order, and restore both afterward so nothing leaks to the
    // next row (or to another suite requiring the same cached module).
    // staff_login reads the employment dates from a transaction that is rolled back (covered on real Postgres).
    const employmentDates = toolName === 'staff_login'
      ? jest.spyOn(require('../services/technician-employment-periods'), 'previewEmploymentPeriods').mockResolvedValue({ latest: { started_on: '2026-12-24' } }) : null;
    const cartReaders = ['price_store_order', 'buy_store_order'].includes(toolName)
      ? [
        jest.spyOn(require('../services/procurement/tech-cart'), 'officeCartOrdersLive').mockReturnValue(true),
        jest.spyOn(require('../services/procurement/order-cart'), 'buildOrderCart').mockResolvedValue({ lines: [{ requestId: 'r1', name: 'Sample Product', amountText: '2 jugs', quantity: 2, costCents: 5000, plusShipping: false, store: { id: 's1', name: 'Sample Supply' } }] }),
        jest.spyOn(require('../services/procurement/tech-cart'), 'readOfficeOrders').mockResolvedValue({ mac: null, orderStores: ['s1'], pickup: null, sent: [],
          quotes: toolName === 'buy_store_order' ? { s1: { id: 'q1', state: 'ready', totalCents: 5350, short: [], branchId: null } } : {} }),
      ] : [];
    const blogPreview = toolName === 'publish_blog_post'
      ? jest.spyOn(require('../services/content-astro/github-client'), 'getPr').mockResolvedValue({ number: 7, state: 'open', head: { sha: 'abc' } }) : null;
    const socialReady = toolName === 'post_to_social'
      ? jest.spyOn(require('../services/social-media'), 'assertSocialPublishingReady').mockResolvedValue({ ready: true }) : null;
    const dedupeReaders = toolName === 'delete_duplicate_customer'
      ? [
        jest.spyOn(require('../services/customer-dedupe'), 'loserAutoBlockers').mockResolvedValue([]),
        jest.spyOn(require('../services/customer-dedupe'), 'previewMergeEffects').mockResolvedValue({ moving: { total_rows: 0 } }),
        jest.spyOn(require('../services/customer-dedupe'), 'nonFkMergeRewrites').mockResolvedValue({}),
        jest.spyOn(require('../services/customer-dedupe'), 'duplicateWinnerFor').mockResolvedValue({ winnerId: '00000000-0000-0000-0000-00000000e002', eligible: true, code: 'eligible', reason: null, candidate: {} }),
      ] : [];
    if (toolName === 'delete_duplicate_customer') {
      // The field check reads the customers columns and the self-reference
      // scan reads the constraint list from information_schema.
      require('../services/customer-empty-loser')._resetCaches();
      const recordingRaw = dbMock.raw.getMockImplementation();
      dbMock.raw.mockImplementation((sql, ...rest) => {
        if (String(sql).includes('is_generated')) return Promise.resolve({ rows: ['id', 'first_name', 'last_name', 'phone', 'email', 'deleted_at'].map((column_name) => ({ column_name, column_default: null, is_generated: 'NEVER' })) });
        if (String(sql).includes('constraint_type')) return Promise.resolve({ rows: [] });
        return recordingRaw(sql, ...rest);
      });
    }
    const outsideFixture = OUTSIDE_WRITE_FIXTURES[toolName];
    const savedEnv = {};
    const savedFetch = global.fetch;
    if (outsideFixture) {
      for (const [key, value] of Object.entries(outsideFixture.env)) {
        savedEnv[key] = process.env[key];
        process.env[key] = value;
      }
      const fetchMock = jest.fn();
      for (const body of outsideFixture.responses) fetchMock.mockResolvedValueOnce(outsideWriteFetchResponse(body));
      global.fetch = fetchMock;
    }
    let result;
    // propose_admin_edit and the family link tools are owner login only (FULL_ACCESS_TWO_STEP_TOOL_NAMES).
    const ownerContext = ['message_office', 'add_customer', 'book_visit', 'change_my_cart', 'order_my_cart', 'cancel_my_visit', 'change_visit_price', 'take_visit_payment'].includes(toolName)
      ? { techRole: 'technician', techId: 'tech-1' }
      : toolName === 'propose_admin_edit'
      ? { fullAccess: true, isAdmin: true, staffAuthorization: 'Bearer synthetic-owner-token-0000' }
      : ['link_customer_family', 'unlink_customer_family', 'save_field_dev_note', 'draft_staff_document', 'issue_staff_document', 'remember_customer_decision', 'set_learned_price', 'refund_payment', 'charge_saved_card', 'apply_account_credit', 'change_invoice_amounts', 'send_payout', 'cancel_payout', 'staff_login', 'price_store_order', 'buy_store_order', 'hold_newsletter', 'open_blog_preview', 'publish_blog_post', 'post_to_social', 'unschedule_social_post'].includes(toolName) ? { fullAccess: true, isAdmin: true } : undefined;
    // book_visit asks the app's own routes for the service list, the price and the time check.
    const fromCart = { products: [{ id: 'prod-1', name: 'Fixture Product', orderSize: { key: 'k', label: '78 fl oz' } }], lines: toolName === 'order_my_cart' ? [{ requestId: 'req-1', name: 'Fixture Product', store: { id: 'st-1', name: 'Fixture Store' } }] : [] };
    const appAnswers = /_my_cart$/.test(toolName) ? jest.spyOn(global, 'fetch').mockImplementation(async () => ({ ok: true, status: 200, json: async () => fromCart }))
      : toolName === 'book_visit' ? jest.spyOn(global, 'fetch').mockImplementation(async (url) => ({ ok: true, status: 200,
      json: async () => (/services-dropdown/.test(url) ? { groups: [{ items: [{ id: 'svc-1', name: 'Fixture Service', duration: 60 }] }] } : { price: 120, place: {}, results: [{ conflicts: [] }] }) })) : toolName === 'cancel_my_visit' ? jest.spyOn(global, 'fetch').mockImplementation(async () => ({ ok: true, status: 200, json: async () => ({ feeApplies: false }) })) : null;
    const techBills = toolName === 'take_visit_payment' ? jest.spyOn(require('../services/payer-linkage'), 'loadLivePayerLinkage')
      .mockResolvedValue({ failed: false, payerInvoiceIds: new Set() }) : null;
    try { result = await executor(toolName, input, ownerContext, { staffAuthorization: 'Bearer synthetic-token' }); } finally {
      appAnswers?.mockRestore();
      techBills?.mockRestore();
      pricingSync?.mockRestore();
      employmentDates?.mockRestore();
      cartReaders.forEach((spy) => spy.mockRestore());
      blogPreview?.mockRestore();
      socialReady?.mockRestore();
      closeoutStatus?.mockRestore();
      linkedMoves.forEach((spy) => spy.mockRestore());
      receiptResolvers.forEach((spy) => spy.mockRestore());
      autopayPreflight?.mockRestore();
      gateBlackoutSpy?.mockRestore();
      invoiceActionSpies.forEach((spy) => spy.mockRestore());
      reminderPlanSpies.forEach((spy) => spy.mockRestore());
      recordPaymentSpies.forEach((spy) => spy.mockRestore());
      payoutSpies.forEach((spy) => spy.mockRestore());
      unvoidObligation?.mockRestore();
      createInvoiceSpies.forEach((spy) => spy.mockRestore());
      dedupeReaders.forEach((spy) => spy.mockRestore());
      repriceCoverage?.mockRestore();
      bookPlanSpies.forEach((spy) => spy.mockRestore());
      addServiceSpies.forEach((spy) => spy.mockRestore());
      quickMoveSpies.forEach((spy) => spy.mockRestore());
      prepaySwitchPreview?.mockRestore();
      completeVisitSpies.forEach((spy) => spy.mockRestore());
      acceptDryRun?.mockRestore();
      sendEstimatePreview?.mockRestore();
      expect(sendEstimateSend?.mock.calls || []).toEqual([]);
      sendEstimateSend?.mockRestore();
      if (outsideFixture) {
        for (const [key, value] of Object.entries(savedEnv)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        global.fetch = savedFetch;
      }
    }

    // The executor must have reached its confirmation gate — not an error or
    // "not found" early return — and answered with a preview/proposal.
    expect(result?.error).toBeUndefined();
    expect(result?.preview === true || result?.proposal === true).toBe(true);
    expect(result?.success).not.toBe(true);
    expect(mutations).toEqual([]);
  });
});

describe('endpoint-write classification matches the route guard', () => {
  test('CONFIRMED_ENDPOINT_WRITES equals CONFIRMED_ACTION_TOOL_NAMES in admin-intelligence-bar.js', () => {
    const route = require('../routes/admin-intelligence-bar');
    expect(route.CONFIRMED_ACTION_TOOL_NAMES).toBeInstanceOf(Set);
    expect([...route.CONFIRMED_ACTION_TOOL_NAMES].sort())
      .toEqual([...CONFIRMED_ENDPOINT_WRITES].sort());
  });
});

describe('operational write-gates module mirrors this policy snapshot', () => {
  // services/intelligence-bar/write-gates.js drives the runtime interception
  // for issue #1568 — it must never drift from the classifications here.
  const gates = require('../services/intelligence-bar/write-gates');

  test('WRITE_TWO_STEP_TOOL_NAMES matches', () => {
    expect([...gates.WRITE_TWO_STEP_TOOL_NAMES].sort()).toEqual([...WRITE_TWO_STEP].sort());
  });

  test('LEGACY_BARE_WRITE_TOOL_NAMES matches the live legacy list', () => {
    expect([...gates.LEGACY_BARE_WRITE_TOOL_NAMES].sort()).toEqual([...LEGACY_BARE_WRITES].sort());
  });

  test('UI_GATED_WRITE_TOOL_NAMES is exactly two-step + legacy', () => {
    expect([...gates.UI_GATED_WRITE_TOOL_NAMES].sort())
      .toEqual([...WRITE_TWO_STEP, ...LEGACY_BARE_WRITES].sort());
  });

  test('CONFIRMED_ENDPOINT_WRITE_TOOL_NAMES matches', () => {
    expect([...gates.CONFIRMED_ENDPOINT_WRITE_TOOL_NAMES].sort())
      .toEqual([...CONFIRMED_ENDPOINT_WRITES].sort());
  });
});

// ─── ENDPOINT-WRITE EXECUTOR GUARDS ─────────────────────────────
// The route blocks CONFIRMED_ENDPOINT writes in the /query loop and gates
// /execute — but the executors must ALSO refuse on their own, so a future
// second caller (a new context wiring, an ops script) can't inherit a bare
// money-mover. context.confirmed is server-derived: /execute attaches it
// after its own confirmed + idempotency + admin checks.

describe('confirmed-endpoint writes are inert without server-derived context.confirmed', () => {
  const dbMock = require('../models/db');

  const ENDPOINT_CALLS = [
    ['banking-tools', 'executeBankingTool', 'request_instant_payout', { amount: 50 }, { isAdmin: true }],
    ['banking-tools', 'executeBankingTool', 'request_standard_payout', { amount: 50 }, { isAdmin: true }],
    ['banking-tools', 'executeBankingTool', 'cancel_pending_payout', { payout_id: 'po_test_synthetic' }, { isAdmin: true }],
    ['seo-tools', 'executeSeoTool', 'approve_seo_action', { action_id: '00000000-0000-0000-0000-000000000001' }, { isAdmin: true }],
    ['seo-tools', 'executeSeoTool', 'run_seo_pipeline', {}, { isAdmin: true }],
  ];

  test('every CONFIRMED_ENDPOINT write is exercised by this guard contract', () => {
    expect(ENDPOINT_CALLS.map(c => c[2]).sort()).toEqual([...CONFIRMED_ENDPOINT_WRITES].sort());
  });

  test.each(ENDPOINT_CALLS)('%s %s: %s without context.confirmed refuses and mutates nothing', async (mod, exec, toolName, input, context) => {
    const { db, mutations } = makeRecordingDb();
    dbMock.mockImplementation(db);
    dbMock.raw.mockImplementation(db.raw);
    dbMock.transaction.mockImplementation(db.transaction);
    dbMock.schema = db.schema;
    const executor = require(path.join(TOOLS_DIR, mod))[exec];
    const result = await executor(toolName, input, context);

    expect(String(result?.error || '')).toMatch(/confirmation/i);
    expect(mutations).toEqual([]);
  });
});

// ─── READ-CLASSIFIED TOOLS MUST NOT WRITE ───────────────────────
// get_integration_token_health is READ_ONLY; its service getAll() used to
// prune token_credentials on every call (deletes inside a read — the one
// classification mismatch of the 2026-07-19 audit). Pruning now lives in
// checkAll()/pruneStaleCredentials(); this pins getAll() pure.

describe('token-health getAll is side-effect free (backs the READ_ONLY classification)', () => {
  const dbMock = require('../models/db');

  test('getAll returns rows and performs zero mutations', async () => {
    const { db, mutations } = makeRecordingDb({
      token_credentials: [{ id: 'tc-1', platform: 'stripe', status: 'healthy', last_verified_at: null }],
    });
    dbMock.mockImplementation(db);
    dbMock.raw.mockImplementation(db.raw);

    const tokenHealth = require('../services/token-health');
    const rows = await tokenHealth.getAll();

    // A non-empty result proves we exercised the real read path, not the
    // catch-and-return-[] fallback.
    expect(Array.isArray(rows)).toBe(true);
    expect(rows).toHaveLength(1);
    expect(mutations).toEqual([]);
  });
});

// ─── EXECUTE-SMOKE SAFETY ───────────────────────────────────────
// The contract-test registry derives sideEffects from write-gates.js, so a
// bare write can never be smoke-executed by omission (the pre-2026-07-19
// state: zero IB tools carried the flag and smoke ran them all).

describe('contract-test registry flags gated bare writes as sideEffects', () => {
  test('legacy + confirmed-endpoint writes and explicit side-effect metadata stay excluded from live smoke', async () => {
    const { discover } = require('../contract-tests/registry');
    const records = await discover();
    const ib = new Map(records.filter(r => r.surface === 'intelligence-bar').map(r => [r.name, r]));

    const wrongly_smokable = [...LEGACY_BARE_WRITES, ...CONFIRMED_ENDPOINT_WRITES]
      .filter(name => ib.get(name)?.sideEffects !== true);
    expect(wrongly_smokable).toEqual([]);

    // Existing pure previews remain smokable. The optional address writer
    // explicitly opts out of live smoke; its preview is exercised above. So does
    // resend_receipt (_sideEffects): its confirmed run emails/texts the customer.
    const explicitlySkipped = WRITE_TWO_STEP.filter(name => ib.get(name)?.sideEffects === true);
    // send_invoice (_sideEffects): its confirmed run texts/emails the customer. record_payment (_sideEffects): its
    // confirmed run settles an invoice (it sends no receipt).
    // propose_admin_edit (_sideEffects): its confirmed run replays a PUT or PATCH to a reviewed admin endpoint.
    // void_invoice (_sideEffects): its confirmed run voids an invoice (live smoke must not).
    // refund_payment (_sideEffects): its confirmed run refunds a payment (live smoke must not).
    // charge_saved_card (_sideEffects): its confirmed run charges a saved card (live smoke must not).
    // apply_account_credit (_sideEffects): its confirmed run uses a customer's credit (live smoke must not).
    // change_invoice_amounts (_sideEffects): its confirmed run rewrites an invoice's lines and total (live smoke must not).
    // send_payout and cancel_payout (_sideEffects): their confirmed runs move or stop real money (live smoke must not).
    // staff_login (_sideEffects): its confirmed run changes who can sign in (live smoke must not).
    // price_store_order and buy_store_order (_sideEffects): their confirmed runs reach a real store and spend money (live smoke must not).
    // hold_newsletter (_sideEffects): its confirmed run stops a real newsletter (live smoke must not).
    // open_blog_preview and publish_blog_post (_sideEffects): their confirmed runs reach the website's repository (live smoke must not).
    // post_to_social (_sideEffects): its confirmed run posts publicly (live smoke must not).
    // unschedule_social_post (_sideEffects): its confirmed run stops a real post (live smoke must not).
    // switch_visit_to_annual_prepay (_sideEffects): its confirmed run voids the per-application draft and mints a prepay invoice.
    // schedule_sms (_sideEffects): its confirmed run queues a customer text (live smoke must not).
    // complete_visit (_sideEffects): its confirmed run completes a visit, texts the customer and can bill.
    // enter_expense (_sideEffects): its confirmed run writes the books (live smoke must not).
    // place_call (_sideEffects): its confirmed run rings phones (live smoke must not).
    // send_contract (_sideEffects): its confirmed run emails or texts the customer (live smoke must not).
    // new_contract (_sideEffects): its confirmed run makes a document and sends it (live smoke must not).
    // label_visit_photo (_sideEffects): its confirmed run changes a real photo's label.
    // split_visit (_sideEffects): its confirmed run separates a real stop for good.
    // add_visit_service (_sideEffects): its confirmed run raises what a real visit bills.
    // mark_en_route (_sideEffects): its confirmed run messages a customer (live smoke must not).
    // The invoice edit cards (_sideEffects): their confirmed runs edit (title, notes, due date), archive, unarchive or unvoid an invoice.
    // create_invoice (_sideEffects): its confirmed run creates a draft invoice (live smoke must not).
    // compose_email (_sideEffects): its confirmed run sends an email (live smoke must not).
    // set_customer_bill_to (_sideEffects): its confirmed run sets a customer's Bill-To payer.
    // set_customer_service_contact (_sideEffects): its confirmed run saves a customer's contact slots.
    // update_customer_irrigation (_sideEffects): its confirmed run saves a customer's irrigation settings.
    // The Agent Review draft cards (_sideEffects): their confirmed runs text the customer (approve, revise) or record the draft ignored.
    // resolve_dispatch_alert / unblock_sender (_sideEffects): their confirmed runs resolve an Action Queue card / remove a blocklist entry and its Gmail filter.
    // link_customer_family / unlink_customer_family (_sideEffects): their confirmed runs change a Same family link.
    // The invoice reminder and payment-plan tools (_sideEffects): their confirmed runs change reminders, send, schedule or create a plan.
    expect(explicitlySkipped).toEqual(['save_customer_estimate', 'switch_appointment_property', 'resend_receipt', 'create_customer_link', 'send_autopay_setup_link', 'send_estimate', 'send_invoice', 'record_payment', 'void_invoice', 'refund_payment', 'charge_saved_card', 'apply_account_credit', 'change_invoice_amounts', 'send_payout', 'cancel_payout', 'staff_login', 'price_store_order', 'buy_store_order', 'hold_newsletter', 'open_blog_preview', 'publish_blog_post', 'post_to_social', 'unschedule_social_post', 'switch_visit_to_annual_prepay', 'schedule_sms', 'mark_en_route', 'split_visit', 'add_visit_service', 'label_visit_photo', 'complete_visit', 'place_call', 'send_contract', 'new_contract', 'enter_expense', 'edit_invoice', 'archive_invoice', 'unarchive_invoice', 'unvoid_invoice', 'pause_invoice_reminders', 'resume_invoice_reminders', 'stop_invoice_reminders', 'send_invoice_reminder_now', 'schedule_invoice_send', 'create_payment_plan', 'cancel_payment_plan', 'create_invoice', 'compose_email', 'set_customer_bill_to', 'set_customer_service_contact', 'update_customer_irrigation', 'approve_agent_review_draft', 'revise_agent_review_draft', 'ignore_agent_review_draft', 'resolve_dispatch_alert', 'unblock_sender', 'link_customer_family', 'unlink_customer_family', 'save_field_dev_note', 'propose_admin_edit']);
  });
});
