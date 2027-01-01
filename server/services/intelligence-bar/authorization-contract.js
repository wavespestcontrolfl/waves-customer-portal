/**
 * Intelligence Bar authorization contract (W0B — owner rulings 7–9,
 * 2026-08-31).
 *
 * A pending write is approved against a CONTRACT, not a sentence: a
 * server-built, deterministic description of exactly what the commit will
 * do — tier, action label, the effects list (operational / customer /
 * billing / comms), whether it can be undone, and whether a customer gets
 * contacted. It is derived ONLY from the curated display params and the
 * proposal-time preview pins (the same deterministic inputs the card
 * already trusts) — never from model-generated text.
 *
 * The contract is hashed; the card echoes the hash on Confirm and the claim
 * refuses a mismatch. One approval = one frozen effect set; anything new
 * (target, amount, recipient, effect) is a new proposal.
 *
 * Tiers surface the existing write-gate taxonomy rather than a new one:
 *   yellow — two-step / legacy-bare writes: one operator Confirm on the card
 *   red    — confirmed-endpoint writes (payouts, SEO pipeline): owner-only,
 *            confirmed:true + idempotency key on /execute, never a card
 *   green  — reads (never reach a card)
 * Charges/refunds/sensitive money movement have no IB tool at all
 * (blocked by absence — nothing to gate).
 */

const crypto = require('crypto');
const {
  WRITE_TWO_STEP_TOOL_NAMES,
  LEGACY_BARE_WRITE_TOOL_NAMES,
  CONFIRMED_ENDPOINT_WRITE_TOOL_NAMES,
  OUTSIDE_WRITE_TOOL_NAMES,
} = require('./write-gates');

const CONTRACT_VERSION = 1;

// Preview keys that are plumbing, not effects (the model-facing wrapper
// and the pins the contract already reads directly).
const PREVIEW_NOISE_KEYS = new Set([
  'proposal', 'tool', 'params', 'preview', 'pending_confirmation', 'note', 'success', 'error',
  'pinned_recipient', 'pinned_technician', 'booking_card', 'pinned_lead', 'matches', 'action', 'cancellation',
]);
// Keys that legitimately differ between two identical previews (clocks,
// runtime timing metrics) — excluded from both the card and the
// fingerprint. Deliberately NARROW (pre-push P1): business durations
// (duration_minutes, estimated_duration_minutes) are scheduling state that
// alters occupancy/window effects and MUST stay hash-bound — only actual
// request-timing fields are volatile.
const VOLATILE_KEY_RE = /(_at$|^at$|timestamp|generated|elapsed|took_ms|_ms$|latency|request_id|trace)/i;
const PREVIEW_EFFECT_LINES = 12;
const PREVIEW_EFFECT_CHARS = 200;
const PROPERTY_ACTION_TOOL_NAMES = new Set(['add_customer_property', 'update_customer_property', 'set_primary_property', 'remove_customer_property']);

// Tools whose commit cannot be undone from the portal (a message leaves,
// money moves, a public reply posts). Everything else is editable after.
const IRREVERSIBLE_TOOL_NAMES = new Set([
  // Grouping visits is retired, so a separated service can't be put back.
  'split_visit',
  // No page edits or deletes a saved expense.
  'enter_expense',
  // A removed saved property has no restore in the portal or the bar, and the
  // same address cannot be added again (the add path dedups against it).
  'remove_customer_property',
  'send_sms',
  'reply_via_sms',
  'send_email_reply',
  'trigger_review_request',
  'submit_review_reply',
  'request_instant_payout',
  'request_standard_payout',
  'cancel_pending_payout',
  'run_seo_pipeline',
  'send_payout',
  'cancel_payout',
  'buy_store_order',
  'publish_blog_post',
  'post_to_social',
  // The post leaves the Social page and nothing there puts it back.
  'unschedule_social_post',
  // A charged late-cancel fee, a voided invoice, and a reversed inspection
  // credit are all real money movement no portal path undoes (Codex
  // round-1 P2) — the status flip alone is editable, but this tool's money
  // effects are not, so the card must say so.
  'cancel_appointment',
  'cancel_my_visit',
  // The outside-write tools (Sentry/Cloudflare/Railway/GitHub/GSC, owner
  // ruling 2026-09-28) act on services the portal doesn't own state for —
  // there is no portal-side undo for any of them (codex r2 P2 on #5275):
  // resolve/ignore/assign only exist as Sentry's own issue actions with no
  // portal mirror to revert; a Cloudflare cache purge cannot be "unpurged"
  // and a Pages build retry cannot be un-retried; a Railway redeploy/restart
  // cannot be undone (the previous running instance is gone); a GitHub
  // checks rerun cannot be un-run; a PR label and the "@codex review"
  // comment are both public GitHub state, like submit_review_reply, once
  // posted only followed up, never unsent; a GSC sitemap submission has no
  // withdraw call. Pulling in the whole set (rather than hand-copying it)
  // means a future outside-write tool inherits this by construction. The
  // feature switches are the exception (Codex r4 on #5514): the same tool
  // flips them back, so their irreversibility is derived from the preview
  // in buildContract instead.
  ...[...OUTSIDE_WRITE_TOOL_NAMES].filter((name) => name !== 'set_railway_gate' && name !== 'set_growthbook_feature_environment'),
  // No un-cancel tool exists — once cancelled, that queued attempt is gone
  // for good (the original sender would need to queue a fresh one).
  'cancel_queued_message',
  // The Stripe detach cannot be undone, and an Auto Pay-off the customer
  // is emailed about is only reversible by the customer's own consent.
  'remove_saved_payment_method',
  // Accepting locks the estimate's price, starts the plan's billing and may
  // email the customer; no portal path un-accepts an estimate.
  'accept_estimate',
  // An estimate sent to the customer (text and/or email) cannot be unsent.
  'send_estimate',
  // A resolved dispatch alert has no Reopen.
  'resolve_dispatch_alert',
  // An email cannot be unsent.
  'compose_email',
  // Refunded money cannot be called back.
  'refund_payment',
  // A charge can only be undone by a refund, a separate act the customer sees.
  'charge_saved_card',
  'take_visit_payment',
  // An invoice sent to the customer cannot be unsent.
  'send_invoice',
  // A recorded payment closes the invoice and stops its reminders; only a refund or void (closed to the bar) undoes it.
  'record_payment',
  // A reminder text and email cannot be unsent; the plan confirmation email cannot be unsent either.
  'send_invoice_reminder_now',
  'create_payment_plan',
  // A stopped reminder sequence has no undo in the portal (the panel offers Resume only for paused or Auto Pay-held ones).
  'stop_invoice_reminders',
  // A text cannot be unsent, and no page restores an ignored Agent Review draft.
  'approve_agent_review_draft',
  'revise_agent_review_draft',
  'ignore_agent_review_draft',
]);

// Tools whose card lines are curated below from their own preview, not the
// generic one-line-per-preview-key dump.
const CURATED_PREVIEW_TOOL_NAMES = new Set(['repair_closeout', 'remove_saved_payment_method', 'correct_invoice_address', 'accept_estimate', 'delete_duplicate_customer']);

// Tools whose commit itself sends a customer a message. Bookings, schedule
// moves and cancellations are deliberately NOT here: their executors
// move/log rows and register reminders with sendConfirmation:false — no
// customer message is sent by the confirm (reminder crons are separate,
// later, and disclosed as their own effect).
// move_stops_to_day is conditional on notify_customers and handled
// explicitly.
// send_email_reply is deliberately NOT here (GH r17 P2): the inbox holds
// vendor/partner/unattributed mail too, and a reply to those is not
// customer contact — the flag derives from the pinned email's customer
// attribution (preview.pinned_recipient.linked_customer) instead.
const CUSTOMER_CONTACT_TOOL_NAMES = new Set([
  'send_sms',
  // The queued text goes to the customer at the scheduled minute.
  'schedule_sms',
  // The customer is told their technician is on the way.
  'mark_en_route',
  // The customer is texted their report (and may be asked for a review).
  'complete_visit',
  // The customer is phoned once the operator answers and presses 1.
  'place_call',
  // The customer gets an email or a text with a link to the document.
  'send_contract',
  // The customer gets an email or a text with a link to the new document.
  'new_contract',
  'reply_via_sms',
  'trigger_review_request',
  // The confirmed run emails and/or texts the customer their paid receipt.
  'resend_receipt',
  // The confirmed run texts or emails the customer their Auto Pay setup link.
  'send_autopay_setup_link',
  // The invoice text (one text with the pay link), or under GATE_IB_INVOICE_EMAIL the invoice email (PDF + pay link) with at most
  // one CC, which the card names.
  'send_invoice',
  // The confirmed run texts and/or emails the customer the estimate (the card names the channel and the exact message).
  'send_estimate',
  // The confirmed run texts and/or emails the customer their next payment reminder, or the payment plan confirmation.
  'send_invoice_reminder_now',
  'create_payment_plan',
  // The confirmed run texts the customer the Agent Review draft (as written, or edited).
  'approve_agent_review_draft',
  'revise_agent_review_draft',
]);
// A visit closed as not finished is the exception: its preview says it sends nothing (complete-visit-outcomes.js).
const contactsCustomer = (toolName, preview) => CUSTOMER_CONTACT_TOOL_NAMES.has(toolName) && preview?.sends_nothing !== true;

