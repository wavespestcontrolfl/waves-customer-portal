/**
 * Operational write-gate sets for the Intelligence Bar (issue #1568).
 *
 * These sets drive route behavior, with no env switch: every tool
 * named here is intercepted in the /query loop — proposed as a pending
 * action instead of executed — and committable only via /confirm-action.
 *
 * The policy snapshot lives in tests/intelligence-bar-write-gate-contract.test.js,
 * which asserts these sets stay equal to its frozen classification lists.
 * Change membership there first; this module is the runtime mirror.
 */

// Outside-service writes (owner ruling 2026-09-28, IB scope expansion item 1):
// Sentry/Cloudflare/Railway/GitHub/Search Console/GrowthBook tools whose commit reaches
// a THIRD-PARTY API, not the portal's own DB. They are structurally two-step
// (folded into WRITE_TWO_STEP_TOOL_NAMES below) — a card, not the owner-only
// /execute flow — but per the owner ruling every write tool (not just
// red-tier) is full-access-only: the contact@ login gets it through the
// confirm card, every other admin and every technician is gated. Enforced at
// the tool-list level (getToolsForContext) and at proposal/confirm time in
// admin-intelligence-bar.js via FULL_ACCESS_TWO_STEP_TOOL_NAMES below — never
// by inventing a new access helper (ib-access.js's ibFullAccess /
// requireFullAccess are the only predicate). On confirm, each executor acts
// ONLY on the `_verified_*` pins /confirm-action derives from the
// fingerprint-verified live preview (outside-write-pins.js) — never on the
// operator's raw strings — and a read-only token refuses with
// code "write_access_required", changing nothing.
const OUTSIDE_WRITE_TOOL_NAMES = new Set([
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
  // Feature switches (owner ruling 2026-09-28, Decision 5): a GrowthBook flag
  // toggle and a Railway GATE_* variable change. Confirmed, each acts only
  // on its `_verified_*` pins (outside-write-pins.js).
  'set_railway_gate',
  'set_growthbook_feature_environment',
]);

// Every outside write is full-access-only. Named separately from
// WRITE_TWO_STEP_TOOL_NAMES (rather than inferred) so a future two-step tool
// that is NOT an outside write does not silently inherit the restriction.
const FULL_ACCESS_TWO_STEP_TOOL_NAMES = new Set([
  ...OUTSIDE_WRITE_TOOL_NAMES,
  // The general admin edit (owner ruling 2026-10-12, GATE_IB_GENERAL_EDIT): a
  // reviewed list of small internal edits, owner login only, always a card.
  'propose_admin_edit',
  // The Same family link (IB gap #27) names TWO customer profiles, and a request's task establishes at most one
  // customer target, so only the owner login (owner-direct) can carry both; another admin login is never offered it.
  'link_customer_family',
  'unlink_customer_family',
  // Capture-only owner Field Dev Inbox (Waves Vision Wave 2C): owner login only, always behind a confirmation card.
  'save_field_dev_note',
  // What the owner decided about a customer (owner 2026-12-26): only his login may write "the owner said", always a card.
  'remember_customer_decision',
  // What a service starts at on new AI drafts (owner 2026-12-30): a price, so owner login only, always a card.
  'set_learned_price',
  // A new draft of a staff document (owner "Yes." 2026-12-28): owner login only, always a card. Issuing it is its own card
  // (owner "Yes, build the one-tap issue button" 2026-12-30).
  'draft_staff_document',
  'issue_staff_document',
  // Money actions from the bar (owner ruling 2026-12-24): owner login only, always behind a confirmation card.
  'refund_payment',
  'charge_saved_card',
  'apply_account_credit',
  'change_invoice_amounts',
  'send_payout',
  'cancel_payout',
  // Staff logins from the bar (owner ruling 2026-12-24): owner login only, always behind a confirmation card.
  'staff_login',
  // Ordering the office's cart from a store (owner ruling 2026-12-24): owner login only, always behind a confirmation card.
  'price_store_order',
  'buy_store_order',
  // Holding a scheduled newsletter (owner ruling 2026-12-24): owner login only, always behind a confirmation card.
  'hold_newsletter',
  // Publishing a blog post (owner ruling 2026-12-24): the preview, then going live; owner login only, always behind a confirmation card.
  'open_blog_preview',
  'publish_blog_post',
  // Posting to our own social pages (owner ruling 2026-12-24): owner login only, always behind a confirmation card.
  'post_to_social',
  // Stopping a waiting social post (owner "Yes." 2026-12-28): owner login only, always behind a confirmation card.
  'unschedule_social_post',
]);

