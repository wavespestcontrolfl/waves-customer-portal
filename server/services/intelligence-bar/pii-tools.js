/**
 * Tools whose inputs or results carry customer PII (names, phones, emails,
 * addresses, coordinates, message bodies, or provider text that can echo
 * them). The route logs only field names for these and marks requests that
 * used them so query telemetry is redacted.
 *
 * Membership is derived from the scope catalog: EVERY tool whose declared
 * scope is not `none` is a PII tool (plus the few `none` tools named in
 * SCOPE_NONE_PII_TOOL_NAMES below, whose free-form input can carry PII), because a non-`none` scope means the
 * tool reaches customer-identifying rows (a hand-kept inventory missed
 * readers such as get_ar_aging and get_open_commitments, which return names
 * and phone numbers). The reviewed names below document WHY specific tools
 * carry PII; the registry test asserts each of them has a non-`none` scope,
 * so a reclassification to `none` cannot silently drop one from redaction.
 */
const REVIEWED_PII_TOOL_NAMES = new Set([
  'query_customers',
  'get_customer_detail',
  'get_schedule_view',
  'get_my_route',
  'create_customer',
  'switch_appointment_property',
  'update_property_access',
  'add_house_note',
  // A technician's own words to the office, which can name a customer.
  'message_office',
  'add_customer',
  'book_visit',
  'cancel_my_visit',
  'change_linked_visits',
  'change_visit_price',
  'take_visit_payment',
  'remember_customer_decision',
  // cancel_plan previews/results echo the customer's name and free-text note.
  'cancel_plan',
  // repair_closeout previews name the customer and masked recipients.
  'repair_closeout',
  // resend_receipt previews name the customer and masked recipients.
  'resend_receipt',
  // The customer-link writes name the customer and a masked number/inbox,
  // and return a customer-facing bearer URL + SMS line.
  'create_customer_link',
  // send_autopay_setup_link names the customer and a masked number/inbox; its
  // result never carries the setup link.
  'send_autopay_setup_link',
  // The billing writes name the customer, a card's last four, and an invoice's
  // printed address (before and after).
  'remove_saved_payment_method',
  'correct_invoice_address',
  // accept_estimate previews name the customer and a masked email.
  'accept_estimate',
  // send_estimate previews name the customer, masked recipients and the exact message text.
  'send_estimate',
  // record_payment previews name the customer, the invoice and masked receipt recipients.
  'record_payment',
  // convert_lead previews name the lead and the customer, a masked phone, the email and both addresses.
  'convert_lead',
  // void_invoice previews name the customer and the invoice.
  'void_invoice',
  // refund_payment previews name the customer and the payment.
  'refund_payment',
  // charge_saved_card previews name the customer and the saved method.
  'charge_saved_card',
  // apply_account_credit previews name the customer and their credit balance.
  'apply_account_credit',
  // change_invoice_amounts previews name the customer and their invoice lines.
  'change_invoice_amounts',
  // switch_visit_to_annual_prepay previews name the customer, the visit and the invoices.
  'switch_visit_to_annual_prepay',
  // schedule_sms previews name the customer, the last four digits of the number and the exact text.
  'schedule_sms',
  // mark_en_route previews name the customer, the visit and any other customer still marked On site.
  'mark_en_route',
  // split_visit previews name the customer and the services at the stop.
  'split_visit',
  // label_visit_photo previews name the customer and hold what he said about their home.
  'label_visit_photo',
  // complete_visit previews name the customer and can quote what they reported.
  'complete_visit',
  // place_call previews name the person and show their number.
  'place_call',
  // send_contract previews name the customer and show their email or phone.
  'send_contract',
  // new_contract previews name the customer and show the whole document.
  'new_contract',
  // The invoice edit cards name the customer and the invoice (edit_invoice also its title and notes).
  'edit_invoice',
  'archive_invoice',
  'unarchive_invoice',
  'unvoid_invoice',
  // The invoice reminder and payment-plan previews name the customer and the invoice, with masked recipients.
  'pause_invoice_reminders',
  'resume_invoice_reminders',
  'stop_invoice_reminders',
  'send_invoice_reminder_now',
  'schedule_invoice_send',
  'create_payment_plan',
  'cancel_payment_plan',
  // compose_email previews carry the recipient's name and address and the whole message.
  'compose_email',
  // add_visit_service previews name the customer and the visit's address.
  'add_visit_service',
  // create_invoice previews name the customer and city.
  'create_invoice',
  // set_customer_bill_to previews name the customer, the payer and the invoices.
  'set_customer_bill_to',
  // set_customer_service_contact previews name the customer and each contact's phone and email.
  'set_customer_service_contact',
  // get_lawn_stop_context names the customer and property irrigation settings.
  'get_lawn_stop_context',
  // A customer's visit prices, bills and texts (tech-account-reads.js).
  'get_visit_prices',
  'get_customer_billing',
  'get_customer_texts',
  // update_customer_irrigation previews name the customer, property address, and irrigation settings.
  'update_customer_irrigation',
  // The Agent Review draft tools name the customer, a masked number and the message bodies.
  'list_agent_review_drafts',
  'approve_agent_review_draft',
  'revise_agent_review_draft',
  'ignore_agent_review_draft',
  // resolve_dispatch_alert previews name the customer and technician; unblock_sender previews carry the blocked address.
  'resolve_dispatch_alert',
  'unblock_sender',
  // link_customer_family / unlink_customer_family previews name both profiles and their addresses.
  'link_customer_family',
  'unlink_customer_family',
  'get_stop_details',
  'get_recent_completions',
  'get_unanswered_threads',
  'get_conversation_thread',
  'search_messages',
  'get_call_log',
  'list_call_partners',
  'get_partner_call_history',
  'send_sms',
  // Lead write tools accept/echo lead names, and their ambiguity and bulk
  // previews return candidate names + phone last4 — taint so telemetry is
  // redacted like the comms tools (codex P1 on the pinning round).
  'update_lead_status',
  'bulk_update_leads',
  // update_lead_contact accepts and echoes a lead's name, phone and email
  // (before → after on the preview) — same PII class.
  'update_lead_contact',
  // block_sender inputs/results carry the full sender address (pre-push
  // P1) — redact its telemetry like the comms tools.
  'block_sender',
  'draft_sms_reply',
  'draft_sms',
  'lookup_property',
  'find_similar_estimates',
  'match_existing_customer',
  'create_pending_estimate',
  // Accepts a customer-phone identifier and echoes the customer name —
  // same PII class as the other estimate tools (codex P1 on #2947).
  'set_estimate_presentation',
  // compute_estimate carries the full service address + selected lead id —
  // same PII class as lookup_property and the draft writer.
  'compute_estimate',
  // Recall returns verbatim past conversation turns (which may embed
  // customer PII and carry taint markers) and its query is operator-typed.
  'search_ib_history',
  // W0B proposal pins put the resolved customer name (reschedule visit,
  // review-request recipient, estimate owner) into the model-visible tool
  // result — redact like the other identity-bearing writes.
  'reschedule_appointment',
  'trigger_review_request',
  'toggle_estimate_v2_view',
  'toggle_show_one_time_option',
  // The W0B bulk proposal resolves EVERY target id to the customer's full
  // name in the model-visible result (fail-closed name listing) — taint so
  // telemetry and thread history redact like the other bulk tools (GH r8 P1).
  'bulk_update_customers',
  // Their proposals now pin the resolved customer NAME into the
  // model-visible preview (GH r8 — uuid-only cards were unreviewable), and
  // update_customer's updates map carries emails/phones/names anyway.
  'update_customer',
  'create_appointment',
  'create_agent_estimate_draft', // AGENT_ESTIMATE_WRITE_TOOL in the route
  // Email tools return sender names/addresses and message bodies, and reply
  // inputs carry the drafted body — same class of PII as the comms tools.
  'get_inbox_summary',
  'search_emails',
  'get_email_thread',
  'draft_email_reply',
  'send_email_reply',
  'reply_via_sms',
  'get_stock_movements',
  // Railway runtime logs can echo customer identifiers from app logging —
  // redact like any other PII-bearing tool result.
  'get_railway_logs',
  // Sentry reports with sendDefaultPii — issue titles, culprits, and event
  // messages/values can embed customer emails, phones, or request data.
  'get_sentry_top_issues',
  'get_sentry_new_issues',
  'get_sentry_issue_detail',
  // Twilio results carry recipient phone numbers (and alert texts can echo
  // them) — redact like the comms tools.
  'get_twilio_alerts',
  'get_twilio_failed_messages',
  // SendGrid suppression results are lists of customer email addresses —
  // redact like the comms tools.
  'get_email_suppressions',
  'check_email_suppression',
  // Trip start/end points trace customer service stops, and managed-agent
  // session titles are app-authored and can reference leads/customers.
  'get_truck_trips',
  'get_managed_agent_runs',
  // Recorded job errors are provider messages that can echo request
  // payloads (Twilio errors embed phone numbers) — the ledger masks digit
  // runs at record time, and telemetry redacts as defense in depth.
  'get_scheduled_job_health',
  // PaymentIntent descriptions are app-written and can embed customer names
  // or invoice references — redact like the other billing-adjacent tools.
  'get_stripe_payment_intents',
  // GrowthBook feature rules expose raw targeting `condition` predicates,
  // which are arbitrary attribute strings that can embed customer emails or
  // user identifiers — keep them out of query telemetry.
  'get_growthbook_features',
  'get_growthbook_experiments',
  // Owner Field Dev Inbox notes are free-form text + record IDs across customers.
  'list_field_dev_notes',
  // The stored wording of a staff document, pay letters included.
  'read_staff_document',
]);