// send_invoice: its card lines come from its own preview
// (invoice-action-tools.js cardLines), never the generic dump; it bills the customer.
CURATED_PREVIEW_TOOL_NAMES.add('send_invoice');
// send_estimate: its card lines come from its own preview (estimate-send-tools.js cardLines): the recipient, channel, exact message and totals.
CURATED_PREVIEW_TOOL_NAMES.add('send_estimate');
// record_payment: its card lines come from its own preview (record-payment-tools.js cardLines). Money, not a charge.
CURATED_PREVIEW_TOOL_NAMES.add('record_payment');
// propose_admin_edit (owner ruling 2026-10-12): its card lines come from its own
// preview (admin-write-tools.js cardLines), never the generic dump.
CURATED_PREVIEW_TOOL_NAMES.add('propose_admin_edit');
// convert_lead: its card lines come from its own preview (lead-convert-tools.js cardLines). It sends nothing.
CURATED_PREVIEW_TOOL_NAMES.add('convert_lead');
// void_invoice: its card lines come from its own preview (void-invoice-tools.js cardLines). It sends nothing.
CURATED_PREVIEW_TOOL_NAMES.add('void_invoice');
// refund_payment: its card lines come from its own preview (refund-tools.js cardLines). It moves money and emails the customer.
CURATED_PREVIEW_TOOL_NAMES.add('refund_payment');
// charge_saved_card: its card lines come from its own preview (charge-card-tools.js cardLines). It takes money and sends a receipt.
CURATED_PREVIEW_TOOL_NAMES.add('charge_saved_card');
// apply_account_credit: its card lines come from its own preview (apply-credit-tools.js cardLines). It uses the customer's credit.
CURATED_PREVIEW_TOOL_NAMES.add('apply_account_credit');
// change_invoice_amounts: its card lines come from its own preview (invoice-amounts-tools.js cardLines). It sends nothing.
CURATED_PREVIEW_TOOL_NAMES.add('change_invoice_amounts');
// send_payout / cancel_payout: their card lines come from their own preview (payout-tools.js cardLines). No customer is contacted.
CURATED_PREVIEW_TOOL_NAMES.add('send_payout');
CURATED_PREVIEW_TOOL_NAMES.add('cancel_payout');
// staff_login: its card lines come from its own preview (staff-login-tools.js cardLines). It sends nothing.
CURATED_PREVIEW_TOOL_NAMES.add('staff_login');
// price_store_order / buy_store_order: their card lines come from their own preview (store-order-tools.js cardLines). No customer is contacted.
CURATED_PREVIEW_TOOL_NAMES.add('price_store_order');
CURATED_PREVIEW_TOOL_NAMES.add('buy_store_order');
// hold_newsletter: its card lines come from its own preview (newsletter-hold-tools.js cardLines). No customer is contacted.
CURATED_PREVIEW_TOOL_NAMES.add('hold_newsletter');
// open_blog_preview / publish_blog_post: their card lines come from their own preview (blog-publish-tools.js cardLines). No customer is contacted.
CURATED_PREVIEW_TOOL_NAMES.add('open_blog_preview');
CURATED_PREVIEW_TOOL_NAMES.add('publish_blog_post');
// post_to_social: its card lines come from its own preview (social-post-tools.js cardLines). No customer is contacted.
CURATED_PREVIEW_TOOL_NAMES.add('post_to_social');
// unschedule_social_post: its card lines come from its own preview (social-unschedule-tools.js cardLines). No customer is contacted.
CURATED_PREVIEW_TOOL_NAMES.add('unschedule_social_post');
// switch_visit_to_annual_prepay: its card lines come from its own preview (prepay-switch-tools.js cardLines). It sends nothing.
CURATED_PREVIEW_TOOL_NAMES.add('switch_visit_to_annual_prepay');
// schedule_sms: its card lines come from its own preview (schedule-sms-tools.js cardLines): the exact text, who and when.
CURATED_PREVIEW_TOOL_NAMES.add('schedule_sms');
// mark_en_route: its card lines come from its own preview (en-route-tools.js cardLines). It messages the customer.
CURATED_PREVIEW_TOOL_NAMES.add('mark_en_route');
CURATED_PREVIEW_TOOL_NAMES.add('save_shelf_counts');
CURATED_PREVIEW_TOOL_NAMES.add('add_house_note');
CURATED_PREVIEW_TOOL_NAMES.add('message_office');
CURATED_PREVIEW_TOOL_NAMES.add('add_customer');
CURATED_PREVIEW_TOOL_NAMES.add('book_visit');
CURATED_PREVIEW_TOOL_NAMES.add('change_my_cart');
CURATED_PREVIEW_TOOL_NAMES.add('order_my_cart');
CURATED_PREVIEW_TOOL_NAMES.add('cancel_my_visit');
CURATED_PREVIEW_TOOL_NAMES.add('change_visit_price');
CURATED_PREVIEW_TOOL_NAMES.add('take_visit_payment');
CURATED_PREVIEW_TOOL_NAMES.add('remember_customer_decision');
CURATED_PREVIEW_TOOL_NAMES.add('set_learned_price');
CURATED_PREVIEW_TOOL_NAMES.add('draft_staff_document');
CURATED_PREVIEW_TOOL_NAMES.add('issue_staff_document');
// split_visit: its card lines come from its own preview (split-visit-tools.js cardLines). It messages nobody.
CURATED_PREVIEW_TOOL_NAMES.add('split_visit');
// label_visit_photo: its card lines come from its own preview (photo-label-tools.js cardLines). It messages nobody.
CURATED_PREVIEW_TOOL_NAMES.add('label_visit_photo');
// complete_visit: its card lines come from its own preview (complete-visit-tools.js cardLines).
CURATED_PREVIEW_TOOL_NAMES.add('complete_visit');
// place_call: its card lines come from its own preview (place-call-tools.js cardLines).
CURATED_PREVIEW_TOOL_NAMES.add('place_call');
// send_contract: its card lines come from its own preview (send-contract-tools.js cardLines).
CURATED_PREVIEW_TOOL_NAMES.add('send_contract');
// new_contract: its card lines come from its own preview (new-contract-tools.js cardLines).
CURATED_PREVIEW_TOOL_NAMES.add('new_contract');
// enter_expense: its card lines come from its own preview (enter-expense-tools.js cardLines). It messages nobody.
CURATED_PREVIEW_TOOL_NAMES.add('enter_expense');
// The invoice edit cards: card lines come from their own previews (invoice-edit-tools.js cardLines). None sends anything.
for (const name of ['edit_invoice', 'archive_invoice', 'unarchive_invoice', 'unvoid_invoice']) CURATED_PREVIEW_TOOL_NAMES.add(name);
// The invoice reminder and payment-plan cards: their card lines come from their own previews (invoice-reminder-tools.js and
// payment-plan-tools.js cardLines), never the generic dump.
for (const name of ['pause_invoice_reminders', 'resume_invoice_reminders', 'stop_invoice_reminders', 'send_invoice_reminder_now', 'schedule_invoice_send', 'create_payment_plan', 'cancel_payment_plan']) CURATED_PREVIEW_TOOL_NAMES.add(name);
// create_invoice: its card lines come from its own preview (create-invoice-tools.js cardLines). A draft only; it sends nothing.
CURATED_PREVIEW_TOOL_NAMES.add('create_invoice');
// compose_email: its card lines (To, From, subject, the exact body, every effect) come from its own preview (compose-email-tools.js cardLines).
CURATED_PREVIEW_TOOL_NAMES.add('compose_email');
// set_customer_bill_to: its card lines come from its own preview (bill-to-tools.js cardLines). It sends nothing.
CURATED_PREVIEW_TOOL_NAMES.add('set_customer_bill_to');
// set_customer_service_contact: its card lines come from its own preview (service-contact-tools.js cardLines). It sends nothing.
CURATED_PREVIEW_TOOL_NAMES.add('set_customer_service_contact');
// update_customer_irrigation: its card lines come from its own preview (lawn-irrigation-write-tools.js cardLines). It sends nothing.
CURATED_PREVIEW_TOOL_NAMES.add('update_customer_irrigation');
// The Agent Review draft cards: their card lines come from their own preview (agent-review-tools.js cardLines).
for (const name of ['approve_agent_review_draft', 'revise_agent_review_draft', 'ignore_agent_review_draft']) CURATED_PREVIEW_TOOL_NAMES.add(name);
// resolve_dispatch_alert / unblock_sender: card lines come from their own previews (dispatch-alert-tools.js and
// unblock-sender-tools.js cardLines). Neither sends anything.
CURATED_PREVIEW_TOOL_NAMES.add('resolve_dispatch_alert');
CURATED_PREVIEW_TOOL_NAMES.add('unblock_sender');
// link_customer_family / unlink_customer_family: card lines come from their own previews (family-link-tools.js cardLines). They send nothing.
CURATED_PREVIEW_TOOL_NAMES.add('link_customer_family');
CURATED_PREVIEW_TOOL_NAMES.add('unlink_customer_family');
// save_field_dev_note: card lines come from its own preview (field-dev-notes-tools.js cardLines). Capture-only; runs zero code and sends nothing.
CURATED_PREVIEW_TOOL_NAMES.add('save_field_dev_note');

// Legacy-bare jobs with no mutation-free preview: what the launch does is
// fixed and known, so the card states it explicitly (job launch, external
// spend, variable writes, internal comms) instead of an empty effect list.
const JOB_EFFECTS = {
  run_price_lookup: [
    ['operational', 'Launches the AI price-research job (paid web-search calls — external spend)'],
    ['billing', 'Inserts a runtime-dependent set of price_approvals rows for the approval queue (nothing is approved or purchased by this action)'],
  ],
  run_tax_advisor: [
    ['operational', 'Saves a fresh tax report built from portal records (no AI or search charge, no message)'],
    ['operational', 'Adds or updates alerts for upcoming filings, the next 10 at most, and clears duplicate alerts. A filing already past due is included only while an extended date on file is still ahead'],
  ],
};

const BILLING_TOOL_NAMES = new Set([
  'save_customer_estimate',
  // Changes what each listed visit will bill.
  'reprice_future_visits',
  'add_visit_service',
  'request_instant_payout',
  'request_standard_payout',
  'cancel_pending_payout',
  'approve_price',
  'create_pending_estimate',
  'create_agent_estimate_draft',
  'set_estimate_presentation',
  'send_invoice',
  'record_payment',
  'create_payment_plan',
  'cancel_payment_plan',
  'refund_payment',
  'charge_saved_card',
  'take_visit_payment',
  'change_visit_price',
  'apply_account_credit',
  'change_invoice_amounts',
  'send_payout',
  'cancel_payout',
  'buy_store_order',
]);

const ACTION_LABELS = {
  save_customer_estimate: 'Save customer estimate',
  send_sms: 'Send a text message',
  reply_via_sms: 'Reply by text',
  send_email_reply: 'Send an email reply',
  create_customer: 'Create a customer',
  update_customer: 'Update customer record',
  bulk_update_customers: 'Update multiple customers',
  update_property_access: 'Update property access notes',
  add_house_note: 'Add to the house note',
  message_office: 'Message the office',
  add_customer: 'Add a customer',
  book_visit: 'Book a visit',
  change_my_cart: 'Change my cart',
  order_my_cart: 'Order my cart',
  cancel_my_visit: 'Cancel or skip my visit',
  change_visit_price: 'Change a visit price',
  take_visit_payment: 'Take a payment',
  remember_customer_decision: 'Remember a decision about a customer',
  set_learned_price: 'Change what AI drafts start at',
  draft_staff_document: 'Save a draft of a staff document',
  issue_staff_document: 'Issue a staff document',
  merge_customers: 'Merge duplicate customer',
  delete_duplicate_customer: 'Delete empty duplicate customer',
  add_customer_property: 'Add saved property',
  update_customer_property: 'Update saved property',
  set_primary_property: 'Change primary property',
  remove_customer_property: 'Remove saved property',
  create_appointment: 'Book an appointment',
  reschedule_appointment: 'Move an appointment',
  cancel_appointment: 'Cancel an appointment',
  move_stops_to_day: 'Move stops to another day',
  assign_technician: 'Assign a technician',
  swap_tech_assignments: 'Swap technician assignments',
  optimize_all_routes: 'Re-optimize all routes',
  optimize_tech_route: 'Re-optimize a technician route',
  update_lead_status: 'Change a lead status',
  update_lead_contact: 'Update lead contact details',
  bulk_update_leads: 'Change status on multiple leads',
  submit_review_reply: 'Post a public review reply',
  trigger_review_request: 'Send a review request',
  resend_receipt: 'Re-send a paid receipt',
  send_invoice: 'Send an invoice to the customer',
  send_estimate: 'Send a draft estimate to the customer',
  record_payment: 'Record a payment received outside the portal (never charges a card)',
  propose_admin_edit: 'Edit an admin record',
  convert_lead: 'Convert a lead to a customer (sends nothing)',
  void_invoice: 'Void an invoice (sends nothing)',
  refund_payment: 'Refund a payment to the customer',
  charge_saved_card: 'Charge a saved card or bank account',
  apply_account_credit: 'Pay an invoice with account credit',
  change_invoice_amounts: 'Change the amounts on an invoice (sends nothing)',
  send_payout: 'Send Stripe money to the bank',
  cancel_payout: 'Cancel a pending payout',
  staff_login: 'Change a staff login',
  price_store_order: 'Ask a store for its total',
  buy_store_order: 'Buy the cart from a store',
  hold_newsletter: 'Hold a newsletter',
  open_blog_preview: 'Open a blog preview',
  publish_blog_post: 'Publish a blog post',
  post_to_social: 'Post to our social pages',
  unschedule_social_post: 'Unschedule a social post',
  switch_visit_to_annual_prepay: 'Switch a customer to annual prepay (unpaid prepay invoice; sends nothing)',
  schedule_sms: 'Schedule a text to a customer',
  mark_en_route: 'Mark a visit En route (messages the customer)',
  split_visit: 'Separate a service into its own visit',
  label_visit_photo: 'Label a visit photo',
  complete_visit: 'Complete a pest visit',
  place_call: 'Call a customer or lead',
  send_contract: 'Send a document to a customer',
  new_contract: 'Make and send a new document',
  enter_expense: 'Record a business expense',
  edit_invoice: 'Edit an invoice’s title, notes or due date (sends nothing)',
  archive_invoice: 'Archive a voided invoice (sends nothing)',
  unarchive_invoice: 'Unarchive an invoice (sends nothing)',
  unvoid_invoice: 'Restore a voided invoice to a draft (sends nothing)',
  pause_invoice_reminders: 'Pause an invoice’s reminders (sends nothing)',
  resume_invoice_reminders: 'Resume an invoice’s reminders',
  stop_invoice_reminders: 'Stop an invoice’s reminders (sends nothing)',
  send_invoice_reminder_now: 'Send an invoice reminder to the customer now',
  schedule_invoice_send: 'Schedule an invoice to send later',
  create_payment_plan: 'Create a payment plan (no card charged; emails the customer)',
  cancel_payment_plan: 'Cancel a payment plan',
  create_invoice: 'Create a draft invoice (sends nothing)',
  compose_email: 'Send a new email',
  set_customer_bill_to: 'Set a customer\'s Bill-To payer (sends nothing)',
  set_customer_service_contact: 'Add, change or remove a customer\'s contact (sends nothing)',
  update_customer_irrigation: 'Save customer irrigation numbers (sends nothing)',
  approve_agent_review_draft: 'Send an Agent Review draft as written',
  revise_agent_review_draft: 'Send an edited Agent Review draft',
  ignore_agent_review_draft: 'Dismiss an Agent Review draft (sends nothing)',
  resolve_dispatch_alert: 'Resolve a dispatch alert (sends nothing)',
  unblock_sender: 'Unblock an email sender (sends nothing)',
  link_customer_family: 'Link two customer profiles as the same family (sends nothing)',
  unlink_customer_family: 'Unlink a customer profile from its family (sends nothing)',
  save_field_dev_note: 'Save a capture-only note to Field Dev Inbox (runs zero code, sends nothing)',
  block_sender: 'Block a sender',
  create_pending_estimate: 'Create an estimate',
  create_agent_estimate_draft: 'Save an estimate draft',
  set_estimate_presentation: 'Change estimate presentation',
  toggle_estimate_v2_view: 'Toggle estimate view',
  toggle_show_one_time_option: 'Toggle one-time option',
  run_price_lookup: 'Run a vendor price lookup',
  approve_price: 'Approve a vendor price',
  run_tax_advisor: 'Run the tax advisor',
  adjust_stock: 'Adjust inventory stock',
  save_shelf_counts: 'Save shelf counts',
  create_restock_request: 'Create a restock request',
  update_restock_request: 'Update a restock request',
  request_instant_payout: 'Request an INSTANT payout',
  request_standard_payout: 'Request a standard payout',
  cancel_pending_payout: 'Cancel a pending payout',
  cancel_queued_message: 'Cancel a queued message',
  run_seo_pipeline: 'Run the SEO pipeline',
  approve_seo_action: 'Approve an SEO action',
  resolve_sentry_issue: 'Resolve a Sentry issue',
  ignore_sentry_issue: 'Ignore a Sentry issue',
  assign_sentry_issue: 'Assign a Sentry issue',
  purge_cloudflare_cache: 'Purge Cloudflare cache',
  retry_cloudflare_pages_build: 'Retry a Cloudflare Pages build',
  redeploy_railway_service: 'Redeploy a Railway service',
  restart_railway_service: 'Restart a Railway service',
  rerun_failed_github_checks: 'Rerun failed GitHub checks',
  add_github_pr_label: 'Add a GitHub PR label',
  request_codex_review: 'Request a Codex review',
  submit_gsc_sitemap: 'Submit a sitemap to Search Console',
  set_railway_gate: 'Change a Railway feature gate',
  set_growthbook_feature_environment: 'Enable or disable a GrowthBook feature in one environment',
  remove_saved_payment_method: 'Remove a saved payment method',
  correct_invoice_address: 'Correct the address printed on an invoice',
  accept_estimate: 'Mark an estimate accepted (starts the plan)',
  reprice_future_visits: 'Change the price of upcoming visits',
  book_plan_visits: 'Book a plan\'s visits',
  quick_move: 'Quick Move a visit',
  change_linked_visits: 'Move or cancel linked visits',
  add_visit_service: 'Add a service to a booked visit',
};