// General admin reads (owner ruling 2026-10-12, GATE_IB_GENERAL_READ):
// find_admin_reads and read_admin_data read what an admin screen reads, on the
// owner login only. Reads, not writes, so they are in none of the write sets;
// named here beside FULL_ACCESS_TWO_STEP_TOOL_NAMES because they use the same
// one predicate (ibFullAccess). action-registry.js allowed() refuses them
// without fullAccess, so no tool list offers them to another login.
const FULL_ACCESS_READ_TOOL_NAMES = new Set(['find_admin_reads', 'read_admin_data', 'find_admin_edits', 'list_field_dev_notes', 'read_staff_document', 'get_bank_accounts', 'get_mercury_account']);

// Writes with a structural preview→confirmed two-step in their executor.
// Their no-confirmed call produces the rich preview shown to the operator.
const WRITE_TWO_STEP_TOOL_NAMES = new Set([
  'save_customer_estimate',
  // reprice_future_visits (owner ruling 2026-10-07): one customer's future
  // visits for one service, each saved through the Schedule visit edit.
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
  // message_office (owner 2026-12-28): a technician's message to the office, technician logins only (tech-action-tools.js).
  'message_office',
  // add_customer (owner 2026-12-28): New customer as a technician has it, technician logins only (tech-action-tools.js).
  'add_customer',
  // book_visit (owner 2026-12-28): Book on a stop, technician logins only (tech-book-action.js).
  'book_visit',
  // The technician's own cart on Schedule (owner 2026-12-28), technician logins only (tech-cart-action.js).
  'change_my_cart',
  'order_my_cart',
  // Cancel, price and payment on a technician's own visit (owner 2026-12-30), technician logins only (tech-visit-actions.js).
  'cancel_my_visit',
  'change_visit_price',
  'take_visit_payment',
  'remember_customer_decision',
  'set_learned_price',
  'draft_staff_document',
  'issue_staff_document',
  'optimize_all_routes',
  'optimize_tech_route',
  'assign_technician',
  'move_stops_to_day',
  'swap_tech_assignments',
  'adjust_stock',
  // save_shelf_counts (owner 2026-12-23): several adjust_stock corrections on one card, saved together or not at all.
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
  // book_plan_visits (owner 2026-11-24): the Schedule create's own handler (createScheduleBooking), run in process behind a card;
  // books a recurring series for a customer who already has the plan; the first visit's confirmation text is disclosed.
  'book_plan_visits',
  // quick_move (owner 2026-12-21, build 3): the Quick Move sheet's own commit (POST /admin/dispatch/:id/rain-out), run in
  // process behind a card; one of today's visits, no text unless the operator asked (the card says which).
  'quick_move',
  // change_linked_visits (owner 2026-12-30): the screens' own Move both and Cancel both, run in process behind a card.
  'change_linked_visits',
  // add_visit_service (owner 2026-12-30): the Schedule visit edit's own save, one more priced line on one booked visit; it raises that visit's bill.
  'add_visit_service',
  // send_estimate (owner ruling 2026-11-24): one unsent draft, through the estimate page's own Send handler.
  'send_estimate',
  // send_invoice (owner ruling 2026-10-07): an existing invoice only,
  // through the Invoices page's own send handler.
  'send_invoice',
  // record_payment (owner ruling 2026-10-12): the Invoices page's Record payment handler, run in process behind a
  // card; records money already received, never charges a card.
  'record_payment',
  // void_invoice (owner ruling 2026-10-12): the Invoices page's Void handler, run in process behind a card;
  // an invoice with nothing collected only, sends nothing.
  'void_invoice',
  // refund_payment (owner ruling 2026-12-24): the customer page's Refund handler, run in process behind a card; owner login only.
  'refund_payment',
  // charge_saved_card (owner ruling 2026-12-24): the Invoices Card on file charge, behind a card; owner login only.
  'charge_saved_card',
  // apply_account_credit (owner ruling 2026-12-24): the Invoices Apply account credit handler, behind a card; owner login only.
  'apply_account_credit',
  // change_invoice_amounts (owner ruling 2026-12-24): the Invoices page's save for line amounts, behind a card; owner login only.
  'change_invoice_amounts',
  // send_payout / cancel_payout (owner ruling 2026-12-24): the Banking page's payout, and cancelling one, behind a card; owner login only.
  'send_payout',
  'cancel_payout',
  // staff_login (owner ruling 2026-12-24): the Staff page's add, email, turn off and turn on handlers, behind a card; owner login only.
  'staff_login',
  // price_store_order / buy_store_order (owner ruling 2026-12-24): Order and Buy in the office's cart, each behind a card; owner login only.
  'price_store_order',
  'buy_store_order',
  // Holding a scheduled newsletter (owner ruling 2026-12-24): owner login only, always behind a confirmation card.
  'hold_newsletter',
  // Publishing a blog post (owner ruling 2026-12-24): the preview, then going live; owner login only, always behind a confirmation card.
  'open_blog_preview',
  'publish_blog_post',
  // Posting to our own social pages (owner ruling 2026-12-24): owner login only, always behind a confirmation card.
  'post_to_social',
  // Stopping a waiting social post (owner "Yes." 2026-12-28): owner login only, always behind a confirmation card.
  'unschedule_social_post',
  // switch_visit_to_annual_prepay (owner request 2026-11-05): the Schedule on-site switch's own
  // one-transaction switch (runPrepaySwitch), in process behind a card; voids the per-application
  // draft and mints an UNPAID prepay invoice. Sends nothing, charges nothing.
  'switch_visit_to_annual_prepay',
  // schedule_sms (owner ruling 2026-10-28, gap 5 and B1): the Communications page's schedule-sms handler, run through the
  // shared queue writer behind a card on every login; one plain customer text at one day and time, 8 AM to 8 PM ET only.
  'schedule_sms',
  // mark_en_route (owner ruling 2026-12-24): the Schedule page's En route button behind a card on every login; it messages the customer.
  'mark_en_route',
  // split_visit (owner ruling 2026-12-24): the day board's Separate button behind a card on every login; it can't be put back.
  'split_visit',
  // label_visit_photo (owner 2026-12-28): the photo list's description box behind a card on every login; the customer reads it on the report.
  'label_visit_photo',
  // complete_visit (owner ruling 2026-12-24): the pest Complete sheet behind a card on every login; it messages and can bill.
  'complete_visit',
  // place_call (owner ruling 2026-12-24): the Call button behind a card on every login; it rings a staff phone, then the customer.
  'place_call',
  // send_contract (owner ruling 2026-12-24): the Contracts page's Email, SMS and Remind buttons behind a card on every login.
  'send_contract',
  // new_contract (owner ruling 2026-12-24): the Contracts page's Send panel behind a card on every login.
  'new_contract',
  // enter_expense (owner ruling 2026-12-24): the Tax page's Add expense behind a card on every login; no page can undo it.
  'enter_expense',
  // The Invoices page's edit-type handlers (owner ruling 2026-10-12), each run in process behind its own card: edit an unpaid
  // invoice's title, notes or due date, archive / unarchive a voided invoice, unvoid. None sends or moves money.
  'edit_invoice',
  'archive_invoice',
  'unarchive_invoice',
  'unvoid_invoice',
  // Invoice reminder and payment-plan cards (owner ruling 2026-10-12, Stage 3 purpose-built cards): each runs the Invoices
  // page's own handler in process behind a card. send_invoice_reminder_now, schedule_invoice_send and create_payment_plan
  // reach the customer (a reminder text and email, a scheduled invoice send, the plan confirmation email); the rest send nothing.
  'pause_invoice_reminders',
  'resume_invoice_reminders',
  'stop_invoice_reminders',
  'send_invoice_reminder_now',
  'schedule_invoice_send',
  'create_payment_plan',
  'cancel_payment_plan',
  // compose_email (IB gap #9): the Email page's Send for a NEW email, run in process behind a card on every login (the owner's
  // too, never owner-direct); it emails one person.
  'compose_email',
  // create_invoice (owner ruling 2026-10-12): the Invoices page's create handler, run in process behind a card;
  // a draft only, sends nothing.
  'create_invoice',
  // set_customer_bill_to (owner ruling 2026-10-21, IB gap #9): the customer page's Bill-To save, run in
  // process behind a card; a self-pay customer only, sends nothing.
  'set_customer_bill_to',
  // set_customer_service_contact (IB gap #28): the customer page's contact editor save, run in process behind a
  // card; sends nothing.
  'set_customer_service_contact',
  // update_customer_irrigation (Waves Vision Wave 1): saves uniform or per-zone irrigation numbers behind a card; sends nothing.
  'update_customer_irrigation',
  // Agent Review drafts (owner ask 2026-10-28, gap 7, GATE_IB_AGENT_REVIEW_DRAFTS): the composer's Use Draft send, run in process behind
  // a card. approve and revise TEXT the customer (always a card, owner login included); ignore sends nothing.
  'approve_agent_review_draft',
  'revise_agent_review_draft',
  'ignore_agent_review_draft',
  // resolve_dispatch_alert (IB gap #4) and unblock_sender (IB gap #6): Done on Schedule > Follow-ups and the
  // Email page's Unblock, run in process behind a card; each sends nothing.
  'resolve_dispatch_alert',
  'unblock_sender',
  // link_customer_family / unlink_customer_family (IB gap #27): the customer page's Same family Link and Unlink, run in
  // process behind a card; each sends nothing and changes no price.
  'link_customer_family',
  'unlink_customer_family',
  'save_field_dev_note',
  'update_lead_contact',
  // propose_admin_edit (owner ruling 2026-10-12): one reviewed small internal
  // edit, replayed through the screen's own PUT or PATCH after a confirm card.
  'propose_admin_edit',
  // convert_lead (owner ruling 2026-10-12): the Leads page's Convert to Customer handler, run in
  // process behind a card; links the lead to an existing customer and sends nothing.
  'convert_lead',
  ...OUTSIDE_WRITE_TOOL_NAMES,
  'cancel_queued_message',
]);

