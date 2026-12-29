# SMS "Reply STOP to opt out." policy

Owner rulings 2026-08-10 and 2026-09-11. This is the rule the two sweep
migrations implement (`20260810000060_stop_line_off_customer_transactional`,
`20260911000010_stop_line_off_remaining_transactional`).

## The mechanism is never in question

STOP is registered on the approved A2P campaign, enforced by Twilio
number-level opt-out, and detected again by
`server/services/messaging/opt-out-detector.js`. Anyone can opt out of any
message whether or not the line is printed. What follows is only about the
**visible disclosure**.

## Two tests, in this order

A template carries the line if EITHER test says yes.

**1. Is the message selling something?**
Copy that pitches a purchase — an add-on, an upgrade, a referral reward — is
marketing, and consent to service texts is not consent to marketing texts.
The recipient already being a customer does not change this; the *content*
decides.

**2. Is this our first text to someone who is not a customer yet?**
A cold first touch — an inbound caller, a lead form, a name a referrer gave
us — gets the disclosure. Once there is a booking and a relationship, later
operational texts do not.

Everything else is transactional and goes without the line. Printing it on a
receipt or an en-route text invites people to opt out of the messages they
actually need.

## Current keep-list

| Template | Why |
| --- | --- |
| `recipient_optin_request` | The CTIA opt-in copy itself. Note it is the one template that does not use the standard sentence — it reads "Reply YES to confirm, STOP to opt out, HELP for help." A search for the literal `Reply STOP to opt out` will not find it. |
| `missed_call`, `lead_auto_reply_biz`, `voicemail_quote_link`, `booking_abandonment_recovery`, `lead_consultation_link` | Lead first contact — not a customer yet. |
| `job_offer_sent`, `job_offer_reminder` | Seeded with the line (2026-11-19 and 2026-11-21), though the applicant is known by then. |
| `job_application_received`, `job_application_received_es` | First text to an applicant's phone — a stranger, same as a lead's first touch. `job_interview_invite` and `job_interview_confirmation` are transactional to a known applicant already mid-process and go without the line. |
| `estimate_sent`, `estimate_updated`, `estimate_sent_yard_finding`, `estimate_sent_yard_finding_photo`, `estimate_extended`, `quote_wizard_booking_invite` | Estimate delivery / program entry; the recipient is often still a prospect. |
| `assessment_report_link` | A photo assessment report sent by a staff tap (`GATE_ASSESSMENT_ESTIMATE_PAGE`); the recipient is often a prospect from the lawn or pest photo funnel. |
| `referral_invite` | A stranger the referrer named. |
| `referral_nudge` | A $25-off pitch — marketing content. |
| Hardcoded lawn-program-overview body in `server/routes/admin-service-outlines.js` | Sent against an estimate; audience can be `lead`. |
| Hardcoded bodies in `server/services/`: `walkup-link-text.js`, `cold-text-auto-reply.js`, `mail/home-text-to-book.js`, `voicemail-lead-sms.js`, `new-lead-phone-sms-drip.js`, `lead-response-tools.js`, `lead-call-reply-ring.js`, `call-visit-recipient.js` | First texts to a person who is not a customer yet, or whom a caller named. |

One code path already applies the rule conditionally and is correct as
written: `server/services/document-contract-delivery.js` prints the line only
when `smsPurpose` is a marketing purpose.

## Inactive rows that keep the line if they are ever reactivated

These are disabled in production today, so no sweep has touched them, but each
one would pass a test above the moment it went live. Treat the list as part of
the keep-list, not as leftovers to clean up:

- `estimate_followup_unviewed`, `estimate_followup_viewed`,
  `estimate_followup_final`, `estimate_followup_expiring` — estimate chasers,
  and the recipient is often still a prospect.
- `seasonal_reactivation` — a win-back pitch to a lapsed customer.

## Deliberate exceptions

`upsell_add_service` and `upsell_tier_upgrade` pitch a paid add-on to an
existing WaveGuard member, which test 1 would keep. The owner ruled on
2026-09-11 that a member hearing about their own plan is account servicing,
and had the line removed. Recorded here so it is not "fixed" back by
accident.

`missed_call_text_back` (services/missed-call-text-back.js) would pass test 2
— an unknown caller with no customer record is a cold first touch — but the
owner ruled on 2026-09-26 that a caller who dialed US first is different from
a lead form or a referrer's name: "they called us." No disclosure line.
Recorded here so it is not "fixed" onto the keep-list by accident.

The office composer's referral insert (`server/services/composer-customer-links.js`
`buildReferralLink`; words in `server/services/referral-step2.js`
`composerReferralLine`) states the friend's referral credit while
`GATE_REFERRAL_STEP2` is on, which test 1 would keep. The owner ruled on
2026-11-22 ("no line") that it goes without the disclosure: a person in the
office puts the line into a message to one customer and sends it. The line
comes from the Communications composer's Insert Link sheet, or from the
Intelligence Bar's `create_customer_link`, which builds the line on the
operator's confirm and sends nothing; the text then goes out through
`send_sms` on the operator's confirm, or as a draft the operator sends.
Recorded here so the line is not "fixed" onto it by accident. The texts Waves
sends by itself about the reward (`referral_invite`, `referral_nudge`) keep
the line.

## Adding a template

Seed it without the line unless one of the two tests above says otherwise.
`server/tests/stop-line-off-remaining-transactional-migration.test.js` pins
both keep-lists as they stood at that sweep. The template editor refuses to drop the
line from `lead_consultation_link` and `assessment_report_link` only
(`REQUIRED_STOP_LINE_KEYS` in `server/routes/admin-sms-templates.js`); add a new
lead first-contact key there.

## Writing a sweep migration

Two traps, both found the hard way:

- **The body is not evidence of what you changed.** A row that already
  equalled your post-sweep text is indistinguishable from one you rewrote, so
  a body-only `down()` will print the line onto copy you never touched.
  Record the rows `up()` actually rewrote (`system_settings`, keyed on the
  migration's own stamp) and restore only those.
- **A DB-gated test may assert the seeded body.** Suites that run against the
  full migrated chain read the body *after* your sweep. Assert against the
  swept text, not the raw seed.