// reprice_future_visits' card lines come from its own preview (one line per
// visit, old -> new), never the generic one-line-per-preview-key dump.
CURATED_PREVIEW_TOOL_NAMES.add('reprice_future_visits');
CURATED_PREVIEW_TOOL_NAMES.add('book_plan_visits');
CURATED_PREVIEW_TOOL_NAMES.add('quick_move');
CURATED_PREVIEW_TOOL_NAMES.add('change_linked_visits');
CURATED_PREVIEW_TOOL_NAMES.add('add_visit_service');

// Tools whose card lines are their own module's cardLines(preview), once the preview is a full card.
const OWN_CARD_LINES = {
  // Customer, address, service, technician, every date, the price, what happens to the customer's billing, and the
  // confirmation the first visit sends.
  book_plan_visits: (p) => (p?.preview === true && Array.isArray(p.visits) ? require('./book-plan-visits-tools').cardLines(p) : []),
  // The old and new slot, the technician, each overlap, the later plan visits, and the text with its words or
  // "No text to the customer".
  quick_move: (p) => (p?.quick_move === true ? require('./quick-move-tools').cardLines(p) : []),
  // The jobs linked with this one that a one-job change leaves.
  reschedule_appointment: (p) => require('./linked-visits-tools').staysCardLines(p),
  cancel_appointment: (p) => require('./linked-visits-tools').staysCardLines(p),
  // Every linked job that changes, where each lands, what goes with a cancel, and the text.
  change_linked_visits: (p) => (p?.linked_visits === true ? require('./linked-visits-tools').cardLines(p) : []),
  // The visit, the added service and its price, the old and new total, who it bills, and any bill that may already cover it.
  add_visit_service: (p) => (p?.preview === true && p.visit ? require('./add-visit-service-tools').cardLines(p) : []),
  // Who gets the money, how much and what stays collected (the refund email is in PREVIEW_CONTACT_LABELS).
  refund_payment: (p) => require('./refund-tools').cardLines(p),
  // The total, the method, the invoice, any credit, surcharge, billing dispute or payment plan.
  charge_saved_card: (p) => require('./charge-card-tools').cardLines(p),
  // The credit used and left, the invoice, and everything that follows it becoming prepaid.
  apply_account_credit: (p) => require('./apply-credit-tools').cardLines(p),
  // Every line that changes, the old and new total, tax, and what follows.
  change_invoice_amounts: (p) => require('./invoice-amounts-tools').cardLines(p),
  // The amount, speed, fee, what stays, and any payout already on its way.
  send_payout: (p) => require('./payout-tools').cardLines(p),
  cancel_payout: (p) => require('./payout-tools').cardLines(p),
  // Who, the full address, and what else changes with it.
  staff_login: (p) => require('./staff-login-tools').cardLines(p),
  // The store, every product and the total; the money lines are billing.
  price_store_order: (p) => require('./store-order-tools').cardLines(p),
  buy_store_order: (p) => require('./store-order-tools').cardLines(p),
  // The issue, its time and what follows.
  hold_newsletter: (p) => require('./newsletter-hold-tools').cardLines(p),
  // The post, what goes live and what follows by itself.
  open_blog_preview: (p) => require('./blog-publish-tools').cardLines(p),
  publish_blog_post: (p) => require('./blog-publish-tools').cardLines(p),
  // Every page, the exact words and the link.
  post_to_social: (p) => require('./social-post-tools').cardLines(p),
  // The post, its time and sites.
  unschedule_social_post: (p) => require('./social-unschedule-tools').cardLines(p),
  // Who is told, the visit, the technician, and the other visits that move with it.
  mark_en_route: (p) => require('./en-route-tools').cardLines(p),
  // Every product, the count before and after, the words it came from, and every count not saved yet.
  save_shelf_counts: (p) => require('./shelf-count-tools').cardLines(p),
  // The service that comes off, what stays, and that it can't be put back.
  split_visit: (p) => require('./split-visit-tools').cardLines(p),
  // Which photo, its label, what that replaces, and that the customer reads it.
  label_visit_photo: (p) => require('./photo-label-tools').cardLines(p),
  // Every product and amount, the report word for word, what the customer is sent, and the bill.
  complete_visit: (p) => require('./complete-visit-tools').cardLines(p),
  // Who is called, at which number, and whose phone rings first.
  place_call: (p) => require('./place-call-tools').cardLines(p),
  // Which document, to which address, the message itself, and what happens to the old link.
  send_contract: (p) => require('./send-contract-tools').cardLines(p),
  // Every blank filled in, the whole document, where it goes, and any open one like it.
  new_contract: (p) => require('./new-contract-tools').cardLines(p),
  // The amount, who was paid, the category and any look-alike already in the books.
  enter_expense: (p) => require('./enter-expense-tools').cardLines(p),
  // The words that are added, and that nothing is replaced.
  add_house_note: (p) => require('./house-note-tools').cardLines(p),
  set_learned_price: (p) => require('./learned-price-tools').cardLines(p),
  // The words the office gets, and which stop they are about.
  message_office: (p) => require('./tech-action-tools').cardLines(p),
  add_customer: (p) => require('./tech-action-tools').cardLines(p),
  book_visit: (p) => require('./tech-action-tools').cardLines(p),
  change_my_cart: (p) => require('./tech-action-tools').cardLines(p),
  order_my_cart: (p) => require('./tech-action-tools').cardLines(p),
  cancel_my_visit: (p) => require('./tech-action-tools').cardLines(p),
  change_visit_price: (p) => require('./tech-action-tools').cardLines(p),
  take_visit_payment: (p) => require('./tech-action-tools').cardLines(p),
  // The decision, what it is about, and that nothing else changes.
  remember_customer_decision: (p) => require('./customer-decision-tools').cardLines(p),
  // The words that change, before and after, and that nothing is issued.
  draft_staff_document: (p) => require('./staff-document-draft-tools').cardLines(p),
  issue_staff_document: (p) => require('./staff-document-draft-tools').cardLines(p),
};

// Tools that contact the customer only when their preview says so (notifies_customer), and how the card says it.
const PREVIEW_CONTACT_LABELS = {
  refund_payment: 'The customer is emailed a refund notice if they have an email on file',
  charge_saved_card: 'The customer gets a receipt once the payment clears',
  accept_estimate: 'Customer will be emailed (see the Message lines)',
  // The first visit's booking confirmation, unless the card says no texts (its own comms lines say which).
  book_plan_visits: 'Customer will get the first visit\'s booking confirmation (see the Message lines)',
  book_visit: 'Customer will get the usual visit reminders',
  cancel_my_visit: 'Customer will be texted that the visit is canceled',
  take_visit_payment: 'Customer will get a receipt',
  // Only when the operator asked (the card quotes the text).
  quick_move: 'Customer will be texted that the visit moved',
  change_linked_visits: 'Customer will be texted about these visits',
};

// A preview whose combined-payment disclosure cancels a PaymentIntent in
// Stripe: the DB merge may still be undoable, but that cancellation is
// permanent, so the card must carry the prominent "Cannot be undone"
// warning.
function cancelsStripeCheckoutSession(preview) {
  const sessions = preview?.financial_effects?.combined_payment_sessions;
  if (!sessions) return false;
  return [...(sessions.winner || []), ...(sessions.loser || [])]
    .some((s) => s && (s.outcome === 'cancel' || s.outcome === 'cancel_single_invoice'));
}

function tierFor(toolName) {
  if (CONFIRMED_ENDPOINT_WRITE_TOOL_NAMES.has(toolName)) return 'red';
  if (WRITE_TWO_STEP_TOOL_NAMES.has(toolName) || LEGACY_BARE_WRITE_TOOL_NAMES.has(toolName)) return 'yellow';
  return require('./action-policy.json')[toolName]?.kind === 'read' ? 'green' : 'unknown';
}

// Operator-facing label for a tool in the activity list (what the bar
// checked / did on this exchange). Write tools use the curated card label;
// read tools fall back to the tool name as words. Never the model-facing
// TOOLS[].description — those are prompts, not labels.
function activityLabel(toolName) {
  if (ACTION_LABELS[toolName]) return ACTION_LABELS[toolName];
  const words = humanKey(toolName);
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function humanKey(k) {
  // snake_case and camelCase both read as words on the card.
  return String(k).replace(/_/g, ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
}

function scalar(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'object') return null;
  return String(v);
}

// Render ANY curated value as a disclosure string. Nested objects and
// arrays of objects (e.g. engineInputs.services on an estimate draft) must
// never vanish from the contract — the card hides raw params once a
// contract exists, so the contract is the complete disclosure.
function describe(v, depth = 0) {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'object') return String(v);
  if (Array.isArray(v)) {
    const parts = v.map((x) => describe(x, depth + 1)).filter((x) => x !== null);
    return parts.length ? parts.join(', ') : null;
  }
  const parts = Object.entries(v)
    .filter(([k]) => !String(k).startsWith('_'))
    .map(([k, x]) => {
      const d = describe(x, depth + 1);
      return d === null ? null : `${humanKey(k)}: ${d}`;
    })
    .filter((x) => x !== null);
  if (!parts.length) return null;
  return depth === 0 ? parts.join('; ') : `{ ${parts.join('; ')} }`;
}

// Which lane an effect line belongs to, by tool + field name. Deterministic
// and intentionally coarse — the card groups by kind; the wording is the
// curated display param itself.
function kindFor(toolName, key) {
  const k = String(key).toLowerCase();
  if (/(sms|text|message|email|recipient|reply|notify)/.test(k)) return 'comms';
  if (BILLING_TOOL_NAMES.has(toolName) || /(price|monthly|annual|one_time|amount|fee|payout|discount)/.test(k)) return 'billing';
  if (/(customer|lead|name|phone|address|access|status)/.test(k)) return 'customer';
  return 'operational';
}

/**
 * Build the contract for a proposal.
 *  - displayParams: output of the route's confirmationDisplayParams (curated,
 *    pinned identities by name, never `_`-prefixed internals)
 *  - preview: the proposal-time preview (pins, before/after where known)
 */
const CUSTOMER_UPDATE_TOOL_NAMES = new Set(['update_customer', 'bulk_update_customers']);
// address_line2 included (GH r14 P2): a unit/apartment-only edit runs the
// same executor fan-out (addressSubmitted in both customer executors), so
// it carries the same derived-effect disclosure.
const ADDRESS_UPDATE_KEYS = ['address_line1', 'address_line2', 'city', 'state', 'zip'];

// One entry per excluded terminal stop, as assign_technician /
// swap_tech_assignments report them (`{ id, status, customer? }`): the card
// names WHICH stops stay behind, never just how many (Codex round 3 P1).
function describeSkippedTerminal(skipped) {
  return skipped
    .map((st) => `${st.customer ? `${st.customer} ` : ''}#${st.id} (${st.status || 'terminal'})`)
    .join(', ');
}

// Derived writes the lead-status executors perform BESIDE the status column
// (GH r10 P2): the transition mirrors onto the lead's ad_service_attribution
// funnel row via the monotonic bridge (attribution reporting moves), and a
// lead_activities status-change row is appended (audit history) — both in the
// single (leads-tools updateLeadStatus) and bulk paths. The exact-effects
// contract must disclose them, keyed off the SAME status→stage mapping the
// bridge consumes so the disclosure fires exactly when the funnel write does.
function pushLeadStatusDerivedEffects(push, newStatus, { bulk = false } = {}) {
  const { LEAD_STATUS_TO_FUNNEL_STAGE } = require('../lead-funnel-bridge');
  const stage = LEAD_STATUS_TO_FUNNEL_STAGE[newStatus];
  const each = bulk ? 'each lead' : 'the lead';
  if (stage) {
    // Conditional, not promised (GH r13 P2): the bridge is update-only and
    // best-effort — a lead with no linked ad_service_attribution row is a
    // no-op, and a bridge failure surfaces as a result warning.
    push('operational', `If ${each} has a linked ad-attribution row, its funnel stage advances toward '${stage}' (monotonic — never downgraded; a bridge failure surfaces as a warning); a status-change entry is appended to ${each}'s activity history`);
  } else {
    push('operational', `Appends a status-change entry to ${each}'s activity history`);
  }
}

const CURATED_CARD_LINE_MODULES = Object.freeze({
  set_customer_bill_to: './bill-to-tools',
  set_customer_service_contact: './service-contact-tools',
  update_customer_irrigation: './lawn-irrigation-write-tools',
  save_field_dev_note: './field-dev-notes-tools',
});

