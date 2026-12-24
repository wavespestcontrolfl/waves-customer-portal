/**
 * The notification settings page, as staff read it: two lanes (Office, Tech), their sections, and one row per alert.
 * alert-choices.js reads and saves the choices; alert-settings-catalog.test.js fails when an alert is missing here.
 *
 *   alert(key, name, options)   Ring, List or Off. `key` is a registry trigger or a technician kind (alert-sounds.js).
 *     claims    bell rows of these categories that carry no trigger key follow this alert's switch
 *     ringOnly  a phone banner with no bell row of its own: Ring or Off
 *   group(id, name, about, categories)   everything else, by category: All, Main or Off.
 */
const alert = (key, name, { claims = [], ringOnly = false } = {}) => ({ key, name, claims, ringOnly });
const group = (id, name, about, categories) => ({ id, name, about, categories });

const OFFICE = [
  { name: 'People',
    alerts: [
      alert('new_lead', 'New lead', { claims: ['new_lead'] }),
      alert('new_lead_email', 'Lead from email'),
      alert('new_lead_quote', 'Lead from the website'),
      alert('lead_call_reminder', 'Lead still not called', { ringOnly: true }),
      alert('promise_chaser', 'Lead calling back, promise owed'),
      alert('lead_callback_reminder', 'Callback in 15 minutes'),
      alert('sms_reply', 'Customer text', { claims: ['inbound_sms'] }),
      alert('sms_operational_followup', 'Text still needs action'),
      alert('customer_email_received', 'Customer email', { claims: ['inbound_email'] }),
      alert('customer_missed_call', 'Missed call', { claims: ['missed_call'] }),
      alert('customer_voicemail_callback', 'Voicemail', { claims: ['voicemail_callback'] }),
      alert('portal_ask', 'Asked in the app', { ringOnly: true }),
      alert('call_commitment_overdue', 'Overdue promise'),
      alert('live_call_next_step', 'Next step after a call', { claims: ['live_call_next_step'] }),
      alert('live_call_upset', 'Upset caller, live', { claims: ['live_call_upset'] }),
      alert('relay_hot_lead', 'Urgent caller'),
      alert('relay_unbooked_call', 'Assistant call, not booked'),
      alert('sandy_transfer_no_context', 'Transfer without details'),
      alert('review_praise_card', 'Happy reply, ask for a review', { claims: ['review_praise_card'] }),
      alert('new_job_application', 'Job application', { claims: ['job_application'] }),
      alert('job_interview_booked', 'Interview booked'),
      alert('job_applicant_reply', 'Applicant replied'),
      alert('job_application_withdrawn', 'Applicant withdrew'),
      alert('customer_landline_from_call', 'New customer has a landline', { claims: ['customer_landline_from_call'] }),
    ],
    groups: [
      group('leads', 'Leads', 'quotes owed, walk-ups, ad spend', ['lead']),
      group('customers', 'Customers', 'duplicates, profile changes, account deletions', ['customer', 'customer_promotion_review', 'customer_retention', 'service-prefs']),
      group('calls', 'Calls and texts', 'unsent texts, missed recordings, reschedule trouble', ['alert', 'comms', 'live_call_reminder', 'call']),
      group('reviews', 'Reviews', 'low ratings, new reviews to link', ['review', 'review_low_rating']),
    ] },
  { name: 'Money',
    alerts: [
      alert('estimate_accepted', 'Estimate accepted online'),
      alert('estimate_email_accepted', 'Estimate accepted by email'),
      alert('one_tap_purchase_completed', 'Bought in one tap'),
      alert('call_phone_yes', 'Booked on a call'),
      alert('bundle_quote_requested', 'Bundle quote asked'),
      alert('estimate_stuck', 'Customer stuck on an estimate', { claims: ['estimate_stuck'] }),
      alert('payment_failed', 'Payment failed'),
      alert('bill_payment_error', 'Checkout failed'),
      alert('dispute_opened', 'Chargeback', { claims: ['dispute'] }),
      alert('estimate_deposit_reconcile_needed', 'Deposit not credited'),
      alert('payment_succeeded', 'Payment received'),
      alert('payment_refunded', 'Refund issued'),
      alert('estimate_expired', 'Estimate expired'),
      alert('card_spend_alert', 'Card spend'),
      alert('card_spend_daily_digest', 'Daily card summary'),
    ],
    groups: [
      group('billing', 'Billing', 'stuck Auto Pay, visits not billed, refunds, tech billing, Zelle and checks', ['billing', 'billing_lane_review', 'payment']),
      group('estimates', 'Estimates', 'accepted, declined, viewed, review needed', ['estimate', 'estimate_converted', 'estimate_measurement_review', 'estimate_hot_view', 'estimate_change_request']),
      group('payouts', 'Payouts', 'failed payouts, deposits', ['payout']),
      group('payroll', 'Payroll', 'failed paychecks, missed time', ['payroll']),
      group('taxes', 'Taxes', 'filing dates, monthly close', ['tax']),
    ] },
  { name: 'Visits',
    alerts: [
      alert('reservice_self_booked', 'Booked a re-service'),
      alert('relay_reservice_filed', 'Assistant booked a re-service'),
      alert('open_visits_nudge', 'Open visits at day end', { ringOnly: true }),
      alert('service_report_delivery_failed', 'Report not sent'),
      alert('service_report_pdf_failed', 'Report file failed'),
      alert('service_report_token_mint_failed', 'Report link failed'),
      alert('completion_sms_failed', 'Finished text not sent'),
      alert('job_complete', 'Job finished'),
    ],
    groups: [
      group('schedule', 'Schedule', 'reschedule requests, booking checks, reminders not sent', ['schedule', 'appointment']),
      group('conflicts', 'Conflicts', 'two visits in one slot, plan moves to check', ['schedule_conflict']),
      group('service', 'Service', 'cancellations, plan holds, visits left open, WDO reports', ['service', 'stale_visit_sweep', 'wdo_report_attention']),
      group('photos', 'Photos', 'customer photos before a visit', ['visit_prep_photos']),
      group('stock', 'Truck and stock', 'missing tools, restock, truck photos', ['truck_kit', 'truck_photo_check', 'inventory']),
      group('gates', 'Gate codes', 'codes to review', ['access_codes']),
    ] },
  { name: 'Company',
    alerts: [
      alert('waiting_summary', 'Morning summary', { ringOnly: true }),
      alert('estimate_call_today', 'Estimates to call today', { ringOnly: true }),
      alert('regulatory_email_alert', 'Tax and government mail'),
      alert('twilio_failure', 'Texts or calls not sending'),
      alert('credential_expiring_soon', 'License expiring'),
      alert('newsletter_autopilot_draft', 'Newsletter ready'),
      alert('newsletter_proof_blocked', 'Newsletter blocked'),
      alert('newsletter_proof_sent', 'Newsletter sent for approval'),
      alert('newsletter_proof_approved', 'Newsletter approved'),
      alert('newsletter_autopilot_skipped', 'Newsletter skipped'),
      alert('event_sources_unhealthy', 'Event sources down'),
      alert('seo_sync_failed', 'Website search sync failed'),
      alert('property_lookup_canary_failed', 'Property lookup failed'),
    ],
    groups: [
      group('system', 'System', 'connections down, AI cost, access tokens', ['system', 'token_alert', 'credential', 'llm_cost']),
      group('email', 'Email', 'complaints, mail rescued from spam', ['email_digest', 'email_alert', 'email_rescue', 'email_rescue_review']),
      group('marketing', 'Marketing', 'newsletter delivery, social posts, content', ['newsletter', 'content', 'social_compliance_rejected']),
      group('ai', 'AI reports', 'weekly findings, prompt changes, call checks', ['ops_digest', 'knowledge', 'agents', 'typed_decisions', 'call_pipeline_drift', 'eval_regression']),
    ] },
];