// Legacy writes with no structural gate — their executors mutate on call, so
// the route must NEVER run them from the model loop when the UI-confirm gate
// is on; their preview is synthesized from the proposed params instead.
const LEGACY_BARE_WRITE_TOOL_NAMES = new Set([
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

const UI_GATED_WRITE_TOOL_NAMES = new Set([
  ...WRITE_TWO_STEP_TOOL_NAMES,
  ...LEGACY_BARE_WRITE_TOOL_NAMES,
]);

// Writes blocked in the /query tool loop entirely and executable only via
// /execute with server-checked confirmed:true + idempotency key. The route's
// CONFIRMED_ACTION_TOOL_NAMES is built from this set; the contract test
// asserts all three stay equal.
const CONFIRMED_ENDPOINT_WRITE_TOOL_NAMES = new Set([
  'run_seo_pipeline',
  'approve_seo_action',
  'request_instant_payout',
  'request_standard_payout',
  'cancel_pending_payout',
]);

module.exports = {
  WRITE_TWO_STEP_TOOL_NAMES,
  LEGACY_BARE_WRITE_TOOL_NAMES,
  UI_GATED_WRITE_TOOL_NAMES,
  CONFIRMED_ENDPOINT_WRITE_TOOL_NAMES,
  OUTSIDE_WRITE_TOOL_NAMES,
  FULL_ACCESS_TWO_STEP_TOOL_NAMES,
  FULL_ACCESS_READ_TOOL_NAMES,
};