function buildContract({ toolName, params, displayParams, preview, summary }) {
  if (tierFor(toolName) === 'unknown') throw new Error('This action has no reviewed approval classification');
  const effects = [];
  const seen = new Set();
  const push = (kind, label, extra = {}) => {
    const key = `${kind}:${label}`;
    if (seen.has(key)) return;
    seen.add(key);
    effects.push({ kind, label, ...extra });
  };
  const propertyAction = PROPERTY_ACTION_TOOL_NAMES.has(toolName);
  const customerEstimateAction = toolName === 'save_customer_estimate';
  if (customerEstimateAction) {
    if (preview.estimate_id) push('operational', `Saved estimate: ${preview.estimate_id}`);
    push('billing', `WaveGuard ${preview.quote_tier} pricing`);
    push('customer', `${preview.customer.name} — ${preview.property.address}`);
    push('operational', `${preview.property.treatable_lawn_sqft} sq ft saved treatable lawn; ${humanKey(preview.property.grass_type)}`);
    for (const line of preview.lines) {
      push('billing', `${humanKey(line.service)}: $${Number(line.per_application).toFixed(2)} per application, ${line.applications} applications per year`);
      if (line.initial) push('billing', `Initial: $${Number(line.initial).toFixed(2)}`);
    }
    for (const cadence of preview.offered_cadences) {
      push('billing', `Customer option${cadence.selected ? ' (selected)' : ''}: ${cadence.applications} applications per year at $${Number(cadence.per_application).toFixed(2)} per application`);
    }
    push('operational', preview.effect);
  }
  if (propertyAction) {
    if (preview?.customer?.name) push('customer', preview.customer.name);
    if (preview?.address) push('customer', `Save property: ${preview.address}`);
    if (preview?.property?.address) push('customer', preview.property.address);
    if (preview?.removed_property?.address) push('customer', `Remove property: ${preview.removed_property.address}${preview.removed_property.label ? ` (${preview.removed_property.label})` : ''}`);
    if (preview?.previous_primary?.address) push('customer', `Previous primary: ${preview.previous_primary.address}`);
    if (preview?.primary_property?.address) push('customer', `New primary: ${preview.primary_property.address}`);
    for (const [field, value] of Object.entries(preview?.changes || {})) {
      if (!['label', 'occupancy_type', 'relationship'].includes(field)) continue; // complete address is shown above
      push('customer', `${humanKey(field)}: ${value === null ? '(cleared)' : field === 'label' ? value : humanKey(value)}`, {
        ...(preview?.before ? { before: preview.before[field] ?? null } : {}), after: value,
      });
    }
    const impacts = Array.isArray(preview?.effects) ? preview.effects : [preview?.effects];
    for (const impact of impacts.filter(Boolean)) push('operational', impact);
  }
  // A null in a customer `updates` map is a WRITE (the field is cleared) —
  // it must render as an effect, never vanish like an absent value.
  if (CUSTOMER_UPDATE_TOOL_NAMES.has(toolName) && displayParams?.updates && typeof displayParams.updates === 'object') {
    displayParams = {
      ...displayParams,
      updates: Object.fromEntries(Object.entries(displayParams.updates).map(([k, v]) => [k, v === null ? '(cleared)' : v])),
    };
  }

  // Before/after pins the proposal already resolved deterministically.
  if (toolName === 'update_lead_status' && preview?.pinned_lead) {
    push('customer', `Lead ${preview.pinned_lead.name}: status ${preview.pinned_lead.current_status} → ${params?.new_status}`, {
      before: preview.pinned_lead.current_status, after: params?.new_status,
    });
    pushLeadStatusDerivedEffects(push, params?.new_status);
  }
  // Lead contact edit: one before/after line per changed field, from the
  // executor's preview diff (only fields that actually differ are written).
  if (toolName === 'update_lead_contact' && preview?.changes && typeof preview.changes === 'object') {
    const who = preview.lead_name ? `Lead ${preview.lead_name}` : 'Lead';
    for (const [field, change] of Object.entries(preview.changes)) {
      const from = change?.from == null ? '(empty)' : String(change.from);
      const to = change?.to == null ? '(cleared)' : String(change.to);
      push('customer', `${who}: ${humanKey(field)} ${from} → ${to}`, { before: from, after: to });
    }
    if (preview.changes.email) {
      // Triage's emailDisagreementConfirmed needs a NON-EMPTY current email
      // as well as the stamp (Codex r2 P2) — clearing does not resolve it.
      push('operational', preview.changes.email.to == null
        ? "Clearing the email also stamps the lead's email-confirmed time, but an open email-disagreement triage card on this lead stays open until a real address is saved"
        : "The email change also stamps the lead's email-confirmed time, which counts as the correction for any open email-disagreement triage card on this lead");
    }
    if (preview.estimates_keep_address) {
      push('operational', 'Estimates already made for this lead keep the address they were made with');
    }
    push('operational', "A contact-updated entry is appended to the lead's activity history; a linked customer account is NOT changed");
  }
  // Pinned recipient (send_sms, reply_via_sms, trigger_review_request pin a
  // phone; send_email_reply pins the email the reply goes to).
  if (preview?.pinned_recipient && (toolName === 'send_sms' || toolName === 'reply_via_sms' || toolName === 'trigger_review_request')) {
    const verb = toolName === 'trigger_review_request' ? 'Send review request to' : 'Text';
    push('comms', `${verb} ${preview.pinned_recipient.name} (…${preview.pinned_recipient.phone_last4 || '????'})`);
  }
  // Replying by SMS to an email also changes inbox state: the source email
  // is marked read and stamped auto_action 'replied_via_sms' (GH r8 P2) —
  // an operational effect on the thread, not just an outbound text.
  if (toolName === 'reply_via_sms' && params?.email_id) {
    push('operational', 'The source email is marked read and tagged replied-via-SMS in the inbox');
  }
  // Blocking scope, resolved exactly as the executor does (GH r8 P1): an
  // email address blocks that one sender; a bare domain blocks the whole
  // domain — the operator must see which one they are approving.
  if (toolName === 'block_sender') {
    const blockAddr = params?.email_address ? String(params.email_address).trim().toLowerCase() : null;
    const blockDom = !blockAddr && params?.domain
      ? String(params.domain).trim().toLowerCase().replace(/^@/, '') : null;
    // An existing same-scope block with a MISSING Gmail filter proposes as
    // a repair (GH r17 P2): the executor re-applies the filter onto the
    // existing row — the card must promise exactly that, not a new block.
    // (A fully intact existing block is refused at proposal, never a card.)
    const repair = params?._existing_block_repair === true;
    if (blockAddr) {
      push('operational', repair
        ? `${blockAddr} is already on the blocklist but its Gmail auto-trash filter is missing — re-applies the filter onto the EXISTING entry (no new blocklist row)`
        : `Auto-trash every future email from ${blockAddr} (Gmail filter + blocklist row); other senders at that domain are unaffected`);
    } else if (blockDom) {
      push('operational', repair
        ? `@${blockDom} is already on the blocklist but its Gmail auto-trash filter is missing — re-applies the filter onto the EXISTING entry (no new blocklist row)`
        : `Auto-trash every future email from ANY sender at @${blockDom} — the ENTIRE domain is blocked (refused for shared/protected provider domains)`);
    }
  }
  if (toolName === 'send_email_reply' && preview?.pinned_recipient) {
    push('comms', `Email reply to ${preview.pinned_recipient.email_masked || 'the sender'}${preview.pinned_recipient.subject ? ` — re: ${preview.pinned_recipient.subject}` : ''}`);
    if (preview.pinned_recipient.linked_customer === false) {
      push('comms', 'Sends to an EXTERNAL (non-customer) recipient — this inbox row is not attributed to a customer');
    }
  }
  // The technician shows once, as the card's "Technician" line (built from
  // the display params), not again as a separate "Assigned to" effect.
  // Single-target mutations name the resolved human (GH r8 P1) — the card
  // hides raw params, so the uuid alone would leave the operator unable to
  // detect a wrong-customer selection before confirming.
  if (preview?.pinned_customer && (toolName === 'create_appointment' || toolName === 'update_customer')) {
    push('customer', `${toolName === 'create_appointment' ? 'Booked for' : 'Customer'}: ${preview.pinned_customer.name}`);
  }
  // A notes edit replaces the whole field; over existing notes the card
  // names what is deleted (Codex r1 on #5675).
  if (toolName === 'update_customer' && preview?.notes_replaced?.before) {
    const after = String(params?.updates?.notes ?? '').trim();
    push('customer', `REPLACES the existing notes — deletes "${preview.notes_replaced.before}" and saves "${after}" in its place`, {
      before: preview.notes_replaced.before, after,
    });
  }
  // A phone change names the number it replaces (the portal sign-in key,
  // owner 2026-10-24): one line from the proposal's own read, in place of
  // the bare new number the field lines below would show.
  if (toolName === 'update_customer' && preview?.phone_replaced && displayParams?.updates
    && Object.prototype.hasOwnProperty.call(displayParams.updates, 'phone')) {
    const { phone: after, ...otherUpdates } = displayParams.updates;
    const before = String(preview.phone_replaced.before ?? '').trim() || '(none)';
    push('customer', `phone: ${before} → ${after}`, { before, after });
    displayParams = { ...displayParams, updates: otherUpdates };
  }
  if (toolName === 'reschedule_appointment' && preview?.pinned_appointment) {
    const a = preview.pinned_appointment;
    const from = `${a.scheduled_date || '?'}${a.time_window ? ` ${a.time_window}` : ''}`;
    const to = `${params?.new_date || '?'}${params?.new_time_window ? ` ${params.new_time_window}` : ''}`;
    push('operational', `Move ${a.service_type || 'visit'}${a.customer_name ? ` for ${a.customer_name}` : ''} (${a.status || 'scheduled'}) from ${from} → ${to}`, {
      before: from, after: to,
    });
    // The move also appends a reschedule_log audit row (GH r16 P2) — a
    // derived write of every confirmed reschedule, so the exact-effects
    // card must carry it, and the executor surfaces a failed append as a
    // warning instead of a bare Done.
    if (preview.series_move) {
      // GATE_IB_SERIES_MOVE (gap #22): every visit of the recurring plan that moves, from the rebooker's own
      // preview; the plan rides the contract too (params._series_move), so the hash binds each line.
      const { seriesCardLines } = require('./series-move');
      for (const line of seriesCardLines(preview.series_move, { reason: params?.reason })) {
        push('operational', line.text, line.before !== undefined ? { before: line.before, after: line.after } : undefined);
      }
    } else {
      push('operational', "A reschedule audit entry is appended to the visit's history after the move (a failed append surfaces as a warning)");
    }
    // A LIVE visit (tech en route / on site) is more than a date move: the
    // executor resets it to confirmed, releases tech/tracker state, and
    // appends lifecycle history — the active field workflow ends.
    if (a.status === 'en_route' || a.status === 'on_site') {
      push('operational', `Ends the active field workflow: status ${a.status} → confirmed, technician/tracker state released, lifecycle history appended`, {
        before: a.status, after: 'confirmed',
      });
    } else if (a.track_rewind === true && params?.new_date && String(params.new_date) !== String(a.scheduled_date)) {
      // Evidence-only rewind on a non-live row (GH r8): a DATE move clears
      // stale tracker stamps + runs cleanup without a status change (the
      // executor's rewind is gated on the day actually changing).
      push('operational', 'Clears stale tracker evidence on this visit (tracker state released, cleanup run; no status change)');
    }
  }
  // Product picker (owner 2026-10-07): the operator's words did not name one product, so the card lists the shortlist and
  // writes nothing. The list itself rides in the contract (product_choices), so the hash covers every product offered.
  const productChoices = toolName === 'adjust_stock' && Array.isArray(preview?.product_choices) ? preview.product_choices : null;
  if (productChoices) {
    const what = String(preview.movement_type || '').replace(/_/g, ' ');
    const entered = preview.entered_quantity != null ? ` ${preview.entered_quantity} ${preview.entered_unit || ''}`.trimEnd() : '';
    push('operational', `Pick the product for this stock change (${what}${entered}). Nothing changes until you pick a product and confirm the next card.`);
  }
  // A stock write always shows what it records and where the count lands (owner 2026-10-05): the product, the amount and unit
  // the operator entered, and the on-hand count before and after in the product's own inventory unit.
  if ((toolName === 'adjust_stock' || (toolName === 'update_restock_request' && params?.action === 'receive'))
    && preview && preview.stock_before != null && preview.stock_after != null) {
    const what = toolName === 'adjust_stock' ? `${String(preview.movement_type || '').replace(/_/g, ' ')}` : 'receive';
    const entered = preview.entered_quantity != null ? ` ${preview.entered_quantity} ${preview.entered_unit || ''}`.trimEnd() : '';
    push('operational', `${preview.product?.name || 'Product'}: ${what}${entered}; on hand ${preview.stock_before} → ${preview.stock_after} ${preview.unit || ''}`.trimEnd(), {
      before: `${preview.stock_before} ${preview.unit || ''}`.trimEnd(), after: `${preview.stock_after} ${preview.unit || ''}`.trimEnd(),
    });
  }
  if (toolName === 'bulk_update_leads') {
    push('customer', `${(params?.lead_ids || []).length} leads: ${params?.current_status} → ${params?.new_status}`, {
      before: params?.current_status, after: params?.new_status,
    });
    pushLeadStatusDerivedEffects(push, params?.new_status, { bulk: true });
  }
  if (toolName === 'approve_price' && preview?.pinned_approval) {
    const a = preview.pinned_approval;
    const price = a.new_price != null ? `$${Number(a.new_price).toFixed(2)}` : 'the proposed price';
    if (params?.action === 'reject') {
      push('operational', `Reject the ${price} price for ${a.product_name || 'this product'}${a.vendor_name ? ` from ${a.vendor_name}` : ''} — no pricing changes`);
    } else {
      push('billing', `Approve ${price}${a.new_quantity ? ` / ${a.new_quantity}` : ''} for ${a.product_name || 'this product'}${a.vendor_name ? ` from ${a.vendor_name}` : ''} — applies vendor pricing, records price history, and recalculates the product's best price`);
    }
  }
  if ((toolName === 'toggle_estimate_v2_view' || toolName === 'toggle_show_one_time_option') && preview?.pinned_estimate) {
    const e = preview.pinned_estimate;
    const what = e.flag === 'use_v2_view' ? 'V2 estimate view' : 'one-time option';
    push('customer', `Estimate ${e.token || e.id}${e.customer_name ? ` (${e.customer_name})` : ''}: ${what} ${e.current ? 'on' : 'off'} → ${e.next ? 'on' : 'off'} (customer-facing)`, {
      before: e.current ? 'on' : 'off', after: e.next ? 'on' : 'off',
    });
  }
  for (const [kind, label] of JOB_EFFECTS[toolName] || []) push(kind, label);
  if (toolName === 'create_appointment') {
    // Booking money + follow-on effects (codex P0/P1 on #3648): the open
    // inspection credit is redeemed post-commit, and reminder rows are
    // registered now but send LATER via the reminder schedule — no
    // confirmation SMS goes out on Confirm.
    // Credit-bearing bookings are refused at proposal (the redemption is
    // claimed post-commit and by the hourly sweep — not pinnable), so a card
    // booking is always approved as credit-free and the executor verifies
    // that inside the booking transaction.
    // The card says nothing about credit when none applies: the executor
    // still re-verifies it under the credit lock at commit.
    // Another visit already overlaps this time (pinned at proposal, owner
    // 2026-10-05): the booking still goes through, as a warning. An overlap
    // that appears AFTER this card refuses the confirm and shows a new card.
    if (preview?.slot_overlap?.already_overlaps) {
      const withVisits = Array.isArray(preview.slot_overlap.with) ? preview.slot_overlap.with : [];
      const first = withVisits[0];
      const who = first ? [first.customer, first.service, first.window].filter(Boolean).join(', ') : '';
      const more = withVisits.length > 1 ? ` (and ${withVisits.length - 1} more)` : '';
      push('operational', who
        ? `Another visit is at this time: ${who}${more}. Both stay on the calendar.`
        : 'Another visit is at this time. Both stay on the calendar.');
    }
    // A booking with a time texts the booking confirmation exactly as a
    // Schedule-screen booking does (owner 2026-09-27); a windowless one
    // registers a non-delivering placeholder: its confirmation is marked
    // handled, so setting a time later re-arms only the 72h/24h reminders.
    push('operational', params?.time_window
      ? 'Sets reminders for 3 days and 1 day before. They skip if the customer turned reminders off, and the 3-day one skips when the visit is sooner. If setup fails, you see a warning.'
      : 'No booking confirmation is sent, because there is no time yet. Reminders (3 days and 1 day before) are set up once a time is added. They skip if the customer turned reminders off. If setup fails, you see a warning.');
  }
  if (toolName === 'bulk_update_customers') {
    push('customer', 'Applies to each listed customer that still resolves at commit — any skipped customer is reported as a warning on this card, never a silent Done');
  }
  // A live (en_route/on_site) stop in a bulk move is more than a date move —
  // the commit resets it to confirmed, releases technician/tracker state,
  // and appends lifecycle history (codex r7 on #3648; same disclosure the
  // single-visit reschedule card carries). The stop statuses ride in the
  // preview, so the two-step fingerprint also binds them.
  if (toolName === 'move_stops_to_day' && Array.isArray(preview?.stops)) {
    const liveStops = preview.stops.filter((st) => st && (st.status === 'en_route' || st.status === 'on_site'));
    if (liveStops.length) {
      const who = liveStops.map((st) => `${st.customer || st.id} (${st.status})`).join(', ');
      push('operational', `Ends the active field workflow for ${liveStops.length} live stop(s) — ${who}: status resets to confirmed, technician/tracker state is released, lifecycle history is appended`);
    }
    // Evidence-only rewinds (GH r8 P1): stale tracker evidence on a
    // non-live stop is cleared by the move (tracker fields reset +
    // post-commit cleanup) without a status change — an input-dependent
    // lifecycle effect the operator is approving. The flag rides the
    // fingerprinted preview, so evidence appearing mid-pending is drift.
    const rewindStops = preview.stops.filter((st) => st && st.track_rewind);
    if (rewindStops.length) {
      const who = rewindStops.map((st) => String(st.customer || st.id)).join(', ');
      push('operational', `Clears stale tracker evidence on ${rewindStops.length} stop(s) — ${who}: tracker state is released and cleanup runs (no status change)`);
    }
    // Grouped moved stops (GH r18 P1): a sole-open-member grouped stop
    // passes eligibility, and the post-move seam then detaches it and
    // dissolves the empty group — disclosed, with membership bound in the
    // fingerprint (grouped_visit_id) and re-asserted by the confirmed pass.
    const groupedStops = preview.stops.filter((st) => st && st.grouped_visit_id);
    if (groupedStops.length) {
      const who = groupedStops.map((st) => String(st.customer || st.id)).join(', ');
      push('operational', `${groupedStops.length} moved stop(s) are the sole open member of a grouped visit — ${who}: the date move also detaches them from that visit and dissolves the now-empty group (a failed repair surfaces as a warning)`);
    }
    // Every moved stop also gets a reschedule_log audit append (GH r19
    // P2) — same disclosure the single-visit reschedule carries; a failed
    // append surfaces in the combined warning.
    push('operational', 'A reschedule audit entry is appended for each moved stop (a failed append surfaces as a warning)');
    // Pinned text recipients (GH r18 P1): with notify_customers the card
    // names each number (last4) the reschedule text goes to — the full
    // number binds the fingerprint and is enforced at the sender's final
    // recipient read.
    if (params?.notify_customers === true) {
      const who = preview.stops
        .map((st) => `${String(st.customer || st.id)} (${st.notify_phone_last4 ? `…${st.notify_phone_last4}` : 'no SMS recipient'})`)
        .join(', ');
      push('comms', `Reschedule texts go to: ${who}`);
    }
  }
  // Grouped stops in a reassignment get seam effects beyond the tech column
  // (GH r14 P1): after commit the visit-group seam either adopts the new
  // technician for the whole visit or detaches the child from its visit,
  // per the group's rules. Membership rides the fingerprinted preview
  // (grouped_visit_id), so joining/leaving a group mid-pending is drift,
  // and the executor re-asserts it pre-lock and under the tech-day locks.
  if (toolName === 'assign_technician' && Array.isArray(preview?.stops)) {
    // Terminal exclusions (Codex round 1 P1): assignTechnician's preview
    // already drops completed/cancelled/skipped/no_show stops out of
    // `preview.stops` and reports them separately as `skipped_terminal` —
    // without this, the operator-facing card never said so, even though
    // the model-facing preview text did.
    // Named, not counted (Codex round 3 P1): the operator approves leaving
    // these exact stops behind, so the card lists each one — the same
    // entries the fingerprint binds.
    if (Array.isArray(preview?.skipped_terminal) && preview.skipped_terminal.length) {
      push('operational', `${preview.skipped_terminal.length} stop(s) are in a terminal status (completed/cancelled/skipped/no_show) and will NOT be reassigned — ${describeSkippedTerminal(preview.skipped_terminal)}`);
    }
    const grouped = preview.stops.filter((st) => st && st.grouped_visit_id);
    if (grouped.length) {
      const who = grouped.map((st) => String(st.customer || st.id)).join(', ');
      push('operational', `${grouped.length} stop(s) belong to grouped visits — ${who}: the reassignment also updates grouped-visit membership (the visit adopts the new technician, or the stop detaches from its visit, per the group's rules; a failed repair surfaces as a warning)`);
    }
    // Route-order reset (GH r19 P2): a stop whose technician actually
    // changes loses its sequence number (NULL appends after the
    // destination day's ordered run until an optimizer places it) —
    // a scheduling mutation the operator is approving.
    const changing = preview.stops.filter((st) => st
      && String(st.current_tech || 'Unassigned') !== String(preview.would_assign_to || ''));
    if (changing.length && preview.would_assign_to) {
      push('operational', `${changing.length} stop(s) actually change technician — their route order is cleared (they append after the destination day's ordered run until the next optimization)`);
    }
  }
  // Same seam disclosure for whole-day swaps (GH r16 P1): the swap preview's
  // stops are an object keyed by technician name; grouped members carry
  // grouped_visit_id, which also binds the fingerprint and the executor's
  // under-lock membership compare.
  if (toolName === 'swap_tech_assignments' && preview?.stops && typeof preview.stops === 'object' && !Array.isArray(preview.stops)) {
    // Terminal exclusions (Codex round 1 P1): swapTechAssignments now
    // collects the terminal rows it excludes from both techs' swappable
    // sets and reports them as `skipped_terminal` — disclose them the same
    // way assign_technician's card does.
    if (Array.isArray(preview?.skipped_terminal) && preview.skipped_terminal.length) {
      push('operational', `${preview.skipped_terminal.length} stop(s) are in a terminal status (completed/cancelled/skipped/no_show) and will NOT be swapped — ${describeSkippedTerminal(preview.skipped_terminal)}`);
    }
    const allSwap = Object.values(preview.stops).flat().filter(Boolean);
    const grouped = allSwap.filter((st) => st.grouped_visit_id);
    if (grouped.length) {
      push('operational', `${grouped.length} swapped stop(s) belong to grouped visits: the swap also updates grouped-visit membership (each visit adopts the new technician, or the divergent stop detaches, per the group's rules; a failed repair surfaces as a warning)`);
    }
    // Both sides' route orders are cleared on reassignment (GH r19 P2) —
    // same scheduling mutation as assign_technician, disclosed.
    if (allSwap.length) {
      push('operational', "Every swapped stop's route order is cleared on both sides — stops append after each day's ordered run until the next optimization");
    }
  }
  if (toolName === 'cancel_appointment' && preview?.cancellation) {
    // The follow-through's money effects, from the rails' own previews.
    const c = preview.cancellation;
    const a = c.appointment || {};
    // The window is shown so two same-day visits for the same customer are
    // distinguishable on the card (Codex round-3 P1) — pinned automatically,
    // since it rides on preview.cancellation.appointment (the impact object
    // cancelImpactsMatch already compares whole). The address is shown too
    // (Codex round-4 P1): switch_appointment_property can move a visit to a
    // DIFFERENT saved property than the customer's primary one, so naming
    // only the customer would leave the operator guessing which house this
    // cancels — also pinned automatically, same reasoning.
    push('operational', `Cancel ${a.service_type || 'visit'} on ${a.scheduled_date || '?'}${a.window ? `, ${a.window}` : ''}${a.customer_name ? ` for ${a.customer_name}` : ''}${a.address ? ` at ${a.address}` : ''}`, {
      before: a.status || null, after: 'cancelled',
    });
    // Wording states what the rails GUARANTEE, not the best case: a charge
    // may still land in review (office alerted), a hold may be parked for
    // the rebooked visit instead of released, and a void is skipped when
    // money is in flight or the invoice sits on a finalized statement.
    if (c.fee?.blocked_by_invoice) {
      // visit-cancellation-followthrough.js throws before either card rail
      // when an invoice still holds money after the void — no charge, no
      // release, office alerted. Stated first so no fee sentence below can
      // promise a charge the commit will skip.
      push('billing', 'No late-cancel fee is charged and no card hold is released automatically — an invoice for this visit still holds money after the void, so the office is alerted to review the fee');
    } else if (c.fee?.applies) {
      const amt = c.fee.amount != null ? `$${Number(c.fee.amount).toFixed(2)}` : 'the agreed';
      push('billing', c.fee.unresolved
        ? `A late-cancel fee MAY be charged to the card on file (${amt} — lane state could not be verified; unresolved outcomes go to office review)`
        : `Late-cancel fee of ${amt} will be charged to the card on file (a failed charge goes to office review, never silently dropped)`);
    } else if (c.fee?.rail === 'card_hold') {
      // Frozen disposition (pinned in the fingerprint), not a disjunction.
      push('billing', c.fee.hold_disposition === 'parked'
        ? 'No late-cancel fee (outside the fee window) — the card hold is PARKED for the rebooked visit'
        : 'No late-cancel fee (outside the fee window) — the card hold is RELEASED');
    } else if (c.fee?.rail && c.fee.rail !== 'none') {
      push('billing', 'No late-cancel fee (outside the fee window) — the appointment-card agreement is released');
    }
    for (const inv of c.invoices || []) {
      const total = inv.total != null ? `$${Number(inv.total).toFixed(2)}` : '';
      const restored = [
        Number(inv.credit_applied) > 0 ? `$${Number(inv.credit_applied).toFixed(2)} account credit` : null,
        Number(inv.deposit_credit) > 0 ? `$${Number(inv.deposit_credit).toFixed(2)} deposit credit` : null,
      ].filter(Boolean);
      const restoredText = restored.length ? `; ${restored.join(' and ')} restored` : '';
      push('billing', `Void invoice ${inv.invoice_number || inv.id} (${inv.status}${total ? `, ${total}` : ''})${restoredText} — skipped for office review if a payment is in flight, it sits on a finalized statement, or its amounts change first${c.with_effects && inv.payment_intent ? '; its open card payment attempt is cancelled first (no charge, no refund)' : ''}`);
    }
    if ((c.invoices || []).length && !c.with_effects) {
      push('billing', 'Only the invoices listed above are voided — anything created after this card is left for office review');
    }
    // GATE_IB_CANCEL_WITH_EFFECTS: Confirm replays the Dispatch cancel for this one visit, so every effect of that
    // handler is stated here: the open invoices it voids (above), the invoices it leaves alone, and the linked visits.
    if (c.with_effects) {
      push('operational', 'Runs the Dispatch cancel for this one visit only (not the series)');
      const voidedIds = new Set((c.invoices || []).map((inv) => String(inv.id)));
      for (const inv of c.linked_invoices || []) {
        if (voidedIds.has(String(inv.id))) continue;
        push('billing', `Invoice ${inv.invoice_number || inv.id} (${inv.status}) stays as it is — nothing to void`);
      }
      for (const visit of c.linked_visits || []) {
        push('operational', `Also cancels the linked follow-up visit${visit.service_type ? ` (${visit.service_type})` : ''}${visit.scheduled_date ? ` on ${visit.scheduled_date}` : ''}, with no text for it`);
        if (visit.technician_notice === 'may_notify') {
          push('comms', `Tech ${visit.technician_name || 'assigned to it'} may be notified of the cancellation for ${visit.scheduled_date || 'that day'} ${visit.service_type || 'visit'} (tech home card + push)`);
        }
      }
    }
    // Inspection-credit reversal (appointment-cancel-impact.js's read-only
    // mirror of inspection-credit.reverseInspectionCreditForBooking): most
    // cancels have nothing redeemed against them (null, nothing pushed). A
    // redeemed offer either reverses for its exact amount, or is deferred to
    // office review (an unresolved invoice / a lookup failure) — the SAME
    // two outcomes the real reversal reaches; a rebind (a live alternate
    // booking or series child still earns it) is a no-op the card need not
    // disclose as a billing effect, so it is skipped here (it stays in the
    // pinned structure). A reversal takes the credit back out of the
    // customer's balance; when that balance was already spent the real
    // reversal refuses and alerts the office, which the sentence states.
    for (const credit of c.inspection_credit_reversal || []) {
      const amt = `$${Number(credit.amount).toFixed(2)}`;
      if (credit.deferred) {
        push('billing', `A ${amt} inspection credit tied to this booking is NOT reversed at cancel — an invoice for this visit still holds money, so the office is alerted`);
      } else if (credit.would_reverse) {
        push('billing', `The ${amt} inspection credit this booking earned is taken back out of the customer's account balance (if it was already spent, the office is alerted to collect or write it off)`);
      }
    }
  }

  // Two-step tools resolve the REAL target/state in their preview (the
  // product and before/after stock, the ordered stops, the record to be
  // created) — that resolution, not just the model's inputs, is what the
  // operator approves. Surface it (capped for the card; the fingerprint
  // below covers it exactly) alongside the display params.
  // Overflow/long lines are NOT dropped: the complete text lives in
  // more_effects (rendered under "Show more" on the card) and the whole
  // preview is hashed via preview_fingerprint.
  const moreEffects = [];
  // Bulk lead update: the operator approves the ACTUAL pinned set — every
  // name rides in full under "Show more", and the contract carries a
  // fingerprint of the complete id list (two sets with the same count and
  // first-ten names can never hash alike).
  if (toolName === 'bulk_update_leads' && Array.isArray(preview?.all_names) && preview.all_names.length) {
    for (const n of preview.all_names) moreEffects.push({ kind: 'customer', label: String(n) });
    push('customer', `All ${preview.all_names.length} lead names are listed under "Show more"`);
  }
  // Bulk customer update: same rule (codex r7 on #3648) — the card hides
  // raw params once a contract exists, so opaque UUIDs alone would leave
  // the operator unable to tell WHO gets edited. The route resolves every
  // pinned id to a name (fail-closed) and the full list rides here.
  if (toolName === 'bulk_update_customers' && Array.isArray(preview?.all_customer_names) && preview.all_customer_names.length) {
    for (const n of preview.all_customer_names) moreEffects.push({ kind: 'customer', label: String(n) });
    push('customer', `All ${preview.all_customer_names.length} customer names are listed under "Show more"`);
  }
  // reprice_future_visits: each visit that changes (date, service, old price ->
  // new price), each visit left alone and why, and that no customer message is
  // sent (reprice-visits-tools.js cardLines).
  if (toolName === 'reprice_future_visits' && Array.isArray(preview?.visits)) {
    for (const line of require('./reprice-visits-tools').cardLines(preview)) push(line.kind, line.text);
  }
  // book_plan_visits: the customer and address, the service and cadence, every planned visit date, the technician, the
  // price per visit, and whether the first visit's confirmation text goes (book-plan-visits-tools.js cardLines).
  for (const line of OWN_CARD_LINES[toolName]?.(preview) || []) push(line.kind, line.text);
  // repair_closeout: one effect per planned step (server-owned labels), plus
  // the open items the confirm will NOT touch — never a flattened dump of
  // the plan object.
  if (toolName === 'repair_closeout' && Array.isArray(preview?.steps)) {
    push('customer', `Visit: ${preview.visit || preview.service_id} — ${preview.customer_name || preview.customer_id || 'customer unresolved'}`);
    for (const st of preview.steps) {
      push(['comms', 'billing'].includes(st.kind) ? st.kind : 'operational', String(st.effect || st.step));
    }
    if (Array.isArray(preview.manual) && preview.manual.length) {
      push('operational', `Not touched (${preview.manual.length}): ${preview.manual.map((m) => m.fact).join(', ')}`);
    }
  }
  // remove_saved_payment_method: the ordered steps ("Step n of m" — the card
  // sorts lines by kind then label, so the numbering keeps them in order),
  // then the removal notes and the Auto Pay note; the notice emails ride the
  // customer-contact line below.
  if (toolName === 'remove_saved_payment_method' && Array.isArray(preview?.steps)) {
    for (const st of preview.steps) push('billing', String(st.effect || st.step));
    const notes = preview.disclosures || {};
    if (notes.bank_note) push('billing', notes.bank_note);
    if (notes.holds_appointment?.text) push('billing', notes.holds_appointment.text);
    if (notes.hold_lookup_failed) push('billing', "Couldn't check whether this card holds an upcoming appointment");
    if (preview.autopay_note) push('billing', preview.autopay_note);
    if (preview.customer_emails?.summary) push('comms', String(preview.customer_emails.summary));
  }
  // accept_estimate: what the plan starts, the bill line by line, what it
  // books, and every customer message (owner ruling 2026-10-07, Q5), as the
  // tool's own card_lines. The card sorts lines by kind then label, so each
  // label leads with its topic.
  if (toolName === 'accept_estimate' && Array.isArray(preview?.card_lines)) {
    for (const l of preview.card_lines) push(l.kind, l.label, l.before !== undefined ? { before: l.before, after: l.after } : {});
  }
  // record_payment: the invoice, the money and that no receipt is sent.
  if (toolName === 'record_payment' && preview?.preview === true) {
    for (const line of require('./record-payment-tools').cardLines(toolName, preview)) push(line.kind, line.text);
  }
  // convert_lead: the lead, the customer, the matches, every change and that nothing is sent.
  if (toolName === 'convert_lead' && preview?.preview === true) {
    for (const line of require('./lead-convert-tools').cardLines(toolName, preview)) push(line.kind, line.text);
  }
  // schedule_sms: the exact text, the customer and number, the From number and the send time in words.
  if (toolName === 'schedule_sms' && preview?.preview === true) {
    for (const line of require('./schedule-sms-tools').cardLines(toolName, preview)) push(line.kind, line.text);
  }
  // void_invoice: the invoice, what the void does and that nothing is sent.
  if (toolName === 'void_invoice' && preview?.preview === true) {
    for (const line of require('./void-invoice-tools').cardLines(toolName, preview)) push(line.kind, line.text);
  }
  // switch_visit_to_annual_prepay: the customer, the year's price, the invoice it voids, what pays it and that nothing is sent.
  if (toolName === 'switch_visit_to_annual_prepay' && preview?.preview === true) {
    for (const line of require('./prepay-switch-tools').cardLines(toolName, preview)) push(line.kind, line.text);
  }
  // The invoice edit cards: the invoice, each change before -> after, what it does and that nothing is sent.
  if (['edit_invoice', 'archive_invoice', 'unarchive_invoice', 'unvoid_invoice'].includes(toolName) && preview?.preview === true) {
    for (const line of require('./invoice-edit-tools').cardLines(toolName, preview)) push(line.kind, line.text, line.before !== undefined ? { before: line.before, after: line.after } : {});
  }
  // The invoice reminder cards: what each does, and for send-now and schedule the channel, the masked recipient and the message.
  if (['pause_invoice_reminders', 'resume_invoice_reminders', 'stop_invoice_reminders', 'send_invoice_reminder_now', 'schedule_invoice_send'].includes(toolName) && preview?.preview === true) {
    for (const line of require('./invoice-reminder-tools').cardLines(toolName, preview)) {
      if (line.more) moreEffects.push({ kind: line.kind, label: line.text });
      else push(line.kind, line.text);
    }
  }
  // The payment-plan cards: each installment, that no card is charged, the customer email, and the reminders.
  if (['create_payment_plan', 'cancel_payment_plan'].includes(toolName) && preview?.preview === true) {
    for (const line of require('./payment-plan-tools').cardLines(toolName, preview)) {
      if (line.more) moreEffects.push({ kind: line.kind, label: line.text });
      else push(line.kind, line.text);
    }
  }
  // compose_email: To, From, subject, the exact body (the whole text under "Show more" when long) and every effect of the send.
  if (toolName === 'compose_email' && preview?.preview === true) {
    for (const line of require('./compose-email-tools').cardLines(toolName, preview)) {
      if (line.more) moreEffects.push({ kind: line.kind, label: line.text });
      else push(line.kind, line.text);
    }
  }
  // create_invoice: the customer, every line, the totals, and that the draft is not sent.
  if (toolName === 'create_invoice' && preview?.preview === true) {
    for (const line of require('./create-invoice-tools').cardLines(toolName, preview)) push(line.kind, line.text);
  }
  // set_customer_bill_to / set_customer_service_contact / update_customer_irrigation: curated lines from their own module preview.
  if (preview?.preview === true && CURATED_CARD_LINE_MODULES[toolName]) {
    for (const line of require(CURATED_CARD_LINE_MODULES[toolName]).cardLines(toolName, preview)) push(line.kind, line.text);
  }
  // The Agent Review draft cards: the exact text, the recipient (name and masked number) and the message it answers.
  if (['approve_agent_review_draft', 'revise_agent_review_draft', 'ignore_agent_review_draft'].includes(toolName) && preview?.preview === true) {
    for (const line of require('./agent-review-tools').cardLines(toolName, preview)) push(line.kind, line.text);
  }
  // resolve_dispatch_alert: the alert, when it was raised, the visit, customer and technician, and every effect of the Resolve.
  if (toolName === 'resolve_dispatch_alert' && preview?.preview === true) {
    for (const line of require('./dispatch-alert-tools').cardLines(toolName, preview)) push(line.kind, line.text);
  }
  // unblock_sender: the address or domain, when and why it was blocked, its block count and every effect of the unblock.
  if (toolName === 'unblock_sender' && preview?.preview === true) {
    for (const line of require('./unblock-sender-tools').cardLines(toolName, preview)) push(line.kind, line.text);
  }
  // link_customer_family / unlink_customer_family: both profiles, the family before and after, and every effect.
  if (['link_customer_family', 'unlink_customer_family'].includes(toolName) && preview?.preview === true) {
    for (const line of require('./family-link-tools').cardLines(toolName, preview)) push(line.kind, line.text);
  }
  // send_estimate: the estimate, the masked recipients, the channel, the exact message and the totals.
  if (toolName === 'send_estimate' && preview?.preview === true) {
    for (const line of require('./estimate-send-tools').cardLines(toolName, preview)) {
      if (line.more) moreEffects.push({ kind: line.kind, label: line.text });
      else push(line.kind, line.text);
    }
  }
  // send_invoice: invoice, money and who is contacted.
  if (toolName === 'send_invoice' && preview?.preview === true) {
    // Lines flagged `more` (every invoice line past the first few) ride in full under "Show more".
    for (const line of require('./invoice-action-tools').cardLines(toolName, preview)) {
      if (line.more) moreEffects.push({ kind: line.kind, label: line.text });
      else push(line.kind, line.text);
    }
  }
  // propose_admin_edit: the edit, each field's before and after, and what it does not do.
  if (toolName === 'propose_admin_edit' && preview?.preview === true) {
    for (const line of require('./admin-write-tools').cardLines(preview)) {
      if (line.more) moreEffects.push({ kind: line.kind, label: line.text });
      else push(line.kind, line.text);
    }
  }
  // correct_invoice_address: what the rewrite does and does not touch.
  if (toolName === 'correct_invoice_address' && preview?.does) {
    push('billing', String(preview.does));
    push('operational', String(preview.does_not));
    push('operational', 'A critical before/after audit row is written with the change');
  }
  if (!CURATED_PREVIEW_TOOL_NAMES.has(toolName) && !propertyAction && !customerEstimateAction && WRITE_TWO_STEP_TOOL_NAMES.has(toolName) && preview && typeof preview === 'object') {
    let shown = 0;
    for (const [k, v] of Object.entries(preview)) {
      if (PREVIEW_NOISE_KEYS.has(k) || String(k).startsWith('_') || VOLATILE_KEY_RE.test(k)) continue;
      const d = describe(v, 1);
      if (d === null) continue;
      const line = `${humanKey(k)}: ${d}`;
      const kind = kindFor(toolName, k);
      if (shown >= PREVIEW_EFFECT_LINES) { moreEffects.push({ kind, label: line }); continue; }
      if (line.length > PREVIEW_EFFECT_CHARS) {
        push(kind, `${line.slice(0, PREVIEW_EFFECT_CHARS - 1)}…`);
        moreEffects.push({ kind, label: line });
      } else {
        push(kind, line);
      }
      shown += 1;
    }
    if (moreEffects.length) push('operational', `(+${moreEffects.length} more — see "Show more"; pinned exactly, confirm re-checks them)`);
  }

  // Every curated display line is an effect the operator is approving —
  // one level of plain-object params flattens to its own lines (so an
  // update_customer card says WHAT changes), deeper structure is described
  // in full rather than dropped.
  // The booking card's field names read as words with a capital ("When",
  // "Service", "Price"); other tools keep their existing lowercase labels.
  const keyLabel = (k) => {
    const words = humanKey(k);
    return toolName === 'create_appointment' ? words.charAt(0).toUpperCase() + words.slice(1) : words;
  };
  for (const [k, v] of Object.entries(propertyAction || customerEstimateAction ? {} : (displayParams || {}))) {
    if (k.startsWith('_')) continue;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const [k2, v2] of Object.entries(v)) {
        if (String(k2).startsWith('_')) continue;
        const s = describe(v2, 1);
        if (s !== null) push(kindFor(toolName, k2), `${humanKey(k2)}: ${s}`);
      }
      continue;
    }
    const s = describe(v, 1);
    if (s !== null) push(kindFor(toolName, k), `${keyLabel(k)}: ${s}`);
  }

  // Deterministic ripples the Confirm also covers (customer-email-fanout /
  // customer-contact-fanout): an email/name/phone change syncs to other
  // surfaces. These are mandatory disclosures — encoded as effects, not
  // left in the free-text summary.
  const isCustomerUpdate = toolName === 'update_customer' || toolName === 'bulk_update_customers';
  // Field PRESENCE, not truthiness (GH r8 P2): the executors treat
  // `email !== undefined` as an email submission, so explicitly CLEARING an
  // email (null) runs the same fan-out and must carry the same disclosure.
  if (isCustomerUpdate && params?.updates?.email !== undefined) {
    const n = toolName === 'bulk_update_customers' ? (params?.customer_ids || []).length : 1;
    push('customer', `${n > 1 ? `For each of ${n} customers: ` : ''}${require('../customer-email-fanout').EMAIL_FANOUT_DISCLOSURE}`);
  }
  // Deterministic ripples of a customer update the executors always run —
  // disclosed so the card is the complete effect set. The open-artifact set
  // an address rewrite touches is resolved at commit (see Known limit).
  if (CUSTOMER_UPDATE_TOOL_NAMES.has(toolName)) {
    const upd = params?.updates && typeof params.updates === 'object' ? params.updates : {};
    if (ADDRESS_UPDATE_KEYS.some((k) => upd[k] !== undefined)) {
      push('customer', 'Address change also clears saved coordinates (re-geocoding is ATTEMPTED after commit, best-effort — a failure leaves coordinates empty until the next geocode pass), updates the primary property record, and rewrites the address on open leads/estimates that still match the OLD address (that set is resolved at commit)');
    }
    if (upd.pipeline_stage) {
      push('customer', `Stage → ${upd.pipeline_stage} also stamps lifecycle fields (active, member_since, churned_at/churn_reason, pipeline_stage_changed_at) derived from the customer's stage at commit`);
    }
    // Churn billing disarm (GitHub Codex #4684 r4, widened Codex #4715
    // r1/r3): a stage move to 'churned' runs churnGuardOrRepair
    // (customer-lifecycle-guard.js) at commit — REFUSE (bulk: skip and
    // report) when findLiveFutureVisit still finds a future OR in-progress
    // (en_route/on_site) visit OR an ongoing recurring-plan anchor with no
    // seeded next occurrence, an active prepay term, or an unpaid
    // annual-prepay invoice is still on file; otherwise wind billing down
    // through cancellation-processor.js's disarmCustomerBillingFields +
    // disarmPaymentRails. The generic stage line above never named this —
    // the operator was confirming a smaller action than the one committed.
    // Codex #4715 r3 P2: churnGuardOrRepair skips those live-visit/term/
    // invoice checks entirely (churnGuardApplies) on a REPEAT save of a row
    // ALREADY churned with customer-level billing ALREADY off — it only
    // repairs the independent payment rails (payment_methods.autopay_enabled
    // / payments.next_retry_at) unconditionally, never refusing. The card
    // must not promise a re-check that does not happen on that row.
    if (upd.pipeline_stage === 'churned') {
      const n = toolName === 'bulk_update_customers' ? (params?.customer_ids || []).length : 1;
      const prefix = n > 1 ? `For each of ${n} customers: ` : '';
      const refusalClause = toolName === 'bulk_update_customers'
        ? 'skipped at commit and reported back (not updated), never silently'
        : 'REFUSED at commit';
      push('billing', `${prefix}Turns off Auto Pay on the customer and on every saved payment method, clears the next charge date and any armed failed-payment retry, and sets active to false (any active in this request is ignored) — ${refusalClause} if a future or in-progress visit or an ongoing recurring plan, an active prepay term, or an unpaid annual-prepay invoice is still on file; an already-churned customer whose billing is already off is not re-checked — only saved-method Auto Pay and armed retries are repaired`);
    }
  }
  // A monthly-rate edit shows the whole bill, line by line (owner 2026-10-06):
  // monthly_rate is every service's monthly price summed, so "$41.33 →
  // $60.33" alone hid that a pest plan was being replaced by a lawn price.
  if (toolName === 'update_customer' && preview?.rate_change) {
    const rc = preview.rate_change;
    const { money } = require('./rate-change');
    for (const line of rc.lines || []) {
      push('billing', `${line.label}: ${money(line.before)} → ${money(line.after)} a month${line.after === 0 && line.before > 0 ? ' (drops off the bill)' : ''}`, {
        before: money(line.before), after: money(line.after),
      });
    }
    push('billing', `Monthly bill total: ${money(rc.total_before)} → ${money(rc.total_after)}${rc.replaces_whole_bill ? ' (replaces the whole bill)' : ''}`, {
      before: money(rc.total_before), after: money(rc.total_after),
    });
    // The tier-upgrade email (below) states the new monthly rate, so the
    // card must not also say that no notice goes.
    if (!preview.tier_upgrade_email) push('billing', 'No price-change notice is sent to the customer');
  }
  // Billing type + per-application fee (owner D5 2026-10-06,
  // billing-mode-change.js): before -> after in words, what the next visits
  // are charged, and that no customer message is sent.
  if (toolName === 'update_customer' && preview?.billing_change) {
    const bc = preview.billing_change;
    if (bc.billing_type) push('billing', `Billing type: ${bc.billing_type.before} → ${bc.billing_type.after}`, bc.billing_type);
    if (bc.fee) push('billing', `Per-application fee: ${bc.fee.before} → ${bc.fee.after}`, bc.fee);
    for (const line of bc.next_visits || []) push('billing', line);
    push('billing', 'No customer message is sent');
  }
  // Tier-upgrade email (owner 2026-10-08, GATE_IB_TIER_UPGRADE_EMAIL): decided
  // at proposal time by tier-upgrade-email.js and pinned on the stored params;
  // absent whenever the gate is off or the card does not qualify.
  const tierUpgradeEmail = toolName === 'update_customer' && !!preview?.tier_upgrade_email;
  if (tierUpgradeEmail) push('comms', require('./tier-upgrade-email').cardLine(preview.tier_upgrade_email));
  // Billing-lane stamp (#3140): the executors stamp billing_mode
  // 'monthly_membership' on any affected row the update leaves with a
  // membership tier + positive monthly rate and no billing lane, and notify
  // the owner. Disclose whenever the update touches those fields — the
  // executor's own documented contract.
  if (isCustomerUpdate
    && (params?.updates?.waveguard_tier !== undefined || Number(params?.updates?.monthly_rate) > 0)) {
    push('billing', "Any affected customer left with a membership tier + positive monthly rate and no billing lane gets billing_mode stamped 'monthly_membership' in the same write, and an owner notification to verify the lane is attempted (best-effort — a notification failure is logged, the stamp itself stands)");
  }

  // Name/phone fan-out runs on the single-customer path only (the bulk
  // executor propagates email alone) — disclose exactly what runs.
  if (toolName === 'update_customer'
    && (params?.updates?.first_name !== undefined || params?.updates?.last_name !== undefined || params?.updates?.phone !== undefined)) {
    const ContactFanout = require('../customer-contact-fanout');
    // codex round-5 P2: the hold-clear clause only describes what a PHONE
    // edit does — appending it for a name-only update promised a hold lift
    // that never happens.
    push('customer', params?.updates?.phone !== undefined
      ? `${ContactFanout.CONTACT_FANOUT_DISCLOSURE} ${ContactFanout.CONTACT_FANOUT_PHONE_HOLD_CLAUSE}`
      : ContactFanout.CONTACT_FANOUT_DISCLOSURE);
  }
  // The shared-phone mark clear is a server-derived effect of a phone edit,
  // single or bulk (codex #6268 r8/r9): bound into the contract so Confirm covers it.
  if ((toolName === 'update_customer' || toolName === 'bulk_update_customers') && params?.updates?.phone !== undefined) {
    push('customer', require('../shared-phone-link').SHARED_PHONE_MARK_CLEAR_DISCLOSURE);
  }

  // Grouped-visit ripple of a reschedule (GH r12 P1): a pinned visit_id
  // only reaches a card when the row is the SOLE open member of its visit
  // (multi-member and frozen visits are refused at proposal) — the
  // executor's post-move seam then detaches the row and dissolves the
  // empty group. DATE moves only (GH r13 P2): a same-day window edit of a
  // sole member keeps the date matching its parent, so
  // handleChildStopChanged retains membership (empty sibling set counts
  // as overlapping) and just recomputes the visit window — no detach, no
  // dissolve, no disclosure. Same date-gate as the tracker-rewind effect
  // above. visit_id rides the appointment fingerprint either way, so a
  // membership change during the pending window drifts to preview_changed
  // instead of executing undisclosed.
  if (toolName === 'reschedule_appointment' && preview?.pinned_appointment?.visit_id) {
    if (params?.new_date && String(params.new_date) !== String(preview.pinned_appointment.scheduled_date)) {
      push('operational', 'This service is the sole open member of a grouped visit — the date move also detaches it from that visit and dissolves the now-empty group');
    } else {
      // Same-day edit (GH r17 P2): the seam KEEPS a date-matching sole
      // member grouped and recomputes the parent visit's time window from
      // its members — a service_visits write the card must still disclose.
      push('operational', "This service is the sole open member of a grouped visit — the edit also recomputes the parent visit's time window (membership is kept)");
    }
  }

  // An email change may re-send the newsletter double-opt-in confirmation
  // to the customer (updateCustomer → resendPendingConfirmation when the
  // fan-out finds a pending confirmation) — a customer-facing send. The
  // re-send is post-commit fire-and-forget BY CONTRACT (#3084 r47), so the
  // card must describe it as attempted, never promised (GH r12 P2): the
  // helper declines on a superseded confirmation, a do-not-contact or
  // suppression veto, a verification failure, or a delivery failure, and
  // the tool result does not report its outcome.
  const emailChangeMayContact = (toolName === 'update_customer' || toolName === 'bulk_update_customers') && !!params?.updates?.email;
  if (emailChangeMayContact) {
    push('comms', 'If a newsletter confirmation is pending for this customer, a re-send of the double-opt-in email to the NEW address is attempted after commit — best-effort: a do-not-contact/suppression veto, a superseded confirmation, or a delivery failure each stop it, and the result does not report whether it sent');
  }
  // Email replies contact the CUSTOMER only when the pinned inbox row is
  // attributed to one (GH r17 P2) — vendor/partner replies are outbound
  // mail, not customer contact.
  const emailReplyToCustomer = toolName === 'send_email_reply' && preview?.pinned_recipient?.linked_customer === true;
  // compose_email contacts a CUSTOMER only when the address belongs to one on file; to anyone else it is outbound mail.
  const composeToCustomer = toolName === 'compose_email' && preview?.pinned_recipient?.linked_customer === true;
  // A timed Intelligence Bar booking texts its confirmation (owner 2026-09-27).
  const bookingConfirmationText = toolName === 'create_appointment' && !!params?.time_window;
  // cancel_appointment's own SHARED status-writer hook (GATE_CANCEL_NOTICE_HOOK,
  // job-status.js) may text the customer a cancellation notice — a real
  // effect this card must disclose, never silently claim away (Codex
  // round-1 P1/P2: the card must never say "no customer message" when the
  // existing hook can still send one). 'none' means the hook definitely
  // does not engage for this visit (off, nothing to claim, or an
  // unconditional merged-slot suppression); anything else — today only
  // 'may_send' — discloses it. See appointment-cancel-impact.js /
  // job-status.js#previewCancellationNoticeVerdict for the exact rule.
  const cancelCustomerNotice = toolName === 'cancel_appointment'
    ? (preview?.cancellation?.customer_notice || 'none') : 'none';
  // GATE_IB_CANCEL_WITH_EFFECTS: the Dispatch handler composes the cancellation text itself; the card shows the exact
  // text (customer_text.body) and Confirm sends notifyCustomer as the card shows it.
  const cancelEffects = toolName === 'cancel_appointment' && preview?.cancellation?.with_effects === true
    ? preview.cancellation : null;
  const cancelTextGoesOut = cancelEffects !== null && cancelEffects.notify_customer === true && cancelEffects.customer_text?.would_send === true;
  const notifiesCustomer = toolName === 'move_stops_to_day'
    ? params?.notify_customers === true
    : (contactsCustomer(toolName, preview) || emailReplyToCustomer || composeToCustomer || emailChangeMayContact || bookingConfirmationText
      // A repair plan that queues a report email or receipt contacts the
      // customer through the delivery workers.
      || (toolName === 'repair_closeout' && preview?.notifies_customer === true)
      // The portal's own Auto Pay-off / payment-method-removed notices, only
      // when their gate is on and an email is on file (the plan says which).
      || (toolName === 'remove_saved_payment_method' && preview?.notifies_customer === true)
      // The membership-started email (and an autosent termite agreement), only
      // when the preview found they will go out; each rides its own comms line.
      || (!!PREVIEW_CONTACT_LABELS[toolName] && preview?.notifies_customer === true)
      || tierUpgradeEmail
      || cancelCustomerNotice !== 'none' || cancelTextGoesOut);
  // "Will" only for tools whose whole point is the send; the conditional
  // double-opt-in path says "may" (GH r12 P2) — notifies_customer and the
  // irreversibility derivation stay conservative either way.
  if (notifiesCustomer) {
    let contactLabel = contactsCustomer(toolName, preview) || emailReplyToCustomer || toolName === 'move_stops_to_day' || toolName === 'repair_closeout'
      ? 'Customer will be contacted'
      : 'Customer may be contacted (conditional double-opt-in re-send only)';
    if (toolName === 'remove_saved_payment_method') contactLabel = String(preview?.customer_emails?.summary || contactLabel);
    contactLabel = PREVIEW_CONTACT_LABELS[toolName] || contactLabel;
    if (toolName === 'cancel_appointment' && cancelCustomerNotice !== 'none') {
      // Evidence-independent wording (Codex round-3 P1, fixing a round-3
      // push finding: the FIRST draft of this line asserted precise,
      // evidence/survivor-dependent mechanics — "right away if already
      // delivered", "never sent if another live visit covers them" — built
      // on exactly the mutable DB-backed conditions cancelCustomerNotice
      // deliberately stopped checking (round-2/round-3b: a live survivor,
      // or whether a reminders row exists, can both change before commit).
      // An operator could be told a notice will "never" send when it
      // actually does. This wording asserts nothing about WHEN or whether
      // any specific condition rules it out — only that the hook may text
      // the customer for this visit, matching what the verdict actually
      // knows.
      contactLabel = 'The customer MAY be texted a cancellation notice by the existing notice system, depending on conditions at the moment it processes the cancellation';
    }
    // A timed booking's confirmation is shown as short lines (owner
    // 2026-10-06); the three below carry the same conditions as the old
    // one-sentence text.
    let bookingConfirmationLines = null;
    if (bookingConfirmationText) {
      bookingConfirmationLines = [
        'Booking confirmation goes out by text or email, per their settings.',
        'No confirmation if they turned it off or were already confirmed for another visit at this time.',
        'Texts after 8 PM wait until 8 AM; an email goes right away.',
      ];
      // Codex r2 on #5093 (P1): only the SMS leg holds for the 8 AM-8 PM
      // send window (appointment-reminders.js reminderSendWindowHold — 'email'
      // is never held, and the 'both' channel sends its email leg right away
      // and defers only the text). The old wording said the WHOLE
      // confirmation waited until 8 AM, which is false for an email-only or
      // email+text customer.
    }
    // Derived from the PINNED recipient set for batch moves (GH r21 P2):
    // a stop pinned with no SMS recipient cannot be texted — the card
    // must not claim an impossible send and then warn about it after.
    if (toolName === 'move_stops_to_day' && Array.isArray(preview?.stops)) {
      const missing = preview.stops.filter((st) => st && !st.notify_phone_last4).length;
      if (missing && missing === preview.stops.length) {
        contactLabel = 'No stop has an SMS recipient — NO customers will be texted by this move';
      } else if (missing) {
        contactLabel = `Customers with a pinned SMS recipient will be texted; ${missing} stop(s) have no SMS recipient and will NOT be texted`;
      }
    }
    if (bookingConfirmationLines) bookingConfirmationLines.forEach((line) => push('comms', line));
    // The tier-upgrade email has its own line above; an email change on the
    // same card has its own double-opt-in line too.
    else if (cancelTextGoesOut) {
      // One line per approved recipient with the exact text: Confirm sends these bodies and no others.
      for (const r of cancelEffects.customer_text.recipients || []) {
        push('comms', `Text to the ${r.role || 'primary'} contact ending ${r.phone_last4 || '????'}, if they can receive texts: "${String(r.body)}"`);
      }
    } else if (!tierUpgradeEmail) push('comms', contactLabel);
  }

  if (cancelEffects && !cancelTextGoesOut) {
    const why = cancelEffects.notify_customer !== true ? 'cancelled without a text, as asked'
      : cancelEffects.customer_text?.reason === 'no_reminder_record' ? 'this visit has no reminder record, so no text is composed'
        : 'no cancellation text can be composed for this visit';
    push('comms', `No cancellation text goes to the customer (${why})`);
  } else if (cancelTextGoesOut) {
    push('comms', 'To cancel without a text, ask for "cancel without a text" and a new card is shown');
  }

  // cancel_appointment's assigned-technician cancel notice
  // (tech-visit-notifications.js#notifyVisitCancelled, wired unconditionally
  // into every transitionJobStatus cancel) is staff comms, not a customer
  // effect — disclosed separately from notifiesCustomer above (Codex round-5
  // P2: a real side effect the card stayed silent about). 'none' means the
  // gate is off, no technician is assigned, or the assigned technician IS
  // the confirming actor (silent for their own cancel); 'may_notify'
  // discloses it, in the same evidence-independent "may" register as the
  // customer notice above rather than promising a certain send.
  const cancelTechnicianNotice = toolName === 'cancel_appointment'
    ? (preview?.cancellation?.technician_notice || 'none') : 'none';
  if (cancelTechnicianNotice !== 'none') {
    push('comms', 'The assigned technician MAY get a cancelled-visit notice (tech home card + push) by the existing tech-notifications system, depending on conditions at the moment it processes the cancellation');
  }

  // transitionJobStatus auto-resolves this visit's open overdue-family
  // dispatch alerts (tech_late / unassigned_overdue) inside the cancel
  // (dispatch-alerts.js#autoResolveOverdueAlertsForJob). Alert creation does
  // not lock the visit, so a count frozen at proposal can't be exact at
  // commit (Codex round-10 P2) — disclosed as a standing conditional effect
  // instead (Codex round-9 P2 asked for the disclosure).
  if (toolName === 'cancel_appointment') {
    push('operational', 'Closes any open running-late / unassigned-overdue dispatch alert for this visit at the moment it is cancelled');
  }

  // Canonical order (kind, then label) so the contract — and therefore its
  // hash — never depends on param key order. The card groups by kind anyway.
  const KIND_RANK = { comms: 0, billing: 1, customer: 2, operational: 3 };
  effects.sort((x, y) => (KIND_RANK[x.kind] - KIND_RANK[y.kind]) || (x.label < y.label ? -1 : x.label > y.label ? 1 : 0));

  return {
    version: CONTRACT_VERSION,
    tool: toolName,
    tier: tierFor(toolName),
    action_label: productChoices ? 'Choose the product' : (ACTION_LABELS[toolName] || humanKey(toolName)),
    effects,
    ...(productChoices ? { product_choices: productChoices.map((choice) => ({ ...choice })) } : {}),
    // Irreversibility is derived, not just allowlisted: anything that sends
    // an outbound message (customer texts on a notifying move, the tax
    // advisor's admin SMS) or spends externally (price research) cannot be
    // undone from the portal.
    // Input-dependent irreversibility rides on the preview: a merge whose
    // fold the duplicates-queue undo refuses says revertible_from_queue:false,
    // and a merge that CANCELS a customer's Stripe checkout session is
    // irreversible whatever the database undo can do — the canceled
    // PaymentIntent cannot be restored, and the customer's payment link is
    // dead (codex #4348 r7 P2).
    // schedule_sms contacts the customer but is not "cannot be undone": the queued text is cancelable until it sends.
    irreversible: IRREVERSIBLE_TOOL_NAMES.has(toolName) || (notifiesCustomer && toolName !== 'schedule_sms') || toolName === 'run_tax_advisor' || toolName === 'run_price_lookup'
      // The Bill action writes a 'billed' visit disposition no portal path
      // removes (voiding the draft leaves the visit "already handled").
      || (toolName === 'repair_closeout' && Array.isArray(preview?.steps) && preview.steps.some((st) => st.step === 'bill_visit'))
      || preview?.financial_effects?.revertible_from_queue === false
      || cancelsStripeCheckoutSession(preview)
      // A GrowthBook environment toggle and a Railway gate that was plain
      // 'true' / 'false' are undone by confirming the opposite value. A gate
      // that was unset or held another value cannot be put back by this
      // tool (it never deletes a variable or writes anything but true/false).
      || (toolName === 'set_railway_gate' && preview?.prior_kind !== 'boolean'),
    notifies_customer: notifiesCustomer,
    notifies_technician: cancelTechnicianNotice !== 'none' || (preview?.cancellation?.linked_visits || []).some((v) => v.technician_notice === 'may_notify'),
    summary: summary || null,
    ...(moreEffects.length ? { more_effects: moreEffects } : {}),
    ...(toolName === 'bulk_update_leads' && Array.isArray(params?.lead_ids)
      ? { targets_fingerprint: crypto.createHash('sha256').update(JSON.stringify([...params.lead_ids].map(String).sort())).digest('hex') }
      : {}),
    ...(toolName === 'bulk_update_customers' && Array.isArray(params?.customer_ids)
      ? { targets_fingerprint: crypto.createHash('sha256').update(JSON.stringify([...params.customer_ids].map(String).sort())).digest('hex') }
      : {}),
    // Proposal-time pins the confirm re-checks (recipient phone/email,
    // appointment state) also bind the hash so the card can't drift.
    ...(preview?.pinned_recipient ? { pinned_recipient: preview.pinned_recipient } : {}),
    ...(preview?.pinned_customer ? { pinned_customer: preview.pinned_customer } : {}),
    ...(preview?.notes_replaced ? { pinned_notes_replaced: preview.notes_replaced } : {}),
    ...(preview?.phone_replaced ? { pinned_phone_replaced: preview.phone_replaced } : {}),
    ...(preview?.pinned_appointment ? { pinned_appointment: preview.pinned_appointment } : {}),
    // The exact structured effect set (fee amount, invoice ids/credit_applied,
    // inspection-credit offer ids/amounts) — not just its formatted text
    // above — so two different effect sets that happen to render identical
    // sentences (rare, but possible with a rounded dollar amount) can never
    // hash alike. cancel_appointment's commit path recomputes this same
    // shape (appointment-cancel-impact.js) and refuses on any mismatch.
    ...(toolName === 'cancel_appointment' && preview?.cancellation ? { pinned_cancellation: preview.cancellation } : {}),
    ...(preview?.pinned_approval ? { pinned_approval: preview.pinned_approval } : {}),
    ...(preview?.pinned_estimate ? { pinned_estimate: preview.pinned_estimate } : {}),
    // The card caps/truncates preview lines for presentation only — the
    // contract (and so its hash) still covers the COMPLETE resolved preview
    // through this fingerprint, so two plans that share a visible prefix
    // can never hash to the same contract.
    ...(WRITE_TWO_STEP_TOOL_NAMES.has(toolName) && preview && typeof preview === 'object'
      ? { preview_fingerprint: previewFingerprint(preview) }
      : {}),
  };
}