const TECH = [
  { name: 'Route',
    alerts: [
      alert('tech_leave_now', 'Leave now'),
      alert('tech_visit_assigned', 'New visit'),
      alert('tech_visit_rescheduled', 'Visit moved'),
      alert('tech_visit_cancelled', 'Visit cancelled'),
      alert('tech_visit_unassigned', 'Visit given to someone else'),
      alert('tech_visit_later', 'Change after tomorrow'),
      alert('tech_block', 'Route block coming up'),
      alert('tech_storm', 'Storm near next stop'),
      alert('tech_weather', 'Heat or wind'),
    ] },
  { name: 'Customers',
    alerts: [
      alert('tech_line_call', 'Missed call on my number'),
      alert('tech_line_voicemail', 'Voicemail on my number'),
      alert('tech_line_text', 'Text on my number'),
      alert('tech_customer_text', 'Text from my customer'),
      alert('tech_treat_today', 'Approved Treat today'),
      alert('tech_photos', 'Customer photos'),
      alert('tech_watering', 'Lawn needs watering in'),
    ] },
  { name: 'Day',
    alerts: [
      alert('tech_office_message', 'Message from the office'),
      alert('tech_clock_in', 'Not clocked in'),
      alert('tech_last_stop', 'Finish the last stop'),
      alert('tech_evening', 'Evening: open visits and clock out'),
      alert('tech_stop_added', 'Stop added after clock-out'),
      alert('tech_truck_clock', 'Truck clocked me in or out'),
    ] },
  { name: 'Wins',
    alerts: [
      alert('tech_wins', 'Sale, review or commission'),
      alert('tech_recap', 'Weekly recaps'),
    ] },
];

const officeAlerts = OFFICE.flatMap((section) => section.alerts);
const techAlerts = TECH.flatMap((section) => section.alerts);
const GROUPS = OFFICE.flatMap((section) => section.groups);
const ALERTS = new Map([...officeAlerts, ...techAlerts].map((row) => [row.key, row]));
// category -> the alert whose switch its untagged rows follow.
const CLAIMED = new Map(officeAlerts.flatMap((row) => row.claims.map((category) => [category, row.key])));

module.exports = { OFFICE, TECH, GROUPS, ALERTS, CLAIMED, OFFICE_KEYS: officeAlerts.map((row) => row.key) };