// Tools whose scope is `none` (they read no customer rows) but whose
// free-form INPUT can hold a name, phone number or email: the operator types
// what to look for. Their parameters stay out of logs and telemetry anyway.
//   find_admin_reads  the `query` words ("Smith autopay", "941-555-0100")
//   find_admin_edits  the same, for the reviewed edit list
const SCOPE_NONE_PII_TOOL_NAMES = new Set([
  'find_admin_reads',
  'find_admin_edits',
  // Free-form owner field dev note writes can reference a customer name or address.
  'save_field_dev_note',
  'draft_staff_document',
  'issue_staff_document',
  // A refusal repeats the operator's words, which can hold a customer's name or address.
  'save_shelf_counts',
  // The request is the operator's own words.
  'make_chart',
  // A staff member's name and sign-in email.
  'staff_login',
]);

const { READ_SCOPES, WRITE_SCOPES, toolsWithScope } = require('./scope-policy');
const PII_TOOL_NAMES = new Set([
  ...REVIEWED_PII_TOOL_NAMES,
  ...SCOPE_NONE_PII_TOOL_NAMES,
  ...[...new Set([...READ_SCOPES, ...WRITE_SCOPES])].filter(scope => scope !== 'none').flatMap(scope => toolsWithScope(scope)),
]);

module.exports = { PII_TOOL_NAMES, REVIEWED_PII_TOOL_NAMES, SCOPE_NONE_PII_TOOL_NAMES };