// Deterministic stringify (sorted keys) so the hash is stable across JSON
// property ordering — same approach as pending-actions.paramsHash.
function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function contractHash(contract) {
  return crypto.createHash('sha256').update(stableStringify(contract)).digest('hex');
}

// Strip plumbing + volatile keys (recursively) so two previews of the same
// resolved effect set hash identically, and any real difference (target,
// order, amount, before/after state) does not.
function normalizePreview(value, depth = 0) {
  // Arrays are hashed as SETS: target lists come from SQL without ORDER BY,
  // so an unchanged set can arrive in a new order at confirm. Genuinely
  // ordered plans (route optimization) carry an explicit `position` on each
  // element, so order still binds through the element itself.
  if (Array.isArray(value)) {
    return value.map((v) => normalizePreview(v, depth + 1))
      .sort((a, b) => (stableStringify(a) < stableStringify(b) ? -1 : 1));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      // Domain record versions bind approval while remaining hidden from the card.
      if ((String(k).startsWith('_') && k !== '_version') || VOLATILE_KEY_RE.test(k)) continue;
      if (depth === 0 && PREVIEW_NOISE_KEYS.has(k) && k !== 'matches' && k !== 'preview' && k !== 'action') continue;
      out[k] = normalizePreview(v, depth + 1);
    }
    return out;
  }
  return value;
}

/**
 * Execution pin for two-step writes: the confirmed run re-resolves its
 * target from stored params, so the proposal-time preview is fingerprinted
 * and /confirm-action re-runs the preview and refuses on drift — one
 * approval = one exact resolved effect set (owner ruling 8).
 */
function previewFingerprint(preview) {
  return crypto.createHash('sha256').update(stableStringify(normalizePreview(preview || {}))).digest('hex');
}

module.exports = {
  CONTRACT_VERSION,
  tierFor,
  activityLabel,
  buildContract,
  contractHash,
  previewFingerprint,
  IRREVERSIBLE_TOOL_NAMES,
  CUSTOMER_CONTACT_TOOL_NAMES,
};
