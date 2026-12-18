/**
 * Feature Gates — Human-in-the-loop safety layer
 *
 * Every integration that touches real customers or third-party services
 * is gated behind a flag. In production, these default to OFF until
 * Adam manually enables them after verifying each one works.
 *
 * Set these as environment variables on Railway:
 *   GATE_REMINDER_24H_ALWAYS_EMAIL=true (owner 2026-12-18 "ok go", $0/mo within existing SendGrid plan, dark by default: promotes the default 24-hour appointment reminder channel from 'sms' to 'both' [Text + Email] for accounts with SMS enabled and a deliverable account email on file, while honoring service_reminder_24h=false, sms_enabled=false, email_enabled=false, explicit Text choices [service_reminder_24h_channel_explicit=true], App ['push'] choices, unreadable preferences, and global email suppressions; rechecks promoted preferences inside the customer-comms lock before sending and syncs reminder24hWillSend and GET/PUT /api/notifications/preferences so promoted customers see Text + Email in the portal and can tap Text to opt back out. Read at call time via reminder24hAlwaysEmailLive(), strict 'true'. Off = byte-identical SMS-led 24h reminders. Owner-flip only. Kill = unset.)
 *   GATE_AD_PAID_CLICKS=true (owner 2026-12-17 "build both, use fable and astra as advisors", $0/mo, dark by default: enables POST /api/public/visit-check to log GCLID-only paid Google Ads clicks [gclid, ip, truncated UA, webdriver flag] for 60 days on wavespestcontrol.com to surface repeat-IP click-fraud evidence in Ad Health; strict hub Origin, 30/min per-IP limiter, ET-day caps [2,000 global / 25 per IP bucket] under advisory lock, dashboard evidence only, never auto-blocks IPs or drives automatic alerts. Read at call time via adPaidClicksLive(), strict 'true'. Off = generic unknown-route 404 before limiter/parser; 60-day daily retention purge always runs. Kill = unset.)
 *   GATE_ONSITE_CONTACT_AUTO_TEXTS=true (owner 2026-12-15 "add auto text", est. ~$0.10-$0.95/mo Twilio SMS, dark by default: enables automatic single-visit booking confirmation, 72h/24h reminders, and en-route map-only vr_... tracker texts via visit_text_recipients [source='admin_onsite_contact', consent_version='third-party-provided-admin-entered'] to a manually added visit_onsite_contacts person [server API PR 2a; Create/Edit checkbox UI ships in PR #9517] while keeping invoices, pay links, portal logins, and service reports strictly with the buyer; bypasses buyer-only SMS prefs for this source only, enforces fail-closed opt-out/pending/disclaimed blocks, pre-claims already-passed stages on Edit so Edit sends zero immediate texts, and revalidates live visit_onsite_contacts phone match on send and tracker GET. Read at call time via onsiteContactAutoTextsLive(), strict 'true'. Off = checkbox hidden, API refuses autoText with 409, clearing/editing still revokes any row, and cron/en-route/tracker ignore admin_onsite_contact [$0 spend]. Owner-flip only. Kill = unset.)
 *   GATE_EXCLUSION_PRICING_V2=true (owner 2026-12-15 "ok go", $0/mo, dark by default: raises whole-home rodent exclusion minimums on ground-floor footprint from $395/$595/$895/$1,295 to $795/$1,095/$1,495/$1,995, raises eligible roof/high point two-story and tile multipliers to 1.50x/1.50x [never double-multiplying $210 tile bird boxes], defaults new exclusion quotes to Whole-Home + 1-Yr Guarantee first [spot seal stays 1-tap selectable], credits the $75 rodent inspection on any whole-home exclusion signed same day [WaveGuard members remain $0], and replaces 7%-10% rodent bundle percentage cuts [trap_exclusion, full_remediation] on exclusion quotes with that credit. Pre-gate and saved quotes replay unchanged via stamped exclusionPricingV2. Read at call time via exclusionPricingV2Live(), strict 'true'. Off = legacy exclusion pricing byte-identical. Owner-flip only. Kill = unset.)
 *   GATE_CARD_ASK_RETURNING_ONETIME=true (owner 2026-12-15 "ok do your piocks", est. ~$0.10-$0.18/mo Twilio SMS, dark by default [modes: off | shadow | live], paired with GATE_CARD_ASK_RETURNING_ONETIME_SINCE ISO cutoff: lets returning self-pay cardless customers receive a card-on-file link on priced one-time bookings created at/after the cutoff, skipping recurring visits, active plan/recurring members, callbacks/always-free services, payer/Auto Pay/hold visits, saved-card lookup errors [fail closed], and any customer invited in the last 30 days. Off = legacy July 30 first-timer-only rule byte-identically. Kill = unset.)
 *   GATE_CARD_ASK_RETURNING_ONETIME_SINCE=true (ISO timestamp cutoff paired with GATE_CARD_ASK_RETURNING_ONETIME so flip day skips pre-flip backlog; missing/invalid fails closed. Owner 2026-12-15. Kill: unset GATE_CARD_ASK_RETURNING_ONETIME.)
 *   GATE_CUSTOMER_DOC_UPLOAD_EMAIL=true (owner 2026-12-15 "EMAIL TOO", $0/mo existing SendGrid plan, dark by default: enables the admin-only manual email endpoint POST /api/admin/customers/:customerId/documents/:docId/email for already-uploaded customer_documents rows [backend API PR 1; Customer 360 UI ships in follow-up PR 2] — uploads stay silent, wdo_inspection/service_report/invoice stay blocked, requires expectedEmail match under customer-comms + email locks, fail-closed suppression check, <=7 MB attachment cap, and atomic send-once claim. Read at call time via customerDocUploadEmailLive(), strict 'true'. Off = email route returns 403 [$0 spend]. Owner-flip only after sample email review. Kill = unset.)
 *   GATE_OUTLINE_REUSE=true (owner 2026-12-15 "PACK, MAKE THEM ALL OPTIONAL FOR NOW", $0/mo, dark by default: when enabled alongside GATE_TREATMENT_ZONE_MAP=true, optionally freezes a property's prior hand-saved same-service outline [pest->perimeter, lawn->lawn/lawn_highlight, mosquito->yard] onto future completed visits with confirmed exterior treatment unless the tech draws a fresh trace or taps "Skip this visit"; property-scoped with strict single-home address match on legacy property_id IS NULL rows, hard-excludes callbacks/re-services/interior-only/locked-gate/inspection-only visits, never carries capture_mode='interior' wash, never backfills historical reports at read time, and guards shared S3 snapshot/mask deletes with a DB ref-count check. Read at call time via outlineReuseLive(), strict 'true'. Off = zero DB reads/writes and byte-identical completion payloads. Kill = unset.)
 *   GATE_CHECK_DEPOSIT_RECEIPTS=true (owner 2026-12-15 "do your picks", est. ~$0.07-$0.13/mo Twilio SMS at ~6.6 checks/mo, dark by default [modes: off | shadow | true]: controls whether check-deposit-reconciler enqueues paid invoice receipts via receipt-delivery-queue when a recorded paper check matches a posted Capital One Mobile Deposit in Plaid; off = match/GL only with zero receipts [$0 spend], shadow = log matched checks only with zero receipts [$0 spend], true = enqueue self-pay paid invoice receipts. Owner-flip only. Kill = unset.)
 *   GATE_CUSTOMER_GPS_VISIT_TIMES=true (owner 2026-12-15 "gps when matching", $0/mo, dark by default: allows customer-facing visit-proof drafts from server/services/visit-gps-proof.js to state technician arrival and departure clock times ONLY when Bouncie GPS stops and the visit record agree within 15 minutes; disagreement returns a "checking with the tech" fallback and raises a deduped Schedule admin alert, and coordinates, IMEIs, live truck location, and other customers' stops are never exposed. Read at call time via customerGpsVisitTimesLive(), strict 'true'. Off = returns {enabled:false,status:'gate_off'} with zero DB or Bouncie queries. Kill = unset.)
 *   GATE_PAYMENT_DECLINE_DIAGNOSIS=true (owner 2026-12-15 "ok go" / "do your picks", $0/mo deterministic templates, dark by default: enables Three-Class Stripe decline diagnosis in payment-status-contract.js and email-draft-facts.js using persisted payments.metadata.stripe_decline — Class A states exact safe causes [wallet Apple/Google Pay closed token with physical last4 only, expired card, CVC/number/ZIP mismatch, 3DS verification], Class B and Class C [fraud/stolen/radar/stop-payment] both render identical generic bank-decline copy while Class C raises an admin alert, and insufficient_funds stays generic in automated/unverified contexts and reveals only in staff-approved replies when the verified Bill-To payer asks why. Read at call time via paymentDeclineDiagnosisLive(). Off = legacy generic payment-failed wording byte-identically. Kill = unset.)
 *   GATE_CALL_CRM_ADDRESS_LINK=true (owner 2026-12-15 "fix the copde first", $0/mo, dark by default [modes: off | shadow | true]: resolves unknown-caller inbound calls stating an existing customer street address across customers and active customer_properties [including unambiguous bare street without city/ZIP]; shadow logs decisions only [0 DB writes]; true links Tier 1 [full name], Tier 2 [first-name-only low-stakes account with no WaveGuard membership, card, prepay, visit history, or invoice history], or Tier 3 [corroborated live-customer household contact] while holding the pending link ONLY in server-owned service_preferences.auto_linked_sms_contacts [source call_crm_address_link, capped at 5] — never writes service_contact*_phone/name/email or secondary_phone, never backfills customer email/phone/name, never mutates extracted address fields, suppresses new_lead marketing drip on pass 1 and retries, and vetoes disclaimed caller IDs, buyer/move-in language, different last names, multi-city/multi-ZIP or truncated bare streets, and third-party agents. Read at call time via callCrmAddressLinkMode(). Kill = unset.)
 *   GATE_COLD_TEXT_AUTO_REPLY=true (owner 2026-12-14 "do auto text", ~$0.06/mo Twilio SMS, dark by default: sends one immediate 1-segment GSM-7 auto-reply asking for name and street address [plus wavespestcontrol.com/quote only when the texter asked for a quote/price] to verified clean unknown US/NANP non-toll-free service inquiries on non-spoke Waves lines [all 16 spoke domains, lawn spokes, AI chat, tech, and internal lines excluded; daily cap 5/ET day; thread stays unread/needs-reply with bell intact]. Read at call time via coldTextAutoReplyLive(), strict 'true'. Off = no-op [$0 spend]. Owner-flip only. Kill = unset.)
 *   GATE_SMS_HOUSEHOLD_AUTO_LINK=true (owner 2026-12-14 "ok do your picks,m i want auto for all thiugh", $0/mo, dark by default [modes: off | shadow | true]: enables deterministic non-LLM 2-factor household SMS contact auto-linking when an unknown inbound SMS matches exactly 1 active customer by exact unique street address [sameHouseNumberStreet] AND account-holder name agreement with zero unit/ZIP/directional conflicts; shadow logs activity_log only, true stores the unconfirmed link ONLY in server-owned service_preferences.auto_linked_sms_contacts [for admin inbox/bell attribution only — never touches service_contact*_phone, service_contacts_consent_at, conversations.customer_id, voice screening, portal preferences, login, emails, or visit-tech relay until staff confirm]. Read at call time via smsHouseholdAutoLinkMode(). Kill = unset.)
 *   GATE_ESTIMATE_REPLY_AUTO_CLOSE=true (owner 2026-12-14 "BUILD SHAWDOWN", $0/mo, dark by default: enables auto-closing residential estimates in the 6 AM sweep when a strict-authenticated customer email reply to the final close-out email [estimate.engage_expiring] is <=40 words, carries an unambiguous close-out or competitor-chosen decline with zero veto/question/conditional/template-leak tokens, and passes single-open-quote, zero-deposit, non-commercial, non-recurring, non-shared-email, zero-future-visit, and zero-newer-SMS guards; marks linked lead lost when no other active quote exists, sends zero customer messages, and logs every close to the owner ops digest. Read at call time via estimateReplyAutoCloseLive(), strict 'true'. Off = shadow mode only [stamps replyAutoCloseShadow audit + logs "would close" digest entries, mutates zero quote/lead statuses]. Kill = unset.)
 *   GATE_WALLET_CARD_SAVE=true (owner 2026-12-14 "ALL REC", $0/mo vendor spend, dark by default: enables Apple Pay and Google Pay Express Checkout card-saving under the Card tab on Estimate Auto Pay capture, Secure Appointment links, AutopayCard, and Customer Portal Add Payment Method with strict fail-closed consent enforcement, hidden hand-off mode for Book at the Table, Stripe Link disabled [link: 'never'], and SetupIntent off-session card saving without misleading $0/month Apple Pay recurring sheets. Read at call time via walletCardSaveLive(), strict 'true'. Off = server responses omit walletCardSave byte-identically and client renders nothing. Kill = unset.)
 *   GATE_NEWSLETTER_TURNSTILE=true (owner 2026-12-14 "ADD TUNSTILE", $0/mo existing free Cloudflare Turnstile tier, dark by default: enforces Cloudflare Turnstile token verification on POST /api/public/newsletter/subscribe across all public signup sources after honeypot/rate-limit/email-validation checks, using strict Origin/Referer header host extraction with zero raw body fields or PII in logs and fail-open on Turnstile network/5xx errors. Separate from GATE_LEAD_TURNSTILE so Astro newsletter forms deploy first before enforcement flips on, and acts as an instant kill switch. Read at call time via newsletterTurnstileLive(), strict 'true'. Off = shadow verification logs only, zero 403 blocks. Kill = unset.)
 *   GATE_CALL_REALTOR_BUYER_BOOKING=true (owner 2026-12-14 "build direct", est. ~$0.09/mo Twilio SMS / $0 extra AI, dark by default: when a real_estate_agent or lender calls about a new home and names one clear paying home_buyer with full name, valid NANP phone, and valid email — and no unrelated active customer already owns that property — creates/links the customer under the buyer at creation time [on both booked and held calls], places the realtor caller in Service Contact 1 [preserving caller's SMS consent] and any listing agent in Service Contact 2, routes confirmation & AutoPay directly to the buyer, and extends realtor/lender/home_buyer auto-booking to paid Rodent Inspection Service [inspection_only, confirmed time] only when Buyer-as-Customer is active. Read at call time via callRealtorBuyerBookingLive(), strict 'true'. Off = legacy caller-as-customer and WDO-only arranger booking byte-identical. Kill = unset.)
 *   GATE_PROPERTY_SIZED_PRODUCT_AUTOFILL=true (owner 2026-12-08 "all rec", reversing 2026-12-03 no-autofill rule, $0 extra spend, dark by default: pre-fills editable property-sized tank gallons and product amounts on Fast Complete closeout sheets — General Pest 3/4/6/8 gal tiers by home sq ft with Taurus SC always stamped at 0.4 fl oz/gal = 0.03% and Crosscheck Plus <= 0.64 fl oz/gal, plus Mosquito, Fire Ant, and Tick from verified or estimated treatable area while skipping termite/rodent bait station cartridges and failing closed on Taurus 4x/yr and TopChoice EPA 432-1217 1x/12-month caps. Unknown home size keeps editable 4 gal clearly labeled "Default · size unknown". Read at call time via propertySizedProductAutofillLive(), strict 'true'. Off = GET /api/admin/dispatch/:id/pest-recap/context and FastCompleteSheet stay byte-identical with no auto-fill. Kill = unset.)
 *   GATE_TECH_REPORT_CALL_COMMS=true (owner 2026-12-08 "all rec", amending 2026-11-04 D1 A, $0 extra spend, dark by default: when ON alongside GATE_REPORT_WRITER_RULES, allows technician report drafts in POST /api/admin/schedule/generate-report to include strictly allowlisted {issue, location, date} customer call concerns from structured extraction alongside inbound texts and emails while dropping lead_synopsis, raw transcripts, prices, billing, refunds, past-due/balance, complaints, cancellations, staff promises, landlord chatter, and access codes. Read at call time via techReportCallCommsLive(), strict 'true'. Off = technician drafts stay excludeCalls: true. Kill = unset.)
 *   GATE_FIELD_AI_SPOT_MIX=true (owner 2026-12-08 "okdo your picks", Wave 1 PR 2, est. ~$1.00-$1.75/mo once flipped, dark by default: enables POST /api/tech/spot-mix/evaluate AI spot-treatment mix governor for Lawn visits with strict base lawn fertilizer lock, owner-signed allowlist and code-owned label rates, fail-closed unconfirmed grass and curb-zoom EXIF guard, 20-stop silent shadow check before auto-load, and 3-second hands-on check before curative fungicides/insecticides. Read at call time via fieldAiSpotMixLive(), strict 'true'. Off = route answers 404 {enabled:false} with zero DB queries or AI spend. Kill = unset.)
 *   GATE_VISIT_FOLLOWUP_COMPOSER=true (owner 2026-12-07 "build thin" Option A, ~$0.35-$1.25/mo Twilio SMS once enabled / $0 AI, dark by default: enables the admin-only Follow-Up & Review composer inside Complete Service [1-part <=160 GSM-7 custom middle line + 0-30 day wait for review asks via review_sequences.ask_context, plus up to 2 independent no-link follow-up texts per customer queued in sms_log as post_visit_followup on the 5-min scheduler sweep without disabling First-Ask Lock]. Read at call time via visitFollowupComposerLive(), strict 'true'. Off = hides composer, ignores composer fields on completion, and blocks queued post_visit_followup sends at recheck. Kill = unset.)
 *   GATE_SMS_RICH_LEAD_DRAFTS=true (owner 2026-12-07 "ok lets build this", paid Anthropic Sonnet 5.5 calls on inbound new leads [25/day + 3/phone/day cap; owner flip required with measured spend], dark by default: after a 90s burst debounce on eligible hub/main/office/GBP/ad lines, builds verified cross-channel context for unconverted leads and publishes one pending_review agent_decisions row [workflow=sms_rich_lead_draft] visible in the existing Admin Messages Agent Review card; never auto-sends, skips customers/spokes/AI/tech/recruiting/opt-outs, holds 4 sensitive categories, and fails closed on rollback or lead conversion. Read at call time via smsRichLeadDraftsLive(), strict 'true'. Off = zero auto-drafts [$0 spend] and hides any existing pending sms_rich_lead_draft rows. Kill = unset.)
 *   GATE_SMS_RICH_AI_DRAFT=true (owner 2026-12-07 "ok lets build this", paid Anthropic Sonnet 5.5 calls on demand [est. ~$0.015-$0.025/click; owner flip required with measured spend], dark by default: upgrades Admin Messages "AI Draft" [POST /api/admin/communications/ai-draft] to admin-only rich cross-channel drafting via sms-rich-context.js + sms-rich-drafter.js with pre-model 4-category sensitive hold, deterministic estimate service-mismatch warning, staff-only ownerContext, multi-paragraph GSM-7 spacing up to 918 chars, and fail-closed compliance/dollar validation; refuses technicians [403] and spoke/AI/recruiting/ambiguous lines. Read at call time via smsRichAiDraftLive(), strict 'true'. Off = keeps existing legacy customerCopy prompt [$0 extra spend] with Waves brand/phone fixes. Kill = unset.)
 *   GATE_VOICEMAIL_ADDRESS_DRAFT=true (owner 2026-12-06 "ok go", ~$0.50-$1.50/mo / ~$0.02-$0.05/day at ~5-10 extra drafts/mo, dark by default: when enabled alongside GATE_ESTIMATOR_ENGINE=true, workable new-lead voicemails carrying a street-numbered address [legacy address_line1 or V2 property.service_address.street_line_1] and concrete service intent trigger estimator drafting without requiring quote_requested=true; spoken voicemail drafts stay strictly manual-review in call-estimate-auto-send.js and never auto-email. Read at call time via voicemailAddressDraftLive(), strict 'true'. Off = requires quote_requested/quote_promised as before. Kill = unset.)
 *   GATE_ESTIMATE_FOLLOWUP_GUARDS_SINCE=<ISO-8601 UTC/offset> (owner 2026-12-04 "ok go", ask 41, $0/mo, dark by default: forward-only cutoff for estimate follow-up guard fixes — applies ONLY to estimates whose immutable first delivery timestamp [firstDeliveryEvidenceMs] >= cutoff [missing/invalid fails closed to legacy behavior]: [1] completed/past free Waves Assessments [lawn_inspection / "Waves Assessment"] no longer count as conversions in customerConvertedSince/phoneConvertedSince while upcoming assessments still pause follow-ups and paid WDOs still convert; [2] reply-pause window [GATE_ESTIMATE_REPLY_PAUSE_SINCE_ESTIMATE] anchors to immutable first delivery time instead of created_at [amending Nov 21 mechanism; never uses mutable sent_at]. Kill = unset.)
 *   GATE_SMS_30007_LINK_FALLBACK=true (owner 2026-12-04 "Yes (build resend):", ~$0.55/mo Twilio SMS approved, dark by default [off]. Modes: off | shadow | true. When an outbound tech_en_route SMS carrying a portal link fails with Twilio 30007 [carrier filter], atomically resends ONCE without the link via sendCustomerMessage if sent <=10 min ago, visit is still en_route with no arrival/completion, and phone/prefs still match. Kill = unset or off.)
 *   GATE_LEAD_TEXT_FORM_AWARE_REPLY=true (owner 2026-12-04 "build it", $0/mo extra SMS / ~$0.16/mo AI reply suggestions, dark by default: when a website quote lead replies TEXT within 14 days of a form carrying one of the 7 allowlisted service labels, acknowledges the requested service in plain English [<=160 GSM-7 chars] and asks for extra details instead of re-asking which service they want; for leads with a street address, advances intake to estimate_drafted so diagnostic replies land directly in the normal Inbox. Off = sends the existing "What service(s) are you interested in?" question and keeps awaiting_service. Kill = unset.)
 *   GATE_UNIFIED_CARD_ADD_TRIGGER=true (owner 2026-12-04 "build 10 min, audit blocks", updated 2026-12-18 "all rec + shared free", ~$0.40/mo Twilio SMS approved, dark by default [off]. Modes: off | shadow | live. Gates the daytime 10-min card-add sweep, pre-8 AM collect-at-door alert, and daily 48h miss monitor. Live engaged inbound callers' immediate card-link quiet-hours bypass runs unconditionally [no 10-min cutoff; reprocesses/voicemails/outbound/third-party/cross-call-held/stale wait for 8 AM ET]. Kill: unset or set GATE_UNIFIED_CARD_ADD_TRIGGER=off.)
 *   GATE_UNIFIED_CARD_ADD_SINCE=true (ISO timestamp cutoff paired with GATE_UNIFIED_CARD_ADD_TRIGGER so flip day skips pre-flip bookings; missing/invalid fails closed. Owner 2026-12-04. Kill: unset GATE_UNIFIED_CARD_ADD_TRIGGER.)
 *   GATE_ESTIMATE_PRODUCT_DOCS=true (owner 2026-12-03 "also is there a way to attach labels from estimantes?" + "ok do all", $0/mo: instant kill switch, LIVE by default [process.env.GATE_ESTIMATE_PRODUCT_DOCS !== 'false']. Enables the optional Product labels & SDS attachment picker in Admin Estimate Send Dialog + GET /api/admin/estimates/:id/product-docs + SSRF-safe attachment fetch in POST /api/admin/estimates/:id/send [max 4 PDFs]. Read at call time via estimateProductDocsLive(). Off ['false'] = GET returns {enabled:false,maxDocs:4,products:[]}, picker hides, and non-empty productDocs in /send refuses 403 PRODUCT_DOCS_DISABLED. Kill = set GATE_ESTIMATE_PRODUCT_DOCS=false.)
 *   GATE_MEMBER_FREE_TIER1_WASP=true (owner 2026-12-02 "all rec", $0 extra spend, dark by default: honors $0 standalone Tier-1 Paper Wasp / Mud Dauber quotes for existing active recurring pest members [priorQualifyingServices includes pest_control], capped at 2 free visits per Eastern calendar year with fail-closed usage verification; saved quotes preserve quote-time pricing via memberFreeTier1Wasp / legacyMemberFreeTier1Wasp stamps. Read at call time via memberFreeTier1WaspLive(), strict 'true'. Off = existing recurring pest members pay standard 15%-off Tier-1 rate [$127.50] on standalone quotes. Kill = unset.)
 *   GATE_CALL_SCREEN_POP=true (owner 2026-12-02 "ok go, put a gate on this, dark to start", $0/mo extra API spend, 0 customer comms: enables the global admin inbound call screen-pop for office manager Virginia [desktop docked drawer + thin top bar] and Adam in the field [iPhone lock-screen push banner + 390px call sheet]. Puts Priority 1 [customer's open booked visits + best 5 free staff-engine slots] first and Priority 2 [unanswered texts, open call commitments, recent call/text summaries, open quotes, balance due, redacted property notes] second; stays open after hang-up; matches customers, multi-property accounts, and open leads. Admin-only [admins:only socket room + adminOnly APNs push]; never shown to technicians while driving. Read at call time via callScreenPopLive(), strict 'true', dark by default. Off = /api/admin/auth/me omits callScreenPopEnabled, /api/admin/call-screen-pop/active returns {enabled:false,calls:[]} with zero DB queries, /:callId returns 404 {enabled:false}, and voice webhooks emit zero socket/push events. Kill = unset.)
 *   GATE_COMMERCIAL_MANUAL_ONLY=true (owner 2026-12-02 "ok do ... and the rest of your picks", $0/mo: routes all 6 commercial recurring services [pest, lawn, tree_shrub, mosquito, termite_bait, rodent_bait] to Manual Proposal on new quotes instead of auto-pricing below market. Saved auto-priced commercial quotes replay unchanged via hasCommercialAutoPricedRow / legacyCommercialAutoPrice. Read at call time via commercialManualOnlyLive(), strict 'true', dark by default. Off = existing commercial auto-pricers run as before. Kill = unset.)
 *   GATE_FAST_COMPLETE_PHASE1=true (owner 2026-12-02 "gate them all off", $0/mo: enables Fast Complete Phase 1 closeout UI speedups [#9075: Activity No/Yes replacing 1-5 pest rating, stop clock, quick amount/note chips, collapsed wrap-up & extras, T&S mix/gallon presets], Last-Tech Handoff strip & quiet <8m short-dwell owner digest [#9094], and Spot & Flag for office lead button [#9052]. Read at call time via fastCompletePhase1Live(), strict 'true', dark by default. Off = pre-Dec-2 closeout screens with 1-5 pest rating, expanded wrap-up/extras, zero handoff DB reads, zero <8m short-dwell digests, and zero Spot & Flag UI/lead writes. Kill = unset.)
 *   GATE_PALM_PRICING_V2=true (owner 2026-12-02 "all rec", $0/mo: retires trunk palm nutrition on new quotes, enforces $150 standalone / $95 stacked visit minimum, removes Gold/Platinum $10/palm flat credit [and suppresses its tier-upgrade email bullet], marks insecticide & Tree-Age assessment-only, and enables optional Lethal Bronzing UF lab pass-through [$100 pool / $60 per palm]. Read at call time via palmPricingV2Live(), strict 'true', dark by default; pre-gate quotes replay unchanged via stamped palmPricingV2. Off = V1 palm pricing byte-identical. Kill = unset.)
 *   GATE_FAST_COMPLETE_UNDO_SEND=true (hold fast-complete send and auto-billing 60s for Undo / Edit)
 *   GATE_FAST_COMPLETE_ONE_TAP_SEND=true (owner 2026-12-08 "all rec", PR 2A, $0/mo, dark by default: enables 1-tap Complete & send on Screen 1 of eligible Pest/Exterior Fast Complete sheets and auto-closes staged closeout sheets into a quiet non-blocking 60s Undo pill on the tech schedule/visit view; defers AI report generation until the 60s hold commits so Undo spends 0 AI tokens and sends 0 SMS/Stripe charges; enforces 30-day new-tech preview guard fail-closed on both client and server; needs GATE_FAST_COMPLETE_UNDO_SEND=true. Read at call time via fastCompleteOneTapSendLive(), strict 'true'. Kill = unset.)
 *   GATE_PRESLAB_LARGE_RULES=true (owner 2026-12-02 "do the whole fix, lets get it accuarte": enables large-slab accuracy rules on NEW pre-slab termiticide quotes — rig-paced labor curve above 5,000 sq ft [2,200 sf/hr, 16h cap instead of 5h cap], $0.12/sf treatment floor above 5,000 sq ft [scaled proportionally by 5+/10+ builder volume discounts], and extended 5-yr warranty scaling above 2,500 sq ft [$170 + $50 per 1,000 sq ft rounded up]. Always non-blocking: large slabs never trigger manual-review locks. Read at call time via preSlabLargeRulesLive(), strict 'true', dark by default; [$0 extra spend]. Off = existing flat 5h cap and flat $170 extended warranty. Pre-gate saved/sent quotes replay byte-identically via stamped preSlabLargeRules / sendSnapshot.preSlabLargeRulesReplay. Kill = unset.)
 *   GATE_TURF_PRICING_V2=true (owner 2026-12-02 "do what you rec or your picks": enables Fire Ant $129 standalone min / $99 same-visit lawn-member min [dropping 3k tier to 5k min], unblocks instant/Marin quoting for Fire Ant & Web Sweep [$89 own / $59 same-visit], and switches Lawn Plugging to 12"-only whole 64-plug trays [$109.76/tray + drive/setup + 80 plugs/hr, auto-quote <=4 trays / 256 sq ft, >4 trays custom-quote sod recommendation, pickup/watering/no-die-off-guarantee terms, and 12"-only public pricing ranges]. Has a gate because it changes customer prices; saved pre-gate quotes replay byte-identically via stamped pricingKnobs / pluggingV2Replay. Read at call time via turfPricingV2Live(), strict 'true', dark by default; [$0 extra spend]. Off = byte-identical legacy Fire Ant tiers, Plugging 6"/9"/12" formula, and public ranges. Kill = unset.)
 *   GATE_FOAM_SPOT_FLOOR_225=true (owner 2026-12-02 Termite audit, DARK by default, $0 spend: enforces a $225 minimum price on one-time Spot Termite Foam [1-5 points = $225 instead of $182] while leaving recurring foam untouched. Saved/sent quotes replay their quote-time floor verbatim. Read at call time via foamSpotFloor225Live(), strict 'true'. Off = $0 floor [$182 Spot Foam]. Kill = unset.)
 *   GATE_TERMITE_TREATMENT_RENEWAL_249=true (owner 2026-12-02 Termite audit, DARK by default, $0 spend: attaches an opt-in $249/yr retreatment-only annual renewal offer on Trenching and Bora-Care quotes without auto-adding $249 to quote totals; Trenching legacy $325 renewal stays while off. Saved/sent quotes replay their quote-time renewal offer verbatim. Read at call time via termiteTreatmentRenewal249Live(), strict 'true'. Off = null offer on Bora-Care / legacy $325 renewal on Trenching. Kill = unset.)
 *   GATE_CALL_LIVE_COPILOT_ACTIONS=true (owner 2026-12-02 "go moonshot 2": enables inline 1-click route slot booking, flexible-time range booking, and inline draft quote preview/send directly inside the Admin Live Call Co-Pilot panel via canonical schedule & estimate handlers, [$0 extra AI spend]. Has a gate because CSR clicks can create confirmed visits and send booking/estimate confirmations. Read at call time via callLiveCopilotActionsLive(), strict 'true', dark by default. Off = existing new-tab links and endpoints return 409. Kill = unset.)
 *   GATE_CALL_FLEX_TIME_AUTO_BOOK=true (owner 2026-12-01 mouse call ruling: auto-books confirmed/agreed phone appointments that set a day or date range plus a flexible time window like "all day", "morning", or "afternoon" via findAvailableSlots + auto-dispatch capability rules inside the agreed window, stamping customer_asked_time=false for routine visits and true for Waves Assessments, while failing closed to office triage on conditional callbacks or missing slots. Has a gate because it creates scheduled visits and triggers confirmation texts. Read at call time via callFlexTimeAutoBookLive(), strict 'true', dark by default. Off = flex-time calls remain in not_confirmed/confirmed_without_start_time triage byte-identically to before. Kill = unset.)
 *   GATE_INTEGRITY_PROPOSAL_BUTTONS=true (owner 2026-11-29 + 2026-12-02 Option A rescope, $0/mo, zero customer texts: enables Account Integrity Phase 3 across three portal surfaces — [1] Option A unbilled-arrived callout + "Open closeout" link on Dispatch Action Queue "Visit not closed out" cards, [2] Morning Bell 1-tap loyalty tier-badge sync [max 6/day, label only, zero price edits], and [3] Data Hygiene API explicit-dollar visit base-price fix [with 1-click Undo before invoicing; recurring slot booking split to follow-up PR]. Has a gate because it mutates customer tiers and visit prices. Read at call time via integrityProposalButtonsLive(), strict 'true', dark by default. Off = Action Queue cards unchanged, zero bells raised, and Phase 3 Data Hygiene approve/scan paths refuse 409. Kill = unset.)
 *   GATE_CALL_MARIN_POST_PROCESS=true (owner 2026-12-01 "go fixes": admits completed non-sandbox GPT-Live Marin AI calls [answered_by='ai_agent', transcription_provider='conversation_relay', no recording_url, gpt_live.close_reason set, duration_seconds > 10, created_at within last 48h] into call-recording-processor.js's 5-min sweep after a 10-min settle window so V2 extraction, estimator draft creation, episode reconciliation, and Call-to-Truck briefs run using the already-scrubbed Marin transcript [$0 transcription, ~$0.15/call extraction]. Reuses metadata.relay_lead_id, skips Step 4 auto-booking [marin_live_handles_booking] to avoid double-booking, and sends zero customer SMS or emails [post-call wrap-up SMS stays permanently OFF]. Has a gate because enabling it adds AI extraction spend on AI-answered calls and provides an instant kill switch. Read at call time via callMarinPostProcessLive(), strict 'true', dark by default. Off = Marin calls remain untouched by the sweep byte-identically to before. Kill = unset.)
 *   GATE_COMMERCIAL_REPORT_MODE=true (owner 2026-11-27 "go all, optional photo, capa ready", Phase 3: enables Commercial Partner Mode on live commercial service reports — audit header with FDACS #JB351547, EPA/SDS web packet from products_catalog, business-only copy with zero pet/homeowner/cross-sell/referral wording, exceptions-first facility station map, read-only CAPA tracker, and revocable read-only health-inspector link via POST /api/reports/:token/inspector-link + GET /api/reports/inspector/:inspectorToken/data. Has a gate because it exposes new public tokenized inspector routes and changes live commercial report views. Simple emailed PDF and legal WDO/pre-slab documents stay untouched. Read at call time via commercialReportModeLive(), strict 'true', dark by default. Off = commercial reports render identically to before and inspector routes return uniform 404. Kill = unset.)
 *   GATE_ESTIMATOR_NEW_SERVICES_V1=true (owner 2026-11-28 "ok do all": enables standalone Fire Ant Yard Treatment, priced Tick Control yard spray, Commercial/Restaurant German Roach auto-pricing, and the Pre-Drywall 2-ft Borate preset in the Admin Estimator. Has a gate because it introduces new priced services in the estimator. Off = services hidden and commercial German Roach stays manual quote. Read at call time via estimatorNewServicesV1Live(), strict 'true', dark by default. Kill = unset.)
 *   GATE_ADS_ROUTE_FILL_LIVE=true (owner 2026-11-29: enables once-daily deterministic Google Ads Route Fill ZIP target and budget pushes from server/services/ads/route-fill.js for active route-marked Google Search campaigns; Meta Ads stays strictly read-only. Requires GATE_ADS_BUDGET_LIVE_PUSH=true too so disabling live ad pushes kills this as well. Enforces active-only, max 1 push per ET calendar day per campaign via system_settings ads.route_fill.last_push_date, Search + PRESENCE pre-flight checks, no-op suppression, fail-closed ZIP sync before raising budget, and 1% stop floor without emptying locations. Has a gate because it mutates live Google Ads spend and geo targets. Read at call time via adsRouteFillLive(), strict 'true', dark by default. Off = 100% byte-identical shadow record-only with zero Google Ads writes. Kill = unset.)
 *   GATE_ESTIMATE_SECOND_LOOK=true (owner 2026-11-29 "do these 4", Decision 4: enables approve-first sending of weekly "Second-Look" check-in emails for eligible expired residential non-termite estimates — silently extends each approved quote by 14 days [zero SMS] and sends the estimate.second_look email via EmailTemplateLibrary. Has a gate because it emails prospective customers and reopens expired quotes. Read at call time via estimateSecondLookLive(), strict 'true', dark by default. Off = preview-only GET /api/admin/estimates/second-look works, POST /api/admin/estimates/second-look/approve refuses 409 with zero emails sent and zero extensions. Kill = unset.)
 *   GATE_CALL_PROMISE_AUTO_FULFILL=true (owner 2026-11-28 "ok go", Wave 1C: email-only [$0, no SMS] fulfillment of grounded open waves call_commitments of kind 'send_appointment_confirmation' [unambiguous single upcoming visit via canonical appointment-email.js] and 'send_report' [unambiguous single recent completed non-WDO/non-termite service report via canonical service-report/email-delivery.js], honoring cross-call DNC opt-outs [call-dnc.js], requiring strict ISO-with-zone CALL_PROMISE_AUTO_FULFILL_CREATED_AFTER, and closing the promise ONLY on verified provider-accepted email_messages send proof via canonical refreshFulfillment. Has a gate because it emails customers. Read at call time via callPromiseAutoFulfillLive(), strict 'true', dark by default. Off = zero DB queries, zero sends. Kill = unset.)
 *   GATE_NEW_LEAD_FOLLOWUP_WINBACK=true (owner 2026-11-29 /grill-me Decisions 10-12, $0/mo extra: enables Approve-First 90-day Win-Back email sends from Admin -> Leads -> Follow-Up [POST /api/admin/leads/followup-queue/winback/approve] via EmailTemplateLibrary lead.followup_winback under marketing_nurture, capped at 20/batch, Tech #2 pest ranked first, atomic per-lead & per-email claims + 90-day cooldown + provider-boundary eligibility recheck. Read-only GET /api/admin/leads/followup-queue preview stays safe while off; POST approve hard-blocks 409 while off. Strict `=== 'true'`, read at call time via leadFollowupWinbackLive(); ships 100% DARK until owner approves exact copy and flips. Kill: unset.)
 *   GATE_CALL_ESTIMATE_AUTO_SEND=true (owner 2026-11-28 "ok go", Wave 1B, updated 2026-12-01 "go phase 1": auto-sends call-promised estimator_engine quote drafts via email only [$0, no SMS] whose estimatorEngine.lane is 'green' with zero laneReasons/fallback measurements, ungrouped [estimate_group_id IS NULL], autoSendShadow verdict is 'would_send', SERVER pricing authority, active open waves:send_estimate promise or valid V2 quote_promised without closed commitment, no termite/WDO or commercial hold, and no conflicting sent quote on the call, after a 30-minute staff edit/stop grace window [CALL_ESTIMATE_AUTO_SEND_DELAY_MINUTES, default/floor 30], requiring strict ISO-with-zone CALL_ESTIMATE_AUTO_SEND_CREATED_AFTER. Has a gate because it emails quotes to prospective customers. Read at call time via callEstimateAutoSendLive(), strict 'true', dark by default. Off = zero DB queries, zero sends. Kill = unset.)
 *   GATE_LEAD_EMAIL_INQUIRY_AUTO_REPLY=true (owner 2026-11-28 "ok go", Wave 1A: auto-sends the first-touch Gmail reply for fresh residential non-automated email inquiries instead of leaving them as Gmail drafts, requiring a strict ISO-with-zone LEAD_EMAIL_INQUIRY_AUTO_REPLY_CREATED_AFTER cutoff, strict SPF/DKIM alignment, matching Reply-To, existing Waves signature + bracket/verifier checks, and excluding Thumbtack/automated relays, termite/WDO, and commercial inquiries; marks the linked lead contacted and logs lead_activities. Has a gate because it emails prospective customers. Read at call time via leadEmailInquiryAutoReplyLive(), strict 'true', dark by default. Off = draft-only byte-identically as before. Kill = unset.)
 *   GATE_DRAFT_INVOICE_AUTO_SEND=true (owner 2026-11-28 "ok go", Wave 2A: auto-sends completed-visit residential draft invoices unsent for 3+ days [DRAFT_INVOICE_AUTO_SEND_MIN_AGE_HOURS, default 72] ONLY when the visit and service record are completed, the invoice total matches the visit's estimated_price to the exact cent, no unrecorded chemical add-on / tax / commercial / payer / billing-lane / dispute hold applies, and today's cumulative sent invoice total stays under 2x the trailing 30-day daily average. Requires strict ISO-with-zone DRAFT_INVOICE_AUTO_SEND_CREATED_AFTER. Sends via canonical InvoiceService.sendViaSMSAndEmail in email-only mode [$0, no billing SMS] with skipAccountCreditAutoApply:true and firstDeliveryOnly:true. Has a gate because it emails invoices to customers. Read at call time via draftInvoiceAutoSendLive(), strict 'true', dark by default. Off = zero DB queries, zero sends. Kill = unset.)
 *   GATE_FAILED_CARD_SMART_RETRY=true (owner 2026-11-28 "ok go", Wave 2B: retries soft-declined invoice saved-card failures on Day +2 / +5 / +9 via canonical StripeService.chargeInvoiceWithSavedCard with skipAccountCreditAutoApply:true [Sept 29/30 D9] and requireCardMethod:true, superseding prior failed rows once paid, and sends ONE email-only [$0, no billing SMS] pay-link fallback via canonical InvoiceService.sendViaSMSAndEmail on exhaustion or hard decline, requiring strict ISO-with-zone FAILED_CARD_SMART_RETRY_CREATED_AFTER. Has a gate because it initiates saved-card charges and emails pay links. Read at call time via failedCardSmartRetryLive(), strict 'true', dark by default. Off = zero DB queries, zero charges, zero sends. Kill = unset.)
 *   GATE_YOUTUBE_AUTO_POST=true (Gates YouTube Data API v3 resumable uploads of technician-approved field video clips from POST /api/admin/social-media/youtube/upload/:momentId and client YouTubeShortsCard.jsx via server/services/youtube-api.js with brand/PII safety checks and visual_service_moments.youtube_ok_at verification; read-only YouTube Analytics v2 + Data v3 stats stay independent. Has a gate because it publishes external video content to the Waves Pest Control YouTube channel. Read at call time via isYouTubeAutoPostLive(), strict 'true', dark by default. Off = uploadShortClip returns { uploaded: false, skipped: 'gate_off', metadata } with zero network or DB calls. Kill = unset.)
 *   GATE_BORACARE_ATTIC_V2=true (owner 2026-11-28 "yes": enables Bora-Care attic v2 pricing — treatment type [Curative 1:1 vs Preventative 5:1], attic peak height [<=6 ft 3.5x wood surface vs >6 ft 4.5x], attic access/insulation difficulty [+40% labor], 1x flat wall/surface coverage, and gallon-aware FlowZone refill labor. Has a gate because it changes prices on new Bora-Care estimates. Off = legacy flat 275 sq ft/gal formula; pre-gate estimates replay unchanged via stamped pricingKnobs. Read at call time via boraCareAtticV2Live(), strict 'true', dark by default. Kill = unset.)
 *   GATE_SMS_POST_VISIT_REDRAFT=true (owner 2026-11-27, Decision 4D: when a visit completes and the customer sent an unanswered inbound SMS earlier that same ET day whose original house_voice draft predated closeout, generates ONE linked post_visit_closeout revision draft with fresh visit findings — never alters the original draft, never auto-sends, never enters the nightly judge baseline. Paid Anthropic draft+verify call on Railway [est. 1-2/day x ~$0.02 = ~$0.02-0.04/day, ~$0.60-1.20/mo; findPostVisitRedraftCandidates is a read-only discovery helper for a future Mac runner], so ships 100% DARK. Requires smsPromptB1Live() [GATE_SMS_PROMPT_B1 + GATE_SMS_REAL_ANSWERS] so visit findings actually load. Strict `=== 'true'`, read at call time via smsPostVisitRedraftLive(). Off = zero DB queries, zero API cost. Kill: unset.)
 *   GATE_NEW_LEAD_DRIP_EXTENDED=true (owner 2026-11-29 /grill-me, $0/mo extra: upgrades the residential new_lead drip across Steps 1-4 [Days 2, 5, 10, 21] to 3 service-matched click-driven tracks [General Pest w/ live pricing_config range, Lawn/T&S no-price, Specialty no-price; Termite/WDO & Commercial stay manual], ignores unsent draft estimates so they no longer stop the drip, adds answered-call hard stop + 48-hour manual-outreach breather, enables dual tracked CTA buttons + safe GET/POST Close-my-file confirmation route + 15-min hot-click watcher [2h jump + bell + 24h smart follow-up], and retires the dead 0-of-93 auto phone SMS cron. Strict `=== 'true'`, read at call time via newLeadDripExtendedLive(). Ships 100% DARK until owner approves exact copy and flips. Kill: unset.)
 *   GATE_CALL_RETIRE_V1_EXTRACTION=true (owner 2026-11-28 "yes, all", Track B PR B3: retires the redundant paid V1 call extraction LLM call when V2 primary adoption is active, saving ~$15-$25/mo. On (with CALL_EXTRACTION_V2_ENABLED and CALL_EXTRACTION_V2_DRIVES_ROUTING and CALL_EXTRACTION_V2_PRIMARY !== 'false'), runs V2 first and synthesizes the canonical flat extraction from flatView(v2.extraction) when status === 'valid', falling back seamlessly to V1 extractCallData only if V2 fails or returns invalid schema; email dictation and read-back verification stay intact. Has a gate as a named instant kill switch and because retiring V1 ends dual-extractor V1/V2 email-disagreement comparison (owner ruling 2026-09-25). Read at call time via callRetireV1ExtractionLive(), strict 'true', dark by default. Off = runs V1 then V2 byte-identically to before. Kill = unset.)
 *   GATE_CALL_SPELLING_RECOVERY=true (owner 2026-11-28, Track C PR C2: enables the optional second Gemini audio pass in call-sound-check.js for open email/address spelling triage cards — email_unverified, email_invalid, name_spelling_differs, address_recovered — inside the existing $0.83/day call_sound_check_spend ceiling. Requires GATE_CALL_SOUND_CHECK=true too. Has a gate because enabling it runs additional paid Gemini audio calls within the shared daily cap; owner approval with spend estimate required before flipping. Read at call time via callSpellingRecoveryLive(), strict 'true', dark by default. Off = zero extra queries or model calls. Kill = unset.)
 *   GATE_ACCOUNTING_GL=true (owner 2026-11-27, QuickBooks-style double-entry General Ledger core: exposes /api/admin/accounting/* and /admin/accounting with Chart of Accounts, balanced Journal Entries, Statement Reconciliation, Period Locks, Vendor 1099 Master, Subledger Sync, Trial Balance, Accrual & Cash P&L, Balance Sheet, and Statement of Cash Flows; all accounting mutations require full owner access and log critical audit_log entries; sends nothing to customers. Strict `=== 'true'`, read at call time via accountingGlLive(); dark by default. Off = /api/admin/accounting/status returns {enabled:false} and every other /api/admin/accounting route answers 404 {enabled:false}. Kill: unset.)
 *   GATE_NO_YEAR1_PREPAY_DISCOUNT=true (owner 2026-11-05 + 2026-11-27: new estimates carry 0% Year-1 annual prepay discount across all mixes — solo pest/mosquito still waive the $99 setup fee, setup-waived offers like One-Time-to-Plan and multi-service bundles get 0% in Year 1, and 5% starts on Year 2+ renewals; pre-gate quotes replay unchanged; strict `=== 'true'`, read at call time via noYear1PrepayDiscountLive(); dark by default; kill: unset.)
 *   GATE_CUSTOMER_PROFILE_EDIT=true (owner 2026-11-26 "yes do all these fixes": a signed-in account holder edits their own first name, last name and email in the Waves app and the portal, from the Account menu (PUT /api/customer/profile). A phone number can never be changed there (it is the login). It has a gate because a change emails the customer: an email change sends an "account updated" notice to the OLD address and to the NEW address, so a takeover shows; a name-only change sends one notice to the current address. A contact login and a cancelled account are refused. Off, the route answers 404 {enabled:false} and /api/auth/me reports profileEdit:false, so the app hides the Edit control. Strict `=== 'true'`, read at call time via customerProfileEditLive(); dark by default. Kill: unset.)
 *   GATE_SMS_THREAD_CONTINUITY=true (owner 2026-11-27: carries short scheduling follow-up texts like "Anytime works" or "Tuesday afternoon" across confirmed sent same-sender SMS turns within 72h so OPEN TIMES and job sizing follow the conversation. Off = short replies are judged on their own text alone. Strict `=== 'true'`, read at call time via smsThreadContinuityLive(); dark by default. Kill: unset.)
 *   GATE_EMAIL_UNIFIED_REPLY_CONTEXT=true (owner 2026-11-27: Gmail auto-draft replies use unified cross-channel customer context from email-reply-context.js in the user channel, crisp Waves email brevity, and deterministic structure/claims verifier checks before saving a draft. Off = draftReplyForEmail keeps its existing email-draft-facts prompt verbatim. Strict `=== 'true'`, read at call time via emailUnifiedReplyContextLive(); dark by default. Kill: unset.)
 *   GATE_ONE_TIME_PEST_NO_HOME_AGE=true (owner 2026-11-26 "both older homes and newer home should have the same one time price": a one-time pest price no longer carries the home-age adjustment of the pest plan. On, a new pest plan quote saves the quarterly rate without the age adjustment; a one-time pest line on the same estimate and the one-time choice the estimate page shows beside the plan are priced from it. A one-time job priced alone never carried the adjustment. The plan price keeps it. A quote already priced keeps its one-time amount when the gate changes. It changes a price, so the owner flips it. Off or unset = new quotes price as before. Kill = unset.)
 *   GATE_RETURNING_SETUP_FEE_GAP=true (owner 2026-11-24 "make this a rule", 2026-11-25 "I'd like to automate this": a customer who cancelled and comes back pays the $99 WaveGuard setup fee again only when the gap from the last completed visit of the same plan (pest or mosquito) to the day of the quote is longer than one plan cycle plus 30 days: quarterly over 121 days, bi-monthly over 91, monthly over 60. Inside that window the quote carries no fee, with no staff step: the estimate tool shows why, the page leaves the fee out and the accept bill never charges it. Covers quotes the staff or a technician save, a customer's own service change on the estimate page, the customer's own plan-restart quote, the website quote with its self-booking, and the quotes drafted from a call or a text thread. It decides each time a quote is priced, so a quote already saved keeps its fee until it is priced again. It lowers a price, so the owner flips it. Read at call time via returningSetupFeeGapLive(), strict 'true', dark by default. Off = the fee is charged exactly as before. Kill: unset.)
 *   GATE_CALL_GIVEN_VISIT_TEXTS=true (EVERY VISIT since owner 2026-11-24 PM "auto add them" and 2026-11-26 "simpler": the named person also goes on the customer's own list, customer_reminder_contacts, and gets these three texts for every visit of that customer, unless the caller said "just this visit"; the staff and portal list with its own stop ships before this flips. Earlier: owner 2026-11-24 "yes, visit only", narrowing the 2026-10-29 caller-given-contact ruling: when a caller books a visit on a call and gives another person's number to be texted ("my husband Bob will be home, text him too"), that person gets three texts for that ONE visit only: its booking confirmation, its reminders and its en-route text, as plain informational copy with no management link; the en-route text carries a map-only tracker link of the person's own, never the account holder's tracker link (owner 2026-11-24 "yes he gets it") (the caller must have agreed to appointment texts for that person; their own text choices, STOP and any decline are honored and the send window applies). Nothing else: no portal login, no review ask, no email, no text about another visit, no account-level consent. The number is kept on its own row tied to the visit (visit_text_recipients), never on the customer. Anything beyond those three texts still goes through the Reply-YES flow, unchanged. Named risk: a text to a person who is not the account holder. Kill = unset, instant off: the three senders read callGivenVisitTextsLive() at call time. Off = today's behavior, no extra read.)
 *   GATE_SETUP_FEE_BILL_BUTTON=true (owner 2026-11-24 "do whateverr you rec", after a Mark Won first visit on 11-23 completed with NO invoice and only the "Completed first visit needs manual billing" bell: that bell gets a "Bill and send" button. One tap, then a confirm: it creates one invoice for the visit and the setup fee through the Intelligence Bar's create step and texts it through the bar's send step. Only the plain case: one visit, nothing on it billed, the fee not settled anywhere; anything else says to use the Invoices page. Off = the bell has no button, as before. Kill: unset.)
 *   GATE_INVOICE_ESTIMATE_DISCOUNT_LINES=true (owner 2026-11-22, "yes, it should": a visit booked from an accepted estimate is invoiced at its full price with the WaveGuard tier discount and the estimate's own discount (for example Military Discount) as their own lines, instead of one line at the already-discounted price, so the invoice, pay page, receipt and PDF show the savings. The first bill written when an estimate is accepted lists them the same way, from the same numbers for each first-day visit. Only while the visit still costs exactly the estimate's price for each application and has no price, discount, add-on or prepayment of its own, and only when the estimate names every dollar of the saving; otherwise the invoice keeps one line. The total never changes. It has a gate because it changes what invoices list. Read at call time via invoiceEstimateDiscountLinesLive(), strict 'true', dark by default. Off = visit invoices and first bills are built exactly as before; invoices already written keep their lines. Kill = unset.)
 *   GATE_PRESLAB_LARGE_RULES=true (see reader preSlabLargeRulesLive below)
 *   GATE_ONE_TIME_PEST_MEMBER_PERK_UNCLAMP=true (owner 2026-12-02 "all rec": exempts existing WaveGuard recurring members from the $99-inclusive Visit-1 clamp on one-time pest while keeping the $199 floor; dark by default; read via oneTimePestMemberPerkUnclampLive())
 *   GATE_PEST_LARGE_HOME_BRACKETS=true (owner 2026-12-02 "all rec": raises 3,000/4,000/5,500 sq ft general pest footprint brackets on new quotes from +6/+10/+16 to +12/+20/+32 [$124/$132/$144 quarterly at $112 base]; dark by default; read via pestLargeHomeBracketsLive())
 *   GATE_EXCLUSION_ROOF_STYLE_PRICING=true (owner 2026-11-19, choice 2A: the technician confirms the roof style on site with one tap in the rodent exclusion estimate (Shingle, Flat tile, Barrel tile, Metal, Other) and the quote uses only his answer; the county roof words and the photo read show beside the control as a suggestion and never set a price. Any tile roof (Flat tile or Barrel tile) multiplies the roof/high wire-mesh points by 1.25 (never bird boxes, mesh or ground points). Barrel tile also adds a "Barrel tile eave closure" line at $12 per foot of eave the technician measures, $395 minimum for that line; zero feet adds no line. Nothing tapped = today's price. It changes prices, so the owner flips it. Read at call time via exclusionRoofStylePricingLive(), strict 'true', dark by default. Off = every estimate without a roof-style pick prices and reads exactly as before, the admin estimate tool hides the control, and a NEW request that still carries a roof-style pick is refused (the estimate engine, fail closed); an estimate already quoted with a roof style keeps its multiplier and per-foot rate. Kill = unset.)
 *   GATE_ROOF_ENTRY_READ=true (owner 2026-11-19: staff-only roof read. From a free county aerial photo of the home, one vision model call flags the likely rodent entry-point types on the roof (returns, vent stacks, vents, chimney, utility lines, eaves, trees touching) so the technician knows where to look and the estimate is not short. It has a gate because every read is a paid vision call; a read of the same property is reused for 90 days. Off, POST /api/admin/roof-entry-read and PATCH /api/admin/roof-entry-read/:id/tech-count answer 404 {enabled:false} from the router, after the portal's global API middleware (rate limit, body parsing), with no route-level database read, staff login, image fetch or model call. Nothing reaches a customer. Strict `=== 'true'`, read at call time via roofEntryReadLive(); dark by default. Kill: unset)
 *   GATE_EXCLUSION_WHOLE_HOME=true (owner 2026-11-19: the rodent exclusion estimate offers a "Whole home" seal beside the usual spot seal. A whole-home seal replaces the $195 / $295 job floor with the home-size minimum from Settings (today $395 up to 1,500 sq ft, $595 up to 2,500, $895 up to 4,000, $1,295 above) and includes a 1-year re-entry guarantee in the price; renewing it costs the usual guarantee tier price ($199 / $249 / $299). The customer estimate then states the included guarantee. It changes prices, so the owner flips it. Read at call time via exclusionWholeHomeLive(), strict 'true', dark by default. Off = every estimate without a whole-home pick prices and reads exactly as before, the admin estimate tool hides the seal scope choice, and a NEW request that still asks for a whole-home seal is refused (the estimate engine, fail closed); an estimate already quoted as whole-home keeps its terms. Kill = unset.)
 *   GATE_VOICE_GPT_LIVE_TEST=true (owner 2026-11-19, spend cap $5: on Sandy's sandbox test number only (VOICE_RELAY_SANDBOX_NUMBER), a caller who presses 71 (voice marin) or 72 (voice delta) during the greeting talks to OpenAI's GPT-Live speech-to-speech model instead of the Sandy chain, to compare the two by ear. It has a gate because every GPT-Live call is a paid OpenAI call. The line has no lookups unless GATE_VOICE_GPT_LIVE_TOOLS is also on (client delegation: no paid OpenAI backend model) and cannot book, take a lead, text or transfer. Each call is capped at 10 minutes, and a per-call worst-case reservation ($0.525) keeps all GPT-Live calls under VOICE_GPT_LIVE_TEST_MAX_USD (default 5). Twilio also bills each call's Media Stream (about $0.004 a minute), which the reservation does not count, so the flip needs the owner's yes for that too. The server records reply delay and cost (never the call's words) on call_log.metadata.gpt_live. Off, 71 and 72 behave like any other unknown code (the production profile). Strict `=== 'true'`, read at call time via voiceGptLiveTestLive(); dark by default. Kill: unset.)
 *   GATE_VOICE_GPT_LIVE_TOOLS=true (owner 2026-11-24 "ok lets give it read and write": on the GPT-Live trial line only, and only while GATE_VOICE_GPT_LIVE_TEST is also on, GPT-Live's delegations are answered by one Sandy conversation per call (RelayConversation, sandbox mode) instead of one fixed sentence. Public information only (no account reads, no caller recognition, no open times): prices, services and a new-customer request that is a dry run on the sandbox line and changes nothing. It has a gate because each answer runs paid model calls (VOICE_RELAY_SANDBOX_MODEL), on top of the voice time the $5 ledger counts; the practice line has no paid tool call, only model rounds: at most 15 answers a call, each at most 3 model rounds with SDK retries off and no mid-call provider switch (built into the practice line), so at most 45 provider requests a call, counted per ask as brain_rounds in the summary, then the fixed sentence; an answer slower than 6 s gets one holding line first, and one slower than 20 s is given up with a fixed "call or text the office" line. The bridge stores only counts and times (brain_asks, soft and hard timeouts, per-ask ms), never words. Strict `=== 'true'`, read at call time via voiceGptLiveToolsLive(); dark by default. Kill: unset.)
 *   GATE_VOICE_SANDBOX_RECORDING=true (owner 2026-11-25 "both", the test-call grader: on Sandy's sandbox test number only (VOICE_RELAY_SANDBOX_NUMBER), Twilio records a call when the caller is provably a staff phone (a Twilio-signed request, a carrier-verified caller number, and the whole number is a staff forward number, twilio-numbers isStaffForwardE164), so the owner's own test calls can be listened to and graded afterwards. Nobody else is recorded. The recording starts after the recording disclosure has played in full, covers both paths (the Sandy relay and GPT-Live cells 71 and 72), has no status callback, so the call recording pipeline never sees it (no transcript, no extraction, no lead), and stays at Twilio until it is deleted there: the portal deletes nothing, and the test-call grader (an operator script outside this repo) deletes it after grading. It has a gate because Twilio bills each recorded minute (about $0.0025, about one cent a test call), which is outside the grader's $0 yes, so the owner flips it. Off = the sandbox TwiML is unchanged. Strict `=== 'true'`, read at call time via voiceSandboxRecordingLive(); dark by default. Kill: unset.)
 *   GATE_TECH_ESTIMATES=true (owner 2026-11-09, "GO, FOR ALL": a technician prices and, in later steps, sends an estimate from the phone. It has a gate because the later steps text and email customers and because the price preview runs the paid property lookup. Off, every /api/tech/estimates route answers 404 {enabled:false} before any customer read. On, a route also needs the technician's own Can create estimates switch (technicians.can_create_estimates, off by default); an admin login always passes. Steps 1 and 2a price and save a draft estimate (sold by = the creator) and read his own; nothing is sent. Pest lines only (general pest, mosquito, rodent, termite), each open to a technician only when his job type for it is Qualified. Strict `=== 'true'`, read at call time via techEstimatesLive(); dark by default. Kill: unset.)
 *   GATE_LIVE_CALL_TRANSCRIPTION=true (owner 2026-11-16 "ok build all", live-call suite PR 1: when a staff member presses 1 to take an inbound call, Twilio Real-Time Transcription starts on the caller's call, both sides, and each final utterance is saved card-number scrubbed in call_live_utterances through POST /api/webhooks/twilio/live-transcription. It collects text only; the features that read it come later. Read via isEnabled('liveCallTranscription') at boot, strict 'true', dark by default; off = no transcription starts and the press-1 TwiML is unchanged. Spends money when on (Twilio, $0.027 a call minute): owner flip only. Kill: delete the variable.)
 *   GATE_LIVE_CALL_UPSET_ALERT=true (owner 2026-11-16 "ok build all", live-call suite: while a call is live, when the caller sounds upset and the owner is not the one on the call, one bell row and one phone banner tell him so he can step in. After a caller utterance is saved, a Claude Haiku 5.5 read of the last two minutes runs when the caller has 3 or more new utterances, at most once per 45 seconds and 8 times per call; mood upset or angry raises one alert per call. Needs GATE_LIVE_CALL_TRANSCRIPTION data. Read via isEnabled('liveCallUpsetAlert') at boot, strict 'true', dark by default; off = no model call, no new read, behavior byte-identical. Spends money when on (a Haiku call per check): owner flip only. Kill: delete the variable.)
 *   GATE_CALL_SCREEN_ALL_UNKNOWN=true (owner 2026-11-24 "trial", 14-day trial; needs GATE_CALL_PRECONNECT_SCREEN: every caller not on a customer record hears the press-1 prompt on any attestation, except a staff phone, a number on a live lead, or a remembered caller who talked with the office 30 s or more or left a message over 10 s on an earlier call; a failed-screen call writes its missed-call bell without a push. Named risk: a real caller who does not press 1 goes to voicemail. Kill = unset, instant off. Off = today's behavior, no extra read.)
 *   GATE_CALL_SCREEN_SMART_SIGNALS=true (owner 2026-12-08 "smart lookup"; needs GATE_CALL_PRECONNECT_SCREEN: expands safe bypasses across all press-1 screening including STIR-B — customers across 5 slots, live leads, staff/active techs, Google Ask Maps 833, remembered callers, and staff-replied SMS threads — and screens risky unknowns via $0 behavioral/network signals: active 7-digit spam blocks, repeat/cross-line silent callers, prior undelivered non-landline SMS, toll-free lines, and 180-day cached nonFixedVoip; fails open on timeout/error. Read at call time via callScreenSmartSignalsLive(); dark by default. Kill = unset.)
 *   GATE_CALL_SCREEN_VOIP_LOOKUP=true (owner 2026-12-08 "smart lookup", ~$0.48-$0.80/mo; needs GATE_CALL_PRECONNECT_SCREEN + GATE_CALL_SCREEN_SMART_SIGNALS: runs Twilio Lookup v2 line_type_intelligence on cache miss/expiry with a hard 800 ms fail-open timeout and 180-day cache in phone_line_types, screening only nonFixedVoip and never landline/fixedVoip or broken-cache reads. Read at call time via callScreenVoipLookupLive(); dark by default. Kill = unset.)
 *   GATE_CALL_SCREEN_VOICE_KEY=true (owner 2026-12-14 "OK DO THIS — Hands-free Press 1 or Say Hello", ~$1.95/mo at ~95 screened calls/mo; needs GATE_CALL_PRECONNECT_SCREEN: plays opening + FL §934.03 recording/transcription disclosure before a single <Gather input="dtmf speech"> ("press 1 or say hello", 1-5 spoken words or any key passes; Gather #2 stays $0 DTMF-only fallback and retries failed/over-cap speech; disclosed=1 prevents double disclosure). Read at call time via callScreenVoiceKeyLive(); dark by default. Kill = unset.)
 *   GATE_LEAD_CALL_FALLBACK=true (owner 2026-12-14 "ok do your rec", ~$0.10-$0.20/mo: routes bare CALL replies during weekday office hours Mon-Fri 8 AM-5 PM ET to Virginia first (from WAVES_CSR_NUMBER_MAP / VIRGINIA_PHONE, 18 s timeout), falls back to Adam's cell if unanswered, and sends one 1-segment GSM-7 fallback text when the final staff ring goes unanswered (8 AM-8 PM ET, idempotent per root ring row, capped at <=3 automated outbound texts per phone in 24 h). Read at call time via leadCallFallbackLive(); dark by default; off = byte-identical Adam-only ring with no fallback text. Kill = unset.)
 *   GATE_ESTIMATE_CONVERT_ONSITE_ASSESSMENT=true (owner 2026-12-14 "build now", $0/mo: adds a default-OFF tech toggle on single-service quotes and on the active On Site Waves Assessment job card so a customer accepting on site can choose "Treat today while tech is here" instead of booking a future day. Holds assessment auto-closeout for 30 minutes while armed (ends immediately if the tech starts another stop), creates a fresh paid Visit 1 already on_site via createScheduledService (preserving Oct 21 protection against adopting assessment rows), suppresses duplicate booking/reminder/arrival texts, quietly closes the original free assessment post-commit, and notifies the tech. Read at call time via estimateConvertOnsiteAssessmentLive(); dark by default. Kill = unset.)
 *   GATE_CUSTOMER_APP_NOTIFICATIONS=true (customer App first preferences, account device resolution; strict opt-in via gateEnvValue)
 *   GATE_CARD_DETAILS_SYNC=true (owner 2026-11-05, Stripe audit: Stripe's card account updater renews saved cards and the portal never heard, so Auto Pay skipped a renewed card it read as expired. On, the payment_method.automatically_updated webhook and a daily 8:31 AM ET job re-read the card from Stripe and refresh the stored expiry, last four, brand and funding (services/card-details-sync.js). Sends nothing to a customer. Read at boot; dark by default in production; off = nothing is read or written. Kill switch: unset.)
 *   GATE_CALL_LIVE_ASSIST=true (owner 2026-11-16 "ok build all, use haiku", live-call suite parts 13 and 14: on the Live call panel, each call shows what the caller is asking for, the price and the next open times. While someone watches the panel, a Claude Haiku 5.5 read of the last 3 minutes runs at most once per 45 seconds and 12 times per call. The price is the pricing engine's own text; the open times come from the booking engine at the customer's account address or the address the caller said, and can call the paid Google geocoder. Text on the staff screen only; nothing reaches a customer. Off = no model call, no lookup, panel unchanged. Kill: unset)
 *   GATE_VISIT_LIVE_ACTIVITY=true (owner 2026-11-11, "do this first Visit day on the Lock Screen": on visit day an iPhone with the Waves app shows one live card on its Lock Screen when the technician goes on the way, and the card follows the visit: on the way, arrived, service complete. The iPhone app reports its Apple start token through POST /api/push/live-activity-token and the server keeps it on that phone's own push registration row (iOS 18 or later, an app version that has the card). The card follows the customer's "technician on the way" notice switch, their choice to get appointment notices themselves, and their app notification switch; it sends no text or email and changes no existing notice. The server starts it when the tracker goes on the way, sends one update at arrival, and ends it at service complete (it stays 15 minutes) or at once when the visit is cancelled, moved or rewound; a 2-minute sweep repairs a missed step and takes a card down when a step outlasts its time limit (services/visit-live-activity.js). VISIT_LIVE_ACTIVITY_CUSTOMER_ALLOWLIST (comma-separated customer ids) narrows it to those customers for the first test. Needs Apple's Broadcast Capability on the app id. Strict === 'true', read at call time by visitLiveActivityLive(); dark by default; off = the route stores nothing, no card starts, and the sweep takes every live card down within 2 minutes. Customer-facing, so the owner flips it.)
 *   GATE_MULTI_HOME_ALL_HOMES=true (owner ruling 2026-08-06, "the 10% applies to EVERY home in a multi-home group"; owner 2026-11-04, homes on separate profiles linked as "Same family" count as one group. Changes prices, so the owner flips it. When a home's recurring plan starts with the Multi-Home Discount (an accepted recurring estimate whose manual discount is the catalog preset multi_home, accepted in the last 14 days, on a profile that is multi-home by its own flag or by the Same family link), a 15-minute job puts the same discount on the upcoming visits of the family's OTHER homes: other properties on the same profile and the plans of every other linked profile. It does what the Edit appointment "This and following" save does, through the same helper and guards (services/multi-home-discount-apply.js): from the series' next upcoming visit on, only for per-application plans whose visits are flat (no add-on lines, no discount yet), and the series template is stamped so later auto-extended visits carry the discount too. Anything else (monthly membership, prepaid year, prepaid money, a live invoice, a card confirmation in flight, a plan on hold, a visit already discounted, a series shape the helper refuses, GATE_EDIT_APPT_PRICE_SERVICE_SCOPE off) holds with a reason, rings one Billing bell per home and reason, and is retried on later runs. Each home is recorded in multi_home_discount_applications (applied | held | already_discounted) and once in audit_log. Sends nothing to a customer. Strict opt-in, read at call time via multiHomeAllHomesLive(); off = the job returns before any query. Kill switch: unset. Discounts already written stay.)
 *   GATE_MULTI_HOME_DISCOUNT_EMAIL=true (owner 2026-11-04, family build PR 3: the automatic "Your Multi-Home Discount is on" email. Once a home's recurring plan has started with the Multi-Home Discount and the GATE_MULTI_HOME_ALL_HOMES job has put the discount on every other home of the family (every current target of the source estimate is applied or already_discounted in multi_home_discount_applications, none held), the paying address gets ONE email listing each home it pays for with each home's price per application (services/multi-home-discount-email.js, template customer.multi_home_discount_on, transactional_required stream). One email per source estimate and paying address, ever; only for sources inside the PR 2 14-day window, no catch-up. Needs GATE_MULTI_HOME_ALL_HOMES on too. The owner flips it only after approving the copy. Strict opt-in, read at call time via multiHomeDiscountEmailLive(); off = no query, no send. Kill switch: unset.)
 *   GATE_DAY_REPLAN=shadow|true (owner 2026-11-03, "lenient re-plan": the route is re-planned as leniently as possible to save drive time. Any visit may get a new hour (first visits, one-time visits, hand-placed visits and customer-confirmed visits too); the only lock is 24 hours: a visit whose 24-hour reminder is due or sent never changes. NO text about the change goes out; the 24-hour reminder carries the new time, and the night writer already re-syncs reminders silently. A read-only replay over 25 past work days measured 258 minutes less drive (7%) with a 10-minute floor. Shadow (PR 1) plans and only LOGS: a nightly 4:40 AM ET job (services/day-replan, after the 4:20 reorder pass, holding the same writer lock as the 4:10 run) plans each technician's days from tomorrow out to DAY_REPLAN_DAYS_AHEAD (default 14) days with the free straight-line drive model (no Google, no AI, no paid call) and writes one row per planned technician-day to day_replan_plans (ids and minutes only). In shadow it NEVER writes scheduled_services or appointment_reminders and sends or notifies nobody. Values: shadow = log the plans; true = APPLY (PR 2, the owner's flip): the same plans, and each tech-day the planner and the app's own simulator accept is re-read and, in ONE transaction under the app's scheduling fence (date occupancy lock, tech-day locks, every live row of the date locked), re-validated, written (the moved visits' windows, one reschedule_log row each with the initiator day_replan, the route numbers) and checked against the app's occupancy predicate, all or nothing, with no text or push (reminders sync silently after the commit); unset or anything else = off, no database read. Rollback of the flip = set it back to shadow. Read at call time via dayReplanMode(), so a flip needs no redeploy; dark by default.)
 *   GATE_VOICEMAIL_TEXT_CALLER_ONLY=true (security audit run 3, 2026-11-05, fix C2: the voicemail quote-link text (GATE_VOICEMAIL_LEAD_SMS) goes only to the number that called, the inbound leg's caller ID, never to a different number the caller speaks on the recording. A spoken callback number that differs stays on the lead for staff, with a timeline note, and is not texted. The first name in the text is used only when it is a plain name (letters, space, apostrophe or hyphen, at most 30 characters), else the greeting says "there"; the service words come from a fixed list of Waves service names (the same names the booking-abandon text uses), picked by keyword, else the existing fallback "pest control". A text queued for later while the gate was off is not sent once it is on (its replay is refused). The send window, consent, one-text-per-number and hold checks are unchanged. Strict `=== 'true'`, read at call time via voicemailTextCallerOnlyLive(); dark by default; off = byte-identical to today. It governs customer texts, so the owner flips it.)
 *   GATE_MOVE_NOTICE_EMAIL=true (owner 2026-10-24 "reschedule email": the email version of a reschedule or cancellation text that reached nobody. A customer whose line cannot take texts (a landline, a carrier bounce) otherwise hears nothing when a visit moves or is cancelled. On, when the reschedule text (handleReschedule, sendRescheduleNoticeForVisit) or the cancellation text (handleCancellation) reached no recipient and was not held (send window, visit move, unreadable settings), or a carrier later bounced it (handleUndeliveredSms), the customer gets the same notice by email (appointment.rescheduled / appointment.cancelled, transactional). No usable email raises the no-channel admin alert. One email per notice. Off = today's behavior: no reschedule or cancellation email. Kill: unset)
 *   GATE_PUBLIC_LLM_SHARED_CAP=true (security audit run 2, 2026-10-22 #13: the public paid-LLM routes (Ask Waves chat, lawn-assessment and pest-identifier photo analysis) also share one daily ceiling across all IPs and processes, counted in Postgres (public_llm_daily_usage, Eastern calendar day), on top of the per-IP in-memory limiters. Each route counts once, right before the paid call, after its own limiter, honeypot, Turnstile and validation; 1500/day Ask Waves (PUBLIC_LLM_DAILY_CAP_ASK_WAVES), 300/day photo (PUBLIC_LLM_DAILY_CAP_PHOTO); over the cap = the same 429 message. A database error fails open. Read at call time via publicLlmSharedCapLive(), strict 'true', dark by default; off = unchanged, no database call. Sends nothing to a customer.)
 *   GATE_PORTAL_CHAT_CUSTOMER_CAP=true (security audit run 3, 2026-11-05: POST /api/ai/chat, the signed-in customer's paid AI chat, had no limit of its own beyond the broad global /api limiter, so one login could start thousands of flagship-model turns. On: each customer gets at most 10 chat turns a minute (in memory, per process) and 60 a day (Eastern day, counted in Postgres in public_llm_daily_usage, bucket portal-chat:<customerId>, so it survives deploys and holds across processes; PORTAL_CHAT_DAILY_CAP_PER_CUSTOMER overrides the 60). Counted after validation, before the model call; over a limit the customer gets a short canned reply (HTTP 200, no model call). A database error fails open to the minute limit. Read at call time via portalChatCustomerCapLive(), strict 'true', dark by default; off = unchanged, no database call. Owner flips it and approves the reply text.)
 *   GATE_AI_CREDIT_KEYS=true (owner 2026-10-29: the owner's Claude Max / ChatGPT Pro plans each give a monthly API credit that lands in its own API organization. With this on and ANTHROPIC_CREDIT_KEYS / OPENAI_CREDIT_KEYS set (comma-separated, one credit-only key per organization), Anthropic and OpenAI calls that carry the main key are tried on the credit keys first, in order, and fall back to the main key when a credit key runs out of credit, is rejected or is rate limited (paused in memory 6 h, 1 h or the retry-after time). Only stateless calls move (messages, count_tokens, chat completions, embeddings, moderations, images, audio, and /v1/responses with store:false); file, container, batch, session and streamed-body calls stay on the main key. One wrapper around globalThis.fetch installed at boot by server/services/llm/credit-key-pool.js, so a flip needs a redeploy. Strict 'true', dark by default; off = nothing wrapped, every call as before. Sends nothing to a customer.)
 *   GATE_REVIEW_ALREADY_REVIEWED=true (owner 2026-11-04 "1 + 2": in the completion panel a customer marked as already reviewed ("Left Google review", the mark every review ask already skips on) gets the review box off and greyed out, labeled "Already left a Google review" with the Eastern date of the newest linked live Google review, else the day the mark was set; the one-time recap box is unchanged. The first review ask also gets a second off reason, "Already left a review": the completion saves it on the visit record and marks the customer as reviewed in the same transaction, so no later visit asks again. Read at call time via reviewAlreadyReviewedLive(), strict 'true', dark by default; off = the box, the preview and the saved choice are byte for byte as before. Stops review texts to each customer a tech marks, so the owner flips it.)
 *   GATE_REVIEW_LATE_CLOSE_ASK=true (an admin backdated quiet closeout within 7 days of the worked day still sends the normal review ask; owner 2026-11-20 D6 R3, widened 3 -> 7 days owner 2026-12-15 "fix coverage"; off = today's quiet closeout)
 *   GATE_REVIEW_ASK_RESULTS_VISIT=true (a recurring lawn customer is first asked for a review on the 3rd completed lawn visit, a recurring tree & shrub customer on the 2nd; owner 2026-11-20 D6 R2; off = every recurring visit asks as today)
 *   GATE_REVIEW_ASK_DAY0_COMMS=true (owner 2026-11-29 "build both": when GATE_REVIEW_ASK_TECH_VOICE is on, personalizes Day-0 and Day-4 review texts for one-time and recurring visits from customer communications only — SMS, inbound calls, emails, portal messages/requests/chat, visit request — on Claude Sonnet 5.5 + GPT-6.1 Sol cross-check, 1 SMS segment, 72h friction hold, $0 skip on quiet/logistics visits; dark by default; kill = unset)
 *   GATE_LIVE_CALL_BACKUP_TRANSCRIPT=true (owner 2026-11-16 "ok build all", live-call suite part 10: when an answered inbound call has NO recording (Twilio holds none; the unrecorded-call watchdog rings for these), its live text from call_live_utterances becomes the call's transcript, labelled Agent:/Caller:, stored with provider twilio_realtime, and the normal pipeline runs on it: extraction, summary, follow-ups. Only the 5-minute missing-recording sweep starts it, after Twilio's lookup found no completed recording and 30 minutes after the call ended. A call WITH a recording never uses it, and a failed transcription of an existing recording stays no_transcription for the sweep to retry. Needs GATE_LIVE_CALL_TRANSCRIPTION on to have any text. Risk: the live text can carry the follow-ups that text a customer, so it ships dark. Read via isEnabled('liveCallBackupTranscript'), strict 'true'; off = a call with no recording ends no_transcription as before. Kill: delete the variable.)
 *   GATE_YARD_WRAPPED=true (owner 2026-10-31 perks round 4, build ask 2026-11-01: "Yard Wrapped", a year-in-review card for WaveGuard members on the Home tab of the customer app. From Dec 1 to Jan 31 (Eastern time) an active member with at least 3 performed visits in the year (the December year, so January still shows the year just ended) sees counts only: visits and the split by service line, the first and last tech-confirmed lawn score when there are two or more, up to 5 pests or weeds the year's products were logged for (each screened by customerCopyViolations), the technician who did the most visits, one lawn photo the app already serves, and the registered company name. A Share button hands the stats to the phone's share sheet. One read-only endpoint, GET /api/yard-wrapped. Read at call time via yardWrappedLive(), strict 'true', dark by default; off = the endpoint answers {enabled:false} with no database read and the card renders nothing, byte-identical to before. Sends nothing to anyone.)
 *   GATE_SHORT_CALL_RECORDING_SWEEP=true (owner 2026-11-19 "FIX": the 5-minute recording sweep, the restart-safe backstop for the in-memory processing timers that a deploy wipes, also takes a recording of 10 seconds or less on its first pass (a call never processed, or a pass that died) while its call is under 24 hours old. Before, the sweep took only recordings over 10 seconds, so a short call (often a cancel) that ended during a deploy never got a transcript (an 8-second cancel call on 2026-11-18). A short call that ended in no_transcription or extraction_failed is still not retried, and a finished one is not run again. The call-processing stall watchdog, the ops queue, the call-processing stats and the agent-control run list read the same length rule (config/call-extraction-retry.js). A short call older than 24 hours is never swept. It has a gate because each swept call is a paid transcription and extraction (estimate under $1 a month) and a processed call can text the caller (for example the voicemail text), so the owner flips it. Read at call time via shortCallRecordingSweepLive(), strict 'true', dark by default; off = every rule is byte-identical to before (over 10 seconds only). Kill: unset.)
 *   GATE_BACKLINK_SIGNUP_URL_GUARD=true (security audit run 2, 2026-10-22: the backlink signup worker's Chromium opens only an http(s) URL whose host resolves to public IPv4, the model's signup_url must stay on the queued site, and a route guard aborts requests to blocked hostnames or literal non-public IPs. Read at call time via backlinkSignupUrlGuardLive(), strict 'true', dark by default; off = navigation exactly as before. Sends nothing to a customer.)
 *   GATE_EMAIL_AUTH_STRICT=true (inbound email trust: hasAlignedAuth parses only real Authentication-Results method results, and a vendor invoice books an expense only when the sender authenticated as its From domain; strict `=== 'true'`, read at call time by emailAuthStrictLive(); dark by default; sends nothing to a customer)
 *   GATE_NEWSLETTER_CLICK_BOUND=true (security audit run 2, 2026-10-22: the newsletter event link /api/public/newsletter/e/:token/:eventId redirects to the event's URL only when the token is a real delivery and the event is in that send's lineup (locked or alternate ids); any other pair goes to the homepage, so the portal host is not an open redirect; the target is the URL the send carried (newsletter_sends.event_url_snapshot, written at send time). Read at call time via newsletterClickBoundLive(), strict 'true', dark by default; off = redirect exactly as before. Sends nothing.)
 *   GATE_NEWSLETTER_AUTO_SEND=true (owner 2026-10-30, option A: the weekly issue sends itself Thursday at 6:00 AM ET once the automatic checks pass (day moved from Tuesday, owner 2026-11-26). The Wednesday proof step queues it and emails the owner an FYI copy; the first 3 weekly issues go only to readers who opened a Waves email in the last 90 days, then to every active reader; a HOLD reply or Cancel schedule in History skips that week. The inactive-reader check-in email also queues itself. Needs GATE_NEWSLETTER_PROOF_APPROVAL on. Read at call time via newsletterAutoSendLive(), strict 'true', dark by default; off = the issue waits for an APPROVED reply, as before. Emails the list.)
 *   GATE_PEST_INSIDER_AUTO_SEND=true (owner 2026-11-19 build go, Waves Pest Insider: an issue the planner built the Wednesday before its 1st- or 3rd-Thursday send date becomes a draft for its warm audience; the proof step emails the owner an FYI copy and queues it, and it sends itself Thursday at 7:00 AM ET (only until 10:00 AM ET). A HOLD reply or Cancel schedule in History skips that issue. Needs GATE_NEWSLETTER_PROOF_APPROVAL on and NEWSLETTER_PROOF_APPROVERS set. Read at call time via pestInsiderAutoSendLive(), strict 'true', dark by default; off = the planner only records a shadow row, and a queued issue stays unsent. Emails the list.)
 *   GATE_CAGE_TWO_SIZES=true (owner 2026-11-19, reply "cage 1000": the pool cage size has two sizes, Medium for a cage up to 1,000 sq ft and Large above, in place of Small, Medium, Large and Oversized. The property lookup sizes a county-measured cage that way, the satellite answer maps Small, Medium and Large to Medium and Oversized to Large, and the estimate tool offers only Medium and Large. The 2,000 sq ft Medium office start no longer applies while this is on. Not changed: any saved estimate keeps its saved size and price; the price of each size; the satellite prompt; every automatic customer price (website quote, service-report offer card, restart offer) keeps today's manual-quote hold for a cage that today's four sizes call Large or Oversized. It has a gate because it changes a starting price. Read at call time via cageTwoSizesLive(), strict 'true', dark by default; off or unset = four sizes exactly as before.)
 *   GATE_PEST_PRICE_PHOTO_FACTS=true (owner 2026-11-21, reply "1, 2": an automatic pest price keeps the three photo facts it reads, shrubs, landscape complexity and near water, when the property lookup's only doubt is the lawn area. Today a lawn-area flag drops all three and the price uses "moderate, moderate, no water"; the estimate tool keeps them. Applies to every price from the customer price path: the plan offer after a one-time job, the plan card in the customer portal, the offer card on the service report, the plan start and the one-tap purchase. Pest only: mosquito, lawn, tree and shrub and termite lines keep today's facts. A one-time pest price shown beside the plan is the plan's quarterly rate times a multiplier, so it follows the plan price; a one-time job priced alone does not change. Still dropped: a weak photo (grade under 60 or no grade), a photo that conflicts with county records, a lookup with no lawn number from the photo, a lookup with any other flag (wrong address, a lot shared by a development, a doubted home size, a flag on a pool, shrub, tree or landscape read), and any one fact the AI providers disagreed on. Not changed: the estimate tool, the website quote, any saved estimate. It has a gate because it changes a price. Read at call time via pestPricePhotoFactsLive(), strict 'true', dark by default; off or unset = today's prices.)
 *   GATE_CARD_ON_FILE_REMINDER=shadow|true (owner 2026-11-24, "go with your recs": a customer whose last usable payment method was removed, or whose card expired, gets one "add a card" email 3 days later, only when they still have no usable payment method, still have an upcoming self-pay visit (not payer-billed, not commercial bill_by_invoice, and not covered by prepay), are active, are not paid up on an annual prepay for that visit, have no active email suppression, and were not sent this email in the last 30 days. Every one of these is checked again at send time. A customer who turned Auto Pay off on purpose and kept a card is never emailed. The email link opens the billing tab's Add card form in save-only mode: saving the card never turns Auto Pay on. Runs inside the daily 10:05 AM lifecycle email sweep. Values: shadow = decide and record who would get it (card_on_file_reminders rows with outcome shadow), send nothing; true = send. Strict: exactly 'shadow' or 'true' (trimmed, any case), read at call time via cardOnFileReminderMode(). Anything else = off, no query. Removal triggers read payment.method_removed email rows or autopay_log payment_method_removed events. Kill: unset)
 *   GATE_ACH_FAILURE_EMAIL=true (owner 2026-11-16: a customer whose bank (ACH) payment fails gets one email for the stage the failure reached: the retry notice, the switch to the card on file, or the bank suspension with a link to update the bank account. The three bank-failure texts stay off (owner 2026-09-28) and get no text fallback. One email per payment intent and Stripe event; a replayed event sends it only when it is missing. Strict `=== 'true'`, read at call time via achFailureEmailLive(); dark by default. Off = no email, nothing else changes. Kill: unset)
 *   GATE_SMS_ANY_LANGUAGE_TRIAL=true (test answers to customer texts in another language: the text is translated to English, the normal SMS drafter answers it with every English check, and the reply is translated back and double-checked (numbers, times, prices, links unchanged; a back-translation must say the same thing). Stored in sms_translation_trials for the owner to read; NOTHING is sent and the real reply path for these texts is unchanged. Strict opt-in via gateEnvValue, read at call time by server/services/sms-translation.js; dark by default. Sends nothing to a customer.)
 *   GATE_SMS_ANY_LANGUAGE_INBOX=true (inbox assist for a customer text in another language: when GATE_SMS_ANY_LANGUAGE_TRIAL has stored a test answer for the customer's latest text and nobody has answered it, the Communications composer shows the English translation of their text and the checked reply in their language beside its English, with a Use button that fills the message box. Staff press Send through the ordinary composer; nothing sends on its own and no reply path changes. Strict opt-in via gateEnvValue, read at call time by server/services/sms-translation.js inboxAssistFor(); dark by default; off = GET /admin/communications/agent-draft returns translation: null.)
 *   GATE_AWAY_WATCH=true (WaveGuard perk Away Watch + Welcome Home, owner approved 2026-10-31 and told us to build 2026-11-01: a WaveGuard member (isMembershipCustomerRow; every surface and every consumer checks it, so dates on a non-member's row do nothing) sets the day they leave and the day they are back, in the customer app (Property tab) or in Customer 360 (a technician's 360 view never carries the dates). On each visit inside that window the tech job card and the tech Visit Brief (GET /admin/schedule/:id/visit-brief, key awayWatch, after the reassignment recheck) say to take 3 photos of the outside of the home from the ground and note standing water, the closeout refuses a performed visit with fewer than 3 photos (away_watch_closeout_photos_upload_required; the body's completion photos, the visit photos staged from Tech Home and a linked lawn assessment's customer-visible photos each count once), and the last visit before the return day also says to do a lanai cobweb sweep (no product). The photos reach the member in the normal completion text and service report; it sends no new message. Strict opt-in: exactly 'true', read at call time by server/config/feature-gates.js awayWatchLive(). Dark by default; off = the two writers ignore away_watch_from / away_watch_until, neither GET returns them, the job card and closeout are unchanged. Not a security or home-watch service. The pest Away Mode (property_preferences.away_mode_until) is a separate feature.)
 *   GATE_SMS_BARE_YES_REPLY=true (owner 2026-10-29, weekly sweep #5007 B3: a bare "YES" text from a number with nothing to re-subscribe (no active suppression, texts not turned off on the customer, no recipient ask the YES would confirm) is an ordinary reply: it reaches the reply bell and the inbound consumers instead of getting "You've been re-subscribed". START and the other opt-in keywords are unchanged; a failed lookup keeps the opt-in. Read at call time by server/routes/twilio-webhook.js via smsBareYesReplyLive(); dark by default; off = a bare YES is START, as before. Sends nothing new to a customer.)
 *   GATE_CALL_BOUNCE_SELF_FIX=true (owner 2026-11-17, "plan, but after plan just build using your reccomendations", page NN7Qm52t: a bounced call email fixes itself. When a customer's PRIMARY email hard-bounces, every candidate must name one address, a call record must hold that complete address (a spelled-out or decoded guess never counts), and the newest call that talks about email must give it as the caller's email in its AI extraction (a read-back the caller turned down does not count). The fix must be small (same domain, at most 2 changes, no letter of the bounced address dropped), must never have bounced or been on the do-not-email list, and must pass the rescue checks with a verified mail server. Then the bounce rescue saves it once per customer, writes a customer note with the old address and rings one office alert; nothing is resent. A later processed call that talks about email re-runs the rescue for a bounced address with no fix, and the AI decode also reads spoken corrections ("knock off that 3-7") for a suggestion to a person. Changes where customer email goes, so the flip is the owner's. Strict `=== 'true'`, read at call time via callBounceSelfFixLive(); dark by default. Kill: unset.)
 *   GATE_RESCHEDULE_CAP_ALL=true (security audit run 3, owner 2026-11-05 "ALL": the public reschedule link had no daily limit for a customer with a completed visit, texted the customer on every move, and re-geocoded an unpinned visit address on every page view. On: one reschedule link commits at most 3 moves of a visit per ET day, for every customer (the 4th gets the same text-or-call-us answer a first visit gets after 2 moves, 409 MOVE_LIMIT); a repeat move of a visit within 15 minutes of an earlier customer move sends no notice of its own, the visit's texts wait 15 minutes from the latest move and the stranded-confirmation sweep then sends one text with the latest time; the page geocodes an unpinned visit address through the memoized services/geocoder.js (no repeat Google call) and saves the pin through persistServicePin (the service-location backstop's write, needs GATE_ROUTE_REORDER and GATE_ROUTE_REORDER_REPAIR). The refusal and the fewer texts are customer-visible, so the owner flips it. Read at call time via rescheduleCapAllLive(), strict 'true', dark by default; off = the page behaves exactly as before.)
 *   GATE_SMS_VOICE_PROFILE_PIN=<voice_profiles.version integer> (owner 2026-10-24 "do all": the texting AI's drafter uses THAT voice profile version instead of the newest approved one. Only a version that was once approved (status approved, or superseded with an approval row in activity_log) counts; a missing, pending or rejected version, or a value that is not a whole number, falls back to the newest approved profile and logs once, with no customer data. The nightly distiller keeps running and approving as before: only the drafter's reading is pinned. The same pin is what graduation, the sealed exam and auto-send read as the effective profile. The phone agent keeps reading the newest approved profile. Each draft's intended_actions.voice_profile_version already carries the version used. Read at call time by server/services/sms-shadow-drafter.js via smsVoiceProfilePinVersion(); dark by default (unset = byte-identical); a set pin adds the prompt-version tag v. Sends nothing to a customer.)
 *   GATE_SMS_PROMPT_B1=true (owner 2026-10-24 "go b1", "yes all": the texting AI's suggestion drafter stops stalling and stops making false promises, in one prompt change. A missed-visit text gets 2-3 real open times to rebook (with no times it keeps the apology and the follow-up wording); a covered pest re-service text gets 2-3 of the re-service booking page's own openings; a reply never says a link, text, email, report, quote, proposal or photo "is being sent" unless the reply carries it, never promises that the office or a teammate will confirm, cancel, add, move, call or email something, never lets the follow-up timing promise more than a reply, and never opens a reply in an ongoing thread with Hi, Hello or Hey and a name; the latest finished visit's customer-safe notes (up to about 1,200 characters) and its findings reach the facts. Needs GATE_SMS_REAL_ANSWERS. Strict opt-in via gateEnvValue, read at call time by server/services/sms-shadow-drafter.js and server/services/context-aggregator.js via smsPromptB1Live(); dark by default (off = byte-identical prompt, facts and checks); on stamps a fresh prompt version (real_answers27_n, 28_n with GATE_SMS_OFFERS_SCHEDULER). Drafts are suggestion cards only: staff send them; sends, schedules and books nothing.)
 *   GATE_DUPLICATES_SAME_ADDRESS=true (the admin Duplicates page and /api/admin/customer-duplicates also list customers at the same address with different phones, for the office to merge or mark as separate; review-only, never auto-merged, the auto-merge cron cannot see them; read at request time via duplicatesSameAddressLive(), strict === 'true', dark by default; off = the page and API are byte-identical to before; sends nothing to a customer)
 *   GATE_DUPLICATES_SAME_NAME=true (the admin Duplicates page and /api/admin/customer-duplicates also list customers with the same first and last name but a different phone and address, for the office to merge, merge while keeping the other address as a second property, or mark as separate; review-only, never auto-merged, the auto-merge cron cannot see them; pairs the shared-phone and same-address lists already show are left out; read at request time via duplicatesSameNameLive(), strict === 'true', dark by default; off = the page and API are byte-identical to before; sends nothing to a customer)
 *   GATE_SMS_LEDGER_STALL_FEED=true (owner 2026-11-01 "go": the texting AI's learning loop also learns from the two misses its own grader finds most: the draft stalled (deferred or handed off) when the facts already held the answer, or the person who replied knew a fact the facts did not hold. The nightly 4:20 AM ET pathology job also classifies each judge-v2 judgment that is human_better with could_send no into stalled_deferred, knew_more or other (evidence type judgment_stall, same batch cap and sanitizing as the draft_unsafe feed), and the weekly proposer counts new evidence by the base prompt identity so a learned-rule letter does not reset a cell. Auto-promote may then turn a stalled_deferred proposal into a rule that states a fact the facts already hold; knew_more is never eligible and every text guard in sms-prompt-patch.js is unchanged. Strict opt-in via gateEnvValue, read at call time by smsLedgerStallFeedLive() in server/services/sms-pathology-ledger.js (auto-promote reaches it through the ledger's countedPromptVersions()); needs GATE_SMS_PATHOLOGY_LEDGER (the nightly job); the judge-v2 judgments it reads are always written; off = byte-identical feed, counts, prompts and rows. Sends, holds and changes nothing on its own)
 *   GATE_IB_LEAD_CONVERT=true (the Intelligence Bar's convert_lead write tool, owner ruling 2026-10-12 "yes to all recommendations" on the Stage 3 plan: an admin can convert one lead to an EXISTING customer on a confirm card (never owner-direct), by running the Leads page's own Convert to Customer handler (POST /admin/leads/:id/convert) in process. Writes the lead only (status won, customer link, value fields, a converted activity row, the ad funnel stage, and the lead's own estimate attached to the customer); creates no customer, books nothing, charges nothing, accepts no estimate and sends NO text, email or call to anyone. Needs GATE_IB_PLATFORM. Read at call time via ibLeadConvertLive(), strict 'true', dark by default; off = the tool is not offered and refuses every call, changing nothing.)
 *   GATE_IB_INVOICE_EDITS=true (the Intelligence Bar's invoice edit write tools, owner ruling 2026-10-12 "yes to all recommendations" on the Stage 3 plan, edit-type Invoices page actions: edit_invoice (title, notes and due date only: PUT /admin/invoices/:id; line items and the tax rate stay on the Invoices page), archive_invoice and unarchive_invoice (POST /:id/archive, /:id/unarchive) and unvoid_invoice (POST /:id/unvoid), each on its own confirm card (admin only, never owner-direct) by running the Invoices page's own handler in process. None sends a message, moves money, charges a card or refunds. Needs GATE_IB_PLATFORM. Read at call time via ibInvoiceEditsLive(), strict 'true', dark by default; off = the tools are not offered and a forced call refuses with gate_off, changing nothing.)
 *   GATE_IB_AGENT_REVIEW_DRAFTS=true (the Intelligence Bar's Agent Review draft tools, owner ask 2026-10-28, gap 7: an admin can list the AI-suggested replies waiting in the Communications composer as Agent Review drafts (list_agent_review_drafts), and approve (approve_agent_review_draft: send the draft as written, recorded accepted), revise (revise_agent_review_draft: send edited wording, recorded corrected) or ignore (ignore_agent_review_draft: record ignored, no text) ONE of them. Approve and revise run the composer's own POST /admin/communications/sms handler in process with the draft attached (its verification, atomic claim, thread parking, provider-boundary checks, canonical sender and accepted / corrected settlement), are ALWAYS a confirm card on every login including the owner's, and show the exact text, the recipient name and masked number, the inbound text it answers and any newer-text warning; the send uses exactly the carded text and stops if the customer texts again before the provider handoff. Needs GATE_IB_PLATFORM. Read at call time via ibAgentReviewDraftsLive(), strict 'true', dark by default; off = the tools are not offered and a forced call refuses, changing nothing.)
 *   GATE_IB_SET_BILL_TO=true (the Intelligence Bar's set_customer_bill_to write tool, owner ruling 2026-10-21 "BUILD" on IB gap #9: an admin can set ONE self-pay customer's Bill-To payer on a confirm card (never owner-direct), by running the customer page's own save handler (PUT /admin/customers/:id with only payerId) in process. Future billing only: offered only when the customer has no open invoice without a payer and no open checkout, so no invoice moves and nothing is cancelled; sends nothing. IB gap #19: the card can add a payer that is not set up yet first, as the page's New payer form does. Changing or removing an existing payer stays on the customer page. Needs GATE_IB_PLATFORM. Read at call time via ibSetBillToLive(), strict 'true', dark by default; off = the tool is not offered and a forced call refuses, changing nothing.)
 *   GATE_IB_UNBLOCK_SENDER=true (the Intelligence Bar's unblock_sender write tool, owner ask 2026-10-28 IB gap #6: an admin can unblock ONE blocked email sender or domain on a confirm card (admin only, never owner-direct), by running the Email page's own unblock (DELETE /admin/email/blocked/:id) through the shared unblockSender. Removes the Gmail trash filter when one is on file and deletes the blocklist row; mail already in Trash stays there; sends nothing. Needs GATE_IB_PLATFORM. Read at call time via ibUnblockSenderLive(), strict 'true', dark by default; off = the tool is not offered and a forced call refuses, changing nothing.)
 *   GATE_IB_VOID_INVOICE=true (the Intelligence Bar's void_invoice write tool, owner ruling 2026-10-12 "yes to all recommendations" on the Stage 3 plan: an admin can void ONE invoice that has collected nothing on a confirm card (never owner-direct), by running the Invoices page's own Void handler (POST /admin/invoices/:id/void) in process. Voids the invoice, stops its reminders, returns applied account credit, cancels an unconfirmed pay-page session; sends nothing. Refuses (by_owner_rule) any invoice with money received or in flight: refunds and card charges stay on the Invoices page. Needs GATE_IB_PLATFORM. Read at call time via ibVoidInvoiceLive(), strict 'true', dark by default; off = the tool is not offered and a forced call refuses, changing nothing.)
 *   GATE_IB_PREPAY_SWITCH=true (the Intelligence Bar's switch_visit_to_annual_prepay write tool, owner request 2026-11-05: an admin can switch ONE per-application customer to annual prepay from a live visit on a confirm card (never owner-direct), by running the Schedule on-site switch's own one-transaction switch (routes/admin-schedule.js runPrepaySwitch) in process: the unsent per-application draft for that series is voided and an UNPAID annual prepay invoice + payment_pending term are minted at the server-computed price. Sends nothing and charges nothing; the customer moves to annual prepay only when the invoice is paid (collect it from the invoice). Owner choice 2026-11-05: unlike the on-site sheet, the prepay can stay unpaid; voiding it from Invoices re-mints the per-application invoice. Needs GATE_IB_PLATFORM; independent of GATE_ONSITE_PREPAY_SWITCH. Read at call time via ibPrepaySwitchLive(), strict 'true', dark by default; off = the tool is not offered and a forced call refuses, changing nothing.)
 *   GATE_IB_SCHEDULE_SMS=true (the Intelligence Bar's schedule_sms write tool, owner ruling 2026-10-28 gap 5 and B1: an admin can schedule ONE plain text to a customer for a later day and time on a confirm card (never owner-direct, every login), by replaying the Communications page's own schedule-sms handler through the shared writer services/scheduled-sms-queue.js. B1: only 8:00 AM through 7:45 PM Eastern is accepted (the sender runs every five minutes with no quiet-hours check, so 7:45 PM is the latest time that always leaves before 8 PM even if two runs are missed; 8 PM to 8 AM is refused) and the bar asks for a time in that range; the page keeps its behavior. It TEXTS a customer later, so the flip is the owner's. Read at call time via ibScheduleSmsLive(), strict 'true', needs GATE_IB_PLATFORM, dark by default; off = the tool is not offered and not executable, exactly as before)
 *   GATE_IB_INVOICE_REMINDERS=true (the Intelligence Bar's invoice reminder and scheduled-send write tools, dark: an admin can pause, resume or stop ONE invoice's automatic reminders (send nothing), send the invoice's next reminder now (texts and emails the customer; the card shows the channel, the masked recipient and the exact message), or schedule an unsent invoice to go out at a set Eastern time, each on a confirm card (never owner-direct), by running the Invoices page's own handlers (POST /admin/invoices/:id/followup/pause|resume|stop|send-now and /schedule-send) in process. Needs GATE_IB_PLATFORM. Read at call time via ibInvoiceRemindersLive(), strict 'true', dark by default; off = the tools are not offered and a forced call refuses, changing nothing.)
 *   GATE_IB_COMPOSE_EMAIL=true (the Intelligence Bar's compose_email write tool, owner ask 2026-10-28 IB gap #9: an admin can send ONE new email (not a reply) to ONE person on a confirm card, every time, the owner's login included (never owner-direct), by running the Email page's own Send (POST /admin/email/send) through the shared sendEmailMessage. It EMAILS the person (a customer on file, or any one address the operator names) from the office Gmail address: plain text exactly as carded, no signature, attachment, tracking or unsubscribe link, no copy saved, no opt-out check (the page's Send runs none). One recipient only; a portal link to a customer's account in the body is refused. The card pins the recipient, From, subject and body. Needs GATE_IB_PLATFORM. Read at call time via ibComposeEmailLive(), strict 'true', dark by default; off = the tool is not offered and a forced call refuses, sending nothing. An owner flip: it emails customers.)
 *   GATE_IB_PAYMENT_PLAN=true (the Intelligence Bar's create_payment_plan and cancel_payment_plan write tools, dark: an admin can create a payment plan on ONE invoice (the card lists each installment date and amount, says the plan charges no card, and says the customer is emailed the plan confirmation) or cancel the invoice's active plan (reminders re-arm), each on a confirm card (never owner-direct), by running the Invoices page's own handlers (POST /admin/invoices/:id/payment-plan and /payment-plan/cancel) in process. Needs GATE_IB_PLATFORM. Read at call time via ibPaymentPlanLive(), strict 'true', dark by default; off = the tools are not offered and a forced call refuses, changing nothing.)
 *   GATE_IB_BILLING_MODE_EDIT=true (the Intelligence Bar's update_customer may change one customer's billing type (billing_mode) and per-application fee on its own confirm card, owner ruling D5 2026-10-06; the same billing-type rules as the customer page (services/billing-mode-rules.js), annual prepay and clearing the type refused, never owner-direct, no customer message; read at call time via ibBillingModeEditLive(), strict === 'true', dark by default; off = both fields are refused exactly as before)
 *   GATE_IB_TIER_UPGRADE_EMAIL=true (an Intelligence Bar update_customer card that raises a customer's WaveGuard tier AND changes the monthly rate they are billed emails that customer the membership.tier_upgraded notice after the card is confirmed and the update is saved; the card names the email before Confirm. Never on a bulk card, a first tier, a downgrade, a tier change with no price change, a rate the customer is not billed monthly, an auto-derived tier label, or an inactive or churned customer. Read at call time via ibTierUpgradeEmailLive(), strict 'true', dark by default; off = no pin, no card line and no email, exactly as before.)
 *   GATE_IB_REPRICE_VISITS=true (the Intelligence Bar's reprice_future_visits write tool, owner ruling 2026-10-07: one confirm card changes the per-visit price of one customer's future visits for one service, listing each visit's old -> new price; each visit is saved through the Schedule screen's own visit edit (updateVisitDetails over PUT /admin/schedule/:id/update-details), so the re-price block, validation and CAS are the screen's. Never a completed, in-progress, invoiced, prepaid, annual-prepay-covered or otherwise money-committed visit; a monthly-membership customer is refused (their price is the monthly rate). No customer message is sent. Read at call time via ibRepriceVisitsLive(), strict 'true', dark by default; off = the tool is not offered and refuses every call, changing nothing.)
 *   GATE_IB_BOOK_PLAN_VISITS=true (needs GATE_IB_PLATFORM; the Intelligence Bar's book_plan_visits write tool, owner ruling 2026-11-24: one confirm card books a RECURRING visit series for one existing customer who already has (or had) a plan for the same service, through the Schedule screen's own create handler (createScheduleBooking over POST /admin/schedule), listing every planned visit date, the technician, the address and the price per visit as the handler will stamp it. Refuses a brand-new program (use accept_estimate), a duplicate open series, any price, discount, add-on, booster, prepay or monthly-rate change, and a booking that would change the customer's WaveGuard tier or monthly rate. The booking confirmation text goes unless the operator asked for no texts; no welcome text, no invoice. Read at call time via ibBookPlanVisitsLive(), strict 'true', dark by default; off = the tool is not offered and a forced call refuses, changing nothing.)
 *   GATE_IB_GENERAL_READ=true (needs GATE_IB_PLATFORM; the Intelligence Bar's find_admin_reads and read_admin_data read tools, owner ruling 2026-10-12: on the owner login only, the bar may read what an admin screen reads. read_admin_data calls one reviewed admin GET endpoint from the generated catalog (server/services/intelligence-bar/admin-read-catalog.json) on this server as the logged-in owner and returns the JSON, capped. No write, no outside call, no file or stream. Read at call time via ibGeneralReadLive(), strict 'true', dark by default; off = the tools are not offered and refuse every call.)
 *   GATE_IB_GENERAL_EDIT=true (needs GATE_IB_PLATFORM; the Intelligence Bar's find_admin_edits and propose_admin_edit tools, owner ruling 2026-10-12: a general EDIT tool for a reviewed allow-list of small internal edits only, on the owner login only, ALWAYS a confirm card, never owner-direct. propose_admin_edit takes one method and endpoint pattern from the generated catalog (server/services/intelligence-bar/admin-write-catalog.json), the path parameters and a body limited to the fields the reviewed row lists (any other field is refused), shows each field's new value (and the current one when a reviewed read supplies it), and on Confirm sends that exact body as a PUT or PATCH to this server as the logged-in owner, so the screen's own checks apply. Never a customer message, money, price, delete, bulk change, setting, user or credential; address text shows an ADDRESS CHANGE card. Read at call time via ibGeneralEditLive(), strict 'true', dark by default; off = the tools are not offered and refuse every call.)
 *   GATE_ESTIMATE_SENT_CLOSES_ASSESSMENT=true (an estimate sent to a customer after their Waves Assessment closes that assessment visit quietly — no report, text, review ask or invoice; a sweep every ten minutes, owner ruling 2026-10-04; off = nothing runs)
 *   GATE_ESTIMATE_TWO_HOUR_EMAIL_STOPS=true (owner 2026-11-21: with the gate on, the 2-hour "estimate_sent" email (step 0) is not sent and its enrollment ends when the estimate is archived, declined, accepted, expired, void or past its expiry, when the estimate opted out of follow-ups, or when the customer replied by text or email since the send that enrolled them; it sends no new message and changes no words; a wrong stop ends an enrollment for good, so this is the off switch; off = every email and stop exactly as today)
 *   GATE_NEW_LEAD_DRIP_STEPS=true (owner 2026-11-24: with the gate on, a new lead's new_lead email sequence continues past the first email: a price email 48 hours later and a one-question email 72 hours after that; each is checked just before it sends and the enrollment ends, with nothing sent, when the lead has since been given an estimate, booked a visit, replied by text or email, or become a paying customer; this emails customers, so it is the off switch; off = the sequence ends after the first email exactly as today)
 *   GATE_ESTIMATE_REPLY_PAUSE_SINCE_ESTIMATE=true (owner 2026-11-21: with the gate on, the 14-day reply pause on the engagement engine's follow-up EMAILS counts only messages since the estimate was made, for a person who has been sent no other estimate (same customer record, same phone in any format, or an address a reply can come from); a text or email from before the estimate existed no longer skips those emails, so follow-up emails go that are skipped today; the text stages, the deferred text replay and the payment-step follow-up keep the full 14-day pause; a person who was sent another estimate, before or after this one, keeps the full 14 days; off = today's 14-day window; it sends no message by itself; read at call time via estimateReplyPauseSinceEstimateLive(), strict 'true')
 *   GATE_ESTIMATE_DUE_FIRST_VISIT=true (owner 2026-11-06 "walk all": an estimate-accept invoice is due on the day of the first booked visit linked to the accept, when that day is after today, and its reminder cadence starts on that due date; off = due on the accept day, reminders count from the send)
 *   GATE_ESTIMATE_FOLLOWUP_SERVICE_NAME=true (owner 2026-11-21: the estimate follow-up emails from the engagement engine name the service the estimate delivery email already named. The stored delivery email's service summary must be exactly Pest Control, Lawn Care, or both, and must still equal what the estimate infers now; then the follow-up says pest control, lawn care, or lawn care and pest control where it said home protection (the two-service name only) or service quote (a single-service name only); no other label is replaced. Every other word, subject, audience, cap and spacing is unchanged, and any other summary keeps today's label. Read at call time via estimateFollowupServiceNameLive(), strict 'true', dark by default; the owner flips it because it changes words in a customer email; off = byte-identical to today with no extra read)
 *   GATE_CALL_PROMISE_AI_NO_CUSTOMER=true (owner 2026-11-05, "A, AI": the call-promise AI check also judges an open Waves promise on a call with NO customer record (a job candidate, a vendor, a prospect not yet on file), by the caller's phone identity: texts and calls both ways, same checker, same guards (admissible witness, evidence-hash cache, later-human-text hold, model budgets). A number that is one of ours, a carrier sentinel, or on more than one customer record is skipped. At most 10 model calls per Eastern day for these promises across the watchdog pass and the Owed-queue pass (about $0.05 a day expected), newest call first. Read at call time via callPromiseAiNoCustomerLive(), strict 'true', dark by default; off = exactly today's behavior. Staff can Reopen from the Owed tab. Sends nothing to anyone.)
 *   GATE_TECH_LOGIN_PRIVACY=true (owner 2026-10-25, second technician: a login with the technician role sees only its own customers' alerts and promises. Customer-text bells and pushes (sms_reply, reschedule intent, voicemail callback, service report and completion text failures, Twilio failures, job complete, follow-up bells) reach a technician only when the customer is on that technician's route (the same rule the Communications routes use); an alert with no customer keeps today's routing. The Promises tab feeds (proposals, open commitments, auto-closed) list only own-customer rows and closing, dismissing or reopening another customer's promise answers 404. The customer-deleted-account push goes to admin-role staff only. A technician socket joins a room of its own (tech:<id>) instead of the office-wide dispatch:admins room and hears only ids-and-status pings about its own visits; GET /dispatch/weather/tomorrow answers a technician 403; POST /dispatch/slot-check refuses a visit or technician that is not the caller's. Admin and office logins see everything as before. Read at call time via techLoginPrivacyLive(), strict 'true', dark by default; off = byte-identical to before; sends nothing to a customer.)
 *   GATE_ESTIMATE_SLOT_ONE_PER_HOUR=true (owner 2026-10-25, second technician: the estimate time picker lists ONE opening for each date and start time, not one per technician. Of the openings sharing a start the picker keeps the one it sorts first (route-optimal, then the shortest detour to a nearby job, then the slot id); the kept opening is a complete reservable slot with its own technician and hold. The "Only N openings" count and every cut of the list follow the collapsed list, so a repeated time no longer pushes other times out. Same list the page, its search, the fresh recheck, one-tap purchase and the estimate-time text drafts read. Reserve and accept are unchanged. Read at call time via estimateSlotOnePerHourLive(), strict 'true', dark by default; off = byte-identical to before; sends nothing to a customer by itself.)
 *   GATE_MOVING_ESTIMATE=true (owner 2026-11-02 "yes to all", moving PR B1: the Moving card on Customer 360 gets "Estimate for new home" for a submitted, in-area move. The estimator opens with the customer's recurring services copied (schedules only; termite, misting, palm injection and one-time services left out), the new address filled in and the estimate linked to the move. The server waives the $99 setup fee on that estimate (owner Q2: waived for every move) and refuses the save if the move is not submitted and in area, the address is not the move's, the customer prepays for the year or pays a monthly membership, or the move already has a live estimate. When the customer accepts it, the house the move leaves does not count toward the 10% Multi-Home Discount, and the first new-house visit is placed from the new address on or after the move-in date. Strict opt-in, read at call time via movingEstimateLive(); off = the card shows no estimate action, the source route answers 404 and a save or preview naming a move is refused. The owner flips it because it waives a price. Sends nothing to a customer. Kill switch: unset.)
 *   GATE_MOVING_PORTAL=true (owner 2026-11-02 "yes to all", moving PR 2a: the customer app's My Plan offers "Take WaveGuard with you" in Account Options and when the customer picks Moving in the cancel flow. The button opens the customer's own moving page (the same /moving/<token> page the office's moving link opens): it opens or reuses the customer's move and sends nothing. Strict opt-in, read at call time via movingPortalLive(); off = no button, GET /api/property/moving answers enabled:false and POST answers 404. The owner flips it because it adds a customer-facing entry (each moving page allows the capped paid address checks). Kill switch: unset.)
 *   GATE_MOVING_PAUSE=true (owner 2026-11-02 "yes to all", Q4, moving PR 2b: a customer who moves out before giving the new address. A daily job at 10:20 ET texts a customer billed per visit once, 0 to 7 days before move-out, asking for the address with the moving link (template moving_address_reminder; claimed before the send, never repeated). On the move-out day it pauses every plan at the house left through Apply move's cancel (visits after move-out cancelled from today on, no customer text, no late-cancel fee; one-time visits and open visits dated before today stay and go to the office in one item), opens the termite pickup task when Waves-owned stations are rented, and holds the move open for 60 days; an address added later goes through the new-home estimate and Apply move. 60 days after move-out with still no address the move closes and the office gets one item. Annual prepay and monthly members, and a pause the job cannot run, go to the office once instead (no reminder text). Each office item is written with the move change it reports. The moving page's no-address receipt names the pause, or for prepay and monthly members says the office will contact them. Strict opt-in, read at call time via movingPauseLive(); off = the job does nothing and the receipt is unchanged. The owner flips it because it texts customers and cancels visits. Kill switch: unset.)
 *   GATE_MOVING_STOP_AT_MOVE_OUT=true (owner 2026-11-04 "YES app cancel those old-house visits", moving: a customer who gave the new address but whose move is not applied by the move-out day. The daily 10:20 ET move job (GATE_MOVING_PAUSE) then stops every plan at the house left through the pause's own cancel: visits after move-out cancelled from today on, no customer text, no late-cancel fee; one-time visits and open visits dated before today stay and go to the office in one item; the termite pickup task opens when Waves-owned stations are rented; a plan the move's new-home estimate booked is never touched. Annual prepay and monthly members, and a stop the job cannot run, go to the office once instead. The move stays open for the new-home estimate and Apply move, which then finds nothing left to stop. The moving page's receipt for a customer billed per visit says the old-home visits after move-out are cancelled. Needs GATE_MOVING_PAUSE. Strict opt-in, read at call time via movingStopAtMoveOutLive(); off = only moves with no address pause, and the receipt is unchanged. Kill switch: unset.)
 *   GATE_MOVING_AUTO_APPLY=true (owner 2026-11-04, option A of the hands-off moves page: "App applies the move, with the same preview checks as the office button". A job every 15 minutes applies each submitted move whose new-home estimate the customer accepted: it reads Apply move's own preview and confirms it on that preview's version, as an office click would (new home made primary, old-house plans stopped after move-out with no customer text and no fee, termite pickup task, move closed as applied). A refusal the office must handle (prepay or monthly billing, a paid visit, the primary property changed, a plan it cannot tie to the house, ...) rings one office item per move and refusal, and the Moving card keeps its Apply button; a visit under way, or an accept under an hour old whose new home or plan is not saved yet, waits for the next run. Strict opt-in, read at call time via movingAutoApplyLive(); off = the office presses Apply move as before. Kill switch: unset.)
 *   GATE_MOVING_AUTO_ESTIMATE=true (owner 2026-11-04, option A of the hands-off moves page: "App looks up the new home, prices the plan he has now (same services, his live cadence, no $99)". A job every 15 minutes makes the new-home estimate the office would make from the Moving card, once per move, for a submitted move whose new address is in our area and has no estimate yet: the same estimate save, the move's stamp and $99 waiver, priced by the server, saved as a draft (nothing goes to the customer). Free checks first (billing lane, tenant account, termite, misting or palm on the plan, no earlier estimate, a discount on it, a plan that is not one pest plan, a visit schedule or price it cannot read, a unit address); then one property lookup of the new address (paid, cached 180 days, claimed before the call); the office gets the move when the county record does not confirm a single-family home and lot, the engine cannot price it cleanly, or the new visit price is more than 10% below or 25% above the current one. Each hand-off rings one office item. Needs GATE_MOVING_ESTIMATE. Strict opt-in, read at call time via movingAutoEstimateLive(); off = the office makes the estimate. The owner flips it: it spends on the lookup. Kill switch: unset.)
 *   GATE_MOVING_AUTO_SEND=true (owner 2026-11-04, option A of the hands-off moves page: "and emails the estimate. A text goes too, from 8 AM if he sent the move at night". A job every 15 minutes sends each new-home estimate the app made, once, through the office's own estimate send: email and the moving text from 8 AM to 8 PM ET; at night the email at once and the text from 8 AM, unless the customer opened the estimate first. Only the app's own draft, unchanged, while the move still waits on it; an estimate the office changed, a draft made before this job, no email and no phone, or a send that reached no one rings one office item, and the office sends it. Needs GATE_MOVING_AUTO_ESTIMATE. Strict opt-in, read at call time via movingAutoSendLive(); off = the office sends the app's draft. The owner flips it: it sends customer messages. Kill switch: unset.)
 *   GATE_ONETIME_PLAN_OFFER=shadow|live (owner 2026-11-19 "build" and 2026-11-20 "i want auto": after a one-time pest or roach job, offer the Quarterly Pest Control Service plan with no setup fee. Each morning at 10:13 AM ET a job reads every one-time general pest or cockroach job whose service was done 3 to 14 days ago (by its service record; a visit closed without the service is skipped), for a customer with an email who has no plan and has not opted out. A job is held unless the account passes the send rules (no other visit booked or done since, the job's own invoice paid and nothing else owed, the customer pays after each visit (not billed to a payer, Auto Pay not paused or off), no review ask on its way, no complaint or open request, no other open estimate, no offer to this customer in the last 12 months, the email division says yes), and the app can price the home. A cockroach job's included follow-up, once done, moves the day count to the follow-up's day. shadow = emails ONE sample of the offer email and of its reminder to the office inbox for each job that passes, so a sample means that the customer would get the offer today; it saves no estimate and no customer gets a message. live = no office sample: for each job that passes, the job makes the customer's estimate for the plan (setup fee $0, good 30 days) and emails the customer the offer with a link to it, through the email division, once per job; it sends nothing until the offer email template is published in the template editor (the publish is the approval of the words), and it never replaces another estimate the customer holds. On day 21 after the job, live emails one reminder for each offer that went out while its estimate is still open (sent only once the reminder template is published too). A home the app cannot price gets one office notification to quote it by hand (live only). live sends customer email: the flip is the owner's. If the pest price settings stop every price on a morning, it raises one admin notification. Every other value, 'true' included, is off. services/onetime-plan-offer.js. Kill = unset.)
 *   GATE_ONETIME_PLAN_EXPANDED_SERVICES=true (owner 2026-11-27: widens the One-Time-to-Plan morning sweep beyond general pest and cockroach jobs to also surface unconverted completed WDO inspections, rodent trapping jobs, stinging insect removals, and free Waves Assessments (lawn_inspection) for 1-tap office review with a prefilled Estimate Tool link and $0 setup waiver metadata. Expanded services NEVER auto-send the general-pest "first plan visit" email or auto-mint a pest-only plan; in live mode they raise one office item per job so staff picks the right Pest or Lawn plan. Strict === 'true', read at call time via onetimePlanExpandedServicesLive(); ships dark by default; off = byte-identical to today's two pest/roach service keys. Kill = unset.)
 *   GATE_INVENTORY_MARGIN_WATCHDOG=true (owner 2026-11-27: daily read-only one-way inventory cost-spike and cross-service gross margin watchdog. Alerts via one dedupe-keyed admin notification when an approved vendor cost jumps >10% above catalog baseline, when any watched non-lawn service's modeled gross margin drops below 35%, or when required material COGS mappings are missing/broken. Never mutates retail prices and never auto-cuts prices on cheaper generic substitutes. Strict === 'true', read at call time via inventoryMarginWatchdogLive(); dark by default. Kill = unset.)
 *   GATE_FULL_AUTO_INVENTORY=true (owner 2026-12-04 "build live now": turns the Friday 6:15 AM ET full-auto inventory estimator live for Taurus SC and LESCO Crosscheck Plus ONLY on Branch #238, queuing same-day SiteOne Will Call orders for the 6:30 AM Mac SiteOne runner under isolated $200/order and $450/month caps while blocking legacy auto_reorder SiteOne claims. Strict === 'true', read at call time via fullAutoInventoryLive(); ships DARK by default; off = shadow-only ($0, zero orders placed). Kill = unset — stops both Friday enqueue and mid-checkout Mac placement.)
 *   GATE_MULTI_SERVICE_SEPARATE_VISITS=shadow|true (owner 2026-12-04 Same-Driveway Tech Flow PR 2: in shadow, logs the cent-exact split plan while saving the legacy combined visit ($0, zero customer change); in true, saves qualifying 2+ full-treatment office bookings with priced one-time extra services as independent same-slot visits in one atomic DB transaction via createScheduledService, merging confirmation + 72h/24h reminders into 1 text while closing each service with its own report and invoice (+$0.32/extra split stop). Owner flips separately. Read at call time via multiServiceSeparateVisitsMode(); ships DARK by default. Kill = unset.)
 *   GATE_SETUP_FEE_APPLICATION_SETTLED=true (owner 2026-10-28, the three false setup-fee alerts of #6830: the setup-fee alert reconcile, which also runs right after a completion parks a new alert, counts a parked visit's application as billed when a prepay year whose bill is live (paid, or awaiting payment on a live prepay invoice) bought that visit, or when the visit's own invoices bill its base line plus its own add-on lines for the frozen visit charge. Billed = the alert closes, or shrinks to the charge still owed, instead of telling staff to bill the visit by hand. Read at call time via setupFeeApplicationSettledLive(), strict 'true', dark by default; off = exactly today's behavior. Sends nothing to a customer and creates no invoice.)
 *   GATE_SETUP_FEE_OPEN_INVOICE_NOTICE=true (owner 2026-10-31 "do these", the setup fee on an unpaid visit invoice: when the setup-fee alert's fee is not paid yet but the customer's open invoices (scheduled, sent, viewed, overdue or partly paid) carry fee lines that the setup-fee settled rule counts once they are paid, the alert stays open but says the fee is already on that invoice and must not be billed again, and the morning digest stops listing it as a fee to bill. The fee still counts as covered only once paid: paying the invoice resolves the alert, voiding it brings the fee instruction back. Read at call time via setupFeeOpenInvoiceNoticeLive(), strict 'true', dark by default; off = today's alert text, and a standing notice is rewritten back on the next reconcile. Sends nothing to a customer and creates no invoice.)
 *   GATE_STAFF_DOC_PREFILL=true (owner ruling 2026-10-25: a NEW staff form record opens with fields filled from the staff record, for the Vehicle Use & Commuting Agreement: assigned vehicle, home address and start date from the technicians row. The signer checks each value and saves; a typed value always wins. Never a checkbox, never a typed signature. Needs GATE_CONTROLLED_STAFF_DOCUMENTS. Strict opt-in: exactly 'true' in every environment, read at call time via staffDocPrefillLive(). Ships DARK; off = GET /versions/:id/prefill answers 404 { enabled: false } before any query and the form opens empty. Reads only; sends nothing to anyone.)
 *   GATE_REVIEW_BONUS_ASK_FIRST=true (census M8, second technician, 2026-10-25: a Google review bonus goes to the technician on the review ask that reached the customer, the latest ask delivered by email or text in the 45 days before the review (a click on the link is not used: nothing proves the customer made it); then today's order (latest service record, latest completed visit, latest ask). Changes who a NEW bonus row names; existing payout rows are never re-attributed. Read at call time via reviewBonusAskFirstLive(), strict 'true', dark by default; off = today's order byte for byte; rollback = unset. Bonus pay, so the owner flips it. Sends nothing.)
 *   GATE_CALLBACK_SOURCE_TECH=true (census M9, second technician, 2026-10-25: on the admin dashboard leaderboard a callback counts against the technician whose visit it corrects, not the one who did the callback. Source = the latest earlier regular record of the same customer and service category with a technician, within 60 days (services/callback-credit.js); none found = the callback's own technician, as today. Jobs, revenue and margins do not move. Reads only, owner-only screen. Read at call time via callbackSourceTechLive(), strict 'true', dark by default; off = no extra query and the same leaderboard; rollback = unset. Sends nothing.)
 *   GATE_CUSTOMER_TEXT_TO_VISIT_TECH=true (census M3, second technician, 2026-10-25: a known customer's text to an office line, while one of their visits today is en route, on site or its technician's next open stop, also reaches that visit's technician as a tech-home text card + one push (services/visit-tech-relay.js). An admin technician (the owner) gets no copy: the office bell already reaches the owner. The office inbox, bell and owner forward are unchanged; STOP/START/HELP keywords, reactions, courtesy-only texts and staff senders are not relayed. Read at call time via customerTextToVisitTechLive(), strict 'true', dark by default; off = no extra read; rollback = unset. Sends nothing to a customer.)
 *   GATE_IB_INVOICE_ACTIONS=true (the Intelligence Bar's send_invoice write tool, owner ruling 2026-10-07: for an EXISTING invoice only, an admin can send it to the customer on a confirm card (never owner-direct), through the Invoices page's own handler (POST /admin/invoices/:id/send). No invoice creation, amount edit, charge, refund or void. Read at call time via ibInvoiceActionsLive(), strict 'true', dark by default; off = the tools are not offered and refuse every call, changing nothing.)
 *   GATE_IB_INVOICE_EMAIL=true (owner ruling 2026-10-31, gap #20: send_invoice may also EMAIL the invoice (PDF + pay link) with at most one CC, on the same confirm card. Needs GATE_IB_INVOICE_ACTIONS. Read at call time via ibInvoiceEmailLive(), strict 'true', dark by default; off = send_invoice is text-only, exactly as before.)
 *   GATE_TRUCK_CLOCK_IN=shadow|start (owner 2026-10-25, "this works": the rule is that a technician's shift starts by itself from the truck's GPS; shadow ONLY RECORDS what that rule would do; owner 2026-11-26: with start, the truck's recorded first-arrival time is the official start of the paid day (see the start paragraph below). The first of two triggers each Eastern work day wins: the truck's first GPS arrival at one of that technician's visits, or the start of the truck's first trip of the day (no earlier trip-start of a different trip for that truck in bouncie_webhook_log that Eastern day) within 200 m of the office. It notes whether the technician has no active shift and has a completed Vehicle Use & Commuting Agreement. Training days stay by hand (a trainee rides in the trainer's truck). Read at call time via truckClockInMode(): exactly 'shadow' (trimmed, any case) = decide and record one truck_clock_in_shadow row a day, never write time_entries; exactly 'start' = the same recording plus a follow-up job every 2 minutes (services/truck-start-apply.js, NOT the Bouncie receiver) that, for each unapplied row of the current Eastern work day, sets the shift start from the row's GPS time: no shift yet = create one at that time; the first shift starts later = move its start back to that time (original kept, audited); it starts more than 5 minutes earlier = change nothing and ring one admin bell; anything unclear (several shifts, an overlap, a shift closed before the arrival, an approved or paid week) = change nothing and ring one admin bell. Needs a webhook the receiver verified (secret matched under enforce), an active technician with the vehicle agreement completed at or before the GPS time, and an arrival before the 11 PM auto-close (a tick after it writes nothing). Anything else, including 'true' and 'live', = off, no code path runs. Clock-out, the 9 PM reminder and the 11 PM close are unchanged. Sends nothing to a customer or staff member. Rollback = unset or shadow.)
 *   GATE_PIN_PARKED_CHECK=true (pin check after a visit, owner "build guardrail" 2026-10-09: a daily job compares the map pin of each customer whose visit was completed in the last 2 ET days with where the technician's Bouncie truck actually stopped that day. When the truck parked 175 m to 1500 m from the pin (the arrival radius is the setting gps_arrival.radius_meters) for 10+ minutes and never stopped inside that radius, it stores ONE open suggestion for the customer and posts ONE admin notification; the customer's address review panel shows the truck's spot with "Use the truck's spot" (fills the existing verify_pin form, staff still confirm) and "Dismiss". It never changes a pin, never calls the geocoder and sends nothing to a customer. Read at call time via pinParkedCheckLive(), strict 'true', dark by default; off = the job does nothing, the review endpoints carry no suggestion and the panel shows nothing new.)
 *   GATE_CALL_PREPAY_CHOICE=true (a caller who chose annual prepay on a call, when the call extraction carries service_request.billing_choice = annual_prepay: (1) the scheduling payload of a not-booked call and its held-visit row on Dispatch say "Caller chose annual prepay", and Book it opens the New appointment form with Annual prepay preselected when the customer's linked estimate is prepay-eligible; (2) for a call the pipeline DID book, one admin-only Needs Review card (reason call_prepay_choice) per call, filed every 10 minutes while the customer's newest open estimate is prepay-eligible, whose one tap "Accept as annual prepay" runs the same accept the New appointment form runs (a DRAFT annual prepay invoice that is NOT sent, plus a payment-pending term). The office decides every accept; nothing is accepted, invoiced or texted by the sweep. Read at call time via callPrepayChoiceLive(), strict 'true', dark by default; off = no field is carried, no card is filed, the card's route answers 404, and the form opens as before.)
 *   GATE_CALL_PHONE_YES_ACCEPT=true (a call that booked a pest visit while the customer had an open estimate: every 10 minutes the call-phone-yes sweep files ONE admin card for it, "Caller said yes to pay per application on the call" with the caller's words, or "No yes heard" (a later annual prepay choice, cancellation or one-time ask is no yes, named on the card; an annual choice on the booking call itself is the prepay card's). The card records a shadow verdict (would an automatic accept go ahead, and why not) and stays open while a visit the call booked is on the calendar, also after the estimate expires. Filing accepts nothing and sends nothing; the booking text keeps the accept link. The card's tap, Accept as pay per application (admin only), runs the office's own accept and books the plan from the visit the call booked; the customer gets what Mark accepted sends (the membership email). Owner 2026-11-18 "ok go" (step 1: the office taps); the owner flips it. Kill: unset it; off = no card and no tap. Read at call time: callPhoneYesAcceptLive())
 *   GATE_AI_CHANGE_CHECK=true (owner 2026-10-30, "all": before-and-after AI check for every content change. The daily impact tracker compares how often AI answers cited a changed page in the 14 days before its deploy with the 14 days after, adjusted for site-wide Waves citations, and stores gained / lost / moved / flat / no_data on the content_optimization_impact row ("moved" = a loss whose questions still cite Waves through another page; no alert). A "lost" verdict adds one FIX leg to the impact digest (also needs GATE_IMPACT_DIGEST), at most one email a day. Reads seo_llm_mentions that the daily prober already stored; fires no probes, costs $0, sends nothing to a customer. Read at call time via aiChangeCheckLive(), strict 'true', dark by default; off = no check runs and the digest has no such leg.)
 *   GATE_SAME_QUESTION_CHECK=true (content engine, owner 2026-10-30 "all": before a NEW supporting blog is drafted, topic-targeting-gate looks for a live post whose title, slug or primary keyword already holds every topic word of the brief's keyword (geo and framing words dropped, singular/plural folded; a one-word topic blocks only when at most 3 live posts hold it and it is not a broad pest or service word like termite or lawn). Off = the rule runs in shadow: it records run.topic_targeting_result.same_question and logs, and never blocks. On = the row is skipped by design (topic_targeting:TOPIC_SAME_QUESTION_LIVE) and one same_question_refresh row is queued against the owner page, which adds the candidate question as an answer block (ANSWER-GAP MODE) through the normal refresh chain: protected pages, in-flight page edit and the 28-day page cooldown still apply. Strict opt-in: exactly 'true', read at call time via sameQuestionCheckLive(). Ships DARK. Off also stops same_question_refresh rows already queued from being claimed (opportunity-queue lane fence); they wait and expire unclaimed after 60 days.)
 *   GATE_DATAFORSEO_RESOLVE_POISONED=true (owner 2026-11-19, "yes": every Google organic search sent through dataforseo.serpOrganic() (rank tracker, AI Overview tracker, blog-brief SERP profiler, serp-analyzer, competitor discovery, local prospector, listing size) carries DataForSEO's resolve_poisoned_results flag. Since 2026-09-26 Google has served automated searches "poisoned" pages (normal layout, most organic results swapped for unrelated sites); with the flag DataForSEO checks page one against Google's Web view and replaces poisoned organic results (marked checks: ["from_web"]); every other item comes back as collected. Paid: one more SERP page per task, clean or not. serpMaps, AI Mode, the AI Overview captures and checkIndexed are unchanged. Strict === 'true', read at call time via dataforseoResolvePoisonedLive(); dark by default. Kill: unset.)
 *   GATE_PORTAL_MESSAGES=true (owner 2026-11-04, "lets build it out" after "do we now have the ability to answer clients in the portal?": the office answers a customer's portal ask INSIDE the portal. Admin > Communications > Portal gets "Reply in portal" on chat hand-offs, service requests and the customer's own portal messages. The answer is saved in the customer's portal thread (the unified comms tables, channel 'portal'), closes the item it answers and that item's bells, and the customer gets ONE notice: the in-app bell plus a push to the Waves app, or, when no app device took the push, an email with the whole answer (template portal_reply). The customer reads the thread and writes back on the portal's Messages page; a customer message is a Portal-tab item (kind message) with its own admin bell and phone page. Nothing is sent unless a staff member presses Send. With it on, the Ask Waves AI hand-off reply tells the customer the team will reply on their Messages page, or by text or email (owner 2026-11-12). Read at call time via portalMessagesLive(), strict 'true', dark by default; off = no Reply in portal, no Messages page, every new route answers 404.)
 *   GATE_PORTAL_MESSAGES_NIGHT_AI=true (owner 2026-11-05, "we first respond with a human, after hours Waves AI", build ok 2026-11-12: a customer's message on the portal Messages page written outside 8 AM to 8 PM Eastern, any day, is read by the Ask Waves assistant on the thread's own short prompt and four tools (ai-assistant/thread-lane.js; owner 2026-11-12 "A" after a replay of 82 night texts), text only: no buttons or cards. It sends nothing for a thank-you, an acknowledgment or a reaction. It answers inside the same thread, labelled Waves AI, only from a schedule tool's result: the next visit's date and arrival window, or a pointer to the Reschedule button on the Visits tab. The office bell and phone page ring as today and the Portal-tab item stays open until a staff answer or Mark handled; the AI answer never closes it. A hand-off (every other message, text the model wrote with no tool result, a failed turn) saves one fixed reply, the thread's own item is the hand-off and no second item, bell or page is made. The customer gets the in-app bell plus an app push, never the reply email. Needs GATE_PORTAL_MESSAGES on, and PORTAL_CHAT_SELF_SERVE on (default on). Calls the paid model: the owner flips it. Read at call time via portalMessagesNightAiLive(), strict 'true', dark by default; off = no AI answer, Messages behaves as before. Kill: unset or false, no redeploy.)
 *   GATE_PORTAL_MESSAGES_DAY_AI=true (owner 2026-11-13, "Let Waves AI answer during office hours when no person answers in time": a customer's message on the portal Messages page that has waited 120 open minutes (8 AM to 8 PM Eastern, the owner's 2026-10-02 rule for texts) with no answer from a person gets the same Waves AI turn as the night step (GATE_PORTAL_MESSAGES_NIGHT_AI): the thread's own short prompt and four tools, text only, an answer only from a schedule tool's result. A thank-you or a reaction gets nothing. A hand-off sends NOTHING in the day: the message stays the office's open item, as it was. A five-minute sweep (portal-messages-day-ai.js) acts only inside office hours, on the thread's newest customer message of the last 72 hours that the night step has not taken. The customer gets the in-app bell plus an app push. Needs GATE_PORTAL_MESSAGES on, and PORTAL_CHAT_SELF_SERVE on (default on); does not need the night gate. Calls the paid model and writes to customers: the owner flips it. Read at call time via portalMessagesDayAiLive(), strict 'true', dark by default; off = the sweep returns at once. Kill: unset or false, no redeploy.)
 *   GATE_PORTAL_ANSWER_TEXT=true (owner 2026-11-22, "ok do your rec" on the portal-answers-by-text page: an office answer saved with Reply in portal reaches the customer as the in-app bell plus ONE text that carries the answer ("Hi {first name}, here's our answer from Waves: {answer}"; an answer over 3 segments sends its first part and ends "… Read the rest in your portal: {link}"), through the normal text checks (STOP list, consent, audit log). Only the staff press texts, at any hour (owner 2026-11-05: a night answer sends at once). The number is the one on file when the answer is saved, re-checked under a lock at the send, so a changed number gets no text; the 10-minute notice sweep finishing a stopped notice sends the email, never a text. An answer that carries a Waves link is never texted. When no text can go (a Waves link in the answer, no number, a number the send step would read as another one, a changed number, STOP, no consent, a refusal or failure), the reply email goes as before. No app push. The way is set when the answer is saved: an answer saved with the gate on never gets an app push, and one saved with it off never gets a text, so a flip never sends both for one answer. Before Send, the reply form tells staff the answer goes by text. A Waves AI answer (night or day) gets the in-app bell only: no push, no text. Needs GATE_PORTAL_MESSAGES on. Texts customers: the owner flips it. Read at call time via portalAnswerTextLive(), strict 'true', dark by default; off = the app push, else one email, as before, and the AI answer pushes again; an answer saved while it was on and still waiting gets the email. Kill: unset or false, no redeploy.)
 *   GATE_PEST_FREQUENCY_CHANGE=true (owner 2026-11-12, decision "A A": in the customer portal, My Plan gains "Change how often we visit" on a general pest plan. A customer billed for each visit picks every two months or monthly; the price of each visit is their own price along the estimate frequency curve (12% less every two months, 22% less monthly, counted from the quarterly price). Confirm charges nothing: the plan takes the new frequency, service and price, the pending visits the new schedule replaces are cancelled with no customer text, and the new visits are booked; a first visit within 7 days, confirmed or moved on purpose stays as booked at its own price. The office gets one notice. Same account limits as GATE_ONE_TAP_PURCHASE, and never an account with an annual prepay term or a price-change notice still to apply. Needs GATE_EDIT_APPT_PRICE_SERVICE_SCOPE. It changes prices, so the owner flips it. Off = no button and the /api/pest-frequency routes answer not available; a change a customer already made stays.)
 *   GATE_ROUTE_ENGINE_SUMMARY=true (owner 2026-10-31: the admin Day Scorecard payload also carries an `engine` block, a plain summary of the nightly auto-dispatch run over the last 7 ET nights: moves made, visits the per-run cap held back and how many of those moved later, and nights that failed or finished with errors; counts only, no drive-time estimate. Read-only over auto_dispatch_runs and auto_dispatch_audit_logs; sends nothing. Strict opt-in: exactly 'true', read at call time via routeEngineSummaryLive() by server/routes/admin-route-scorecard.js; dark by default; off = the scorecard payload is unchanged, with no engine key.)
 *   GATE_CALL_LAST_NAME_LOOKUP=true (a phone caller who gave a first name and no last name gets a last-name SUGGESTION after the call: one admin notification with the answers from the county owner record (homeowner callers only), our own records, the caller's email address and the Twilio caller name; the office saves the name. Never writes a last name. Read at call time via callLastNameLookupLive(), strict 'true', dark by default; off = nothing runs.)
 *   GATE_ONSITE_CALLER_DEMOTE=true (when the on-site person a caller booked for answers YES to the opt-in text for that visit, the caller's appointment texts switch off account-wide (only when that person is the account's only service contact) and the on-site person gets the booking confirmation they missed; owner rulings 2026-09-30 and 2026-10-02. Read at call time via onSiteCallerDemoteLive(), dark by default; needs the recipient double opt-in rail on. Off, a YES still records consent and nothing else changes; rollback = unset)
 *   GATE_PAYROLL=true (basic payroll for Waves' own W-2 technicians, owner 2026-10-25, "can we start building basic now, and add layers to it at later stages?". Layer 1b-2a: an admin types the elections from a signed paper Form W-4 into the Staff page Payroll tab (filing status, Step 2 box, Step 3 credits, Step 4 amounts, exempt, date signed, first pay date it applies to); each entry is a new row and old rows are never edited. The admin also records how each technician is paid: paper check, or bank transfer with the date of the employee's written OK (Florida law). Stores no SSN and no bank account number; the paper W-4 keeps both. Read at call time via payrollLive(), strict 'true', dark by default; off = every /api/admin/payroll route answers 404 before any query and the Payroll tab is hidden; rollback = unset. Sends nothing to a customer or staff member.)
 *   GATE_PAYROLL_TAX_CALENDAR=true (basic payroll layer 2, owner 2026-10-25, "can we start building basic now, and add layers to it at later stages?". Needs GATE_PAYROLL for the finalized pay runs it reads. Puts the amount and due date of each payroll tax deposit and filing on the existing Tax page filing calendar: the monthly federal deposit, Form 941, Florida RT-6, a FUTA over $500 alert (FUTA deposits are out of scope), Form 940, W-2 and W-3, and the Florida new hire report. Due dates move past weekends and legal holidays by the IRS and Florida rules. The 14-day reminder text to the owner is the existing tax deadline alert. A row the owner marks filed or paid is never changed; if a pay run later raises an amount above what the marked rows cover, a new balance row holds the difference, and if the pay checks behind a marked return change, a review row asks the owner to check the figures. Read at call time via payrollTaxCalendarLive(), strict 'true', dark by default; off = the sync returns before any query. The owner makes every deposit and filing himself; sends nothing to a customer or staff member. Rollback = unset.)
 *   GATE_PAYROLL_FORM_FIGURES=true (basic payroll layer 3a, owner 2026-10-25, "can we start building basic now, and add layers to it at later stages?". Needs GATE_PAYROLL for the finalized pay runs it reads. Adds a Tax forms section to the Payroll tab and GET /api/admin/payroll/forms: the line-by-line figures to type onto Form 941 and the Florida RT-6 (one quarter), Form 940, and each employee's W-2 with the W-3 totals (one year), added up from finalized, not-voided pay checks by pay date, with a copy button on each amount. Rates come from the payroll calculator. Shows numbers to an admin only: no PDF is filled in, no SSN, EIN or bank number is held (those fields read "Enter from your records"), and nothing is filed, paid or sent. Read at call time via payrollFormFiguresLive(), strict 'true', dark by default; off = the route answers 404 and the section does not render. Rollback = unset.)
 *   GATE_PAYROLL_TIME_OFF=true (basic payroll, owner ruling 2026-10-26: "Paid days off. The portal's payroll cannot pay time off or holidays. Fix: add this before the tech's first day off." Needs GATE_PAYROLL. Adds paid time off and holidays to pay runs: an admin records a day per W-2 technician (kind pto or holiday, hours up to 24); the pay run pays those hours at the straight hourly rate on the same check, taxed like any wages, and never counts them toward overtime (hours not worked are not hours worked). A week with only time off still makes a check. A technician whose yearly hours are set (technicians.pto_hours_per_year, a setting) has a time-off bank (owner 2026-11-21, payroll-time-off-bank.js; no gate of its own): each final check earns hours (the yearly hours / 52 for a full 40 hour week, 120 hours held at most) and the pay run pays paid time off only from the bank; hours past the bank are unpaid and the draft lists them. When a technician leaves, the owner's "Pay out the bank" button makes that week's pay run pay every hour the bank holds. With no yearly hours set there is no bank and every recorded hour is paid. A record is locked once the pay run for its week is final, whichever technician it paid; void the pay run to change it. The stub, the pay run table, the CSV and the tax package W-2 CSV show the new lines. Read at call time via payrollTimeOffLive(), strict 'true', dark by default; off = every output and route is byte for byte today's. Pays, sends and files nothing; rollback = unset.)
 *   GATE_PAYROLL_PAY_LINES=true (basic payroll, owner ruling 2026-10-29, D5 part 1 of the first-technician pay plan: "Build the payroll pieces now, switched off". Needs GATE_PAYROLL (and reads paid time off when GATE_PAYROLL_TIME_OFF is also on). Adds four kinds of pay line to pay runs: a review bonus, a sales commission, a monthly health allowance and an employer HSA contribution. An admin enters a line on the Payroll tab's Pay runs section (payroll_pay_lines) and the next pay run for that technician pays it, even for a technician who has left; a bonus, commission and allowance are taxable wages, while the employer HSA contribution is Section 125 cafeteria-plan money (not wages, not net pay, not in FIT/Social Security/Medicare/FUTA/RT-6 wages). Every line, the HSA one too, counts in the federal regular rate: the extra overtime half-time it causes is paid on the same check, a commission or allowance that covers several weeks is spread equally over those workweeks (29 CFR 778.120) and paid back from each week's approved hours. A covered week with worked time not yet approved makes the technician wait, and one with an unreviewed automatic clock-out holds the check (GATE_SHIFT_CLOSE_REVIEW); once a line is paid, the weeks it priced stay closed to timesheet edits and unlocks until its pay run is voided. W-2 box 12 code TT is filled only for a technician marked FLSA-covered (technicians.flsa_overtime_covered), from qualified_overtime_cents, and code W reports the employer HSA money; Form 940 line 3 includes it and line 4 lists it as exempt fringe benefits. Read at call time via payrollPayLinesLive(), strict 'true', dark by default; off = every output and route is byte for byte today's for checks drafted with it off (the pay-lines routes answer 404), and a check drafted with it on keeps showing and reporting the figures it stored; rollback = unset. Pays, sends and files nothing; the owner makes every payment and filing himself.)
 *   GATE_PAYROLL_FAMILY_EMPLOYEE=true (basic payroll, owner ruling 2026-10-29, D5 part 2 of the first-technician pay plan: "Build the payroll pieces now, switched off". Needs GATE_PAYROLL. Adds a family-employee setting on a W-2 technician: the relationship (parent or spouse of the owner), the employer entity (sole proprietorship or single-member LLC with no S election) and the date it starts. A pay run dated on or after that date skips federal unemployment tax (26 U.S.C. 3306(c)(5)) and Florida reemployment tax (F.S. 443.1216(13)(d)) for that person and nothing else: income tax withholding, Social Security, Medicare, Form 941 and the W-2 stay the same. The exempt wages are reported as exempt on Form 940 line 4 (box 4e) and left out of the RT-6 wages, employee counts and wage list; they never count toward the $7,000 base. Read at call time via payrollFamilyEmployeeLive(), strict 'true', dark by default; off = every output and route is byte for byte today's for checks drafted with it off (the setting route answers 404), and a check drafted with it on keeps reporting what it stored; after it is turned off, exempt pay earlier in the year still never uses up the $7,000 base; rollback = unset. Pays, sends and files nothing; the owner makes every payment and filing himself.)
 *   GATE_PAYROLL_REVIEW_BONUS_IMPORT=true (basic payroll, owner ruling 2026-10-29, D5 part 3a of the first-technician pay plan: "Build the payroll pieces now, switched off". Needs GATE_PAYROLL and GATE_PAYROLL_PAY_LINES. Each time a pay run is drafted, recomputed or finalized, every earned Google review bonus (review_incentive_payouts) of a W-2 technician, earned on or before the run's week end, becomes an open review bonus pay line (source_type review_incentive_payout) that the run pays; finalizing the run marks the payout paid and voiding it puts the payout back to earned. While GATE_PAYROLL_PAY_LINES is on, an imported line whose payout was marked paid by hand or moved to another technician is dropped at the next draft, recompute or finalize; finalize and void keep the payouts in step with the lines they paid whatever the gates say. Read at call time via payrollReviewBonusImportLive(), strict 'true', dark by default; off = nothing is imported, every open imported line comes off the next run, and every pay run output is byte for byte today's; rollback = unset. Pays, sends and files nothing; the owner makes every payment himself.)
 *   GATE_COMMISSION_SOLD_BY=true (basic payroll, owner ruling 2026-10-29, D5 part 3b-1 of the first-technician pay plan: "the technician's flag, checked by the truck GPS, fills in 'Sold by'". Records who sold an estimate; pays, texts and charges nothing, the commission ledger is part 3b-2. On: the field-lead flag also records a GPS check (customer flag: a truck arrival at the visit in the 12 hours before; new 'Neighbor' flag: the truck within field_flag.gps_radius_m, default 300 m, of the typed address, position under 6 hours old; distance only, never the truck's coordinates), a verified flag from an active W-2 technician fills estimates.sold_by_technician_id while the estimate is not accepted and not cleared, and admins can set or clear it (PUT /api/admin/estimates/:id/sold-by, locked once accepted). Read at call time via commissionSoldByLive(), strict 'true', dark by default; off = the flag route, the flag modal and every estimate path are byte for byte today's and nothing is read, written or shown; rollback = unset (stored Sold by values stay but nothing reads or shows them).)
 *   GATE_PAYROLL_COMMISSION_LEDGER=true (basic payroll, owner ruling 2026-10-29, D5 part 3b-2 of the first-technician pay plan: the technician earns 10% of what Waves collects for the NEW service only, in its first 12 months, on work the tech brings in, paid in the next payroll after each payment, even after the tech leaves. Office-booked calls and web plans do not count; collected = net of sales tax, the card surcharge and refunds. Needs GATE_PAYROLL_PAY_LINES and reads estimates.sold_by_technician_id (GATE_COMMISSION_SOLD_BY fills it). On: each pay run (draft, recompute, finalize) records a commission sale for every accepted estimate sold by a W-2 technician, one ledger entry for each customer payment on the sold lines inside the 12 months, and one open 'commission' pay line per payment, so the commission rides on the pay run; a refund inside the 12 months comes off the technician's next commission, never below $0 and never from wages. Read at call time via payrollCommissionLedgerLive(), strict 'true', dark by default; off = no sales or entries are written, every open commission line comes off the next run, paid lines stay, and with the pay lines gate off every pay run is byte for byte today's; rollback = unset.)
 *   GATE_SHIFT_CLOSE_REVIEW=true (census H8 + M7, owner 2026-10-25: a shift the 9 PM/11 PM job or the 14-hour check closes for a technician who forgot to clock out ends at the last real activity (the latest completed visit or the end of the last job/drive/break/admin entry in the shift) instead of the forced time, is marked auto-closed and needing review, and blocks the technician's pay run line until an admin edits the clock-out or taps Confirm on the approvals screen; the 9 PM reminder and 11 PM notice go to the owner as an internal text and to every other technician as a Today card + push, never a customer-thread text. Read at call time via shiftCloseReviewLive(), strict 'true', dark by default; off = clock_out is the forced time, no flag, the same texts as today; rollback = unset. Texts only the owner's own phone.)
 *   GATE_PNL_PAY_RUN_WAGES=true (census M11, owner 2026-10-26, choice B "from the payroll the portal already runs": the P&L and the Schedule C draft count W-2 wages and employer payroll taxes from FINALIZED pay runs (payroll_checks.status 'finalized', by pay_date): wages = gross, employer taxes = employer Social Security + employer Medicare + FUTA + Florida reemployment. Bank payroll payments (net pay, the federal deposit, FUTA, RT-6) go in the expense category "Payroll (counted from pay runs)" (expense_categories.counted_from_pay_runs), which both leave out so nothing counts twice. P&L labor line = wages + employer taxes, plus a payroll block in the P&L JSON; Schedule C line 26 = wages, line 23 = employer taxes plus the other Taxes and licenses rows; the CPA README says so when GATE_TAX_PACKAGE_W2_LABOR is also on. Read at call time via pnlPayRunWagesLive(), strict 'true', dark by default; off = every output is byte for byte today's; rollback = unset. Changes report figures only; sends, files and pays nothing.)
 *   GATE_PAYROLL_BANK_MATCH=true (basic payroll item 8, owner 2026-10-28, "pay package is still being built, do these": the bank import ties a bank line to the paycheck or payroll tax payment it paid. A debit on a business account equal to a finalized, not-voided paycheck's net pay (pay date minus 3 days to plus 45 days, or plus 7 for a bank transfer) links when exactly one check and one bank line pair up, and a check number printed on the line breaks a tie; an IRS / EFTPS debit equal to a payroll federal deposit calendar row, and a Florida Department of Revenue debit equal to a payroll RT-6 row, link the same way. A linked line is booked as an expense in "Payroll (counted from pay runs)", which the P&L and Schedule C draft leave out. Anything else (two checks with one amount, an amount one cent off, a different check number) stays a suggestion with the paycheck named, and the owner picks. An automatic link is verified right after it commits (a later same-amount line or paycheck puts it back to review, nothing deleted), and a crash leftover is verified at the top of the next pass. It never moves money and never marks a calendar row paid; the Payroll tab shows Bank: matched / not seen yet / needs your pick per check, and the filing calendar shows Seen in the bank on <date>. Voiding a pay run releases the lines matched to its checks. That release, a changed or deleted calendar row and the owner's Unlink never delete or re-price an expense: the expense the match made stays as it is (the next pass finds it as the existing expense), and one it re-categorized gets its category back. Needs GATE_BANK_IMPORT for the bank lines, GATE_PAYROLL for the pay runs and GATE_PNL_PAY_RUN_WAGES (the match does nothing while that gate is off, so no expense is moved into a category the books do not leave out). Read at call time via payrollBankMatchLive(), strict 'true', dark by default; off = the bank import, the books and every response are byte for byte today's; rollback = unset (existing links stay).)
 *   GATE_TECH_CARD_ON_FILE=true (owner 2026-11-04, technician visibility audit D4 A: card on file at the visit. A technician may charge a customer's saved card (never a saved bank account) for an invoice bound to its OWN visit scheduled today (ET) that it has completed, and only for the booked visit's own lines (a checkout extra needs the customer at the door); the visit row is re-checked under the charge's own lock, the charge refuses a collections hold or a stopped collection (an admin charge may override both), and it needs the quoted total. The visit payment sheet then shows Card on File to that technician. Read at call time via techCardOnFileLive(), strict 'true', dark by default; off = POST /api/admin/invoices/:id/charge-card and /charge-card-quote stay admin only and the sheet shows no Card on File to a technician. Charges money; the owner flips it. Rollback = unset.)
 *   GATE_CHECKOUT_TENDER_RECEIPT=true (owner 2026-11-18, after a check paid at the visit got no receipt: the dispatch checkout's Cash and Check sheets queue the paid receipt with the payment (the automatic receipt queue, as for a card payment: the customer's receipt opt-out, email choice, text choice and send window apply, with retries) and record exactly the amount the sheet showed (a balance that moved since is refused). Read at call time via checkoutTenderReceiptLive(), strict 'true', dark by default; texts and emails customers, so the owner flips it; off = the sheets record the payment with no receipt, as before. Rollback = unset.)
 *   GATE_REPORT_AFTER_PAY=true (owner 2026-11-19, the report speed plan's *report after pay*: a payment on an arrived (on_site) visit's own day no longer closes the visit when the paid invoice is the visit's only bill and the visit's completion sends the customer a report: the payment's closeout records a hold on the visit instead (an audit_log row, decided once, read by every reader; a visit with another bill on it, one whose completion sends the customer no report, or one nobody had arrived at when the payment's closeout ran, closes as before; a payment recorded through the Intelligence Bar's record-payment card never holds and closes the visit at once, as before; a receipt resend records no hold). The dispatch checkout, a card the office charges and a pay link still record the payment and send the receipt as before, but the visit stays open: after a checkout payment the completion sheet opens, and the completion reuses the paid invoice (no second invoice or charge; the completion text takes its paid branch), and a bill added after the payment stays the office's: the visit completes on the paid invoice. With no report sent, the daily 11:37 AM retry sweep closes the visit quietly on its payment once its day has passed, as it closes any arrived visit. Read at call time via reportAfterPayLive() (invoice-issued-closeout.js: reportAfterPayWouldHold, recordReportAfterPayHold, reportAfterPayHold, paymentReversed, the retry sweeps' visit filter, and reportAfterPayHeldVisitIds, the one source of the Dispatch "Paid, report not sent" row flag), strict 'true', dark by default; on = a customer paid on the visit day can get a report and a completion text, so the owner flips it; off = no new hold and recorded ones are ignored: a same-day payment closes the visit at once, as before. Rollback = unset.)
 *   GATE_LAWN_REC_PREPARE=true (owner 2026-11-19, the report speed plan's step 4, lawn speed: the lawn Fast Complete sheet starts the lawn recommendation call before the Complete tap, so the completion does not wait about 14 s on it. Once the assessment is confirmed and the sheet can be completed, the sheet posts its product list to POST /:serviceId/lawn-fast/prepare-recommendations; the server asks the completion's own recommendation prompt with those products and keeps the answer in memory only (knowledge-bridge.js prepareAssessmentRecommendations: nothing is stored, and no report, text or reader sees it). The completion's grounded run uses that answer in place of its own call only when its prompt, built from the visit's saved rows, is the same one (scores, observations, products, reference pages); every check and the locked write then run on it as on a new answer, so the customer's report reads as before. A changed product list starts one more early attempt (lane knowledge_qa: one paid model call, or two when the backup model is asked; at most 5 attempts for one assessment while a server process lives, counted in memory for the 10,000 newest assessments): this can add spend, so the owner flips. The context carries `recPrepare`. Read at call time via lawnRecPrepareLive(), strict 'true', dark by default; off = the route answers 404 {enabled:false}, the sheet sends nothing, and every completion makes its own call, as before (an answer held from before the flip is dropped). Rollback = unset.)
 *   GATE_REPORT_OWN_NOTE=true (owner 2026-11-19, the report speed plan's *note I* and *read first*; owner 2026-11-21 *same order*: a pest report's text is the technician's own note, tidied by one model call, in his words and in his order. POST /:serviceId/pest-recap/report-note answers the pest Fast Complete sheet with that text, or with the fixed sentence when no tidied note passes the report's checks, so the technician reads the text before it is sent. On, POST /:serviceId/complete also takes the sheet's reportNote for a performed untyped pest visit the recap sheet takes: the server screens it again against the submitted technicianNotes and freezes it (or the fixed sentence) on structured_notes.reportNote with the record, which the customer's report then shows; a repoint under the visit lock drops it. The pest Fast Complete sheet asks the route in place of the writer on a plain pest visit and falls back to the writer when it is off or fails. Read at call time via reportOwnNoteLive(), strict 'true', dark by default; each note makes up to four paid provider calls (two tries, each with the fallback) and the feature puts the technician's words in a customer report, so the owner flips it; off = the route answers 404 {enabled:false} and reads nothing. Rollback = unset.)
 *   GATE_TECH_VISIT_TEXTS=true (owner 2026-11-26 "ALL REC" + "also include pictures they send": the technician's Visit Brief shows, for his own visit only, the texts between that visit's customer and Waves from the 7 days before the visit date up to now, with the photos the customer texted in. Texts about bills, cards and payments, texts that contain a number of 3+ digits (a gate or door code, a phone number, a house number), and every text type not on the visit allow-list, stay hidden and show only as a count; no call words, no model call. GET /:id/visit-texts answers 404 {enabled:false} and reads nothing while off. Read at call time via techVisitTextsLive(), strict 'true', dark by default; customer free text on a technician's screen needs an instant off switch, so the owner flips it. Rollback = unset.)
 *   GATE_SAME_DAY_REMINDER_DIGEST=true (owner 2026-12-18: combines 2+ eligible SMS-channel 72h or 24h appointment reminders for the same customer_id on the same ET calendar day — both multi-home landlords and same-home multi-service visits at different times or techs — into one GSM-7 list; En Route and On Site stay untouched, never merges across customer accounts, dark by default via sameDayReminderDigestLive(), $0/mo, owner flips; kill = unset)
 *   GATE_TECH_VISIT_TEXT_PHOTOS=true (owner 2026-11-26 "also include pictures they send", needs GATE_TECH_VISIT_TEXTS too: the Visit Brief's customer texts also carry the photos the customer texted in, as signed links the server mints per request, image types only. A photo of a card or a check cannot be screened by its picture, so the photos have their own switch: on = a photo with no words shows as its image (allowed image types only, signed link only), and a photo whose caption the text screens hide stays hidden with its row; off = each text shows its words and a count of photos not shown, and no photo link is ever signed. Read at call time via techVisitTextPhotosLive(), strict 'true', dark by default; the owner flips it. Rollback = unset.)
 *   GATE_TECH_STAFF_GUARDS=true (census M12 + M6, owner 2026-10-25: (M12) an inbound text or call FROM the phone of an ACTIVE technician (technicians.employment_status 'active') is staff, like the env staff phones: a text to an office line stays in the office inbox (unread, with the owner's usual unknown-sender text forward) but gets no spam screen, estimator draft or new-prospect bell; a call keys no customer or lead and gets no missed-call text-back; a number that is also on a customer record stays a customer. Outbound sends and the owner phone set are unchanged. (M6) a technician's En Route or On Site tap on a booking the office has not reviewed no longer approves it: the tap answers 409 and ONE office notification per visit rings (Schedule, needs-you); an admin login still auto-confirms. Read at call time via techStaffGuardsLive(), strict 'true', dark by default; off = today's behavior byte for byte; rollback = unset. Sends nothing to a customer.)
 *   GATE_TECH_COST_RATES=true (L11a, owner 2026-10-26: "we need real actual calculation, this ($35) was a number I just thought". Job costing charges each visit for its own on-site minutes plus its drive minutes at its technician's worked-hour cost, and for its miles and vehicle time, when a cost card is in effect for that technician on the visit date (technician_cost_cards, vehicle_cost_cards; admin API /api/admin/cost-cards; Cost cards section on Settings > Operating costs). Read at call time via techCostRatesLive(), dark by default; exactly `true`. Off, or no card in effect = the no-card costing: loaded_labor_rate x on-job hours, and the Average Drive Time at that rate for the stop's drive. Customer prices never change. Kill switch: unset.)
 *   GATE_TECH_OPEN_TIME=true (L11b, owner 2026-10-26 "BOTH", build B: each visit carries only its own minutes and miles; the unbooked part of the paid day shows as one open time cost for each technician and day. Needs GATE_TECH_COST_RATES. On: the 01:40 ET job re-costs the visits the trip link just linked (so GPS drive legs reach job costs), GET /api/admin/cost-cards/open-time and the Open time panel in the Cost cards section answer, and the dashboard adjusted-EBITDA bridge adds one open time row. Read at call time via techOpenTimeLive(), dark by default; exactly `true`. Off = every one of those is exactly today's. Customer prices never change. Kill switch: unset.)
 *   GATE_TAX_PACKAGE_W2_LABOR=true (census A8, owner 2026-10-25: the CPA tax package stops calling every technician's tracked time the owner's own non-deductible time. labor-timetracking-informational.csv keeps only technicians who are NOT W-2 employees (technicians.employment_type not 'w2'), and a new w2-payroll.csv lists one row per FINALIZED pay check (payroll_checks.status 'finalized') whose pay date falls in the package window: employee, week, pay date, regular and overtime hours, gross wages, the taxes withheld, the employer taxes and net pay, with a totals row; the README lists it (wages are Schedule C line 26, employer taxes line 23). Read at call time via taxPackageW2LaborLive(), strict 'true', dark by default; off = the package is byte for byte today's; rollback = unset. Changes a file for the CPA only; sends, files and pays nothing.)
 *   GATE_MISTING_LAYOUT_DESIGNER=true (mosquito misting satellite-map layout designer, step 1, owner 2026-10-26 "build staff version": the staff estimator shows a Design on map button beside the misting Nozzles input; it opens a modal over the property's satellite photo where staff draw eave and fence lines, nozzles are placed at every corner and about every 10 ft, and Use counts writes the nozzle total into the Nozzles input. Step 3 saves the layout per estimate (admin-estimate-misting-layout routes, misting_layouts) and adds a Proposed misting layout section to the estimate document. Staff drawing screen; no customer message, no price changes beyond the nozzle count staff already type. Needs GATE_MOSQUITO_MISTING also on. Ships DARK: strict true only. Off = the misting block of GET /admin/pricing-config/mosquito_misting_pricing, the layout routes (404), the estimate document and the estimator are byte-identical.)
 *   GATE_CONTACT_LOGIN=true (an on-location contact signs into the customer app with their OWN phone number through the same SMS code login, landing on the account they are a contact for as a CONTACT session: view-only schedule, visit history, technician tracking, service-report documents (never for a contact the report rule withholds from) and their own notification choices (GET/PUT /api/notifications/contact-preferences); every other portal route answers 403 ACCOUNT_HOLDER_ONLY — billing, payments, cards, referrals, credits, requests, chat, property, account deletion, the holder's preferences, push subscriptions. The account holder's own number always wins; a contact number is tried only when no holder row matches, and the contact's session dies at its next refresh once the holder removes them. Per-contact notification choices (service_contact_notification_prefs) only NARROW what the account sends: a purpose the holder turned off stays off. Owner rulings 2026-10-20: view only, no confirm or reschedule; the contact's in-app text-consent checkbox counts as the YES for a pending opt-in ask only, never over a STOP. Read at call time via contactLoginLive(), strict 'true', dark by default; off = a contact number never logs in, an existing contact token is refused (401) and the senders ignore the per-contact table, byte-identical to before. Sends nothing to a customer.)
 *   GATE_CONTACT_LOGIN_HOLDER_ONLY=true (security audit run 3: contact sign-in, which GATE_CONTACT_LOGIN allows, is open only to a slot phone the account holder's own signed-in portal save listed in service_preferences.login_attested_phone_keys (written only by the portal contacts save; a holder who attested contacts before this gate re-saves them once to restore their contacts' sign-in). A trigger (migration 20261105060000) cuts the list to the phones still in a slot whenever any writer changes the slot phones, so a removed number that is re-added does not regain sign-in. The account-level consent stamp, whatever wrote it (the call pipeline's call_pipeline_request, the grandfather backfill, a recipient YES), no longer authorizes sign-in by itself, because the call pipeline stamps a number from an unauthenticated caller's words. Those contacts keep receiving texts exactly as before. Because a contact session is re-checked on every request, a live contact session on such a slot ends at its next request (401). Applies to the sign-in codes, the per-request session check and contact push devices. Read at call time via contactLoginHolderOnlyLive(), strict 'true', dark by default; off = byte-identical to before. Sends nothing to a customer. The owner flips it.)
 *   GATE_IB_STAFF_AUTOPAY_OFF=true (the Intelligence Bar's remove_saved_payment_method may turn a customer's Auto Pay off as the first step of one confirm card, then remove the card Auto Pay was using; owner ruling 2026-10-03. The off step is the portal's own disable (services/autopay-disable.js), so the customer gets the gated Auto Pay-off and payment-method-removed emails exactly as the portal sends them. Read at call time via ibStaffAutopayOffLive(), strict 'true', dark by default; off = the bar still removes a method Auto Pay is NOT using, and for one Auto Pay uses it answers that Auto Pay can't be turned off from the bar yet, changing nothing.)
 *   GATE_MONEY_NOTICE_CATCHUP=true (owner 2026-11-06, "jobs 1-6": three money-notice jobs catch up after one lost daily tick. Autopay pre-charge reminders also match a phone customer whose charge is 2 or 1 days away and who has no reminder in the last 25 days; annual-prepay renewal notices (30/15/7) and termite bond renewal texts (30/15/7) match a notice whose day passed at most 3 days ago and is still unsent; invoice follow-ups get a second Tue-Fri run at 1:16 PM ET under the same lock, which sends only touches still due today and skips a row an interrupted send left claimed. Read at call time via moneyNoticeCatchupLive(), strict 'true', dark by default; off = each job matches only its exact day as before. Kill switch: unset.)
 *   GATE_IB_RECORD_PAYMENT=true (the Intelligence Bar's record_payment write tool, owner ruling 2026-10-12 "yes to all recommendations" on the Stage 3 plan: an admin can record money ALREADY RECEIVED outside the portal (cash, check, Zelle, Venmo, PayPal or other) against one open invoice on a confirm card (never owner-direct), by running the Invoices page's own Record payment handler (POST /admin/invoices/:id/record-payment) in process. Settles the whole amount due and sends NO receipt (a receipt is the separate resend_receipt tool or the Invoices page). It never charges a card, creates a Stripe payment, refunds or voids; read at call time via ibRecordPaymentLive(), strict === 'true', dark by default, needs GATE_IB_PLATFORM; kill: unset)
 *   GATE_IB_RECORD_PAYMENT_PARTIAL=true (the Intelligence Bar's record_payment card may record PART of a bill (an amount less than the balance due) when GATE_PARTIAL_PAYMENTS is on too, owner 2026-10-28/29 "the bar does what the Invoices page does": the same recordManualPayment writer, a bar-only internal marker, the Invoices page's part-payment refusals, and the amount owed the card showed pinned and re-checked at Confirm. Never a receipt, never a card charge; read at call time via ibRecordPaymentPartialLive(), strict === 'true', dark by default; needs GATE_IB_RECORD_PAYMENT, GATE_IB_PLATFORM and GATE_PARTIAL_PAYMENTS; kill: unset)
 *   GATE_IB_ACCEPT_ESTIMATE=true (the Intelligence Bar's accept_estimate marks one sent or viewed estimate accepted from the bar, exactly as the estimate page's Mark accepted does (same handler, same conversion), always behind a confirm card that shows the service lines, the monthly bill before and after, the billing lane and tier, and every customer message; owner ruling 2026-10-07 Q5. Read at call time via ibAcceptEstimateLive(), strict 'true', dark by default; off = the tool is not offered and a forced call refuses, changing nothing.)
 *   GATE_IB_SEND_ESTIMATE=true (the Intelligence Bar's send_estimate sends ONE existing unsent draft estimate to the customer from the bar, through the same handler the estimate page's Send dialog uses (same preview, review pins, send attempt record and pricing-authority gate), always behind a confirm card that shows the recipient, channel, the exact message and the totals; owner ruling 2026-11-24. Read at call time via ibSendEstimateLive(), strict 'true', dark by default; off = the tool is not offered and a forced call refuses, sending nothing.)
 *   GATE_SERIES_MOVE_CARRIES_VISIT=true (staff whole-schedule moves carry each grouped visit partner to the new stop in the same transaction instead of refusing with VISIT_SERIES_MOVE_UNSUPPORTED; read at call time via seriesMoveCarriesVisitLive(), dark by default; customer self-serve moves unchanged; frozen visits still refuse)
 *   GATE_ONE_TEXT_PER_CUSTOMER_DAY=true (owner 2026-10-12/13: one on-the-way text and one arrived text per customer, service address, technician and ET day, however many services or visits that day has; appointment reminders are NOT changed (the existing same-slot merge owns them); the rule never reads visit_id, service_visits or visit_effects; read at call time via oneTextPerCustomerDayLive(), dark by default; off = every tracker text is byte-identical to before)
 *   GATE_SERIES_MOVE_TEXT_COALESCE=true (when staff move a recurring series from the board or the edit modal, the customer text waits 3 minutes and only the newest move's date is sent; an older move's text is dropped when a newer staff move covers the same visit; reminders and other move effects stay immediate; read at call time via seriesMoveTextCoalesceLive(), dark by default; customer-facing)
 *   GATE_MULTI_TECH_TEXT_TIMES=true (the lead reply agent's next-available check, the text drafter's open-times fallback and the estimate converter's first service day read the website booking engine (per technician, route-aware) instead of the old by-city engine; a lead with only a city is placed at that city's centre; read at call time via multiTechTextTimesLive(), dark by default; customer-facing; off = the old by-city engine, byte-identical)
 *   GATE_PACKAGE_FOLLOWUP_AUTOBOOK=true (booking visit 1 of a two-treatment package — catalog cockroach_control, flea_tick or bed_bug_treatment — also books visit 2 in the same transaction: 14 days later (the catalog row's follow-up interval), same technician and window, confirmed with no office confirm step, $0 included, linked to visit 1 so a date move of visit 1 shifts it by the same days until the customer confirms or moves it (its time of day is kept) and a cancel, skip or no-show of visit 1 always retires it; owner rulings 2026-10-04. Covers admin Schedule create, estimate acceptance, the Leads page, the call pipeline (its visit 2 is written confirmed too); voice-agent and outbound-callback bookings are not covered yet. Off = visit 2 is booked only from the closeout card or a call that discussed it. Read at call time via packageFollowupAutobookLive(), dark by default; kill = unset. No confirmation text for visit 2; reminders arm through the self-heal sweep; the customer can reschedule it.)
 *   GATE_CALL_SPLIT_INSTALLMENT=true (owner 2026-12-04 "BUILD FIX": when a two-treatment package call agrees to split the package total into two equal installments — e.g. $350 quoted total split into $175 + $175 — the call pipeline bills Visit 1 at the first installment ($175) and Visit 2 at the second installment ($175, invoice on completion, not $0 included), updating Visit 1 atomically inside Visit 2's savepoint so a failed Visit 2 leaves Visit 1 at the full package total. Read at call time via callSplitInstallmentLive(), strict 'true', dark by default; off = existing $350 Visit 1 + $0 included Visit 2; kill = unset.)
 *   GATE_SHORTLINK_LEGACY_EXPIRE=true (retire the legacy 1-7 char short-link code space: /l/<legacy code> answers 410 and resolveShortCode returns null for it, so ~2k guessable codes that front never-expiring bearer-token URLs stop working; read at call time via shortlinkLegacyExpireLive(), dark by default; ungated either way, a re-send never reuses a legacy code)
 *   GATE_KB_SPECIES_QA=true (knowledge Q&A — texting assistant, tech field Q&A, lead agent — also reads the owner-approved species catalog; customer-facing callers get customer copy only, staff also get tech notes; read at call time via kbSpeciesQaLive(), dark by default)
 *   GATE_BILLING_NOTIFICATION_CHANNELS=true (portal Email/Text/App billing-channel arrays; strict opt-in, stored choices remain enforced while dark)
 *   GATE_COMPOSER_RECEIPT_LINKS=true (Staff Quick Links receipt SMS kill switch: re-share already-texted receipts; delivery evidence recorded either way)
 *   GATE_AGENT_SESSION_GUARD=true (Managed Agents cost guards, strict opt-in, read at call time via agentSessionGuardLive(): each blog, backlink, briefing and lead agent session is created with a hard spend cap, and a session its runner gave up on gets a user.interrupt. Off = sessions are created and left as before. Sends nothing to a customer.)
 *   GATE_TWILIO_SMS=true        (enable real SMS sending)
 *   GATE_TECH_ARRIVED_SMS=true  (enable customer "tech has arrived" SMS)
 *   GATE_TECH_LINES=true        (per-tech Twilio lines: a text/call to a tech line reaches that tech; dark = office-line semantics)
 *   GATE_CALL_CONFERENCE_PATH=test|true (owner 2026-11-16 "ok build all", live-call suite base: the main office staff ring connects through a per-call Twilio conference instead of <Dial><Number>, with the same press-1 screen, voicemail and recording. test = only callers listed in CALL_CONFERENCE_TEST_CALLERS; true = every main office ring. Read at call time via callConferencePathMode(); anything else is off, byte-identical TwiML. New spend (conference participant-minutes) and a named risk (rewrites the live inbound call path). Kill: unset.)
 *   GATE_STAFF_FORWARD_INTERNAL_CALLER_ID=true (owner 2026-12-07 "ok do both": named instant kill switch for staff-forwarded inbound rings. On, inbound staff rings in appendStaffRingDial, conference placeStaffLegs, and warm-transfer placeTransferCall present the dedicated non-customer-facing INTERNAL_ALERT_CALLER_ID via TWILIO_NUMBERS.internalAlertLine() instead of caller passthrough so staff phones can save one contact and enable Apple Call Screening without intercepting Waves calls; the override never substitutes mainLine 5749 (if INTERNAL_ALERT_CALLER_ID is unset/invalid, logs an error and fails open to each path's pre-existing gate-off caller ID behavior), and inbound callbacks to the dedicated internal line on POST /api/webhooks/twilio/voice and /call-status return a short informational hangup / 200 ack without logging call_log or customer touchpoints. Turn off iPhone Ask Reason for Calling before turning this gate off. Strict 'true', read at call time via staffForwardInternalCallerIdLive(), dark by default; off = byte-identical TwiML and REST calls. $0 extra spend; sends nothing to a customer. Kill: unset.)
 *   GATE_MANATEE_PIXEL_TURF_SHADOW=true (owner 2026-12-07 "ok do 1": shadow-only Manatee County 2025 3-inch RGB+NIR pixel-counting lawn measurement. On, after property_lookups persistence, runs a fire-and-forget worker_thread (concurrency=1, 0 ms lookup latency) for eligible Manatee single-family residential parcels <= 1 acre built before 2025 and stores comparison metrics in property_lookups.property_record._pixelTurfShadow. Never changes estimatedTurfSf, turfSource, or any quote price. Strict 'true', read at call time via manateePixelTurfShadowLive(), dark by default; $0/mo public county imagery; sends nothing to a customer. Kill: unset.)
 *   GATE_MANATEE_PIXEL_TURF_LIVE=true (owner 2026-12-07 "strip in": activates Manatee County 2025 3-inch RGB+NIR pixel-counted treatable lawn area (in-lot + street curb strip) as estimatedTurfSf for eligible Manatee single-family residential lookups <= 1 acre built before 2025, capped at 4.5s with seamless fallback to AI vision on timeout/ineligible/sanity-guard failure. Never overwrites hand/tech measuredTurfSf or unobservable imagery conflicts. Strict 'true', read at call time via manateePixelTurfLive(), dark by default; $0/mo public county imagery; sends nothing to a customer. Kill: unset.)
 *   GATE_CALL_WARM_TRANSFER=true (owner 2026-11-16 "ok build all", live-call suite part 6: on a conference-path call with the hold (GATE_CALL_CONFERENCE_PATH, GATE_CALL_HOLD), the staff on the hold menu press 2 and the portal rings the one number in CALL_TRANSFER_TO with "<name> is transferring a caller. Press 1 to take the call." The owner presses 1 and joins the room, the staff who pressed 2 can stay on to introduce the caller, and no answer sends the staff back to the caller. Strict opt-in, read at call time via callWarmTransferLive(); off, or CALL_TRANSFER_TO unset, = the hold menu is byte-identical and no new route is reached. SPEND gate: each transfer places one outbound call to the owner's phone (Twilio minutes plus a short Polly whisper, under $1 a month). Sends nothing to a customer. Kill: unset.)
 *   GATE_TECH_WORK_DAYS=true (owner 2026-10-25, work days per technician: a technician row may carry technicians.work_days, the weekdays that person works (the Team tab "Work days" row; empty = every day). On, slot offers, automatic booking and automatic moves skip that technician on a day they do not work, and an automatic booking that lands on such a day stays unassigned for the owner; office saves (schedule create and edit, board assign and drag) still go through and add a plain warning line. Strict opt-in: exactly 'true', read at call time via techWorkDaysLive(). Ships DARK; off = work_days is ignored everywhere and the Team tab shows no editor. Sends nothing to a customer.)
 *   GATE_TECH_SHIFT_HOURS=true (owner 2026-11-19, ad budget rule v2 page item D4, "shift with hire": a technician row may carry technicians.shift_start and shift_end, the hours that person works on each work day (the Team tab "Shift hours" row; empty = no set hours). On, the Team tab shows the editor, and loadTechShifts (services/technician-eligibility.js) answers each technician's shift for a date: the stored hours, or on today's date the same length of day from that day's first clock-in. On, every slot offer obeys it too: the slot finders (scheduling/find-time.js), the /book availability builder and the estimate page's time list offer a technician with set hours only a job that starts at or after the shift start and ends by the shift end; a technician without set hours keeps each path's own day. On, a customer's own booking commit obeys it as well: the estimate hold reserve, extend and accept, the /book confirm (and the links that book through it) and the voice agent's booking refuse a job the shift does not hold, with their usual pick-another-time answers. On, the automatic writers obey it too: a package's second visit, a completion follow-up with an inherited technician and the after-call booking leave a visit the shift does not hold unassigned, and the tech-out auto-move skips that technician. Moves, office warnings and the night tool read it in the next D4 PRs; keep it off until they ship. Strict opt-in: exactly 'true', read at call time via techShiftHoursLive(). Ships DARK; off = the hours are ignored everywhere and the Team tab shows no editor. Sends nothing to a customer.)
 *   GATE_TECH_JOB_TYPE_CHECKS=true (owner 2026-10-25, second technician starts early 2027: job type from the service catalog. The capability checks (slot offers, automatic technician pick, tech-out auto-move, auto-dispatch apply, the save-time fences) today read a visit's job type from its NAME, so "Palm Tree Nutritional Treatment", "Semiannual Palm", "Palm Fert" and "Top Dress" read as general pest and a technician set to Off for Lawn can still get them. On, the category comes from the service library first (the visit's service_id, else its service key, to services.category, mapped onto the five capability categories by the same table the service-line map uses) and falls back to the name only when the catalog names none. Office saves (schedule create and edit, board assign and drag, lead booking, Dispatch New Appointment) also add a plain warning, never a block, when the chosen technician is set to Off for the visit's job type; "needs review" never warns. Strict opt-in: exactly 'true', read at call time via techJobTypeChecksLive(). Ships DARK; off = name-only classification and no extra warning, byte-identical. Sends nothing to a customer.)
 *   GATE_CALL_HOLD=true (owner 2026-11-16 "ok build all", live-call suite: on a conference-path call (GATE_CALL_CONFERENCE_PATH), the staff press star to put the caller on hold. The caller hears a short script of pest facts, the call recording pauses, and the staff press 1 to go back. Strict opt-in, read at call time via callHoldLive(); off = byte-identical staff TwiML and no new route is reached. Spends money: Twilio bills the portal's neural Say voice (TWILIO_SAY_VOICE, default Polly.Joanna-Neural) per character of the script and prompts, so the owner flips it with his yes to the cost. Sends nothing to a customer. Kill: unset.)
 *   GATE_AUTO_DISPATCH_KEEP_TECH=true (owner 2026-10-25, second technician starts early 2027: the 04:10 auto-dispatch night run keeps each visit on its own technician. On, a visit that has a technician gets candidate slots on that same technician only (other technicians' slots are dropped as `other_tech`), and the write refuses to change a technician (`TECH_CHANGE_BLOCKED`, the visit stays). An unassigned visit is handled as before. Strict opt-in: exactly 'true', read at call time via autoDispatchKeepTechLive(), resolved once per run as config.keepTech. Ships DARK; off = the night run may move a visit to another technician for a shorter drive, byte-identical to before. Sends nothing to a customer.)
 *   GATE_SHARED_ARRIVAL_WINDOWS=shadow|true (owner 2026-11-29 "ok do your reccomendations", Phase 1 + home 6: allows nightly day-replan and auto-dispatch to pack up to 2 nearby <=60-min stops into the same clock hour / shared 2-hour customer arrival window when route simulation on the free GPS-fitted drive clock proves every stop arrives inside its 2-hour window with a 15-min cushion, coherent route_order is persisted, and hired techs return to office/start point by 6:00 PM ET while admin stays flexible. Keeps on-the-hour starts, 1-hour rows, 4 PM online cutoff, and zero customer SMS changes; online self-booking checkout untouched in Phase 1. `shadow` = live behavior 100% unchanged, logs pure in-memory watch-only comparison into day_replan_plans.close_gaps.shared_windows ($0 spend). `true` = activates all Phase 1 nightly, conflict, board quality, rebooker, and recurring handoff seams together. Read at call time via sharedArrivalWindowsMode() / sharedArrivalWindowsLive(); anything else is off, byte-identical. Kill = unset.)
 *   GATE_PROMISE_RECORD_EVIDENCE=shadow|true (owner 2026-10-29, fix F4 "Stuck Alert Fixes": three false overdue bells on promises and asks the records had already answered. On, (1) an invoice Waves sent the customer after a staff promise ("I'll adjust the payment terms") is evidence the model may cite, (2) an estimate the customer accepted after a send-estimate ask counts even if it was sent before the ask, and (3) a waves row (promise or customer request) of kind other, callback or technician_follow_up whose customer has a live, non-series visit booked after the promise text and with its window end still ahead does not ring as overdue until that window end. `shadow` = change nothing; write audit_log rows for what it would have changed (sms_commitment.fulfillment.shadow, sms_commitment.on_track.shadow). Anything else = off, byte-identical. Read at call time via promiseRecordEvidenceMode(). See docs/gates-and-env.md.)
 *   GATE_SETTINGS_GATE_FLIP=true (owner 2026-11-06: Settings → Advanced → Features gets an on/off switch on every gate the portal can flip (a plain on/off gate with a description line here). Owner login only (requireFullAccess); turning a gate on asks for its name to be typed, turning it off is one click and writes 'false'; every flip writes an audit_log row (gate.flip) and goes through the same Railway variable write as the Intelligence Bar's set_railway_gate (compare-and-swap on the prior value; Railway redeploys the portal, so it restarts briefly). This gate itself, mode/timestamp gates and gates with no description stay Railway-only. Strict opt-in, read at call time via settingsGateFlipLive(); off = the page is read-only exactly as before and the flip routes answer 404)
 *   GATE_ALERT_CATALOG=watch (owner 2026-10-29, "ok go" on admin bell rebuild step D1: every notification-registry type declares how it closes, and an admin alert the 08-28 bell policy silences is counted. `watch` = when NotificationService.create silences an admin row it writes ONE audit_log row (notification.bell_policy.muted) per Eastern day per distinct alert, category + trigger key + digit-free title stem only; the bell, pushes and create()'s return are unchanged. Anything else = off, byte-identical: no read, no write. Read at call time via alertCatalogMode(). See docs/gates-and-env.md.)
 *   GATE_AUTOPAY_HOLD_TIMEOUT=shadow|true|charge (owner 2026-10-26, "OK FIX": an invoice reminder sequence held for Auto Pay (status autopay_hold) is released into the normal reminder ladder when Auto Pay never charged it. Only a charge failure used to release a hold, so an invoice Auto Pay never charges (for example an annual-prepay invoice staff created after a visit) got no reminder and no charge, forever. A hold older than 3 days with no stripe_invoice_charge_attempts row for the invoice at all, no payments row for the customer since the hold began and no failed payment still on the Auto Pay retry ladder is released through releaseFromAutopayHold(); terminal, payer-billed and payment-plan invoices, an invoice whose linked visit is still open, and a customer the customer-level reminder engine owns or covers are left alone. `shadow` = write one audit_log row per would-release invoice a day (invoice_followup.autopay_hold_timeout_shadow), change nothing; `true` = release; `charge` (owner 2026-10-28, "Charge the saved card"; narrowed 2026-10-29, option B) = charge the customer's saved Auto Pay card or bank for a held VISIT bill only, and only inside the visit-completion rail's own authorization (completion-charge-verdict.js: the visit's agreed price cap, the same lanes; an issued-invoice closeout counts as a performed visit for this charge only). Keep the hold when the charge went through or its outcome is unclear (an office alert says check Stripe). Over the agreed price, no agreed price, a visit that was not performed, a payer, or any guard refusal = the hold is kept, nothing is charged or texted, one office alert asks for a review (it is looked at again only after the bill or visit price changes). Release the hold only when the card was really declined or there is no Auto Pay method; an invoice bound to no visit, an annual-prepay term rail invoice, or a bill no completion lane admits is released as `true` releases it, never charged (one office alert, one audit_log row per attempt, invoice_followup.autopay_hold_timeout_charge). `charge` MOVES MONEY: the owner flips it. Anything else = off, no query. Read at call time via autopayHoldTimeoutMode(). Runs inside the invoice follow-up job. See docs/gates-and-env.md.)
 *   GATE_AUTO_DISPATCH_DRY_TIME_ORDER=shadow|true (owner 2026-11-01, rain backtest of 440 outdoor stops + D5, ruling "forget the pest-early rule": auto-dispatch orders the day by product dry time. The service-family default time window (pest 8-10 AM, lawn 10 AM-12 PM) is replaced by a dry-time window from the products the visit uses: 4 h or more dry time 8-10 AM, 1-3 h 8 AM-12 PM, rain-proof (granular, bait, gel, dust, water-in, rain-OK services) 1-5 PM. DRY_TIME_ORDER_SEASON ('MM-DD..MM-DD', wrap-around allowed) narrows the dates; default all year. Customer-set times, blackouts and the flex-tier freeze are unchanged. Values: shadow = live windows unchanged, each pass-1 audit row logs constraints_checked.dry_time (class, hours, source, the slot today's window picked and the slot the dry window would pick); true = the dry window replaces the family default as the soft default time window, and for the rain-sensitive classes (4 h or more, 1-3 h) the credit also counts in a placed visit's move gain on its CURRENT date only: a timed visit is re-timed into its dry window on the same date, never moved to another date (owner 2026-10-24: no automatic day moves for rain). A rain-proof visit never gains from its afternoon window (a soft default only), and the flex-tier freeze, the score bar, the drive floor and the road check are unchanged. When the dry window opens after the day's first hour (rain-proof 1-5 PM) the search also asks the same slot finder for starts at or after the window start (not in capacity or arrival-search mode; no new paid calls): true adds them to the live candidates after the route options, shadow scores them for shadow_best only. shadow_best is the slot true would pick under these move rules; would_move says it differs from the current slot. Strict: exactly 'shadow' or 'true', read at call time via autoDispatchDryTimeOrderMode(). Ships DARK; off = byte-identical, no extra database read. Sends nothing to a customer. Kill switch: unset.)
 *   GATE_AUTO_DISPATCH_RAIN_TERM=shadow|true (owner 2026-11-26: rain inside the 4:10 AM auto-dispatch night run. Moves an outdoor visit that sits on a forecast-wet day 3 to 6 days out to a drier day inside its own legal day band, silently, before the 72-hour reminder text. Once per run it reads the free NWS hourly forecast once per forecast area (never the paid Open-Meteo backup), works out each day's wetness (the work-hour mean of the chance of rain, 30% dry to 80% wet) and how far to trust it (day 3 full, day 6 a quarter), and for each outdoor visit on a wet day writes constraints_checked.rain_term on its audit row: the area, the current day, the best drier date with a free slot for the same technician under today's 5-day landing floor and under a 73-hour floor, and whether it would move (a visit sharing a stop with other visits is never verified: it records the slot as a candidate with would_move false, reason grouped_unverified). Each chosen slot is vetted by the writer's own read-only occupancy probe (taken = skipped, unreadable = candidate only, reason occupancy_unverified), and a service list that cannot be read in full is reason error. `shadow` = record audit rows only, moves nothing, calls no apply.js function, writes run summary auto_dispatch.rain_term_shadow. `true` = in apply mode, moves eligible non-grouped outdoor visits that did not already move in the drive-time pass to their verified 5-day drier-date slot via applyAutoDispatchMove, respecting maxChangesPerRun, Sunday budget, and the move proofreader; writes action='changed' (reason_code='RAIN_TERM_MOVED') and run summary auto_dispatch.rain_term_live. Strict: exactly 'shadow' or 'true', anything else is off, byte-identical, no forecast call and no extra read, read at call time via autoDispatchRainTermMode(). The drier-date search uses the arrival search with no road reader: no paid road lookup. Sends nothing to a customer. Kill switch: unset.)
 *   GATE_AUTO_DISPATCH_RAIN_TERM_73H=true (owner 2026-12-01 rain dispatch scope Choice 1: lowers the nightly rain-term landing floor from 5 days out to 73 hours out — still strictly before the 72-hour reminder text — so wet outdoor visits 3–6 days out can land on dry days 3–4 days ahead. Only active while GATE_AUTO_DISPATCH_RAIN_TERM='true'. Has a gate because newly qualifying rain moves can invoke paid nightly proofreader checks (~$0.04/check, est. ~$0.40–$0.80/mo). Strict 'true', read at call time via autoDispatchRainTerm73hLive(), dark by default; off = keeps the 5-day floor byte-identical. Sends nothing to a customer. Kill switch: unset.)
 *   GATE_AUTO_DISPATCH_CO_VISIT_PAIRING=true (owner 2026-11-28: enables the pairing-only move exception in auto-dispatch move-rules.js coVisitPairingOk that pulls an unpaired same-tech visit onto an adjacent 0-detour co-visit day Mon-Sat below the ordinary score/drive bar; has a gate because newly qualifying moves can invoke paid nightly proofreading under GATE_AUTO_DISPATCH_PROOFREADER; pair-preference tiebreaker and existing-pair protection ship live at $0 spend; read at call time via autoDispatchCoVisitPairingLive(), strict 'true', dark by default; kill = unset)
 *   GATE_AUTO_DISPATCH_NEARBY_MULTI_PROPERTY=true (owner 2026-12-02: enables the below-bar nearby multi-property pairing exception in auto-dispatch move-rules.js nearbyMultiPropertyPairingOk that pulls an unpaired same-customer, same-tech visit at a distinct property within 2.0 miles onto an adjacent hour with real Google road confirmation at a 0-min floor; dark by default because newly qualifying moves can trigger Google Route Matrix lookups and paid nightly move proofreader checks; tiebreaker priority and existing-pair protection ship live at $0 spend; read at call time via autoDispatchNearbyMultiPropertyLive(), strict 'true', dark by default; kill = unset)
 *   GATE_AUTO_DISPATCH_FULL_DAY_REPACK=shadow|true (owner 2026-11-29 /grill-me, approved "yes": named instant kill switch for the 4:10 AM auto-dispatch full-day cascading repack post-pass (auto-dispatch/full-day-repack.js). Lets auto-dispatch move a visit onto a destination day by repacking and shifting any number of unlocked stops' hours on that destination day atomically inside one transaction, honoring all unified nightly locks, +0..+2 hr told-hour bands, customer preferences, 15-min arrival cushion, hired-tech home-by-6 cutoff, same-tech co-visit pairs, 14-day route_order horizon, bounce/mowing/blackout/Sunday/change-cap rules, and fair repacked drive baselines (>=10 min first move, >=15 min repeat move). `shadow` = watch-only structured log, zero DB writes, zero Google road calls, zero AI proofreader calls ($0 spend). `true` = commits repacked moves in apply mode, road-checking and proofreading ONLY the day-moved visit inside existing run caps (shifted same-day neighbors use deterministic day-replan recheckVisit, do not bump auto_dispatch_change_count, and send zero customer texts). Read at call time via autoDispatchFullDayRepackMode() / autoDispatchFullDayRepackLive(); anything else is off, byte-identical. Kill = unset.)
 *   GATE_RECURRING_BIRTH_CORRIDOR=shadow (owner 2026-12-17 "do both phases" / "build our own": read-only shadow evaluator for Waves' 12-month multi-cycle birth-time recurring placement scorer (scheduling/recurring-cycle-scorer.js) on newly seeded non-lawn_rounds_9 recurring series. Simulates next 12 months across SWFL corridors, 9-stop reserve caps, and weekend scatter avoidance; logs structured shadow metrics only, zero seeded-date changes, zero customer comms, $0/mo. Read at call time via recurringBirthCorridorMode(); anything other than 'shadow' is off, byte-identical. Kill = unset.)
 *   GATE_AUTO_DISPATCH_MULTIDAY_SOLVER=shadow (owner 2026-12-17 "do both phases" / "build our own": dark by default; enables the read-only pure-Node multi-day group route solver shadow soak after 4:40 AM day re-plan in auto-dispatch/multiday-shadow-runner.js. Zero DB writes, zero Google calls, zero customer comms, $0/mo. Read at call time via autoDispatchMultidaySolverMode(); anything other than 'shadow' reads 'off'. Kill = unset.)
 *   GATE_RAINOUT_BATCH_MOVER=true (owner 2026-12-01, approved: unlocks the admin 1-tap Post-Rain Route Mover in Dispatch for today or tomorrow with $0 Google Maps preview, outdoor-only morning self-book holds, pre-split reminders-off Office Call List, strict non-overlap moves, day-before tomorrow copy, per-stop Pick-Link eligibility, idempotent batchKey retries, and automatic 7:30 AM ET text deferral for early-morning commits. Read at call time via rainoutBatchMoverLive(), strict 'true', dark by default; off = routes return 404, Dispatch hides the button, and self-booking skips weather holds. Kill = unset.)
 *   GATE_SERVICE_LINE_MAP=shadow (owner 2026-10-25, second technician starts early 2027: the service-line map. A service line (general pest, mosquito, lawn / tree & shrub, rodent, termite / WDO) has a home technician and a gap technician (Team tab "Service lines"). THIS RELEASE ONLY RECORDS: after each of six booking choice points commits (/book, phone live booking, after-call booking, estimate accept, office create left on Auto, the auto-dispatch night run) it writes one service_line_pick_shadow row with the technician actually chosen and the one the map would pick. Read at call time via serviceLineMapMode(): exactly 'shadow' (trimmed, any case) = record; exactly 'live' (build 4, owner "DO THIS NOW" 2026-10-30) = record AND pick: /book offers, the phone booking recheck, the after-call booking, the office Auto choice, the estimate time offers and the estimate accept send a mapped line's new work to its home technician, else its gap technician; a line with no technician set keeps today's choice. Anything else, including 'true', = off, no resolver call and no query. Shadow never changes a booking; neither value sends anything to a customer or staff member.)
 *   GATE_TERRITORY_ROUTING=true (owner 2026-10-30, "go" on question 4 of the Waves Territory Map page: each technician has a territory, drawn as a ZIP list in territory_zips. On, the service-line map (GATE_SERVICE_LINE_MAP) lays the territory over a pest, mosquito, rodent or termite / WDO line: the technician who owns the visit's ZIP is that line's home technician, and the line's own home (else gap) technician covers gaps. Lawn / tree & shrub keeps the line map. The ZIP comes from the visit's ZIP, else its map position (Census ZIP shapes), else the customer's row. A ZIP with no territory technician adds no rule. It acts only where the line map acts: shadow rows show it under 'shadow', picks follow it under 'live'. Strict opt-in: exactly 'true', read at call time via territoryRoutingLive(). Ships DARK; off = the line map exactly as before, no territory query. Sends nothing to a customer.)
 *   GATE_TERRITORY_NIGHT_RUN=true (owner 2026-10-30, "go" on question 4 of the Waves Territory Map page, build 7: the auto-dispatch night run gives an UNASSIGNED pest, mosquito, rodent or termite / WDO visit only to the technician who owns the visit's ZIP (territory_zips): every other technician's slot is dropped as a candidate (drops.other_territory), so with no slot for that technician the visit keeps its place. The ZIP comes from the visit's service ZIP, else its map position, else the customer row. A visit with a technician, a lawn / tree & shrub visit, or a ZIP with no territory technician adds no rule. Strict opt-in: exactly 'true', read at call time via territoryNightRunLive(). Ships DARK; off = the night run byte-identical, no territory query. Sends nothing to a customer.)
 *   GATE_UNASSIGNED_VISIT_GUARD=true (owner 2026-10-25, second technician starts early 2027: an office visit must not silently land with no technician. On, the office create modal's "Auto" technician choice picks a real technician: the one technician assignable that day (active, field-dispatchable, not off that day or absent, not Off for the service category), or, when several qualify, the existing scheduling pick when that is active; otherwise the visit is saved unassigned and the response and modal say so (the old tech-matcher path never existed, so Auto always saved it unassigned). A daily 6:10 PM ET check also reports timed visits tomorrow through 3 days out that have no technician as one standing Schedule bell (rings when a new visit joins, clears at zero). Strict opt-in: exactly 'true', read at call time via unassignedVisitGuardLive(). Ships DARK; off = Auto behaves exactly as before and the check does nothing, no query. Sends nothing to a customer.)
 *   GATE_SMS_LINE_ADDRESS_FALLBACK=true (customer location line: blank/unmapped city falls through ZIP → geocode instead of the Bradenton default; mapped cities unchanged)
 *   GATE_HOME_LINE=true (each customer's outbound texts and staff-placed calls use their stored home line — config/locations.js homeLineLocationId — over any per-call office; read at call time via homeLineLive(); the daily sweep stamps it)
 *   GATE_IN_PERSON_CARD=true (Book at the Table, owner 2026-11-02: when staff book a visit from an estimate at the customer's table, the booking window offers "Customer saves it here, now". After the booking saves, a Booked sheet lets staff hand the phone to the customer (the secure card page), show a QR code of it, text the link, or skip. POST /:id/card-request/in-person runs the normal card ask with the first-time-customers-only rule lifted for this trigger only; every other card rule stays. Card or wallet only, nothing is charged, no new texts, the booking stays if no card is saved. Read at call time via inPersonCardLive(); ships DARK; off = today's booking window, byte-identical, and the route answers 404)
 *   GATE_TAP_SAVE_CARD=true (owner ruling 2026-11-02, "Book at the Table", PR 2: a technician saves a customer's card for Auto Pay with Tap to Pay on iPhone and NO charge. On, an admin can POST /api/stripe/terminal/save-card-handoff with a texted secure-card token, the consent version the app showed and agreed=true; that creates a card_present SetupIntent for the request's Stripe customer, mints the 60-second wavespay://save-card handoff, and /validate-save-card-handoff and /complete-setup finish it through the same completion tail as the /secure page (card saved, consent recorded under admin_tap_to_pay, Auto Pay enrolled). A save-card terminal token can never reach /payment-intent or /apply-surcharge. Read via isEnabled('tapSaveCard') at boot, strict 'true', dark by default; off = the mint route answers 404 and nothing changes today. Costs no card charge and no extra service.)
 *   GATE_SERVICE_REPORT_COMPLETION_CHOICES=true (searchable completion choices plus prior same-line recommendations; dark by default)
 *   GATE_TWILIO_VOICE=true      (enable voice call handling)
 *   GATE_VOICE_AI_AGENT=true    (enable bilingual AI voice backstop on unanswered calls)
 *   GATE_VOICE_GPT_LIVE_PRODUCTION=true (owner 2026-11-29 "promote marin", PR 1/2 + PR 2/2: routes production AI voice calls (/voice answers-first, Spanish press-2, and /call-complete backstop) to GPT-Live Marin (verified RelayConversation brain, LUT volume boost, 2.2s holding lines, real bookings/re-services/leads, office transfer handoffs, fail-open voicemail via /api/webhooks/twilio/live-complete, and VOICE_GPT_LIVE_MONTHLY_BUDGET_USD monthly spend cap defaulting to $50/mo ET). Strict 'true', read at call time via voiceGptLiveProductionLive(), dark by default. Kill = unset.)
 *   GATE_VOICE_REALTIME_V2=true (owner 2026-12-03, "OK GO": wired in realtime-v2-bridge.js, relay-server.js, and twilio-voice-webhook.js sandbox cell 73 / VOICE_SANDBOX_V2_DEFAULT=true; switches live voice sessions from two-brain GPT-Live to single-brain gpt-realtime-2.1 Marin with native server_vad, barge-in clear, and 7 deterministic tools; strict 'true', read at call time via voiceRealtimeV2Live(), dark by default; GATE_VOICE_AI_AGENT stays false until Stage 1-4 verification passes; kill = unset.)
 *   GATE_VOICE_AI_ALLOWLIST_BOOKING=true (owner 2026-12-03, "OK GO": wired in realtime-v2-tools.js; unlocks Stage 3+ direct confirmed voice booking ONLY on the 3-service allowlist — General Pest initial/recurring, $350 Rodent Trapping, and Free Waves Assessment — inside served ZIPs up to VOICE_AI_ALLOWLIST_DAILY_CAP [default 4/day]; needs GATE_VOICE_AI_BOOKING; off = pending office review only; kill = unset.)
 *   GATE_OUTBOUND_VOICEMAIL_SMS=true (admin click-to-call that hits the customer's voicemail hangs up and texts "sorry we missed you" instead)
 *   GATE_MISSED_CALL_TEXT_BACK=true (unknown caller waits 15s+, no answer, no voicemail — texts them back from the line they called)
 *   GATE_MISSED_CALL_TEXT_BACK_EMPTY_VOICEMAIL=true (text-back lane only: a 15s+ unknown caller whose voicemail recording held no speech — rejected or marker-only transcript — also gets the text; needs GATE_MISSED_CALL_TEXT_BACK; the missed-call bell is unchanged; dark by default)
 *   GATE_SMS_SHADOW_DRAFTS=true (silent house-voice shadow drafts of inbound SMS)
 *   GATE_SMS_UNANSWERED_REPLY=shadow|true (a suggested house-voice reply nobody acted on goes out on its own after 2 open hours, ordinary questions only; modes: off | shadow [log-only, zero sends] | true [live]; read at call time via smsUnansweredReplyLive() / unansweredReplyShadow(), dark by default; customer-facing when true)
 *   GATE_VOICE_CORPUS_MINER=true (nightly brand-voice corpus mining)
 *   GATE_CALL_RESEARCH_MINER=true (nightly voice-of-customer call-research mining)
 *   GATE_SHADOW_JUDGE=true      (nightly shadow-draft vs human-reply scoring)
 *   GATE_SMS_AUTO_SEND=true     (autonomously send verified house-voice drafts for graduated intents)
 *   GATE_SMS_GRATITUDE_REPLIES=true (allow the delayed gratitude-only auto-reply lane; independent of GATE_SMS_AUTO_SEND)
 *   SMS_GRATITUDE_ACTIVATED_AT=<ISO timestamp with offset> (strict live-webhook cutoff for gratitude replies)
 *   GATE_CRON_JOBS=true         (enable all automated cron jobs)
 *   GATE_WEBHOOKS=true          (enable inbound webhook processing)
 *   GATE_TERMITE_ANNUAL_PLAN=true (estimator emits the Subterranean Termite Protection plan — station setup fee + prepaid annual fee, 1 inspection/yr — when an estimate requests plan 'annual_protection'; also requires GATE_CANCEL_FLOW_V2 for online nonrenewal; dark = today's quarterly program; flip only after the agreement v3 sign-off, ruling A-11; a plan bundled with another recurring service gets no prepay offer, so it has no online accept: decide its staff route before the flip, #8016)
 *   GATE_PORTAL_PLAN_START=true (owner 2026-11-19, "BUILD": a signed-in customer with no recurring plan who taps "Add ... to my plan" on the portal pricing card gets a server-priced estimate for that option and books a first visit through the normal estimate accept flow (pick a time, save a card, confirm), instead of a request that waits for the office. It has a gate because it shows a bookable price and leads to card capture and booking. Off = the card files the same request as today and the pricing answer carries no planStart hint. Kill = unset)
 *   GATE_SIGNUP_SINGLE_EMAIL=true (ONE email at recurring signup: the accepted-onboarding email also carries the property and the plan (no payment section: the "Auto Pay is set up" email stays its own email, owner 2026-09-30), and the separate membership.started / welcome emails are skipped ONLY when that combined email was accepted for sending — each still sends if it was not; same-day later acceptances get a short per-property email; the welcome TEXT is unchanged; strict === 'true', read at call time; dark in dev AND prod)
 *   GATE_LEAD_ESTIMATE_AUTOMATION=true    (generate priced lead draft estimates)
 *   GATE_LEAD_ESTIMATE_AUTO_SEND=true    (auto-send generated lead estimates)
 *   GATE_WIZARD_SUPERSEDES_FORM_DRAFT=true (owner 2026-11-21, "build": an old web-form draft estimate that has no price and that nobody touched no longer blocks the website quote wizard. The wizard makes its own estimate beside it, so the person gets the booking link on the page, in the email and by text. The old draft is not changed and stays in the list. Still blocks: any other open estimate for the phone, a draft with a price, a draft that was changed after it was made, a draft of another person or for another address, a draft younger than 30 minutes, a draft that waits for the customer's answer. While on, every address check also reads six words inside a street name as one street, short or in full: Point/Pt, Glen/Gln, Grove/Grv, Beach/Bch, Vista/Vis, Shores/Shrs; that is how the web form and the wizard write one street in two ways. Off = the old draft blocks as before and the address checks are as before. It can text a customer, so the flip is the owner's. Kill: unset.)
 *   GATE_LEAD_TURNSTILE=true    (enforce Cloudflare Turnstile on the public lead webhook)
 *   GATE_LAWN_ASSESSMENT=true   (public lawn-assessment photo funnel — paid vision per upload)
 *   GATE_PUBLIC_WATERING_PLAN=true (owner 2026-10-31, backlink tools plan step 2, 'ok go, approved'): public lawn watering calculator API + embed; dark until flipped; no paid AI; weather from the existing Open-Meteo plan, MRMS and NWS. GET /api/public/watering-plan answers one JSON plan for a curated Florida location or ZIP: last 7 days of observed rain (NOAA MRMS merged with Open-Meteo), the plan-week forecast, the turf's weekly need (ET0 x crop coefficient, seasonal fallback) and the week's run/hold decision from the same engine as the Monday irrigation email. The legal ceiling is the county's restriction policy (config/irrigation-restrictions.js) and it fails closed: outside established coverage the answer is need_only (inches, no event count, no legal maximum). No customer row, no database write, nothing sent to anyone. 120 requests per 15 minutes per IP. Read at call time via publicWateringPlanLive(), strict 'true', dark by default; off = every request to /api/public/watering-plan, any method, answers the generic 404 in server/index.js before the wildcard CORS handler, the global /api/ limiter and this route's own limiter. Kill switch: unset.)
 *   GATE_AGENT_ACTIVITY=true    (Activity tab in /admin/agents — read-only feed over existing ledgers; dark in dev AND prod)
 *   GATE_OPS_DIGESTS_IN_APP=true (owner ops digests become ops_digest bell rows in the Activity feed instead of contact@ emails; dark in dev AND prod)
 *   GATE_PEST_IDENTIFIER=true   (public pest-identifier photo funnel — paid vision per upload)
 *   GATE_CUSTOMER_PHOTO_ID=true (authenticated customer Photo ID API — POST/GET /api/photo-id/*, comms-free; dark: every handler 404s while off)
 *   GATE_CUSTOMER_PHOTO_ID_ISSUES=true (customer pest Photo ID issue association + observation dates; strict opt-in in every environment; requires GATE_APP_PROPERTY_SCOPE)
 *   GATE_PHOTO_ID_V2=true (customer Photo ID PEST path calls the v2 species-catalog engine, identifyPestV2 — server/services/photo-id-v2/pest-engine.js — instead of v1's identifyPest; layered on GATE_CUSTOMER_PHOTO_ID, which must also be on. Response keeps every v1 field and ADDS `v2`; the customer v2 object is persisted with no migration, embedded in the existing report_contract jsonb column under a `v2` key. A v2 engine failure (ok:false) answers the SAME 503 the v1 path already does — never a silent fallback to v1. Stored v2 answers are served back (history headline, next step, detail `v2`) only while the gate is on. Dark = today's v1-only pest path, byte-identical, for new AND already-stored rows. Owner 2026-10-02: ON also sends lawn and tree_shrub (palm posts to tree_shrub with subject 'palm') through the plant engine's Gemini-only workup (identifyPlantV2, ladder 'gemini_only'), adding `v2` beside the still-computed v1 scores — lawn embeds it in report_contract.v2, tree_shrub in result_v2; OFF = both v1-only, byte-identical.)
 *   GATE_PHOTO_TRIAGE=true      (inbound photo texts that read like a lawn/plant/pest "what is this" run the admin photo assessment and park ONE pending reply draft for owner approval — never sends; paid vision capped by PHOTO_TRIAGE_DAILY_CAP per ET day, default 20, and the paid caption classifier by PHOTO_TRIAGE_CLASSIFIER_DAILY_CAP, default = the vision cap; a triage candidate skips the legacy AI draft; read at call time; dark in dev AND prod)
 *   GATE_AUTOPAY_CUSTOMER_SMS=true       (enable customer-facing autopay SMS)
 *   GATE_BILLING_MONTHLY_CATCHUP=true (owner 2026-11-06, O1 "bill each missed day of this month": a lost or killed 8:00 AM ET monthly dues run no longer leaves that day's billing_day cohort uncharged until next month. Catch-up ticks at 10:29 and 14:29 ET bill each ET date of the current month after the bookmark of the last finished run, through the same billing-monthly lock, cohort and charge path (services/billing-monthly-catchup.js). Charges cards, so the owner flips it. Strict 'true', read at call time via billingMonthlyCatchupLive(); off = the catch-up ticks read and charge nothing, and the 8:00 run only writes its bookmark. Kill switch: unset.)
 *   GATE_PORTAL_METHOD_REMOVAL_GUARD=true (portal DELETE /api/billing/cards/:id refuses the method Auto Pay is using — 409 autopay_method_in_use — and never mutates Auto Pay as a side effect; off = legacy remove-and-silently-disable)
 *   GATE_PORTAL_CARD_REMOVAL_HOLD_NOTICE=true (portal GET /api/billing/cards stamps holdsAppointment on a card holding a future secured visit, so Remove opens the call-us disclaimer; removal itself is never blocked — off = field absent, payload unchanged)
 *   GATE_PAYMENT_METHOD_CHANGE_EMAILS=true (customer lifecycle emails for Auto Pay turned OFF and saved method REMOVED — portal, and Stripe-dashboard detaches via webhook)
 *   GATE_INCIDENT_EVAL=true     (weekly live-LLM incident regression eval)
 *   GATE_CALL_REPLAY_EVAL=true  (weekly reviewed-call extraction replay eval)
 *   GATE_VOICE_RELAY_EVAL=true  (weekly voice relay conversation eval)
 *   GATE_ADS_BUDGET_LIVE_PUSH=true (capacity cron pushes budget changes to Google Ads)
 *   GATE_ADS_CAPACITY_WORK_DAYS=true (ads capacity counts a technician only on dates they work: absences and, with GATE_TECH_WORK_DAYS, off weekdays; strict 'true', read at call time via adsCapacityWorkDaysLive(); off = every assignable technician every day; changes ad budgets only, sends nothing to a customer)
 *   GATE_ADS_GAP_RULE=shadow|true (the 2-hour Google Ads budget job decides from the technician's next 7 days of open stops instead of one day: runs the ad at its base budget while open stops are plentiful, drops it to the 1% floor when few are left, and keeps its state between; the owner can also hold a campaign at base or stop until a chosen end date. 'shadow' records what the new rule would do and changes nothing; 'true' makes it the rule. Read at call time via adsGapRuleMode(); unset or anything else = off, byte-identical to today. Changes ad budgets only; sends nothing to a customer)
 *   GATE_SECOND_TECH_LOWS=true (owner 2026-10-25, second technician census lows L1 + L3: (L1) the admin dashboard tech utilization counts only assignable field staff (active and field-dispatchable) and, for each, only the days in the window they work (technicians.work_days; no list = every day), 8 hours a work day, instead of every active row on every calendar day; (L3) the four Intelligence Bar schedule-tool sites that pick a technician by name text with an unordered first() match use resolveTechnicianByName instead: assignable technicians only, and a name that fits two technicians is an error that lists them, never a guess. Strict opt-in: exactly 'true', read at call time via secondTechLowsLive(). Ships DARK; off = both paths byte-identical to before. Admin-only, sends nothing to a customer.)
 *   GATE_LLM_DISPATCH_METRICS=true (log dispatcher outcomes + daily exception digest email)
 *   GATE_LLM_CALL_LEDGER=true   (one llm_dispatch_log row per provider call — tokens, latency, served model, lane / run correlation; dark in dev AND prod)
 *   GATE_LLM_CIRCUIT_BREAKER=true (sliding-window provider circuit breaker for multi-provider dispatchWithFallback chains; trips on 429/5xx or >=15s provider timeouts and fails over while a usable backup exists; strict 'true', read at call time via llmCircuitBreakerLive(); dark by default; owner-flipped because cooldown failover can route to a pricier backup; kill = unset)
 *   GATE_AUTO_WAVEGUARD_TIER=true (auto-stamp/lapse WaveGuard tier from upcoming recurring coverage)
 *   GATE_APPT_CARD_NO_SHOW_FEE=true (auto-charge the disclosed no-show/late-cancel fee on /secure-secured visits)
 *   GATE_STICKY_CANCEL_WINDOW=true (sticky cancel window — a customer reschedule inside the fee window keeps a later cancel chargeable)
 *   GATE_APPT_CARD_COMPLETION_CHARGE=true (auto-charge one-time visit completions against the /secure-consented card)
 *   GATE_CARD_HOLD_RESCHEDULE_ADOPT=true (completion DETECTS a same-estimate card hold stranded on a cancelled/rescheduled visit and bells the office — no auto-charge)
 *   GATE_CARD_HOLD_PARK_ON_CANCEL=true (cancelling a visit with a one-time card hold PARKS the hold for the rebooked visit instead of releasing it; fees/offboarding/revocation unchanged)
 *   GATE_PEST_STRANDED_RECOVERY=<ISO timestamp> (stranded-activation recovery sweep covers PEST parents created at/after this epoch; set AFTER a rollout completes so old-instance bookings from the Railway overlap can never match; unset/invalid = pest excluded — owner ruling 2026-08-27)
 *   GATE_COMPLETION_AUTOPAY_CHARGE=true (completion auto-charge extends to EVERY autopay customer's collectible self-pay completion invoice — hard-capped at the visit's accepted price or membership dues rate; no anchor or above-anchor → office review bell, never an uncapped charge)
 *   GATE_LEAD_TO_CASH_SWEEP=true (daily 6:55 ET lead-to-cash invariants sweep, read-only on business data — one standing FIX alert, replaced when a check newly fails or weekly, plus a record for each new moving-window failure; writes only its own alerts and run state)
 *   GATE_CONTACT_CORRECTION=true (auto-apply customer-stated name/email/address corrections from inbound SMS and processed calls)
 *   GATE_REPORT_CROSS_SELL=true (live service-report cross-sell offer card with estimator pricing)
 *   GATE_REPORT_CLICK_TO_ESTIMATE=true (priced cross-sell tap mints a real estimate and redirects into it)
 *   GATE_DOC_CROSS_SELL=true (owner 2026-11-21: an "add a service" card (pest or lawn, the offer the Waves app shows that customer, with its per-application price) and a referral card show on a paid invoice's receipt page for 7 days after the payment (owner 2026-11-22) and on the tracker once the visit is complete. Each card only opens the Waves app (Billing tab or Refer tab); the customer signs in there to act. Nothing on the receipt or the tracker files a request, and no text or email is sent. Payer-billed invoices and accounts with a service contact never show them. Off = neither page changes. Kill = unset.)
 *   GATE_DOC_CROSS_SELL_EMAIL=true (owner 2026-11-21: the paid-invoice receipt email and the service-report email gain one line inviting the customer to add a service or share their referral link; no price in the email. The receipt email's line opens the Waves app and needs GATE_DOC_CROSS_SELL on too; the report email's line opens the report page. Only for a customer who takes marketing email: offers on, not text-only, not unsubscribed. Changes customer email wording. Off = emails unchanged. Kill = unset.)
 *   GATE_CALL_SPOKEN_NOTES=true (owner 2026-11-16 "ok build all, use haiku", live-call suite part 12: when staff say "make a note" or "remind me" on a live-transcribed call, a Claude Haiku 5.5 read of those staff lines saves the note on the call record and rings an admin bell at the reminder time said. It never texts, emails or calls anyone. Spends on Haiku calls when on: owner flip only. Kill: unset)
 *   GATE_PROPERTY_RECOMMENDATIONS=true (customer app Home, owner rulings 2026-08-13: the "Recommendations, For your property" card; since owner 2026-11-21 the Billing tab shows its service offer too. It shows at most one service offer, chosen by what the customer already has (pest or lawn; tree and shrub is never pushed, owner 2026-11-21), and the mosquito note in season. Its button files a request and rings the office; nothing is sold. Off = no card. Kill = unset.)
 *   GATE_ONE_TAP_PURCHASE=true (customer app, owner rulings 2026-08-13, 2026-11-11 and 2026-11-12: the Recommendations offer's button becomes "Add now", and My Plan gains an "Add a service" card with one such button for each service the customer does not have (pest, lawn, tree and shrub, mosquito, rodent bait stations; never termite). The customer agrees to the terms, picks a first visit and confirms; the visit and the recurring series are booked, nothing is charged at confirm, and the customer gets a confirmation email and an app notification, never a text. The screens show the WaveGuard discount on the new service and, when GATE_WAVEGUARD_EXTEND_EXISTING is on, the new price of the services the customer already has, which confirm applies. Needs GATE_PROPERTY_RECOMMENDATIONS. Refused for monthly-billed and payer-billed accounts. Off = the button files a request as before and every /api/one-tap route answers 404. Kill = unset.)
 *   GATE_STAMPED_ZERO_FREE=true (a scheduled_services.estimated_price stamped exactly 0 — not NULL, not '' — bills nothing in EVERY billing lane: per-application, per-visit, monthly_membership, legacy-null, annual prepay; owner ruling 2026-09-28, waves-billing skill invariant #8, "$0 means charge nothing", superseding invariant #6's monthly-fallback note while the gate is on. NULL/blank is unchanged — still falls through to per_application_fee / monthly_rate as today. Off = byte-identical to today on every path; canonical CALL-TIME reader stampedZeroFreeLive(). Kill switch: unset or any non-'true' value.)
 *   GATE_RESERVICE_REPORT_COPY=true (re-service/callback customer reports key off service_records.is_callback: lawn-vs-pest hero copy below the honest V2 status branches, "$0 — included with WaveGuard" line on web + PDF for member tiers; unset = legacy name-regex headline)
 *   GATE_RESERVICE_REPORT_CARD=true (re-service report card: on a pest/lawn callback report whose reserviceReport block composed, the payload carries `reserviceReportCard` — a "You told us" section from the customer's booking words FROZEN onto service_data.reserviceRequest at completion (scrubbed with the report writer's customer-words scrub; picker/text = quoted, call/office = never quoted), a "What we did" summary (pests from product targets, where from areas_serviced, activity from the technician's tapped rating, the safety line only with a recorded wet application; performed visits only) and the "Still seeing X? Tell us" topic for the existing portal Schedule link, on the web report and the PDF (-rcd1 cache key). Read at call time by services/service-report/reservice-report-card.js, exact 'true', and only ever alongside GATE_RESERVICE_REPORT_COPY; off = payload, page and PDF key byte-identical to before. Kill switch: unset.)
 *   GATE_SOUTH_ZONE_DAY_FUNNEL=true (far-south zones are funneled onto days with an existing zone stop, seeding one day when none exists: the estimate picker, the lead assessment link's offered lists, and the 4:10 AM night run, which never moves a visit outside those zones onto a date that holds a far-south stop; owner 2026-11-12; per truck with GATE_MULTI_TECH_CONFIRM on, owner 2026-11-19: single visits in the night run, and the estimate picker and the assessment link offer a far-south zone day only on its own truck, rule B)
 *   GATE_ZONE_ROUTE_DAYS=true (customer-facing booking + estimate picker lift the self-serve detour cap on a far zone's route day — default Friday for Venice / North Port — so an EMPTY route day can be offered and seeded; config in system_settings key schedule_zone_route_days; phone/office/IB/auto-dispatch untouched; read at call time via zoneRouteDaysLive(); unset = today's cap everywhere)
 *   GATE_BOOKING_MAKE_ROOM=shadow|true (owner 2026-11-06, "build this first": a new customer on the estimate page may take the best hour on a route even when a regular stop holds it. That stop, and each later stop it would then overlap, moves later by the new visit's length in whole hours (1 hour for a visit up to 60 minutes, the owner's 2026-11-03 rule) until a free hour takes the last one. A stop may move only under the 4:40 day re-plan's own rules (services/day-replan fixedReason with the day's full facts, including the told, confirmed, first or one-time and person-placed locks), when its customer gets the 72-hour and 24-hour reminder texts, and when its time preference allows the new hour. The route must keep every arrival window (arrival-route.js evaluateArrivalPlacement), and the hour must add at least 10 fewer drive minutes than the best free time (the re-plan's free straight-line drive model: no Google, no AI, no paid call). shadow = PR 1: after an estimate page offer list (offer: true callers only, on a cache miss) is built, services/scheduling/booking-make-room.js runs the check without the list waiting for it and writes one booking_make_room_checks row (ids, dates, hours and minutes only). The list, holds and visits never change, and nothing is sent. true = (owner 2026-11-09 "YES") offer and hold ONE make-room hour: the estimate page awaits the sooner pass (1.5 s) and adds the earliest passing hour, reserveSlot re-proves it and stores the chain on the hold; accepting such a hold moves the regular stops later the same day inside the accept transaction (all or nothing, re-proved under the locks, logged as booking_make_room, no text, email or call; the reminders follow silently); the flip follows PR 4's merge and a test on the owner's test records. Hour mode only (capacity mode offers nothing). Unset or anything else = off: the module is never loaded. Read at call time via bookingMakeRoomMode(), so a flip needs no redeploy; dark by default.)
 *   GATE_MAKE_ROOM_EMPTY_HOUR=true (owner 2026-11-12 "C": the booking move may also open an EMPTY hour that the estimate page refuses for drive time. The sooner rule then looks at each empty hour that ends where a regular stop starts; that next stop, and each later stop it would then overlap, moves later by the same whole hours and under every rule of a taken hour's chain (GATE_BOOKING_MAKE_ROOM above: the re-plan's movable rules, reminders by text, time preference, the route, the self-serve drive cap, one move per stop). Only a new visit of up to 60 minutes, and only an hour the page's own placement rules refuse as it is (free_as_is otherwise: nobody moves). Needs GATE_BOOKING_MAKE_ROOM=true to reach a customer; in shadow the sooner pass records it. The hold's proof and the accept rebuild the chain through the same code, so with the gate off a held empty hour answers slot-taken and moves nothing. Sends no text, email or call; no paid call. Strict `=== 'true'`, read at call time via makeRoomEmptyHourLive() in services/scheduling/booking-make-room.js, so a flip needs no redeploy; dark by default; off = the booking move exactly as before.)
 *   GATE_MAKE_ROOM_LATER_DAYS=true (owner 2026-11-12 "lets do this as well": the booking move's sooner rule also scans each day AFTER the first free day of the customer's estimate list that has no free hour in the list, so a weekday between two open days can be offered. Days before the first free day are still scanned and the walk is earliest first: an earlier day wins whenever one passes. Every rule of GATE_BOOKING_MAKE_ROOM and GATE_MAKE_ROOM_EMPTY_HOUR holds unchanged; the hold's proof and the accept never read the day rule, so they do not change. On the page a make-room hour on such a later day is not the first card: it goes after the first three cards, so the page's "Our best times" keeps the best free times. Needs GATE_BOOKING_MAKE_ROOM=true to reach a customer; in shadow the sooner pass records it. Sends no text, email or call; no paid call. Strict `=== 'true'`, read at call time via makeRoomLaterDaysLive() in services/scheduling/booking-make-room.js, so a flip needs no redeploy; dark by default; off = only days before the first free day, exactly as before.)
 *   GATE_WDO_REPORT_HOLD=true (owner 2026-11-24, "maybe we dont offer ach?": a WDO inspection's Send with invoice can hold the FDACS report until the invoice is paid. The customer gets the invoice and pay link by email and text with the words "your report is sent once payment is received"; no report link or PDF goes out and the project gets no report link. A 60-second sweep sends the report by itself, with the same checks and copies as Send report, once the invoice is paid or covered by credit; a failed release rings one admin bell. Send report on the project is an early release. The pay page is unchanged: a bank (ACH) payment waits for the report until it settles. Refused: after the first send or when any report link already exists (a token, a view, a send, shown on the portal or marked sent outside), a customer with any account credit balance (a held send never applies credit), a report the automatic release would refuse (signature, an omission that needs an override reason, no email), a payer-billed or statement-billed invoice, a no-charge inspection, an invoice with a payment already started. Read at call time via wdoReportHoldLive(); strict `=== 'true'`, dark by default, owner flips it (it emails and texts customers). Off = Send with invoice exactly as before; holds already made still release.)
 *   GATE_VISIT_HOLD=true (owner 2026-11-27, "build hold": a visit can be put "On hold, customer will call" by the office or by its own technician, with an optional short note. A held visit leaves every route, day and Today view, gets no reminder, confirmation, arrival or tomorrow text or email, and no automatic mover (night auto-dispatch, rain-out, tech-out, day re-plan, recurring re-placement, slot holds) touches it. The office releases it (Release hold, or a normal reschedule). At day 14 one admin bell says to call and rebook. When the next visit of the same plan series arrives first, the held visit closes as skipped with no make-up visit. It has a gate because it adds a new visit state that about 590 server files read, and because it stops customer texts. Off, the hold endpoints answer 404 {enabled:false}, both apps hide the action and every reader behaves exactly as before. Strict `=== 'true'`, read at call time via visitHoldLive(); dark by default. Kill: unset; a flip off makes held visits behave as normal visits again.)
 *   GATE_JOB_CARD=true (Service Protocol drawer "Job card" tab: customer paragraph (deterministic template of portal fields, built on each read), per-product spray check from NWS hourly at the property, tank mix search; read at call time; unset = tab hidden, endpoint answers {enabled:false})
 *   GATE_REPORT_PHOTO_CONTENT=true (tech-reviewed completion-photo captions/summary ground the AI report writer; read at call time via reportPhotoContentLive(), off unless exactly 'true')
 *   GATE_REPORT_WRITER_RULES=true (owner rules for the AI service report, owner "go" 2026-09-30, four-section report owner "ok go" 2026-10-01: WHAT WE FOUND / WHAT WE DID AND WHY / WHAT TO EXPECT / WHAT'S NEXT, length by the record, timeframes only from approved expectation wording, the reach-out date on one-time services and re-services, no booking state in the text (the report shows the next visit live); four-section notes are read only while this switch is on; one OWNER RULES block, no product/active names, amounts, footage, "safe", "per visit" or other company names in the copy, the technician note sorted by provenance, customer messages labeled and scrubbed, and output screens that reject what slips through. Every writer EXCEPT lawn and tree/shrub/palm, which stay byte-identical (owner: another lane owns them). Also the promise check at completion (owner "ok yes add these" 2026-10-01): the completion form lists the customer's open technician promises (GET /admin/dispatch/:id/promises), the report says only what the tech marked, Done closes the promise and Partly adds a still-left note (visit-promises.js). Off unless exactly 'true', read at call time via reportWriterRulesLive(); off = byte-identical prompts, inputs and screens, and no promise check)
 *   GATE_REPORT_BLOG_POST=true (Waves blog post on the service report, owner "ok go" 2026-10-01: the completion forms search the live Waves blog (GET /admin/dispatch/:id/blog-posts), the picked post is frozen on the record at completion (structured_notes.blogPost: title and live URL on the site's own host) and the customer's report shows it at the bottom as "From the Waves blog". Strict opt-in: exactly 'true' in every environment, read at call time via reportBlogPostLive(). Ships DARK; off = the search answers {available:false}, a picked post is ignored at completion and the report shows none, frozen ones included.)
 *   GATE_REPORT_ASK_AI=true (service report "Ask Waves" answers written by AI, owner 2026-10-05, "use sonnet 5.5": POST /api/reports/:token/ask builds a short fact sheet from the report (service, date, technician first name, weather, pest pressure label, the customer's concern and the reviewed report sections, each applied product's approved plain wording, label precaution and re-entry text with inside or outside from the recorded area, the re-entry status; never the appointment, amounts, rates, totals, EPA numbers, prices or the per-product target pests) and has Claude Sonnet 5.5 (TEXT_POLICIES.reportAsk, OpenAI backup, MODEL_REPORT_ASK) answer the question in one to four plain sentences, screened by the report copy guards (no "safe", guarantees, prices, amounts). Pest, lawn and tree & shrub reports only (ruleAnswerReason): termite, rodent, mosquito and specialty reports, typed reports and reports with a visible companion section keep the fixed-rule answer. The recorded instructions the fixed-rule answer states are sent as required lines; a system-written line (watering aftercare, pet precaution, rinse caution) must stand as its own whole sentence of the AI answer word for word, and an answer that carries required lines may hold no dismissal anywhere (ignore, disregard, not true, no longer, outdated, you can skip; before or after the line), else the fixed-rule answer is used; next-visit and schedule questions keep the fixed-rule answer; any technician-sourced required line (recommendations, primary next step, finding recommendations) skips the model and keeps the fixed-rule answer. A miss, a timeout (about 8 s), an empty or rejected answer returns the old fixed-rule answer. The stored event stays question_length and topic; the question text is never stored or logged. Strict opt-in: exactly 'true', read at call time via reportAskAiLive(). Ships DARK; off = the fixed-rule answer alone, byte-identical, no model call.)
 *   GATE_BLOG_SEARCH_SUGGEST=true (Suggest a post from the completion forms' blog search, owner mockup approval 2026-10-03; owner ruling 2026-10-02: straight into the autonomous blog queue, written and published automatically, no approval step. With GATE_REPORT_BLOG_POST on, a search no live post holds every word of says so, shows the closest posts and offers "Suggest a post about …" to the office (an admin login only): POST /admin/dispatch/:id/blog-suggestions writes one operator-pinned new_supporting_blog row into opportunity_queue (bucket operator_intercept, score 79, no city, service and specialty topic inferred from the phrase, signal_metadata.source tech_blog_search; unlike a manifest intercept it is SERP-profiled, the router's public-health, navigational and do_not_publish demotions apply to it, and the quality gate waives only GSC evidence), refusing a near-me, out-of-area or personal-data phrase (a customer's name in our records included), one with a letter outside a-z, a search a live post now covers, a topic the chain tried and skipped (declined), or more than 10 a person a day; the same phrase from any source answers already_queued. The tip seeder (server/scripts/seed-tech-tip-blogs.js, tips with facts) writes through the same path, at most five hand-picked tip topics a run, and refuses to write while this gate is off. The phrase is never logged. Strict opt-in: exactly 'true', read at call time via blogSearchSuggestLive(). Ships DARK; off = the search answers suggest:false, the forms show no button, the route answers 404 { enabled: false }, and suggestions already queued are not claimed (opportunity-queue fences source tech_blog_search; they wait, and expire unclaimed after 45 days).)
 *   GATE_PORTAL_CHAT_FACTS=true (portal Waves Assistant payment card: a charge / payment / receipt question shows the customer a server-rendered card of their last three payments from the Billing tab's own read, plus an Open Billing button; the model is told only that it was shown and the status words. Off unless exactly 'true', read at call time via portalChatFactsLive(); needs PORTAL_CHAT_SELF_SERVE live (default on). Off = the self-serve chat alone, byte-identical. Sends nothing to a customer.)
 *   GATE_PORTAL_CHAT_RESERVICE=true (portal Waves Assistant free re-service offer (pest and lawn lines): a customer whose message this turn is an active pest report (the SMS flow's isActivePestReport, no separately priced specialty) gets a server-built button to the /reservice booking page when that page's own verdict says the pest lane is bookable and no address hold applies, a button to move an already booked pest re-service when the reschedule page would move it, and a hand-off otherwise; never under a secondary saved-property selection (the page books at the primary address). The model never decides a visit is free. Also needs GATE_RESERVICE_SELF_SERVE and GATE_RESERVICE_STREAMLINE. Off unless exactly 'true', read at call time via portalChatReserviceLive(); needs PORTAL_CHAT_SELF_SERVE live (default on); independent of the other portal chat gates. Off = byte-identical apart from portal chat's newest-first history read. Sends nothing to a customer.)
 *   GATE_PORTAL_CHAT_OPEN=true (portal Waves Assistant opened up, owner 2026-11-01 after a replay of 38 real chats: the chat answers plan levels and soil testing from owner-approved facts, files a written-quote request (request_quote: one open add-service request per customer and service, source portal_chat, one bell) and a moving request (request_move: one hand-off item) itself, stops handing off on keywords like owner, adam, cancel or refund (only lawsuit, attorney, lawyer and bbb still hand off before the model), keeps handing off complaints, money disputes, chemical or health worries, legal threats and requests for a person, may add one sanitized sentence (say) to the hand-off reply, keeps one hand-off item per chat, and names the customer on the hand-off bell. Off unless exactly 'true', read at call time via portalChatOpenLive(); needs PORTAL_CHAT_SELF_SERVE live (default on); independent of the other portal chat gates. Off = byte-identical. Sends nothing to a customer; no paid call beyond the chat's own model call.)
 *   GATE_PORTAL_AI_VOICE_PROFILE=true (owner 2026-11-13, "Use your approved texting voice for the portal AI": the portal assistant, in the Ask Waves chat and in the Messages thread's AI turn, adds the owner-approved voice profile to its instructions as style guidance only, the same profile, pin and SHADOW_VOICE_PROFILE kill switch the texting drafter reads and the same sanitized frame as the phone agent; facts still come only from the customer's account tools; no profile approved = no change; read at call time via portalAiVoiceProfileLive(), dark by default; kill = unset, no redeploy)
 *   GATE_PERMIT_DETAIL_SYNC=true (Manatee permit detail collection, address-match round 2 / R2-A: after the weekly report sync, a slow sequential pass reads each new-home permit's public ACA record page for conditioned and under-roof square footage, stories, bedrooms and bathrooms into construction_permit_records. Off unless exactly 'true', read at call time via permitDetailSyncLive(); independent of GATE_PERMIT_SYNC. Collects only: nothing reads it for a lookup or a price yet, nothing is sent to a customer. Kill switch: unset.)
 *   GATE_LOOKUP_LISTING_SIZE=true (address-match PR 5b, owner 2026-10-02: a commercial suite with no caller-stated size is priced off a size a public listing publishes for THAT suite. Plain code reads Google result snippets (DataForSEO; LoopNet and Crexi refuse every server fetch) and fetchable broker pages for a figure next to the typed street number and suite; a range or two different figures never count; no model reaches the number. Ranks below a caller/tech-stated size, above the DBPR license seats and the type default; draft stays yellow with the link. Off unless exactly 'true', read at call time via lookupListingSizeLive(); off = no search, no fetch, byte-identical ladder. Kill switch: unset.)
 *   GATE_LOOKUP_ADDRESS_STATUS=true (address-match PR 4: the admin estimate tool's property lookup shows one address status line from Google Address Validation, apart from the county roll's own answer: Address confirmed / Building confirmed, unit missing / Address needs confirmation / Outside the service area / Validation unavailable, with Google's business or residential classification. No scope effect: no measurement, flag, cache row or price changes. One validation call per address per 24 h, 4 s cap, fail-open to unavailable; needs ADDRESS_VALIDATION_ENABLED. Off unless exactly 'true', read at call time via lookupAddressStatusLive(); off = no call and a byte-identical response. Kill switch: unset.)
 *   GATE_LOOKUP_BUSINESS_IDENTITY=true (address-match PR 5: the admin estimate lookup and the estimator engine ask Google Places which operating business sits at the street number and read its type and tenant count, so a storefront with its own street number inside a plaza parcel is no longer priced off the whole building or a satellite guess. Needs GATE_COMMERCIAL_SUITE_SIZING and only runs for the opted-in admin lookup and engine, never a public route. A matched business with part-building evidence is one suite; one with none of that is scope_unresolved, no price until the CSR answers "just your space or the whole building?". Deterministic, no AI reaches a size or price. Off unless exactly 'true', read at call time via lookupBusinessIdentityLive(); off = no Places call and byte-identical output. Kill switch: unset.)
 *   GATE_LOOKUP_PERMIT_FACTS=true (address-match round 2 / R2-B: the property lookup reads the home's own Manatee building permit facts (conditioned and under-roof square footage, stories; collected by GATE_PERMIT_DETAIL_SYNC into construction_permit_records) when the county roll has no building for the address, and the admin estimate tool and the estimator engine prefill home sq ft from them as a sourced estimate above the plat median, always flagged for confirmation and never as a measurement. Off unless exactly 'true', read at call time via lookupPermitFactsLive(); off = no permit read, byte-identical lookup, profile and draft. Kill switch: unset.)
 *   GATE_LLM_COST_TRACKING=true (estimated AI spend: a weekly pull of OpenRouter's public per-token prices into llm_model_prices (never hand-typed), estimated cost per lane on the Agents hub Control center from the call ledger's tokens (needs GATE_LLM_CALL_LEDGER for rows to exist), and a daily 7:40 AM ET check that raises ONE admin item when a lane's spend yesterday is at least LLM_COST_ALERT_MIN_USD (default 5) and LLM_COST_ALERT_MULTIPLIER (default 3) times its average day over the week before; services/llm-cost.js; internal only, no customer sends; ships DARK, read at call time via llmCostTrackingLive(); unset = off, the hub shows no cost and nothing is fetched)
 *   GATE_TYPED_DECISIONS=true (typed yes/no decisions from TypeSafe Jev, pinned model ROUTES.typedDecision; services/typed-decisions/jev.js askPackage answers a registered decision package or returns {ok:false, reason:'gate_off'}; shadow/evidence only, no customer sends; ships DARK, read at call time via typedDecisionsLive(); unset = off)
 *   GATE_CALL_INCIDENTS=true (correction loop for calls: the nightly 04:10 ET job turns each self-audit field disagreement into an ai_incidents row, confirmed only when a second model on the other provider from the auditor's, reading the call blind, reaches the auditor's answer and both readers' excerpts are in the transcript (unknown auditor provider or a truncated call stays a lead); Sunday 04:50 fix proposals for calls; services/call-incidents.js. Adds about one fast-tier OpenAI call per finding; shadow data only, no customer sends; honoured only while GATE_CALL_SELF_AUDIT is on; ships DARK, read at call time via callIncidentsLive(); unset = off)
 *   GATE_CALL_SOUND_CHECK=true (owner 2026-11-25 "both", the sound check on every new call: every 5 minutes the portal sends the recording of each newly processed call (20 seconds to 30 minutes long, at most 48 hours old) to Gemini 4 Neon. The model LISTENS and notes the caller's mood at the start and at the end, whether the caller was upset, how many times staff talked over the caller, whether staff sounded rushed, and any risky claim staff made (safety, organic or natural, a guarantee, a promised result, a price, what a service includes, licensing). Notes only, saved on the call (call_log.metadata.sound_check): no bell, no text, nothing a customer sees. It has a gate because each listen is a paid Gemini API call, an estimated 1 to 4 cents a call. The job stops for the ET day at $0.83, the top of the range the owner approved ($0.33 to $0.83 a day, $10 to $25 a month). A call gets one attempt: a failed listen is not tried again. The job makes no call when the model has no price row. A call flagged for card data and a call on an internal test line are never sent. Strict `=== 'true'`, read at run time by server/services/call-sound-check.js via callSoundCheckLive(); dark by default; off (kill: unset) = no download, no model call, no write.)
 *   GATE_VISIT_ACCESS_FLAGS=shadow|on (visit access and safety flags: the hourly :34 sweep 05:34 to 19:34 ET puts visit_access.v1, six yes/no reads, to the typed-decision providers for today's and tomorrow's open visits and records the answers in decision_reviews under subject_type scheduled_services; services/typed-decisions/visit-access-shadow.js; codes never leave: the state says only whether codes are on file and every text is redacted; shadow = the sweep only, nothing is shown to a technician; on = the same sweep AND the technician's Visit Brief shows the flags with a Right / Wrong tap stored as one row in visit_access_verdicts (services/visit-access-flags.js; review rows and labels untouched; cards read the providers' current answers kept on visit_access_states.answers, and evidence counts only for the customer in visit_access_states.customer_id, the visit's current one); the tap writes no visit and sends nothing, except the tap that creates a Right on a dog flag with no pets on file saves one pet_details line; honoured only while GATE_TYPED_DECISIONS is live; ships DARK, read at call time via visitAccessSweepLive() and visitAccessCardsLive(); unset or any other value = off)
 *   GATE_TYPED_DECISIONS_CLEF=true (the same decision packages put to Cloudflare Clef on Workers AI as a second provider, ROUTES.typedDecisionClef, model MODEL_CLOUDFLARE_CLEF default clef-flash; askPackage(..., { provider: 'cloudflare' }); honoured only while GATE_TYPED_DECISIONS is live; shadow/evidence only, no customer sends; ships DARK, read at call time via typedDecisionsClefLive(); unset = off)
 *   GATE_PREPAY_MINT_PRICE_HOLD=shadow|true (stamp-time price check for every annual prepay, not only a /secure pick: a new term records each covered visit's price when it is created (activity_log annual_prepay_mint_visit_prices); `true` = a visit whose price changed since then is not stamped as covered, bills normally and raises the existing 'repriced visit left uncovered' office alert; `shadow` = the price is recorded and a would-hold is only logged. Termite annual plans are left out. Off = byte-identical to today: nothing recorded, nothing read. Canonical CALL-TIME reader prepayMintPriceHoldMode(). Kill switch: unset.)
 *   GATE_PHOTO_PRIVACY=shadow (photo privacy check, Clef second wave idea 3: each technician social post's photo is put to Cloudflare Clef as photo_privacy.v1 (face, person, readable address text, license plate, child, pet) AFTER the post is published and logged, and the answers land in decision_reviews for labeling; services/typed-decisions/photo-privacy-shadow.js. SHADOW ONLY: nothing is held, changed or shown to the technician; `shadow` is the only value honoured (anything else = off) and only while GATE_TYPED_DECISIONS_CLEF is live; ships DARK, read at call time via photoPrivacyMode(); unset = off)
 *   GATE_ASK_WAVES_JEV_CHECK=shadow|enforce (Ask Waves Jev second check: a model-written website chat reply is also put to Jev as ask_waves_safety.v1, two yes/no reads (a blanket safety claim, a re-entry or use time), beside the existing word list; services/typed-decisions/ask-waves-safety-check.js. `shadow` changes nothing a visitor sees and adds no wait: after the chat log writes the assistant row, both answers are recorded in decision_reviews (subject_type agent_messages); `enforce` also swaps a reply Jev flags for the reviewed safety copy the word list serves (waits at most 800 ms, any miss keeps the reply); reviewed copy and emergency turns are never asked; anything else = off; honoured only while GATE_TYPED_DECISIONS is live; ships DARK, read at call time via askWavesJevCheckMode(); unset = off)
 *   GATE_REPORT_PRODUCT_COPY=true (owner-approved 2026-09-28 wording page: three short customer-facing lines per applied product on the service report — "How it works", "Also labeled for", "Pets & kids" — matched to the applied catalog product by EPA registration number primarily, an explicit name-alias list otherwise; server/config/report-product-copy.js. Unmatched products get NO copy — fail closed, never guessed. Customer display, plus the "How it works" line as grounding for the AI report writer under GATE_REPORT_WRITER_RULES (owner "ok go" 2026-10-01: the writer explains why the work fits, never where it was applied). Off unless exactly 'true', read at call time via reportProductCopyGateOn() in report-product-copy.js; the gates-map entry below is for logGateStatus only)
 *   GATE_VAN_SCENE=true (the "look for this van" scene under the appointment header card and on the booking confirmation step; dev-open (every non-production NODE_ENV renders it regardless), prod dark; prod kill = unset)
 *   GATE_JOB_OFFERS=true (owner 2026-11-19, "build": the job offer flow. The owner opens an Offer form on a Recruiting application, reads the exact letter and presses Send; the applicant gets one text and one email with a private link, reads his personal terms plus the issued Technician Terms, then signs by typing his name, asks for another start date, or declines. It texts and emails applicants and adds a public /careers/offer/:token page, so it is gated. Off = every offer admin endpoint answers 404 { enabled: false }, every public offer endpoint answers the generic 404 before its rate limiter, and the Recruiting Offer button only changes the status label as before. Kill = unset; offers already sent stop opening)
 *   GATE_JOB_OFFER_REMINDER=true (owner 2026-11-19, "build": the one automatic message of the job offer flow. Two days after the owner sends an offer that is still open and unanswered, the applicant gets one reminder: an email, and a text when the applicant ticked "Text me about this offer" on the offer page. One per offer, tried once, between 9 AM and 6 PM Eastern. It texts and emails applicants with no press by the owner, so it is gated, and the owner flips it after he reads the words. It needs GATE_JOB_OFFERS on. Kill = unset: no pass runs)
 *   GATE_SLOT_TRAVEL_GAP=true (every customer-facing picker + commit gate requires modeled drive time + SLOT_TRAVEL_BUFFER_MINUTES (default 15) between consecutive stops; read at call time; unset = pure-overlap legacy)
 *   GATE_ESTIMATE_SERVICE_OPT_OUT=true (customer drops one recurring service line on a sent estimate; canonical engine re-price behind a dryRun preflight, no comms, no bell — STRICT opt-in in dev too)
 *   GATE_ESTIMATE_SERVICE_ADD=true (priced add-a-service on the opt-out rail — pest/lawn/mosquito join a sent estimate behind the same dryRun preflight; STRICT opt-in, needs the opt-out gate)
 *   GATE_ESTIMATE_LEAD_SERVICE_SEND=true (send-time lead-with-one-service: the second of exactly two recurring lines on a new customer's estimate is parked as a staff opt-out event before delivery; STRICT opt-in, needs opt-out + add)
 *   GATE_HERMES_WATCHDOG=true (external agent watchdog: GET /api/integrations/watchdog-worker/status serves the PII-free health snapshot to the hermes_watchdog key and the 23-min liveness cron writes an engineering fault row when the outside watchdog stops polling; off = 404 + cron no-op; kill = unset)
 *   GATE_IB_MERGE_CUSTOMERS=true (Intelligence Bar merge_customers: the confirmed duplicate-merge write is offered in admin tool lists and executes; off = the tool is not offered on either the legacy or the platform path and a forced call refuses; the admin duplicates-queue route is unaffected; kill = unset)
 *   GATE_IB_DELETE_CUSTOMER=true (Intelligence Bar delete_duplicate_customer, owner ruling 2026-10-07: an admin can ARCHIVE ONLY (soft-delete, nothing merged or moved, the other record untouched) ONE empty duplicate customer record - one that holds only the fields the unknown-caller stub creator writes, no linked rows, and that the duplicate queue lists as a confirmed same-identity duplicate of a record sharing its phone (a possible match, such as a different name, goes to merge_customers) - from a confirm card, through the customer page's own DELETE /api/admin/customers/:id handler; restorable via PATCH /api/admin/customers/:id/restore; never owner-direct; sends nothing to a customer. Strict opt-in: exactly 'true', read at call time via ibDeleteCustomerLive(). Ships DARK; off = the tool is not offered on either path and a forced call refuses; kill = unset)
 *   GATE_IB_OWNER_DIRECT=true (Intelligence Bar owner-direct mode, owner ruling 2026-10-01: for the owner login only (ibFullAccess) the bar takes the record it picks as the target with no target refusals, runs internal edits — lead/customer/property fields, statuses, notes, tech assignment, reschedule, stock — without a confirmation card, and answers in 1–3 lines; customer messages, money and bulk changes keep their one-tap card; every other login is unchanged; off = byte-identical to today; kill = unset)
 *   GATE_CALL_EARLY_SUMMARY=true (owner 2026-11-16 "ok build all, use haiku": when a call's live text stops, Claude Haiku 5.5 writes a 2-3 sentence summary of it into call_log.metadata.live_transcription.early_summary, and the Calls tab shows it until the recording pipeline's own summary lands; never writes call_summary, ai_extraction or commitments; one Haiku call per call; needs GATE_LIVE_CALL_TRANSCRIPTION; kill: unset)
 *   GATE_CALL_UNCLEAR_SERVICE_ASSESSMENT=true (call routing: a call with a confirmed on-the-hour time and a trusted address is no longer held only because the service is unclear — ambiguous_pest_or_service fails open so the Waves Assessment fallback books it; needs GATE_CALL_FAIL_OPEN_BOOKING; the office still gets the advisory card; off = byte-identical today)
 *   GATE_CALL_AGREED_ONE_TIME_JOB=true (call booker, owner 2026-11-22 "fix", then "make it an admin notification": a call on which staff priced ONE one-time job keeps the one-time service the V2 extraction named on the lead and the call record. The recurring-intent rule no longer turns the job into a plan visit because of a cadence word (the 2026-11-21 caller spoke of a monthly plan with another company and was booked Monthly Pest Control). When the rule would have changed the service, the AI books no visit and sends no text: the office gets ONE admin notification (Schedule, linked to the call) with the service, the agreed time, the price staff stated, the address, any Bill-To and any follow-up, and books the visit with its price. Inbound calls only. It changes what the AI books, so the flip is the owner's. Off: every call books as before; kill: unset)
 *   GATE_CALL_BUSINESS_WHOLE_BUILDING_NO_UNIT=true (call booker: a business address (Google addressUse.business) given with no unit is not held for the missing unit when the caller says they own/lease/occupy the WHOLE building; the extraction judges it and the code verifies the pinned caller quote; suite/unit/strip-mall wording keeps the hold)
 *   GATE_CALL_FIRST_NAME_ADVISORY=true (call booker: a new caller who gave a last name but no first name still becomes a customer and books; the missing first name files an advisory office card instead of holding the booking; strict opt-in, read at call time)
 *   GATE_TECH_DICTATION_UPLOAD=true (tech completion notes: when the browser has no SpeechRecognition — iOS home-screen PWA, Firefox — the mic records with MediaRecorder and POSTs the clip to /api/tech/services/:id/dictation for server transcription; off = today's behavior, mic hidden without SpeechRecognition)
 *   GATE_ESTIMATE_LAWN_CALENDAR=true ("Your program" block under the lawn price card — annual application count + four plain season rows behind a toggle; count from the scheduling catalog on /data; dev-open, prod dark)
 *   GATE_ESTIMATE_SUCCESS_REFERRAL=true (referral share card on accepted / just-accepted estimate screens + POST /:token/referral-link; enrolls on the tap only; dev-open, prod dark)
 *   GATE_ESTIMATE_PROMO_CODE=true (owner 2026-11-18: a "Have a promo code?" field on the customer estimate page + POST /:token/promo-code; a valid fixed-dollar code from admin Discounts is saved on the estimate and posts a one-time account credit when the estimate is accepted, counting one use; the estimate price never changes; dev-open, prod dark; off = no field, the route answers 404 and no accepted estimate posts a credit)
 *   GATE_PAY_PROMO_CODE=true (owner 2026-11-18: a "Have a promo code?" field on the invoice pay page + POST /api/pay/:token/promo-code; a valid fixed-dollar code from admin Discounts is saved on the invoice, and the payment setup that follows posts its one-time account credit, counts one use, applies that amount to the invoice and re-prices the payment; not offered on payer-billed or statement-billed invoices or ones that must save a payment method first; dev-open, prod dark; off = no field, the route answers 404 and no entered code is redeemed)
 *   GATE_PAY_PLAN_CHOICE=true (owner 2026-11-19: the first invoice of an accepted pay-per-application plan shows "pay this visit" or "prepay the year" on its pay page + POST /api/pay/:token/plan-choice; picking the year mints an unpaid annual prepay invoice and a pending term at the Schedule switch's own price, sends nothing and charges nothing; the first invoice stays payable and is closed only when the prepay is paid, with the billed visit counted as visit 1; strict opt-in in every environment; off = the page payload carries no planChoice and the POST 404s, while a prepay already minted still closes its first invoice when paid)
 *   GATE_ESTIMATE_REFERRAL_CODE=true (owner 2026-11-18: the estimate page's code field also takes a referrer's code, saved on the estimate as referral evidence; once the estimate is accepted and the customer is on a plan, the code's owner is confirmed as the referrer through the Queue's deferred-only confirm, so nothing is sent and both rewards wait for the first recurring service as for any referral; a card that confirm refuses waits in Referrals → Queue; dev-open, prod dark; off = the field takes no referral code and no typed code is confirmed)
 *   GATE_REFERRAL_STEP2=true (owner 2026-11-20, referral Step 2 PR 1a, member side: the member's account credit for a friend's first recurring service is a flat $25, and at most 10 member credits a calendar year (America/New_York). It posts at the same moment as today's credit, the friend's first performed recurring plan visit; the friend's credit is the referee_discount_cents setting (paid at that visit with the gate on; with the gate off only while require_service_completion is on, because an immediate conversion pays the promoter alone), and with the gate on the server-written lines (the friend's invitation email, the member's invitation email, share text and share email, via referral-step2.js) say it is an account credit after the first plan service (owner 2026-11-21). Flip day order: turn this on, then set the Referee Discount setting, and publish the new words of the website's referral page last; the stored referral texts (referral_nudge email, invite text) and the office composer's referral insert switch with this gate and read the live amount, so no portal text is edited by hand; going back is the reverse: the website page, the setting, then this gate (docs/gates-and-env.md). The numbers are the step2_* columns of referral_program_settings. Under the gate every referral conversion is deferred to the first paid service (the immediate promoter-balance payout is never used). Moves money into customer accounts, so the owner flips it (planned about Feb 1). Read via isEnabled('referralStep2') at boot, strict 'true', dark in every environment; off = the flat referrer_reward_cents credit at the friend's first recurring service, exactly as before. Kill: delete the variable.)
 *   GATE_REFERRAL_CREDIT_NOTICES=true (owner 2026-11-29 "ok do all your rec": at the next 9:00 AM ET after a referral credit posts on the friend's first recurring plan visit, sends (1) the referred friend one email (referral.referee_credit_earned, honoring notification_prefs.email_enabled) plus one free Waves app push/in-app bell with the live posted credit amount and a conditional automatic-credit instruction only when their switch is off, and (2) the referring member one free Waves app push/in-app bell alongside their existing 9:00 AM ET email (never names the friend; no early sign-up push; zero SMS; $0/mo extra). Read at call time via referralCreditNoticesLive(), strict 'true', dark in every environment; off = today's member 9:00 AM email only, zero extra queries or pushes. Kill = unset.)
 *   GATE_REFERRAL_FRIEND_PAGE=true (owner 2026-11-20 referral plan, part 4: a member's referral link /r/:code lands on the website's friend page /referrer/ instead of the homepage, and only while the live Step 2 friend credit equals the amount that page states ($50) and the code has a live owner; otherwise the homepage, as today. Own gate: the link switches after the website page is live, and switches back without a change to the money rules. No message, no money. Dark in every environment)
 *   GATE_ADS_NEGATIVES=true (owner plan A 2026-11-02: the owner's negative word list goes to Google Ads as phrase negatives on every linked campaign, each ads-advisor word arrives as one bell row with Add and Decline (3 a day at most), and every block can be undone on the Ads page; sends nothing to a customer and moves no money, but changes where the ads can show. Read at call time via adsNegativesLive(), strict 'true', dark by default; off = the /negatives routes answer 404, the bell rows serve no buttons, the advisor writes no rows, the 6 AM sync skips the step and no Google write runs.)
 *   GATE_GOOGLE_ADS_CONVERSION_ADJUSTMENTS=true (live Google Ads ConversionAdjustmentUploadService uploads for offline conversion RETRACTION on cancelled/refunded jobs and RESTATEMENT on one-time to recurring WaveGuard LTV upgrades; named instant kill switch for mutating Google Ads conversion data; strict 'true', read at call time via isGoogleAdsConversionAdjustmentsLive(), dark by default; off = dry-run preview returns the exact adjustment payload without calling Google Ads. Kill = unset.)
 *   GATE_ADS_HEALTH_ALERTS=shadow|true (owner 2026-11-05, "ALERT", after the Ad health card: every 2 hours one standing Leads bell for a person while an enabled Google Ads campaign cannot serve (Google's primary status Not eligible or Misconfigured, for a reason nobody chose: a pause or a date never counts) or an enabled ad in an enabled ad group of an enabled campaign is disapproved; it rings when a campaign or ad joins the set and closes itself at zero; plus one engineering row in Claude's queue while a live Google or Meta conversion upload failed on a try in the last 48 hours or Google's upload check reads Needs attention, retired at the first clean check. `shadow` = the same reads and one audit_log row (ads_health_alert.shadow) when the problems change, no alert; `true` = raise and close. Anything else = off: no query. Reads Google only; changes no ad or budget; sends nothing to a customer. Read at call time via adsHealthAlertsMode(). See services/ads/ads-health-alerts.js.)
 *   GATE_LSA_LEAD_FEEDBACK=off|shadow|live (owner 2026-12-03, "build": deterministic Google Local Services Ads lead-quality feedback via LocalServicesLeadService.ProvideLeadFeedback inside server/services/ads/google-lsa-feedback.js, called from the hourly google-lsa-leads sync. `shadow` records booked-customer, 30-day duplicate, and explicit out-of-area geo-mismatch decisions in `lsa_lead_feedback` with zero Google Ads writes; `live` also submits decided ratings to Google (positive wins, 2h/24h/72h settle windows, max 5/run & 20/day, fresh `lead_feedback_submitted` read before each send, stop on first API error). `off`/unset = no queries, no writes, no API calls. Read at call time via lsaLeadFeedbackMode(). Kill = unset.)
 *   GATE_ESTIMATE_APPROVE_PREFERRED_TIME=true (owner 2026-11-23 "do all": under the time picker on a standard recurring estimate, a customer who cannot use any offered time can send a first-visit request: preferred days (Mon to Sat), morning, afternoon or either, and an optional note. It is a request, NOT an acceptance, and it is stateless: the estimate row is not written at all, no visit, invoice, card step, price change or customer text or email is made, and the only effect is ONE office bell (Schedule - book the first visit, with the days, the masked note and the estimate's expiry date), deduped open-only per estimate; the office books it with the existing accept-on-book from the estimate. Adds POST /api/estimates/:token/first-visit-request and estimate.acceptance.preferredTime ({ offered: true }) on GET /:token/data. The settle pass closes the bell once the estimate is no longer open. Read at call time via estimateApprovePreferredTimeLive(), strict `true`, dark by default; off = byte-identical estimate page and routes. Named risk: a request the office misses leaves the customer waiting; kill = unset.)
 *   GATE_ESTIMATE_SOFT_EXIT=true (customer soft exit on a sent estimate: reason-tagged decline, still-deciding signal, change request → service_requests row + admin bell; no customer comms; dev-open, prod dark)
 *   GATE_PREPAY_CARD_AND_CHARGE=true (annual-prepay accepts require the card-on-file capture like per-application AND auto-charge the prepay invoice at accept — read directly in server/services/recurring-card-on-file.js, same style as RECURRING_CARD_ON_FILE.
 *     ⚠ PREREQUISITES: this gate is INERT unless RECURRING_CARD_ON_FILE=true
 *     AND GATE_AUTO_APPLY_ACCOUNT_CREDIT=true are BOTH also set — the prod
 *     default for the credit gate is false (see autoApplyAccountCredit
 *     below), so flipping only this gate silently keeps the legacy
 *     invoice-and-pay-link behavior. isPrepayCardAndChargeEnabled() enforces
 *     the conjunction; the flip checklist is all three vars.)
 *   GATE_PAY_AFTER_FIRST_VISIT=true (owner ruling 2026-09-30, "customers should save card, and then pay after first visit, throughout": the estimate page tells a customer on the card-on-file rail that nothing is charged today and the setup + first application are billed at the first visit — that is what the rail already does for the pay-per-application self-pay accept (card saved at accept, invoice attached to the first visit with no pay link, charged at completion). Customers OUTSIDE the rail (plan members, payer-billed, invoice-mode, commercial manual billing, one-time) and the setup-only shape keep today's wording. Needs RECURRING_CARD_ON_FILE. Moves NO money and sends NO message by itself; the setup-only and annual-prepay accepts are NOT changed by this gate (see estimate-public.js accept notes). Read at call time via payAfterFirstVisitLive(); strict 'true', dark in every environment. Off = byte-identical to today.)
 *   GATE_PAF_EXISTING_CUSTOMERS / GATE_PAF_SETUP_FEE / GATE_PAF_PREPAY / GATE_PAF_TERMITE =true (per-item rollout switches for the pay-after-first-visit program, owner ruling 2026-09-30; each is live only when BOTH GATE_PAY_AFTER_FIRST_VISIT and its own var are exactly 'true': existing customers adding a service, the monthly-tier setup fee, annual prepay charged after the first visit, termite annual charged after installation. Read at call time via pafExistingCustomersLive() / pafSetupFeeLive() / pafPrepayLive() / pafTermiteLive(); dark in every environment. Plumbing only until each item's own PR lands: reading them moves NO money and sends NO message. GATE_PAF_EXISTING_CUSTOMERS is live as of PR-B: an eligible existing customer (per-application / per-visit lane; NOT monthly-membership or annual-prepay lane) adding a service stops being exempt from the card rail in resolveRecurringCardPolicyForEstimate — card saved or already on file, invoice attached to the first visit, no pay link at accept, charged after the visit; a paused Auto Pay customer keeps the card but is never un-paused or auto-charged, and gets the normal pay link after the visit. GATE_PAF_SETUP_FEE is now consumed (PR-C): on the card rail, a monthly-tier (setup-only) accept stamps the WaveGuard setup fee on the first visit's series parent (scheduled_services.pending_setup_fee) instead of minting a payable unattached invoice, the first PERFORMED completion bills it on the visit's own invoice (one charge), and the estimate page / accept notification say so. GATE_PAF_PREPAY is consumed server-side (PR-D): an in-lane annual prepay accept still quotes and binds the exact cents and method, but the quote names the after_visit_prepay authorization and the resubmit must attest it; nothing is charged and no pay link is sent at approval. The durable charge job waits as 'awaiting_first_visit' (estimate_data.prepayAutoChargeJob.deferred_to_first_visit), the plan's visits are held (never billed per visit) while the term is payment_pending, the 15-minute prepay sweep releases the job after the first PERFORMED visit and charges the bound method for the acknowledged total or less (never more), a decline sends the pay link plus one office alert and keeps later visits held, no performed visit in 14 days raises one office alert, and a year voided or cancelled before any visit charges nothing. PR-E: /data recurringCardPolicy.prepayAfterFirstVisit drives the React page's after-visit wording, the capture/confirm consent text and the attestation.)
 *   GATE_ANNUAL_PREPAY_ADDON_BILLING=true (completing an annual-prepay-covered visit with no invoice at all and clearly priced add-ons bills them as their own invoice with the pay link and the unpaid completion text; any invoice already on the visit — never collected by the completion — an issued invoice missing an add-on, or an unclear amount — a visit-wide discount, an add-on awaiting its price — gets one office alert instead, ADMIN-BUG-R13, owner ruling 2026-09-26; read at call time and frozen on the service record at the first gate-on pass; dark = today's behavior: the covered visit bills nothing for its add-ons and an office invoice carrying them is voided)
 *
 *   GATE_LAWN_PROPERTY_HISTORY=true (property-scoped confirmed lawn history, one installed row per visit, report-date/reset windows and confirm-time baseline; dark in dev AND prod; consumers read at call time)
 *   GATE_LAWN_COMPLETION_DEFAULTS=true (appointment-plan completion defaults; requires GATE_LAWN_PROPERTY_HISTORY; opt-in in every environment)
 *   GATE_PROPERTY_SERVICE_AREAS=true (reviewed property areas for beds, lawn and mosquito; draft visit coverage and product-area prefills; opt-in in every environment)
 *   GATE_LAWN_ACTUALS_LEDGER=true (lawn actuals ledger for EVERY lawn visit — one-time, commercial and incomplete-with-products included, no protocol attribution invented; off = WaveGuard-only writer, byte-identical; read at call time)
 *   GATE_LAWN_DELIVERY_RECOVERY=true (resume a confirmed lawn visit's interrupted customer delivery; FAILS CLOSED everywhere — off = the sweep shadow-logs candidates and sends nothing)
 *   GATE_LAWN_WATERING_RULE=true (lawn report watering instruction: frozen per-product watering rules drive the aftercare writer, the top-of-report banner payload and the weekly-plan "not before" overlay; sets evidenceSource product_instruction so the existing verdict table finally resolves hold / credit; ships DARK, read at call time via lawnWateringRuleLive(); off = byte-identical report payload)
 *   GATE_LAWN_WATERING_FORECAST=true (lawn watering banner forecast + rain close-out, needs GATE_LAWN_WATERING_RULE: at completion a water-in instruction whose property forecast says at least the water-in amount of rain falls inside its window freezes ONE conditional sentence (instruction.forecast, in INCHES, never a probability) that the LIVE web banner shows beside the unchanged lines; on the live view only, radar-measured (MRMS) rain on whole days inside the window that reaches the water-in amount closes the banner with a measured-inches line. Holds never get either. The PDF, email, watering text, hero and assistant never change; ships DARK, read at call time via lawnWateringForecastLive(); off = byte-identical payload)
 *   GATE_LAWN_WATERING_TEXT_FORECAST=true (lawn watering forecast from two sources, needs GATE_LAWN_WATERING_FORECAST: the water-in rain sentence is frozen only when Open-Meteo's amount AND an NWS hourly "rain likely" hour agree in the window; a timed hold then a water-in gets the sentence for rain after the hold ends; the watering text carries the frozen sentence. Off = today: Open-Meteo alone, plain water-in only, live banner only)
 *   GATE_LAWN_WATERING_TEXT_HOURS=true (owner 2026-12-03, "fix all" Option 1A, superseding 2026-11-15 evening window: the short lawn watering text after a visit names the lawful morning watering window instead of the clock deadline — "Sat morning between 12:01 and 4 AM" under SWFWMD Modified Phase III, switching automatically to "Sat morning at 6 AM" when county rules allow 06:00 through max(10:00, 06:00 + prescribed cycle) or carry no hour restriction. Never recommends evening 8 PM to midnight watering, and keeps every hold/drying, long-window and no-change sentence unchanged. The window is the first ET morning window inside [max(holdUntil || completedAt, nowMs), waterInBy] within 5 calendar days of completion that fits the prescribed cycle duration, classified by lawn-watering-time-line.js afterVisitMorningWindowKind (which requires positive maxDaysPerWeek and fails closed on malformed allowedHours); a same-day deadline with no morning window, a zero-day policy, a prescribed cycle that overruns the verified window, a visit stamped at another address, a text carrying the rain sentence, a text that would pass 2 segments, or any failed/missing policy lookup keeps the "by <deadline>" wording and still sends. Customer text, so strict `=== 'true'`, read at call time via lawnWateringTextHoursLive(); needs GATE_LAWN_WATERING_SMS and GATE_LAWN_WATERING_RULE. Off = no extra reads and byte-identical legacy texts. Kill = unset.)
 *   GATE_LAWN_WATERING_TEXT_VOICE=true (owner 2026-12-04, "ok good", Fable advised: natural deterministic tech-voice lawn watering text opening with "Hey, it's <TechFirst> with Waves." from the completing technician (fallback "Hey, it's Waves.") and placing the condition-only re-entry line FIRST ("Keep people and pets off the lawn until it's dry." / "Keep people and pets off the lawn until it's watered in and dry.") from verified frozenReentryForRecord (never weaker than the report, honors reentryAdjusted, never "safe" or fixed minutes, fails closed on unknown/default), followed by natural watering steps using saved portal minutes/inches and lawful morning hours (including after a rain checkpoint when one fits). Strictly GSM-7 ASCII within 2 segments with safety-preserving priority trim (never drops hold or keep-off; falls back to legacy short text on unknown shapes). Customer text, so strict `=== 'true'`, read at call time via lawnWateringTextVoiceLive(); needs GATE_LAWN_WATERING_SMS and GATE_LAWN_WATERING_RULE. Off = no extra reads and byte-identical legacy texts. Kill = unset.)
 *   GATE_MANUAL_ACCEPT_CONSUMER_NOTICE_SEND=true (owner 2026-10-26, Rule 5E-14.105(1), F.A.C.: after the office's Mark accepted (or the Intelligence Bar accept) commits on an estimate with a termite line, and the customer has no signed FDACS-13692 on file, the consumer_notice.fdacs_13692 Document Request is issued (or the open one reused) and its signing link is sent by email and text through the Document Requests delivery; a failure rings the office bell. Read at call time via manualAcceptConsumerNoticeSendLive(), strict 1/true/on, dark by default; off = Mark accepted sends nothing new.)
 *   GATE_MANUAL_ACCEPT_CONSUMER_NOTICE_RECONCILE=true (daily catch-up for the Mark accepted consumer notice send, needs GATE_MANUAL_ACCEPT_CONSUMER_NOTICE_SEND: the send runs detached after the accept commits, so a restart in between loses it with no bell. The 6:10 AM ET document run re-runs the same send for an office accept from the last 21 days (none before the send went live on 2026-10-26) when no email or text of a 13692 Document Request went out since the accept and the office got no bell for it. Read at call time via manualAcceptConsumerNoticeReconcileLive(), strict 1/true/on, dark by default; off = no catch-up.)
 *   GATE_LAWN_COVERAGE_HIDE_DEFAULT_ZONES=true (lawn report: no Lawn Coverage section when the visit's coverage zones were only the schematic defaults (no technician-marked zone) AT COMPLETION; owner 2026-10-06; the verdict is frozen once at completion by the lawn write gate into service_records.structured_notes.lawnCoverageVerdict { v: 1, defaultsOnly, frozenAt }, first writer wins, only while the gate is live and the zone / geometry reads succeeded; a render and the PDF key (':covhide=1' only for a frozen defaultsOnly true) read that frozen value and never the live zone rows; a visit with no frozen verdict, such as an older visit, renders exactly as with the gate off; ships DARK, read at call time via lawnCoverageHideDefaultZonesLive(); off = byte-identical payload)
 *   GATE_LAWN_PROGRAM_DETAIL=true (lawn report: under the v13 month sentence, the month's "Why now" line from lawn-program-line.js PROGRAM_DETAIL_V13: seasonal facts and the step by category, no product names, rates, watering advice or outcome timing; strict 'true' only; owner 2026-10-06; ships DARK, read at call time via lawnProgramDetailLive(); off = byte-identical payload)
 *   GATE_LAWN_VISIT_MEMORY=true (lawn report treatment memory: freezes this visit's "what we applied / what we said we would watch" entry into service_records.structured_notes.lawnVisitMemory[assessmentId], first writer wins, no migration, and attaches reportV2.sinceLast built from the PRIOR visit's frozen entry (same property, strictly earlier date); data only, no customer render yet (the progress engine and copy writer read it later); ships DARK, read at call time via lawnVisitMemoryLive(); off = no reads, no writes, byte-identical report payload; the same gate builds the server-internal progress block, in-process only and never in the payload)
 *   GATE_LAWN_RAINFAST_WATCH=true (lawn rainfast breach watch, P31, needs GATE_LAWN_VISIT_MEMORY: on the LIVE web view only, once a product's stated rainfast interval (products_catalog.rainfast_minutes; no interval = never judged) has ended plus an hour, the property's hourly weather-model rain (Open-Meteo, past hours; not a gauge) is read for the whole hours inside [completion, completion + interval]; a total of at least 0.25 inch records ONE retreatCheck item on the frozen visit memory (first writer wins, compare-and-set, never creates an entry) and adds ONE fixed sentence to the lead's Watching line; any missing hour, failed fetch or missing completion time = no item and no sentence; the PDF, static builds, SMS and email never change; sends nothing to a customer; ships DARK, read at call time via lawnRainfastWatchLive(); off = byte-identical payload, no fetch, no write)
 *   GATE_LAWN_DIAGNOSTIC_EVIDENCE=true (prospect lawn report "why we think so": GET /api/public/lawn-diagnostic/:token adds a `basis` line ("Based on 4 photos.", plus a fixed note when photo quality limited the read) and, per finding, `evidence` { why, certainty, confirm }: what the condition looks like, how sure the read is, and the on-site check that would settle it. Every string is fixed copy in lawn-diagnostic-evidence.js selected by the finding's allowlisted condition label and clamped confidence; the stored observed_evidence / inferred_context / confirmation_step free text is still never published. One extra read (a photo count) per report view while live. The lawn-assessment teaser is unchanged. Ships DARK, read at call time via lawnDiagnosticEvidenceLive(); off = byte-identical payload and page)
 *   GATE_LAWN_SHOT_LIST=true (lawn visit photo shot list, lawn report rebuild P18: the admin Schedule lawn photo step shows eight named shots (front, back, side, canopy close-up, blade and crown, hot edge, shadiest turf, problem area) each with a one-line instruction, accepts up to 8 photos instead of 3, tags every photo with its shot key as the recorded zone, and shows a soft hint when the 4-photo minimum (front, back or side, close-up, blade and crown) is not covered yet; NOTHING blocks the technician (owner: lawn visits are quick jobs). Server side: POST /admin/lawn-assessment/assess accepts the eight shot keys and up to 8 photos (one per shot, two problem-area photos), the legacy per-photo merge weights area scores by shot (detail shots count for nothing), the report's lead photo prefers the front shot, the report payload carries up to 8 photos with a zoneLabel each and its cache signature moves with the gate. The client learns the state from GET /admin/lawn-assessment/service/:id (`shotListEnabled`). Needs no migration. Ships DARK, read at call time via gateEnvValue('GATE_LAWN_SHOT_LIST'); off = byte-identical request contract, UI, report payload and PDF)
 *   GATE_LAWN_REPORT_PHOTO_SET=true (lawn report rebuild P23: for a lawn visit captured under the photo shot list (the `photoVocabulary: 'shot_list_v1'` marker stored beside the assessment photos), the customer report shows the visit's photos as a labeled set in shot order (Front yard, Back yard, Close-up and so on, fixed customer labels from shared/lawn-photo-shots.json) in place of the swipe-one-at-a-time strip (web) and the quality-ordered gallery (PDF); each photo URL is signed fresh on every view and never frozen. A visit with no marker keeps the strip it always had. Needs no migration. Ships DARK, read at call time via lawnReportPhotoSetLive(); off = byte-identical report payload and PDF)
 *   GATE_LAWN_SCORE_SCALE_V2=true (lawn score scale 2, owner 2026-10-24 lawn scoring review: the lawn visit assessment asks the model for the four scores the technician reviews as 0-100 ratings against written anchors (turf_density, weed_control, color_health, condition) under its own prompt versions (any lawn-visit-v1 variant plus -scale2), instead of scale 1's weed share of the lawn (stored as 100 minus it, so 95-99 on almost every lawn), color 1-10 x10 and a severity-word map for Condition; the severity words are still asked and stored; the server stores the ratings as read (weed_suppression = weed_control, color_health as read, stress_damage = condition, no season multiplier; fungus_control and thatch_level still come from the severity words; a Condition the AI cannot rate stays unknown until the technician enters it) and stamps lawn_assessments.score_scale = 2 on every scale-2 read, a failed one included; property history (lawn-assessment-history.js sameScoreScale) holds one score scale, the current visit's, else a scale the caller names, else the newest row's, so everything that compares visits (the report's since-last lines, prior-visit score line, before/after and trend chart, the paired recheck and treatment memory, baseline, property score, lawn health signal, portal lawn card and the technician's Last visit row, which follows the visit's own read) starts fresh at the first scale-2 visit, like a baseline reset, and so do the treatment-outcome deltas, the ROI improvement buckets, the neighbor benchmarks (one segment per scale) and the assistant's lawn health tool; the treatment guide's weed card reads a scale-2 row's rating, never a share of the lawn. Old rows are never rewritten. No customer message. Needs GATE_LAWN_VISIT_ASSESSMENT and GATE_LAWN_PROPERTY_HISTORY also on (the reader reports off without either). Migration: lawn_assessments.score_scale (nullable smallint; NULL = scale 1). Ships DARK, read at call time via lawnScoreScaleV2Live(); off = byte-identical prompt, schema, stored run and scores)
 *   GATE_LAWN_TECH_PARAGRAPH=true (lawn report "From your technician" paragraph, owner 2026-10-05; FIXED SENTENCES since 2026-10-06: every word comes from the owner-approved LAWN_SENTENCES in lawn-tech-paragraph.js ("Our technician saw {condition} in the {place}.", "There may be early signs of {label}; we will keep an eye on it.", "Today we applied {products}."); at most ONE model call per lawn visit extracts closed-list conditions and places with the technician's exact words and a seenToday judgment, and code keeps an item only when the quote is word for word in one note sentence naming the condition (the model judges, the code verifies, no word lists); the entry { text, slots, v: 2 } freezes first-writer-wins in structured_notes.lawnTechParagraph[assessmentId], is re-checked against its slots at read time and rides reportV2.lead.techParagraph on the web report and the PDF; lane lawn_tech_paragraph on TEXT_POLICIES.report; lawn only; read at call time via lawnTechParagraphLive(); off = no model call, byte-identical payload, PDF and PDF cache key)
 *   GATE_SITEONE_PROGRAMS_CHECK=true (owner 2026-10-26: on the 1st of each month at 9:00 AM ET the portal signs in to siteone.com with the order bot's stored login, reads SiteOne's Early Order Programs, promotions and Partners points, compares them with last month's list and posts one admin notification for new programs, programs ending within 30 days and points expiring within 60 days. Read-only on SiteOne: never adds to the cart, never changes the account, never orders. Strict opt-in via gateEnvValue, read at call time by server/services/procurement/siteone-programs-check.js; dark by default; off = nothing runs. Sends nothing to a customer.)
 *   GATE_SITEONE_DEAL_AI_END_DATE=true (owner 2026-11-19 "B" on the SiteOne Deal End Dates scope page: the Monday 8:00 AM SiteOne deals bell asks Claude Haiku 5.5 for each deal email's end date and shows it with the email's own words, for example: ends Apr 30 ("Offers valid March 1 – April 30, 2026."). The code keeps an answer only when those words are in the email and name that day (the end of a range, not its start). It has a gate because each read is a paid API call: about 2 deal emails a month cost under 1 cent; the cap (20 reads, one Monday run a week) is about $0.04 a week, $0.17 a month. Strict `=== 'true'`, read at run time by server/services/procurement/siteone-deals-digest.js via siteOneDealAiEndDateLive(); dark by default; off (kill: unset) = no model call, and each line keeps the date-pattern deadline it shows today.)
 *   GATE_MOSQUITO_MISTING=true (automatic mosquito misting system pricer: install price by tier, nozzle and riser overage, a $59 monthly plan and per-fill refill rates; the estimate engine accepts services.mosquitoMisting, the legacy mapper emits the plan line and a one-time install item, and the public price ranges list two rows; the line is not a WaveGuard tier service and takes no percent discount; draft prices, dealer cost unknown; also gates the misting system records (owner 2026-10-30): an admin-only Misting system panel on Customer 360 for the install calibration (spray-rate math checked against the label's daily limit) and the tank refill log, via /api/admin/misting-records, which answer 404 and render no panel when off; and the customer app's Home card, GET /api/misting-system (off = `{ system: null }` with no read); strict opt-in via gateEnvValue, read at CALL time via mosquitoMistingLive(); ships DARK, off = the key is ignored and every estimate is byte-identical)
 *   GATE_DEAD_ANIMAL_REMOVAL=true (owner 2026-10-26: the one-time Dead Rodent Removal & Odor Treatment line in the estimate engine: services.deadAnimalRemoval = { tier: reachable | attic | in_wall }, fixed tier prices, in_wall is a custom quote. NEW QUOTES ONLY: off = the estimator hides the choice and the engine refuses the input with a 400 failClosed error (DEAD_ANIMAL_REMOVAL_GATED); an estimate already saved with the line stays a normal estimate. Strict opt-in via gateEnvValue, read at CALL time via deadAnimalRemovalLive(); dark by default. Sends nothing to a customer.)
 *   GATE_LAWN_VISIT_SUMMARY_V2=true (PROTOTYPE ONLY: lawn report Visit Summary, FIXED SENTENCES, NO MODEL (owner 2026-10-07). The gate controls ONLY the freeze at completion: at completion code writes up to 5 sentences from the visit's structured facts, every word from closed phrase tables (the product CATEGORIES applied, never names or rates; the report's area reads with strong and healthy kept distinct; technician-kept PHOTO findings (the report's photo-finding selector; added details never count) by their own symptom label, hedged when the read is low or unknown confidence or undeterminable from the photos, and only while the report's own card for that topic shows a concern; one fixed results sentence and the next-visit topics, for a recurring plan visit with a scheduled next visit at this property only). There is NO watering sentence (the report's watering banner owns it). The technician note, the v13 program line, the headline and rain are not inputs. The frozen entry is { text, slots } in structured_notes.lawnVisitSummary[assessmentId], first writer wins. A RENDER shows any whole frozen summary whatever the gate says (it depends only on the record, so every pod and browser agrees during a rollout): the text must equal what the current tables render from the slots and pass the screens, else the report keeps the generic customerRecap. It replaces the lawn report's Visit Summary text (summarySource 'lawn_visit_summary'); the completion SMS keeps the short customerRecap; lawn only; customer copy, so strict opt-in: exactly 'true' in every environment, read at call time via lawnVisitSummaryV2Live(). Ships DARK; off = no new summaries are frozen and nothing else changes (rollback = unset the variable: summaries already frozen stay, because they are true statements))
 *   GATE_LAWN_REPORT_COPY_FIXES=true (lawn report copy fixes, owner 2026-10-08/09, six customer-copy defects: (1) no active-ingredient or catalog product name in any lawn sentence: the "What we applied today" sentence (buildCategoryTreatmentSummary) and the "From your technician" products sentence name the product CATEGORY in the Visit Summary phrase table (lawn-visit-summary.js APPLIED_PHRASES: a feeding, weed control, insect control, disease protection, a pre-emergent weed barrier), the AI treatment narrative (which writes actives) is not used for a lawn report, names stay on the product cards; the tech paragraph and the v6 "what we applied" field FREEZE the category form only for visits frozen while this is live, and every older frozen entry still renders word for word; (2) the seasonal color lines (cross-season note under the before/after slider, the trend footnote and the shoulder/dormant season note) print only when the visit month is in the cool season the report's own seasonality module defines (lawn-seasonality.js getSeason: shoulder and dormant) AND the overall score did not rise against the prior visit or the comparison base; no known score = no line; (3) the score card "Weed Pressure" reads "Weed Cleanliness" (same Strong / Healthy / Watch / Needs attention words, same scale, so "Strong" cannot read as strong weeds); (4) a lawn report never prints the pest program's re-service footer sentence, its "Book a free re-service" link or the legacy pest re-service header; (5) the Water Gap and Mowing Height charts are not rendered (web and PDF, no heading left) when their newest point is more than 45 days before the visit date; (6) one fixed sentence under the water Target range names the source of the figure (the weather in your area for the week ending on the visit, the grass type when known, the time of year; or the usual seasonal need when no weather figure existed); no line when the target came from the area snapshot. The target NUMBER never changes. Lawn only (tree & shrub and pest payloads, renders and PDFs unchanged). No model call. Customer copy, so strict opt-in: exactly 'true', read at call time via lawnReportCopyFixesLive(). Ships DARK; off = byte-identical payload, render, PDF and PDF cache key)
 *   GATE_LAWN_REPORT_LAYOUT=true (lawn report layout, owner 2026-10-08/09, LIVE WEB VIEW only: the lawn report is ordered for a phone and trimmed, from data the report already carries. Order: done and the next lawn visit, one "Your part" card (the re-entry sentence the re-entry builder returns, timed or condition; the watering banner with its label mow hold, printed once; the lead's own homeowner step; or one fixed "nothing for you to do" sentence), what we did and why now, photos and findings, the score (collapsed), what to expect and when to call, water this week (with one fixed mowing-height sentence from the Mowing Height table's row for the lawn's grass; no row = no sentence), rate us, products (collapsed). Each fact prints once, and only when the block that carries it is on the page and says the same thing: a finding's next step loses only the sentences that are the watering banner's own, an applied sentence is left out of the technician paragraph or Visit Summary only when the lead's applied sentence says all of it, a Watching line that only repeats the findings is dropped, the lead's next-visit date is dropped only when Your plan prints that lawn visit. Hidden, not deleted: the Visit Timeline, the re-entry card (its sentence and pet advisory are in Your part), the Weather call block, Your documents, the standard lead card (split into the sections above). Fixed sentences only (shared/lawn-report-layout-copy.json), no model. A report with no lead is the standard page. The server adds payload key lawnLayout while live; the PDF, static and SMS renders, and the PDF cache key never change. Lawn only (tree & shrub and pest untouched). Customer copy, so strict opt-in: exactly 'true', read at call time via lawnReportLayoutLive(). Ships DARK; off = byte-identical payload, render, PDF and PDF cache key)
 *   GATE_LAWN_REPORT_POLISH=true (lawn report polish, owner 2026-10-09, three changes to the customer lawn report: (1) the Water card's THIRD state: a sprinkler schedule is on file (run minutes and/or watering days) but weekly inches are not and cannot honestly be derived (mixed head types, drip only, a missing piece, an implausible total): the Irrigation row prints what is on file in plain words ("45 min, Mondays"), the confidence line says weekly inches are not on file, no Total prints, and the call to action asks for the weekly inches; never "Not on file" when a schedule is on file. profileMissing stays true for every calculation (balance, status, weekly plan, Ask Waves, weekly email): only the card's presentation changes. A number is derived ONLY for exactly one turf head type (drip ignored) and then prints the portal's basis line; the derivation reads ONE rate table, the watering banner's (spray 15 min, rotor 40 min per quarter inch), from a constant the package exports. Consumers outside the lawn report (portal preview, weekly irrigation email, schedule-move guard, weekly plan) keep the package's own table and rules. (2) One label line per product card: at completion the decision is frozen with the lawn report facts (lawnReportFacts.labelLines, first writer wins; it freezes only while GATE_LAWN_REPORT_FACTS is also live, one helper lawnReportPolishFreezeLive(); the Water card and status card parts need no facts gate). (3) The longer-cycles line on the Water card: one fixed sentence advising fewer, longer runs on the allowed watering days, printed only for a schedule of 3 or more watering days on file (frozen at completion in lawnReportFacts.waterAdvice, same freeze condition), no new sod still establishing, no watering banner, weekly plan or after-visit watering note on the visit: a catalog precaution sentence whose parsed kind (until dry, or watered in and dry) is no stricter than the re-entry line's kind is dropped; a sentence the parser cannot read is kept; a record with no frozen decision renders as before. The status card's keep-off line no longer prints under a result that is not the condition sentence, and the layout's hero prints the lead's status headline instead of the walk-on rule that Your part states. Lawn only. Customer copy, so strict opt-in: exactly 'true', read at call time via lawnReportPolishLive(). The server adds payload key lawnPolish while live and the PDF key part ':polish=1'. Ships DARK; off = byte-identical payload, render, PDF and PDF cache key)
 *   GATE_LAWN_REPORT_STAGE1_FIXES=true (lawn report stage 1 fixes, owner 2026-10-09, five small fixes found on a real lawn report: (1) a spot insecticide row whose recorded target is a known pest (chinch bugs; armyworms and sod webworms read as caterpillars) changes the damage finding (a product target is not a sighting: only with a frozen technician or sure photo tie for the pest does it read "<Pest> damage in one area - treated today" with the Visit Summary's "Your technician found <pest> and treated that spot today."; with the target alone it reads "<Pest> spot treated today" with the product card's purpose sentence) and, when the spot area is recorded, "Applied <product> to about N sq ft." (the product category phrase instead of the name while GATE_LAWN_REPORT_COPY_FIXES is live); (2) "What to expect" prints a second line after the weed line, from sentences that already exist: the curative insecticide row when a spot insecticide was applied (none for a spot insecticide with no target or a preventive-locked product), else the fertilizer row, kept inside the existing word caps, for a visit whose copy freezes while this is live; (3) a frozen technician tip that asks the customer to add irrigation settings is left off the report when a sprinkler schedule is on file (needs GATE_LAWN_REPORT_POLISH for the runtime-only state); (4) the web page leaves out the "What we applied today" card only when it IS the Today's result sentence or that sentence plus the known targeting / surfactant clause; the PDF and the Visit Summary are unchanged; (5) the web hero leaves out the customer's email and phone; the PDF keeps every contact field. Lawn only. Customer copy, so strict opt-in: exactly 'true', read at call time via lawnReportStage1FixesLive(). The server adds payload key lawnStage1Fixes while live and the PDF key part ':s1=1'. Ships DARK; unsetting it is NOT fully byte-identical: a second "What to expect" line already frozen into a record's v6 copy keeps replaying, and its marker keeps PDF key part ':s1f=1' on that record; every other change reverts at once)
 *   GATE_LAWN_WATER_RAIN=true (lawn report "rain card", owner 2026-10-09: the Water This Week card is honest after rain. (1) The card STATUS counts each day's rain at most EVENT_DEPTH_MAX_INCHES (0.75 in, the package's per-event depth), summed over the card's 7 days; the Rain row still shows the measured total, the capped number is never shown, and with only a weekly total (no 7-day daily series) nothing is capped. No look-back beyond the 7 days; the Monday plan's carry is untouched. (2) New status "rain covered" (pill "Rain covered it"): the week's measured rain alone is at least the week's target, with or without a sprinkler schedule on file; one fixed sentence says to leave the sprinklers off until the grass shows the wilt signs, then run one full cycle on an allowed watering day. (3) The deficit and surplus card sentences are replaced (no result promise, no "add a few minutes to each run"; the amount per run stays fixed). (4) Once per rain-covered week, only when the property's rain sensor field is not true, one line about the Florida rain shutoff law. All of it is suppressed (today's card) when the visit carries a post-treatment hold or water-in instruction, new sod is still establishing, or the schedule is withheld after a move. Eligibility is decided once at completion and frozen with the report facts (lawnReportFacts.waterAdvice, version 2, first writer wins; it freezes only while GATE_LAWN_REPORT_FACTS is also live, one helper lawnWaterRainFreezeLive()); a record without it renders as today. Lawn only. Strict opt-in: exactly 'true', read at call time via lawnWaterRainLive(). Ships DARK; off = byte-identical payload, render, PDF and PDF cache key)
 *   GATE_LAWN_WATER_IN_RAIN=true (lawn report water-in after rain, owner 2026-10-09: a granular water-in banner counts the rain that fell since the visit. READ TIME ONLY, never frozen: on a replay of the frozen watering instruction (web /data and the PDF), when measured rain from completion to now (capped at the water-in deadline; Open-Meteo hourly, whole hours, a lower bound, the reader the rainfast watch uses) reaches the water-in amount, the banner state becomes "water_in_by_rain" and its lines become "Rain since your visit has watered today's treatment in." and "No extra sprinkler run is needed for it." (a hold line, if the visit had one, stays above them). The amount is parsed from the product's catalog precaution ("about 1/2 inch"), 0.5 inch when none is parseable. Before that, a pre-amount-only instruction that printed generic spray AND rotor minutes reads "...by Sat 9 AM: about 1/2 inch - around 30 minutes on spray heads or 80 on rotors." from the same rate table. The completion text is built from the frozen instruction and never changes. The PDF key gains ':wir=' only while the gate is live and the visit has a frozen water-in instruction. Strict opt-in: exactly 'true', read at call time via lawnWaterInRainLive(). Ships DARK; off = byte-identical payload, render, PDF and PDF cache key)
 *   GATE_WATERING_CATCHUP=true (weekly watering catch-up, owner 2026-11-06 "jobs 1-6": a lost Monday tick no longer loses the week. (1) The Monday 7:00 irrigation weekly email sweep gets catch-up ticks Monday 8:01, 9:01, 10:01 and 11:01 ET; each runs the sweep under the same 'irrigation-weekly-email' lock only when job_health shows no finished run this ET week, and skips a customer whose week email already went out before any weather call. The per customer-week send key blocks repeats; the noon plan cutoff is unchanged. (2) The property-alerts 10:05 run may deliver the weekly watering-plan push on Tuesday or Wednesday too, while the plan's week is current, only for a plan that cannot name a passed watering day (irrigation not permitted, or a policy that permits every day with enough days left); the ledger key irrigation_weekly_plan:<weekEnding> blocks a second push. Customer email and push timing, so strict opt-in: exactly 'true', read at call time via wateringCatchupLive(). Ships DARK; off = both jobs exactly as before (no catch-up runs, Monday-only push))
 *   GATE_TS_TECH_PARAGRAPH=true (tree & shrub report "From your technician" paragraph, owner 2026-10-05, go-ahead; FIXED SENTENCES: the AI picks facts and code writes every word. At completion at most ONE model call (lane ts_tech_paragraph on TEXT_POLICIES.report, only when the technician left a note) extracts up to 3 closed-list { condition, plant } ids from the note; code verifies each against the note (the model's seenToday judgment must be true and its quote must be the technician's exact words naming the condition; plant only when the quote names it) and renders only the sentences in the TS_SENTENCES constant, plus deterministic lines from the products applied, low-confidence and confirmed kept photo findings, and the technician's own Excellent/Good rating; none of the model's text is printed. The watch list, the last visit, the report headline and product ingredients are not inputs; palm-banned terms (Ganoderma, conk, lethal bronzing, fusarium, crown, spear leaf, newest fronds) can never render. The survivor freezes first-writer-wins in structured_notes.treeShrubTechParagraph[assessmentId] as { text, slots } (never regenerated at render; at read time the text must equal render(slots) under the current templates; a failed or slow call freezes the deterministic lines only) and rides reportV2.techParagraph on the web report and the PDF; REQUIRES GATE_TS_TECH_FINDINGS_COPY (the technician's hide / confirm / edit decisions must govern the report the paragraph sits in); tree & shrub only; customer copy, so strict opt-in: exactly 'true' in every environment, read at call time via tsTechParagraphLive(). Ships DARK; off = no model call, byte-identical payload, PDF and PDF cache key)
 *   GATE_LAWN_SPOT_RULES=true (lawn Fast Complete sheet weed-spot rules, owner 2026-10-08: the context's plannedProducts.weedMix groups the weed-spray add-ons the protocol rows tie together (the lead others name in gates.tankMixWith, its tank-mix members, and the replacement whose gates.trigger is celsius_annual_cap_reached) into ONE "Weed spots" entry; the lead is offered while the plan's own limit reader (v13VisitLimits) shows it under its yearly cap, the replacement in its place once it is at the cap, and neither once both are at the cap; the surfactant member is left out when the property's current air temperature (FAWN, 2.5 s bound, any failure = unknown) is 90 F or hotter, added with a note when the temperature is unknown; the context also carries spotRules: true so the sheet asks the technician for the area treated on every spot-treatment row (quick sizes or a typed number, one shared area for the weed mix) and holds Complete until a spot row has an area or a typed amount; the area rides the /complete product row as areaValue/areaUnit sqft; technician sheet only, no customer message, no public payload; ships DARK, read at call time via lawnSpotRulesLive(); off = byte-identical context and sheet)
 *   GATE_LAWN_REPORT_FACTS=true (lawn report facts frozen at completion, owner 2026-10-08: three changes to the customer lawn report, each DECIDED ONCE at completion by the lawn write gate into service_records.structured_notes.lawnReportFacts { v: 1, reentry, productUse, ties, frozenAt } (first writer wins, before the first report build) and rendered only from the record. (1) Ready to re-enter is a CONDITION from the products applied, not a 30 minute clock: the visit's rule is the strictest of its products (dry < watered_in_and_dry; a product with no approved frozen facts, a label that is not plain 'until dry' (a stored hours figure, unreadable or no text), or no usable method marks the visit 'default' and keeps today's clock, so the condition is never weaker than the report's label floor); a lawn record carrying a real rule prints fixed sentences with no clock time and no countdown. (2) A spot product card says where it was used ('Spot treatment, about 250 sq ft' / 'Spot treatment'); whole-lawn cards unchanged. (3) A photo finding is tied to what was applied in fixed sentences: the Visit Summary freezes version 4 with the tie facts (v3 entries still render as they were frozen), the technician's chinch / caterpillar / fungus tap is a finding, and the tied product's 'What to expect' line reads curative. The tie part freezes only while GATE_LAWN_VISIT_SUMMARY_V2 is also live (lawnReportTiesLive()); the re-entry condition and the spot text need neither. The gate controls ONLY the freeze; a render and the PDF key (':rf=') read what the record carries, whatever the gate says, so a record without the block renders exactly as before. Strict opt-in: exactly 'true' in every environment, read at call time via lawnReportFactsLive(). Ships DARK; off = identical frozen notes and payload)
 *   GATE_LAWN_TREATMENT_GUIDE=true (lawn Fast Complete "Suggested from this lawn" cards, owner 2026-10-08, "build the guide": once the technician has confirmed the lawn assessment, the sheet shows one card per photo finding from a FIXED rule table in lawn-treatment-guide.js (no model call): weeds (10% coverage or more), fungus, chinch bugs and caterpillars (moderate or severe insect damage; the chinch card April through September) and dry spots, each with its check to do first and a one-tap product from the month's own add-ons; the technician taps every product, nothing is added by itself. A standing "Chinch bugs found" entry is in the optional list every month; Arena 50 WDG, then Atticus Talak 7.9 F at the Arena yearly cap, both resolved from the v13 program's staged rows. The context carries `treatmentGuide`, GET /:serviceId/lawn-fast/treatment-guide answers the cards, and the completion freezes which cards showed and what the technician did in structured_notes.lawnTreatmentGuide (never read by a customer or public path). Technician sheet only: no customer text, no report or public payload change. Strict opt-in: exactly 'true' in every environment, read at call time via lawnTreatmentGuideLive(), and live only while GATE_LAWN_SPOT_RULES and GATE_LAWN_V13 are also live (the weed card is the spot-rules Weed spots entry, and every product is read from the staged v13 rows). Ships DARK; off = the context, the routes and the sheet are byte-identical to before.)
 *   GATE_LAWN_TROUBLE_AREAS=true (lawn Fast Complete places and trouble areas, owner 2026-10-09, "start building these"; server/services/lawn-trouble-areas.js: every spot-treatment row on the sheet also asks WHERE on the lawn in one tap from a fixed closed list (Front, Back, Left side, Right side); the place rides the /complete product row as areaPlaces (a list: one spray on the Front and the Back is one application recorded at both; an older client's single areaPlace still works) and is stored with the completion's product record (service_products.treated_places, the first place also in treated_place, and the application ledger's, same); a per-property store of trouble areas (lawn_trouble_areas: place, type, first and last seen, active or cleared) is written at completion from spot rows that carry a place and read by the context, which shows the technician a compact "Known trouble areas" line, offers a known area as the default place for the matching row and lets the technician clear one (POST /:serviceId/lawn-fast/trouble-areas/:areaId/clear); the v13 yearly count and amount caps and the Arena 56-day interval are judged per (property, place) for spot rows that carry a place, the weed mix and the chinch ladder carry a decision per place (weedMix.byPlace, chinch.byPlace, troubleAreas.blocked), and the /complete preflight refuses a spot row whose place the cap forbids (400 lawn_place_limit) or that has no place (400 lawn_place_required); a ledger row with no place counts against every place of that lawn; whole-lawn rows keep the per-lawn logic; no limit value is added or changed; a guided pick (fungicide, caterpillar, dry spot) is held back only when no place permits it, and the weeds and chinch cards add a place's own set with one tap on the place; known limit: one place per product per visit; technician and office surfaces only: no customer text, no report or public payload change. Strict opt-in: exactly 'true' in every environment, read at call time via lawnTroubleAreasLive(), and live only while GATE_LAWN_SPOT_RULES, GATE_LAWN_V13 and GATE_LAWN_TREATMENT_GUIDE are also live (the guide is live in production; without it the sheet has no take-all or chinch ids). Ships DARK; off = the context, the routes, the sheet, the limits and the completion are byte-identical to before.)
 *   GATE_LAWN_NO_SEASON_BOOST=true (owner 2026-10-24, lawn scoring review "GO", step 4: POST /admin/lawn-assessment/assess stores turf_density and color_health exactly as derived from the model, with no cool-week season multiplier (seasonAwareAdjustment shoulder 1.1/1.1, strong 1.15/1.25, or lawnAssessment.applySeasonalAdjustment shoulder x1.1, dormant x1.15/x1.25) on the one-call and the legacy path; the lawn prompt already asks for color "for the season", so the boost counted the season twice and could make the report's overall "up" line fire from the boost alone. Report wording (dormancyLikely, the seasonal color line) and the progress-engine season gates still read the season helpers. Strict opt-in: exactly 'true', read at call time via lawnNoSeasonBoostLive(). Ships DARK; off = today's seasonal boost, byte for byte. Only new assessments change.)
 *   GATE_LAWN_DEC_LARGE_PATCH_K=true (lawn v13 December visit, owner 2026-10-23, "do whatever is going to make the grass look its best"; UF/IFAS Large Patch SS-PLP-5: reduce nitrogen in the disease window; server/services/waveguard-plan-engine.js visitNutrientTargets / troubleProductSwap: when the lawn has an ACTIVE mapped LARGE PATCH (lawn_trouble_areas fungus area whose newest fungicide application at the place records the target Large patch, Brown patch or Rhizoctonia; another disease or an unknown one does not count; take-all does not count), the December whole-lawn bag is LESCO Black Out 0-0-24 AM Spar-TECH at 4.125 lb per 1,000 sq ft (0 lb N, 0.99 lb K2O, the same potassium as the 10-0-22) instead of the LESCO 10-0-22 at 4.5 lb (0.45 lb N); every other lawn keeps the 10-0-22; the rule is code config (server/config/lawn-v13-trouble-product-swaps.js) that reads the recipe's December swaps block (lawn-protocol-v13.json) and the 0-0-24 catalog row and staged December row come from migration 20261023121000. Strict opt-in: exactly 'true', read at call time via lawnDecLargePatchKLive(), and live only while GATE_LAWN_TROUBLE_AREAS (which needs the v13 program) and GATE_LAWN_SPOT_TARGET (the disease target the large patch evidence is read from) are live, so a failed or empty trouble-area read keeps the 10-0-22. Ships DARK; off = the plan, the tank sheet, the brief and the Fast Complete planned amounts are byte-identical to before.)
 *   GATE_LAWN_CHINCH_TETRINO_RATE=true (lawn v13 May visit, owner 2026-10-22; Tetrino label EPA 432-1591: chinch bugs 16-32 fl oz per acre, "under high pest pressure" the top rate, no more than 2 max-rate applications a year, 4 weeks apart, 64 fl oz per acre a year; server/services/waveguard-plan-engine.js visitNutrientTargets / chinchTetrinoRate: when the lawn has a mapped trouble area of type chinch (lawn_trouble_areas) that is ACTIVE or was resolved within the last 365 days, the May Tetrino line is planned at 0.735 fl oz per 1,000 sq ft (32 fl oz per acre) instead of 0.367 and carries the note "Chinch bugs mapped here: Tetrino at the label's high rate, 0.735 fl oz per 1,000 sq ft."; the one raised rate reaches the plan, the tank sheet, the completion defaults, the application-limit check, the Fast Complete planned amount and the previsit brief; May and Tetrino only, never lowers a rate, no other lawn changes; the raise also needs room under the Tetrino label limits (1.47 fl oz per 1,000 sq ft a year, 28 days between applications: a limit entry in server/config/lawn-v13-count-caps.js that applies to every Tetrino pass while GATE_LAWN_V13 is on, this gate on or off), else the visit plans 0.367; the rule is code config (server/config/lawn-v13-chinch-rate.js), no migration. Strict opt-in: exactly 'true', read at call time via lawnChinchTetrinoRateLive(), and live only while GATE_LAWN_TROUBLE_AREAS (which needs the v13 program) is live, so a failed or empty trouble-area read keeps the normal rate. Ships DARK; off = the plan, the tank sheet and the Fast Complete planned amounts are byte-identical to before.)
 *   GATE_LAWN_SPOT_TARGET=true (lawn Fast Complete target on a spot fungicide or insecticide row, owner 2026-10-09; server/services/lawn-spot-target.js: the context carries spotTargets (the closed lists of the expectations engine's own target table), the sheet shows one optional "Treating (optional)" choice on a spot fungicide or insecticide row and a "Recorded for:" line, with no tap, on a row a chinch find opened, and /complete stores service_products.targets for those rows from the SERVER's verdict (the trouble-area type confirmed by the staged sets decides; a tag is kept only when it stands for that same type). A stored target changes live customer text with existing sentences: the product's "What to expect" row reads curative and the product card's purpose line names the recorded target. Strict opt-in: exactly 'true' in every environment, read at call time via lawnSpotTargetLive(), and live only while GATE_LAWN_TREATMENT_GUIDE is also live. Ships DARK; off = no spotTargets key, no control, the sheet sends targets: [] and /complete stores exactly what it stored before.)
 *   GATE_LAWN_PHOTO_LABEL_PICK=true (lawn Fast Complete photo label, owner 2026-10-09; server/services/lawn-photo-shots.js: each filled photo slot on the lawn sheet gets a small chooser, "Shown to the customer as", over the shot list's customer wording, so a close-up the technician put in the Shaded area slot can read Close-up on the report. The chosen shot key rides with the photo to POST /admin/lawn-assessment/assess, is stored beside the photo in lawn_assessments.photos (no migration), and the report (web strip, photo set and PDF) prints that label instead of the slot's. The slot key itself (the recorded zone, the model's shot guide, pairing, hero order) never changes. Strict opt-in: exactly 'true' in every environment, read at call time via lawnPhotoLabelPickLive(). Ships DARK; off = byte-identical sheet, /assess payload, report payload, PDF and PDF cache key.)
 *   GATE_LAWN_PHOTO_LIGHT_MATCH=true (lawn photo Method A same-light display, owner 2026-12-03: dark kill switch for serving Method A dry concrete/stucco neutral-anchor light-matched lawn photos alongside originals with a 1-tap View original toggle on customer lawn reports and portal sliders once wired in follow-up PRs. Strict opt-in: exactly 'true' in every environment, read at call time via lawnPhotoLightMatchLive(). Ships DARK; off = customer reports and sliders render untouched photos. Kill = unset, no redeploy.)
 *   GATE_LAWN_FAST_COMPLETE=true (Lawn Fast Complete, server half, PR-C1: for a lawn visit of any type (recurring program, per-application or one-time), GET /:serviceId/lawn-fast/context answers what the one-screen completion sheet opens with (eligibility verdict with a reason, the visit's planned products each with its post-application watering rule, whether a confirmed lawn assessment exists, the soft photo status), POST /:serviceId/lawn-fast/watering-preview answers the per-product rules and the one watering sentence the report would print for the chosen products (the report's own builder, so they cannot differ), and a /complete body carrying a `lawnFast` block must pass a preflight: gate on, an eligible visit and a CONFIRMED lawn assessment. The photo minimum is advisory only, never a refusal. The schedule payload carries `lawnFastCompleteEnabled` per service. Customer-silent: sends no text or email and changes no completion messaging. Strict opt-in: exactly 'true' in every environment, read at call time via lawnFastCompleteLive(). Ships DARK; off = both routes answer 404 {enabled:false}, a `lawnFast` block on /complete is refused 409 lawn_fast_disabled, and the flag is false.)
 *   GATE_LAWN_WATERING_SMS=true (lawn visit watering text: a SEPARATE customer SMS right after the completion text carrying the visit's frozen watering instruction, rendered from the editable lawn_watering_instruction sms_templates row. Customer messaging, so strict opt-in: exactly 'true' in every environment, read at call time via lawnWateringSmsLive(); ALSO requires GATE_LAWN_WATERING_RULE (no frozen instruction exists without it). Ships DARK; off = byte-identical completion behavior, no extra reads or structured_notes writes.)
 *   GATE_LAWN_WATERING_EVERY_VISIT=true (lawn watering text for every product combination, owner 2026-10-22 "for all combinations, a text goes out, but the text is accurate": (1) a catalog watering rule may carry by_target entries (Acelepryn: water in for grubs, hold for caterpillars) and the visit's logged targets pick them (lawn-watering-rule.js rulesForTargets); (2) a water-in the label requires the same day (Dylox) beside a hold longer than its own label needs (the owner's 24-hour herbicide hold) shortens that hold to its label_minimum (lawn-watering-instruction.js rule E); (3) a visit whose products need no watering change gets the short "No watering change" text too; (4) a lawn visit that still gets no watering text raises ONE office alert naming the product or the clash, except a visit closed on a later day than it was worked (owner 2026-10-27, lawn-watering-late-close.js: no text, no alert, marker skipped_late_close); a visit closed with no tech-confirmed photo read alerts as no_lawn_read; (5) a guessed rule (source default, no stored label or owner rule) is no claim, so no text and the alert names the product; (6) the label ladder for clashing products (owner 2026-10-24): a label water-in window counts from the application, a hold shortens only to its own label_minimum and only for a stronger label line, a bait hold gives way to a label water-in, a humectant beside a hold takes its 24-hour window, and late in the day a same-day deadline may run to 11:59 PM with the full run (lawn-watering-instruction.js rule E, Y, H); a clash still left goes to the visit's technician as a Today-screen note, not the office (lawn-watering-tech-note.js). Customer messaging, strict opt-in: exactly 'true', read at call time via lawnWateringEveryVisitLive(); needs GATE_LAWN_WATERING_SMS and GATE_LAWN_WATERING_RULE. Off = today's instruction, text and no alert, byte for byte. Rollback: unset.)
 *   GATE_FAST_COMPLETE_REPORT=true (Fast Complete report flow, owner "ok go" 2026-10-01: the tech portal opens the one-screen sheet for pest re-services AND regular untyped pest visits; the tech talks into a text box, taps customer home / pest activity 1-5 / one tip / the promise check, generates the AI report, reads it, traces the spray and completes through the full /complete path, billing and customer text as the full form. The schedule payload carries `fastCompleteReportEnabled`; POST /admin/dispatch/:id/voice-facts reads where the tech treated, the pests they named and how the sprays went down from the note, each quoted word for word. Strict opt-in: exactly 'true' in every environment, read at call time via fastCompleteReportLive(). Ships DARK; off = the flag is false, the route answers 404 {enabled:false} and the tech portal routes pest visits exactly as before.)
 *   GATE_TS_TECH_FINDINGS_COPY=true (Tree & Shrub tech findings in customer copy, parity with the lawn rulings, owner 2026-10-02: the technician's keep/confirm/hide/edit decisions on the photo-read findings are FROZEN on the service record (structured_notes.treeShrubTechFindings) whether or not the signed preview is accepted, and the customer report + AI report prompt obey them (a hidden finding never appears, a confirmed one reads as the technician's finding, an edit uses the technician's text; the photo read stays stored for the office). Also the palm-crown rule (owner 2026-10-01: photos are ground level, so no customer copy may call a palm's crown, spear leaf or newest fronds healthy). Customer copy, so strict opt-in: exactly 'true' in every environment, read at call time via tsTechFindingsCopyLive(). Ships DARK; off = nothing is stored and every report/prompt is byte-identical to before.)
 *   GATE_TS_LIGHTING=true (Tree & Shrub lighting-aware color, owner 2026-10-23, "add to tree and shrub", the lawn lighting rule applied to plants: sun, shade and cloud change how green a plant looks in a photo, so (1) the T&S photo read (both models) also answers the photo's light (`lighting`: full_sun, overcast, open_shade, mixed_sun_shade, low_light, unknown; `hard_shadows`: yes, no, unknown); a missing or invalid answer becomes unknown and NEVER fails the read; (2) each visit's light is stored inside the assessment's existing composite_scores jsonb (`light`, `photo_lights`), no migration; the tech's Fast Complete / closeout preview carries the visit light back to Generate under its own signature (`lightSignature`), a missing or unsigned light is unknown; (3) the report's "Leaf Color & Vigor" trend is left out unless the latest two visits that carry a color score are in known, compatible light (lawn-lighting.js, owner 2026-10-22 option B: full sun and sun with shadows with each other, overcast and open shade with each other, sun never with diffuse light, a visit whose photos disagree is mixed light and compared with nothing). Overall, foliage, pest and water trends stay. A visit with no light read (every visit before this gate) is unknown and its color is never compared. Strict opt-in: exactly 'true' in every environment, read at call time via tsLightingLive(). Ships DARK; off = the prompt, schema, validation, stored data, preview response and report payload are byte-identical to before)
 *   GATE_TS_WATCH_LIST=true (Tree & Shrub seasonal watch list, owner DRAFT 2026-10-01, tech-facing and storage only: the photo read gains this month's watch list (server/config/tree-shrub-watch-list.js, month in America/New_York) and may name an item as a possible SIGNAL (an optional watch_signals field that never changes a score), GET /:serviceId/tree-shrub/fast-context adds `watchList`, the Fast Complete sheet shows a "This month's watch list" block (Seen / Not seen, Add from watch list, an extent) that never blocks Done, and the technician's choices are FROZEN on the service record (structured_notes.treeShrubWatchItems). Nothing reaches the customer report, PDF, SMS or email. Strict opt-in: exactly 'true' in every environment, read at call time via tsWatchListLive(). Ships DARK; off = the prompt and every result are byte-identical to before, fast-context has no watchList key and nothing is stored.)
 *   GATE_TS_OUTLINE=true (Tree & Shrub program overview, owner 2026-10-26 "also we need to go through other related outlines, etc and make sure they are more aligned like lawn outline", decision D4-A "do whatever you recommend": staff can build, preview, regenerate and send a Tree & Shrub outline from an estimate with a Tree & Shrub line (server/services/tree-shrub-service-outline.js, routes/admin-service-outlines.js serviceLine 'tree_shrub', the Estimates menu item, the composer), the lawn outline's customer page with the Tree & Shrub month list from the protocol's month cards, its products with the active ingredient and no rate, and its own text and email; packets stored with service_line tree_shrub and stamped content ts-v1-copy-1; ships DARK, read at call time via tsOutlineLive(); off = no Tree & Shrub outline can be built, regenerated or sent, the lawn outline and the Estimates list exactly as before, and a stored Tree & Shrub outline still opens from its link; the outline is sent only when staff press Send)
 *   GATE_PEST_OUTLINE=true (Pest Control program overview, owner 2026-10-26 "also we need to go through other related outlines, etc and make sure they are more aligned like lawn outline", decision D4-A "do whatever you recommend": staff can build, preview, regenerate and send a Pest Control outline from an estimate with a recurring pest line (server/services/pest-service-outline.js, routes/admin-service-outlines.js serviceLine 'pest_control', the Estimates menu item, the composer): the lawn outline's customer page with the year as four seasons, the inside rule of 2026-10-22, the plan's interior-spray and eave-sweep opt-outs, and the products read from the catalog with the active ingredient and no rate; packets stored with service_line pest_control and stamped content pest-v1-copy-1; ships DARK, read at call time via pestOutlineLive(); off = no Pest Control outline can be built, regenerated or sent, the other outlines and the Estimates list exactly as before, and a stored Pest Control outline still opens from its link; the outline is sent only when staff press Send)
 *   GATE_MOSQUITO_OUTLINE=true (Mosquito program overview, owner 2026-10-26 "also we need to go through other related outlines, etc and make sure they are more aligned like lawn outline", decision D4-A "do whatever you recommend": staff can build, preview, regenerate and send a Mosquito outline from an estimate with a recurring mosquito program row (server/services/mosquito-service-outline.js, routes/admin-service-outlines.js serviceLine 'mosquito', the Estimates menu item, the composer): the lawn outline's customer page with the year as four seasons, the tips read by id from the service-report tip library, Bti dunks and mosquito stations only when the estimate holds them, and the products read from the active catalog rows with the active ingredient and no rate; packets stored with service_line mosquito and stamped content mosquito-v1-copy-2; ships DARK, read at call time via mosquitoOutlineLive(); off = no Mosquito outline can be built, regenerated or sent, the other outlines and the Estimates list exactly as before, and a stored Mosquito outline still opens from its link; the outline is sent only when staff press Send)
 *   GATE_TS_PEST_CHECK=true (Tree & Shrub live-insect check, owner 2026-10-05, tech-facing and storage only: GET /:serviceId/tree-shrub/fast-context adds `pestCheck`, the Fast Complete sheet shows a "Live insects found?" Yes / No block with insect-type chips, blocks Merit when only armored scale is picked, notes a live-finds-only product on a No, and the answers are FROZEN on the service record (structured_notes.treeShrubPestCheck). Nothing reaches the customer report, PDF, SMS or email. Strict opt-in: exactly 'true' in every environment, read at call time via tsPestCheckLive(). Ships DARK; off = fast-context has no pestCheck key and nothing is stored.)
 *   GATE_ASSESSMENT_FAST_COMPLETE=true (Waves Assessment Fast Complete, owner 2026-10-09: the schedule payload carries `assessmentFastCompleteEnabled` for a visit whose completion profile is the assessment key, and admin Dispatch opens a one-screen sheet (talk note, photos, warm/cold/lost, recommended interests, the inspection credit toggle where the full form shows it) in place of the full form. Complete records the consultation outcome, then posts /complete with texts and the review ask off. Strict opt-in: exactly 'true', read at call time via assessmentFastCompleteLive(). Ships DARK; off = the full form as before.)
 *   GATE_LEAD_SERVICE_DISPLAY=true (Lead service names, owner 2026-10-09: the lead list and lead detail responses carry `service_display`, the lead's service named the way the booking catalog names it, and the Leads screen shows it with the stored text as a tooltip; lead search also matches the shown name. Display only: `leads.service_interest` is never rewritten and nothing is sent to a customer. Strict opt-in: exactly 'true', read at call time via leadServiceDisplayLive(). Ships DARK; off = the screen shows the stored text.)
 *   GATE_RESERVICE_ASKS=true (Re-service asks, step S1 of the consolidated re-service report, owner 2026-11-02: GET /:serviceId/reservice-asks answers every message in which the customer described the problem behind a pest or lawn re-service (booking words, texts, calls and emails, 10 days before the booking to now) through services/reservice-asks.js, and the AI report writer's one-time window on a re-service opens 10 days before the booking instead of at it. Read-only. Strict opt-in: exactly 'true' in every environment, read at call time via reserviceAsksLive(). Ships DARK; off = the route answers 404 {enabled:false} and the writer's window is as before.)
 *   GATE_RESERVICE_FOLD=true (re-service fold, owner 2026-11-17: a free pest or lawn re-service with no add-on line that the office books within 14 days before the same customer's next plan visit of that line books nothing; that one plan visit moves up to the re-service's time and the customer gets the existing "visit moved" text when the office's confirmation box is on. The rest of the plan stays put. Read at call time via reserviceFoldLive(), exact 'true'; the re-service link and AI booking come in later PRs, each behind its own gate. Off = booking is exactly as before. Kill switch: unset.)
 *   GATE_RESERVICE_FOLD_LINK=true (re-service fold on the customer's /reservice link, owner 2026-11-17: when a customer picks a re-service time and that re-service would fall within 14 days before the customer's own next plan visit of the same line, nothing is booked; that one plan visit moves to the picked time (only when the visit's own picker offers it), the customer gets the one standard "visit moved" text, and the owner bell rings with the customer's words. Every refusal books the re-service as before. Read at call time via reserviceFoldLinkLive(), exact 'true', independent of GATE_RESERVICE_FOLD. Off = the route is byte-identical, with no lookup. Texts a customer and moves a plan visit. Kill switch: unset.)
 *   GATE_FAST_COMPLETE_VOICE_FILL=true (Fast Complete voice fill, server half: POST /api/admin/dispatch/:serviceId/fast-complete/voice-fill/clip transcribes the sheet's recording with our own transcriber and maps what the technician said onto the pest re-service sheet's own product, pest, where, how and activity choices through one structured model call (services/fast-complete-voice-fill.js), validated server-side so anything off-list or unspoken, including any amount without a spoken number, comes back as an `unclear` item, and splits the note into a customer note and an office note. Nothing is stored; the audit line carries counts only, never the audio, the transcript or notes. Strict opt-in: exactly 'true' in every environment, read at call time via fastCompleteVoiceFillLive(). The report flow (GATE_FAST_COMPLETE_REPORT: any untyped pest visit, and any specialty visit the sheet reads a lane or typed record for) has its own two reads under the same gate: .../voice-fill/dictation answers one clip as words for the note box, and .../voice-fill/products reads the products the note names when the report is written; the sheet lands them as rows the technician confirms. The lawn re-service sheet uses the same two reads against its own catalog and ways. Ships DARK; off = each route answers 404 {enabled:false}.)
 *   GATE_FAST_COMPLETE_INVOICED_VISITS=true (Fast Complete for a visit already invoiced or returning from the payment flow, owner 2026-10-09: admin Dispatch opens the visit's one-screen sheet instead of the full form, and the sheet posts invoiceAlreadySent: true exactly when the full form does (the visit carries completionInvoiceAlreadySent), so /complete takes the same branch: no second pay-link text, the existing invoice reused, a paid invoice left paid. The schedule row's `invoicedVisitFastCompleteEnabled` carries the gate. Strict opt-in: exactly 'true', read at call time via fastCompleteInvoicedVisitsLive(). Ships DARK; off = the full form, as before.)
 *   GATE_NOTE_BOX_PHOTOS=true (Photos in the notes box, owner "ok go" 2026-10-02 on the Fast Complete mockup v8: the office Complete Service form puts the visit's photos inside the notes box, each with a short description typed or dictated that rides as the photo's caption to the report writer and the customer's report, and the separate photo section goes away. The schedule payload carries `noteBoxPhotosEnabled` per service, never for lawn or tree, shrub & palm. Strict opt-in: exactly 'true', read at call time via noteBoxPhotosLive(). Ships DARK; off = the form's photo section exactly as before.)
 *   GATE_LANE_VOICE_FILL=true (Fast Complete step 2, owner "ok go" 2026-10-02 on the mockup v8: POST /admin/dispatch/:id/lane-facts reads a specialty visit's own record (bed bug, fire ant, tick, bee & wasp, mud dauber, mosquito) from the technician's note: the places from the lane's own list and at most one value per finding group, each with the note's own words, kept only when the lane's closeout offers it and the note holds the words, never a pair the completion refuses (services/visit-lane-facts.js, TEXT_POLICIES.fastStructured, lane visit_lane_facts). Writes nothing: the office form and the tech's sheet show each field with its words for a person to confirm. With GATE_FAST_COMPLETE_REPORT also on, the tech portal opens such a visit (one that completes without a project) in the Fast Complete sheet's report flow instead of the project editor: the sheet's record card fills from the note, and the report and the /complete body (areasServiced, structuredObservations) are written from it; the pest-recap context answers the visit's `lane`. Strict opt-in: exactly 'true', read at call time via laneVoiceFillLive(). Ships DARK; off = 404 { enabled: false }, and the tech portal routes lane visits to the project editor as before.)
 *   GATE_TYPED_VOICE_FILL=true (Fast Complete steps 3 to 5, owner "ok go" 2026-10-02 on the mockup v8: POST /admin/dispatch/:id/typed-facts reads a typed visit's own findings (cockroach, the German and palmetto knockdowns, flea, pest inspection, mosquito event, wildlife trapping, rodent exclusion, sanitation and inspection; step 4: rodent trap checks, rodent and termite bait stations; step 5: termite liquid, trenching, rodding, spot and foam treatments and termite inspections, never new-construction pre-treat) from the technician's note: each pick field's values from the typed form's own options (the form as served for the visit's service key), each count and the technician's own 0-5 rating where they set the score only when the quote states the number (digits or words), a termite treatment's solution strength only as the percent its quote states, each with the note's own words, kept only when the note holds the words and never a combination the completion's own validator (validateTypedFindings, requirements off) refuses, every side of a clash left for a person (services/visit-typed-facts.js, TEXT_POLICIES.fastStructured, lane visit_typed_facts). Free-text and product-filled (autoFilled) fields are never read, nor the state's notice questions (treatment notice posted, inspection notice affixed: always a tap); a rating already set (scoreSet) is never read over. The termite forms are read on the office form only: their visits keep the typed form on the tech portal (typedReportFlowEnabled stays off for them). Writes nothing: a person confirms every field. On, the schedule payload carries `typedVoiceFillEnabled` and Generate AI report on the office Complete Service form first posts the notes with the form's present values (judged only, never stored) and fills only the fields still empty, each shown with the words it came from; a field set is never filled over and a fill that clashes with one is left for a person. With GATE_FAST_COMPLETE_REPORT also on, the schedule payload carries `typedReportFlowEnabled` (never a combined visit) and the tech portal opens such a visit in the Fast Complete sheet's report flow in place of the typed form: Generate reads the record from the note the same way, its card shows each field with the words it came from (a Change for each pick, a box for a count or free text, the 0-5 score where the tech sets it), and the report and completion are written from the record (structuredFindings, the form's own treated areas, activityScore); a nothing-found record, a saved trace the report would show, or a product whose place only the full form records goes to the Full form. A typed inspection shows the office form's inspection-credit toggle (on unless the tech turns it off; sent as offerInspectionCredit), and, after sending, the sheet offers a one-tap "Book the follow-up" on the day a completion suggests (bed bug, flea, cockroach and the knockdowns; POST /admin/dispatch/:id/schedule-followup, a pending visit, as the office's Schedule follow-up books it; the sheet context's `followupBooking`). Strict opt-in: exactly 'true', read at call time via typedVoiceFillLive(). Ships DARK; off = 404 { enabled: false }, Generate is unchanged and typed visits open the typed form as before.)
 *   GATE_PET_NAME_TEXT=true (WaveGuard perk, owner 2026-10-31 perks round 4 and 2026-11-01 "continue working on": the completion text of a WaveGuard member's visit at home (not a non-member, not a visit stamped at another address or unit) adds one sentence that names the member's dogs and cats and says when they can go back out, e.g. "Biscuit can go back out once the spray has dried." The sentence is one row of a closed table in server/services/pet-name-line.js, picked by the re-entry decision the visit's service report already prints (service-report/reentry.js buildReentryContext): a frozen lawn condition (dry, or watered in and dry), or the stored until-dry advisory of a pest, mosquito, lawn, tree and shrub or palm visit with an outside and/or inside re-entry target. Bait or station work, a visit with no re-entry on its report and an advisory not in the table get no sentence. No time or minute figure and no "safe"; the finished sentence still goes through customerCopyViolations. Names come from property_preferences.pets_structured (the customer app's Pets editor): dogs, cats and pets with no type only, one to three names (none or four and more = no sentence), an indoor pet left out of an outside line. It rides as its own paragraph after the template body and before the bundled review line, in every completion-family text except Fast Complete's fixed re-service text (which already carries its own pets line), and only for a performed visit. A failed read costs only the sentence, never the text. Customer copy, so strict opt-in: exactly 'true', read at call time via petNameTextLive(). Ships DARK; off = no extra read and byte-identical texts)
 *   GATE_LAWN_PREVISIT_LINE=true (owner 2026-11-14: the 24-hour reminder text AND the 24-hour reminder email of a lawn treatment visit at the customer's home add one fixed sentence: keep sprinklers off tonight and tomorrow morning, unlock the gate and keep the pets inside while we treat; on the home's one lawful watering day (a one-day-a-week order) the sprinkler words are left out, and when the day before the visit is that day the sentence asks for sprinklers off tomorrow morning only (owner 2026-11-15). The pets are named from property_preferences.pets_structured (1 to 3 names, else "pets"), and a customer with no pet on file also gets a link to add them (the email carries the full https link). Code picks the sentences, never AI, and the finished text goes through customerCopyViolations. It texts and emails customers, so strict opt-in: exactly 'true', read at call time via lawnPrevisitLineLive(). Ships DARK; off = byte-identical reminders. Kill = unset)
 *   GATE_STATION_FAST_COMPLETE=true (owner 2026-10-08: a termite or rodent bait station visit opens the one-screen Fast Complete sheet in admin Dispatch even while the station map (station-map-v1) is on. The sheet loads the property's station registry and shows "N stations, all OK"; the technician's note names exceptions by station number ("station 4 had activity, I replaced the bait in 7"), read by POST /admin/dispatch/:id/typed-facts when the request carries the sheet's stations (services/visit-station-facts.js: the number must be an active station of the visit's program, the status one of activity / serviced / no access, and the quoted words in the note, else dropped), each shown as a chip the technician taps to correct. The completion posts termiteStations exactly as the full form does (an entry per station, touched on exceptions) and the typed station counts from the shared rule (client/src/lib/station-checks.js). Adding, moving or retiring a station, a rodent trap check, a combined visit, an inspection-only outcome, a station with no pin and a registry that failed to load all stay on the full form. Needs GATE_FAST_COMPLETE_REPORT and GATE_TYPED_VOICE_FILL. The schedule payload carries `stationFastCompleteEnabled`. Strict opt-in: exactly 'true' in every environment, read at call time via stationFastCompleteLive(). Ships DARK; off = the flag is false, the typed-facts route reads no stations and station visits route exactly as before.)
 *   SELF_SERVE_NOTICE_HOURS=24 (not a gate — the self-serve BOOK notice window, server/services/scheduling/self-serve-notice.js: no SELF-SERVE booking of a slot starting within this many hours of now, on the estimate picker + reserve, /book, public reschedule's DESTINATION slot, public re-service and the assistant's booking tools; staff/admin/voice agent unaffected; cancels keep the fee-window policy; read at call time, default 24)
 *   SELF_SERVE_MOVE_NOTICE_HOURS=24 (not a gate — the self-serve MOVE notice window, same module, split out 2026-09-28 so a book-only env change never touches it, no fallback to SELF_SERVE_NOTICE_HOURS: no SELF-SERVE reschedule of a visit that itself currently starts within this many hours of now, on public reschedule (reschedule-public.js) and the promised-reschedule-link worker (reschedule-link-promises.js); the DESTINATION slot of a move still uses the book window above; read at call time, default 24)
 *   SELF_SERVE_ARRIVAL_GRACE_MINUTES=0 (not a gate — the self-serve arrival grace, server/services/scheduling/policy.js#selfServeArrivalGraceMinutes, owner ruling 2026-09-28 "I'd rather be more lenient than strict": a self-serve (customer-picked) time is an ARRIVAL window, kept when the technician can arrive within this many minutes of the window's start. CAPACITY MODE ONLY (GATE_SCHEDULING_CAPACITY) — reads 0 with it off — and never for a same-day pick (today's route is already live). Unset/blank/garbage/negative all read as 0 (today's byte-identical strict behavior); clamped to 120, the existing arrival-promise ceiling (ARRIVAL_WINDOW_MINUTES, utils/sms-time-format.js) — grace can only narrow that promise, never widen it. **ESTIMATE PICKER ONLY** (Codex r1 P1, #5314 — until GATE_BOOK_ARRIVAL_GRACE, the next line, gave /book its own opt-in): /book and public reschedule both run a STRICT pre-verify travel probe ahead of their capacity commit, so a grace-kept slot there would 409 SLOT_TAKEN before ever reaching the capacity check — `estimate-slot-availability.js` is the ONLY caller that opts find-time.js's `packCapacityEnds` into grace (`arrivalGrace: true`, checked in ADDITION to the env value — the flag is the real gate; the env alone changes nothing for /book, voice, re-service, inspection, or any reschedule surface, even though several of them share the SAME `packEnds:true` admission). Offer side also checks EVERY live hold on the tech/date (Codex r2 P1), not just the single nearest anchor `capacityGapNeighbours` picks per side — a hold's window is a promise, not a fixed slot, so an earlier-starting hold can still end later than a later-starting committed stop chosen instead, and grace must never overlook it. **A hold is certified ONCE, at reserve** (Codex r2 P0): `slot-reservation.js`'s `reserveSlot` is the ONLY `verifyArrivalCapacity` caller that passes `arrivalGraceMinutes` (its own commit path has no pre-verify probe under capacity), and it reads the EXACT grace that justified the offer — carried as its own HMAC-bound + cleartext field on the signed estimate slot offer (`utils/slot-offer-token.js`) — never a fresh live env read. **The wire format is opt-in PER OFFER, not a blanket bump** (Codex round 3: the first cut bumped the canonical string/slotId shape for every offer unconditionally, breaking every in-flight estimate offer at deploy even with grace dark — "default 0 = byte-identical" has to cover the wire format too): an ungraced offer (grace 0 or omitted — every `/book` offer, every estimate offer with capacity/grace off or the date excluded) signs/appends the EXACT `<base>.<exp>.<sig>` shape origin/main always produced, verifying under both old and new code across a deploy; only a genuinely graced offer takes the new `<base>.<exp>.<arrivalGrace>.<sig>` shape (and only such an offer in flight at the exact deploy instant fails once, same accepted trade as the file's original v1→v2 bump). `signCustomerFacingSlots` signs a non-zero grace only for a slot marked `routeMode: 'arrival_windows'` (find-time's own stamp, proof it passed the grace-aware filter at all — anything else signs 0, so a future non-route-mode generator's slot can never inherit an unchecked leniency). `commitReservation` NEVER applies a grace bound at all (keeps only the pre-existing 120-minute promise, byte-identical to before this lane): a hold reserved at grace 90 with an 80-minute delay is accepted regardless of what this env reads by accept time, and a grace change between offer and reserve is likewise inert for that one signed offer (fixed at mint time; only a fresh availability fetch picks up a changed value). `extendReservation` never re-verifies capacity fitness at all under capacity mode (a pre-existing, unrelated gap — a live hold's certified route order is trusted as-is; re-running the whole-route simulation on every extend was judged not cheap enough to add here), so a hold's grace certification is fixed at reserve time and is not re-checked if grace or the route changes before an extend.)
 *   GATE_BOOK_ARRIVAL_GRACE=true (owner-approved 2026-09-29: the SAME self-serve arrival grace the estimate picker already uses (SELF_SERVE_ARRIVAL_GRACE_MINUTES, above) now also applies to ONLINE BOOKING — /book offers (/api/booking/availability, /find-slots, the /capture-intent revalidation, public re-service, inspection booking) and their commit, createSelfBooking. **Ships DARK: off unless `true`/`1`/`on`**; needs GATE_BOOK_CAPACITY_COMMIT + GATE_SCHEDULING_CAPACITY live too (bookInsertionOffersLive()) and a grace value above 0 to change anything; read at call time via bookArrivalGraceLive() (config/feature-gates.js). Off = today's strict drive+15-minute travel-gap offer/commit, byte for byte. On: (1) the offer keeps a slot the strict gap would drop when the day's whole-route arrival simulation certifies the technician arrives within grace of the slot's start — waived ONLY against the PREVIOUS assigned committed stop (never a real window overlap, never a live hold, never the NEXT stop's side, never an unassigned/other-technician stop) and only when every other neighbour clears the strict gap; (2) find-time.js's packCapacityEnds now checks BOTH route neighbours of a candidate under that same rule (it used to test the previous-side pick against the previous stop only and the next-side pick against the next stop only, so picks that crowded the OTHER neighbour survived find-time and were dropped by /book's own mirror, emptying whole days); (3) the commit's strict pre-verify travel probe accepts exactly those waived previous-side clashes and verifyArrivalCapacity enforces the same grace bound, so offer and commit agree in both directions; (4) the offer's signed slot_sig carries a distinct policy tag (BOOK_ARRIVAL_GRACE_OFFER_POLICY, utils/slot-offer-token.js) and the EXACT grace that justified it (v3 field shape `<exp>.<grace>.<sig>`, only when grace > 0), so a flip between mint and confirm — either direction — fails the signature into the standard pick-your-time-again 409. The phone agent, public reschedule (its rebooker commit still runs the strict probe), office Find-a-Time, Intelligence Bar and auto-dispatch never opt in and are unaffected. Kill switch: unset it.)
 *   GATE_BOOK_PREFERRED_TIME=true (/book "Can't find a time?" block under the time picker: text-our-team link plus a preferred day/time request form -> POST /api/booking/preferred-time, which files an internal lead + one admin bell, and the lead closes itself as 'handled' (neither won nor lost, one admin FYI) when the customer later books online. Sends NOTHING to the customer (no SMS, no email, no confirmation text) and retires any open abandoned-booking intent for the same phone/session so the recovery worker cannot text them either. Strict opt-in in EVERY environment, read at call time via bookPreferredTimeLive(); the client learns it from GET /api/booking/config `preferred_time`. Off = the generic 404 on the POST and no block on the page.)
 *   GATE_BLOG_READ_DEPTH=true   (anonymous, cookie-free blog scroll-depth counter — POST /api/public/blog-read-depth accepts a no-cors beacon from the hub + spoke blog posts and upserts an aggregate daily count keyed by site/path/milestone; owner-approved 2026-09-27, "E2: cookie-free read-depth counts", extends the 2026-07-16 pre-consent Cloudflare-counter exception. Dark = the generic unknown-route 404 for EVERY request to the path, before the route's own rate limiter, per the house dark-GATE_* contract. No cookies, no IP, no per-visitor identifier is ever stored — see docs/public-route-contracts.md.)
 *   GATE_VISIT_PREP_PHOTOS=true (server-only dark foundation: customer attaches photos + a short note to a specific upcoming visit from the public /appointment/:token page — POST /api/public/appointment/:token/photos, plus an additive prepPhotos summary on the existing GET. Strict opt-in, read at call time via visitPrepPhotosLive(). The appointment-page entry ALSO needs GATE_APPOINTMENT_PAGE (it rides that router). The Waves app entry — POST /api/schedule/:id/prep-photos and the prepPhotos field on GET /api/schedule/next — needs only this gate; flipping it opens both entry points. Off = the generic 404 on both POST routes: the anonymous appointment-page route answers it before any body parse (visitPrepPreParserGuard, mounted ahead of the shared parsers in index.js); the authenticated app route answers it after the schedule router's normal authentication and shared parsers (a logged-in route exposes nothing to an anonymous probe), before its own limiter and multipart parse. Neither GET payload carries a prepPhotos key. Surfaces when on: the appointment-page box, the app's Send photos button, the tech Visit Brief's Customer flagged block, the stop chip, and the office feed item. Sends nothing to a customer.)
 *   GATE_SMS_LINK_WRAP=true (every portal link in an outbound customer/lead SMS becomes a tracked /l/<code> short link stamped to the text it went out in, so clicks show for ALL texts including manual ones typed with a full link — services/messaging/sms-link-wrap.js, wired at the sendCustomerMessage choke point before countSegments. Strict opt-in, read at call time via smsLinkWrapLive(). Customer/lead SMS only, never internal or MMS bodies, never non-portal hosts or links already /l/; any shortener error keeps the original link and logs a warn — never blocks a send. Dark = every body byte-identical to today.)
 *   GATE_OUTLINK_TRACKING=true (prep guides: every link to an OUTSIDE site — Amazon, Chewy, Elanco, Bravecto, ... — in the prep email and the public /prep/:token page is rewritten at RENDER time to /go/<code> on the portal host, which logs the click (template key, prep visit, customer, sha256 ip hash, UA; bots skipped) and 302s to the exact original URL. Destinations are pre-registered outbound_links rows keyed by a hash of the URL — the route never reads a URL from the request, so it is not an open redirect — and are never tagged or altered. Own-site, portal, mailto and tel links are untouched; the prep PDF keeps direct links; template content is never edited. Strict opt-in, read at call time via outlinkTrackingLive(). The /go route itself stays live in every state so links already sent keep working after the gate is turned off. Off = byte-identical to today. Sends nothing to a customer.)
 *   GATE_VISIT_PREP_PEST_READ=true (PR 5 — automatic pest read of a visit-prep submission's photos, dark. Strict opt-in, read at call time via visitPrepPestReadLive(); ALSO requires GATE_VISIT_PREP_PHOTOS and GATE_VISIT_FACTS live (the tech facts block is the only place a read is shown). Triggered from services/visit-prep.js's createVisitPrepSubmission — the ONE place a submission is created — fire-and-forget AFTER the submission's own transaction commits, never on the request path. A submission whose visit is a pest-only service (pest-production-calibration.js isPestOnlyServiceType — never a WDO inspection or assessment; a grouped stop counts if ANY live member at the same physical stop is), runs the same photo-id-v2 identifyPestV2 the app's Photo ID route calls and stores the result in pest_identifications with source='visit_prep', mode='internal' (already an allowed mode — no migration on that table). Lawn / tree & shrub / anything else resolves straight to read_status='unsupported', no engine call. VISIT_PREP_READ_DAILY_CAP (default 40) is this feature's OWN cap, separate from Photo ID's; a capped or failed read never blocks the submission — the technician still gets the photos, just with read_status='failed'. See docs in services/visit-prep-pest-read.js.)
 *   GATE_VISIT_PREP_PLANT_READ=true (sibling of GATE_VISIT_PREP_PEST_READ — automatic lawn / tree & shrub read of a visit-prep submission's photos, dark. Strict opt-in, read at call time via visitPrepPlantReadLive(); ALSO requires GATE_VISIT_PREP_PHOTOS and GATE_VISIT_FACTS live, same as the pest read. Triggered from the SAME single place, services/visit-prep.js's createVisitPrepSubmission, as its own independent fire-and-forget call — never disturbs the pest-read or tech-alert hooks there. A submission whose stop is a strict lawn-only or tree & shrub-only service (visit-prep-plant-applicability.js isLawnOnlyServiceType/isTreeShrubOnlyServiceType — never WDO, termite, or a Waves Assessment) runs the merged photo-id-v2 lawn/plant engine (identifyPlantV2, photo-id-v2/plant-engine.js — L3, no customer route yet) and stores the workup on the submission's own `read_result` jsonb column (no second table; the pest read's `read_ref` is untouched). A combined Lawn & Pest stop (one combined service_type such as "Lawn Care + Pest Control", or separate pest and lawn / tree & shrub members) gets BOTH reads under ONE claim (services/visit-prep-combo-read.js, read key 'combo:<subject>') only while BOTH this gate and GATE_VISIT_PREP_PEST_READ are live (owner ruling 2026-09-30); with one dark the one live engine reads that stop alone; the combo read counts 2 against the daily cap (two vision calls). Anything else resolves straight to read_status='unsupported', no engine call. Shares the pest read's SAME VISIT_PREP_READ_DAILY_CAP (default 40) and the same advisory lock key — deliberately ONE cap across both engines, not a second one; a capped or failed read never blocks the submission. See docs in services/visit-prep-plant-read.js.)
 *   GATE_VISIT_PREP_READ_SWEEP=true (visit-prep read recovery sweep, dark. Strict opt-in via visitPrepReadSweepLive(); ALSO requires a live read engine (visitPrepPestReadLive() or visitPrepPlantReadLive()). Every 15 minutes (scheduler.js, checked BEFORE the cron lock, so off = no query, no write) it re-runs the same dispatchVisitPrepRead (services/visit-prep-read-dispatch.js, which runs only live engines) for at most 10 submissions from the last 14 ET days on still-upcoming, join-eligible visits: read_status 'none' older than 15 minutes (never attempted: photo load failed, claim error, stop moved), 'unsupported' where a live engine now reads the stop, and a 'done' or 'failed' read made by the wrong engine or subject for the stop as it is now (released to 'none', then re-read; a row checked and needing nothing is skipped for an hour). Pending rows, and failed rows on the line they failed on, are never retried. One retry per row per case, per settled attempt for a stale read (activity_log markers); each retry claims only from the status it selected and counts against VISIT_PREP_READ_DAILY_CAP on the ET day it runs, like a first read. A batch with failed retries fails the job run (job_health).)
 *   GATE_CALL_COMMERCIAL_DICTATED_BOOKING=true (owner ruling 2026-09-30: a commercial job staff dictate on the call and the caller accepts, with a price agreed, auto-books on INBOUND calls (outbound waits for staff identity independent of the speaker labels) instead of always going to the office. The staff commitment quote AND the caller's acceptance quote must each appear word for word in a turn of their own speaker (call-reschedule-agreement.js groundRescheduleAgreement, reused unchanged); a missing/unlabeled transcript or a quote only in the other speaker's turn fails closed. Also needs GATE_CALL_AGENT_COMMIT_BOOKING (its kill switch) and GATE_CALL_AGENT_COMMIT_TRUSTED_LABELS. Only clears commercial_requires_quote — capacity, address validation, unit checks and the on-the-hour rule still apply, and no price agreed still goes to the office. Strict opt-in, read at call time via callCommercialDictatedBookingLive(). Off = byte-identical. hasAgentCommittedEvidence is untouched. See services/call-commercial-dictated-booking.js.)
 *   GATE_CALL_EXTRACTION_SYSTEM_PROMPT=true (call extraction V2 sends its rules and output contract as a static system part and only the call's own facts and transcript as the user message, so the provider can cache the rules across calls. Same rules, different order and channel: its calls are their own prompt-version cohort (`s`, or `b` with the agent-proposed-slot block). Strict opt-in, read once per call via callExtractionSystemPromptLive(). Off = the one-message prompt, byte-identical. Rollback: unset.)
 *   GATE_CALL_COMMERCIAL_ASSESSMENT_BOOKING=true (owner ruling 2026-10-06: a commercial Waves Assessment that Waves staff book on the call with NO price discussed auto-books, on OUTBOUND callback calls (lead_auto_bridge) as well as inbound, instead of always going to the office. Only the Waves Assessment catalog row (every service view of the call must resolve to it) and only when no price came up at all; any price mentioned goes to the priced path (GATE_CALL_COMMERCIAL_DICTATED_BOOKING), unchanged. The staff commitment and the caller acceptance are grounded word for word in the right speaker's turns (call-reschedule-agreement.js), including the shape where STAFF proposes the day and time, the caller says yes and staff then commits ("How does noon on Thursday sound?" / "Perfect." / "I'll book you for that"), which has its own extraction instruction while this gate is on. On an OUTBOUND recording the speaker labels are LLM-inferred and have swapped, so staff identity is proven independent of the labels: an Agent-labeled turn says "this is <name> with|from|at Waves" and no Caller-labeled turn does; otherwise it holds. Also needs GATE_CALL_AGENT_COMMIT_BOOKING (its kill switch) and GATE_CALL_AGENT_COMMIT_TRUSTED_LABELS. OUTBOUND calls qualify only as lead callback bridges (call metadata.type lead_auto_bridge) AND only when outbound booking creation itself is on: GATE_CALL_OUTBOUND_BOOKING plus V2 routing in enforce mode (CALL_EXTRACTION_V2_ENABLED=true and CALL_EXTRACTION_V2_DRIVES_ROUTING=true or CALL_TRIAGE_ENFORCE_V2_GATES=true); this gate never authorizes outbound creation by itself, and the routing lane and the creation path read one predicate (outboundAutoBookingEnabled). Only clears commercial_requires_quote and the advisory card still files; the on-the-hour rule, capacity, address validation and unit checks still apply. Strict opt-in, read at call time via callCommercialAssessmentBookingLive(). Off = byte-identical, outbound stays excluded. See services/call-commercial-dictated-booking.js.)
 *   GATE_LEAD_EMAIL_LINKS=true (Activity timeline only: also lists email that was sent to a prospect before they became a customer, matched by the lead / estimate the send recorded (email_messages.lead_id / estimate_id) through leads.customer_id and estimates.customer_id, not by address. Strict opt-in, read at call time via leadEmailLinksLive(). Dark = the timeline lists exactly what it did before. Recording the link on each send is not gated (additive columns).)
 *   GATE_RATE_REVIEW=true (annual rate review RANKING backend, plan annual-rate-review-2026-09-30 step 2: the monthly 1st-of-month job (scheduler.js, 6:20 AM ET) ranks every active recurring plan line whose anniversary falls in the following month into rate_review_snapshots (current rate per billing lane, today's list rate, treatment-minute median, revenue/hour, band A-D, whole-dollar proposal, exception flags) and sends ONE ACT:/OK: ops email to contact@; admin-only read routes + a recompute POST under /api/admin/rate-review. Strict opt-in, read at call time via rateReviewLive(). Dark = the cron tick returns before any query, the routes answer 404, nothing is written. The ranking never writes a rate or sends a customer anything. The APPLY lane (services/rate-review-apply.js, step 3) rides the same gate: an admin POST creates draft notice rows for approved rows (nothing sent — the comms lane sends), and the nightly 3:10 AM ET job writes the noticed rate on its effective date for SENT notices (per-application visits + per_application_fee + ledger slice, monthly dues + slice, or the prepaid term's next_term_prepay_amount), one transaction per notice, holds belled. Off = the apply tick returns before any query and the schedule route answers 404; customers keep the lower, current rate. The notice-sending lane is a later PR.)
 *   GATE_PLAN_RATE_LEDGER_RECONCILE=true (nightly plan-rate ledger invariant reconcile, 6:47 AM ET, services/plan-rate-ledger-reconcile.js: every live customer whose customer_plan_rates lines no longer add up to customers.monthly_rate is re-checked under the customer-comms lock and the customers row lock; a shortfall is parked in the 'unattributed' line (source invariant_repair), an overshoot is never deleted, and each distinct gap raises one Billing alert (at most 5 new a run). Never changes the billed rate, never charges, never messages a customer. Strict opt-in, read at call time via planRateLedgerReconcileLive(), which ALSO needs GATE_PLAN_RATE_LEDGER. Ships DARK; off = the tick returns before the cron lock: no query, no write, no alert.)
 *   GATE_ADMIN_MFA=true (staff two-step sign-in: a staff member who has set up an authenticator app must enter its 6-digit code (or a single-use recovery code) after the password before a session is issued, and a session minted without that step is refused; the enrollment page /admin/two-step and its /api/admin/auth/mfa routes answer only while on. Read at call time via adminMfaLive() in server/services/staff-mfa.js; off = login, /me and every staff session are exactly as before, whatever was enrolled, so unset is the kill switch.)
 *   GATE_ADMIN_MFA_ENFORCE=true (needs GATE_ADMIN_MFA: an ADMIN with no authenticator set up is held on the two-step enrollment page — every other staff route answers 403 MFA_ENROLLMENT_REQUIRED — until they finish it. Read at call time via adminMfaEnforceLive(); unset = enrollment stays optional.)
 *   GATE_STAFF_GOOGLE_SIGNIN=true (owner 2026-11-02: staff can sign in with a company Google account. The sign-in page shows Sign in with Google; the server runs Google's code flow (state, nonce, PKCE), checks Google's signed ID token (company domain from GOOGLE_STAFF_SIGNIN_DOMAINS, verified address) and accepts only the Google account the owner linked to an active staff member on the Team tab, pinned to Google's account id at the first sign-in. The session then follows the password path: an enrolled staff member still enters the authenticator code. Needs GOOGLE_STAFF_SIGNIN_CLIENT_ID and GOOGLE_STAFF_SIGNIN_CLIENT_SECRET. Read at call time via staffGoogleSigninLive(), strict 'true', dark by default; off = the button and the Team tab field are hidden and every /api/admin/auth/google route answers 404. Owner 2026-11-22 "press": while on, the Team tab's Hired button also shows on a prospective technician row that has a linked company Google address and never held a sign-in, and one press makes that row an active account that signs in with that address only (no password, no link, no email). Sends nothing to anyone.)
 *   GATE_STAFF_DEFAULT_DENY=true (owner 2026-10-02: a technician-role staff login reaches ONLY the routes on server/middleware/technician-scope.js — own schedule/visits, own timesheet, texts with own-visit customers, promises, protocols, documents, pay-growth, knowledge READ, equipment/inventory READ; every other staff route is a 403 before it runs. Off = today's behavior plus a once-per-route "[staff-scope] would-deny" log line so the production log shows real technician use before the flip. Admins are never affected. docs/technician-reachable-routes.md is the rendered list.)
 *   GATE_SERVER_DICTATION=true (every staff voice-to-text mic goes through our own transcriber: the mic records a clip and POSTs it to /api/tech/dictation, which hears it with `gpt-transcribe` primed with a server-built word list (the named customer, active technicians, catalog products, service names, pest and lawn terms) instead of the browser's speech recognition, which on iPhone is Apple dictation and mishears names, products and pests. Words appear after the mic stops, not live. Strict opt-in: exactly 'true' in every environment, read at call time via serverDictationLive(). Ships DARK; off = the endpoint answers 404 / {available:false} and every mic keeps today's browser behavior.)
 *   GATE_REPORT_PLAN_RESCHEDULE=true (service report, owner ruling 2026-10-06: "Your plan" and "Your upcoming visits" become one section, and each upcoming visit gets a Reschedule button that opens the customer's self-serve /reschedule link. The server adds rescheduleUrl to each visit and `merged: true` to upcomingVisitsCard; a link is reused, never minted again on each view, and is null when the visit is too close to move or the link cannot be built. Needs GATE_REPORT_UPCOMING_VISITS, which supplies the visits. Strict opt-in: exactly 'true' in every environment, read at call time via reportPlanRescheduleLive(). Ships DARK; off = the report payload and page are byte-identical to before and the two sections stay separate. Sends nothing to a customer.)
 *   GATE_LAWN_REPORT_CLARITY=true (lawn service report, owner ruling 2026-10-08, one gated change left: "Your plan" on a LAWN report lists only the next upcoming lawn visit at the report's property (needs GATE_REPORT_UPCOMING_VISITS; merged or standalone); other service lines are unchanged. The ruling's other half is permanent and ungated since 2026-10-09: a water-in instruction frozen at completion for a customer with NO sprinkler head type or measured rate on file states the AMOUNT and no minutes ("Water in today's treatment with about ½ inch by Fri 8 PM"), and the LIVE banner adds one line inviting the customer to add their sprinkler setup (banner.setupLine, stripped from the PDF, static and text renders). Strict opt-in: exactly 'true' in every environment, read at call time via lawnReportClarityLive(). Ships DARK; off = byte-identical plan card. Sends nothing to a customer.)
 *   GATE_DICTATION_LIVE_WORDS=true (owner 2026-11-06: while a staff member talks into a mic, their words show in a small bubble beside it. The browser sends the same audio over the staff socket to our server, which relays it to OpenAI's live transcription (`gpt-live-transcribe`, about $0.017 a minute on top of the recorded clip). The bubble is only a preview: the final words still come from the recorded clip (POST /api/tech/dictation) and replace it. Needs GATE_SERVER_DICTATION and OPENAI_API_KEY. Strict opt-in: exactly 'true' in every environment, read at call time via dictationLiveWordsLive(). Ships DARK; off = no live session opens and every mic behaves as before. Nothing is stored; no words are logged.)
 *   GATE_DICTATION_CLEANUP=true (owner 2026-11-28 "ok do all": runs an optional gpt-5-mini cleanup pass on raw staff dictation in POST /api/tech/dictation — strips filler words like "um/uh", fixes punctuation/run-ons, and applies spoken self-corrections like "Tuesday, no wait Wednesday", about $0.0003/clip or ~$0.30/mo at 30 clips/day. Skips short clips (<12 chars) and any clip mentioning money/prices; fails open to the raw transcript on timeout/error/truncation; store:false, nothing logged. Needs GATE_SERVER_DICTATION and OPENAI_API_KEY. Strict opt-in: exactly 'true' in every environment, read at call time via dictationCleanupLive(). Ships DARK; off = raw transcript unchanged. Kill switch: unset.)
 *   GATE_SERVICE_SHEET_PRICE_SCOPE=true (owner 2026-10-26 "Build it as shown", bug 4 of the 10-24 price audit: the service-line sheet (MobileServiceEditModal, phone checkout and the Dispatch checkout's service line) asks "This appointment only / This and following appointments" when a recurring-series visit's price is edited, the same choice Edit appointment offers, and posts it as priceServiceScope. Needs GATE_EDIT_APPT_PRICE_SERVICE_SCOPE too: /series-summary answers canScopeSheetPrice:true only when both are on. Strict opt-in, read at module load via isEnabled('serviceSheetPriceScope'); off = the sheet asks nothing and posts no scope, exactly as before. Kill switch: delete the variable.)
 *   GATE_PAYROLL_MERCURY_STATUS=true (basic payroll option A, owner plan 2026-10-30: Waves works out each W-2 paycheck and Mercury sends it only after the owner approves it in the Mercury app. Needs GATE_PAYROLL. This is the read-only half: the 15-minute poller that reads each payment's approval request and transaction from Mercury, the recipient check when a Mercury recipient id is saved on a technician, the warnings before a send, and the payment chips on the pay run. Needs the env MERCURY_API_TOKEN (a custom token with read scopes and Send Money with Approval) and MERCURY_ACCOUNT_ID; MERCURY_API_BASE defaults to https://api.mercury.com/api/v1. The token, account number, routing number and any Mercury answer are never logged or stored. Read at call time via payrollMercuryStatusLive(), strict 'true', dark by default; off = no Mercury call at all and every payroll output and route is byte for byte today's; rollback = unset. Sends nothing to a customer or staff member.)
 *   GATE_PAYROLL_MERCURY_PAY=true (basic payroll option A, owner plan 2026-10-30. Needs GATE_PAYROLL and GATE_PAYROLL_MERCURY_STATUS. Turns on Send to Mercury and Send again on a finalized pay run: for each bank-transfer paycheck with a Mercury recipient id the portal asks Mercury for an APPROVAL REQUEST (POST request-send-money); no money moves until a different Mercury user approves it in the Mercury app, and the portal never calls Mercury's direct send. A request is never sent twice by code: a lost answer becomes an 'unknown' payment the owner resolves. Read at call time via payrollMercuryPayLive(), strict 'true', dark by default; off = no request is ever made; rollback = unset (existing payment rows stay and still block a void).)
 *   GATE_BUG_ID_EXTENSION=true (owner 2026-10-31, "Let's do the insect identification": the Chrome extension's bug identifier, POST /api/public/bug-id-extension/identify. Anonymous and worldwide, so no lead capture, no pricing, no row and no stored photo; 1–3 photos go to the v2 species-catalog pest engine (identifyPestV2, Gemini-only ladder, as the customer app) and only its customer-facing v2 answer comes back. Paid vision per request, bounded by 6/hour and 15/day per IP plus one worldwide daily cap of its own (PUBLIC_LLM_DAILY_CAP_BUG_ID_EXTENSION, default 100, bucket bug-id-extension) that counts whatever GATE_PUBLIC_LLM_SHARED_CAP says and fails closed. Read at call time via bugIdExtensionLive(), strict 'true', dark by default; off = the whole /api/public/bug-id-extension surface answers 404 before cors(), any limiter or body parser. Sends nothing to anyone. Kill switch: unset.)
 *   GATE_TECH_SNAP_ID=true (Waves Vision "Snap-to-ID" button in the tech Intelligence Bar: enables GET /api/tech/snap-id {enabled:true} and POST /api/tech/snap-id/analyze for 1-tap photo identification of pests, weeds/lawn issues, chemical labels, and gate codes with deterministic Waves protocol lookup from protocols.json. Stateless: stores no photos, writes no DB or customer records, and sends no customer messages. Has a gate as a paid vision API spend guard [Gemini vision primary, Claude vision fallback] and instant kill switch. Read at call time via techSnapIdLive(), strict 'true', dark by default; off = GET reports {enabled:false} and POST answers 404, zero vision calls. Kill = unset.)
 *
 * In development, most gates are OPEN by default so you can test locally.
 * Customer-facing auto-send gates still require explicit opt-in everywhere.
 *   GATE_CALL_RECORDING_CARD_PAUSE=true (owner 2026-11-16 "ok build all", live-call suite part 9: while card details are spoken on a live-transcribed call, the call recording pauses for 90 seconds. When a stored utterance says "card number", "credit card", "debit card", "card ending", "expiration date", "security code", "CVV", "CVC" or "code on the back", or the live scrub masked a card number, the Dial recording on the caller's call is paused by REST (silence, so it stays aligned with the live text) and resumed at the end; a later trigger only moves the end out. State is call_log.metadata.live_transcription.card_pause. Needs GATE_LIVE_CALL_TRANSCRIPTION on. Read via isEnabled('callRecordingCardPause') at boot, strict 'true', dark by default; off = no recording change and nothing new required. RISK: if a resume fails, the rest of that call's recording is silent and the post-call transcript loses it; the gate is the instant off switch. Sends nothing to a customer; no paid call beyond the Twilio REST update. Kill: delete the variable.)
 *   GATE_TECH_REWARDS_SCOREBOARD=true (owner 2026-11-20, Tech Rewards plan D5-4: a technician sees their own rewards scoreboard on the Staff page, tab Scoreboard under Time: the live season score and its five parts, review rate, commission year to date, season bonus estimate and next stay bonus date, all labeled estimates where they are. Under the board, D5-6: their yearly pay statement, the amounts on their finalized paychecks by pay date. Own numbers only; another technician's id answers 403. Named risk: it shows pay estimates, and a wrong number creates a pay expectation, so the owner checks the numbers first in Staff > Team > Scoreboard preview, which works with this off. Read at call time, strict 'true', dark by default; off = GET /api/tech/rewards-scoreboard answers 404 and the tab is hidden. Pays, sends and files nothing; rollback = unset)
 *   GATE_TECH_REWARDS_STAY_BONUS=true (owner 2026-11-27 Waterfall lock / Scorecard PR 6: pay runs add the flat anniversary stay bonus to an active W-2 field technician's check as an open pay line: $1,500 at 1 year, $3,000 at 3 years, $5,000 at 5 years (replaces earlier 2%/4%/8% draft), each once. The first ready pay run dated on or after the anniversary (up to 60 days after) writes it, covering the prior 12 months for regular-rate overtime. A bonus that is not ready waits for the next run, shows as a note on the pay run, and never holds a pay run. Needs GATE_PAYROLL_PAY_LINES. Named risk: it adds money to technician checks; taxable wages and counts in the regular rate. A paid line never changes. Read at call time via techRewardsStayBonusLive(), strict 'true', dark by default; off = no stay bonus line is written and every open one comes off the next pay run, paid lines stay; rollback = unset. Owner flips.)
 *   GATE_TECH_REWARDS_MONTHLY_BONUS=true (owner 2026-11-27 Waterfall lock / Scorecard PR 6: pay runs add Monthly Scorecard v2 flat score bonuses — $100 Silver (80-89), $200 Gold (90+), $300 on the 3rd+ consecutive Gold month, due the first Friday after month end from Jan 2027 on — and the September busy-season top prize — $500 flat for Gold in >=5 of 6 months Mar-Aug, skipped if the tech elects 2 paid days off, due the last Friday of September from 2027 on — as open pay lines (monthly_score_bonus, season_top_prize) for active W-2 field technicians employed on payday. Retires skipped $300 December gift and superseded v1 % season bonus. Needs GATE_PAYROLL_PAY_LINES. Named risk: it adds money to technician checks; taxable wages and counts in the regular rate. Read at call time via techRewardsMonthlyBonusLive(), strict 'true', dark by default; off = no monthly/top-prize line is written and every open one comes off the next pay run, paid lines stay; rollback = unset. Owner flips.)
 *   GATE_MAIL_HOME_PAGE=true (owner 2026-11-22, mailer step 2c: the page of one new home on the county deed list, GET /api/public/home/:token, opened from the QR code on a later postcard. It answers with the home's address and its stored quarterly pest plan price, and counts a real open. Off = every request, a real token too, gets the same 404 as an unknown token. It is a new public link page. Read at call time via mailHomePageLive(), strict 'true', dark by default. Nothing is sent. Kill = unset.)
 *   GATE_PAYROLL_PRODUCTION_SHARE=true (owner 2026-11-24, technician production share PR 2 (Technician Terms v3, "Production share"): a pay run adds a "Production share" earning line to the check of a W-2 technician who has production share settings in force for the pay week: the rate times the credited production above the bar, from production-share.js shareForWeek, paid on the Friday check for its own pay week. It is taxable wages and counts in the federal regular rate for its own week (the half-time premium on the share, share / hours worked x 1/2 x overtime hours, rides on the same check through payroll-regular-rate.js). The check stores production_share_cents and a frozen snapshot of the credit (calc_snapshot.productionShare); a stop marked needs review pays $0 and the draft says how many stops need review. The pay stub, run table, run CSV, run totals, the Tech Rewards pay dating, the yearly statement and the tax package W-2 CSV carry it. Needs GATE_PAYROLL; works with GATE_PAYROLL_PAY_LINES on or off. Named risk: it adds money to technician checks. Read at call time via payrollProductionShareLive(), strict 'true', dark by default; off = no share is worked out and every pay run output is byte for byte today's for checks drafted with it off; a check drafted with it on keeps showing what it stored; rollback = unset. Pays, sends and files nothing; the owner finalizes every run and makes every payment himself.)
 *   GATE_MAIL_HOME_TEXT_BOOK=true (owner 2026-11-23, mailer step 2d-3: the new-home postcard prints "Text 101 EXAMPLE to (941) 297-2817". A text to one of the four office lines (Lakewood Ranch, Parrish, Sarasota, Venice) whose body is the house number and street name of a live home on the new-home mail list (a street type and a ZIP are accepted) gets one auto-reply from the same line with that home's short link, https://portal.wavespestcontrol.com/nh/<slug>, once per sender and home per 24 hours. It texts a person, so the flip is the owner's. Also needs GATE_MAIL_HOME_PAGE (the page the link opens). Off = the text is handled as any other inbound text. Read at call time via mailHomeTextBookLive(), strict 'true', dark by default. Kill = unset.)
 *   GATE_ALERT_CLEAR_AGENT=shadow (owner 2026-11-26, alert clear-up agent PR 1: every 10 minutes an agent reads each open admin bell alert about a customer text, email, voicemail or missed call (category inbound_sms, inbound_email, voicemail_callback or missed_call, not Claude-queue rows) with what happened after it, and records in alert_clear_verdicts whether the work is done: answered, nothing_to_answer or still_owed. Plain rules go first; a staff text, a sent staff email or a human-answered call after the alert is the answer, and an alert that says we owe a quote, callback or promise is never closed by the model. Anything else is one paid Claude Sonnet read, capped per day (ALERT_CLEAR_AGENT_DAILY_CAP, default 150); code checks the record the model names as proof. SHADOW ONLY: it closes, edits and rings no notification and texts, emails and calls no one. It has a gate because each read is a paid API call. Off unless the value is exactly `shadow`; any other value is off and no query runs. Read at call time via alertClearAgentMode(). Kill: unset.)
 *   GATE_TECH_FIELD_PHOTO_ID=true (owner 2026-11-28, Field Tech Hub PR 3: enables POST /api/tech/pest-id for 1-tap technician Bug Snap-to-ID using Gemini-first pest-identification.js (~$0.002/photo; ~$0.03-$0.06/mo at 15-30 field photos/mo). Never sends customer messages or writes customer records; termites carry an "Inspection confirms" guidance line. Has a gate because each call incurs paid vision API spend. Read at call time via techFieldPhotoIdLive(), strict 'true', dark by default; off = 404 { enabled: false }, zero vision calls. Kill = unset.)
 *   GATE_TECH_FIELD_COACH=true (owner 2026-11-28, Field Tech Hub PR 3: named instant kill switch for the low-cost Field Coach AI on tech phones (~$0.33-$1.50/mo on Sonnet/Luna via INTELLIGENCE_BAR_TECH_MODEL, replacing expensive Opus). Has a gate because each query incurs paid model spend. Read at call time via techFieldCoachLive(), strict 'true', dark by default; off = deterministic free chips only. Kill = unset.)
 *   GATE_TECH_TRUCK_PHOTO_CHECK=true (owner 2026-11-27, Monthly Scorecard v2 PR 4: enables payday 7-angle truck photo capture and automated Gemini 4 Carbon vision scoring with Claude VISION fallback (~$0.22/wk, ~$1-2/mo; 20-set ~$5 pre-launch test needs its own yes). Has a gate because each check incurs paid vision API spend. Read at call time via techTruckPhotoCheckLive(), strict 'true', dark by default; off = tech routes answer 404 { enabled: false }, scorecard returns owner_missing (full points), zero vision calls. Kill = unset.)
 */

const isProd = process.env.NODE_ENV === 'production';
const isTest = process.env.NODE_ENV === 'test';

const gates = {
  // GATE_CALL_REALTOR_BUYER_BOOKING (owner 2026-12-14 "build direct", dark). Boot-log entry only; call-time reader is callRealtorBuyerBookingLive().
  callRealtorBuyerBooking: process.env.GATE_CALL_REALTOR_BUYER_BOOKING === 'true',
  // GATE_AI_CREDIT_KEYS (credit-only API key pool for Anthropic and OpenAI calls, dark). Boot-log entry only; the wrapper is installed at boot by credit-key-pool.js.
  aiCreditKeys: process.env.GATE_AI_CREDIT_KEYS === 'true',
  // GATE_MONEY_NOTICE_CATCHUP (money-notice jobs catch up after one lost tick, dark). Boot-log entry only; the call-time reader is moneyNoticeCatchupLive().
  moneyNoticeCatchup: process.env.GATE_MONEY_NOTICE_CATCHUP === 'true',
  // GATE_REVIEW_ALREADY_REVIEWED (already-reviewed notice + "Already left a review" off reason, dark). Boot-log entry only; the call-time reader is reviewAlreadyReviewedLive().
  reviewAlreadyReviewed: process.env.GATE_REVIEW_ALREADY_REVIEWED === 'true',
  editorialEvidence: gateEnvValue('GATE_EDITORIAL_EVIDENCE'),
  // Billing Email/Text/App preference API; opt-in everywhere and read at request time by the route.
  billingNotificationChannels: gateEnvValue('GATE_BILLING_NOTIFICATION_CHANNELS'),
  // Staff Quick Links receipt picker & SMS kill switch; delivery evidence is recorded even while dark.
  composerReceiptLinks: process.env.GATE_COMPOSER_RECEIPT_LINKS === 'true',
  // GATE_LAWN_PROPERTY_HISTORY: opt-in in every environment. Registered for
  // logGateStatus only; consumers use gateEnvValue at CALL time.
  lawnPropertyHistory: gateEnvValue('GATE_LAWN_PROPERTY_HISTORY'),
  // GATE_APP_PROPERTY_SCOPE: the customer app scopes visits and appointment
  // texts by SAVED PROPERTY (customer_properties) instead of by sibling
  // profile (docs/multi-property-model.md, "App property scope"). Off: the
  // session's propertyId claim is ignored (req.propertyId null),
  // GET /auth/properties answers the profile list, and select-property
  // ignores propertyId — tonight's behavior exactly. Registered for
  // logGateStatus; consumers read it at CALL time (gateEnvValue).
  appPropertyScope: gateEnvValue('GATE_APP_PROPERTY_SCOPE'),
  // GATE_APP_PROPERTY_TEXTS: appointment texts for a NON-primary saved
  // property follow that property's own toggles (property_notification_prefs,
  // ruling-R1 defaults). Off (ruling R5): the sender seams resolve the
  // property decision and record it in property_text_decisions next to the
  // customer-row decision — the shadow log — with zero change to sends. Only
  // meaningful with GATE_APP_PROPERTY_SCOPE on. Consumers read it at CALL
  // time (gateEnvValue).
  appPropertyTexts: gateEnvValue('GATE_APP_PROPERTY_TEXTS'),
  // Registered for startup logging; the planner decides both gates per operation.
  lawnCompletionDefaults: gateEnvValue('GATE_LAWN_COMPLETION_DEFAULTS'),
  propertyServiceAreas: gateEnvValue('GATE_PROPERTY_SERVICE_AREAS'),
  // GATE_CAGE_TWO_SIZES: read at CALL time via cageTwoSizesLive(); this entry is for logGateStatus.
  cageTwoSizes: process.env.GATE_CAGE_TWO_SIZES === 'true',
  // GATE_PEST_PRICE_PHOTO_FACTS: read at CALL time via pestPricePhotoFactsLive(); this entry is for logGateStatus.
  pestPricePhotoFacts: process.env.GATE_PEST_PRICE_PHOTO_FACTS === 'true',
  oneTimePestMemberPerkUnclamp: process.env.GATE_ONE_TIME_PEST_MEMBER_PERK_UNCLAMP === 'true',
  pestLargeHomeBrackets: process.env.GATE_PEST_LARGE_HOME_BRACKETS === 'true',
  mosquitoMisting: gateEnvValue('GATE_MOSQUITO_MISTING'),
  // Registered for startup logging; the completion writer reads it at call time (strict 'true').
  lawnActualsLedger: process.env.GATE_LAWN_ACTUALS_LEDGER === 'true',
  // Lawn delivery recovery sweep. Resuming a confirmed visit's delivery can put
  // a real customer SMS on the wire, so it FAILS CLOSED in every environment per
  // the house rule — a dev box or preview pointed at a production-seeded database
  // must never text a customer on boot. Off → the sweep shadow-logs its candidate
  // count and delivers nothing. Double-gated: the cron also needs cronJobs.
  // gateEnvValue here and in the sweep, so startup logging can never report this
  // safety gate as disabled while it is actually open ('1' / 'on').
  lawnDeliveryRecovery: gateEnvValue('GATE_LAWN_DELIVERY_RECOVERY'),
  // Visit prep photos (dark server foundation). Registered for
  // logGateStatus only; the route and service read visitPrepPhotosLive()
  // at call time below so a flip needs no redeploy.
  visitPrepPhotos: process.env.GATE_VISIT_PREP_PHOTOS === 'true',
  // Visit prep photos — automatic pest read (PR 5). Registered for
  // logGateStatus only; services/visit-prep-pest-read.js reads
  // visitPrepPestReadLive() at call time below (its own strict opt-in,
  // ALSO requiring visitPrepPhotosLive()).
  visitPrepPestRead: process.env.GATE_VISIT_PREP_PEST_READ === 'true',
  // Visit prep photos — automatic lawn / tree & shrub read (sibling of the
  // pest read above). Registered for logGateStatus only;
  // services/visit-prep-plant-read.js reads visitPrepPlantReadLive() at
  // call time below (its own strict opt-in, ALSO requiring
  // visitPrepPhotosLive() and GATE_VISIT_FACTS).
  visitPrepPlantRead: process.env.GATE_VISIT_PREP_PLANT_READ === 'true',
  // Visit prep read — recovery sweep. Registered for logGateStatus
  // only; services/visit-prep-pest-read-sweep.js reads
  // visitPrepReadSweepLive() at call time below (its own strict opt-in,
  // ALSO requiring a live read engine).
  visitPrepReadSweep: process.env.GATE_VISIT_PREP_READ_SWEEP === 'true',
  // SMS portal-link wrap. Registered for logGateStatus only; the choke point
  // reads smsLinkWrapLive() at call time below so a flip needs no redeploy.
  smsLinkWrap: process.env.GATE_SMS_LINK_WRAP === 'true',
  // Prep-guide outside-link click tracking (dark). Registered for
  // logGateStatus only; services/outlink-tracking.js reads
  // outlinkTrackingLive() at call time below.
  outlinkTracking: process.env.GATE_OUTLINK_TRACKING === 'true',
  // Managed Agents session spend cap + interrupt of abandoned sessions (dark).
  // Registered for logGateStatus only; services/agent-control/session-guard.js
  // reads agentSessionGuardLive() at call time below.
  agentSessionGuard: process.env.GATE_AGENT_SESSION_GUARD === 'true',
  // Complete Service: job-matched estimate evidence and reviewed discounts.
  completionServicePricing: process.env.GATE_COMPLETION_SERVICE_PRICING === 'true',
  // Customer reschedule page names the next plan visit's new date beside Confirm (dark).
  // Registered for logGateStatus only; routes/reschedule-public.js reads the env at call time.
  rescheduleNextVisitDate: process.env.GATE_RESCHEDULE_NEXT_VISIT_DATE === 'true',
  // Customer-facing pickers stop at a 16:00 start (dark). Registered for logGateStatus only;
  // scheduling/customer-windows.js reads the env at call time.
  customerLastStart16: gateEnvValue('GATE_CUSTOMER_LAST_START_16'),
  // Customer reschedule page move limits: late-move limit by plan + 2 online moves of a first visit (dark).
  // Registered for logGateStatus only; scheduling/customer-move-limits.js reads the env at call time.
  rescheduleMoveLimits: gateEnvValue('GATE_RESCHEDULE_MOVE_LIMITS'),
  // GATE_RESCHEDULE_CAP_ALL (3 moves per visit per ET day for every customer, one notice per burst of moves, geocode once, dark). Boot-log entry only; the call-time reader is rescheduleCapAllLive().
  rescheduleCapAll: process.env.GATE_RESCHEDULE_CAP_ALL === 'true',
  // Customer selects one available visit; later cadence dates await auto-dispatch ±3 days.
  customerRecurringDispatch: gateEnvValue('GATE_CUSTOMER_RECURRING_DISPATCH'),
  // Payer Phase 2 — NET-terms consolidated statements (accrual core).
  // OFF unless explicitly enabled, in dev AND prod (unlike the dev-open gates
  // below): flipping it on changes invoice behaviour for net15/net30 payers
  // (accrue each visit to one monthly statement instead of instant-invoicing the
  // AP), so it must never turn on silently in tests/dev. due_on_receipt payers
  // — i.e. everyone today — are unaffected at any setting.
  payerStatements: process.env.GATE_PAYER_STATEMENTS === 'true',

  // Portal ACH Auto Pay (2026-07-13): existing customers add a bank account
  // in the portal (Financial Connections first, micro-deposit fallback) and
  // put Auto Pay on it. Opt-in in EVERY environment — it's a customer-facing
  // money surface. OFF also closes a pre-existing leak: the AutopayCard
  // Payment Element minted card_or_bank unconditionally, letting a bank
  // account be saved while the customer saw the CARD consent copy; with the
  // gate off the portal setup-intent route now mints card-only. Kill
  // switch: unset or any non-'true' value. Booking flows stay card-only
  // regardless (owner ruling 2026-07-13); the estimate accept capture has
  // its own gate below (acceptAchCapture, owner ruling 2026-09-01).
  portalAchAutopay: process.env.GATE_PORTAL_ACH_AUTOPAY === 'true',

  // Bank account on the estimate-accept Auto Pay capture (owner ruling
  // 2026-09-01): the recurring per-application and in-lane prepay
  // SetupIntent mints card_or_bank with INSTANT verification only
  // (Financial Connections) — the accept trust boundary stays a live
  // succeeded intent, so a bank that cannot instant-verify falls back to a
  // card in the same session; no micro-deposit pending state at accept.
  // An existing customer whose ach_status is set and not 'active' mints
  // card-only (same precheck as the pay page's capture-setup). The one-time
  // card hold and the /secure appointment-card link stay card-only. Gate
  // off = byte-identical card-only mint and card copy. Customer-facing
  // money surface — fail-closed ==='true' in every environment.
  acceptAchCapture: process.env.GATE_ACCEPT_ACH_CAPTURE === 'true',

  // Portal payment-method removal guard (owner ruling 2026-08-27): the
  // method Auto Pay is using (getAutopaySelectedMethodIds — the charge
  // resolver's pick + the enrollment pointer, expired included) cannot be
  // detached from the portal; the customer replaces it or turns Auto Pay
  // off first. DELETE is side-effect-free under the gate — it never flips
  // customers.autopay_enabled. Gate off = the legacy path (unconditional
  // remove + best-effort, non-transactional Auto Pay disable). Customer-
  // facing money surface — fail-closed ==='true' in every environment.
  portalMethodRemovalGuard: process.env.GATE_PORTAL_METHOD_REMOVAL_GUARD === 'true',

  // Portal card-removal hold notice (owner ruling 2026-09-03): a saved card
  // that secures a FUTURE visit (held estimate_card_holds row, or a fee-
  // agreed appointment_card_requests row) is stamped holdsAppointment on
  // GET /api/billing/cards, and the portal's Remove opens a disclaimer —
  // the visit and its agreed late-cancel fee survive removal, call us or
  // reschedule. Removal is NEVER refused (card-network stored-credential
  // rules: the customer can always withdraw consent). Off = field absent,
  // payload byte-identical. Customer-facing money surface — fail-closed
  // ==='true' in every environment.
  portalCardRemovalHoldNotice: process.env.GATE_PORTAL_CARD_REMOVAL_HOLD_NOTICE === 'true',

  // Negative lifecycle emails (payment.autopay_disabled /
  // payment.method_removed) — the positive counterparts have shipped for
  // months; these fire on the portal Turn-off, portal remove, and the
  // payment_method.detached webhook (Stripe-dashboard removals). Separate
  // from the guard gate so either can run alone. Off = senders no-op.
  paymentMethodChangeEmails: process.env.GATE_PAYMENT_METHOD_CHANGE_EMAILS === 'true',

  // /secure/:token plan-choice step (pay per application vs. annual prepay)
  // on the appointment card-request page. Customer-facing money surface —
  // fail-closed ==='true' in EVERY environment. Gate off: the page payload
  // carries no planContext and /secure renders exactly the card-only
  // experience; the select-plan endpoint 404s (unobservable while dark).
  securePlanChoice: process.env.GATE_SECURE_PLAN_CHOICE === 'true',

  // Plan choice on the invoice pay page (services/pay-plan-choice.js, owner
  // 2026-11-19): pay per application vs. annual prepay on the first invoice
  // of an accepted plan. Customer-facing money surface — fail-closed
  // ==='true' in EVERY environment. Enable with GATE_PAY_PLAN_CHOICE=true.
  payPlanChoice: process.env.GATE_PAY_PLAN_CHOICE === 'true',

  // Standalone "set up Auto Pay" link (owner ruling 2026-09-01): an
  // operator sends an existing customer a tokenized /secure/:token page
  // with no visit attached (kind='customer' rows in
  // appointment_card_requests, 30-day expiry) — card, plus bank account
  // only while GATE_ACCEPT_ACH_CAPTURE is also on (one ACH-capture kill
  // switch for every tokenized capture, judged at mint AND completion),
  // instant bank verification only, same save → consent → enroll tail as
  // every other save surface. Operator-initiated only (Customers page
  // action: copy link, text it via the card_request purpose with the
  // autopay_setup_link template, seeded inactive — and the text ALSO needs
  // GATE_AUTOPAY_CUSTOMER_SMS, since the message type classifies as an
  // Auto Pay customer SMS; the action reports autopay_sms_gate_off
  // otherwise — or email it via the payment.autopay_setup_link email
  // template through the template library). Gate off: the admin
  // action reports gate_off and mints nothing; already-minted links keep
  // working (the gate governs new links). Customer-facing money surface —
  // fail-closed ==='true' in every environment.
  autopaySetupLink: process.env.GATE_AUTOPAY_SETUP_LINK === 'true',

  // Appointment-card fee rail (owner-approved 2026-08-01): auto-charge the
  // no-show/late-cancel fee the /secure lane DISCLOSES against the card it
  // captured, for visits with frozen fee terms on the appointment_card_
  // requests row. Money surface — fail-closed ==='true' in EVERY
  // environment. Gate off: chargeAppointmentNoShowFee returns
  // feature_disabled, cancel previews report feeApplies:false, and every
  // no_show/cancel path behaves byte-identically to today (the fee stays a
  // manual office decision). Frozen terms still stamp while dark so the
  // disclosed amount is enforceable the day the gate lights. Kill switch:
  // unset or any non-'true' value.
  apptCardNoShowFee: process.env.GATE_APPT_CARD_NO_SHOW_FEE === 'true',

  // Sticky cancel window (owner ruling 2026-08-10): a customer reschedule
  // made inside the late-cancel fee window keeps a later cancel chargeable —
  // closes the reschedule-then-cancel fee dodge on BOTH saved-card rails.
  // Money gate: strict opt-in in EVERY environment; while dark, every
  // cancel/preview/reminder path is byte-identical to today (only the
  // updated disclosure copy is live). Enforcement additionally requires the
  // per-row sticky_window_disclosed consent marker, so flipping this never
  // touches legacy consents. Kill switch: unset or any non-'true' value.
  stickyCancelWindow: process.env.GATE_STICKY_CANCEL_WINDOW === 'true',

  // Completion auto-charge for one-time visits whose card came through the
  // /secure lane (owner-approved 2026-08-01): the lane's SMS promises "your
  // card is only charged after service is completed" — this gate makes that
  // charge automatic (dispatch /complete AND the pest-recap closeout path),
  // hard-capped at the accepted_amount FROZEN on the lane row at consent
  // (+ disclosed tax/surcharge; never the live estimated_price, which
  // appointment editors rewrite — Codex #3153 r1) with the same above-quote
  // review routing as the per-application rail. Page-secured rows only get
  // an accepted_amount when the /secure page DISPLAYED the price, which
  // requires GATE_SECURE_PLAN_CHOICE — flip that gate first or completions
  // route to office review instead of charging (Codex #3153 r2). Money
  // surface — fail-closed ==='true' in EVERY environment. Gate off:
  // completion invoices go out as pay links exactly as today. Kill switch:
  // unset or any non-'true' value.
  apptCardCompletionCharge: process.env.GATE_APPT_CARD_COMPLETION_CHARGE === 'true',

  // Reschedule-orphan hold DETECTION (owner lane 2026-08-25): an operator
  // reschedule composed as cancel + fresh create strands the one-time card
  // hold on the dead visit id, so the completion charge misses and a pay
  // link goes out despite a consent-backed hold — silently. With this gate
  // on, a completion whose primary hold lookup misses detects the
  // customer's surviving 'held' hold from the SAME estimate stranded on a
  // cancelled/rescheduled visit (unambiguous 1:1 shape only) and BELLS the
  // office with the operator repair command (ops/agents/
  // repoint-orphaned-card-hold.js). NO money moves and nothing is
  // repointed under this gate — estimate lineage is not a durable
  // reschedule link, so collecting on the hold stays a per-case operator
  // decision through the dry-run-default ops script. Fail-closed ==='true'
  // in EVERY environment. Gate off: completions are byte-identical to
  // today. Kill switch: unset or any non-'true' value.
  cardHoldRescheduleAdopt: process.env.GATE_CARD_HOLD_RESCHEDULE_ADOPT === 'true',

  // Park-on-cancel for one-time card holds (owner ruling 2026-08-26:
  // cancelling a visit with a live hold KEEPS the hold active so it can
  // follow the rebooked visit, instead of releasing it). With this gate
  // on, a cancel that would have released free (outside the fee window,
  // past-start cleanup, or an admin waive that is NOT an offboarding)
  // leaves the hold 'held' on the cancelled visit — the stranded-hold
  // detection lane (cardHoldRescheduleAdopt) bells when the successor
  // completes, and ops/agents/repoint-orphaned-card-hold.js is the mover.
  // In-window late-cancel FEES are unchanged (disclosed policy), consent
  // revocation still releases, and offboarding always releases. Money-
  // adjacent surface — fail-closed ==='true' in EVERY environment. Gate
  // off: cancels release exactly as today. Kill switch: unset or any
  // non-'true' value.
  cardHoldParkOnCancel: process.env.GATE_CARD_HOLD_PARK_ON_CANCEL === 'true',

  // Completion auto-charge for EVERY autopay customer (owner ruling
  // 2026-08-26/27, membership completion-invoice case): completing a visit that carries a
  // collectible SELF-PAY invoice auto-charges the customer's saved Auto
  // Pay method — not just the per-application and appointment-card lanes.
  // The charge is HARD-CAPPED at the same anchor the completion mint
  // prices from (the visit's stamped accepted price, else the membership
  // dues rate for membership-mode customers — completionInvoiceAmount
  // precedence; owner cap ruling 2026-08-27: those ARE the agreed price).
  // An invoice above the anchor, or with no anchor at all, is NEVER
  // charged — it parks with an office bell and keeps the normal pay-link
  // flow. Money-moving surface — fail-closed ==='true' in EVERY
  // environment. Gate off: completions bill exactly as today (invoice +
  // pay link, per-application/appointment-card lanes unchanged). Kill
  // switch: unset or any non-'true' value.
  completionAutopayCharge: process.env.GATE_COMPLETION_AUTOPAY_CHARGE === 'true',

  // Overdue-balance visibility (owner ruling 2026-08-08, Donovan case): the
  // invoice EMAIL carries a "previous balance" note when the customer has
  // other open, live-payer-verified self-pay invoices, so one email surfaces
  // everything owed. Originally EMAIL ONLY (the /pay page was barred from
  // sibling data — pre-push P0 ×2); the 2026-08-16 owner ruling under
  // payIncludeBalance below supersedes that bar for the pay page. The
  // authenticated portal Billing tab (portalPayNow) is the in-app
  // counterpart. Display-only — no money
  // moves under this gate and every underlying invoice stays intact
  // (dunning still ages off each invoice's own due date, so the oldest debt
  // keeps escalating — ruling #2). With payIncludeBalance also on, and only
  // when this invoice's Pay button collects every open invoice, the note
  // points at paying everything from this invoice's link and the attached
  // invoice PDF itemizes the same balance as a "Previous balance" block
  // (with service names; the email reaches only the customer's own saved
  // recipient). A customer under a collections dispute hold gets neither
  // the note nor the block. Customer-facing copy change, so
  // fail-closed ==='true' in EVERY environment. Gate off: emails and
  // their PDFs byte-identical to today.
  balanceVisibility: process.env.GATE_BALANCE_VISIBILITY === 'true',

  // Completion full-balance Auto Pay pull (owner ruling 2026-08-08: "when
  // autopay runs after a visit and the customer also has an old unpaid
  // balance, take everything they owe"). After a completion auto-charge
  // SUCCEEDS on the visit's own invoice, sweep the customer's OTHER open,
  // already-delivered self-pay invoices oldest-first through the same
  // chargeInvoiceWithSavedCard authority — one charge per invoice, each
  // capped at that invoice's own current amount, so every existing lock/
  // surcharge/ledger/receipt rail applies unchanged and a decline stops the
  // sweep (the remaining invoices keep their pay links + dunning exactly as
  // today). Money surface — fail-closed ==='true' in EVERY environment.
  // Kill switch: unset or any non-'true' value.
  completionBalanceSweep: process.env.GATE_COMPLETION_BALANCE_SWEEP === 'true',

  // Pay-page full-balance collection (owner ruling 2026-08-16, SUPERSEDING
  // the "no sibling-invoice data on /pay" P0 and the email-only scope of
  // balanceVisibility above): the public /pay page ITEMIZES the customer's
  // other open self-pay invoices (numbers/dates/amounts — never their
  // tokens) and the single Pay button charges the COMBINED total. One
  // PaymentIntent carries a per-invoice allocation in metadata (the
  // payer-statement pattern); the settle paths mark every allocated invoice
  // paid with its own ledger row, so per-invoice receipts, dunning stops,
  // and reporting all stay per-invoice. Invoices are never merged or
  // re-totalled; admin-stopped-dunning invoices are excluded from the
  // forced total. Money surface — fail-closed ==='true' in EVERY
  // environment. Gate off: the pay page and all pay flows are byte-
  // identical to today. Kill switch: unset or any non-'true' value.
  payIncludeBalance: process.env.GATE_PAY_INCLUDE_BALANCE === 'true',

  // Creation only. Saved packets and issued summary links survive the kill
  // switch. Read at call time.
  get visitCloseout() { return process.env.GATE_VISIT_CLOSEOUT === 'true'; },

  // Creation only: stamped reservations retain their full service capacity
  // through acceptance even after this gate is disabled. Strict opt-in.
  visitCombinedCapacity: process.env.GATE_VISIT_COMBINED_CAPACITY === 'true',

  // Two-program combined visits retired (owner 2026-08-31, follow-through
  // on the 08-28 combo ruling "I want to remove all of these"): with visit
  // groups live, a sold pest + termite-bait pair (and lawn + tree & shrub)
  // schedules as TWO standalone catalog visits the office can group at one
  // stop, instead of one combined row. The termite bait + BOND routes are
  // NOT two programs — the bond is a billing rider on the bait check (one
  // visit is the product; whole-plan per-application pricing divides
  // across it) — and keep combining. The converter reads the env at CALL
  // time so a Railway flip takes effect on the next accept; this entry is
  // the status-listing registration. Fail-closed ==='true'; kill: unset.
  separateComboVisits: process.env.GATE_SEPARATE_COMBO_VISITS === 'true',

  // Service-report cross-sell (owner-approved 2026-08-11): the LIVE web
  // report offers the next service family the customer lacks (pest ↔ lawn
  // only, owner 2026-11-21) with estimator-backed pricing, falling
  // back to an unpriced request-a-quote CTA when property data can't support
  // a real number. Customer-facing pricing surface — fail-closed ==='true'
  // in EVERY environment. Gate off: report payloads carry no crossSell key
  // and every report renders byte-identical to today. PDF/static/sms_preview
  // renders never carry it at ANY setting (the PDF is a pricing-free
  // permanent record and its S3 cache key does not vary on this gate).
  reportCrossSell: process.env.GATE_REPORT_CROSS_SELL === 'true',

  // Warm the property-evidence cache at visit completion so the cross-sell
  // card can price at render (the composer reads cache-only — a customer
  // must never wait on county APIs). Runs the composer itself with a
  // persisting lookup, post-commit and fire-and-forget, so every render
  // suppression also suppresses the spend. External-API + vision spend per
  // completed report on a cold cache — ships dark, owner flips. Inert
  // unless GATE_REPORT_CROSS_SELL is also on. Gate off: completions behave
  // exactly as today and the card keeps falling back to the quote CTA.
  reportCrossSellPrewarm: process.env.GATE_REPORT_CROSS_SELL_PREWARM === 'true',

  // A PRICED cross-sell tap mints a customer-viewable estimate at the exact
  // shown price and the response redirects into the estimate page (slot pick
  // + per-application / pay-in-full acceptance). Customer-facing money
  // surface — fail-closed ==='true' in EVERY environment, and inert unless
  // GATE_REPORT_CROSS_SELL is also on (the tap only exists on a live card).
  // Gate off: taps keep today's request-row + office-bell flow byte-for-byte
  // and the response carries no estimate URL. Quote-mode (CTA) taps keep the
  // request flow at ANY setting.
  reportClickToEstimate: process.env.GATE_REPORT_CLICK_TO_ESTIMATE === 'true',

  // The add-a-service + referral cards on the paid-invoice receipt page and
  // the completed-visit tracker (owner 2026-11-21). Each card is a link into
  // the Waves app (owner 2026-11-22); neither page has a card tap route
  // (services/app-link-cards.js). Customer-facing pricing surface on public
  // token pages — fail-closed ==='true'. Off: neither payload carries the
  // keys. Read at call time, so unsetting it stops the cards in a running
  // process.
  get docCrossSell() { return process.env.GATE_DOC_CROSS_SELL === 'true'; },

  // One unpriced line in the receipt email (opens the Waves app) and the
  // service-report email (opens the report page) about those cards (owner
  // 2026-11-21). Changes customer email copy — dark.
  // Read at call time.
  get docCrossSellEmail() { return process.env.GATE_DOC_CROSS_SELL_EMAIL === 'true'; },

  // "Your plan" section on the LIVE report (owner ask 2026-09-28): an active
  // A stamped estimated_price of exactly 0 bills nothing in every billing
  // lane (owner ruling 2026-09-28). This map entry is for logGateStatus
  // only, same discountStackingLive() convention — the canonical CALL-TIME
  // reader is stampedZeroFreeLive() below (strict 'true'), which
  // billing-lane.js's hasAuthoritativeZeroPrice and the handful of sites
  // that bypass the resolver read directly, so a flip needs no redeploy.
  // Off = byte-identical to today on every path.
  stampedZeroFree: process.env.GATE_STAMPED_ZERO_FREE === 'true',
  // Pay-after-first-visit wording on the estimate page for customers on the
  // card-on-file rail (owner ruling 2026-09-30). This map entry is for
  // logGateStatus only — the canonical CALL-TIME reader is
  // payAfterFirstVisitLive() below (strict 'true'), so a flip needs no
  // redeploy. Off = byte-identical to today.
  payAfterFirstVisit: process.env.GATE_PAY_AFTER_FIRST_VISIT === 'true',
  // Per-item sub-gates of the pay-after-first-visit program (owner ruling
  // 2026-09-30), so each item can roll out on its own. Map entries are for
  // logGateStatus only — the canonical CALL-TIME readers are
  // pafExistingCustomersLive() / pafSetupFeeLive() / pafPrepayLive() /
  // pafTermiteLive() below, each of which ALSO requires the master
  // GATE_PAY_AFTER_FIRST_VISIT. Off = byte-identical to today.
  pafExistingCustomers: process.env.GATE_PAF_EXISTING_CUSTOMERS === 'true',
  pafSetupFee: process.env.GATE_PAF_SETUP_FEE === 'true',
  pafPrepay: process.env.GATE_PAF_PREPAY === 'true',
  pafTermite: process.env.GATE_PAF_TERMITE === 'true',
  // Product-copy lines on the service report (owner-approved 2026-09-28) —
  // "How it works" / "Also labeled for" / "Pets & kids" per applied product,
  // matched against the static reviewed config in
  // server/config/report-product-copy.js. Live view only, like
  // planSummary/nearYou above — PDF/static/sms_preview never carry it at any
  // setting (stripLiveOnlyReportProductCopy), and termite-line reports never
  // get it. This map entry is for logGateStatus only — the
  // canonical CALL-TIME reader is reportProductCopyGateOn() in
  // server/services/service-report/report-product-copy.js.
  reportProductCopy: process.env.GATE_REPORT_PRODUCT_COPY === 'true',

  // Report-lane completion text for a visit that DOES have a bill. The
  // service_report_v1_with_invoice template ("Your {service_type} report is
  // ready … Invoice for today's visit: {pay_url}") has been unreachable since
  // it was written: admin-dispatch computed its pay link but the branch that
  // consumes it required !invoiceCreated, so every report-v1 line with an
  // invoice fell through to the generic service_complete_with_invoice instead.
  // #3166 rewrote the copy of a template nothing could render.
  // Customer-facing copy change on a billed visit — ships dark. Gate off: the
  // report lane keeps standing down whenever an invoice exists and the generic
  // invoice text sends exactly as today. Kill switch: unset or any non-'true'
  // value. The template must ALSO be present and active (probed per send) —
  // gate on, row missing/inactive = unchanged behavior.
  reportV1InvoiceSms: process.env.GATE_REPORT_V1_INVOICE_SMS === 'true',

  // Annual prepay sold from the New Appointment modal on a booking with NO
  // linked quote. Operator-initiated, but it invoices a customer for a full
  // year and sends the pay link, so it ships dark and opt-in in EVERY
  // environment. Gate off: the availability probe answers false, the modal
  // renders no Billing control at all (never an offered choice that silently
  // no-ops — Codex #2921 P2), and the preview endpoint 404s, so the mint can
  // only be reached from Customer 360 as before. Kill switch: unset or any
  // non-'true' value; nothing is minted retroactively when it flips.
  prepayOnBook: process.env.GATE_PREPAY_ON_BOOK === 'true',

  // Add-ons on an annual-prepay-covered visit billed at completion
  // (ADMIN-BUG-R13): with no invoice at all, their own invoice through the
  // shared scheduled mint, pay link + unpaid completion text; any invoice
  // already on the visit, or an unclear amount, gets one office alert
  // instead. logGateStatus only — the completion
  // reads gateEnvValue('GATE_ANNUAL_PREPAY_ADDON_BILLING') at CALL time.
  // Off: the covered visit bills nothing for its add-ons, as before.
  annualPrepayAddonBilling: gateEnvValue('GATE_ANNUAL_PREPAY_ADDON_BILLING'),

  // Switching an ALREADY-ACCEPTED per-application customer to annual prepay
  // from the appointment sheet — the "changed their mind on site" case
  // (owner ask 2026-08-12). Opens the same prepay-on-book preview + Customer
  // 360 mint on an ESTIMATE-ORIGIN series, which the preview otherwise
  // refuses because the accept flow owns that choice; once the estimate is
  // accepted the quote is closed and its prepay door is gone, so this is the
  // only door left. Owner ruling 2026-08-12: the $99 setup fee already
  // invoiced on the accept-minted draft is WAIVED on the switch — the flow
  // supersedes (voids) that unpaid invoice, so the prepaid year is exactly
  // visits × per-visit price. Money surface — fail-closed ==='true' in EVERY
  // environment. Gate off: the availability probe answers switchEnabled
  // false, the sheet renders no prepay action, and the preview refuses
  // estimate-origin series exactly as today. Kill switch: unset or any
  // non-'true' value; nothing already minted is affected when it flips.
  //
  // Deliberate overlap with GATE_PREPAY_ON_BOOK: this gate also admits the
  // preview's COMMITTED mode for a NON-estimate series, so the sheet's
  // action works on a phone-booked recurring plan too (the on-site twin of
  // prepay-on-book). It never admits the pre-save DRAFT probe — that stays
  // the New Appointment modal's, behind its own gate. Both are read-only;
  // every mint still goes through the Customer 360 route and its guards.
  onsitePrepaySwitch: process.env.GATE_ONSITE_PREPAY_SWITCH === 'true',

  // Admin-only, reasoned second-program creation; reviewed IDs are checked
  // under the existing series-create lock. Unset hides and refuses the flow.
  separateRecurringProgram: process.env.GATE_SEPARATE_RECURRING_PROGRAM === 'true',
  // Setting a recurring plan's LENGTH from Edit appointment. The count is not
  // a stored field — a fixed plan is recurring_ongoing=false plus exactly N
  // live rows — so lowering it CANCELS real future visits, which is why it
  // ships dark. Gate off: /series-summary answers canSetCount:false, the modal
  // hides "End repeating" and "Count" on a series template exactly as before,
  // and update-details refuses a recurringPlannedCount outright rather than
  // silently ignoring one (an ignored count reads to the office as a plan they
  // capped). Kill switch: unset or any non-'true' value; visits already added
  // or cancelled are not reversed when it flips.
  editApptVisitCount: process.env.GATE_EDIT_APPT_VISIT_COUNT === 'true',

  // Applying a PRICE or primary-SERVICE change from Edit appointment to "this
  // and following" visits of a recurring series (per-visit stays the default).
  // "Following" rewrites the stored price/service on real future visits AND
  // stamps the change into the series template's recurring_template_overrides
  // so auto-extend / top-up / alert-extend rows inherit it (the series parent
  // row is usually already completed, so its own columns can't be rewritten
  // without falsifying the first visit's record) — which is why it ships dark.
  // Gate off: /series-summary answers canScopePriceService:false so the modal
  // never renders the selector, update-details refuses a posted
  // priceServiceScope outright rather than silently applying it per-visit,
  // and the extension writers ignore any stored overrides — extensions copy
  // the parent row exactly as before this lane existed. Kill switch: unset or
  // any non-'true' value; sibling rows already rewritten are not reversed
  // when it flips.
  editApptPriceServiceScope: process.env.GATE_EDIT_APPT_PRICE_SERVICE_SCOPE === 'true',

  // The same "Apply price change to" choice on the service-line sheet
  // (MobileServiceEditModal — phone checkout and the Dispatch checkout's
  // service line), whose series price edits otherwise post no scope and so
  // become the series price on a parent (owner 2026-10-26, bug 4 of the
  // 10-24 price audit). The sheet posts the same priceServiceScope, which
  // update-details honors only behind editApptPriceServiceScope, so
  // /series-summary answers canScopeSheetPrice:true only when BOTH gates are
  // on. Gate off: the sheet shows no choice and posts no scope — its save is
  // exactly what it was before. Kill switch: delete the variable.
  serviceSheetPriceScope: process.env.GATE_SERVICE_SHEET_PRICE_SCOPE === 'true',

  // Series price guards (services/series-price-guards.js). On: a series
  // extension (completion auto-extend, nightly top-up) whose price is more
  // than 25% over the series' last PAID visit still inserts but rings the
  // office; one templated from a CANCELLED root that the last paid visit
  // does not back is skipped and rings the office; a performed visit that
  // completes with no billable amount and nothing covering it rings the
  // office. Off = no extra reads, no skip, no alert. Kill switch: delete the
  // env var. Ships dark.
  seriesPriceGuards: process.env.GATE_SERIES_PRICE_GUARDS === 'true',

  // Multiple discounts on one service, and the one rule for how they combine
  // (owner ruling 2026-09-11, "the lesser of the two"): dollar credits come
  // off first, then percentages compound on what is left (10% then 5% off
  // $111 is $16.10, never an additive $16.65), with one WaveGuard tier per
  // document. The rule lives in server/services/discount-stack.js
  // (stackDiscounts / stackVisitDiscounts / stackDocumentDiscounts) and
  // GET /api/admin/discounts/stacking reports this value for pickers to
  // read. discount-engine.js's /calculate preview and invoice.js's manual-
  // discount save both already import discount-stack.js for its cent-exact
  // percentage rounding (live regardless of this gate), but neither reads
  // this gate to decide whether to COMPOUND — the preview always calls
  // stackDiscounts with compound:false, and the save doesn't compound at
  // all yet, so flipping this gate today changes nothing observable: off
  // OR on, every existing total stays byte-identical (rounding-corrected)
  // until slice 5 (invoice/document calculation) wires both the preview
  // and invoice.js's line-item/manual-discount save to read the live gate
  // TOGETHER. This map entry is for logGateStatus only — the canonical
  // CALL-TIME reader is discountStackingLive() below (strict 'true');
  // every caller, present and future, must use that, not this cached-at-
  // load value, so a flip needs no redeploy.
  discountStacking: process.env.GATE_DISCOUNT_STACKING === 'true',

  // Email division area-intel recompute cron (dark, no caller sends
  // anything). Map entry for logGateStatus only; canonical reader below.
  emailAreaIntel: process.env.GATE_EMAIL_AREA_INTEL === 'true',

  // Tech-reviewed completion-photo captions/summary grounding the AI report
  // writer (owner spec 2026-09-27). This map entry is for logGateStatus
  // only (pre-push P3, Codex #5145 r2) — the canonical CALL-TIME reader is
  // reportPhotoContentLive() below (strict 'true'), which admin-schedule.js's
  // POST /generate-report actually uses, so a flip needs no redeploy.
  reportPhotoContent: process.env.GATE_REPORT_PHOTO_CONTENT === 'true',

  // Owner rules for the AI report paragraph (every writer except lawn and
  // tree/shrub/palm). Map entry for logGateStatus only; the canonical
  // CALL-TIME reader is reportWriterRulesLive() below.
  reportWriterRules: process.env.GATE_REPORT_WRITER_RULES === 'true',
  // TypeSafe Jev typed decisions: ships DARK. CALL-TIME reader is
  // typedDecisionsLive() below; this entry is for logGateStatus only.
  typedDecisions: gateEnvValue('GATE_TYPED_DECISIONS'),
  // Cloudflare Clef as a second typed-decision provider: ships DARK. CALL-TIME
  // reader is typedDecisionsClefLive() below; this entry is for logGateStatus
  // and the integrations page, so it carries the same prerequisite the reader
  // enforces: with GATE_TYPED_DECISIONS off the lane is dark whatever this
  // variable says, and the status must not read as enabled (Codex r1 on #5557).
  typedDecisionsClef: gateEnvValue('GATE_TYPED_DECISIONS') && gateEnvValue('GATE_TYPED_DECISIONS_CLEF'),
  // Visit access and safety flags (Clef second wave idea 5): ships DARK.
  // CALL-TIME readers are visitAccessSweepLive() / visitAccessCardsLive()
  // below; this entry is for logGateStatus only and carries their prerequisite.
  visitAccessFlags: gateEnvValue('GATE_TYPED_DECISIONS') && ['shadow', 'on'].includes(String(process.env.GATE_VISIT_ACCESS_FLAGS || '').trim().toLowerCase()),
  // Stamp-time price check for every annual prepay mint: ships DARK. CALL-TIME
  // reader is prepayMintPriceHoldMode() below ('shadow' or 'true'); this entry
  // is for logGateStatus only.
  prepayMintPriceHold: ['shadow', 'true'].includes(String(process.env.GATE_PREPAY_MINT_PRICE_HOLD || '').trim().toLowerCase()),
  // Photo privacy shadow: ships DARK. CALL-TIME reader is photoPrivacyMode()
  // below; this entry is for logGateStatus only and carries the reader's
  // prerequisites, so it never reads as enabled while the Clef leg is dark.
  photoPrivacy: gateEnvValue('GATE_TYPED_DECISIONS') && gateEnvValue('GATE_TYPED_DECISIONS_CLEF') && String(process.env.GATE_PHOTO_PRIVACY || '').toLowerCase() === 'shadow',
  // Estimated AI spend: ships DARK. CALL-TIME reader is llmCostTrackingLive()
  // below; this entry is for logGateStatus only.
  llmCostTracking: process.env.GATE_LLM_COST_TRACKING === 'true',
  // Sliding-window provider circuit breaker for dispatchWithFallback: ships
  // DARK. CALL-TIME reader is llmCircuitBreakerLive() below.
  llmCircuitBreaker: process.env.GATE_LLM_CIRCUIT_BREAKER === 'true',

  // Voice relay (Sandy) on an OpenAI model — benchmark/sandbox only. This map
  // entry is for logGateStatus only; the canonical CALL-TIME reader is
  // voiceRelayOpenaiLive() below (strict 'true', same convention as
  // GATE_DISCOUNT_STACKING) — every caller (relay-conversation.js's session
  // allowlist, the eval harness, the benchmark runner) must use that.
  voiceRelayOpenai: process.env.GATE_VOICE_RELAY_OPENAI === 'true',

  // Collective series moves on every staff surface (owner rulings 2026-07-30
  // + 2026-08-28): with the gate on, ANY date move of a cadence visit that
  // reaches SmartRebooker.reschedule — dispatch drag, the Edit appointment
  // modal, an SMS date reply, a choke-point delegation from any future caller
  // — shifts the customer's future sister visits by the same delta (date
  // only: siblings keep window/status/tech; manual date exceptions shift by
  // the delta instead of regenerating). Auto-dispatch nudges are excluded by
  // construction. Read directly in rebooker.js (collectiveMoveGateOn) — this
  // entry keeps the flip checklist honest; series_moves rows are the
  // telemetry to review before un-gating. Kill switch: unset. Gate off: the
  // drag confirm's explicit "Reschedule series" button still works as before.
  adminCollectiveMove: process.env.GATE_ADMIN_COLLECTIVE_MOVE === 'true',

  // Customer duplicate auto-merge (customer-dedupe.js green tier). An
  // auto-WRITER — merges shell duplicate rows into their real customer on the
  // nightly cron — so like dataHygieneAutoApply it is opt-in in EVERY
  // environment; dev/staging pointed at prod snapshots must never merge rows
  // silently. Detection + the /admin/customers/duplicates review queue are
  // read-only and NOT behind this gate. Kill switch: unset or set to any
  // non-'true' value; every merge is journaled and hand-reversible.
  customerDedupeAutoMerge: process.env.GATE_CUSTOMER_DEDUPE_AUTO_MERGE === 'true',

  // Red-pair auto-dismiss (customer-dedupe.js red tier). Red is the
  // detector's own "two different people sharing a phone" verdict —
  // different last names AND a positively different address — so those
  // pairs can never be merged and would otherwise park in the review queue
  // forever. When on, the same nightly cron upserts a "not a duplicate"
  // dismissal for every currently-red pair (created_by 'auto:red-tier').
  // An auto-WRITER like the merge gate above, so opt-in in EVERY
  // environment. Reversible: delete the dismissal row and the pair
  // re-surfaces in the queue. Kill switch: unset.
  customerDedupeAutoDismissRed: process.env.GATE_CUSTOMER_DEDUPE_AUTO_DISMISS_RED === 'true',

  // Photo-assessment lead magnets (wavespestcontrol.com/lawn-assessment +
  // /pest-identifier). Public, unauthenticated, and every accepted upload is a
  // paid dual-model vision call — explicit opt-in in EVERY environment, and the
  // whole /api/public/lawn-assessment / /api/public/pest-identifier surface
  // 404s while off (same unobservable-when-dark contract as payerStatements).
  lawnAssessmentMagnet: process.env.GATE_LAWN_ASSESSMENT === 'true',
  pestIdentifier: process.env.GATE_PEST_IDENTIFIER === 'true',

  // Authenticated customer Photo ID (pest / lawn / tree & shrub) API —
  // POST/GET /api/photo-id/*. Comms-free (no sendCustomerMessage, no email,
  // no notifications) — dark until Adam flips it: every handler 404s
  // {error:'Not found'} while off, including GET /, so the client can hide
  // the feature entirely off a single 404.
  customerPhotoId: process.env.GATE_CUSTOMER_PHOTO_ID === 'true',
  // Pest-only issue association for Customer Photo ID. Strict opt-in in every
  // environment; requires appPropertyScope so every issue has a durable saved-
  // property identity. Gate off keeps existing payloads and writes unchanged.
  customerPhotoIdIssues: process.env.GATE_CUSTOMER_PHOTO_ID_ISSUES === 'true',
  // v2 species-catalog pest engine (server/services/photo-id-v2/pest-engine.js)
  // behind the customer Photo ID PEST path only — lawn/tree_shrub are
  // unaffected at any setting. A SEPARATE, layered gate: customerPhotoId
  // above must also be on, or every handler still 404s regardless of this
  // one. Off = identifyPestV2 is never called, stored v2 answers are not
  // served back, and the v1 identifyPest path stays byte-identical to
  // today. Kill switch: unset or any non-'true' value.
  photoIdV2: gateEnvValue('GATE_PHOTO_ID_V2'),
  // Public careers application funnel (POST /api/public/careers/apply).
  // Dark until the owner turns hiring on; the admin recruiting queue works
  // at any setting (it only reads/updates existing rows).
  jobApplications: process.env.GATE_JOB_APPLICATIONS === 'true',

  // Recruiting comms (GATE_RECRUITING_COMMS): applicant-facing SMS/email —
  // the submit confirmation, the interview self-scheduling link + its
  // confirmation, and the admin stage-change notify modal's sends. Customer-
  // facing (well, applicant-facing) auto-send, so strict opt-in in EVERY
  // environment like techArrivedSms. Off: submit confirmation is skipped,
  // PATCH /admin/careers/:id/status ignores `notify` and reports
  // sending_enabled:false, and the public /interview/:token routes 404
  // BEFORE their rate limiter (same unobservable-when-dark contract as the
  // jobApplications prefix gate above, which stays in force independently).
  recruitingComms: process.env.GATE_RECRUITING_COMMS === 'true',
  // Job offers (GATE_JOB_OFFERS): the Offer form, the private /careers/offer/:token page, and the offer text + email
  // (services/job-offers.js). Applicant-facing auto-send plus a new public /:token page, so strict opt-in in EVERY
  // environment. Off: admin offer endpoints answer 404 { enabled: false }, public offer endpoints 404 before their limiter.
  jobOffers: process.env.GATE_JOB_OFFERS === 'true',
  // The job offer reminder (GATE_JOB_OFFER_REMINDER): one automatic text + email two days after an offer that is still
  // open (services/job-offers.js sendDueReminders). The only message of the offer flow no person presses, so strict
  // opt-in in EVERY environment. It needs jobOffers on as well. Off: the pass does not run.
  jobOfferReminder: process.env.GATE_JOB_OFFER_REMINDER === 'true',

  // Route-aware estimate slot ranking (2026-07-20): when ON, the estimate
  // funnel's offered slots lead with the guaranteed soonest card, then
  // route-fit days (detour ≤ the existing 20-min proximity bound to a stop
  // already on the calendar), then pure-capacity days — instead of pure
  // soonest-first ordering. Read-only re-ordering of the same bookable
  // pool; no slot is added or removed. Opt-in in EVERY environment so
  // offer-ordering tests stay deterministic. Kill switch: unset — ordering
  // instantly reverts to soonest-first.
  geoSlotRanking: process.env.GATE_GEO_SLOT_RANKING === 'true',

  // South-zone estimate day funnel (2026-08-24): when ON, estimates that
  // resolve to a funneled far-south service zone (default: the Venice zone;
  // SOUTH_FUNNEL_ZONE_SLUGS overrides the slug list — which CITIES form the
  // zone stays DB-authoritative in service_zones.cities) only offer days the
  // calendar already has a live stop in that zone, so far-south trips cluster
  // onto one day instead of scattering across the week. A window with no
  // BOOKABLE cluster-day slot (no zone stop yet, or the zone days are full)
  // offers exactly ONE seed day (cheapest-detour, else soonest) so the
  // booking creates or extends the cluster. Offer-time only — already-signed
  // slot offers stay redeemable. The same funnel narrows the lead assessment
  // link's OFFERED lists (inspection-public.js via booking.js; its commit
  // rebuild is not funneled), and the 4:10 AM night run reads the same zones
  // to keep a visit outside them off any date that holds a far-south stop
  // (auto-dispatch/south-day-kept.js; owner 2026-11-12). Opt-in in EVERY environment so slot tests
  // stay deterministic. Kill switch: unset — offers instantly revert to the
  // full pool.
  southZoneDayFunnel: process.env.GATE_SOUTH_ZONE_DAY_FUNNEL === 'true',

  // Zone route days (owner ruling 2026-09-29: Fridays are the Venice / North
  // Port route day): when ON, the self-serve (customer-facing) detour cap is
  // lifted for an address in a configured zone on that zone's route weekday,
  // so an empty Friday — whose first far stop is otherwise charged the full
  // round trip from HQ as "detour" — can be offered on /book and the
  // estimate picker, and seeded there by the south-zone funnel. Ships DARK:
  // off unless exactly 'true'. This entry is for logGateStatus only:
  // scheduling/zone-route-days.js reads GATE_ZONE_ROUTE_DAYS at call time via
  // zoneRouteDaysLive(). Kill switch: unset.
  zoneRouteDays: process.env.GATE_ZONE_ROUTE_DAYS === 'true',

  // LLM dispatch observability (2026-07-31): every dispatchWithFallback chain
  // logs one llm_dispatch_log row, and a daily cron emails ONLY exceptions
  // (all-providers-failed, fallback-rate spike, policy gone silent) to the
  // company inbox. Opt-in in EVERY environment (dev/test must not email or
  // write metrics rows by accident). Kill switch: unset — recording and the
  // digest email no-op instantly; the daily retention prune keeps running so
  // existing rows still age out.
  llmDispatchMetrics: gateEnvValue('GATE_LLM_DISPATCH_METRICS'),

  // Hybrid knowledge retrieval (lane A2): vector+FTS+RRF search behind the
  // IB's search_field_intelligence, plus the nightly knowledge-index sync
  // that embeds corpus chunks (paid OpenAI embedding calls — pennies/run,
  // but still spend). Opt-in in EVERY environment. Kill switch: unset —
  // search instantly reverts to the lane-A1 FTS path, the nightly sync
  // no-ops, and existing embeddings stay in place for a later re-enable.
  hybridKnowledge: process.env.GATE_HYBRID_KNOWLEDGE === 'true',

  // MCP read-only knowledge tools (lane C): the /api/mcp machine endpoint
  // exposing hybrid knowledge search + catalog/protocol lookups to MCP
  // clients (Claude Code sessions, agents) under MCP_SERVICE_TOKEN.
  // Read-only by construction; opt-in in EVERY environment. Kill switch:
  // unset — the endpoint 403s.
  mcpReadTools: process.env.GATE_MCP_READ_TOOLS === 'true',

  // Public MCP server: the /api/public/mcp anonymous read-only tool surface
  // for third-party AI agents (catalog, pricing ranges, service areas, quote
  // contract). No auth BY DESIGN; rate-limited; opt-in in EVERY environment.
  // Kill switch: unset — the endpoint 404s (dark).
  mcpPublic: process.env.GATE_MCP_PUBLIC === 'true',

  // Owner MCP admin reads: the /api/mcp-admin endpoint (routes/mcp-admin.js)
  // that serves an allow-list of Intelligence Bar read tools to Claude Code
  // under the owner's mcp_read key (services/mcp-admin-key.js). Read-only;
  // opt-in in EVERY environment. Kill switch: unset — the endpoint 403s and
  // every key stops.
  mcpAdminRead: process.env.GATE_MCP_ADMIN_READ === 'true',

  // Public A2A endpoint: /api/public/a2a — the informational Agent2Agent
  // server behind the hub's agent-card.json. Static single-reply, LLM-free,
  // read-only. No auth BY DESIGN; rate-limited; opt-in in EVERY environment.
  // Kill switch: unset — the endpoint 404s (dark).
  a2aPublic: process.env.GATE_A2A_PUBLIC === 'true',

  // Twilio — sends real SMS to real phone numbers
  twilioSms: isProd ? process.env.GATE_TWILIO_SMS === 'true' : true,

  // Tech Arrived SMS — customer-facing "your tech has arrived" text fired
  // automatically from track-transitions markOnProperty when the live tracker
  // flips to on-site. Customer-facing auto-send, so it is explicit opt-in in
  // EVERY environment (off in dev/preview too, unlike twilioSms) — otherwise a
  // preview/dev env with real Twilio creds would text real customers the moment
  // markOnProperty runs. Dark until Adam sets GATE_TECH_ARRIVED_SMS=true; the
  // en-route SMS is unaffected. Still subject to twilioSms + per-customer pref.
  techArrivedSms: process.env.GATE_TECH_ARRIVED_SMS === 'true',

  // Multi-touch review-request cadence (Review Outreach tab). When on, the
  // processReviewSequences cron advances Day 0/3/4 SMS+email
  // sequences. Customer-facing auto-send → explicit opt-in in EVERY env (off in
  // dev/preview too) so a preview env with real Twilio/SendGrid creds can't
  // text/email real customers. Still subject to twilioSms + per-customer pref.
  // One-off manual sends from the same tab are NOT gated by this.
  reviewSequences: process.env.GATE_REVIEW_SEQUENCES === 'true',

  // Personalized review-ask bodies: cadence SMS touches are drafted from the
  // customer's own call/SMS history (review-ask-drafter.js) and AUTO-SEND
  // after deterministic verification, per owner ruling 2026-07-30 (scoped to
  // this lane — inbound-reply drafts stay approval-gated). Off = cadence
  // touches send the standard outreach templates. Customer-facing generated
  // text → explicit opt-in in EVERY env.
  reviewAskPersonalized: process.env.GATE_REVIEW_ASK_PERSONALIZED === 'true',

  // Review asks in the technician's voice (owner rulings 2026-09-30/10-01):
  // EVERY cadence touch is drafted, the Day-0 SMS included, from the visit's
  // service report, the customer's texts, calls and own emails, and what this
  // cadence already sent; every detail must trace to that record or the draft
  // falls back to the fixed template. Off = today's personalized drafter and
  // the fixed Day-0 ask. Customer-facing generated text → opt-in in EVERY env.
  reviewAskTechVoice: process.env.GATE_REVIEW_ASK_TECH_VOICE === 'true',

  // Exact quotes for the tech-voice fact check (owner 2026-10-05, closing
  // #5893: fix it in the prompts, keep the code checks): the checker is asked
  // for the bare words of one record line (no "Visit report:" frame), the
  // writer for each fact in its source's own words, and a quote held by
  // several record lines is dated by the newest of them, not the oldest.
  // Off = today's prompts and dating. Customer-facing text, so opt-in in
  // EVERY env. Rollback: unset.
  reviewAskExactQuotes: process.env.GATE_REVIEW_ASK_EXACT_QUOTES === 'true',

  // Review ask texts/emails link STRAIGHT to the tracked /api/rate/:token/go
  // redirect (which 302s to the Google review form) instead of the /rate/<token>
  // thank-you page. Off = every ask body resolves {review_url} to /rate/<token>.
  // This gate decides ONLY that link target: /go itself always runs the tracked
  // flow (click stamp, cadence stop, referral invite), and the /rate page's Open
  // Google button always points at /go (the 1-10 rating is retired, so there is
  // no old flow to roll back to).
  reviewDirectLink: process.env.GATE_REVIEW_DIRECT_LINK === 'true',

  // Twilio — handles real inbound voice calls
  twilioVoice: isProd ? process.env.GATE_TWILIO_VOICE === 'true' : true,

  // Bilingual AI Voice Agent — backstops UNANSWERED inbound calls (no-answer,
  // or the opt-in "answers first" override) with a Spanish/English auto-detect
  // agent instead of dumb voicemail. Customer-facing AND sits on the live call
  // path, so it is explicit opt-in in EVERY environment (off in dev too, unlike
  // twilioVoice): with the gate off, decideVoiceRoute is never consulted and
  // calls route exactly as they do today. Behaviour is further tuned (and can be
  // disabled live with no deploy) via the `call_routing` system_settings row.
  voiceAiAgent: process.env.GATE_VOICE_AI_AGENT === 'true',

  // Spanish language vestibule on inbound calls — "Para español, oprima dos"
  // folded into the greeting; press 2 hands the call to the SAME Sandy relay
  // agent in an es-US session. Customer-facing and on the live call path, so
  // explicit opt-in in EVERY environment. Off ⇒ /voice TwiML is byte-identical
  // to today (no <Gather> is rendered). Also requires voiceAiAgent + a reachable
  // relay endpoint + `spanishMenuEnabled` in the call_routing settings row —
  // the vestibule is never offered when no Spanish session could start.
  voiceSpanishMenu: process.env.GATE_VOICE_SPANISH_MENU === 'true',

  // Sandy PR 1B — interruption-aware conversation context. On, a barge-in
  // rewrites the cut reply in the model's history to what the caller actually
  // heard (the played-text record, "… [interrupted]") and prefixes the next
  // caller message with `[Caller interrupted you after: "…"]`, so the model
  // resumes from there instead of repeating the unheard clause. Off ⇒ a
  // barge-in only aborts the generation; the model's messages are
  // byte-identical to today. Read at CALL time in
  // services/voice-agent/relay-conversation.js (a flip needs no redeploy);
  // this entry is the status/log listing. Kill switch: unset.
  voiceRelayInterruptContext: gateEnvValue('GATE_VOICE_RELAY_INTERRUPT_CONTEXT'),

  // Sandy PR 2A — human handoff. On, and ONLY while the office is open right
  // now, the relay registers `transfer_to_office`: the caller is handed to
  // the staff simul-ring (press-1 screen, ≤20-word whisper after accept)
  // with a server-built handoff packet on call_log.metadata.relay_handoff
  // and call_outcome='ai_transferred'. After hours the tool is absent and
  // the prompt offers a callback via capture_lead. Off ⇒ no tool, prompt and
  // /relay-complete byte-identical to today. Read at CALL time
  // (services/voice-agent/relay-transfer.js, exact 'true'); this entry is the
  // status/log listing. Kill switch: unset.
  voiceRelayTransfer: process.env.GATE_VOICE_RELAY_TRANSFER === 'true',

  // Sandy PR 2B — voice-session recovery. On, a relay socket that fails
  // mid-call is reconnected ONCE (/relay-complete re-renders the relay with
  // a resumed greeting; the new socket takes the claim), every socket's
  // transcript lands as a segment (metadata.relay_segments) and the owning
  // close composes the whole call; a second failure hands the caller to the
  // office (transfer gate, office open) or voicemail; a second consecutive
  // model / tool failure hands off instead of re-prompting. Off ⇒
  // /relay-complete and the close-time writes are byte-identical to today.
  // Read at CALL time (services/voice-agent/relay-recovery.js, exact
  // 'true'); this entry is the status/log listing. Kill switch: unset.
  voiceRelayRecovery: process.env.GATE_VOICE_RELAY_RECOVERY === 'true',

  // Sandy unbooked-call hand-off — a production relay call that closes
  // ai_handled with caller speech, no booking, no lead and no transfer rings
  // ONE office bell (relay_unbooked_call) and enters the lead pipeline
  // (services/voice-agent/relay-unbooked-handoff.js). Off ⇒ the close is
  // byte-identical to today. Read at CALL time via relayUnbookedHandoffLive();
  // this entry is the status/log listing. Kill switch: unset.
  relayUnbookedHandoff: process.env.GATE_RELAY_UNBOOKED_HANDOFF === 'true',

  // Ask Waves — public conversational intake on the marketing site (hub). The
  // brain answers pest questions and steers visitors to the instant quote; it
  // can NEVER state a price (pricing only comes from the existing contact-gated
  // /api/public/quote/calculate path). Replies only when a visitor asks — not
  // an auto-send — so dev is open; prod ships dark
  // until Adam sets GATE_ASK_WAVES=true.
  askWaves: isProd ? process.env.GATE_ASK_WAVES === 'true' : true,
  // Ask Waves emergency second opinion (#4899) — a fast classifier asks only
  // "is anyone in medical danger?" alongside every chat turn, and a yes turns
  // a non-emergency answer into the emergency script. Dark everywhere; read at
  // call time through askWavesEmergencyCheckLive() (logGateStatus only here).
  askWavesEmergencyCheck: process.env.GATE_ASK_WAVES_EMERGENCY_CHECK === 'true',
  // Ask Waves Jev second check: ships DARK. CALL-TIME reader is
  // askWavesJevCheckMode() below; this entry is for logGateStatus only.
  askWavesJevCheck: gateEnvValue('GATE_TYPED_DECISIONS') && ['shadow', 'enforce'].includes(String(process.env.GATE_ASK_WAVES_JEV_CHECK || '').trim().toLowerCase()),

  // SMS Shadow Drafter (brand-voice loop, Phase B) — silently records what
  // the house-voice AI would have replied to inbound customer SMS as
  // message_drafts status='shadow' rows. Never sends, never alerts, never
  // enters the approval queue; a later judge pass scores drafts against the
  // reply a human actually sent. Burns one Anthropic call per inbound
  // customer SMS, so prod requires explicit opt-in.
  smsShadowDrafts: isProd ? process.env.GATE_SMS_SHADOW_DRAFTS === 'true' : true,
  // Post-visit SMS revision drafting on Railway (owner 2026-11-27, Decision 4D). Ships 100% DARK: strict 'true'.
  // Read at call time via smsPostVisitRedraftLive(). Kill switch: unset.
  smsPostVisitRedraft: process.env.GATE_SMS_POST_VISIT_REDRAFT === 'true',

  // SMS private-profile capture + existing admin exception bells. Runtime reads the gate again before writes. Activation
  // also requires GATE_SMS_OPERATIONAL_ACTIONS_SINCE (an offset ISO instant)
  // so enabling this lane never applies the historical training corpus.
  smsOperationalActions: gateEnvValue('GATE_SMS_OPERATIONAL_ACTIONS'),
  // Separate activation for commitment capture, follow-up bells and staff closure.
  smsCommitmentFollowup: gateEnvValue('GATE_SMS_COMMITMENT_FOLLOWUP'),

  // Email asks + staff promises, same shape as the SMS lane above. Also
  // requires GATE_EMAIL_OPERATIONAL_ACTIONS_SINCE. Read at call time in
  // email-operational-actions.js; this entry is for logGateStatus only.
  emailOperationalActions: gateEnvValue('GATE_EMAIL_OPERATIONAL_ACTIONS'),

  // SMS real answers (owner ruling 2026-09-27) — the shadow drafter answers
  // from the facts (real OPEN TIMES from AvailabilityEngine for booking/
  // rescheduling, exact amounts + send_payment_link, portal/estimate links)
  // instead of defaulting to "we'll confirm and follow up", and answers
  // CANCELLATIONS (skip/reschedule from OPEN TIMES only, never an invented
  // discount/credit/refund) instead of escalating them. Dark in every
  // environment: gate off keeps the drafter's prompts, facts block and
  // behavior byte-identical (draft rows keep stamping prompt_version
  // house_voice_v11). The one canonical reader is server/services/
  // sms-shadow-drafter.js, which re-reads gateEnvValue('GATE_SMS_REAL_ANSWERS')
  // at draft time — this entry is for logGateStatus only.
  smsRealAnswers: gateEnvValue('GATE_SMS_REAL_ANSWERS'),
  // Complaints, billing disputes, chemical/medical concerns, and legal threats are
  // permanently held for a person inside sms-shadow-drafter.js (owner 2026-12-04).
  // Scheduler-backed appointment offers in the texting AI (owner ruling
  // 2026-09-29, slice 1): with smsRealAnswers ON, a text about ONE upcoming
  // visit is offered that visit's times from the customer's own reschedule-link
  // picker (routes/reschedule-public.js buildAvailabilityForService — service
  // time frames, proximity routing, planning minutes, detour cap) instead of
  // the zone-based availability finder; a visit the picker refuses gets no
  // OPEN TIMES. Estimate / new-service identities keep the old finder for now.
  // Dark in every environment: gate off keeps the drafter's prompts, facts
  // block and snapshot shape byte-identical. Read at call time by
  // server/services/sms-shadow-drafter.js — this entry is for logGateStatus only.
  smsOffersScheduler: gateEnvValue('GATE_SMS_OFFERS_SCHEDULER'),
  // Voice profile pin for the texting AI (owner 2026-10-24): a voice_profiles.version integer. Read at call
  // time by server/services/sms-shadow-drafter.js smsVoiceProfilePinVersion() — this entry is for logGateStatus only.
  smsVoiceProfilePin: Boolean(String(process.env.GATE_SMS_VOICE_PROFILE_PIN || '').trim()),
  // Prompt change B1 for the texting AI's suggestion drafter (owner 2026-10-24). Read at call time by
  // sms-shadow-drafter.js and context-aggregator.js smsPromptB1Live() — this entry is for logGateStatus only.
  smsPromptB1: gateEnvValue('GATE_SMS_PROMPT_B1'),
  // Judge-v2 stall and knew-more feed for the pathology ledger (owner 2026-11-01). Read at call time by
  // sms-pathology-ledger.js smsLedgerStallFeedLive() — this entry is for logGateStatus only.
  smsLedgerStallFeed: gateEnvValue('GATE_SMS_LEDGER_STALL_FEED'),
  // Test answers in the customer's language (owner 2026-10-02). Read at call
  // time by server/services/sms-translation.js — this entry is for logGateStatus only.
  smsAnyLanguageTrial: gateEnvValue('GATE_SMS_ANY_LANGUAGE_TRIAL'),
  // Inbox assist for those texts (owner 2026-10-03): staff see the translation and the checked reply in the
  // Communications composer and send it themselves. Read at call time by
  // server/services/sms-translation.js — this entry is for logGateStatus only.
  smsAnyLanguageInbox: gateEnvValue('GATE_SMS_ANY_LANGUAGE_INBOX'),
  // Away Watch + Welcome Home (owner 2026-10-31): a member's away dates drive a tech job-card line and a
  // 3-photo closeout minimum. Read at call time by awayWatchLive() — this entry is for logGateStatus only.
  awayWatch: process.env.GATE_AWAY_WATCH === 'true',
  // Bare YES as a reply (owner 2026-10-29, weekly sweep #5007 B3): a bare "YES" from a number
  // with nothing to re-subscribe is an ordinary inbound reply, not START. Read at call time by
  // server/routes/twilio-webhook.js smsBareYesReplyLive() — this entry is for logGateStatus only.
  smsBareYesReply: process.env.GATE_SMS_BARE_YES_REPLY === 'true',
  // SMS offer ledger (SMS booking completion, slice 1 of
  // sms-booking-complete-scope 2026-10-02): after the provider accepts a reply
  // that quoted appointment times, record in sms_offers which slots the SENT
  // text carried, for which job, and until when (services/sms-offers.js, called
  // from messaging/send-customer-message.js). Records only: nothing reads the
  // table to act, and no text changes. Dark in every environment: gate off, the
  // send path does not load the ledger module. Read at call time by
  // sms-offers.js offerLedgerLive() — this entry is for logGateStatus only.
  smsOfferLedger: gateEnvValue('GATE_SMS_OFFER_LEDGER'),
  // SMS scheduling suggestions (slice 1b of sms-booking-complete-scope
  // 2026-10-02): a scheduling-intent draft whose offered times came from a
  // booking picker (open_times_snapshot with a picker source and id) becomes
  // a staff suggestion card instead of silent shadow. Suggestion only, never
  // auto-send; staff press send and the send checks recheck the times. Read
  // at call time by sms-suggest-mode.js schedulingSuggestLive() — this entry
  // is for logGateStatus only.
  smsSchedulingSuggest: gateEnvValue('GATE_SMS_SCHEDULING_SUGGEST'),
  // SMS scheduling decide step, SHADOW (slice 2 of sms-booking-complete-scope
  // 2026-10-02): when a customer texts from a phone with an open sms_offers
  // row, one model (ROUTES.smsSchedulingDecide) reads the reply and code checks
  // its answer; the result is recorded in sms_offer_decisions as what it WOULD
  // have done. Nothing moves, books or sends. Read at call time by
  // sms-scheduling-decide.js decideLive() — this entry is for logGateStatus only.
  smsSchedulingDecide: gateEnvValue('GATE_SMS_SCHEDULING_DECIDE'),
  // SMS scheduling executor, MOVE (slice 3 of sms-booking-complete-scope
  // 2026-10-02): a would-move the decide step recorded is carried out. The
  // visit moves through the reschedule link's own checks and mover, and the
  // customer gets the standard rescheduled text. Needs the decide gate on.
  // Customer-visible when on. Read at call time by sms-scheduling-act.js
  // actMoveLive() — this entry is for logGateStatus only.
  smsSchedulingActMove: gateEnvValue('GATE_SMS_SCHEDULING_ACT_MOVE'),

  // Voice-Corpus Miner (brand-voice loop, Phase A) — nightly mining of
  // human-authored SMS replies + consent-gated call transcripts into
  // voice_corpus_examples (redacted text only, reader-not-ingestor).
  // No sends, no customer-visible effect; prod opt-in per house pattern.
  voiceCorpusMiner: isProd ? process.env.GATE_VOICE_CORPUS_MINER === 'true' : true,

  // Call-Research Miner (voice-of-customer corpus) — nightly extraction of
  // verbatim double-redacted quote chunks from call transcripts into
  // call_research_chunks (research taxonomy, reader-not-ingestor). Paid
  // Gemini extraction per new call (pennies nightly). No sends, no
  // customer-visible effect; prod opt-in per house pattern.
  callResearchMiner: isProd ? process.env.GATE_CALL_RESEARCH_MINER === 'true' : true,

  // Call re-transcription backfill (voice-corpus training) — hourly, batched
  // upgrade of consented legacy call recordings to diarized transcripts via
  // the same pipeline new calls use; feeds the corpus miner. DEFAULT ON per
  // the 2026-07-11 hands-off/training directive (kill switch
  // GATE_CALL_RETRANSCRIBE_BACKFILL=false). Self-terminating: exactly one
  // attempt per call, no-ops once the backlog drains. No sends, no
  // customer-visible effect; spend bounded by RETRANSCRIBE_BATCH_LIMIT.
  callRetranscribeBackfill: process.env.GATE_CALL_RETRANSCRIBE_BACKFILL !== 'false',

  // Voice-Profile Distiller (brand-voice loop, Loop 2) — DAILY distillation
  // of the redacted corpus into a style-only voice profile. Exception-based:
  // green auto-applies, flagged parks for review in the Agents hub. DEFAULT
  // ON (owner directive 2026-07-11: hands-off — merging this IS the flip);
  // kill switch GATE_VOICE_PROFILE_DISTILLER=false. Deliberately not the
  // opt-in pattern: no sends, no customer-visible effect (sole consumer is
  // the owner-activation-gated phone agent), ≤1 DEEP call/day.
  voiceProfileDistiller: process.env.GATE_VOICE_PROFILE_DISTILLER !== 'false',

  // Link Library sitemap sync — DAILY pull of www.wavespestcontrol.com's
  // sitemap into the composer's link_library rows (services/link-library.js).
  // Read-only against the public site, no sends, no customer data. DEFAULT
  // ON; kill switch GATE_LINK_LIBRARY_SYNC=false. The Settings "Sync now"
  // button calls the same sync directly and is not gated here.
  linkLibrarySync: process.env.GATE_LINK_LIBRARY_SYNC !== 'false',

  // Citation auditor — WEEKLY read-only GET of each seo_citations listing_url
  // (services/seo/citation-auditor.js: SSRF-pinned, sequential, one request per
  // row, nothing submitted or claimed) compared against config/locations.js NAP.
  // No sends, no customer data. DEFAULT ON; kill switch GATE_CITATION_AUDIT=false.
  citationAudit: process.env.GATE_CITATION_AUDIT !== 'false',

  // Shadow Judge (brand-voice loop, Phase C) — nightly scoring of
  // message_drafts status='shadow' rows against the reply a human actually
  // sent, per intent class (shadow_draft_judgments). LLM is called only
  // when the human replied; batch-capped per run. No sends, no
  // customer-visible effect; prod opt-in per house pattern.
  shadowJudge: isProd ? process.env.GATE_SHADOW_JUDGE === 'true' : true,

  // SMS Suggest Mode (brand-voice loop, Phase D) — intents flipped to
  // 'suggest' in sms_intent_modes surface their house-voice draft as an
  // Agent Review card in the comms composer. A human still reads, edits,
  // and sends — never auto-sends. Escalation intents and scheduling-intent
  // messages stay shadow regardless. Prod opt-in per house pattern.
  smsSuggestMode: isProd ? process.env.GATE_SMS_SUGGEST_MODE === 'true' : true,

  // SMS Auto-Send Executor (brand-voice loop, Phase E) — the top rung of the
  // ladder shadow → suggest → auto_send. Intents flipped to 'auto_send' in
  // sms_intent_modes have their VERIFIED house-voice draft sent to the
  // customer automatically, no human in the loop. The single most sensitive
  // gate in the loop: customer-facing autonomous send, so it is explicit
  // opt-in in EVERY environment (off in dev too, unlike the silent
  // shadow/judge gates). Even with the gate on, the executor re-checks
  // graduation readiness server-side at send time and escalation/scheduling
  // intents never auto-send — the gate only unlocks the path, the data still
  // has to earn each intent.
  smsAutoSend: process.env.GATE_SMS_AUTO_SEND === 'true',

  // Narrow gratitude-only autonomous replies. This is deliberately separate
  // from the general Phase-E gate: enabling either switch cannot open the
  // other lane. The activation timestamp is checked at call/send time by the
  // executor so an old shadow draft or replay can never ride a later flip.
  // Customer-facing communication: explicit opt-in in every environment.
  smsGratitudeReplies: process.env.GATE_SMS_GRATITUDE_REPLIES === 'true',

  // Unanswered-text reply (owner ruling 2026-10-02): a suggested reply still
  // waiting after two open hours is sent by the Phase E executor. Its own
  // switch: neither GATE_SMS_AUTO_SEND nor the gratitude gate opens it, and it
  // opens neither. Live decisions read smsUnansweredReplyLive() at call time;
  // this entry is for logGateStatus only.
  smsUnansweredReply: process.env.GATE_SMS_UNANSWERED_REPLY === 'true',

  // SMS Sealed Eval (brand-voice loop measurement) — a locked exam for the
  // house-voice drafter: frozen (inbound, day-of facts, human reply) items
  // replayed through the current drafter per provider leg and graded by the
  // live judge, with McNemar significance vs a baseline run. The weekly cron
  // only tops up the item pool (pure selection, no LLM); exam RUNS are
  // manual-trigger only (admin endpoint) because each burns items × several
  // LLM calls. No sends, no customer-visible effect; prod opt-in per house
  // pattern.
  smsSealedEval: isProd ? process.env.GATE_SMS_SEALED_EVAL === 'true' : true,

  // SMS Pathology Ledger (brand-voice loop diagnostics) — nightly classifies
  // each draft_unsafe judgment into a fixed (harness surface × failure mode)
  // cell, and weekly parks a harness-patch PROPOSAL card when a cell
  // accumulates enough fresh evidence. Proposals never auto-apply — a prompt
  // change is a human-shipped version bump. No sends, no customer-visible
  // effect; burns one FAST call per unsafe judgment + ≤2 weekly DEEP calls,
  // so prod requires explicit opt-in per house pattern.
  smsPathologyLedger: isProd ? process.env.GATE_SMS_PATHOLOGY_LEDGER === 'true' : true,

  // Cron Jobs — automated scheduled tasks (reminders, billing, intelligence)
  cronJobs: isProd ? process.env.GATE_CRON_JOBS === 'true' : process.env.GATE_CRON_JOBS !== 'false',

  // Weekly lawn pricing invariant sweep — re-runs the pricing engine across the
  // full track×size×tier grid against LIVE DB config and raises an admin alert
  // on ladder violations or material-budget drift vs live inventory COGS.
  // Read-only + one alert upsert; kill = unset GATE_LAWN_PRICING_SWEEP.
  lawnPricingInvariantSweep: isProd ? process.env.GATE_LAWN_PRICING_SWEEP === 'true' : true,

  // Webhooks — process inbound Twilio/Stripe/Lead webhooks
  webhooks: isProd ? process.env.GATE_WEBHOOKS === 'true' : true,

  // SEO Intelligence — DataForSEO API calls, rank tracking, backlink scans
  seoIntelligence: isProd ? process.env.GATE_SEO_INTELLIGENCE === 'true' : true,

  // Geo-grid map-pack rank tracking (Pillar 3) — weekly DataForSEO sweep of an
  // N×N grid of pins per office. PAY-PER-CALL (offices × keywords × grid² live
  // calls), so opt-in in EVERY env (not default-on in dev) to avoid surprise
  // spend; the underlying serpMaps also needs seoIntelligence on.
  geoGridTracking: process.env.GATE_GEO_GRID === 'true',
  // GATE_DATAFORSEO_RESOLVE_POISONED: read at CALL time via dataforseoResolvePoisonedLive(); this entry is for
  // logGateStatus, so the boot log shows the flip.
  dataforseoResolvePoisoned: process.env.GATE_DATAFORSEO_RESOLVE_POISONED === 'true',

  // Staff default-deny — technician reach becomes the allow-list in
  // server/middleware/technician-scope.js (owner 2026-10-02). Off in every
  // env until the owner approves docs/technician-reachable-routes.md; off =
  // nothing denied, would-deny lines logged once per route.
  staffDefaultDeny: process.env.GATE_STAFF_DEFAULT_DENY === 'true',

  // Self-Booking — customer self-scheduling after estimate acceptance
  selfBooking: isProd ? process.env.GATE_SELF_BOOKING === 'true' : true,

  // Self-Booking customers-only mode — /book requires a verified current
  // customer (portal OTP bearer) or an estimate-token entry; bookings that
  // would mint a NEW customer are refused with a get-a-quote handoff (owner
  // directive 2026-07-23: new people quote first, they don't self-schedule).
  // The client learns the mode via GET /booking/config `customers_only`;
  // /booking/confirm enforces it server-side regardless of what the client
  // shows. Dark until Adam flips it in prod.
  bookingCustomersOnly: isProd ? process.env.GATE_BOOKING_CUSTOMERS_ONLY === 'true' : true,

  // Customer self-serve re-service scheduler — the standing /reservice/:token
  // link (customers.reservice_token) that lets an active recurring / WaveGuard
  // customer book their free pest/lawn re-service callback themselves, on the
  // same route-aware availability engine as /book and /reschedule. Gates the
  // WHOLE surface: the public route 404s, buildReserviceLink mints nothing,
  // the portal schedule payload omits its reservice block, and the admin
  // comms composer helper 404s. Customer-facing scheduling surface, so opt-in
  // in EVERY environment (fail-closed ==='true', like securePlanChoice).
  // Kill switch: unset GATE_RESERVICE_SELF_SERVE — the surface goes dark
  // again with no data cleanup needed (booked callbacks are ordinary
  // is_callback visits the office already manages).
  reserviceSelfServe: process.env.GATE_RESERVICE_SELF_SERVE === 'true',

  // Re-service request streamline — the picker (/reservice/:token) becomes the
  // only path for covered re-services (owner ruling 2026-08-08): the portal's
  // Request Service overlay hands eligible pest/lawn issues to the picker
  // instead of filing a notify-only service_requests ticket, schedule_change
  // offers the per-visit /reschedule/:token pages, the legacy
  // POST /api/schedule/:id/reschedule stops flipping visits to
  // status='rescheduled' (off the books), and the completion/report/review SMS
  // carry the customer's standing re-service link. Rides ON TOP of
  // reserviceSelfServe — with that gate dark nothing here can surface either.
  // Customer-facing behavior change, so opt-in in EVERY environment.
  // Kill switch: unset GATE_RESERVICE_STREAMLINE — overlay files tickets,
  // reschedule flips status, and the SMS line renders empty again.
  reserviceStreamline: process.env.GATE_RESERVICE_STREAMLINE === 'true',


  // Portal "Pay now" — authenticated /billing/balance includes the
  // customer's open-invoice pay links (`openInvoices`) so the Billing tab
  // can offer the existing tokenized /pay checkout in-app instead of the
  // audit's pay-a-balance dead end (S2-1). Read-only surface over invoices
  // that already exist; gate off = payload byte-identical to today.
  portalPayNow: isTest ? process.env.GATE_PORTAL_PAY_NOW !== 'false' : process.env.GATE_PORTAL_PAY_NOW === 'true',

  // Estimate accept — widen existing-appointment detection to ANY upcoming
  // pending/confirmed appointment belonging to the estimate's customer (not
  // just rows already linked to the estimate). A match swaps the accept
  // wizard's slot picker for payment options and the accept stamps
  // source_estimate_id onto that visit. Changes which visit an acceptance
  // attaches to, so it FAILS CLOSED (explicit opt-in in every environment)
  // until the owner verifies the first customer-wide match end-to-end.
  estimateExistingApptCustomerWide: process.env.GATE_ESTIMATE_EXISTING_APPT_CUSTOMER_WIDE === 'true',
  // Estimate accept may adopt a visit that is already en_route/on_site —
  // the on-site accept: the tech is at the door, the customer accepts the
  // sent estimate from the phone, and the in-progress visit must become the
  // plan's first (priced) application instead of minting a duplicate
  // pending row. Same fail-closed opt-in as the customer-wide gate above
  // (changes which visit an acceptance attaches to). The decision point
  // re-reads the env through gateEnvValue so a var flip is a live kill
  // (GH codex #3814 r1 P1); this entry is the inventory/boot-log row.
  estimateAdoptInProgressVisit: gateEnvValue('GATE_ESTIMATE_ADOPT_IN_PROGRESS_VISIT'),
  // Call-pipeline booking confirmation carries the customer's open estimate
  // link: a phone booking against an unaccepted (sent/viewed) estimate is
  // unpriced by design — the recurring rate is plan billing, and the
  // per-visit price depends on the frequency the customer picks at accept.
  // The link lets them accept, pick the plan, and add the card before the
  // visit instead of on the doorstep. Customer-facing copy → dark until
  // the owner approves the wording; `false`/unset is the kill, read at
  // call time through gateEnvValue (GH codex #3814 r1 P1). PREREQUISITE:
  // GATE_ESTIMATE_EXISTING_APPT_CUSTOMER_WIDE — the link is sent only when
  // the accept page would adopt the call-booked visit, which an unlinked
  // row reaches through that customer-wide fallback alone; with it off the
  // link gate is inert (warns per booking).
  callConfirmationEstimateLink: gateEnvValue('GATE_CALL_CONFIRMATION_ESTIMATE_LINK'),

  // Backlink Agent — Playwright browser automation for profile signups
  backlinkAgent: isProd ? process.env.GATE_BACKLINK_AGENT === 'true' : true,

  // Backlink path investigator (Manager v2 step 3) — the hourly job that
  // fetches ≤8 pages per registry domain and spends ONE WORKHORSE LLM call to
  // classify HOW a link can be acquired (plan §5). PAY-PER-DOMAIN (fetches +
  // LLM), so opt-in in EVERY env (not default-on in dev) — a dev box with a
  // real ANTHROPIC_API_KEY must not burn batches on boot. Investigation only:
  // it never sends, pays, or leases work. While ON, a registry domain still
  // at `new` (never investigated) is not claimable either (plan §7) — the
  // worker reads this gate for that rule.
  linkInvestigator: process.env.GATE_LINK_INVESTIGATOR === 'true',

  // GATE_LINK_AUTHORITY — Backlink Manager v2 step 4: the acquisition-authority
  // policy engine may grant AUTO_* levels, and every automated claim and every
  // irreversible step re-checks it. OFF ⇒ no automated lease of ANY level is
  // granted (owner-approved rows included), in-flight work stops before its
  // next irreversible action; nothing's lifecycle status changes (plan §12).
  // Step 4a (PR 1) declares it and shows it on the Policy panel; step 4b lands
  // the waiver/approval schema (PR 2a-i) and then gates the nightly
  // `link-authority` bridge on it (PR 2a-ii: off ⇒ selection-only, no
  // placements, no parks, no bell). Nothing consumes a stamp until the claim
  // predicate re-check lands (PR 4). The shipped policy defaults route every
  // row to the owner regardless. Opt-in in EVERY env.
  linkAuthority: process.env.GATE_LINK_AUTHORITY === 'true',

  // Backlink profile → astro sameAs sync — weekly job that opens a PR adding
  // verifier-confirmed (status live/indexed) directory/citation/social profile
  // URLs from seo_link_prospects to the marketing site's entity-profiles.auto.json
  // (Organization sameAs). This job WRITES to an external repo, so it is opt-in in
  // EVERY env (not default-on in dev) — a dev/preview box with real
  // DATABASE_URL/GITHUB_TOKEN must not open Astro PRs without an explicit flag.
  // Even when on, it only opens a PR for human review (never auto-merges).
  backlinkProfileSync: process.env.GATE_BACKLINK_PROFILE_SYNC === 'true',

  // Hermes Worker — machine-to-machine claim/report contract for the Hermes
  // (Docker) acquisition agent. Off in prod until the worker is deployed and
  // HERMES_SERVICE_TOKEN is set; the auth middleware also fails closed without it.
  hermesWorker: isProd ? process.env.GATE_HERMES_WORKER === 'true' : true,

  // Link Prospect Outreach — master switch for the outreach lane: serves outreach
  // prospects to the worker (claim) AND arms the M3b send valve
  // (link-prospect-outreach.js). Default OFF everywhere. When ON, a manual send needs
  // an operator's explicit, authenticated approval click, AND the nightly
  // link-authority run auto-sends (mode 'auto', seo/link-authority-bridge.js
  // dispatchAutoSends) every drafted prospect whose placement holds an AUTO_OUTREACH
  // grant (a lint-clean, commitment-free draft). ON is not approval-only (sweep #3960 A5).
  linkProspectOutreach: process.env.GATE_LINK_OUTREACH === 'true',

  // Outreach Drafter — in-process cron that claims outreach prospects, drafts a
  // 1:1 pitch via Claude, and parks it as 'drafted' for the approval queue. It
  // NEVER sends. Independent of linkProspectOutreach so drafts can be generated
  // and reviewed BEFORE the send valve is armed (two-step trust ladder). Default
  // OFF in prod.
  outreachDrafter: isProd ? process.env.GATE_OUTREACH_DRAFTER === 'true' : true,

  // Signup Runner — the citation/directory submission lane: the classifier cron
  // and (Phase 1b) the fail-closed browser runner that auto-submits FREE listings
  // and parks account/payment/CAPTCHA-gated ones. Never spends money (payments are
  // Phase 2). Default OFF in prod; the manual classify/run CLIs work regardless.
  // PREREQUISITE before enabling in prod: an egress firewall on the runner's Railway
  // service blocking private CIDRs (RFC1918 / 169.254 / ::1 / fc00::/7) — the browser
  // runner drives a headless browser against untrusted pages (see signup-runner.js).
  signupRunner: isProd ? process.env.GATE_SIGNUP_RUNNER === 'true' : true,

  // Current Customer Quote Text — a current or past customer who sends the
  // website quote form gets the lead text's CALL or TEXT offer (at most one a
  // day per phone, no STOP line) and rings one Leads alert; a CALL or TEXT
  // reply to that text is then handled as a lead's (owner 2026-11-02, "text
  // and bell"). Off unless exactly 'true'; off, the form writes its note
  // only, as before. See services/lead-auto-reply.js.
  currentCustomerQuoteText: process.env.GATE_CURRENT_CUSTOMER_QUOTE_TEXT === 'true',

  // Form-Aware Lead TEXT Reply (owner 2026-12-04, "build it"): when a website
  // quote lead replies TEXT within 14 days of a form carrying one of the 7
  // allowlisted service labels, acknowledge the service in plain English and
  // ask for extra details instead of re-asking which service they want; for
  // leads with a street address, advance intake to estimate_drafted so their
  // diagnostic reply lands in the normal Inbox. Off unless exactly 'true'.
  // See services/lead-call-text-followup.js.
  leadTextFormAwareReply: process.env.GATE_LEAD_TEXT_FORM_AWARE_REPLY === 'true',

  // Voicemail Address Auto-Draft (owner 2026-12-06 "ok go", DARK by default):
  // workable new-lead voicemails with a street-numbered address + concrete
  // service trigger estimator drafting without quote_requested=true (~5-10
  // extra drafts/mo, ~$0.50-$1.50/mo, ~$0.02-$0.05/day; spoken addresses stay
  // manual-review in call-estimate-auto-send.js). Read via
  // voicemailAddressDraftLive(); kill = unset.
  get voicemailAddressDraft() { return voicemailAddressDraftLive(); },

  // SMS prompt auto-promote (owner rulings 2026-09-27 and 2026-10-24): the texting drafter's
  // prompt improves with no human approval step. A pathology proposal becomes ONE candidate
  // rule block, the sealed exam grades the drafter with it against the current prompt, a
  // candidate that clears the bar goes live under its own prompt_version tag, and a daily
  // monitor retires it when live drafts or customer replies get worse. This deliberately
  // replaces the old "proposals never auto-apply" rule of sms-pathology-ledger.js. Modes:
  // unset/anything else = off (nothing runs); 'observe' = candidates, exams and decisions are
  // recorded and NOTHING activates; 'true' = activation and rollback. Exam runs spend real LLM
  // API calls. Read at call time through smsPromptAutopromoteMode(); this entry is on in both
  // non-off modes (logGateStatus only).
  get smsPromptAutopromote() { return smsPromptAutopromoteMode() !== 'off'; },

  // Automatic link-free resend for tech_en_route SMS blocked by Twilio 30007
  // (owner 2026-12-04 "Yes (build resend):", ~$0.55/mo, dark by default).
  // Modes: 'off' | 'shadow' | 'true'. Read at call time via sms30007LinkFallbackMode();
  // this entry is for logGateStatus only.
  get sms30007LinkFallback() { return sms30007LinkFallbackMode() !== 'off'; },

  // Lead Estimate Automation — generates priced draft estimates from new
  // lead-webhook submissions. Explicit opt-in everywhere so leads can keep
  // flowing while quoting stays manual.
  leadEstimateAutomation: process.env.GATE_LEAD_ESTIMATE_AUTOMATION === 'true',

  // Lead draft county size (owner 2026-10-24, option A of the lead draft
  // page): a lead draft priced on the default home size gets the county-
  // assessed home and lot size from the property lookup (a free cache read at
  // build time; one paid lookup in the background, then a guarded re-price of
  // an untouched draft). Exactly `true`. Read at call time in
  // services/lead-draft-measurements.js; this entry is for logGateStatus only.
  leadDraftPropertyLookup: process.env.GATE_LEAD_DRAFT_PROPERTY_LOOKUP === 'true',

  // Lead Estimate Auto-Send — sends generated lead-webhook draft estimates
  // after a delay. Requires leadEstimateAutomation in the scheduler too.
  leadEstimateAutoSend: process.env.GATE_LEAD_ESTIMATE_AUTO_SEND === 'true',

  // Lead Webhook Turnstile — enforce Cloudflare Turnstile on the public,
  // unauthenticated lead webhook (POST /api/leads). Closes the direct-POST spam
  // vector: without it any bot can mint a lead + customer + draft estimate and
  // page the owner's cell. Explicit opt-in in EVERY environment (off in dev/test
  // too) so the Jest suite + local forms that issue no token keep working, and so
  // prod stays on today's behavior until (a) TURNSTILE_SECRET_KEY is set on
  // Railway and (b) the Astro forms shipping the widget have fully propagated on
  // Cloudflare Pages. While OFF, tokens are still verified-and-logged (shadow)
  // but never block; a missing secret or a Cloudflare error always fails OPEN so
  // real leads never break. Flip GATE_LEAD_TURNSTILE=true to begin blocking.
  leadTurnstile: process.env.GATE_LEAD_TURNSTILE === 'true',

  // Newsletter Turnstile — enforce Cloudflare Turnstile on POST /api/public/newsletter/subscribe
  // across all sources (owner 2026-12-14 "ADD TUNSTILE", $0). Dark by default so the Astro fleet
  // ships the widget and shadow verification runs before enforcement flips on; read at call time
  // via newsletterTurnstileLive(). Kill = unset.
  newsletterTurnstile: process.env.GATE_NEWSLETTER_TURNSTILE === 'true',

  // Unverified lead hold (owner 2026-10-04). While leadTurnstile enforces, a
  // lead form that posts with NO token (the visitor's background check never
  // finished) is saved as a customer-less lead with a bell for the office
  // instead of answered 403 with nothing saved. No customer, estimate, text,
  // email, agent run or bridge call is created for a held lead. Rejected,
  // oversized and unmapped-host tokens still get the 403. Default on;
  // GATE_LEAD_UNVERIFIED_HOLD=false restores the plain 403.
  leadUnverifiedHold: process.env.GATE_LEAD_UNVERIFIED_HOLD !== 'false',

  // Estimate accept-card phone (owner 2026-10-04). An estimate with no phone
  // and no linked customer cannot become a customer, and the card step and
  // the accept refuse it with "call the office". On, the estimate page asks
  // for a mobile number in the "Confirm your details" card and
  // PUT /api/estimates/:token/contact-phone saves it on the estimate before
  // the card step. A typed number that already belongs to a customer is never
  // saved or attached: the office gets a bell. Default on;
  // GATE_ESTIMATE_ACCEPT_PHONE=false hides the field and 404s the route.
  estimateAcceptPhone: process.env.GATE_ESTIMATE_ACCEPT_PHONE !== 'false',

  // AutoPay Customer SMS — customer-facing autopay/pre-charge/payment-retry
  // texts are opt-in everywhere until the WaveGuard autopay rollout is
  // verified. This does not affect internal admin alerts.
  autopayCustomerSms: process.env.GATE_AUTOPAY_CUSTOMER_SMS === 'true',

  // Customer SMS send window (owner ruling 2026-08-07): automated customer/
  // lead texts only between 8:00 AM and 8:00 PM ET — an evening schedule
  // change had the reminder cron texting customers at 9:15 PM. Enforced as
  // a sendCustomerMessage validator plus a pre-send guard in the reminder
  // cron (24h reminders that would defer into the visit's own day are
  // skipped outright). Operator-initiated sends and conversational replies
  // are exempt. Opt-in in EVERY environment; unset = today's behavior.
  smsSendWindow: process.env.GATE_SMS_SEND_WINDOW === 'true',

  // Email-first 72h appointment reminders for ONE-TIME visits (owner
  // rulings 2026-08-29): a one-time visit's 72h reminder DEFAULT channel
  // becomes email — the appointment.reminder_72h template with the
  // self-serve reschedule CTA and the card-hold fee-policy note — with the
  // existing no-usable-email SMS fallback intact. Recurring-lineage visits
  // (is_recurring / recurring_parent_id / recurring_pattern) keep their SMS
  // rhythm; explicit 'both' preferences keep both legs; the 24h reminder is
  // untouched. Customer-facing channel change: explicit opt-in in EVERY
  // environment; unset = SMS-led 72h reminders (today's behavior).
  reminder72hEmailFirst: process.env.GATE_REMINDER_72H_EMAIL_FIRST === 'true',
  // GATE_REMINDER_24H_ALWAYS_EMAIL (default 24h reminders send Text + Email when a deliverable email is on file, dark). Boot-log entry only; the call-time reader is reminder24hAlwaysEmailLive().
  reminder24hAlwaysEmail: process.env.GATE_REMINDER_24H_ALWAYS_EMAIL === 'true',
  // GATE_MOVE_NOTICE_EMAIL (the email version of a reschedule or cancellation text that reached nobody, dark). Boot-log entry only; the call-time reader is moveNoticeEmailLive().
  moveNoticeEmail: process.env.GATE_MOVE_NOTICE_EMAIL === 'true',

  // Pre-connect caller screen — inbound callers with NO customer match AND
  // STIR/SHAKEN attestation B (spoofed-number robocall profile; 67% dead-air
  // in 60d of prod signal, ~2% of lead calls) must press a key before staff
  // phones ring. Failures land in the Waves voicemail recorder, never a
  // hangup. Caller-facing friction: explicit opt-in in EVERY environment.
  // Off → qualifying calls are only stamped
  // call_log.metadata.preconnect_screen='would_gate' (shadow daily counters,
  // zero caller impact).
  callPreconnectScreen: process.env.GATE_CALL_PRECONNECT_SCREEN === 'true',
  // Press-1 screen for every unknown caller (owner 2026-11-24 "trial", 14-day
  // trial; needs GATE_CALL_PRECONNECT_SCREEN). On: an unknown caller on any
  // attestation hears the press-1 prompt unless the number is a staff phone, on
  // a live lead, or a remembered caller (talked with the office 30 s+ or left a
  // message over 10 s before; services/press1-screen-all-unknown.js), and a
  // failed-screen call's missed-call push is quiet. Named risk: a real caller
  // who does not press 1. Kill = unset (instant off: code reads
  // callScreenAllUnknownLive() at call time). Off = no extra read.
  callScreenAllUnknown: process.env.GATE_CALL_SCREEN_ALL_UNKNOWN === 'true',
  // Smart Risk Shield — $0 behavioral/network risk signals + expanded safe bypasses
  // across all press-1 screening (owner 2026-12-08 "smart lookup"; needs
  // GATE_CALL_PRECONNECT_SCREEN; read at call time via callScreenSmartSignalsLive()).
  // Expands safe bypasses (leads, active techs, Google Ask Maps 833, remembered
  // callers, staff-replied SMS threads) to STIR-B too, and screens risky unknowns:
  // active 7-digit spam blocks, repeat/cross-line silent callers, prior undelivered
  // non-landline SMS, toll-free lines, and cached nonFixedVoip (180d). Kill = unset.
  callScreenSmartSignals: process.env.GATE_CALL_SCREEN_SMART_SIGNALS === 'true',
  // Smart Risk Shield live virtual-VoIP check — Twilio Lookup v2 line_type_intelligence
  // on cache miss/expiry (180d cache in phone_line_types, 800ms hard fail-open timeout,
  // screens nonFixedVoip only; owner 2026-12-08 "smart lookup", ~$0.48-$0.80/mo).
  // Needs GATE_CALL_PRECONNECT_SCREEN + GATE_CALL_SCREEN_SMART_SIGNALS; read at call
  // time via callScreenVoipLookupLive(). Kill = unset (falls back to $0 smart signals).
  callScreenVoipLookup: process.env.GATE_CALL_SCREEN_VOIP_LOOKUP === 'true',
  // Hands-free "Press 1 or Say Hello" pre-connect challenge (owner 2026-12-14,
  // ~$1.95/mo at ~95 screened calls/mo; needs GATE_CALL_PRECONNECT_SCREEN; read
  // at call time via callScreenVoiceKeyLive()). Plays opening + FL §934.03
  // disclosure before a single <Gather input="dtmf speech"> (1-5 words or any
  // key passes; Gather #2 stays $0 DTMF-only fallback). Kill = unset.
  callScreenVoiceKey: process.env.GATE_CALL_SCREEN_VOICE_KEY === 'true',
  // CALL-reply Virginia-first routing + missed-CALL 1-segment GSM-7 fallback text
  // (owner 2026-12-14 "ok do your rec", ~$0.10-$0.20/mo; read at call time via
  // leadCallFallbackLive()). Rings Virginia first Mon-Fri 8 AM-5 PM ET, falls back
  // to Adam, then sends one plain fallback text if final ring goes unanswered. Kill = unset.
  leadCallFallback: process.env.GATE_LEAD_CALL_FALLBACK === 'true',

  // Live call transcription (live-call suite PR 1, owner 2026-11-16 "ok build all"): after a staff
  // press 1, Twilio Real-Time Transcription runs on the caller's call and posts each final utterance to
  // /api/webhooks/twilio/live-transcription (services/live-call-transcription.js). Twilio spend: owner flip.
  liveCallTranscription: process.env.GATE_LIVE_CALL_TRANSCRIPTION === 'true',

  // Live-call upset-caller alert (owner 2026-11-16 "ok build all"): services/live-call-upset-alert.js. Haiku spend: owner flip.
  liveCallUpsetAlert: process.env.GATE_LIVE_CALL_UPSET_ALERT === 'true',

  // Payment-step-abandonment follow-up EMAIL — emails customers who reached
  // the save-a-card step of accepting an estimate (Auto Pay card on a
  // recurring accept, or the one-time card hold; estimate_checkout_events
  // row) but never completed the acceptance. Successor to the deposit-
  // abandonment recovery above — deposits are retired from the accept flow.
  // Customer-facing auto-send: explicit opt-in in EVERY environment. Until
  // the gate is on, the follow-up cron only logs candidate counts (shadow)
  // and never claims or sends.
  paymentStepFollowup: process.env.GATE_PAYMENT_STEP_FOLLOWUP === 'true',

  // Estimate engagement engine — behavior-triggered follow-up EMAILS keyed
  // to estimate view sessions (return visit, dark-then-return, high intent,
  // unopened, gone-quiet, expiring). V1 scope: pest + lawn estimates only.
  // Customer-facing auto-send: explicit opt-in in EVERY environment. Until
  // the gate is on, the engine still schedules and consumes jobs but marks
  // them 'shadow' and logs the would-send — volume is judgeable with zero
  // send risk and no post-flip backlog burst.
  estimateEngagementFollowup: process.env.GATE_ESTIMATE_ENGAGEMENT_FOLLOWUP === 'true',

  // Abandoned-booking recovery — chases /book drop-offs (booking_intents) with a
  // ~1h recovery SMS + ~24h email. A customer-facing auto-send, so it FAILS CLOSED
  // (explicit opt-in in EVERY environment) per the house rule — a preview/dev env
  // with real Twilio/SendGrid creds + cronJobs on must NOT auto-send. Owner sets
  // GATE_BOOKING_ABANDON_RECOVERY=true on prod at merge to go live (effectively
  // "live on merge", one env flip). Off → the cron only shadow-logs candidates.
  bookingAbandonRecovery: process.env.GATE_BOOKING_ABANDON_RECOVERY === 'true',

  // Estimate Clarify Asks — when automated quote drafting dead-ends on a
  // machine-readable missing item (no address / no concrete service), park
  // ONE clarifying SMS in /admin/drafts (intent 'estimate_clarify') for the
  // owner's one-click approval. The writer never sends; the approve route
  // re-checks this gate before putting anything on the wire. Off → dead
  // ends keep today's operator-bell-only behavior.
  estimateClarifyAsks: process.env.GATE_ESTIMATE_CLARIFY_ASKS === 'true',

  // Pause the call recording while card details are spoken (live-call suite part 9, owner 2026-11-16
  // "ok build all"): services/live-call-card-pause.js pauses the Dial recording for 90 s when a stored
  // live utterance names card details. Risk: a failed resume leaves the rest of the recording silent.
  callRecordingCardPause: process.env.GATE_CALL_RECORDING_CARD_PAUSE === 'true',

  // Photo-text auto-triage (services/photo-text-triage.js) — an inbound
  // text with a photo that reads like a lawn/plant/pest "what is this" runs
  // the admin photo-assessment pipeline (source 'auto_triage') and parks ONE
  // pending message_drafts reply (intent 'photo_triage') in /admin/drafts.
  // The lane never sends; approval does. logGateStatus only — the service
  // reads gateEnvValue('GATE_PHOTO_TRIAGE') at CALL time.
  photoTriage: gateEnvValue('GATE_PHOTO_TRIAGE'),

  // Clarify unit write-back — when the customer texts back the apartment/
  // unit the completed-call clarify ask requested, write it into the record:
  // lead address line 2; the customer's line 2 when their own address IS
  // that building; otherwise the building + unit as a property row on the
  // account (owner ruling 2026-09-03). Off → the reply is stamped on the
  callLiveAssist: process.env.GATE_CALL_LIVE_ASSIST === 'true',

  // Live Call Co-Pilot 2.0 inline booking + draft quote preview/send (Moonshot 2, owner 2026-12-02 "go moonshot 2").
  // Strict 'true', read at call time via callLiveCopilotActionsLive(); dark by default. Off = endpoints 409 + read-only links.
  callLiveCopilotActions: process.env.GATE_CALL_LIVE_COPILOT_ACTIONS === 'true',

  // Ads Budget Live Push — allow the 2-hourly capacity-based budget cron
  // (BudgetManager.adjustBudgets) to push its budget changes to the Google
  // Ads API. Off until the owner verifies campaign links + base budgets in
  // /admin/ads: with it off the cron records intended budgets locally only
  // (dashboard/advisor state, no real spend change). Manual budget/mode
  // controls in /admin/ads push live regardless of this gate — it covers
  // only the autonomous loop. Controls real ad spend, so like the auto-send
  // gates it FAILS CLOSED (explicit opt-in in EVERY environment): a dev or
  // preview env with copied Google Ads creds + cronJobs open must never
  // mutate live campaign budgets by default.
  adsBudgetLivePush: process.env.GATE_ADS_BUDGET_LIVE_PUSH === 'true',

  // Ads capacity by work day (owner 2026-10-25). Registered for logGateStatus
  // only; BudgetManager reads adsCapacityWorkDaysLive() at CALL time. Ships
  // DARK. Kill switch: unset - capacity counts every assignable technician.
  adsCapacityWorkDays: process.env.GATE_ADS_CAPACITY_WORK_DAYS === 'true',

  // Ads gap-fill rule (owner 2026-10-29, plan A). Registered for logGateStatus only; BudgetManager reads adsGapRuleMode() at CALL time.
  // Ships DARK (shadow records only). Kill switch: unset - the one-day capacity rule decides as before.
  adsGapRule: ['shadow', 'true'].includes(String(process.env.GATE_ADS_GAP_RULE || '').trim().toLowerCase()),

  // Booking "pay per application" — LINKED-ESTIMATE, PEST-ONLY BY DESIGN: prices
  // ONLY a booking explicitly linked to an estimate (estimate_id), and only for
  // the quarterly pest_control series this route actually seeds (lawn/mosquito/
  // tree bookings are single visits). Everything else fails closed to today's
  // price-less behavior. Lighting up the common quote-wizard booking (no
  // estimate_id) is a follow-up that passes a server-trusted estimate reference
  // from the quote flow — not identity inference. When priceable (service- +
  // cadence-bound, no supplemental program), stamp the per-application price +
  // payment_method_preference='pay_at_visit' + create_invoice_on_complete onto
  // the booked visit (and its inherited recurring follow-ups) so completion
  // invoicing bills each visit from estimated_price. Self-booked customers carry
  // no WaveGuard tier, so the invoice-on-complete flag is what makes completion
  // auto-invoice fire. No charge or card capture happens AT booking; billing +
  // card-save ride the existing completion → invoice → /pay path. A money-path
  // behavior change, so it FAILS CLOSED (explicit opt-in in every environment);
  // off → bookings stay price-less as before. Owner sets
  // GATE_BOOKING_PAY_AT_VISIT=true after verify.
  bookingPayAtVisit: process.env.GATE_BOOKING_PAY_AT_VISIT === 'true',

  // Proactive line-type lookup — before the first SMS to a number, Twilio Lookup
  // its line type and skip landlines (avoids the wasted send + 30006 bounce that
  // the reactive suppression in #2160 only catches after the fact). Adds a paid
  // Lookup (~$0.008) on the first send to each uncached number, so it is opt-in
  // in EVERY environment until the owner enables it; results cache in
  // phone_line_types (one lookup per number, ever) and detected landlines also
  // get a non_mobile suppression row.
  proactiveLineTypeLookup: process.env.GATE_PROACTIVE_LINETYPE_LOOKUP === 'true',

  // Zero-triage call pipeline (2026-07-10 mining mission).
  // Early call summary from the live text (live-call-early-summary.js), dark: strict === 'true'. Read when a call's
  // live text stops; off = no Haiku call and no new summary (saved ones still show and still drop on a card quarantine).
  callEarlySummary: process.env.GATE_CALL_EARLY_SUMMARY === 'true',
  // Shadow records evidence; true also silences confident unknown-sender pitches.
  smsSpamClassifier: ['shadow', 'true'].includes(String(process.env.GATE_SMS_SPAM_CLASSIFIER || '').trim().toLowerCase()),
  // Admin bell for service-request voicemails that do NOT take the workable
  // lead path (existing-customer or content-veto'd voicemails with concrete
  // service intent + callback number). Bell only — no customer comms.
  voicemailCallbackAlert: process.env.GATE_VOICEMAIL_CALLBACK_ALERT === 'true',
  // Missed-call bell for numbers with NO customer on file (new prospects who
  // hung up at the voicemail greeting). Bell only — no customer comms. Ships
  // dark; the bell stays customers-only until the owner flips it.
  missedCallUnknownCallers: process.env.GATE_MISSED_CALL_UNKNOWN_CALLERS === 'true',
  // Nightly self-audit: samples recent calls, strong-model re-read, drift
  // metrics to call_audit_findings; alerts ONLY on threshold breach.
  callSelfAudit: process.env.GATE_CALL_SELF_AUDIT === 'true',
  // Spoken staff notes and reminders on a live call (owner 2026-11-16 "ok build all, use haiku", live-call suite part 12):
  // services/live-call-spoken-notes.js, 2-minute job. Haiku spend: owner flip. Bell only, never a customer message.
  callSpokenNotes: process.env.GATE_CALL_SPOKEN_NOTES === 'true',
  // Correction loop for calls (logGateStatus only; read live via callIncidentsLive()).
  callIncidents: gateEnvValue('GATE_CALL_INCIDENTS') && process.env.GATE_CALL_SELF_AUDIT === 'true',
  // Fail-open booking: a CONFIRMED appointment books despite recoverable
  // contact-field flags (ANI satisfies caller_phone_missing; an existing
  // customer's on-file address clears address flags; garbled email is
  // advisory). Google Address Validation still governs new addresses; hard
  // blocks (out_of_service_area, do_not_contact, caller_not_authorized, spam)
  // stay. Creates real appointments — owner-flip only.
  callFailOpenBooking: process.env.GATE_CALL_FAIL_OPEN_BOOKING === 'true',
  // Web-form lead, street-level address (owner ruling 2026-09-30): a new lead
  // whose address on file came from their own web form and who does not
  // repeat it on the call books to that form address even when Google
  // confirms only the STREET (route), not the house — new-build streets in
  // Parrish and Lakewood Ranch that Google has not indexed yet. The office
  // gets an address read-back card. Needs callFailOpenBooking. Creates real
  // appointments — owner-flip only. This entry is for logGateStatus only:
  // call-recording-processor.js reads GATE_CALL_LEAD_FORM_ADDRESS_STREET_LEVEL
  // at call time via callLeadFormAddressStreetLevelLive().
  callLeadFormAddressStreetLevel: process.env.GATE_CALL_LEAD_FORM_ADDRESS_STREET_LEVEL === 'true',
  // A business address with no unit is not held for the "which unit?" ask when
  // the caller says they own, bought, lease or occupy the WHOLE building and
  // Google Address Validation says the address is a business. Same waiver
  // marker as the whole-structure gate (reason 'business_whole_building'), so
  // the audits rebuild it. Owner ruling 2026-10-06; the owner accepted the risk
  // of a strip-mall caller who has a suite. Both directions. Off →
  // byte-identical.
  callBusinessWholeBuildingNoUnit: process.env.GATE_CALL_BUSINESS_WHOLE_BUILDING_NO_UNIT === 'true',
  // Agent-commitment booking authorization: when OUR agent explicitly
  // committed to the confirmed slot on the call ("we'll confirm it for noon
  // on Sunday" — evidence-pinned to an AGENT-spoken quote), a third-party
  // caller (realtor/PM booking for a buyer/tenant) no longer hard-blocks on
  // caller_not_authorized: the appointment books and the flag files as an
  // advisory "confirm the account holder" card (book-and-flag). All other
  // hard blocks stay. Independent of callFailOpenBooking. Creates real
  // appointments — owner-flip only.
  callAgentCommitBooking: process.env.GATE_CALL_AGENT_COMMIT_BOOKING === 'true',
  // Unclear-service assessment booking (owner-approved review item, 2026-09-30):
  // a call with a CONFIRMED on-the-hour time and a trusted address is not held
  // on ambiguous_pest_or_service — the existing fail-open
  // "Waves Assessment" fallback books it and the office keeps its advisory
  // card to set the real service. Ships DARK: strict `=== 'true'`, default
  // off. Rides GATE_CALL_FAIL_OPEN_BOOKING (inert without it). Read through
  // isEnabled('callUnclearServiceAssessment') by the call processor, which
  // hands canAutoRoute the boolean as opts.unclearServiceAssessment.
  callUnclearServiceAssessment: process.env.GATE_CALL_UNCLEAR_SERVICE_ASSESSMENT === 'true',
  // Agreed one-time job on a call (owner 2026-11-22, "fix", then "card"). On
  // 2026-11-21 a caller booked a same-day one-time ant job at the one-time
  // price staff stated ("One-time service is $250, but it varies"); she had
  // spoken of a monthly plan with another company, and the booker made a
  // Monthly Pest Control visit. On, a call on which staff priced ONE one-time
  // job keeps the one-time service the V2 extraction named on the lead and
  // the call record. When the recurring-intent rule would have changed the
  // service, the AI books no visit and sends no text: the office gets the
  // approved-but-unbooked Needs Review card (skipped_reason
  // agreed_one_time_job_office_books) and books the visit with its price.
  // Inbound calls only. It changes what the AI books, so the flip is the
  // owner's. Ships DARK: strict `=== 'true'`. Off: every call books as before.
  // This entry is for logGateStatus only: the canonical CALL-TIME reader is
  // callAgreedOneTimeJobLive() below.
  callAgreedOneTimeJob: process.env.GATE_CALL_AGREED_ONE_TIME_JOB === 'true',
  // Companion trust gate for callAgentCommitBooking: the Agent:/Caller:
  // transcript labels the commitment-grounding relies on are LLM-inferred
  // today (labelTranscriptWithOpenAI infers unclear identities; its integrity
  // check preserves words, not attribution). Flip ONLY when speaker labels
  // come from a deterministic source (dual-channel recording / channel-
  // derived diarization) — or when the owner explicitly accepts LLM-label
  // risk. Without this gate the agent-commitment demotion never fires, even
  // with GATE_CALL_AGENT_COMMIT_BOOKING on. Owner-flip only.
  // Stays exact 'true' (codex #7732 security review): Agent/Caller labels are
  // LLM-inferred, so the trusted-speaker path fails closed on any other value.
  callAgentCommitTrustedLabels: process.env.GATE_CALL_AGENT_COMMIT_TRUSTED_LABELS === 'true',
  // Commercial dictated booking (owner ruling 2026-09-30, call-booker gates
  // review item 8): a commercial job that Waves staff dictate on the call AND
  // the caller accepts, with a price agreed and grounded, books without the
  // office. INBOUND calls only for now (outbound speaker labels have swapped;
  // it waits for staff identity that does not depend on the labels). Safety:
  // BOTH the staff commitment quote and the caller's acceptance quote must be
  // found word for word in a turn of their own speaker (the reschedule
  // grounding, call-reschedule-agreement.js), so a missing or swapped speaker
  // label fails closed. Also needs GATE_CALL_AGENT_COMMIT_BOOKING (its kill
  // switch) and GATE_CALL_AGENT_COMMIT_TRUSTED_LABELS. Only clears
  // commercial_requires_quote; a job with no price agreed on the call still
  // goes to the office. The extraction judges the language (schema 1.21.0);
  // the code only verifies the pinned quotes. Ships DARK: off unless exactly 'true'. This entry is
  // for logGateStatus only — the canonical CALL-TIME reader is
  // callCommercialDictatedBookingLive() below. Creates real appointments —
  // owner-flip only.
  callCommercialDictatedBooking: process.env.GATE_CALL_COMMERCIAL_DICTATED_BOOKING === 'true',
  // A commercial Waves Assessment that staff book on the call with no price
  // discussed auto-books, outbound callback calls included (owner ruling
  // 2026-10-06). Ships DARK: off unless exactly 'true'. This entry is for
  // logGateStatus only — the canonical CALL-TIME reader is
  // callCommercialAssessmentBookingLive() below. Creates real appointments —
  // owner-flip only.
  callCommercialAssessmentBooking: process.env.GATE_CALL_COMMERCIAL_ASSESSMENT_BOOKING === 'true',
  // Call extraction V2 sends its rules as a static, cacheable system part and the
  // call's facts and transcript as the user message. Ships DARK: off unless
  // exactly 'true'. This entry is for logGateStatus only — the canonical
  // CALL-TIME reader is callExtractionSystemPromptLive() below.
  callExtractionSystemPrompt: process.env.GATE_CALL_EXTRACTION_SYSTEM_PROMPT === 'true',
  // A new caller who gave a last name but no first name still becomes a customer and
  // books; the missing first name files an advisory card (owner ruling 2026-10-02).
  // Ships DARK: off unless exactly 'true'. This entry is for logGateStatus only —
  // the canonical CALL-TIME reader is callFirstNameAdvisoryLive() below.
  callFirstNameAdvisory: process.env.GATE_CALL_FIRST_NAME_ADVISORY === 'true',
  // Last-name suggestion for a phone caller who gave only a first name (owner
  // ruling 2026-10-08). Ships DARK: off unless exactly 'true'. This entry is for
  // logGateStatus only — the canonical CALL-TIME reader is
  // callLastNameLookupLive() below.
  callLastNameLookup: process.env.GATE_CALL_LAST_NAME_LOOKUP === 'true',
  // Bait station visits on the one-screen Fast Complete sheet (owner ruling
  // 2026-10-08). Ships DARK: off unless exactly 'true'. This entry is for
  // logGateStatus only — the canonical CALL-TIME reader is
  // stationFastCompleteLive() below.
  stationFastComplete: process.env.GATE_STATION_FAST_COMPLETE === 'true',
  // Pin check after a visit (owner "build guardrail" 2026-10-09). Ships DARK: off
  // unless exactly 'true'. This entry is for logGateStatus only — the canonical
  // CALL-TIME reader is pinParkedCheckLive() below.
  pinParkedCheck: process.env.GATE_PIN_PARKED_CHECK === 'true',
  // Implied consent for INBOUND bookings: a caller who called us and agreed to
  // a time has implied consent for the transactional confirmation SMS
  // (established business relationship). do-not-contact always overrides.
  // Sends customer SMS — owner-flip only.
  callInboundImpliedConsent: process.env.GATE_CALL_INBOUND_IMPLIED_CONSENT === 'true',
  // Payer (third-party Bill-To) linkage from a call: when a caller names a
  // DISTINCT paying party (e.g. "the owner Jim pays by credit card", "bill the
  // management company"), find-or-create a `payers` Bill-To from that contact
  // and stamp payer_id on the booking so the completion invoice routes to the
  // payer's AP inbox. Reuses the existing (live) payer subsystem; only fires
  // alongside GATE_CALL_SECONDARY_CONTACT (the payer IS a secondary party).
  callPayerLinking: process.env.GATE_CALL_PAYER_LINKING === 'true',
  // OUTBOUND-callback auto-booking: a confirmed booking taken on an outbound
  // call (a return call to an inbound lead) creates the appointment LIVE, the
  // same as an inbound one — status confirmed, reminders armed, lead
  // converted, confirmation + card-request through the normal TCPA-gated legs
  // — instead of being skipped as 'outbound_call'. (The pending-office-review
  // hold this gate originally shipped with was removed 2026-08-11 by owner
  // directive, PR #3361 — enabling this is a fully customer-facing lane, not
  // a staged rollout.) Requires a real catalog service (no generic-placeholder
  // fallback for outbound). Off → outbound bookings stay manual.
  callOutboundBooking: process.env.GATE_CALL_OUTBOUND_BOOKING === 'true',
  // GATE_SHORT_CALL_RECORDING_SWEEP: read at CALL time via shortCallRecordingSweepLive(); this entry is for logGateStatus.
  shortCallRecordingSweep: process.env.GATE_SHORT_CALL_RECORDING_SWEEP === 'true',
  // GATE_CALL_MARIN_POST_PROCESS: read at CALL time via callMarinPostProcessLive(); this entry is for logGateStatus.
  callMarinPostProcess: process.env.GATE_CALL_MARIN_POST_PROCESS === 'true',
  // GATE_CALL_FLEX_TIME_AUTO_BOOK: read at CALL time via callFlexTimeAutoBookLive(); this entry is for logGateStatus.
  callFlexTimeAutoBook: process.env.GATE_CALL_FLEX_TIME_AUTO_BOOK === 'true',
  // Call commitments: every processed call records what Waves promised and
  // what the caller agreed to as evidence-linked rows (call_commitments),
  // seeded from the V2 extraction plus one bounded model pass over the
  // transcript, and links each promise to the later record that fulfils it.
  // Off → nothing is written; the Calls tab still renders rows already
  // recorded. Kill switch: unset. See services/call-commitments.js.
  callCommitments: process.env.GATE_CALL_COMMITMENTS === 'true',
  // One-hour follow-up pager (owner ruling 2026-09-26): a promise made on a
  // call (callback, quote, a time to come out) is due within one hour of
  // 8 AM–8 PM ET time; a missed one rings one bell, and a standing bell lists
  // everything missed in the last 24 hours. Internal only. Needs
  // callCommitments. Off → no-op. See services/followup-sla-watcher.js.
  followupSlaAlerts: process.env.GATE_FOLLOWUP_SLA_ALERTS === 'true',
  // Admin bell when a LEAD calls back on a number that still carries an
  // open, unkept Waves promise (a callback, a quote, a time to come out)
  // from an earlier unbooked call — the repeat-caller bell above only rings
  // on 3+ calls in 3 hours and misses a single, hours-later callback (owner
  // audit 2026-09-26: 41 such leads in 60 days). Needs callCommitments.
  // Bell only — no customer comms. Ships dark. See
  // services/promise-chaser-bell.js.
  promiseChaserBell: process.env.GATE_PROMISE_CHASER_BELL === 'true',
  // Call reschedule apply: a matched existing customer's agent-committed move
  // of a visit already on the books (V2 reschedule_requested + confirmed
  // start) is applied to that visit through the rebooker, the access note
  // lands on the visit, and the call's reschedule cards resolve as 'auto'.
  // Fail-closed on identity, confidence, and a single unambiguous visit.
  // Sends NO customer communication (owner directive 2026-09-08); the
  // reminder cron simply reads the new time. Off → cards stay open as
  // before. See services/call-reschedule-apply.js.
  // Automatic moves also require GATE_CALL_AGENT_COMMIT_TRUSTED_LABELS.
  callRescheduleApply: process.env.GATE_CALL_RESCHEDULE_APPLY === 'true',
  // Missing-departure/arrival tracking: flags a scheduled_services row whose
  // promised window (the last communicated arrival window — SMS/email/call
  // evidence, never the raw schedule) has passed with no en_route/arrived
  // evidence. Stage 1 (45 min) notifies the assigned tech; stage 2 (150 min,
  // or any unassigned visit) also raises an office Action Queue alert
  // through the existing tech_late/unassigned_overdue dispatch-alert
  // lifecycle. Off → services/no-show-detector.js#sweep is a no-op; the
  // READ-ONLY replay CLI (ops/agents/replay-no-show-detector.js) still runs
  // regardless of this gate. Staff alerts only — no customer comms.
  noShowDetector: gateEnvValue('GATE_NOSHOW_DETECTOR'),
  // Unrecorded-call alert: the "Twilio has no recording either" step of the
  // existing 5-min missing-recording sweep (call-recording-processor
  // .recoverMissingRecentRecordings). Rings an admin bell for any answered
  // inbound call (>=60s, not voicemail/AI-relay) still without a recording
  // 30 min after it ENDED — the blind spot the ingest watchdog can't see
  // (the SID IS known; the audio never arrived). Born 2026-08-29: pool
  // exhaustion → webhook 502 → Twilio's static voice-fallback bridged a
  // 4:17 call with no <Dial record>, so no transcript/extraction/lead ever
  // followed. Reads notifications; writes only admin bells.
  // Off → the sweep recovers recordings exactly as before, no bells.
  unrecordedCallWatchdog: process.env.GATE_UNRECORDED_CALL_WATCHDOG === 'true',
  // Live-call backup transcript (owner 2026-11-16 "ok build all", live-call suite part 10): when an
  // answered call has NO recording (Twilio holds none, see the watchdog above), its live text
  // (call_live_utterances, GATE_LIVE_CALL_TRANSCRIPTION) becomes the call's transcript and the
  // normal pipeline runs on it: extraction, summary, follow-ups. A call WITH a recording never
  // uses it. Dark: the extracted follow-ups can text a customer. Strict 'true'.
  liveCallBackupTranscript: process.env.GATE_LIVE_CALL_BACKUP_TRANSCRIPT === 'true',
  // Dispatch "Promised on a call, not booked" strip (owner 2026-10-12): a call
  // where staff agreed a visit with the caller and nothing is on the calendar
  // shows as a display-only HELD row on that day, with a Book it button.
  // Reads call_log, scheduled_services, triage_items; writes nothing.
  // Off -> the route returns an empty list and the strip never renders.
  callHeldVisit: process.env.GATE_CALL_HELD_VISIT === 'true',
  // GATE_CALL_PREPAY_CHOICE (annual prepay chosen on a call: carried to Dispatch + one office card per booked call, dark). Boot-log entry only; the call-time reader is callPrepayChoiceLive().
  callPrepayChoice: process.env.GATE_CALL_PREPAY_CHOICE === 'true',
  // GATE_CALL_PHONE_YES_ACCEPT (a call that booked a pest visit on an open estimate files one admin card for the office's accept, dark). Boot-log entry only; the call-time reader is callPhoneYesAcceptLive().
  callPhoneYesAccept: process.env.GATE_CALL_PHONE_YES_ACCEPT === 'true',
  // GATE_AI_CHANGE_CHECK (before-and-after AI citation check per content change + one lost-citations digest leg, dark). Boot-log entry only; the call-time reader is aiChangeCheckLive().
  aiChangeCheck: process.env.GATE_AI_CHANGE_CHECK === 'true',
  // GATE_SAME_QUESTION_CHECK (new-blog same-question check: owner page rewrite instead of a sibling post, dark). Boot-log entry only; the call-time reader is sameQuestionCheckLive().
  sameQuestionCheck: process.env.GATE_SAME_QUESTION_CHECK === 'true',
  // GATE_ROUTE_ENGINE_SUMMARY (engine summary block on the admin Day Scorecard, read-only, dark). Boot-log entry only; the call-time reader is routeEngineSummaryLive().
  routeEngineSummary: process.env.GATE_ROUTE_ENGINE_SUMMARY === 'true',
  // GATE_ALERT_CLEAR_AGENT (alert clear-up agent, shadow only; exactly 'shadow'). Boot-log entry; the call-time reader is alertClearAgentMode().
  alertClearAgent: process.env.GATE_ALERT_CLEAR_AGENT === 'shadow',
  // GATE_CUSTOMER_PROFILE_EDIT (customer edits own name and email, dark). Boot-log entry only; the call-time reader is customerProfileEditLive().
  customerProfileEdit: process.env.GATE_CUSTOMER_PROFILE_EDIT === 'true',
  // Shared-writer cancellation notice (job-status.js): when a visit whose
  // reminders already went out is cancelled through ANY path (cascade,
  // track, IB, raw transition), text the customer the existing
  // appointment_cancelled template instead of vanishing silently
  // (2026-08-05 silent-cancel incident). Fail-closed; owner flips.
  cancelNoticeHook: process.env.GATE_CANCEL_NOTICE_HOOK === 'true',
  // Invoice issued ⇒ visit completed (owner ruling 2026-09-07): an invoice
  // linked to an open visit that is SENT to the customer or PAID (by hand,
  // or by card / bank through the Stripe webhook) closes the visit out
  // quietly (no report / text / review ask / charge; the invoice is reused).
  // Owner ruling 2026-10-04: a past day closes an unstarted or an arrived
  // (on_site) visit; today only an arrived visit closes, and only on a
  // payment (issuedCloseoutVisitRefusal). Ships DARK; owner flips.
  invoiceIssuedClosesVisit: process.env.GATE_INVOICE_ISSUED_CLOSES_VISIT === 'true',
  // Report after pay (owner 2026-11-19): with it on, a payment on the visit day holds an arrived visit it alone bills open for its report. This entry
  // is for logGateStatus only: invoice-issued-closeout.js reads GATE_REPORT_AFTER_PAY at call time via reportAfterPayLive().
  reportAfterPay: process.env.GATE_REPORT_AFTER_PAY === 'true',
  // The technician's own note (owner 2026-11-19): with it on, the pest sheet's report-note route answers with the tidied note. This entry
  // is for logGateStatus only: admin-dispatch.js reads GATE_REPORT_OWN_NOTE at call time via reportOwnNoteLive().
  reportOwnNote: process.env.GATE_REPORT_OWN_NOTE === 'true',
  // Technician visit texts (owner 2026-11-26): with it on, the Visit Brief shows the visit customer's texts of the last 7 days. This entry
  // is for logGateStatus only: admin-schedule.js reads GATE_TECH_VISIT_TEXTS at call time via techVisitTextsLive().
  techVisitTexts: process.env.GATE_TECH_VISIT_TEXTS === 'true',
  techVisitTextPhotos: process.env.GATE_TECH_VISIT_TEXT_PHOTOS === 'true', // read at call time via techVisitTextPhotosLive()
  // Lawn speed (owner 2026-11-19, report speed plan step 4): the lawn sheet starts the recommendation call before the Complete tap. This entry
  // is for logGateStatus only: the route and the context read GATE_LAWN_REC_PREPARE at call time via lawnRecPrepareLive().
  lawnRecPrepare: process.env.GATE_LAWN_REC_PREPARE === 'true',
  // Checkout cash / check receipt (owner 2026-11-18): the dispatch checkout's Cash and Check sheets queue the receipt with the
  // payment, through the automatic receipt queue (the customer's receipt choices apply). Read at CALL time
  // via checkoutTenderReceiptLive() (admin-invoices.js record-payment). Ships DARK; texts and emails customers, so the owner flips.
  checkoutTenderReceipt: process.env.GATE_CHECKOUT_TENDER_RECEIPT === 'true',
  // Per-family plan-rate ledger (owner ruling 2026-08-06): with the gate ON,
  // an accept's customers.monthly_rate becomes the SUM of the customer's
  // customer_plan_rates components, so a multi-plan customer's same-family
  // re-quote replaces only that family's slice instead of the whole scalar.
  // OFF, accepts keep the legacy #3241 scalar semantics byte-for-byte while
  // the ledger dual-writes advisorily (data accumulates pre-flip). Kill
  // switch = unset; owner flips after the ops backfill seeds components.
  planRateLedger: process.env.GATE_PLAN_RATE_LEDGER === 'true',
  // Plan-rate ledger nightly invariant reconcile. This entry is for logGateStatus only: the scheduler tick and
  // services/plan-rate-ledger-reconcile.js read GATE_PLAN_RATE_LEDGER_RECONCILE at call time via
  // planRateLedgerReconcileLive() (which also needs GATE_PLAN_RATE_LEDGER).
  planRateLedgerReconcile: process.env.GATE_PLAN_RATE_LEDGER_RECONCILE === 'true',
  // Cancellation resolution engine + portal cancel v2 (PR E, owner GO
  // 2026-08-30): the deterministic reason→template retention layer
  // (server/services/cancellation-resolution/), the customer cancel-
  // resolution preview endpoint, and the processor's churn tier/rate
  // wind-down (clears waveguard_tier / monthly_rate / plan-rate components
  // on full churn — the 08-30 audit's money-leak fix). OFF, every cancel
  // path behaves byte-identically to H0 (#3614). Most call sites read the
  // env at call time via gateEnvValue('GATE_CANCEL_FLOW_V2'); kill switch =
  // unset. Owner flips with the C1 portal flow.
  cancelFlowV2: gateEnvValue('GATE_CANCEL_FLOW_V2'),
  // GATE_PORTAL_PLAN_START: read at CALL time via portalPlanStartLive(); this entry is for logGateStatus, so the boot log
  // shows the flip.
  portalPlanStart: process.env.GATE_PORTAL_PLAN_START === 'true',
  // Boot diagnostics show the effective conjunction; selection reads it at call time.
  termiteAnnualPlan: termiteAnnualPlanSelectionEnabled(),
  // Triage dead-letter drain: a nightly sweep that auto-resolves OPEN
  // triage_items whose condition is provably moot (customer now has the
  // address/name the card asked for; the call verifiably produced a booking
  // via source_call_log_id) and auto-dismisses aged informational flags
  // (spam 7d, listed advisory codes 30d) and, under the quiet_aged rule
  // (owner 2026-11-09), cards nobody touched for 7 days (QUIET_AGE_CODES in
  // triage-auto-resolve.js). Explicit reason-code allowlists — cards other
  // code reads as state (cancellation_request, booking holds, email_unverified,
  // email_bounce_reverify, …) and in_progress cards are NEVER touched.
  // Born from the 2026-07 backlog: ~1,800 open vs 32 ever resolved.
  // Off → cron ticks are no-ops.
  triageAutoResolve: process.env.GATE_TRIAGE_AUTO_RESOLVE === 'true',
  // Evidence rules layered on the sweep above (needs it ON to run at all):
  // quote_promised closes on an estimate DIRECTLY linked to the call and
  // delivered after it; email_unverified on the call-captured address
  // engaging (open/click, not merely delivered) with a later email;
  // caller_not_authorized on a human adding the caller's number as a
  // service contact after the call; not_confirmed on a live booking created
  // after the card; address cards on a completed visit at the address the
  // call named. Every rule needs evidence that postdates the CARD, never
  // same-customer coincidence. Off → the four original rules only.
  triageAutoResolveEvidence: process.env.GATE_TRIAGE_AUTO_RESOLVE_EVIDENCE === 'true',
  // First-touch auto-release (2026-09-20 call-agent audit, finding 3): a
  // call-captured email whose read-back card is still open resolves on its
  // own when the dictation was UNAMBIGUOUS — no arbiter digit doubt, V1 and
  // V2 and the release target all agree, top candidate >= 0.9, no
  // name/email mismatch on the call, the domain has MX, the pending hold
  // targets that exact address, and the card is younger than
  // FIRST_TOUCH_AUTO_RELEASE_MAX_AGE_DAYS (default 7). The ledger sweep
  // then releases the hold — the new-lead drip and newsletter opt-in go
  // out. Layered on triageAutoResolve + triageAutoResolveEvidence. Sends
  // customer email — owner-flip only. Ships DARK.
  firstTouchAutoRelease: process.env.GATE_FIRST_TOUCH_AUTO_RELEASE === 'true',
  // Bounce-triggered call-audio email re-verification: a hard bounce on a
  // call-captured address re-runs the source RECORDING through transcription
  // (letter-fidelity contact pass) + a deterministic name-anchored candidate
  // generator, and cards the ranked corrections for the owner's read-back
  // confirm. Writes nothing to the customer, sends nothing. LIVE BY DEFAULT
  // (owner call 2026-07-11: bounces are rare, the card is pure upside) —
  // GATE_CALL_BOUNCE_REVERIFY=false is the kill switch (stops the
  // transcription spend; bounces then behave as before: domain-corrector
  // recovery + admin alert only).
  callBounceReverify: process.env.GATE_CALL_BOUNCE_REVERIFY !== 'false',
  // Resend of the first email a new lead gets (the drip, automation_step_sends) to the other spelling (owner 2026-11-04/05): when a
  // call-saved email hard-bounces and the call's two extraction passes disagreed until the spelled letters settled it
  // (call_log.ai_extraction.email_spelling_settled), the bounced drip step is sent again to the other pass's address; the profile takes
  // that address only once a send to it DELIVERS. No read-back card. Drip path only: tracked email_messages bounces keep their
  // existing path. Boot-log entry only; the call-time reader is callBounceOtherSpellingLive(). Sends customer email — owner-flip
  // only. Ships DARK.
  callBounceOtherSpelling: process.env.GATE_CALL_BOUNCE_OTHER_SPELLING === 'true',
  // Bounced call email fixes itself (owner 2026-11-17, "plan, but after plan just build using your reccomendations"; page
  // NN7Qm52t): when a customer's PRIMARY email hard-bounces and all the evidence names ONE address that the customer's own calls
  // carry and that is a small fix (same domain, at most 2 changes, no letter of the bounced address dropped), the bounce rescue
  // saves it once per customer (MX + collision checks; never an address that bounced or was ever on the do-not-email list),
  // writes a customer note and rings one office alert. A later processed call that mentions email
  // re-runs the rescue for a bounced address that had no fix. Boot-log entry only; the call-time reader is
  // callBounceSelfFixLive(). Changes where customer email goes — owner-flip only. Ships DARK.
  callBounceSelfFix: process.env.GATE_CALL_BOUNCE_SELF_FIX === 'true',

  // Voicemail lead text-back — when a NEW prospect's voicemail produces a
  // workable lead, text them a prefilled quote-wizard link ("got your message
  // about X — get your quote: … Someone from the Waves team will follow up
  // as soon as possible."), at any hour (owner ruling 2026-09-28: no 8 AM
  // defer — 'voicemail_lead_sms' is a CUSTOMER_ACTION_ENTRY_POINTS entry). A
  // customer-facing auto-send, so it FAILS CLOSED (explicit opt-in in EVERY
  // environment) per the house rule — a preview/dev env with real Twilio
  // creds must NOT auto-text prospects. Owner sets
  // GATE_VOICEMAIL_LEAD_SMS=true on prod to go live. Off → the voicemail
  // still becomes a Needs-Review lead; only the SMS is skipped.
  voicemailLeadSms: process.env.GATE_VOICEMAIL_LEAD_SMS === 'true',

  // Outbound voicemail text-back (services/outbound-voicemail-sms.js): an
  // admin click-to-call that reaches the CUSTOMER'S voicemail hangs up the
  // customer leg before a message is left and texts "sorry we missed you"
  // instead (owner-directed 2026-09-08 — the "did you just call me?"
  // callbacks). Same fail-CLOSED rule as the other text-back lanes:
  // customer-facing auto-send, explicit opt-in in every environment. Owner
  // sets GATE_OUTBOUND_VOICEMAIL_SMS=true to go live. Off → the outbound
  // <Dial> requests no machine detection at all (no AMD charge, no hangup,
  // no text) — the call flow is unchanged from before this lane.
  outboundVoicemailSms: process.env.GATE_OUTBOUND_VOICEMAIL_SMS === 'true',

  // Automatic booking-link text after a call (owner ruling 2026-09-26): a
  // NEW lead who wanted someone to come out and ended the call with nothing
  // booked gets the existing free-consultation link text 2 hours later (or
  // 8 AM ET the next morning for a call ending at/after 6 PM ET) — staff get
  // the first shot at a callback, and every "never" condition (booked since,
  // opted out, an estimate linked, a link sent in the last 14 days…) is
  // re-checked at send time. Also requires GATE_LEAD_INSPECTION_LINK live
  // (buildLeadConsultationSmsLine's own gate). Off → nothing is read or
  // written; the call_log row carries no metadata for this lane. See
  // services/call-booking-link-text.js.
  callBookingLinkText: process.env.GATE_CALL_BOOKING_LINK_TEXT === 'true',
  // Missed-call text-back (services/missed-call-text-back.js): an UNKNOWN
  // caller (no customer record on file) calls a Waves line,
  // nobody answers, they wait >= 15s (missed-call-bell's own floor) and
  // hang up with no voicemail — one text goes from the exact line they
  // called ("it's Waves... someone will follow up... text us here... or
  // call back anytime"), at any hour (owner ruling 2026-09-28: no 8 AM
  // defer — it is a CUSTOMER_ACTION_ENTRY_POINTS entry). Same fail-CLOSED
  // rule as the other text-back lanes: customer-facing auto-send, explicit
  // opt-in in every environment. Owner sets GATE_MISSED_CALL_TEXT_BACK=true
  // to go live. Off → the post-call hook and the durable sweep send nothing
  // (gate read first, before any call query) — no text, no call_log write,
  // no claim taken. The sweep still reconciles claims this lane left
  // orphaned while it was on.
  missedCallTextBack: process.env.GATE_MISSED_CALL_TEXT_BACK === 'true',
  // Widens the text-back lane ONLY (not the bell): a caller who waited 15s+
  // at the voicemail greeting and hung up without speaking leaves a recording
  // the processor rejects as no-speech; the voicemail lane does nothing with
  // it, so the caller got no text. On → that call counts as "no message
  // left" once the processor has finished with it (a recording still
  // awaiting transcription never does). Needs GATE_MISSED_CALL_TEXT_BACK.
  // Off → byte-identical to before.
  missedCallTextBackEmptyVoicemail: process.env.GATE_MISSED_CALL_TEXT_BACK_EMPTY_VOICEMAIL === 'true',

  // GrowthBook experimentation — master gate for A/B experiment assignment on
  // customer-facing surfaces (experimentation initiative, Phase 0/1). When ON,
  // eligible requests consult GrowthBook (server SDK; LOCAL eval against a
  // cached feature payload — no network in the request path) to assign a
  // variation and log one exposure row to experiment_exposures. When OFF,
  // NOTHING calls GrowthBook and every code path is byte-identical to
  // pre-experiment behavior. It changes which page a real customer sees (e.g.
  // the estimate view v1/v2 holdback), so like the customer-facing gates it
  // FAILS CLOSED — explicit opt-in in EVERY environment. Requires
  // GROWTHBOOK_CLIENT_KEY (an sdk-… SDK Connection key — NOT the secret_admin_…
  // management key) and GROWTHBOOK_API_HOST; with the gate ON but the key
  // missing/unreachable, assignment fails OPEN to control (current behavior).
  growthbookExperiments: process.env.GATE_GROWTHBOOK === 'true',

  // Universal links / Android App Links — serves the /.well-known association
  // Treatment Automation Enroll — for wired pests (bed_bug only for now; the
  // per-pest map in appointment-tagger.js controls which, so flipping this
  // gate never silently enables an unwired pest), a first-time booking
  // enrolls the Automations-tab sequence and that sequence REPLACES the
  // transactional prep.<pest> email as the one guide email (owner directive
  // 2026-07-11: exactly one email per booking, editable in the tab). The
  // prep SMS legs key off the enrollment. Explicit opt-in in EVERY
  // environment: it emails customers, and non-prod runs
  // the same every-minute scheduler, so a dev/staging booking replay must
  // never enroll anyone by default.
  // Kill: unset reverts wired pests to the transactional prep lane AND stops
  // new enrollments; toggling the automation off in the Automations tab holds
  // in-flight enrollments (the runner only picks enabled templates).
  treatmentAutomationEnroll: process.env.GATE_TREATMENT_AUTOMATION_ENROLL === 'true',

  // Confident click-tracking auto-link for unlinked Google reviews: when a
  // review syncs in with no name match and EXACTLY ONE customer's tracked
  // review-link click sits shortly before it (location-matched, tight
  // window — see review-click-correlation.js findConfidentClickMatch), link
  // the review to that customer instead of parking it in the manual-match
  // queue. Explicit opt-in: a wrong link suppresses that customer's future
  // review asks AND (via reviewThankYouEnroll) can text them a thank-you.
  // Kill: unset — reviews fall back to the unlinked-review notification and
  // the office's manual match flow; already-made links keep their
  // link_source='click_auto' stamp for audit.
  reviewClickAutoLink: process.env.GATE_REVIEW_CLICK_AUTOLINK === 'true',

  // First-party PostHog ingest proxy: /ingest/* on the portal origin forwards
  // to PostHog Cloud so ad blockers stop dropping the hub's and /book's funnel
  // events (10–25% by PostHog's figure). Inert until a caller points its SDK
  // host at it (hub PUBLIC_POSTHOG_HOST / portal VITE_POSTHOG_HOST). Kill:
  // unset → 404; revert the caller's host env too, or its SDK keeps posting
  // into the 404. This entry is for logGateStatus; the route reads
  // gateEnvValue('GATE_POSTHOG_INGEST_PROXY') at REQUEST time (the techTips
  // idiom), so a flip needs no CODE deploy — Railway's automatic redeploy on
  // the variable change is what restarts the process with the new value;
  // never set it with --skip-deploys. See server/routes/posthog-ingest.js.
  posthogIngestProxy: gateEnvValue('GATE_POSTHOG_INGEST_PROXY'),
  // The surname rung of that matcher (click_name: the ONE in-window clicker
  // whose complete last name is the reviewer's; see
  // findConfidentClickMatch). Ships DARK on its own switch because its
  // ambiguity semantics were still converging at review time (#3822 r6):
  // off, the rung never links and its inverse-location scan never runs —
  // sole_click and click_near stay on reviewClickAutoLink alone; the
  // surname still ranks SUGGESTIONS. Needs reviewClickAutoLink too. Kill:
  // unset.
  reviewClickAutoLinkSurname: process.env.GATE_REVIEW_CLICK_AUTOLINK_SURNAME === 'true',

  // Event → Automations-tab sequence wirings (all explicit opt-in in EVERY
  // environment, same rationale as treatmentAutomationEnroll; each kill =
  // unset the var, or toggle the sequence off in the tab to hold in-flight):
  //
  // Google review attributed to a customer (4-5 stars) → the matching
  // location's Review Thank You sequence. Once per customer ever, and only
  // for a review posted within the last 14 days (a late or manual match of an
  // older review gets no "we saw your review" email; owner 2026-10-31).
  reviewThankYouEnroll: process.env.GATE_REVIEW_THANKYOU_ENROLL === 'true',
  // Automatic Google review replies. The gate is a MODE, not a boolean:
  // GATE_REVIEW_AUTO_REPLY = off (unset) | shadow (drafts only) | auto
  // (4-5★ post to Google; 1-3★ + unrated always park for a human). This
  // boolean is the "lane is on at all" view for status surfaces; the runner
  // reads the mode itself (services/review-reply/runner.js). Kill = unset.
  reviewAutoReply: ['shadow', 'auto'].includes(String(process.env.GATE_REVIEW_AUTO_REPLY || '').trim().toLowerCase()),
  // Autopay charge failure → payment_failed sequence, REPLACING the
  // transactional retry-notice email (owner rule: one email; the failure SMS
  // with the card-update link is unchanged). 14-day dedupe = one enrollment
  // per failure episode across the retry ladder. Unset = retry-notice email
  // returns.
  paymentFailedEnroll: process.env.GATE_PAYMENT_FAILED_ENROLL === 'true',
  // GATE_SERVICE_RENEWAL_ENROLL removed 2026-07-13: the renewal announcement
  // lane was scrapped (owner: no-term services never get "renewal" language;
  // termite-bond SMS reminders remain in workflows/renewal-reminder.js, and
  // price changes use the price-change notice workflow).
  // Positive-review referral invite → referral_nudge sequence, REPLACING the
  // transactional referral.invite email (one email; the referral SMS nudge is
  // unchanged). Once per customer ever, mirroring referral.invite's own
  // idempotency. Unset = referral.invite email returns.
  referralNudgeEnroll: process.env.GATE_REFERRAL_NUDGE_ENROLL === 'true',
  // GATE_ADS_NEGATIVES (negative keywords: owner word list to Google, bell Add / Decline, Undo, dark). Boot-log entry only; the call-time reader is adsNegativesLive().
  adsNegatives: process.env.GATE_ADS_NEGATIVES === 'true',
  // GATE_ADS_HEALTH_ALERTS (ads health alerts: a Google Ads serving and disapproval bell, upload faults to Claude's queue; dark). Boot-log entry only; the call-time reader is adsHealthAlertsMode().
  adsHealthAlerts: ['shadow', 'true'].includes(String(process.env.GATE_ADS_HEALTH_ALERTS || '').trim().toLowerCase()),
  // GATE_LSA_LEAD_FEEDBACK (LSA lead-quality feedback: off | shadow | live; dark). Boot-log entry only; call-time reader is lsaLeadFeedbackMode().
  lsaLeadFeedback: ['shadow', 'live'].includes(String(process.env.GATE_LSA_LEAD_FEEDBACK || '').trim().toLowerCase()),

  // Autonomous Content Engine — runs the daily content pipeline.
  // Even when this gate is ON, individual action types stay in shadow
  // mode until SHADOW_MODE_<ACTION_TYPE>=false is set (per v3.1 plan
  // rollout — per-action-type trust-build before live publish).
  autonomousContentEngine: isProd ? process.env.GATE_AUTONOMOUS_CONTENT === 'true' : true,

  // Named-competitor comparison tables in autonomous blog posts. The writer can
  // ALWAYS emit a CATEGORY comparison ("national chain vs local SWFL company vs
  // DIY"); this flag additionally lets it NAME a real competitor — but only one
  // on the curated competitor-facts.js allowlist, never with disparagement or a
  // self-declared ranking (comparison-table-gate.js enforces all of that, and
  // routes every named-competitor post to human review regardless of this
  // flag). Default OFF in prod (legal/brand sensitivity): ships dormant so a
  // named-competitor draft routes to review instead of auto-publishing until
  // GATE_NAMED_COMPETITOR_COMPARISON=true. Category comparisons are unaffected.
  namedCompetitorComparison: isProd ? process.env.GATE_NAMED_COMPETITOR_COMPARISON === 'true' : true,


  // Owner-authorized unattended blog publishing (fail-closed by default,
  // owner 2026-12-04: unset/false/non-'true' disables competitor autopublishing;
  // read at CALL/merge time so unsetting or flipping stops merges live without
  // reloading the process; comparison/content checks remain mandatory).
  // On ('true'), a blog still publishes only when every named competitor is on
  // the owner list (competitor-facts OWNER_APPROVED_AUTOPUBLISH_IDS, rulings
  // 2026-09-27 D2 + 2026-09-28).
  get namedCompetitorAutopublish() { return process.env.GATE_NAMED_COMPETITOR_AUTOPUBLISH === 'true'; },

  // Affiliate links in blog bodies (owner monetization pilot 2026-08-31).
  // When ON, content-guardrails resolves <AffiliateLink product="…"> tags
  // against the vendored @waves/affiliate-registry (product rows the owner
  // approved by merging their astro registry PR); when OFF — the default —
  // the product index is empty, so EVERY AffiliateLink is a P0
  // UNREGISTERED_AFFILIATE_LINK and the lane is fully dark. Raw affiliate
  // URLs never pass regardless (DISALLOWED_EXTERNAL_LINK), and channel
  // stripping (newsletter/social) runs regardless of this flag. OFF in
  // EVERY environment unless set to EXACTLY 'true' (policy flag — '1'/'on'
  // stay dark; unset is OFF);
  // content-guardrails reads process.env.GATE_AFFILIATE_LINKS === 'true' at
  // CALL time (the reserviceReportCopy pattern) so flips and tests take
  // effect immediately; kill switch = unset GATE_AFFILIATE_LINKS.
  affiliateLinks: process.env.GATE_AFFILIATE_LINKS === 'true',

  // aeo_gap opportunity mining — feeds answer-engine (LLM) visibility gaps into
  // the content engine's opportunity_queue. Default OFF in prod: ships dormant
  // so it can be enabled (GATE_AEO_GAP_MINING=true) only after the
  // seo_llm_mentions tracker has several days of data and the opportunities
  // have been eyeballed. When off, the aeo_gap bucket miner returns [].
  aeoGapMining: isProd ? process.env.GATE_AEO_GAP_MINING === 'true' : true,

  // aeo_question_gap opportunity mining — identify/decision/cost AEO
  // benchmark questions whose target page answer engines don't cite become
  // a refresh of that page (or one new article when it doesn't exist).
  // DARK in every environment unless exactly 'true'; read at call time so
  // unsetting it stops the bucket without a redeploy (off ⇒ []).
  get aeoQuestionGapMining() { return process.env.GATE_AEO_QUESTION_GAP_MINING === 'true'; },

  // answer_gap opportunity mining — queries a page already ranks 9–30 for
  // (per gsc_query_page_map) whose body never directly answers them; emits
  // refresh_existing_page opportunities whose drafts add self-contained
  // answer blocks. Default OFF in prod: ships dormant so the first mined
  // batch can be eyeballed before the refresh lane starts consuming it
  // (GATE_ANSWER_GAP_MINING=true to enable). When off, the bucket miner
  // returns [].
  answerGapMining: isProd ? process.env.GATE_ANSWER_GAP_MINING === 'true' : true,

  // citability_backfill seeding — operator-triggered scan of the live blog
  // corpus (server/scripts/seed-citability-backfill.js) that queues
  // refresh_existing_page rows for posts missing the citability traits the
  // quality gate nudges on (named sources / concrete specifics / comparison
  // / how-to-choose). Default OFF in prod: the seeder's --dry-run scan
  // always works, but writes need GATE_CITABILITY_BACKFILL=true so the
  // first batch is eyeballed before the refresh lane starts consuming it.
  // The same gate fences CONSUMPTION (opportunity-queue
  // citabilityBackfillLaneOpen: claimNext/peek skip the bucket while off),
  // so flipping it back off is a real kill switch for rows already queued.
  citabilityBackfill: isProd ? process.env.GATE_CITABILITY_BACKFILL === 'true' : true,

  // Listicle brief overlay — when a supporting-blog brief's query is
  // list-shaped ("signs of…", "10 natural…"), the brief-builder layers the
  // citable-listicle architecture (count-in-title, numbered H2 per item,
  // 60-word quick answer, sourced methodology note, dated line) on top of the
  // normal supporting-blog contract. Informational lists only — the overlay's
  // voice notes forbid vendor rankings, and transactional queries never reach
  // the blog lane anyway (router's terminal guard). Default OFF in prod, ON in
  // dev; page_type stays 'supporting-blog' so every existing quality/SEO gate
  // and the Codex publish review apply untouched. Kill switch: unset.
  listicleBriefs: isProd ? process.env.GATE_LISTICLE_BRIEFS === 'true' : true,

  // listicle_family opportunity mining — clusters fragmented list-shaped GSC
  // queries ("drought tolerant plants florida" and its word-order variants)
  // into families whose SUMMED impressions clear the scoring floor, then
  // emits a new_supporting_blog opportunity on the family's top real query.
  // Feeds the listicle brief overlay (same list-shape grammar via
  // listicle-query.js) and REQUIRES listicleBriefs to also be on — the
  // miner returns [] unless both gates are true, because mining without
  // the overlay would persist rows whose briefs come out as ordinary
  // supporting blogs (lane looks enabled, produces no listicles).
  // Default OFF in prod: ships dormant so the first mined batch can be
  // eyeballed before the blog lane starts consuming it
  // (GATE_LISTICLE_FAMILY_MINING=true to enable).
  listicleFamilyMining: isProd ? process.env.GATE_LISTICLE_FAMILY_MINING === 'true' : true,
  // Email-reply approval loop for parked autonomous content runs (owner
  // directive 2026-07-28). Explicit opt-in in EVERY environment — a dev
  // server with real SMTP/IMAP creds must never email the real owner inbox
  // or poll the shared mailbox (same posture as the auto-send policy
  // above). Kill switch = unset.
  contentEmailApprovals: process.env.GATE_CONTENT_EMAIL_APPROVALS === 'true',
  // Parked-content digest (owner-authorized lane 2026-08-07): a daily ACT:
  // rollup email of autonomous runs parked completed_pending_review on the
  // admin review queue — the NON-approvable kinds (gate_fail,
  // publish_validation_failed, operator_slug_mismatch, canary caps, …) that
  // the email-approval flow above never covers and that otherwise park
  // silently. Visibility only: reads runs/opportunities, writes nothing but
  // its own ops_email_send_state watermark — no approvals, no tokens, no
  // reply parsing. Exception-based: sends only on NEW parks since the last
  // sent digest, plus a Sunday full digest while the backlog is non-empty.
  // Explicit opt-in in EVERY environment (same posture as
  // contentEmailApprovals — a dev server must never email the real owner
  // inbox). Kill switch = unset.
  parkedRunDigest: process.env.GATE_PARKED_RUN_DIGEST === 'true',

  // Data Hygiene Agent — split into sub-gates so each phase ships
  // independently. All default OFF in prod, ON in dev — except auto-apply,
  // which is opt-in in EVERY environment, and sensitive reveal, which is off
  // by default outside explicit prod enablement. Dev/staging running against
  // prod snapshots otherwise silently mutates or exposes shared data.
  //   Scanner cron is double-gated: cronJobs AND dataHygieneScanner.
  //   When dataHygieneAutoApply is OFF, would-be auto-tier proposals enqueue
  //   as pending tier='high' for manual review instead.
  dataHygieneScanner:          isProd ? process.env.GATE_DATA_HYGIENE_SCANNER    === 'true' : true,
  // One extraction gate covers both Phase 4 call and SMS extractors.
  dataHygieneExtraction:       isProd ? process.env.GATE_DATA_HYGIENE_EXTRACTION === 'true' : true,
  dataHygieneAutoApply:                 process.env.GATE_DATA_HYGIENE_AUTO_APPLY === 'true',
  // Vault decrypt/reveal is explicit opt-in in every shared environment.
  dataHygieneSensitiveReveal: isProd ? process.env.GATE_DATA_HYGIENE_REVEAL === 'true' : false,
  // GATE_INTEGRITY_PROPOSAL_BUTTONS: read at CALL time via integrityProposalButtonsLive(); this entry is for logGateStatus.
  integrityProposalButtons:   process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS === 'true',

  // Inventory unit alias auto-fix (inventory-unit-review.js). Nightly sweep
  // that clears the unit-review queue's PURE-ALIAS rows only: an
  // unsupported unit string whose normalization resolves to exactly one
  // supported, unambiguous unit at conversion factor 1 ("Gallons" -> gal,
  // "FL OZ" -> fl_oz). Never touches missing-unit or ambiguous-oz rows —
  // those stay parked for review. An auto-WRITER (products_catalog +
  // movement audit rows) so, like dataHygieneAutoApply, it is opt-in in
  // EVERY environment. Kill switch: unset; every fix leaves a
  // product_inventory_movements audit row (source
  // 'inventory_unit_review_autofix') and is hand-reversible from the
  // unit-review tab.
  inventoryUnitAutofix: process.env.GATE_INVENTORY_UNIT_AUTOFIX === 'true',

  // Weekly incident regression eval — replays the incident corpus
  // (server/fixtures/incident-eval/) through the LIVE fact-check gate and
  // inbox classifier to catch prompt/model drift. Read-only except one admin
  // notification on regression. Enable with GATE_INCIDENT_EVAL=true.
  incidentRegressionEval: isProd ? process.env.GATE_INCIDENT_EVAL === 'true' : true,

  // Weekly call extraction replay eval — replays the reviewed-call corpus
  // (server/fixtures/call-extraction-eval/) through the LIVE v2 call
  // extractor to catch prompt/model drift before routing regresses. Read-only
  // except one admin notification on regression. Enable with
  // GATE_CALL_REPLAY_EVAL=true.
  callReplayEval: isProd ? process.env.GATE_CALL_REPLAY_EVAL === 'true' : true,

  // Weekly voice relay conversation eval — replays the synthetic-caller
  // scenario fixture (server/fixtures/voice-relay-eval/) through the LIVE
  // Sandy conversation loop and the pinned judge, in a child process (the
  // per-scenario gates it sets never reach this process). Notifications and
  // ordinary judge telemetry may write; synthetic conversations cannot.
  // Explicit opt-in in every environment: GATE_VOICE_RELAY_EVAL=true.
  voiceRelayEval: process.env.GATE_VOICE_RELAY_EVAL === 'true',

  // Estimate "Show your work" — public estimate page trust block: property
  // facts with friendly data-source labels, the county parcel match line,
  // and the red parcel-outline satellite overlay on the Waves AI card.
  // Off in prod until the rendered section is verified on a live estimate.
  // Enable with GATE_ESTIMATE_SHOW_YOUR_WORK=true.
  estimateShowYourWork: isProd ? process.env.GATE_ESTIMATE_SHOW_YOUR_WORK === 'true' : true,

  // Estimate extension request — "Request an extension" button on the React
  // estimate page's expired/not-found screen. First click per estimate
  // AUTO-GRANTS +7 days (shared estimate-extension service: expiry push,
  // status revival, `estimate_extended` SMS with the refreshed link — SMS
  // sending still requires the Twilio gate and passes the consent/opt-out
  // checks inside sendCustomerMessage). The auto-grant is capped at one per
  // estimate lifetime; repeat requests only notify the office. Gates BOTH
  // the /data 404 eligibility flag (which is what makes the button render)
  // and the POST endpoint itself.
  // Enable with GATE_ESTIMATE_EXTENSION_REQUEST=true.
  estimateExtensionRequest: isProd ? process.env.GATE_ESTIMATE_EXTENSION_REQUEST === 'true' : true,

  // "Does the lawn size look off?" — the customer challenge sheet on the
  // treatable-area line of the estimate (owner GO 2026-08-12). Parks a
  // service_requests row ('lawn_area_review') + admin notification; the sent
  // estimate never changes until the office re-measures. Gates BOTH the /data
  // payload flag (which is what renders the link) and the POST endpoint.
  // No customer comms anywhere in the flow. Ships DARK.
  // Enable with GATE_ESTIMATE_MEASUREMENT_REVIEW=true.
  estimateMeasurementReview: isProd ? process.env.GATE_ESTIMATE_MEASUREMENT_REVIEW === 'true' : true,

  // Customer-facing service opt-out on a sent estimate: the customer drops one
  // recurring service line and the estimate re-prices through the canonical
  // engine (PUT /:token/service-opt-out, with a dryRun preflight that shows
  // the new numbers before anything is written). No customer comms anywhere in
  // the flow; one activity_log row, no bell.
  // STRICT opt-in in EVERY environment — deliberately not the dev-open
  // `isProd ? … : true` shape the measurement-review gate above uses: this
  // route rewrites monthly_total, annual_total and onetime_total, so a
  // local/dev run must arm it explicitly (same posture as securePlanChoice
  // and reserviceSelfServe). Dark = the /data payload omits the keys and the
  // route answers the generic 404, indistinguishable from an unknown token.
  // Enable with GATE_ESTIMATE_SERVICE_OPT_OUT=true.
  estimateServiceOptOut: process.env.GATE_ESTIMATE_SERVICE_OPT_OUT === 'true',

  // Priced add-a-service on a sent estimate: the mirror of the opt-out. A
  // never-quoted residential line (pest / lawn / mosquito) joins the plan
  // through the SAME PUT /:token/service-opt-out dryRun-preview → confirm
  // rail and the same canonical recompute (mode 'add'). Requires the opt-out
  // gate too. No customer comms; one activity_log row, no bell. STRICT
  // opt-in in every environment for the same reason as the opt-out: it
  // rewrites monthly_total / annual_total / onetime_total.
  // Enable with GATE_ESTIMATE_SERVICE_ADD=true (with the opt-out gate on).
  estimateServiceAdd: process.env.GATE_ESTIMATE_SERVICE_ADD === 'true',

  // Good / Better / Best on a pest + lawn estimate (owner 2026-10-05): a
  // three-tile picker that is a VIEW over the service opt-out rail — Best is
  // the estimate as quoted, Better is lawn removed through the rail's own
  // canonical re-price, Good is the one-time choice on that pest-only row.
  // The stored row is always an ordinary valid estimate. Needs the opt-out
  // gate. Read at call time via estimateOfferTiersLive(); this map entry is
  // for logGateStatus only. STRICT opt-in.
  // Enable with GATE_ESTIMATE_OFFER_TIERS=true.
  estimateOfferTiers: process.env.GATE_ESTIMATE_OFFER_TIERS === 'true',

  // An estimate-accept invoice is due on its first booked visit's day, and its
  // reminder cadence starts on that due date (owner 2026-11-06 "walk all").
  // Read at call time via estimateDueFirstVisitLive(); this map entry is for
  // logGateStatus only. STRICT opt-in. Enable with GATE_ESTIMATE_DUE_FIRST_VISIT=true.
  estimateDueFirstVisit: process.env.GATE_ESTIMATE_DUE_FIRST_VISIT === 'true',

  // Estimate follow-up emails name the service the delivery email named (owner 2026-11-21). Ships DARK: exactly 'true'.
  // This entry is for logGateStatus only: estimate-engagement-engine.js reads GATE_ESTIMATE_FOLLOWUP_SERVICE_NAME at call time
  // via estimateFollowupServiceNameLive(). Kill switch: unset.
  estimateFollowupServiceName: process.env.GATE_ESTIMATE_FOLLOWUP_SERVICE_NAME === 'true',

  // Send-time "lead with one service": when a NEW residential customer's
  // estimate carries EXACTLY two recurring lines (the non-lead one removable),
  // sendEstimateNow parks the second as a staff-authored opt-out event
  // (actor 'staff') before delivery, so the customer receives a single-
  // service quote with the other offered as a one-tap priced add-on on the
  // page. Three-line estimates go out as the full bundle (one atomic park,
  // never a partial mix). Lead = the estimator's first selected recurring service. Existing
  // members, commercial, grouped and proposal estimates are untouched.
  // STRICT opt-in: this changes what gets sent and billed.
  // Enable with GATE_ESTIMATE_LEAD_SERVICE_SEND=true (needs opt-out + add on).
  estimateLeadServiceSend: process.env.GATE_ESTIMATE_LEAD_SERVICE_SEND === 'true',
  // Send requires engine-authoritative pricing (validation audit SEC-002,
  // 2026-09-02). An admin save whose server recompute failed or had no
  // replayable inputs persists the BROWSER preview as a NON-authoritative
  // price (estimates.pricing_authority = CLIENT_FALLBACK — deliberately
  // fail-open so a broken engine never blocks the save). With this gate on,
  // every send of such a row is refused (409 CLIENT_FALLBACK_PRICING) until
  // it is re-saved through the engine, and a revision of a DELIVERED row
  // whose recompute falls back is refused at save time; off, the send goes
  // out and the would-block is logged so the count can be read before the
  // flip. The lead auto-send lane skips these rows regardless of the gate.
  // Enable with GATE_SEND_REQUIRES_SERVER_PRICING=true; unset = revoke.
  sendRequiresServerPricing: process.env.GATE_SEND_REQUIRES_SERVER_PRICING === 'true',
  // Lawn program seasons on the estimate page: under the lawn price card,
  // the program's annual application count and four plain season rows
  // (what each SWFL turf season is for) behind a toggle — education, not a
  // schedule (owner 2026-09-05: no per-season counts, month ranges, or
  // interval line). Gates the /data `lawnCalendar` block ({ programs: {
  // [frequencyKey]: { visitsPerYear } } }, one entry per lawn frequency
  // that is a catalog lawn plan). No product, step, or fertilizer names
  // (owner-owned business logic). Dev-open, prod dark.
  // Enable with GATE_ESTIMATE_LAWN_CALENDAR=true.
  estimateLawnCalendar: isProd ? process.env.GATE_ESTIMATE_LAWN_CALENDAR === 'true' : true,

  // Referral prompt on the estimate's accepted / just-accepted screens: the
  // same share module the report page and the portal Refer tab use. Gates
  // the `referral` card in /data + the accept payload and the
  // POST /:token/referral-link tap (enrolls the promoter ON THE TAP, never on
  // a read). Live program settings still decide whether the card shows at
  // all. Dev-open, prod dark. Enable with GATE_ESTIMATE_SUCCESS_REFERRAL=true.
  estimateSuccessReferral: isProd ? process.env.GATE_ESTIMATE_SUCCESS_REFERRAL === 'true' : true,
  // Promo code on the customer estimate page (owner 2026-11-18): gates the
  // `promoCode` block in /data, POST /:token/promo-code and the credit posted
  // when an estimate carrying a code is accepted
  // (services/estimate-promo-code.js). Off, a code already entered stays on
  // its row and posts nothing. Dev-open, prod dark.
  // Enable with GATE_ESTIMATE_PROMO_CODE=true.
  estimatePromoCode: isTest ? process.env.GATE_ESTIMATE_PROMO_CODE !== 'false' : process.env.GATE_ESTIMATE_PROMO_CODE === 'true',
  // Promo code on the invoice pay page (owner 2026-11-18): gates the
  // `promoCode` block of GET /api/pay/:token, POST /api/pay/:token/promo-code
  // and the redemption inside the pay page's payment setup
  // (services/invoice-promo-code.js). Dark in prod and dev; test-open unless 'false'.
  // Enable with GATE_PAY_PROMO_CODE=true.
  payPromoCode: isTest ? process.env.GATE_PAY_PROMO_CODE !== 'false' : process.env.GATE_PAY_PROMO_CODE === 'true',
  // Referral code in the same field (owner 2026-11-18): gates referral
  // codes on POST /:token/promo-code and in the `promoCode` block, and the
  // referrer confirm that follows an accepted estimate
  // (services/estimate-referral-code.js). Dev-open, prod dark.
  // Enable with GATE_ESTIMATE_REFERRAL_CODE=true.
  estimateReferralCode: isProd ? process.env.GATE_ESTIMATE_REFERRAL_CODE === 'true' : true,
  // Referral Step 2 member rules (owner 2026-11-20): $25 member credit at the friend's first
  // performed plan visit, 10 a year (services/referral-step2.js, referral-engine.js). Dark in every environment.
  // Enable with GATE_REFERRAL_STEP2=true.
  referralStep2: process.env.GATE_REFERRAL_STEP2 === 'true',
  // Referral friend page (owner 2026-11-20 referral plan, part 4): a member's link /r/:code lands on the
  // website's friend page instead of the homepage (routes/referral-links.js memberLinkTarget), and only while
  // the live Step 2 friend credit equals the amount that page states and the code has a live owner. Own gate:
  // the link switches after the website page is live, and back without a change to the money rules. Dark in
  // every environment.
  // Enable with GATE_REFERRAL_FRIEND_PAGE=true.
  referralFriendPage: process.env.GATE_REFERRAL_FRIEND_PAGE === 'true',
  // Customer soft exit on a sent estimate: the "Not what you expected?" sheet.
  // Three outcomes, none of which message the customer: a reason-tagged
  // decline (PUT /:token/decline gains optional reason/competitor/note
  // fields that land in the disposition columns the staff modal already
  // writes), a "still deciding" signal (one activity_log row, no bell), and
  // a change request (POST /:token/change-request parks ONE service_requests
  // row + an admin bell; the estimate is never mutated). Gates the /data
  // `softExit` flag that renders the sheet, the reason fields on /decline,
  // and the change-request route. Dev-open, prod dark.
  // Enable with GATE_ESTIMATE_SOFT_EXIT=true.
  estimateSoftExit: isProd ? process.env.GATE_ESTIMATE_SOFT_EXIT === 'true' : true,

  // Website estimate pages publish eligible engine quotes directly into the
  // existing estimate booking/Auto Pay flow. Ordinary lead forms never opt in.
  websiteQuoteBooking: process.env.GATE_WEBSITE_QUOTE_BOOKING === 'true',

  // GATE_WIZARD_SUPERSEDES_FORM_DRAFT: read at CALL time via
  // wizardSupersedesFormDraftLive(); this entry is for logGateStatus.
  wizardSupersedesFormDraft: process.env.GATE_WIZARD_SUPERSEDES_FORM_DRAFT === 'true',

  // Commercial scoped one-time auto-pricing — one-time services whose price is
  // already unit-scoped (slab sqft, linear ft, drill points, rooms, entry
  // points, palm counts) price identically on commercial properties instead of
  // collapsing to the generic manual-quote line, carrying commercial line
  // marking (FL nonresidential pest tax flag, no residential discounts) from
  // markCommercialOneTimeLine. Extends owner directive 2026-06-29 ("ALL
  // commercial pricing is auto") to the scoped one-time family; the recurring
  // foam bypass (owner 2026-06-25) is the precedent. Home-size-bracket
  // one-times (one-time pest/lawn, roach programs, rodent trapping, flea)
  // stay manual — they need commercial bases and owner-approved numbers first.
  // WDO also stays manual (footprint-BRACKETED, and public quote can supply a
  // synthetic 2,000 sqft for unmeasured commercial buildings), as does palm
  // injection (recurring program whose legacy-mapper round trip drops the
  // commercial identity) — both codex #3594 P1s.
  // Off everywhere until the owner verifies a priced commercial estimate —
  // pricing gates are env-only in every environment (GATE_UNIT_BAND_PRICING /
  // GATE_BERMUDA_SUPPRESSION convention); the engine re-reads the env at call
  // time via gateEnvValue so tests and gate flips take effect immediately.
  // Kill switch: unset GATE_COMMERCIAL_ONETIME_SCOPED.
  commercialOneTimeScoped: gateEnvValue('GATE_COMMERCIAL_ONETIME_SCOPED'),

  // Basic payroll settings (owner 2026-10-25): W-4 elections and pay method for W-2
  // technicians. OFF in every environment; read at call time via payrollLive().
  // Kill switch: unset GATE_PAYROLL.
  payroll: process.env.GATE_PAYROLL === 'true',

  // Payroll layer 2 (owner 2026-10-25): payroll tax deposits and filings on the
  // Tax page filing calendar. OFF in every environment; read at call time via
  // payrollTaxCalendarLive(). Kill switch: unset GATE_PAYROLL_TAX_CALENDAR.
  payrollTaxCalendar: process.env.GATE_PAYROLL_TAX_CALENDAR === 'true',

  // Payroll Mercury paychecks (owner plan A, 2026-10-30): the read-only Mercury link (poller, recipient check,
  // warnings, chips) and, separately, the Send and Send again actions. OFF in every environment; read at call
  // time via payrollMercuryStatusLive() and payrollMercuryPayLive(). Kill switches: unset the gate.
  payrollMercuryStatus: process.env.GATE_PAYROLL_MERCURY_STATUS === 'true',
  payrollMercuryPay: process.env.GATE_PAYROLL_MERCURY_PAY === 'true',

  // Public lawn watering calculator API (owner 2026-10-31, backlink tools plan step 2, 'ok go, approved'): GET
  // /api/public/watering-plan. OFF in every environment; boot-log entry only, the call-time reader is
  // publicWateringPlanLive(). Kill switch: unset GATE_PUBLIC_WATERING_PLAN.
  publicWateringPlan: process.env.GATE_PUBLIC_WATERING_PLAN === 'true',

  // Payroll layer 3a (owner 2026-10-25): the line-by-line figures for Form 941,
  // RT-6, Form 940 and W-2/W-3 in the Payroll tab. OFF in every environment;
  // read at call time via payrollFormFiguresLive(). Kill switch: unset
  // GATE_PAYROLL_FORM_FIGURES.
  payrollFormFigures: process.env.GATE_PAYROLL_FORM_FIGURES === 'true',

  // Payroll time off (owner 2026-10-26): paid time off and holidays on pay runs. OFF in
  // every environment; read at call time via payrollTimeOffLive(). Kill switch: unset
  // GATE_PAYROLL_TIME_OFF.
  payrollTimeOff: process.env.GATE_PAYROLL_TIME_OFF === 'true',

  // Payroll pay lines (owner 2026-10-29, D5 part 1): review bonus, commission, health
  // allowance and employer HSA lines on pay runs, with the federal regular-rate overtime
  // they cause. OFF in every environment; read at call time via payrollPayLinesLive().
  // Kill switch: unset GATE_PAYROLL_PAY_LINES.
  payrollPayLines: process.env.GATE_PAYROLL_PAY_LINES === 'true',


  // Payroll family employee (owner 2026-10-29, D5 part 2): a parent or spouse of the owner
  // on payroll pays no federal or Florida unemployment tax. OFF in every environment; read
  // at call time via payrollFamilyEmployeeLive(). Kill switch: unset GATE_PAYROLL_FAMILY_EMPLOYEE.
  payrollFamilyEmployee: process.env.GATE_PAYROLL_FAMILY_EMPLOYEE === 'true',

  // Payroll review bonus import (owner 2026-10-29, D5 part 3a): earned Google review bonuses
  // become pay lines on pay runs. OFF in every environment; read at call time via
  // payrollReviewBonusImportLive(). Kill switch: unset GATE_PAYROLL_REVIEW_BONUS_IMPORT.
  payrollReviewBonusImport: process.env.GATE_PAYROLL_REVIEW_BONUS_IMPORT === 'true',

  // Commission "Sold by" (owner 2026-10-29, D5 part 3b-1): the field-lead flag records a
  // truck GPS check and a verified W-2 flag fills the estimate's Sold by. OFF in every
  // environment; read at call time via commissionSoldByLive().
  // Kill switch: unset GATE_COMMISSION_SOLD_BY.
  commissionSoldBy: process.env.GATE_COMMISSION_SOLD_BY === 'true',

  // Commission ledger (owner 2026-10-29, D5 part 3b-2): customer payments on a technician's sales become
  // 'commission' pay lines on pay runs. Needs payrollPayLines. OFF in every environment; read at call
  // time via payrollCommissionLedgerLive(). Kill switch: unset GATE_PAYROLL_COMMISSION_LEDGER.
  payrollCommissionLedger: process.env.GATE_PAYROLL_COMMISSION_LEDGER === 'true',


  // Browser-rendered estimate PDF — GET /api/estimates/:token/pdf, the admin
  // proposal.pdf download, and the proposal email attachment render the React
  // EstimateProposalDocument (service-report-style document) through the
  // headless-browser pipeline instead of the legacy pdfkit proposal. Every
  // failure path falls back to the pdfkit document so estimate delivery never
  // blocks on a browser. Off in prod until the rendered document is verified.
  // Kill switch: unset GATE_ESTIMATE_DOC_PDF.
  estimateDocPdf: isProd ? process.env.GATE_ESTIMATE_DOC_PDF === 'true' : true,


  // Estimate acceptance terms (owner ruling 2026-08-28): the public estimate
  // renders a one-line authorization + inline "View terms" drawer directly
  // above Accept (same steps, no extra page) and the accept route records
  // the verbatim text/version, time, IP and device on `estimate_acceptances`
  // + stamps estimates.terms_version / customers.accepted_terms_version.
  // Off ⇒ /data payload and the accept flow are byte-identical to today and
  // nothing is recorded (nothing was shown). Counsel reviews the copy once
  // before this flips. Kill switch: unset GATE_ESTIMATE_ACCEPTANCE_TERMS.
  //
  // Rollout is two-step on the same variable: `true` shows + records, and
  // an accept that carries NO attestation (a tab loaded before the flip —
  // legacy SSR page or the previous bundle) still accepts unrecorded, so no
  // live tokenized flow is stranded; `required` (flip once every open tab
  // has had time to reload) refuses an unattested accept with the
  // reloadable 409 too, so every acceptance under the gate has its record.
  estimateAcceptanceTerms: ['true', 'required'].includes(process.env.GATE_ESTIMATE_ACCEPTANCE_TERMS),
  estimateAcceptanceTermsRequired: process.env.GATE_ESTIMATE_ACCEPTANCE_TERMS === 'required',

  // The liquid-glass theme gates (GATE_ESTIMATE_GLASS / GATE_EMAIL_GLASS /
  // GATE_REPORT_GLASS / GATE_PORTAL_GLASS) were retired once glass shipped to
  // 100% of customers. Glass is now the unconditional theme on every customer
  // surface — estimate, service/lawn report, portal shell, login, booking,
  // receipts, pay, statements, and emails — so the flags and their pre-glass
  // code paths have been removed. (The estimate glass COPY packs still roll out
  // per service category; that is a content flag carried in the /data payload,
  // not a theme gate.)

  // Waves AI schedule search on the wavespestcontrol.com /book page (astro
  // island). Exposed to the marketing site via GET /api/booking/config as
  // `ai_search`, so the island fails closed: the search bar only renders when
  // the portal affirms the flag. The portal's own /book page and the estimate
  // page are NOT behind this gate — their bars are already live.
  // Kill switch: unset GATE_BOOK_AI_SEARCH.
  bookAiSearch: isProd ? process.env.GATE_BOOK_AI_SEARCH === 'true' : true,

  // Recipient double opt-in (#2948 follow-up): newly added on-location
  // contacts get a "Reply YES" confirmation text, and appointment texts to
  // them hold until confirmed. Double-dark: this gate AND the
  // recipient_optin_request sms_templates row (seeded inactive) must both
  // be on before anything sends. Pre-existing contacts are grandfathered
  // (no recipient_optin row = allowed). Kill switch: unset
  // GATE_RECIPIENT_DOUBLE_OPTIN.
  recipientDoubleOptin: isProd ? process.env.GATE_RECIPIENT_DOUBLE_OPTIN === 'true' : true,

  // Multi-service public booking (owner-authorized 2026-07-23): /book can
  // select 2-3 services in one visit — composite service key through the
  // same signed-offer path, summed duration, joined label. Exposed to the
  // client via GET /api/booking/config as `multi_service` (fail-closed:
  // the selector only renders when the portal affirms; the server also
  // refuses composite keys while the gate is off). Kill switch: unset
  // GATE_MULTI_SERVICE_BOOKING.
  multiServiceBooking: isProd ? process.env.GATE_MULTI_SERVICE_BOOKING === 'true' : true,

  // Auto-Dispatch — autonomous daily optimizer for FUTURE recurring visits.
  // Master gate for the cron job (double-gated behind cronJobs). Off by default
  // in prod until the owner validates dry-run output; even when ON it stays in
  // dry_run mode until AUTO_DISPATCH_MODE=apply is set. The admin API + manual
  // run endpoints are unaffected by this gate (they're requireAdmin-only).
  autoDispatch: isProd ? process.env.GATE_AUTO_DISPATCH === 'true' : true,

  // Daily city-level forecast snapshots + read-only historical comparisons.
  // Opt-in everywhere after migration; live consumers use gateEnvValue at call time.
  pestForecastHistory: gateEnvValue('GATE_PEST_FORECAST_HISTORY'),

  // ROUTE-TIERS — tiered day-move radius for recurring maintenance visits
  // inside the auto-dispatch run (≥14d: ±5 days; 7–13d: ±3; <7d: no day-moves;
  // <72h or 72h-reminder-sent: frozen), plus the ±5-day cumulative drift
  // budget, the ≥5-days-out destination floor, and the reminder-sent freeze.
  // OFF = auto-dispatch's legacy flat 14-day lock, byte for byte. Read at CALL
  // time via gateEnvValue (the redeploy-free pattern: it moves the numbers/windows scheduling
  // decisions are made with, so the flip is a deliberate act in EVERY
  // environment — never an ambient dev default — and needs no redeploy).
  // Kill switch: unset GATE_ROUTE_TIERS.
  routeTiers: gateEnvValue('GATE_ROUTE_TIERS'),

  // ROUTE-TIERS nightly intra-day reorder pass (tier 3 band, 72h–7d): 4:20am
  // cron that rewrites route_order per tech-day when savings clear the floor.
  // Separate kill switch from routeTiers — either half can run alone. Explicit
  // opt-in in every environment (it writes scheduled_services.route_order and
  // can call the Google Routes API, so it must never auto-run in dev).
  // Double-gated behind cronJobs. Kill switch: unset GATE_ROUTE_REORDER.
  routeReorder: gateEnvValue('GATE_ROUTE_REORDER'),

  // WINDOW-FIT FALLBACK inside the nightly reorder pass: when Google's
  // distance-optimal order fails the window chronology/feasibility guards,
  // compute the best LEGAL order in-process (backbone of promised windows +
  // exhaustive/greedy interleaving, same 805 m floor, same fenced write)
  // instead of skipping the day. Nested inside GATE_ROUTE_REORDER — it only
  // ever runs from that pass. Explicit opt-in in every environment; OFF =
  // the pre-fallback skip, byte for byte. Read at CALL time via
  // gateEnvValue (flip needs no redeploy). Kill switch: unset
  // GATE_ROUTE_REORDER_WINDOW_FIT.
  routeReorderWindowFit: gateEnvValue('GATE_ROUTE_REORDER_WINDOW_FIT'),

  // Null-position repair through the existing writer. Keeps customer promises
  // and positioned-stop order; requires drive calibration and the reorder gate.
  // Also enables verified service-address pin recovery in the hourly geocoder
  // backstop (with GATE_ROUTE_REORDER). Pin writes do not require calibration;
  // the subsequent route repair still does. No customer messages.
  // Explicit opt-in in every environment.
  routeReorderRepair: gateEnvValue('GATE_ROUTE_REORDER_REPAIR'),

  // Durable primary-address review and staff-verified pins. Explicit opt-in;
  // an existing verified pin stays protected after the UI is disabled.
  geocodeReview: gateEnvValue('GATE_GEOCODE_REVIEW'),

  // Nightly reorder pass only: on an unfrozen tech-day whose stored
  // route_order is incomplete (a null or a duplicate position), write any
  // strictly shorter promise-safe order instead of requiring the 805 m floor.
  // Complete orders keep the floor. Nested inside GATE_ROUTE_REORDER, read at
  // call time. Explicit opt-in in every environment. No customer messages.
  // Kill switch: unset GATE_ROUTE_REORDER_COMPLETE_ORDER.
  routeReorderCompleteOrder: gateEnvValue('GATE_ROUTE_REORDER_COMPLETE_ORDER'),

  // Stale-order canonicalization (nightly pass + the route-order-cleanup
  // script): on an unfrozen tech-day whose stored route_order is stale (a
  // null/duplicate position, a numeric gap, or a later promise numbered
  // ahead of an earlier one — staleOrderReasons in route-reorder-window-fit.js),
  // the comparison baseline becomes the promised-window order instead of the
  // stale stored order, and a day Google can't even run (coordless, too few
  // geocoded stops) still gets that baseline written. Non-stale days and
  // gate-off are byte-for-byte the pre-existing behavior. Nested inside
  // GATE_ROUTE_REORDER for the nightly pass; the cleanup script also honors
  // opts.canonicalizeStale directly. Read at call time. No customer messages.
  // Kill switch: unset GATE_ROUTE_REORDER_STALE_ORDER.
  routeReorderStaleOrder: gateEnvValue('GATE_ROUTE_REORDER_STALE_ORDER'),

  // Planned route measurements and candidate-specific gap checks in the
  // existing Intelligence Bar. Read-only and explicitly opt-in everywhere.
  scheduleQualityMeasurements: gateEnvValue('GATE_SCHEDULE_QUALITY_MEASUREMENTS'),

  // Admin-only per-day drive-vs-stops scorecard (day-scorecard.js): read-only
  // composition over the existing planned quality + saved-snapshot/recorded-
  // work readers, plus a Bouncie mileage_log rollup for the actual side of a
  // past day. No writes, no customer surface, no emails. Read at call time
  // by the route (server/routes/admin-route-scorecard.js) — off answers 404
  // {enabled:false} and the admin tab hides. Kill switch: unset
  // GATE_ROUTE_SCORECARD.
  routeScorecard: gateEnvValue('GATE_ROUTE_SCORECARD'),

  // Slot Travel Gap — the customer-facing pickers (estimate, one-tap, /book,
  // reschedule, re-service, voice, rain-out, AI assistant) and every commit
  // gate behind them require modeled drive time + SLOT_TRAVEL_BUFFER_MINUTES
  // (default 15) between a candidate window and its neighbouring stops. Off →
  // pure half-open overlap, byte for byte (back-to-back windows across a
  // 30-minute drive were offered and reserved — 2026-09-03 field report).
  // Consumers read gateEnvValue at CALL time (services/scheduling/travel-gap.js)
  // so a flip needs no redeploy; kill switch: unset GATE_SLOT_TRAVEL_GAP.
  slotTravelGap: gateEnvValue('GATE_SLOT_TRAVEL_GAP'),

  // JOB CARD tab in the Service Protocol drawer (Tech Resource Drawer PR 2):
  // one GET assembles the customer strip, a 1–3 sentence paragraph written
  // from portal fields (FAST tier, deterministic template fallback, cached
  // per visit), a per-product spray check against NWS hourly at the
  // property, and the 110/1-gal tank mix helper. Read-only apart from the
  // paragraph cache; no comms. Consumers read gateEnvValue at CALL time
  // (services/job-card.js) so a flip needs no redeploy; kill switch: unset
  // GATE_JOB_CARD — the endpoint answers {enabled:false} and the tab hides.
  jobCard: gateEnvValue('GATE_JOB_CARD'),
  // The wrapped-van scene on the appointment page + booking step 4 (owner
  // 2026-09-03). Rides the existing page payloads (appointment `vanScene`,
  // booking config `van_scene`) — no extra client fetch. Kill switch: unset
  // GATE_VAN_SCENE.
  vanScene: isProd ? process.env.GATE_VAN_SCENE === 'true' : true,

  // Vision Delta Scoring — one VISION-tier call per treatment outcome's best
  // before/after photo pair (server/services/vision-delta.js); the verdict
  // feeds the agronomic wiki as photo-verified visual change. Paid vision
  // per pair, so explicit opt-in in EVERY environment. Off → the sweep
  // returns {skipped:'gated'} before any DB read and the whole lane is
  // inert (the 3:40 ET cron leg adds no gate of its own — the check inside
  // sweepUnscoredOutcomes is the single source of truth). Kill switch:
  // unset or any non-truthy value.
  // NOTE: the sweep parses this at CALL time via gateEnvValue() (tests flip
  // the env at runtime, and a flip must not depend on this module's load
  // moment) — registered with the SAME parser so this registry entry,
  // logGateStatus, and the sweep can never disagree.
  visionDelta: gateEnvValue('GATE_VISION_DELTA'),

  // Supplies auto-reorder sweep (6:10 ET daily): a product with
  // auto_reorder_enabled at/below its low_stock_threshold gets ONE open
  // product_restock_requests row (source auto_reorder) + one deduped office
  // bell. Off → the sweep returns {skipped:'gated'} before any DB read.
  // CALL-time gateEnvValue in the sweep (same parser as this entry); kill
  // switch = unset. No order is ever placed by this gate — that is PR 2's
  // GATE_AUTO_ORDER.
  autoReorder: gateEnvValue('GATE_AUTO_REORDER'),

  // SiteOne savings-programs check (1st of the month, 9:00 AM ET): signs in
  // with the order bot's stored SiteOne login, READS the Early Order Programs,
  // promotions and Partners points (never adds to the cart, never changes the
  // account, never orders), compares with last month's snapshot and posts ONE
  // admin notification for new programs, programs ending within 30 days and
  // points expiring within 60 days. CALL-time gateEnvValue in
  // procurement/siteone-programs-check.js; off = { skipped: 'gated' } before
  // any DB read or browser launch. Opt-in, dark by default; kill = unset.
  siteOnePrograms: gateEnvValue('GATE_SITEONE_PROGRAMS_CHECK'),


  // Vendor order dispatch (runs right after the 6:10 ET reorder sweep): an
  // open auto_reorder request whose vendor has an adapter is ORDERED —
  // Sticker Mule reorder API, SiteOne browser bot — under the env spend caps
  // (AUTO_ORDER_MAX_PER_ORDER_CENTS + AUTO_ORDER_MAX_MONTHLY_CENTS, both
  // required). Master gate AND the per-vendor gate must be true; all three
  // are read at CALL time (gateEnvValue), kill = unset any one. Revoke a
  // placed order: ops/agents/auto-order-revoke.js. Off → the sweep bells
  // "order manually" exactly as before.
  autoOrder: gateEnvValue('GATE_AUTO_ORDER'),
  autoOrderStickerMule: gateEnvValue('GATE_AUTO_ORDER_STICKERMULE'),
  autoOrderSiteOne: gateEnvValue('GATE_AUTO_ORDER_SITEONE'),

  // Auto property-lookup on call-pipeline property creation — each NEWLY
  // created customer_properties row from a call fires one full property
  // lookup (county + LLM trio + satellite vision: real per-call spend) and
  // fill-only patches lat/lng/property_type. Off → enqueue is a no-op and
  // the run returns {skipped:'gated'} (CALL-time gateEnvValue, same
  // contract as visionDelta). Kill switch: unset.
  callPropertyLookup: gateEnvValue('GATE_CALL_PROPERTY_LOOKUP'),

  // Nightly property-enrichment backfill — up to PROPERTY_BACKFILL_BATCH
  // (default 20) existing NULL customer_properties rows of real customers
  // get the same lookup + fill-only patch per night (~1,000 rows are NULL
  // today, so ~2 months at the default cap). Independent of the per-call
  // gate above so the two lanes flip separately. Real nightly LLM spend —
  // explicit opt-in in EVERY environment. Kill switch: unset.
  propertyEnrichBackfill: gateEnvValue('GATE_PROPERTY_ENRICH_BACKFILL'),

  // Weekly Manatee pool-permit sync (ACA "Pool Permits (CSV)" report →
  // pool_permit_records). Closes the closed-permit blind window between the
  // open-permits GIS layer and the annual assessment roll. Off → the sync
  // returns {skipped:'gated'} before any fetch or DB read; the read path
  // (county-permits.js) is ungated — it just sees an empty table. Same
  // CALL-time gateEnvValue contract as visionDelta. Kill switch: unset.
  permitSync: gateEnvValue('GATE_PERMIT_SYNC'),

  // Weekly autonomous vendor price scan -> stages a price-match draft for the
  // SiteOne rep (never auto-sends; a human reviews + sends from /admin/price-match).
  // Explicit opt-in in ALL envs (it hits external vendor sites via a headless
  // browser, so it must never auto-run in dev). The admin "run now" endpoint is
  // requireAdmin-only and unaffected by this gate. Double-gated behind cronJobs.
  priceScanWeekly: process.env.GATE_PRICE_SCAN === 'true',

  // Card-Present Surcharge (Tap to Pay) — adds the 2.9% credit-card surcharge to
  // in-person card_present charges, mirroring the online flow. Card-present
  // funding is only known AFTER the tap, so the PI is minted at base and raised
  // to base+surcharge between collect and confirm — and only when the card reads
  // as credit; debit, prepaid, and unknown funding stay at base (never
  // over-surcharged). Real money on real customer cards, depends on Stripe's
  // preview surcharge API, and needs on-device disclosure + a real-card field
  // test, so it is explicit opt-in in EVERY environment and ships dormant: when
  // off, /apply-surcharge is a no-op and the charge collects base-only exactly
  // like today.
  terminalSurcharge: process.env.GATE_TERMINAL_SURCHARGE === 'true',

  // Auto-Apply Account Credit — when an invoice is created, automatically draw
  // down the customer's account_credits (e.g. the $25 referral reward) against
  // its amount due via credit_applied, so the reward silently lowers the next
  // bill. Money movement on real invoices, so off by default in prod until
  // verified; the Stripe/Terminal charge paths bill total − credit_applied and
  // the void paths restore the credit, so partial application is safe.
  autoApplyAccountCredit: isTest ? process.env.GATE_AUTO_APPLY_ACCOUNT_CREDIT !== 'false' : process.env.GATE_AUTO_APPLY_ACCOUNT_CREDIT === 'true',

  // Divert Micro-deposit Dunning — when an unpaid invoice's only blocker is an
  // unfinished ACH micro-deposit verification (its PaymentIntent is stuck in
  // requires_action / verify_with_microdeposits), the customer isn't refusing to
  // pay — they need to confirm two small bank deposits. Instead of the misleading
  // "your invoice is overdue, pay now" dunning, the late-payment + per-invoice
  // follow-up sweeps send a verification re-nudge on the same cadence. Changes
  // customer-facing messaging, so off by default in prod until verified.
  divertMicrodepositDunning: isTest ? process.env.GATE_MICRODEPOSIT_DUNNING_DIVERSION !== 'false' : process.env.GATE_MICRODEPOSIT_DUNNING_DIVERSION === 'true',

  // Weekly Irrigation Recommendation Email — Monday-morning "cut back / add
  // water" email to lawn-care customers who entered weekly irrigation inches
  // in the portal, based on last week's rainfall at their coordinates vs. the
  // seasonal target. Customer-facing auto-send, so explicit opt-in in EVERY
  // environment (off in dev/preview too) — a preview env with real SendGrid
  // creds + cronJobs on must NOT email real customers. Until the gate is on,
  // the Monday sweep only shadow-logs candidate counts and never sends.
  irrigationWeeklyEmail: process.env.GATE_IRRIGATION_WEEKLY_EMAIL === 'true',
  // Monday irrigation email + lawn report: replace the static "ease up / add
  // a few minutes" callouts with a concrete legal-first watering plan
  // (minutes per turf zone, hold, conditional-on-rain) from
  // @waves/irrigation-runtime buildWeekPlan. Off = today's copy exactly.
  // Kill = unset GATE_IRRIGATION_WEEK_PLAN.
  irrigationWeekPlan: gateEnvValue('GATE_IRRIGATION_WEEK_PLAN'),

  // Saved Monday plan in My Property + the existing property-alerts sweep.
  // Explicit opt-in everywhere; email plan and property-alert gates still apply.
  irrigationAppPlan: gateEnvValue('GATE_IRRIGATION_APP_PLAN'),

  // Prepaid Invoice Receipt — when an operator marks a single visit prepaid
  // (cash / check / Zelle / card-over-phone) with "Email a paid receipt"
  // checked, mint the visit's invoice, apply the prepaid amount as payment, and
  // — only if it lands fully paid — send the customer a branded paid receipt
  // (email + SMS, via the same idempotent pipeline as /admin/invoices/:id/
  // send-receipt). Touches a real customer email/SMS AND mints a paid invoice,
  // so it ships dark in prod until verified. OFF means the Mark-prepaid flow
  // behaves exactly as before: it records the prepayment and nothing is minted
  // or sent. The mint/credit/send building blocks (Charge-now, send-receipt)
  // stay individually available regardless of this gate.
  prepaidInvoiceReceipt: isTest ? process.env.GATE_PREPAID_INVOICE !== 'false' : process.env.GATE_PREPAID_INVOICE === 'true',

  // Record collected annual prepay: commit a receipt job with the payment,
  // then deliver through the standard receipt queue. Customer communications
  // stay off in every environment until explicitly enabled.
  recordedAnnualPrepayReceipt: process.env.GATE_RECORDED_ANNUAL_PREPAY_RECEIPT === 'true',

  // Zelle payments from the Plaid bank feed — the same decision table and
  // money path as the retired email route, fed by bank_transactions:
  // after each hourly Plaid sync, a new "Zelle money received from
  // <payer>" credit on a bank account settles the ONE open self-pay invoice
  // that matches it to the cent with a corroborating payer name, receipt
  // email + SMS included (owner ruling 2026-09-02); everything else parks on
  // the Invoices page. Money + a customer comm, so it ships dark in prod; the
  // owner flips it. OFF = the feed is never scanned (stale-claim recovery
  // still runs). Read at CALL time (gateEnvValue) by
  // services/zelle-notice-reconciler.js, so unsetting
  // GATE_ZELLE_BANK_RECONCILE is a live kill switch.
  zelleBankReconcile: isTest ? process.env.GATE_ZELLE_BANK_RECONCILE !== 'false' : gateEnvValue('GATE_ZELLE_BANK_RECONCILE'),

  // Treatment Zone Mapper — tech traces the treated perimeter over a satellite
  // photo of the property; the traced path + snapshot replace the generic
  // schematic on the customer's service report. Gates BOTH the tech capture
  // routes (/api/tech/services/:id/treatment-zone) and the report payload's
  // treatmentMap.traced block. Dev-open for local testing; dark in prod until
  // Adam flips GATE_TREATMENT_ZONE_MAP=true. Kill switch: unset the var —
  // reports instantly fall back to the schematic; stored rows are untouched.
  treatmentZoneMap: isProd ? process.env.GATE_TREATMENT_ZONE_MAP === 'true' : true,

  // Card details sync (owner 2026-11-05, Stripe audit): Stripe's card account
  // updater renews saved cards (new expiry, sometimes a new last four) and the
  // portal never heard, so Auto Pay refused a renewed card it thought expired.
  // On: the payment_method.automatically_updated webhook and a daily 8:31 ET
  // safety net re-read the card from Stripe and refresh the stored expiry,
  // last four, brand and funding (services/card-details-sync.js). Funding
  // follows Stripe because it drives the card surcharge. Sends nothing to a
  // customer and changes no price rule. Off = nothing is read or written, as
  // today. Read at boot; kill switch: unset the variable.
  // Call-time reader is cardDetailsSyncLive() below (dark in prod and dev; test-open unless 'false').
  cardDetailsSync: isTest ? process.env.GATE_CARD_DETAILS_SYNC !== 'false' : process.env.GATE_CARD_DETAILS_SYNC === 'true',

  // Stale-visit sweep — nightly admin bell for past-dated appointments still
  // sitting in an open status (pending/confirmed/en_route/on_site).
  // Detection-only: never mutates the rows, no customer contact.
  staleVisitSweep: isProd ? process.env.GATE_STALE_VISIT_SWEEP === 'true' : true,
  // "Visit not closed out" Action Queue cards (owner 2026-10-03): the 6 PM
  // missed-appointment check logs every visit still open at that hour; with
  // this on, each one also raises a dispatch card where a person rebooks it,
  // closes it out, dismisses it, or confirms it was a miss
  // (services/not-closed-out.js). Admin-only; no customer contact. Off: the
  // check logs as before and raises no card.
  notClosedOutQueue: isProd ? process.env.GATE_NOT_CLOSED_OUT_QUEUE === 'true' : true,
  // Daily 6:55 ET lead-to-cash invariants sweep (services/lead-to-cash-
  // invariants.js): a read-only registry over existing detectors (churned
  // accounts with live plan state, WaveGuard field drift, recurring-schedule
  // anomalies, stale open visits, converted-but-open estimates, completion-
  // lane catalog coverage, failed closeout facts). In the app it keeps ONE
  // standing alert (replaced when a detector newly fails or cannot run, or
  // weekly) and posts a record for each new moving-window failure, such as a
  // failed closeout; it is not one alert a day. Dark everywhere until flipped
  // (it would email from every dev boot otherwise); kill = unset.
  leadToCashInvariantSweep: process.env.GATE_LEAD_TO_CASH_SWEEP === 'true',

  // Admin bell policy — the shared admin bell rings ONLY for a customer reaching
  // out on any channel (new lead, text, email, voicemail, missed call, reschedule
  // note), accepted estimates, and failed customer payments (payment_failed and
  // bill_payment_error) — owner rulings 2026-08-28
  // and 2026-09-11; the allowlists live in services/notification-bell-policy.js.
  // Everything else (disputes, refund failures, PCI events and twilio_failure
  // included) is silenced at the
  // NotificationService chokepoint with a per-category owner override in
  // Settings → Notifications, and the live dashboard-alert overlay stops
  // merging into the bell (the dashboard banner is untouched). Changes what
  // the owner SEES for operational exceptions, so explicit opt-in in EVERY
  // environment (dev too — a dev bell that silently drops categories would
  // mask notification regressions during testing). Kill switch: unset (or
  // any non-'true' value) — every insert and the live overlay revert to
  // today's behavior byte-for-byte; override rows stay inert in
  // notification_preferences.
  adminBellPolicy: process.env.GATE_ADMIN_BELL_POLICY === 'true',

  // WaveGuard auto-tier from recurring coverage (owner directive 2026-07-28),
  // BOTH directions: a customer with upcoming recurring qualifying services
  // on the schedule is stamped a tier automatically (1 family = Bronze,
  // 2 = Silver, 3 = Gold, 4+ = Platinum) at series-seeding time and via a
  // nightly reconcile — and a label-only tiered customer is realigned to
  // their upcoming recurring coverage by the same nightly job: raised,
  // lowered, or cleared back to No Plan when it lapses (paying members and
  // paid billing lanes are never auto-realigned; the cancellation/
  // offboarding flow owns their tier). An auto-WRITER on
  // customer records that also changes future membership pricing
  // eligibility, so opt-in in EVERY environment. It writes waveguard_tier
  // ONLY (never monthly_rate / member_since / billing fields) and sends no
  // customer communications. Kill switch: unset or any non-'true' value —
  // booking flows and the nightly job revert to the old members-only
  // re-alignment.
  autoWaveguardTierEnroll: process.env.GATE_AUTO_WAVEGUARD_TIER === 'true',

  // Inspection fee credited toward a service booked within the promised
  // window (owner-approved 2026-08-02). Two halves, one gate: the tech
  // closeout checkbox that RECORDS the promise, and the redemption that
  // MINTS it into account credit when the customer books. Money surface —
  // fail-closed ==='true' in EVERY environment. Gate off: no offer row is
  // written, the receipt carries no credit line, and any offer recorded
  // while the gate was on stays dormant (redemption checks the gate too),
  // so flipping it off mid-window strands nothing — it only stops new
  // promises and pauses redemption. Kill switch: unset or any non-'true'
  // value.
  inspectionCredit: process.env.GATE_INSPECTION_CREDIT === 'true',

  // Auto-apply customer-stated contact corrections (owner ruling
  // 2026-08-15, the 08-13 SMS-correction incident): name/email/address ONLY, never
  // phone; linked customers only; compare-and-set writes with an
  // agent_decisions audit row per field and one owner FYI bell per batch.
  // Sources: inbound SMS (FAST-tier extraction behind a regex prefilter)
  // and processed call recordings (consumes the already-staged
  // customer_field_candidates rows — no second extraction). Kill switch:
  // unset or any non-'true' value — no record is ever touched.
  contactCorrection: process.env.GATE_CONTACT_CORRECTION === 'true',

  // WaveGuard tier extension to existing services (owner decision
  // 2026-08-10, reversing the 2026-08-05 review-bell-only ruling): a
  // tier-RAISING estimate for a linked member lists their current
  // qualifying services at the combined tier's extra percentage points off
  // the contracted per-visit price, and accepting applies exactly that
  // frozen plan — upcoming visit rows repriced, monthly-lane slices
  // adjusted via the plan-rate ledger where attributable, annual-prepaid
  // terms credited the difference instead of being repriced. The gate is
  // checked at THREE points that silence together (codex #3338 r1):
  // snapshot population (no new estimate advertises the extension), the
  // public projection (a plan frozen while the gate was on stops
  // DISPLAYING the moment it flips off), and the converter apply
  // (inspectionCredit's dormant-while-off pattern) — so display and
  // billing can never disagree across a flip in either direction. Money
  // surface — fail-closed ==='true' in EVERY environment. Kill switch:
  // unset or any non-'true' value — estimates and accepts revert to the
  // 2026-08-05 review-bell behavior.
  waveguardExtendExisting: process.env.GATE_WAVEGUARD_EXTEND_EXISTING === 'true',

  // Bank Import (2026-08-13): statement-CSV staging + expense reconciliation
  // under /admin/tax. Staff-only and read-mostly, but OFF in every
  // environment until Adam flips it — routes read GATE_BANK_IMPORT through
  // gateEnvValue() at call time so a flip needs no redeploy. The registry
  // entry uses the SAME parser so the startup gate report can never
  // disagree with request-time enforcement ('1'/'on' variants included).
  bankImport: gateEnvValue('GATE_BANK_IMPORT'),

  // Plaid bank sync (2026-09-28): live Capital One checking/card feed into
  // the Bank Import staging table (read-only Transactions product — no money
  // movement). Nested under GATE_BANK_IMPORT; also needs PLAID_CLIENT_ID /
  // PLAID_SECRET / PLAID_ENV and a token key (PLAID_TOKEN_KEY, falls back to
  // DATA_HYGIENE_VAULT_KEY). Read at call time; kill switch = unset.
  plaidSync: gateEnvValue('GATE_PLAID_SYNC'),

  // Slab pre-treat for a home is not taxed (2026-10-24): Florida taxes a
  // pre-construction termite treatment only for a nonresidential building
  // (Rule 12A-1.009), so a builder whose account is commercial owes no tax on
  // a home slab. TaxCalculator.calculateTax reads it at call time via
  // slabHomeNoTaxLive(); dark by default. Off = slab services are taxed by the
  // customer's property_type exactly as before.
  slabHomeNoTax: gateEnvValue('GATE_SLAB_HOME_NO_TAX'),

  // Residential building use is not taxed (2026-10-28): Florida taxes pest
  // control only at a nonresidential building (Rule 12A-1.009), whoever pays,
  // so an account whose won proposal says its site is a home or residential
  // community (customers.building_use = 'residential') owes no tax on its
  // visits. TaxCalculator.calculateTax reads it at call time via
  // buildingUseTaxLive(); dark by default. Off = commercial accounts are taxed
  // by property_type exactly as before.
  buildingUseTax: gateEnvValue('GATE_BUILDING_USE_TAX'),
  // Tax follows the serviced property's county (2026-10-29, fix 4 of the
  // proposal defaults check): Florida's surtax is due in the county where the
  // service is delivered (s. 212.054(3)(a); Rule 12A-15.003(5)(a)). On,
  // TaxCalculator.calculateTax reads the county from the visit's or the
  // estimate's saved property before the customer's own ZIP, maps DeSoto ZIPs,
  // and uses the 2026 Lee, Collier and DeSoto rates when no tax_rates row
  // covers the county. Read at call time via taxServiceCountyLive(); dark by
  // default. Off = the customer's ZIP and the 7% fallback, as before.
  taxServiceCounty: gateEnvValue('GATE_TAX_SERVICE_COUNTY'),
  // A slab pre-treat at a business building keeps its tax (2026-10-29, fix 5 of
  // the proposal defaults check): with GATE_SLAB_HOME_NO_TAX on, every slab
  // name not saying Commercial is billed as a home job, and the catalog has no
  // Commercial slab service. On, a commercial account's slab job whose serviced
  // property has Occupancy "Commercial" (customer_properties.occupancy_type)
  // keeps the county tax (Rule 12A-1.009). Read at call time via
  // slabBusinessSiteTaxLive(); dark by default. Off = every slab job of a
  // commercial account follows GATE_SLAB_HOME_NO_TAX exactly as before.
  slabBusinessSiteTax: gateEnvValue('GATE_SLAB_BUSINESS_SITE_TAX'),

  // Undo last manual payment (owner 2026-10-29, built before partial payments): the office can reverse a cash,
  // check, Zelle, Venmo, PayPal or other off-Stripe entry recorded by hand, the same Eastern day, before any
  // receipt or reminder went out (services/invoice-manual-payment-undo.js, POST /admin/invoices/:id/undo-payment).
  // Read at CALL time via undoManualPaymentLive(); strict `true`, dark by default. Off = the route answers 404
  // and the Invoices page hides the button. Kill switch: unset.
  undoManualPayment: process.env.GATE_UNDO_MANUAL_PAYMENT === 'true',

  // Partial payments (owner 2026-10-29): the Invoices page can record PART of a bill paid by a manual tender (cash, check, Zelle,
  // Venmo, PayPal, other) for a customer who is not on Auto Pay (recordManualPayment in services/invoice-manual-payment.js, POST
  // /admin/invoices/:id/record-payment with an explicit amount). Read at CALL time via partialPaymentsLive(); strict `true`, dark
  // by default. Off = the amount field stays locked to the full amount due and the writer refuses a smaller amount. Kill switch: unset.
  partialPayments: process.env.GATE_PARTIAL_PAYMENTS === 'true',

  // Stops-away tracker count (2026-08-14): "N stops away" on the portal
  // ServiceTracker + public /track page. Read-only, fires no comms; count
  // is bare (never other customers' info), capped at 3, clamped monotonic
  // per display date (owner rulings in PR). OFF everywhere until Adam
  // flips GATE_STOPS_AWAY — read at call time via gateEnvValue so the
  // flip needs no redeploy. Kill switch: unset the var.
  stopsAway: gateEnvValue('GATE_STOPS_AWAY'),

  // Pest stranded-activation recovery (owner ruling 2026-08-27): the value is
  // an ISO timestamp EPOCH, not a boolean — consumers read it at CALL time via
  // gateEnvTimestamp() (flip needs no redeploy); this entry mirrors it as a
  // boolean for status/inspection. Kill switch: unset.
  pestStrandedRecovery: gateEnvTimestamp('GATE_PEST_STRANDED_RECOVERY') != null,

  // Best-time hints (2026-08-14): advisory "Best times this day" chips on
  // the admin date/time pickers (edit, reschedule, create), ranked by the
  // existing find-time drive-detour engine. Warn-only by design — picking a
  // chip only fills the time fields; no save is ever blocked or disabled on
  // this data. OFF in every environment until Adam flips it; the find-time
  // route reads the env through gateEnvValue() at call time (hint requests
  // only — the ungated Find-a-Time button never sends `hint`) so a flip
  // needs no redeploy. Kill switch: unset — hint requests answer gated:true
  // with no slots and every picker renders exactly as today.
  bestTimeHints: gateEnvValue('GATE_BEST_TIME_HINTS'),

  // Best-times road times (owner 2026-10-06): the best-times chips in the
  // availability strip (summary.best) and the picked hour's verdict get
  // their drive-in and added-drive numbers from Google's traffic-aware route
  // matrix instead of the straight-line model. Only the shown chips are
  // priced, on the picker's own allowance (route-optimizer hintTravelBudget,
  // never customer booking's), with a 6-hour cache per pin pair and hour.
  // Which hours fit is still decided by the model. OFF in every environment;
  // scheduling/hint-road-times.js reads it through gateEnvValue() at call
  // time. Kill switch: unset — chips show the model's numbers.
  bestTimesRoadTimes: gateEnvValue('GATE_BEST_TIMES_ROAD_TIMES'),

  // New-caller booking by address (owner 2026-10-25): with no customer
  // selected, the New customer block open, an address picked from the
  // suggestions and no name or phone typed, New Appointment's Book saves ONE
  // visit with that address and no customer (customer_id NULL, source_action
  // 'admin_new_caller', booking/new-caller-visit.js), stamped with the live
  // call the office answered (source_call_log_id; the office picks when more
  // than one is live). Nothing goes to the caller at Book: no text, no email,
  // no reminder. The call-recording agent links the customer after the call
  // and sends the confirmation (a later PR, same gate). OFF in every
  // environment; the admin schedule day view carries it to Dispatch as
  // newCallerBooking. Kill switch: unset — Book needs a customer, as before.
  newCallerBooking: gateEnvValue('GATE_NEW_CALLER_BOOKING'),

  // Technician start points (owner 2026-10-22): a tech with a start address
  // (Team tab, technicians.start_lat/lng) starts and ends the day there, not
  // at the office, for STAFF callers that opt in (never public booking or a
  // commit-time check): the staff picker's open-gap search, the arrival-
  // window route check (scheduling/tech-start-point.js) and auto-dispatch
  // (its slot search and route math: auto-dispatch/route-model.js,
  // candidate-slots.js). Route
  // reorder and the estimate slot list follow in later PRs; flip only after
  // they merge, so every engine prices the same day the same way. OFF in
  // every environment; read through gateEnvValue() at call time. Kill switch:
  // unset — every route starts and ends at the office, as before.
  techStartPoints: gateEnvValue('GATE_TECH_START_POINTS'),

  // Technician login privacy (owner 2026-10-25): a technician login sees only its
  // own customers' alert bells, push banners and promises; the customer-deleted
  // account push goes to admins only. Exactly `true`. Read at call time in
  // notification-triggers.js, notification-service.js, admin-call-recordings.js
  // and push-notifications.js; this entry is for logGateStatus only.
  techLoginPrivacy: process.env.GATE_TECH_LOGIN_PRIVACY === 'true',

  // Estimate time picker keeps one opening per date and start time (owner
  // 2026-10-25, second technician). Exactly `true`. Read at call time in
  // estimate-slot-availability.js; this entry is for logGateStatus only.
  estimateSlotOnePerHour: process.env.GATE_ESTIMATE_SLOT_ONE_PER_HOUR === 'true',


  // Auto-dispatch rain pass (owner 2026-10-08): the 04:10 run never moves a
  // visit inside 72 hours and the hourly rain forecast is good for 3 dates,
  // so the run cannot see rain. This pass reads the booked visits on those 3
  // dates every hour of the working day; an outdoor visit whose hourly chance reaches 70% from
  // its start through 2 h after its end gets one admin notification on the
  // 'schedule' channel, naming a dry open hour on the same date when there
  // is one. Nothing is moved and no customer is texted. OFF in every
  // environment; auto-dispatch/rain-pass.js reads it through gateEnvValue()
  // at call time. Kill switch: unset.
  autoDispatchRainPass: gateEnvValue('GATE_AUTO_DISPATCH_RAIN_PASS'),

  // Auto-dispatch conflict moves (owner 2026-10-09, "it should be moving
  // appointments that overlap"): a recurring visit whose arrival span
  // overlaps another customer's stop on its date, or that sits on an owner
  // blackout day, moves to the best legal slot in the 04:10 run without the
  // score bar or the drive floor (a free hour on the same day first for an
  // overlap). Every other guard still applies: the 73-hour and reminder
  // freeze, person-placed, customer-confirmed, the flex window, preferences.
  // OFF in every environment; auto-dispatch/config.js reads it through
  // gateEnvValue() at call time (config.conflictMovesEnabled). Kill switch:
  // unset.
  autoDispatchConflictMoves: gateEnvValue('GATE_AUTO_DISPATCH_CONFLICT_MOVES'),

  // Auto-dispatch road check (owner 2026-10-09, "drive time yes"): the 04:10
  // run scores slots on a straight-line drive model. On, an ordinary move's
  // drive saving is measured again on Google's traffic-aware route matrix
  // (the three legs around the visit, on the day it has and the day it would
  // take) and a move that saves under the drive floor on real roads does not
  // happen. It can only stop a move; a leg Google does not answer keeps the
  // model's number. OFF in every environment; auto-dispatch/config.js reads
  // it through gateEnvValue() at call time (config.roadCheckEnabled). Kill
  // switch: unset.
  autoDispatchRoadCheck: gateEnvValue('GATE_AUTO_DISPATCH_ROAD_CHECK'),

  // Auto-dispatch move proofreader (owner 2026-10-09 "proofreader yes";
  // 2026-10-12 "go with the better agent, and for moves it is unsure of
  // moving forward create admin notifications"). On, the 04:10 run in apply
  // mode asks one model (ROUTES.autoDispatchProofreader) about each move
  // right before it is written: the model reads the customer record and
  // answers allow / hold / unknown. Only an allow moves the visit, on the
  // slot the model read. An unknown raises one admin notice for the visit.
  // It can only stop a move and it sends the customer nothing. OFF in every
  // environment; auto-dispatch/config.js reads it through gateEnvValue() at
  // call time (config.proofreaderEnabled). Kill switch: unset.
  autoDispatchProofreader: gateEnvValue('GATE_AUTO_DISPATCH_PROOFREADER'),

  // Auto-dispatch arrival search (owner 2026-10-24 "build"): the 04:10 run
  // searches for a better hour with find-time's arrival-window engine (each
  // stop reached inside its 2-hour promise) instead of fixed one-hour blocks
  // with drive time on both sides, which read a day of 4-5 stops as full.
  // Only the night tool asks for it; every booking surface keeps today's
  // search and GATE_SCHEDULING_CAPACITY stays as it is. 'shadow' records,
  // per visit, what the arrival search would do and moves nothing; 'true'
  // moves on it. Needs GATE_AUTO_DISPATCH_SHARED_MODEL. Any other value is
  // off; auto-dispatch/config.js reads autoDispatchArrivalSearchMode() at
  // call time (config.arrivalSearch). Kill switch: unset.
  autoDispatchArrivalSearch: ['shadow', 'true'].includes(String(process.env.GATE_AUTO_DISPATCH_ARRIVAL_SEARCH || '').trim().toLowerCase()),

  // Auto-dispatch day rules (owner 2026-10-24: "dont skip sundays", "think
  // sundays should be a last resort", "yes build the 7:30 depature, and make
  // this ediatble in the admin portal"). On, the 04:10 run also searches
  // Sundays: a Sunday slot is taken only when no Monday-Saturday slot
  // qualifies, at most AUTO_DISPATCH_MAX_SUNDAY_MOVES_PER_RUN (2) a run, and
  // never for a plan that skips weekends. The van leaves at the Settings →
  // Scheduling departure time (default 07:30; scheduling/departure-time.js)
  // in the night tool's arrival search, the 04:20 route pass and the day
  // reports; no visit starts before its window opens. The staff time strip
  // stops calling Sunday closed. Booking pages do not change. OFF in every
  // environment; read at call time through autoDispatchDayRulesLive(). Kill
  // switch: unset.
  autoDispatchDayRules: gateEnvValue('GATE_AUTO_DISPATCH_DAY_RULES'),

  // Auto-dispatch keeps each visit on its own technician (owner 2026-10-25,
  // second technician starts early 2027). On, the 04:10 run offers a visit
  // that has a technician only that technician's slots, and the write
  // refuses a technician change. Unassigned visits are unchanged. Ships
  // DARK: exactly 'true'. Registered for logGateStatus only; the run reads
  // autoDispatchKeepTechLive() at call time (config.keepTech). Kill switch:
  // unset - the run may move a visit to another technician, as before.
  autoDispatchKeepTech: process.env.GATE_AUTO_DISPATCH_KEEP_TECH === 'true',

  // Auto-dispatch orders the day by product dry time (owner 2026-11-01). Ships
  // DARK: exactly 'shadow' or 'true'. Registered for logGateStatus only; the
  // run reads autoDispatchDryTimeOrderMode() at call time. Kill switch: unset.
  autoDispatchDryTimeOrder: ['shadow', 'true'].includes(String(process.env.GATE_AUTO_DISPATCH_DRY_TIME_ORDER || '').trim().toLowerCase()),

  // Rain inside the night run (owner 2026-11-26). Ships DARK: exactly 'shadow' or 'true'.
  // Registered for logGateStatus only; the run reads autoDispatchRainTermMode() at call time.
  // Kill switch: unset.
  autoDispatchRainTerm: ['shadow', 'true'].includes(process.env.GATE_AUTO_DISPATCH_RAIN_TERM),


  // Staff existing-visit picker + save checks use complete-route arrival
  // simulation within the existing two-hour customer promises. Advisory;
  // never changes neighbours' promises or sends notifications. Call-time
  // kill switch in scheduling/arrival-route.js; off in every environment.
  adminArrivalWindows: gateEnvValue('GATE_ADMIN_ARRIVAL_WINDOWS'),
  // Shared 08:00–18:00 capacity, catalog durations and complete-route booking.
  // Dark in every environment; callers read at operation time. Owner activation.
  schedulingCapacity: gateEnvValue('GATE_SCHEDULING_CAPACITY'),
  // GATE_SCHEDULING_CAPACITY=plan: plan-only mode (owner 2026-11-01). The
  // planning-minutes table with one-hour slots and the 8 PM day end; no other
  // capacity behavior. For logGateStatus only (schedulingPlanMinutesOnly()).
  schedulingPlanMinutesOnly: String(process.env.GATE_SCHEDULING_CAPACITY || '').trim().toLowerCase() === 'plan',


  // Re-service (callback) report copy (2026-08-30): the customer report for
  // a callback visit keys off `service_records.is_callback` instead of the
  // editable display name, drops below the honest V2 status branches, splits
  // lawn vs pest wording, and prints the "$0 — included with WaveGuard" line
  // the tech completion panel already promises — on the web hero AND the PDF.
  // OFF everywhere until Adam flips it (exact 'true'); reservice-report.js
  // reads the env at call time so a flip needs no redeploy — cached PDFs
  // re-render via the -rs1 key component. This entry is the status/log
  // listing. Kill switch: unset the var (payload keeps `isCallback` as data).
  reserviceReportCopy: process.env.GATE_RESERVICE_REPORT_COPY === 'true',

  // Re-service report card (2026-10-01, PR D of the Fast Complete scope,
  // owner-approved card 2026-09-26): "You told us" (the customer's booking
  // words, frozen on the record at completion), a "What we did" summary and
  // the "Still seeing X? Tell us" button on a pest/lawn callback report.
  // Dark in every environment until Adam flips it (exact 'true'); it only does
  // anything while GATE_RESERVICE_REPORT_COPY is on (the card hangs off the
  // reserviceReport block). reservice-report-card.js reads the env at call
  // time so a flip needs no redeploy — cached PDFs re-render via the -rcd1
  // key component. This entry is the status/log listing. Kill switch: unset
  // the var — payload, page and PDF key return to today's bytes.
  reserviceReportCard: process.env.GATE_RESERVICE_REPORT_CARD === 'true',

  // Server-persisted Intelligence Bar threads (owner-ratified 2026-08-31):
  // admin conversations survive refresh/route changes; the palette resumes
  // the latest thread. OFF everywhere until Adam flips it (explicit opt-in —
  // it persists operator conversations to the DB). Kill switch: unset — the
  // exact pre-thread ephemeral behavior returns and the /threads endpoints
  // 404. Read at CALL time via gateEnvValue in
  // services/intelligence-bar/threads.js (flip needs no redeploy); this
  // entry is the status/log listing — same parser as the request path so
  // the listing can never disagree with what /query actually does.
  // (gateEnvValue is a hoisted function declaration, safe to call here.)
  ibThreads: gateEnvValue('GATE_IB_THREADS'),

  // Platform-wide IB discovery/execution. Dark until explicitly enabled;
  // existing confirmation and role gates remain mandatory on every request.
  ibPlatform: gateEnvValue('GATE_IB_PLATFORM'),

  // Intelligence Bar merge_customers (#4348): an irreversible admin customer
  // write, dark by default like every other new IB capability. Read at CALL
  // time in services/intelligence-bar/customer-lifecycle-tools.js
  // (mergeCustomersEnabled) — tool lists on both paths and the executor
  // itself; this entry is the status/log listing.
  ibMergeCustomers: gateEnvValue('GATE_IB_MERGE_CUSTOMERS'),

  // Intelligence Bar delete_duplicate_customer (owner ruling 2026-10-07).
  // Ships DARK. Read at CALL time via ibDeleteCustomerLive() — tool lists on
  // both paths and the executor; this entry is for logGateStatus only.
  ibDeleteCustomer: process.env.GATE_IB_DELETE_CUSTOMER === 'true',

  // Tips from your tech (scope + owner decisions 2026-09-01): the completion
  // screen's searchable tip picker (replacing the free-text Observations /
  // Recommendations boxes) and, in a later PR, the quoted note on the live
  // service report. OFF unless set ('1' / 'true' / 'on'), in dev AND prod — the
  // gate-off answer of GET /admin/dispatch/:serviceId/tech-tips is
  // { available: false } and the completion screen keeps today's textareas.
  // Kill switch: unset. Read at CALL time so a flip needs no redeploy.
  techTips: gateEnvValue('GATE_TECH_TIPS'),

  // Searchable service-report completion vocabulary plus dated recommendations
  // from the customer's previous three visits on the same service line. Dark
  // by default and independent of GATE_TECH_TIPS. The dispatch route reads the
  // env at request time through gateEnvValue so unsetting it is a live kill.
  serviceReportCompletionChoices: gateEnvValue('GATE_SERVICE_REPORT_COMPLETION_CHOICES'),

  // External agent watchdog — routes/integrations-watchdog-worker.js +
  // services/agent-watchdog-liveness.js. ON: the hermes_watchdog key can read
  // GET /api/integrations/watchdog-worker/status (job_health classes, ops-queue
  // COUNTS, link-worker lease state — never item titles), and the 23-min
  // liveness cron writes one engineering fault row per silence episode when
  // the outside watchdog (the MacBook Air job, ops/outside-watchdog/) stops
  // polling.
  // OFF (default, dev AND prod): /status answers 404 { error: 'watchdog lane
  // disabled' } and the cron is a no-op. Kill switch: unset. This entry is for
  // logGateStatus; both readers use gateEnvValue('GATE_HERMES_WATCHDOG') at
  // CALL time, so a flip needs no redeploy. Still requires GATE_HERMES_WORKER
  // (the shared link-worker auth gate) to reach the router at all.
  hermesWatchdog: gateEnvValue('GATE_HERMES_WATCHDOG'),

  // Intelligence Bar owner-direct mode (owner ruling 2026-10-01). When on,
  // the owner login (ibFullAccess) gets no target refusals, no confirmation
  // card on the internal edits listed in services/intelligence-bar/
  // owner-direct.js, and a short-reply prompt. Customer messages, money and
  // bulk changes keep their card; other logins and technicians are
  // unchanged. OFF unless set, dev AND prod. Kill switch: unset. Read at
  // CALL time (owner-direct.js ownerDirectLive) so a flip needs no redeploy;
  // this map entry is for logGateStatus only.
  ibOwnerDirect: gateEnvValue('GATE_IB_OWNER_DIRECT'),
  // Field dictation upload (2026-09-02): the completion-notes mic falls back
  // to MediaRecorder + server transcription (OpenAI, same transcriber and
  // PAN scrub as call recordings) when SpeechRecognition is unavailable.
  // OFF unless set, dev AND prod — GET /api/tech/services/:id/dictation/
  // availability answers { available: false } and the client keeps today's
  // behavior (no mic without SpeechRecognition). Nothing is persisted: the
  // transcript goes straight into the tech's notes box. Kill switch: unset.
  // Read at CALL time so a flip needs no redeploy.
  techDictationUpload: gateEnvValue('GATE_TECH_DICTATION_UPLOAD'),

  // Agent Activity feed — the Activity tab in /admin/agents: one read-only
  // timeline built from autonomous_runs, content_email_approvals,
  // message_drafts and job_health (server/services/agent-activity.js). OFF
  // unless set ('1' / 'true' / 'on'), in dev AND prod — gate-off answer of
  // GET /admin/agents/activity is { available: false } and the tab shows a
  // "not enabled" note. Kill switch: unset. This entry is for
  // logGateStatus; the service reads gateEnvValue('GATE_AGENT_ACTIVITY')
  // at CALL time (the techTips idiom), so a flip needs no redeploy.
  agentActivity: gateEnvValue('GATE_AGENT_ACTIVITY'),

  // LLM call ledger — services/llm-dispatch-metrics.js recordCall. ON: every
  // provider call through the llm adapters (call.js, deep.js) and every
  // Managed Agents session writes one row_kind=call / session row to
  // llm_dispatch_log with token usage, latency, the model actually served
  // and the ambient agent-control lane / run / step ids. OFF (default, dev
  // AND prod): no row, no DB touch — the chain rows GATE_LLM_DISPATCH_METRICS
  // governs are unaffected either way. Kill switch: unset. This entry is for
  // logGateStatus; the recorder reads gateEnvValue at CALL time.
  llmCallLedger: gateEnvValue('GATE_LLM_CALL_LEDGER'),


  // Ops digests in-app — server/services/ops-digest.js deliverOpsDigest.
  // ON: the FIX:/ACT:/FIRST: watcher + digest emails (15 senders) become
  // ops_digest bell rows the Activity feed lists, and the email is skipped
  // (bell-write failure still emails). OFF (default, dev AND prod): every
  // sender emails exactly as before. Requires GATE_AGENT_ACTIVITY too (the
  // rows need a surface) — with it off the helper fails closed to email.
  // The reply-to-approve flows and the llm-dispatch FIX alerts are not
  // routed here. Kill switch: unset. This entry is for
  // logGateStatus; the helper reads both env vars at CALL time.
  // Tech visit notifications (Field Team Program Phase 0 item 2,
  // services/tech-visit-notifications.js): the assigned field technician gets
  // a tech-home card + a one-line push when a visit is assigned to them, taken
  // off them, moved, or cancelled. Staff-only — never a customer channel.
  // OFF unless set, dev AND prod; unset is the kill switch. The service reads
  // gateEnvValue at CALL time, so a flip needs no redeploy; this entry is for
  // logGateStatus.
  techVisitNotifications: gateEnvValue('GATE_TECH_VISIT_NOTIFICATIONS'),

  // Per-tech Twilio lines (Field Team Program Phase 0 item 3,
  // config/twilio-numbers.js `fieldTech` + services/tech-line.js). ON: a text
  // to a tech line also lands as a tech-home card + push for the technician
  // holding it, a call rings that tech's cell before the office list, and the
  // customer card carries the line. OFF (unset is the kill switch, dev AND
  // prod): the registry reports the line as an unassigned office number —
  // nothing dropped, nothing tech-specific. Read at CALL time by the
  // registry; this entry is for logGateStatus.
  techLines: gateEnvValue('GATE_TECH_LINES'),

  // Warm transfer from the hold menu (services/call-hold.js). Read at CALL time by callWarmTransferLive(); this entry
  // is for logGateStatus. Off = the hold menu is byte-identical and no transfer route is reached.
  callWarmTransfer: process.env.GATE_CALL_WARM_TRANSFER === 'true',

  // Star-key hold on the conference call path (services/call-hold.js). Read at CALL time by
  // callHoldLive(); this entry is for logGateStatus. Off = byte-identical staff TwiML.
  callHold: process.env.GATE_CALL_HOLD === 'true',

  // Staff-forwarded inbound calls use dedicated INTERNAL_ALERT_CALLER_ID instead of caller
  // passthrough (services/staff-forward-caller-id.js). Read at CALL time by
  // staffForwardInternalCallerIdLive(); this entry is for logGateStatus. Off = byte-identical.
  staffForwardInternalCallerId: process.env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID === 'true',

  // Customer location line (services/twilio.js deriveOutboundNumber →
  // config/locations.js resolveServiceLocation). ON: a customer whose city is
  // blank or unmapped gets the line of the office their ZIP, then geocode,
  // resolves to. OFF (unset is the kill switch, dev AND prod): city-only, so
  // those customers default to the Bradenton line. Mapped cities resolve the
  // same either way. Read at CALL time; this entry is for logGateStatus.
  smsLineAddressFallback: gateEnvValue('GATE_SMS_LINE_ADDRESS_FALLBACK'),

  // Customer home line (owner ruling 2026-10-02, "local line everywhere").
  // ON: deriveOutboundNumber picks a known customer's stored home line
  // (homeLineLocationId) ahead of any per-call office, and the daily sweep
  // (services/home-line.js) stamps it. OFF (unset is the kill switch):
  // byte-identical to before. Read at CALL time via homeLineLive(); this
  // entry is for logGateStatus.
  homeLine: process.env.GATE_HOME_LINE === 'true',
  // GATE_PORTAL_MESSAGES: read at CALL time via portalMessagesLive(); this entry is for logGateStatus.
  portalMessages: process.env.GATE_PORTAL_MESSAGES === 'true',
  // GATE_PORTAL_MESSAGES_NIGHT_AI: read at CALL time via portalMessagesNightAiLive(); this entry is for logGateStatus.
  portalMessagesNightAi: process.env.GATE_PORTAL_MESSAGES_NIGHT_AI === 'true',
  // GATE_PORTAL_MESSAGES_DAY_AI: read at CALL time via portalMessagesDayAiLive(); this entry is for logGateStatus.
  portalMessagesDayAi: process.env.GATE_PORTAL_MESSAGES_DAY_AI === 'true',
  // GATE_PORTAL_ANSWER_TEXT: read at CALL time via portalAnswerTextLive(); this entry is for logGateStatus.
  portalAnswerText: process.env.GATE_PORTAL_ANSWER_TEXT === 'true',
  // GATE_PEST_FREQUENCY_CHANGE: read at CALL time via pestFrequencyChangeLive(); this entry is for logGateStatus.
  pestFrequencyChange: process.env.GATE_PEST_FREQUENCY_CHANGE === 'true',
  // GATE_IN_PERSON_CARD: read at CALL time via inPersonCardLive(); this entry is for logGateStatus.
  inPersonCard: process.env.GATE_IN_PERSON_CARD === 'true',
  // GATE_TAP_SAVE_CARD: dark by default (owner ruling 2026-11-02). Gates POST /api/stripe/terminal/save-card-handoff only; a minted token finishes even if the gate is turned off mid-flow.
  tapSaveCard: process.env.GATE_TAP_SAVE_CARD === 'true',

  // Tech open-visit nudge (owner ask 2026-09-28: "just do an afternoon
  // nudge, at 7 pm" — ~1/3 of visits a week sit open past their day because
  // nothing reminds the tech to tap Complete). ON: one 7 PM ET text
  // (services/tech-open-visit-nudge.js, scheduler.js daily cron) to each
  // assignable technician who still has a pending/confirmed/en_route/on_site
  // visit scheduled for today, at most once per technician per ET day. OFF
  // unless exactly 'true', dev AND prod; unset is the kill switch. The
  // service reads process.env directly (strict '==='), so a flip needs no
  // redeploy; this entry is for logGateStatus.
  techOpenVisitNudge: process.env.GATE_TECH_OPEN_VISIT_NUDGE === 'true',

  opsDigestsInApp: gateEnvValue('GATE_OPS_DIGESTS_IN_APP'),

  // Ops digest ingest — routes/ops-digest-ingest.js, POST /api/ops/digest.
  // The external Waves ops crons on the owner's Mac (~/waves-ops/ops-crons,
  // 35 read-only checks) post their FIX:/ACT: findings here so they
  // land as ops_digest bell rows (the Waves Ops lane in Agents → Activity)
  // instead of emails to contact@ (owner ask 2026-09-11). Machine auth via
  // the OPS_DIGEST_INGEST_TOKEN bearer; the route 404s while the token is
  // unset, 409s while GATE_OPS_DIGESTS_IN_APP / GATE_AGENT_ACTIVITY are off,
  // and the caller emails on any non-2xx. Kill switch: unset the token.
  // Presence-only here for logGateStatus; the route reads env at CALL time.
  opsDigestIngest: Boolean(process.env.OPS_DIGEST_INGEST_TOKEN),

  // Closeout money + comms alerts — services/closeout-alerts.js maps three
  // more closeout facts to operator issues: comms failed (completion notice
  // rejected by the provider), invoice pending on an actionable reason
  // (parked manual bill, frozen required mint, expected-<lane>-not-minted),
  // and invoiceDelivery failed / never-sent (receipt with no recipient or
  // exhausted, pay-link text failed, paid-but-no-receipt, payer invoice
  // unsent). Transient, queue-owned, consent-blocked and not_required
  // states stay silent. With the gate on, comms + invoiceDelivery outages
  // also HOLD the closeout_gaps_today floor like the mapped facts do. OFF
  // (default, dev AND prod): the pre-gate five-fact mapping, byte-identical.
  // Read-only, no comms, no bell-policy change. Kill switch: unset. This
  // entry is for logGateStatus; the service reads gateEnvValue at CALL time.
  // EPA label weather review; request-time checks use gateEnvValue.
  labelPipeline: gateEnvValue('GATE_LABEL_PIPELINE'),
  // EPA label application-rate review (Inventory → product). Default off;
  // needs GATE_LABEL_PIPELINE too. Stores approved label directions in
  // products_catalog.label_rate_review only; nothing reads them for a dose
  // yet. Request-time checks use gateEnvValue. Kill switch: unset.
  labelRateReview: gateEnvValue('GATE_LABEL_RATE_REVIEW'),

  // Staff source/version UI and APIs. Default off; every request rechecks.
  controlledStaffDocuments: gateEnvValue('GATE_CONTROLLED_STAFF_DOCUMENTS'),
  // Staff form prefill from the staff record (owner 2026-10-25). Default off; reads at
  // call time via staffDocPrefillLive(). Reads only; sends nothing.
  staffDocPrefill: process.env.GATE_STAFF_DOC_PREFILL === 'true',
  // Review bonus goes to the technician on the review ask the customer acted on
  // (census M8). Default off; reads at call time via reviewBonusAskFirstLive().
  reviewBonusAskFirst: process.env.GATE_REVIEW_BONUS_ASK_FIRST === 'true',
  // Leaderboard callbacks count against the technician whose visit they correct
  // (census M9). Default off; reads at call time via callbackSourceTechLive().
  callbackSourceTech: process.env.GATE_CALLBACK_SOURCE_TECH === 'true',
  // A customer's text during their visit also reaches the visit's technician
  // (census M3). Default off; reads at call time via customerTextToVisitTechLive().
  customerTextToVisitTech: process.env.GATE_CUSTOMER_TEXT_TO_VISIT_TECH === 'true',
  // Shift close review (census H8 + M7, owner 2026-10-25): a forced clock-out ends at the
  // last real activity and is flagged for an admin; the clock-out texts follow the 7 PM
  // nudge routing. This entry is for logGateStatus; the services read shiftCloseReviewLive()
  // at CALL time. Ships DARK: exactly 'true' only. Texts only the owner's own phone.
  shiftCloseReview: process.env.GATE_SHIFT_CLOSE_REVIEW === 'true',
  // Staff guards (census M12 + M6, owner 2026-10-25): an active technician's own phone is a staff
  // sender, and a technician's field tap no longer approves an unreviewed booking. This entry is for
  // logGateStatus; the services read techStaffGuardsLive() at CALL time. Ships DARK: exactly 'true' only.
  techStaffGuards: process.env.GATE_TECH_STAFF_GUARDS === 'true',
  // Tax package W-2 labor (census A8, owner 2026-10-25): the CPA package's time-tracking file keeps
  // non-W-2 technicians only, and w2-payroll.csv lists finalized pay checks. This entry is for
  // logGateStatus; the tax package route reads taxPackageW2LaborLive() at CALL time. Ships DARK:
  // exactly 'true' only.
  taxPackageW2Labor: process.env.GATE_TAX_PACKAGE_W2_LABOR === 'true',
  // P&L and Schedule C wages from pay runs (census M11, owner 2026-10-26): finalized pay checks supply
  // wages and employer payroll taxes; the bank payroll category is left out. This entry is for
  // logGateStatus; pnl-report.js and tax-return-engine.js read pnlPayRunWagesLive() at CALL time.
  // Ships DARK: exactly 'true' only.
  pnlPayRunWages: process.env.GATE_PNL_PAY_RUN_WAGES === 'true',
  // Payroll bank match (owner 2026-10-28, payroll item 8): the bank import ties a bank line to the paycheck or
  // payroll tax payment it paid. This entry is for logGateStatus; bank-import.js reads payrollBankMatchLive()
  // at CALL time. Ships DARK: exactly 'true' only.
  payrollBankMatch: process.env.GATE_PAYROLL_BANK_MATCH === 'true',
  // Tech cost rates (L11a, owner 2026-10-26): job costing charges a visit at its technician's cost card
  // (labor per worked hour, vehicle fixed per worked hour and per mile). This entry is for logGateStatus;
  // job-costing.js and admin-cost-cards.js read techCostRatesLive() at CALL time. Ships DARK: exactly
  // 'true' only.
  techCostRates: process.env.GATE_TECH_COST_RATES === 'true',
  // Tech open time (L11b, owner 2026-10-26): the nightly re-cost after the trip link, the open time report and the
  // bridge row. This entry is for logGateStatus; job-cost-recost.js, open-time routes and admin-dashboard.js read
  // techOpenTimeLive() at CALL time. Ships DARK: exactly 'true' only. Needs GATE_TECH_COST_RATES.
  techOpenTime: process.env.GATE_TECH_OPEN_TIME === 'true',
  // Tech card on file at the visit (owner 2026-11-04, D4 A). This entry is for logGateStatus; routes/admin-invoices.js reads
  // techCardOnFileLive() at CALL time. Ships DARK: exactly 'true' only. Charges money: the owner flips it.
  techCardOnFile: process.env.GATE_TECH_CARD_ON_FILE === 'true',
  // Misting layout designer (step 1, owner 2026-10-26): the staff estimator's Design on map button. This
  // entry is for logGateStatus; admin-pricing-config reads mistingLayoutDesignerLive() at CALL time.
  // Ships DARK: exactly 'true' only.
  mistingLayoutDesigner: process.env.GATE_MISTING_LAYOUT_DESIGNER === 'true',
  // Consultation-link lane ("Book with Adam", scope doc
  // lead-inspection-link-scope.md): the /inspection/:token public page, the
  // buildLeadConsultationLink composer/admin builder, and the recurring-lead
  // new_lead email's booking block all read the same flag. Ships DARK: off
  // unless exactly 'true' — every one of those three surfaces stays inert
  // (route 404s, builder returns { url: null }, email placeholder renders
  // empty) until Adam flips it. This map entry is for logGateStatus only —
  // the canonical CALL-TIME reader is leadInspectionLinkLive() below, same
  // discountStackingLive() convention, so a flip needs no redeploy.
  leadInspectionLink: process.env.GATE_LEAD_INSPECTION_LINK === 'true',
  // "Tech out today": mark a technician absent for a date, redistribute
  // their stops onto another eligible tech at the same promised arrival
  // window, park the rest as ranked dispatch alerts. Sends no customer
  // communication. This entry is for logGateStatus only; consumers
  // (services/tech-out.js, routes/admin-tech-out.js) read gateEnvValue at
  // CALL time.
  techOutRedistribute: gateEnvValue('GATE_TECH_OUT_REDISTRIBUTE'),
  // Tech-out AUTO-MOVE (PR B, on top of the park-only foundation above):
  // takes one open tech_out_overflow alert and tries the canonical rebooker
  // (SmartRebooker.reschedule) at the SAME date + window before leaving it
  // parked for a human. Requires GATE_TECH_OUT_REDISTRIBUTE ON too (checked
  // together by techOutAutoMoveEnabled() in services/tech-out-auto-move.js —
  // the canonical CALL-TIME reader); this entry is for logGateStatus only.
  // Sends no customer communication (see that file's header).
  techOutAutoMove: gateEnvValue('GATE_TECH_OUT_AUTO_MOVE'),
  // Nightly recurring-series top-up: keeps every ongoing recurring plan
  // booked out to RECURRING_TOPUP_HORIZON_DAYS (default 365) instead of
  // relying solely on the completion-time auto-extend (which only fires when
  // a visit is COMPLETED, so a plan left on_site/unclosed can run dry — see
  // services/recurring-series-topup.js). **Ships DARK: off unless exactly
  // `true`** — the canonical CALL-TIME reader is recurringSeriesTopUpLive()
  // below, same discountStackingLive() convention, so a flip needs no
  // redeploy. Off, the nightly cron still runs a SHADOW pass (computes what
  // it would insert, inside a transaction it rolls back, and logs the count
  // only — no writes). This entry is for logGateStatus only.
  recurringSeriesTopUp: process.env.GATE_RECURRING_SERIES_TOPUP === 'true',
  // Commercial suite sizing (PR #4840): a commercial tenant in a
  // multi-tenant building is sized by the SUITE (state food-license seats,
  // else a type default) instead of the whole building, in the admin
  // estimate lookup and the estimator engine. **Ships DARK: off unless
  // exactly `true`**; canonical CALL-TIME reader commercialSuiteSizingLive().
  // Off = byte-identical to before (the building size flows through).
  commercialSuiteSizing: process.env.GATE_COMMERCIAL_SUITE_SIZING === 'true',
  // Condo unit folio (unit-scope ruling #8): a typed Apt/Unit in a stacked
  // condo building resolves the unit's OWN county roll row instead of
  // dropping to the address search. **Ships DARK: off unless exactly
  // `true`**; canonical CALL-TIME reader condoUnitFolioLive(). Off =
  // byte-identical to before.
  condoUnitFolio: process.env.GATE_CONDO_UNIT_FOLIO === 'true',
  // Post-cancel recurring-series reseed (owner ruling 2026-09-24): a
  // single-visit cancel inside a counted plan adds one visit back at the
  // END of the series (services/recurring-series-cancel-reseed.js →
  // routes/admin-schedule.js#reseedRecurringSeriesAfterCancel). Ships DARK:
  // off unless exactly 'true'. Read live per call by
  // cancelReseedsRecurringLive(); this entry is for logGateStatus only.
  cancelReseedsRecurring: process.env.GATE_CANCEL_RESEEDS_RECURRING === 'true',
  // Annual rate review (services/rate-review.js ranking + services/
  // rate-review-apply.js apply): monthly snapshot batch + ops email + admin
  // routes + the nightly apply of SENT notices. Ships DARK: off unless
  // exactly 'true'. Read live per call by rateReviewLive(); this entry is
  // for logGateStatus only. Off = both crons return before any query, the
  // admin routes answer 404, nothing is written, every customer keeps the
  // lower current rate. Kill = unset the var.
  rateReview: process.env.GATE_RATE_REVIEW === 'true',
  // In-term placement for that reseed (owner ruling 2026-09-30): the added
  // visit goes into the widest gap left in the plan year that lost one,
  // falling back to the series end only when no gap fits
  // (recurring-series-cancel-reseed.js#pickInTermReseedDate). Ships DARK;
  // read live per call by cancelReseedInTermLive(); logGateStatus only here.
  cancelReseedInTerm: process.env.GATE_CANCEL_RESEED_IN_TERM === 'true',
  // Public estimate-page consultation offer ("Want us to come look first?",
  // consultation-first lane, owner ruling 2026-09-23): the same
  // /inspection/:token self-booking link the recurring-lead email offers,
  // surfaced on the estimate view too for a strongly-linked recurring-intent
  // lead. Ships DARK: off unless exactly 'true', and requires
  // GATE_LEAD_INSPECTION_LINK on as well (the offer builder checks both).
  // This entry is for logGateStatus only — the canonical CALL-TIME reader is
  // estimateConsultationOfferLive() below, same leadInspectionLinkLive()
  // convention.
  estimateConsultationOffer: process.env.GATE_ESTIMATE_CONSULTATION_OFFER === 'true',
  // "Rather have us come look first?" consultation-offer LINK inside the
  // estimate.engage_gone_quiet follow-up EMAIL (owner ruling 2026-09-26,
  // decision 2 of the estimate-email consultation-offer lane) — a separate
  // gate from the estimate PAGE's own GATE_ESTIMATE_CONSULTATION_OFFER
  // above, since the two surfaces (a page a customer already opened vs an
  // automated send) ship independently. Ships DARK: off unless exactly
  // 'true', and requires GATE_LEAD_INSPECTION_LINK on as well (checked by
  // estimateConsultationLead, the same shared eligibility the page uses).
  // This entry is for logGateStatus only — the canonical CALL-TIME reader is
  // estimateEmailConsultationOfferLive() below, same convention.
  estimateEmailConsultationOffer: process.env.GATE_ESTIMATE_EMAIL_CONSULTATION_OFFER === 'true',
  // Auto-Dispatch shared route model + day clustering (owner-approved
  // 2026-09-26 dispatch-backlog item 3, incident: the 04:10 ET run scored a
  // visit's CURRENT placement with plain haversine while CANDIDATES went
  // through the arrival-route/planning-minutes simulation, then proposed
  // moves the rebooker's own hard window-overlap probe refused — 17 applied,
  // 72 SLOT_TAKEN failures). On: current and candidate placements score on
  // ONE model (calibrated drive + owner planning minutes, the moving visit
  // included), candidates are pre-filtered by the SAME window-overlap
  // predicate the rebooker's writer enforces so a proposed move is one the
  // writer will actually accept, and the density score term is replaced by a
  // same-day-area clustering term (same 10-point weight). **Ships DARK: off
  // unless exactly `true`/`1`/`on`**, canonical CALL-TIME reader
  // autoDispatchSharedModelLive() below — off is today's auto-dispatch
  // scoring/candidate/apply behavior, byte for byte. Kill switch: unset
  // GATE_AUTO_DISPATCH_SHARED_MODEL.
  autoDispatchSharedModel: gateEnvValue('GATE_AUTO_DISPATCH_SHARED_MODEL'),

  // FLEXIBLE-TIER day moves for existing recurring visits (owner-approved
  // 2026-09-25/26, capacity-picker-scope-20260925.md §11: "this is costing
  // us the most money"). Runs INSIDE the auto-dispatch pass, in place of the
  // ROUTE-TIERS days-out ladder (mutually exclusive — this gate wins if both
  // are somehow on): every Flexible-tier visit (a series' 2nd+ occurrence —
  // eligibility.js's existing recurring-child-only checks already exclude a
  // series' first visit and one-time/first-time customers, the Fixed tier)
  // may re-time SAME DAY or move up to ±5 days (±6 for a 2-month plan, ±7 for
  // 3 months or longer, flex-tier.js flexRadiusDaysFor), clamped so it can never
  // cross the series' adjacent occurrence (COALESCE(
  // date_exception_cadence_date, scheduled_date) among the parent's
  // children — auto-dispatch/flex-tier.js's loadSeriesNeighbors), until 73
  // hours before the visit (tighter than route-tiers' own 72.25h reminder-
  // claimable band, so it fully covers it) — the 72-hour reminder itself
  // still carries the FINAL window (appointment-reminders.js reads the
  // synced row at send time; the scheduled_services_sync_reminder DB
  // trigger keeps it in lockstep with every scheduled_date/window_start
  // write, auto-dispatch's included). Still no customer comms — apply.js's
  // rebooker call is unchanged. **Ships DARK: off unless exactly
  // `1`/`true`/`on`**, read at CALL time via gateEnvValue (same rationale as
  // GATE_ROUTE_TIERS — it moves the dates auto-dispatch may write, so the
  // flip is a deliberate act in every environment, never an ambient dev
  // default). OFF = whatever GATE_ROUTE_TIERS/legacy-lock behavior applies,
  // byte for byte. Kill switch: unset GATE_AUTO_DISPATCH_FLEX_TIER.
  autoDispatchFlexTier: gateEnvValue('GATE_AUTO_DISPATCH_FLEX_TIER'),

  // Amazon "Delivered" email → auto-restock (server/services/purchase-receipts).
  // Ships DARK: off unless set (gateEnvValue), read at call time by both the
  // post-email-sync hook and the ~15-minute scheduler sweep — a flip needs no
  // redeploy. Also requires PURCHASE_RECEIPT_SINCE (an ISO timestamp WITH an
  // explicit offset, read by gateEnvTimestamp) set, independently of this
  // gate, or the lane does nothing (see sweep.js).
  purchaseReceiptRestock: gateEnvValue('GATE_PURCHASE_RECEIPT_RESTOCK'),
  // Fast Complete for pest re-services (PR C): the tech portal opens a
  // one-screen completion sheet for pest_re_service (free callback) visits
  // instead of the full ServiceRecapModal. Read once at load and mirrored
  // onto the schedule payload as `reserviceFastCompleteEnabled` per service
  // (server/routes/admin-schedule.js, same pattern as `inspectionCredit`
  // below) — so TechHomePage learns the gate state from the job payload it
  // already fetches, no new endpoint. **Ships DARK: off unless exactly
  // `true`.** Off = the tech portal routes pest re-services to
  // ServiceRecapModal exactly as before. Kill switch: unset
  // GATE_RESERVICE_FAST_COMPLETE.
  reserviceFastComplete: process.env.GATE_RESERVICE_FAST_COMPLETE === 'true',
  // Fast Complete customer text (dark follow-up to the gate above; scope
  // decision 5): with it on, the one-screen sheet asks the server for ONE fixed
  // re-service text (customerRecapMode 'reservice_fixed') instead of pinning
  // sendCompletionSms / requestReview / includePayLink to false. The server
  // builds the text from the saved address, areas and product targets/methods
  // (services/reservice-fixed-recap.js: never AI, never signed, no review ask
  // or pay link) and sends it through its normal consent-checked path; no
  // customer wording lives in the client. Rides the schedule payload per
  // service as `fastCompleteRecapEnabled` (server/routes/admin-schedule.js),
  // the same pattern as `reserviceFastCompleteEnabled`, and is honored
  // server-side only while BOTH gates are on and the visit is a pest
  // re-service. **Ships DARK: off unless exactly `true`.** Off = the sheet's
  // body is byte-identical to today's (three false flags, no customer text).
  // Kill switch: unset GATE_FAST_COMPLETE_RECAP.
  fastCompleteRecap: process.env.GATE_FAST_COMPLETE_RECAP === 'true',
  // Waves blog post on the service report (owner "ok go" 2026-10-01).
  // Ships DARK in every environment. This entry is for logGateStatus only:
  // admin-dispatch.js, complete-scheduled-service.js and report-data.js
  // read GATE_REPORT_BLOG_POST at call time via reportBlogPostLive().
  reportBlogPost: process.env.GATE_REPORT_BLOG_POST === 'true',
  // Service report Ask Waves AI answers (owner 2026-10-05). Ships DARK.
  // report-ask-ai.js reads GATE_REPORT_ASK_AI at call time via
  // reportAskAiLive(); this entry is for logGateStatus only.
  reportAskAi: process.env.GATE_REPORT_ASK_AI === 'true',
  // Service report plan + upcoming visits merged, per-visit Reschedule
  // (owner 2026-10-06). Ships DARK. report-data.js reads
  // GATE_REPORT_PLAN_RESCHEDULE at call time via reportPlanRescheduleLive();
  // this entry is for logGateStatus only.
  reportPlanReschedule: process.env.GATE_REPORT_PLAN_RESCHEDULE === 'true',
  // Lawn report clarity (owner 2026-10-08): amount-only watering when no sprinkler
  // setup is on file, and one lawn visit on a lawn report's plan card. Ships DARK.
  // Read at call time via lawnReportClarityLive(); this entry is for logGateStatus only.
  lawnReportClarity: process.env.GATE_LAWN_REPORT_CLARITY === 'true',
  // GATE_BLOG_SEARCH_SUGGEST — a search no post covers suggested as a new
  // post for the autonomous blog queue; read at call time via
  // blogSearchSuggestLive().
  blogSearchSuggest: process.env.GATE_BLOG_SEARCH_SUGGEST === 'true',

  // Inventory agent (server/services/purchase-receipts/inventory-agent.js):
  // an LLM-backed resolver for a purchase-receipt line the deterministic
  // classifier held as unmatched/needs_size/size_mismatch — every proposal
  // it makes is checked by deterministic code before anything is written
  // (see the module header). Ships DARK: off unless set (gateEnvValue),
  // read at call time by receipt-processor.js's hand-off and by the
  // scheduler's post-sweep run — a flip needs no redeploy. Gate off leaves
  // GATE_PURCHASE_RECEIPT_RESTOCK's behavior byte-for-byte unchanged: those
  // three statuses stay held for a person exactly as before this lane.
  inventoryAgent: gateEnvValue('GATE_INVENTORY_AGENT'),

  // Confirm-time whole-route capacity re-check for self-serve bookings
  // (owner-approved 2026-09-26 dispatch backlog). Under GATE_SCHEDULING_CAPACITY,
  // the OFFER (find-time.js's findCapacitySlots, packed from arrival-route.js's
  // whole-route arrival simulation) already certifies a slot against the
  // technician's complete route and owner planning minutes, but createSelfBooking's
  // commit-time re-check only re-ran the overlap predicate (findConflictingVisits) —
  // another booking landing on the same tech-day between offer and confirm (a
  // late arrival, a day pushed over capacity) could make the route infeasible
  // without ever overlapping this exact window, and the commit still succeeded.
  // This entry is for logGateStatus only — the canonical CALL-TIME reader is
  // bookCapacityCommitLive() below. **Ships DARK: off unless exactly `true`/`1`/`on`**;
  // requires GATE_SCHEDULING_CAPACITY on too (checked together at the call site).
  // Kill switch: unset GATE_BOOK_CAPACITY_COMMIT — createSelfBooking's commit
  // gate goes back to the overlap-only re-check, byte for byte.
  bookCapacityCommit: gateEnvValue('GATE_BOOK_CAPACITY_COMMIT'),

  // Self-serve arrival grace for ONLINE BOOKING (owner-approved 2026-09-29;
  // see the header doc line for GATE_BOOK_ARRIVAL_GRACE and the estimate
  // picker's SELF_SERVE_ARRIVAL_GRACE_MINUTES it reuses). Entry is for
  // logGateStatus only — the canonical CALL-TIME reader is
  // bookArrivalGraceLive() below. **Ships DARK.** Also requires
  // GATE_BOOK_CAPACITY_COMMIT + GATE_SCHEDULING_CAPACITY (the call sites
  // check bookInsertionOffersLive() too): grace is judged by the whole-route
  // arrival simulation, which only exists under capacity mode, and the
  // commit needs createSelfBooking's verifyArrivalCapacity to enforce it.
  bookArrivalGrace: gateEnvValue('GATE_BOOK_ARRIVAL_GRACE'),

  // Tech-aware CONFIRM-side conflict checks for a second field technician
  // (owner-approved 2026-09-29). The offer side (booking.js's occupancy mirror)
  // already keeps only rows that are unassigned or on the slot's own technician
  // when GATE_SCHEDULING_CAPACITY is on; the confirm-side probes
  // (occupancy.js findConflictingVisits, /book's zone overlap check) were
  // tech-blind by design for the one-technician era, so a slot offered on
  // technician B's day was refused at confirm because technician A had an
  // overlapping or nearby stop. On (owner 2026-10-30: in hour mode too, no
  // longer needs capacity mode), the self-serve commits that pass a technicianId
  // scope their conflict rows to that technician plus unassigned rows, and the
  // /book and estimate offers scope the same way, so two technicians can book
  // the same hour. **Ships DARK: off unless exactly `true`/`1`/`on`**. This
  // entry is for logGateStatus only — the canonical CALL-TIME reader is
  // multiTechConfirmLive() below. Kill switch: unset GATE_MULTI_TECH_CONFIRM —
  // every confirm-side probe goes back to tech-blind, byte for byte.
  multiTechConfirm: gateEnvValue('GATE_MULTI_TECH_CONFIRM'),

  // Work days per technician (owner 2026-10-25). Ships DARK: exactly 'true'.
  // Registered for logGateStatus only; consumers read techWorkDaysLive() at
  // CALL time. Kill switch: unset - work_days is ignored everywhere.
  techWorkDays: process.env.GATE_TECH_WORK_DAYS === 'true',

  // Shift hours per technician (owner 2026-11-19, page item D4). Ships DARK:
  // exactly 'true'. Registered for logGateStatus only; consumers read
  // techShiftHoursLive() at CALL time. Kill switch: unset - the hours are ignored.
  techShiftHours: process.env.GATE_TECH_SHIFT_HOURS === 'true',

  // Job type from the service catalog (owner 2026-10-25). Ships DARK: exactly 'true'.
  // Registered for logGateStatus only; consumers read techJobTypeChecksLive() at
  // CALL time. Kill switch: unset - capability checks classify by visit name only.
  techJobTypeChecks: process.env.GATE_TECH_JOB_TYPE_CHECKS === 'true',

  // Second technician census lows L1 + L3 (owner 2026-10-25). Ships DARK: exactly 'true'.
  // Registered for logGateStatus only; consumers read secondTechLowsLive() at
  // CALL time. Kill switch: unset - dashboard utilization and the IB name picks stay as before.
  secondTechLows: process.env.GATE_SECOND_TECH_LOWS === 'true',

  // Admin alert catalog watch (owner 2026-10-29). Registered for logGateStatus only; NotificationService.create reads
  // alertCatalogMode() at CALL time. 'watch' records muted alerts, no refusal. Kill switch: unset.
  alertCatalog: String(process.env.GATE_ALERT_CATALOG || '').trim().toLowerCase() === 'watch',

  // Promise record evidence (owner 2026-10-29). Registered for logGateStatus only; consumers read
  // promiseRecordEvidenceMode() at CALL time. 'shadow' records, 'true' applies. Kill switch: unset.
  promiseRecordEvidence: ['shadow', 'true'].includes(String(process.env.GATE_PROMISE_RECORD_EVIDENCE || '').trim().toLowerCase()),

  // Service-line map (owner 2026-10-25): 'shadow' records, 'live' (build 4) records and picks.
  // Registered for logGateStatus only; consumers read serviceLineMapMode() at CALL time. Kill switch: unset.
  serviceLineMapShadow: String(process.env.GATE_SERVICE_LINE_MAP || '').trim().toLowerCase() === 'shadow',
  serviceLineMapLive: String(process.env.GATE_SERVICE_LINE_MAP || '').trim().toLowerCase() === 'live',

  // Unassigned-visit guard (owner 2026-10-25). Ships DARK: exactly 'true'. Registered for
  // logGateStatus only; consumers read unassignedVisitGuardLive() at CALL time. Kill switch: unset.
  unassignedVisitGuard: process.env.GATE_UNASSIGNED_VISIT_GUARD === 'true',

  // Territories by ZIP (owner 2026-10-30): the territory owner leads a pest / termite line in the
  // service-line map. Registered for logGateStatus only; consumers read territoryRoutingLive() at
  // CALL time. Kill switch: unset.
  territoryRouting: process.env.GATE_TERRITORY_ROUTING === 'true',

  // Territories by ZIP, build 7 (owner 2026-10-30): the night run gives an unassigned pest /
  // termite visit only to its ZIP's territory technician. Registered for logGateStatus only;
  // consumers read territoryNightRunLive() at CALL time. Kill switch: unset.
  territoryNightRun: process.env.GATE_TERRITORY_NIGHT_RUN === 'true',

  // Anonymous, cookie-free blog read-depth beacon (owner-approved 2026-09-27,
  // "E2: cookie-free read-depth counts"). Ships DARK: off unless exactly
  // 'true'. The route reads this via isEnabled('blogReadDepth') at request
  // time — same convention as payerStatements/lawnAssessmentMagnet above —
  // so the dark 404 is checked on every request, before the route's own
  // rate limiter (see server/routes/public-blog-read-depth.js).
  blogReadDepth: process.env.GATE_BLOG_READ_DEPTH === 'true',

  // Invoice follow-up ladder through Day 90 (dunning unification, owner
  // rulings 2026-09-27). Ships DARK: off unless exactly 'true'. This entry is
  // for logGateStatus only: services/invoice-followups.js reads
  // GATE_DUNNING_LADDER_90 at call time.
  dunningLadder90: process.env.GATE_DUNNING_LADDER_90 === 'true',

  // Waves Pest Insider auto-send. Ships DARK: off unless exactly 'true'.
  // For logGateStatus only; pestInsiderAutoSendLive() reads
  // GATE_PEST_INSIDER_AUTO_SEND at call time.
  pestInsiderAutoSend: process.env.GATE_PEST_INSIDER_AUTO_SEND === 'true',

  // Weekly newsletter sends itself after its checks (owner 2026-10-30,
  // option A). Ships DARK: off unless exactly 'true'. This entry is for
  // logGateStatus only; newsletterAutoSendLive() is read at call time by
  // services/newsletter-proof.js, newsletter-sunset.js and the History stop
  // route. Kill = unset: the issue waits for an APPROVED reply again.
  newsletterAutoSend: process.env.GATE_NEWSLETTER_AUTO_SEND === 'true',

  // Orphan-invoice adoption sweep (dunning unification, PR 3b): invoices sent
  // outside the direct-send path never got an invoice_followup_sequences row.
  // Ships DARK: off unless exactly 'true'. The sweep never adopts an invoice
  // the retired legacy checker ever contacted. This
  // entry is for logGateStatus only: services/invoice-followups.js reads
  // GATE_DUNNING_ADOPT_ORPHANS at call time inside runPending().
  dunningAdoptOrphans: process.env.GATE_DUNNING_ADOPT_ORPHANS === 'true',

  // Pre-visit balance reminder window widens from 3 to 5 days before the
  // visit (dunning unification, owner ruling 2026-09-27, decision 6) — ahead
  // of the 72-hour appointment reminder. Ships DARK: off unless exactly
  // 'true'. This entry is for logGateStatus only:
  // services/previsit-balance-reminder.js's leadDays() reads
  // GATE_PREVISIT_BALANCE_5DAY at call time.
  previsitBalance5Day: process.env.GATE_PREVISIT_BALANCE_5DAY === 'true',

  // /book "Can't find a time?" block (owner 2026-09-29): a text-our-team link
  // plus a preferred day/time request form that files an internal lead + one
  // admin bell. Ships DARK in every environment; sends nothing to a customer.
  // This entry is for logGateStatus only: the route and GET /booking/config
  // read GATE_BOOK_PREFERRED_TIME at call time via bookPreferredTimeLive().
  bookPreferredTime: process.env.GATE_BOOK_PREFERRED_TIME === 'true',

  // Lawn watering text (owner 2026-09-30): a separate SMS after the lawn
  // completion text carrying the frozen watering instruction. Ships DARK in
  // every environment. This entry is for logGateStatus only:
  // complete-scheduled-service.js reads GATE_LAWN_WATERING_SMS at call time
  // via lawnWateringSmsLive().
  lawnWateringSms: process.env.GATE_LAWN_WATERING_SMS === 'true',

  // Lawn watering text for every product combination (owner 2026-10-22).
  // Ships DARK. This entry is for logGateStatus only: report-data.js and
  // lawn-watering-sms.js read GATE_LAWN_WATERING_EVERY_VISIT at call time via
  // lawnWateringEveryVisitLive().
  lawnWateringEveryVisit: process.env.GATE_LAWN_WATERING_EVERY_VISIT === 'true',

  // Fast Complete report flow (owner "ok go" 2026-10-01): pest re-services
  // and regular untyped pest visits complete on the one-screen sheet with the
  // AI report read before it goes. Ships DARK in every environment. This
  // entry is for logGateStatus only: admin-schedule.js and admin-dispatch.js
  // read GATE_FAST_COMPLETE_REPORT at call time via fastCompleteReportLive().
  fastCompleteReport: process.env.GATE_FAST_COMPLETE_REPORT === 'true',

  // Tree & Shrub tech findings in customer copy (owner 2026-10-02). Ships DARK
  // in every environment. This entry is for logGateStatus only: the completion
  // freeze, the T&S report builders and the report-writer prompt read
  // GATE_TS_TECH_FINDINGS_COPY at call time via tsTechFindingsCopyLive().
  tsTechFindingsCopy: process.env.GATE_TS_TECH_FINDINGS_COPY === 'true',

  // Tree & Shrub seasonal watch list (owner DRAFT 2026-10-01). Ships DARK in
  // every environment. This entry is for logGateStatus only: the photo read,
  // the fast-context answer and the completion freeze read GATE_TS_WATCH_LIST
  // at call time via tsWatchListLive().
  tsWatchList: process.env.GATE_TS_WATCH_LIST === 'true',
  // Tree & Shrub program overview (owner 2026-10-26). Boot-log entry only: the outline routes, the composer's
  // Estimates entry and tree-shrub-service-outline.js read GATE_TS_OUTLINE at call time via tsOutlineLive().
  tsOutline: process.env.GATE_TS_OUTLINE === 'true',
  // Pest Control program overview (owner 2026-10-26). Boot-log entry only: the outline routes, the composer's
  // Estimates entry and pest-service-outline.js read GATE_PEST_OUTLINE at call time via pestOutlineLive().
  pestOutline: process.env.GATE_PEST_OUTLINE === 'true',
  // Mosquito program overview (owner 2026-10-26). Boot-log entry only: the outline routes, the composer's
  // Estimates entry and mosquito-service-outline.js read GATE_MOSQUITO_OUTLINE at call time via mosquitoOutlineLive().
  mosquitoOutline: process.env.GATE_MOSQUITO_OUTLINE === 'true',
  // Tree & Shrub lighting-aware color (owner 2026-10-23). Boot-log entry only:
  // every caller reads GATE_TS_LIGHTING at call time via tsLightingLive().
  tsLighting: process.env.GATE_TS_LIGHTING === 'true',

  // Tree & Shrub live-insect check (owner 2026-10-05). Ships DARK in every
  // environment. This entry is for logGateStatus only: the fast-context answer
  // and the completion freeze read GATE_TS_PEST_CHECK at call time via
  // tsPestCheckLive().
  tsPestCheck: process.env.GATE_TS_PEST_CHECK === 'true',

  // Tree & Shrub report "From your technician" paragraph (proposed 2026-10-05, owner go-ahead pending): one
  // model call at completion, frozen, printed on the T&S report. Ships DARK in
  // every environment. This entry is for logGateStatus only: the completion
  // step and the report build read GATE_TS_TECH_PARAGRAPH at call time via
  // tsTechParagraphLive().
  tsTechParagraph: process.env.GATE_TS_TECH_PARAGRAPH === 'true',
  // Re-service asks (owner 2026-11-02, step S1 of the consolidated re-service
  // report): the customer's own words about the problem behind a re-service.
  // Ships DARK in every environment. This entry is for logGateStatus only:
  // admin-dispatch.js and completion-comms-context.js read GATE_RESERVICE_ASKS
  // at call time via reserviceAsksLive().
  reserviceAsks: process.env.GATE_RESERVICE_ASKS === 'true',
  // Lawn Fast Complete (lawn report rebuild, PR-C1): the one-screen completion
  // sheet for a regular recurring lawn program visit. Ships DARK in every
  // environment. This entry is for logGateStatus only: admin-dispatch.js,
  // admin-schedule.js and complete-scheduled-service.js read GATE_LAWN_FAST_COMPLETE
  // at call time via lawnFastCompleteLive().
  lawnFastComplete: process.env.GATE_LAWN_FAST_COMPLETE === 'true',
  // GATE_NOTE_BOX_PHOTOS — photos in the notes box; read through
  // noteBoxPhotosLive().
  noteBoxPhotos: process.env.GATE_NOTE_BOX_PHOTOS === 'true',
  // GATE_LANE_VOICE_FILL — a specialty visit's record filled from the note;
  // read through laneVoiceFillLive().
  laneVoiceFill: process.env.GATE_LANE_VOICE_FILL === 'true',
  // GATE_TYPED_VOICE_FILL — a typed visit's findings filled from the note;
  // read through typedVoiceFillLive().
  typedVoiceFill: process.env.GATE_TYPED_VOICE_FILL === 'true',

  // Fast Complete voice fill (owner 2026-10-02, D1-D3 approved): the server half
  // of "tell me what you did" on the Fast Complete sheets, pest re-service
  // first. Ships DARK in every environment. This entry is for logGateStatus
  // only: admin-dispatch.js reads GATE_FAST_COMPLETE_VOICE_FILL at call time via
  // fastCompleteVoiceFillLive().
  fastCompleteVoiceFill: process.env.GATE_FAST_COMPLETE_VOICE_FILL === 'true',
  // GATE_FAST_COMPLETE_INVOICED_VISITS — admin Dispatch opens a visit already
  // invoiced or returning from the payment flow in its Fast Complete sheet,
  // which then posts the full form's own invoiceAlreadySent field. Read through
  // fastCompleteInvoicedVisitsLive().
  fastCompleteInvoicedVisits: process.env.GATE_FAST_COMPLETE_INVOICED_VISITS === 'true',

  // Lawn visit assessment name referee (owner ruling 2026-09-29): this entry
  // is for logGateStatus only; lawn-visit-assessment.js reads
  // GATE_LAWN_ASSESSMENT_REFEREE at call time via lawnAssessmentRefereeLive().
  lawnAssessmentReferee: process.env.GATE_LAWN_ASSESSMENT_REFEREE === 'true',

  // Billing email details (owner-approved 2026-09-29 audit of email_messages):
  // the invoice / receipt / payment-failed / estimate follow-up emails carry
  // the service, service date, payment method, full street address, card
  // label, attempt date and the retry date the ladder armed. Ships DARK:
  // off unless exactly 'true'. This entry is for logGateStatus only: every
  // sender reads GATE_BILLING_EMAIL_DETAILS at call time via
  // billingEmailDetailsLive().
  billingEmailDetails: process.env.GATE_BILLING_EMAIL_DETAILS === 'true',

  // The 2-hour estimate_sent email's stops (owner 2026-11-21). Ships DARK: exactly 'true'. Named risk: a wrong stop ends an
  // enrollment for good, so this is the off switch. This entry is for logGateStatus only: automation-runner.js reads
  // GATE_ESTIMATE_TWO_HOUR_EMAIL_STOPS at call time via estimateTwoHourEmailStopsLive(). Kill switch: unset.
  estimateTwoHourEmailStops: process.env.GATE_ESTIMATE_TWO_HOUR_EMAIL_STOPS === 'true',

  // The new_lead drip's steps 1 and 2 (owner 2026-11-24). Ships DARK: exactly 'true'. It emails customers. This entry is for
  // logGateStatus only: automation-runner.js reads GATE_NEW_LEAD_DRIP_STEPS at call time via newLeadDripStepsLive(). Kill switch: unset.
  newLeadDripSteps: process.env.GATE_NEW_LEAD_DRIP_STEPS === 'true',

  // Extended new_lead drip: Email Steps 3 (Day 10) & 4 (Day 21) + phone-only residential SMS Days 2 & 5 (owner 2026-11-27).
  // Ships 100% DARK: strict 'true'. Read at call time via newLeadDripExtendedLive(). Kill switch: unset.
  newLeadDripExtended: process.env.GATE_NEW_LEAD_DRIP_EXTENDED === 'true',

  // The engagement engine's follow-up emails: the reply pause counts only messages since the estimate was made, for a person who has been sent no other
  // estimate (owner 2026-11-21; the text stages, the deferred text replay and the payment-step follow-up keep 14 days). Ships DARK:
  // exactly 'true'. This entry is for logGateStatus only: estimate-follow-up.js reads
  // GATE_ESTIMATE_REPLY_PAUSE_SINCE_ESTIMATE at call time via estimateReplyPauseSinceEstimateLive(). Kill switch: unset.
  estimateReplyPauseSinceEstimate: process.env.GATE_ESTIMATE_REPLY_PAUSE_SINCE_ESTIMATE === 'true',

  // Monthly billing catch-up (owner 2026-11-06, O1): a lost 8:00 dues run is
  // billed by the 10:29 / 14:29 ET catch-up ticks. Charges cards; ships DARK.
  // This entry is for logGateStatus only: billing-monthly-catchup.js reads
  // GATE_BILLING_MONTHLY_CATCHUP at call time via billingMonthlyCatchupLive().
  billingMonthlyCatchup: process.env.GATE_BILLING_MONTHLY_CATCHUP === 'true',

  // Call-address on-file assist (owner-approved review items 3 and 4,
  // 2026-09-30): the caller's on-file address rescues a spoken one when the
  // HOUSE NUMBER matches — the on-file street joins street recovery as an
  // extra candidate (a misheard street), and the on-file city + ZIP join a
  // street-only lookup (Google resolving "7417 Monteverdi" to New Jersey).
  // Also reads a non-FL result on a street-only request as missing_component,
  // not out_of_service_area. Ships DARK: off unless exactly 'true'. This entry
  // is for logGateStatus only: services/address-validation/onfile-assist.js
  // reads GATE_CALL_ADDRESS_ONFILE_ASSIST at call time via
  // callAddressOnFileAssistLive().
  callAddressOnFileAssist: process.env.GATE_CALL_ADDRESS_ONFILE_ASSIST === 'true',
  // Call-address route-spelling retry. A caller who says a numbered state, US
  // or county route with the direction FIRST ("14360 East State Road 64")
  // can get a Google verdict for a different premise, and street recovery
  // then gives up on a long candidate list. On, recovery first asks Google
  // once more with the route in its canonical order ("14360 SR 64 E") and
  // adopts that single verdict when it confirms the spoken house number on
  // the same route (read-back card, as for any recovered street). Ships
  // DARK: off unless exactly 'true'. This entry is for logGateStatus only:
  // services/address-validation/recovery.js reads
  // GATE_CALL_ROUTE_SPELLING_RETRY at call time via
  // callRouteSpellingRetryLive().
  callRouteSpellingRetry: process.env.GATE_CALL_ROUTE_SPELLING_RETRY === 'true',

  // Lawn report watering instruction (lawn report rebuild P2): the frozen
  // per-product watering rules drive the aftercare writer, the banner payload
  // and the weekly-plan not-before overlay. Ships DARK. This entry is for
  // logGateStatus only: report-data.js reads GATE_LAWN_WATERING_RULE at call
  // time via lawnWateringRuleLive().
  lawnWateringRule: gateEnvValue('GATE_LAWN_WATERING_RULE'),

  // Lawn watering banner forecast + observed-rain close-out (lawn report
  // rebuild P30). Ships DARK. This entry is for logGateStatus only: the write
  // gate and report-data.js read GATE_LAWN_WATERING_FORECAST at call time via
  // lawnWateringForecastLive().
  lawnWateringForecast: gateEnvValue('GATE_LAWN_WATERING_FORECAST'),

  // Lawn watering forecast from two sources, in the watering text (owner
  // 2026-10-22). Ships DARK. This entry is for logGateStatus only: the write
  // gate and lawn-watering-sms.js read GATE_LAWN_WATERING_TEXT_FORECAST at call
  // time via lawnWateringTextForecastLive().
  lawnWateringTextForecast: gateEnvValue('GATE_LAWN_WATERING_TEXT_FORECAST'),

  // Mark accepted sends the FDACS-13692 consumer notice (owner 2026-10-26). Ships DARK.
  // This entry is for logGateStatus only: estimate-consumer-notice.js reads
  // GATE_MANUAL_ACCEPT_CONSUMER_NOTICE_SEND at call time via manualAcceptConsumerNoticeSendLive().
  manualAcceptConsumerNoticeSend: gateEnvValue('GATE_MANUAL_ACCEPT_CONSUMER_NOTICE_SEND'),

  // Daily catch-up for that send. Ships DARK. This entry is for logGateStatus only: estimate-consumer-notice.js reads
  // GATE_MANUAL_ACCEPT_CONSUMER_NOTICE_RECONCILE at call time via manualAcceptConsumerNoticeReconcileLive().
  manualAcceptConsumerNoticeReconcile: gateEnvValue('GATE_MANUAL_ACCEPT_CONSUMER_NOTICE_RECONCILE'),

  // GATE_LAWN_COVERAGE_HIDE_DEFAULT_ZONES (owner 2026-10-06): a lawn report whose
  // coverage zones were only the schematic defaults at completion (verdict frozen
  // then, structured_notes.lawnCoverageVerdict) shows no Lawn Coverage section.
  // Ships DARK. This entry is for logGateStatus only: report-data.js and the lawn
  // write gate read it at call time via lawnCoverageHideDefaultZonesLive().
  lawnCoverageHideDefaultZones: gateEnvValue('GATE_LAWN_COVERAGE_HIDE_DEFAULT_ZONES'),
  // GATE_LAWN_PROGRAM_DETAIL (owner 2026-10-06): under the v13 month sentence,
  // the month's "Why now" line. Ships DARK. This entry is for logGateStatus only:
  // lawn-report-v2.js reads it at call time via lawnProgramDetailLive().
  lawnProgramDetail: process.env.GATE_LAWN_PROGRAM_DETAIL === 'true',

  // Lawn report treatment memory (lawn report rebuild P12): the per-assessment
  // frozen "what we applied / what we said we would watch" entry in
  // structured_notes.lawnVisitMemory and the reportV2.sinceLast payload built
  // from the prior visit's entry. Ships DARK. This entry is for logGateStatus
  // only: report-data.js reads GATE_LAWN_VISIT_MEMORY at call time via
  // lawnVisitMemoryLive().
  lawnVisitMemory: gateEnvValue('GATE_LAWN_VISIT_MEMORY'),

  // Lawn rainfast breach watch (lawn report rebuild P31): measured rain of at
  // least 0.25 inch inside a product's stated rainfast interval records one
  // retreat-check on the frozen visit memory and adds one fixed Watching
  // sentence on the live view. Ships DARK. Needs GATE_LAWN_VISIT_MEMORY. This
  // entry is for logGateStatus only: report-data.js reads GATE_LAWN_RAINFAST_WATCH
  // at call time via lawnRainfastWatchLive().
  lawnRainfastWatch: gateEnvValue('GATE_LAWN_RAINFAST_WATCH'),

  // Lawn paired-photo recheck (lawn report rebuild P19b, owner ruling 2026-09-29
  // round 3b): one model read of last visit's and today's SAME-SPOT overview
  // photos as pairs, written once onto the frozen visit memory's watched topics
  // (check.recheck, source 'photo_pair'). Ships DARK. Needs GATE_LAWN_VISIT_MEMORY
  // AND GATE_LAWN_PROPERTY_HISTORY too. This entry is for logGateStatus only: the
  // job reads GATE_LAWN_PAIRED_RECHECK at call time via lawnPairedRecheckLive().
  lawnPairedRecheck: gateEnvValue('GATE_LAWN_PAIRED_RECHECK'),

  // Prospect lawn report "why we think so" (fixed evidence copy per finding and
  // a photo-basis line on the public lawn-diagnostic payload). Ships DARK. This
  // entry is for logGateStatus only: the route reads
  // GATE_LAWN_DIAGNOSTIC_EVIDENCE at call time via lawnDiagnosticEvidenceLive().
  lawnDiagnosticEvidence: gateEnvValue('GATE_LAWN_DIAGNOSTIC_EVIDENCE'),
  // Lawn visit photo shot list (lawn report rebuild P18): eight named shots, cap
  // 8, soft 4-photo minimum, zone-weighted legacy merge, front-first hero. Ships
  // DARK. This entry is for logGateStatus only: the lawn assessment route and
  // report-data.js read GATE_LAWN_SHOT_LIST at call time via gateEnvValue().
  lawnShotList: gateEnvValue('GATE_LAWN_SHOT_LIST'),
  // Lawn report "From your technician" paragraph (owner 2026-10-05): one model
  // call at completion, frozen, rendered under "What we applied today". Ships
  // DARK. This entry is for logGateStatus only: the completion gate and the
  // report build read GATE_LAWN_TECH_PARAGRAPH at call time via
  // lawnTechParagraphLive().
  lawnTechParagraph: gateEnvValue('GATE_LAWN_TECH_PARAGRAPH'),
  // Lawn report Visit Summary written from the visit's facts (PROTOTYPE ONLY,
  // GATE_LAWN_VISIT_SUMMARY_V2). Ships DARK. This entry is for logGateStatus
  // only: the completion gate and the report build read the variable at call
  // time via lawnVisitSummaryV2Live().
  lawnVisitSummaryV2: process.env.GATE_LAWN_VISIT_SUMMARY_V2 === 'true',
  // Lawn report copy fixes (owner 2026-10-08/09): six customer-copy defects on the
  // lawn report. Ships DARK. This entry is for logGateStatus only: the report
  // build, the completion freeze and the PDF key read GATE_LAWN_REPORT_COPY_FIXES
  // at call time via lawnReportCopyFixesLive().
  lawnReportCopyFixes: process.env.GATE_LAWN_REPORT_COPY_FIXES === 'true',
  // Lawn report layout (owner 2026-10-08/09): the web report reorder and trim. Ships
  // DARK. This entry is for logGateStatus only: the report payload reads
  // GATE_LAWN_REPORT_LAYOUT at call time via lawnReportLayoutLive().
  lawnReportLayout: process.env.GATE_LAWN_REPORT_LAYOUT === 'true',
  // Lawn report polish (owner 2026-10-09): the Water card's third state, one label line per
  // product card, the status card's keep-off line. Ships DARK. This entry is for logGateStatus
  // only: the report build and the completion freeze read GATE_LAWN_REPORT_POLISH at call time
  // via lawnReportPolishLive().
  lawnReportPolish: process.env.GATE_LAWN_REPORT_POLISH === 'true',
  // Lawn report stage 1 fixes (owner 2026-10-09): five small fixes to one real lawn report (damage finding names the
  // pest, a second "What to expect" line, no irrigation tip beside a schedule on file, the applied card not repeated,
  // no email or phone in the web hero). Ships DARK. This entry is for logGateStatus only: the report build, the
  // payload and the PDF key read GATE_LAWN_REPORT_STAGE1_FIXES at call time via lawnReportStage1FixesLive().
  lawnReportStage1Fixes: process.env.GATE_LAWN_REPORT_STAGE1_FIXES === 'true',
  // GATE_LAWN_WATER_RAIN (owner 2026-10-09): the lawn report's rain card. Ships DARK. This entry is for
  // logGateStatus only: the freeze and the report read it at call time via lawnWaterRainLive().
  lawnWaterRain: process.env.GATE_LAWN_WATER_RAIN === 'true',
  // GATE_LAWN_WATER_IN_RAIN (owner 2026-10-09): rain since the visit counts toward a water-in banner. Ships DARK. This entry is
  // for logGateStatus only: the report and the PDF key read it at call time via lawnWaterInRainLive().
  lawnWaterInRain: process.env.GATE_LAWN_WATER_IN_RAIN === 'true',
  // Weekly watering catch-up (owner 2026-11-06). Listed for the boot log only: the scheduler catch-up tick and
  // server/services/property-alerts.js read wateringCatchupLive() at call time.
  wateringCatchup: process.env.GATE_WATERING_CATCHUP === 'true',
  // Lawn protocol v13 (owner 2026-10-05): one universal lawn program for every
  // grass, loaded beside the old program. Ships DARK: off unless exactly
  // 'true'. This entry is for logGateStatus only: every lawn recipe reader
  // (server/services/lawn-program.js) and the structured protocol lookup
  // (lawn-protocol-operating-layer.js) read GATE_LAWN_V13 at call time via
  // lawnV13Live(), so unsetting it is the kill switch (no redeploy).
  lawnV13: process.env.GATE_LAWN_V13 === 'true',
  // Bermuda removal add-on on lawn visits (owner 2026-10-06): a lawn the
  // customer's accepted estimate or staff marked "bermuda removal" gets a
  // Recognition + Fusilade II backpack spot step on the April and June visits
  // (St. Augustine and Zoysia only). Ships DARK: off unless exactly 'true'
  // (the 'on' / '1' spellings read off). Also counts the estimate add-on's
  // spray cost in the lawn margin (the estimate add-on stays St. Augustine
  // only). This entry is for
  // logGateStatus only: every reader calls lawnBermudaRemovalLive() at call
  // time, so unsetting the variable is the kill switch (no redeploy).
  lawnBermudaRemoval: process.env.GATE_LAWN_BERMUDA_REMOVAL === 'true',
  // Lawn Fast Complete weed-spot rules (owner 2026-10-08): one cap-aware Weed spots
  // entry, the surfactant left out at 90 F or hotter, and the technician's spot area.
  // Ships DARK. This entry is for logGateStatus only: lawn-fast-complete.js reads
  // GATE_LAWN_SPOT_RULES at call time via lawnSpotRulesLive().
  lawnSpotRules: process.env.GATE_LAWN_SPOT_RULES === 'true',
  // Lawn Fast Complete treatment guide (owner 2026-10-08): the "Suggested from this lawn" cards
  // after the assessment is confirmed. Ships DARK. This entry is for logGateStatus only:
  // lawn-fast-complete.js reads GATE_LAWN_TREATMENT_GUIDE at call time via
  // lawnTreatmentGuideLive() (which also needs the spot rules and the v13 program).
  lawnTreatmentGuide: process.env.GATE_LAWN_TREATMENT_GUIDE === 'true',
  // Lawn Fast Complete places and trouble areas (owner 2026-10-09): a place on every spot row, a
  // per-property trouble-area store, and the v13 yearly limits counted per place. Ships DARK. This
  // entry is for logGateStatus only: lawn-fast-complete.js, application-limits.js and the completion
  // read GATE_LAWN_TROUBLE_AREAS at call time via lawnTroubleAreasLive() (which also needs the spot
  // rules, the v13 program and the treatment guide).
  lawnTroubleAreas: process.env.GATE_LAWN_TROUBLE_AREAS === 'true',
  // Lawn Fast Complete spot target (owner 2026-10-09): a target on a spot fungicide / insecticide row. Ships DARK. This entry is for
  // logGateStatus only: lawn-spot-target.js reads GATE_LAWN_SPOT_TARGET at call time via lawnSpotTargetLive() (which also needs the guide).
  lawnSpotTarget: process.env.GATE_LAWN_SPOT_TARGET === 'true',
  // Lawn Fast Complete photo label (owner 2026-10-09). Ships DARK. This entry is for logGateStatus only: lawn-photo-shots.js callers read
  // GATE_LAWN_PHOTO_LABEL_PICK at call time via lawnPhotoLabelPickLive().
  lawnPhotoLabelPick: process.env.GATE_LAWN_PHOTO_LABEL_PICK === 'true',
  // Lawn photo Method A concrete-anchor light match (owner 2026-12-03). Ships DARK. This entry is for logGateStatus only:
  // report and portal callers read GATE_LAWN_PHOTO_LIGHT_MATCH at call time via lawnPhotoLightMatchLive().
  lawnPhotoLightMatch: process.env.GATE_LAWN_PHOTO_LIGHT_MATCH === 'true',
  // Lawn v13 May Tetrino chinch rate (owner 2026-10-22). This entry is for logGateStatus only: waveguard-plan-engine.js reads
  // GATE_LAWN_CHINCH_TETRINO_RATE at call time via lawnChinchTetrinoRateLive() (which also needs GATE_LAWN_TROUBLE_AREAS).
  lawnChinchTetrinoRate: process.env.GATE_LAWN_CHINCH_TETRINO_RATE === 'true',
  // Lawn v13 December large patch potassium bag (owner 2026-10-23). This entry is for logGateStatus only: waveguard-plan-engine.js reads
  // GATE_LAWN_DEC_LARGE_PATCH_K at call time via lawnDecLargePatchKLive() (which also needs GATE_LAWN_TROUBLE_AREAS).
  lawnDecLargePatchK: process.env.GATE_LAWN_DEC_LARGE_PATCH_K === 'true',
  // GATE_LAWN_REPORT_FACTS (owner 2026-10-08): the lawn report's re-entry condition, spot-use text and
  // finding-to-product tie, frozen at completion. Ships DARK. This entry is for logGateStatus only:
  // the lawn write gate reads it at call time via lawnReportFactsLive().
  lawnReportFacts: process.env.GATE_LAWN_REPORT_FACTS === 'true',

  // Intelligence Bar cancel_appointment card-confirm (ib-cancel-pinned-effects
  // lane, owner ruling 2026-09-28: the bar cancels BARE visits only — see
  // card_cancel_refusals in services/appointment-cancel-impact.js). Ships DARK: off unless exactly
  // 'true'. This entry is for logGateStatus only — the canonical CALL-TIME
  // reader is ibCancelAppointmentLive() below, same discountStackingLive()
  // convention, so a flip needs no redeploy.
  ibCancelAppointment: process.env.GATE_IB_CANCEL_APPOINTMENT === 'true',
  // Intelligence Bar cancel of a visit WITH an invoice, credit or linked visit (owner decision 2026-10-12): Confirm
  // replays the Dispatch cancel handler. Ships DARK; also needs GATE_IB_CANCEL_APPOINTMENT. For logGateStatus only;
  // the canonical call-time reader is ibCancelWithEffectsLive() below.
  ibCancelWithEffects: process.env.GATE_IB_CANCEL_WITH_EFFECTS === 'true',
  // Intelligence Bar move of a recurring-plan visit together with its later visits (gap #22): the card lists every
  // visit's old and new date and Confirm runs the Dispatch board's own staff move. Ships DARK; also needs
  // GATE_ADMIN_COLLECTIVE_MOVE. For logGateStatus only; the call-time reader is ibSeriesMoveLive() below.
  ibSeriesMove: process.env.GATE_IB_SERIES_MOVE === 'true',
  // Prospect email on the customer Activity timeline. logGateStatus only;
  // the timeline reads leadEmailLinksLive() at call time.
  leadEmailLinks: process.env.GATE_LEAD_EMAIL_LINKS === 'true',

  // Customer-level overdue reminders (dunning consolidation, PR 1: inert
  // foundations — nothing reads these yet). A customer with 2+ actively-
  // dunned open invoices gets ONE customer_dunning_schedules row that owns
  // the cadence, instead of one reminder per invoice. The gate ships DARK:
  // off unless exactly 'true'. These entries are for logGateStatus
  // only; the readers live in services/customer-dunning/ (later PRs), which
  // read the env at call time. The live gate needs
  // GATE_DUNNING_LADDER_90 and the pay-page balance gate (payIncludeBalance)
  // on. dunningCustomerScheduleAllowlist reads ENABLED when
  // DUNNING_CUSTOMER_SCHEDULE_ALLOWLIST (comma list of customer uuids) is
  // CONFIGURED — unset = everyone, configured = only the valid ids, and a
  // configured list with no valid id = nobody (logGateStatus says so). The
  // one-customer canary before a full flip.
  dunningCustomerSchedule: process.env.GATE_DUNNING_CUSTOMER_SCHEDULE === 'true',
  dunningCustomerScheduleAllowlist: String(process.env.DUNNING_CUSTOMER_SCHEDULE_ALLOWLIST || '').trim() !== '',
  // GATE_VISIT_LIVE_ACTIVITY: read at CALL time via visitLiveActivityLive(); this entry is for logGateStatus.
  visitLiveActivity: process.env.GATE_VISIT_LIVE_ACTIVITY === 'true',
  // GATE_BOOKING_MAKE_ROOM: read at CALL time via bookingMakeRoomMode(); this entry is for logGateStatus, so the boot
  // log shows the flip (shadow and true both read as enabled).
  bookingMakeRoom: ['shadow', 'true'].includes(String(process.env.GATE_BOOKING_MAKE_ROOM || '').trim().toLowerCase()),
  // GATE_MAKE_ROOM_EMPTY_HOUR: read at CALL time via makeRoomEmptyHourLive(); this entry is for logGateStatus, so the
  // boot log shows the flip.
  makeRoomEmptyHour: process.env.GATE_MAKE_ROOM_EMPTY_HOUR === 'true',
  // GATE_MAKE_ROOM_LATER_DAYS: read at CALL time via makeRoomLaterDaysLive(); this entry is for logGateStatus, so the
  // boot log shows the flip.
  makeRoomLaterDays: process.env.GATE_MAKE_ROOM_LATER_DAYS === 'true',
  // GATE_WDO_REPORT_HOLD: read at CALL time via wdoReportHoldLive(); this entry is for logGateStatus, so the boot log shows the flip.
  wdoReportHold: process.env.GATE_WDO_REPORT_HOLD === 'true',
  // GATE_VISIT_HOLD (visit on hold, customer will call, dark). Boot-log entry only; the call-time reader is visitHoldLive().
  visitHold: process.env.GATE_VISIT_HOLD === 'true',
  // GATE_CARD_ON_FILE_REMINDER=shadow|true (owner 2026-11-24). Boot-log entry only; call-time reader is cardOnFileReminderMode().
  cardOnFileReminder: ['shadow', 'true'].includes(String(process.env.GATE_CARD_ON_FILE_REMINDER || '').trim().toLowerCase()),
  // GATE_PAYER_INVOICE_SMS read at CALL time via payerInvoiceSmsLive().
  payerInvoiceSms: process.env.GATE_PAYER_INVOICE_SMS === 'true',
  // GATE_PAYER_PACKET_AUTOSEND read at CALL time via payerPacketAutosendLive().
  payerPacketAutosend: process.env.GATE_PAYER_PACKET_AUTOSEND === 'true',
  // GATE_ACH_FAILURE_EMAIL read at CALL time via achFailureEmailLive().
  achFailureEmail: process.env.GATE_ACH_FAILURE_EMAIL === 'true',
  // GATE_RECURRING_BIRTH_CORRIDOR=shadow (owner 2026-12-17, Phase 2b). Boot-log entry only; call-time reader is recurringBirthCorridorMode().
  recurringBirthCorridor: String(process.env.GATE_RECURRING_BIRTH_CORRIDOR || '').trim().toLowerCase() === 'shadow',
  // GATE_AUTO_DISPATCH_MULTIDAY_SOLVER=shadow (owner 2026-12-17, Phase 2a). Boot-log entry only; call-time reader is autoDispatchMultidaySolverMode().
  autoDispatchMultidaySolver: String(process.env.GATE_AUTO_DISPATCH_MULTIDAY_SOLVER || '').trim().toLowerCase() === 'shadow',
};

// Parse a gate env var at CALL time (for request-time availability checks
// and gates enforced inside the pricing engine, where a flip must not need
// a client redeploy and tests mutate the env at runtime). One parser, one
// truth: '1' / 'true' / 'on', case-insensitive.
// GATE_IB_DELETE_CUSTOMER read at CALL time — strict `=== 'true'`, dark in
// every environment. On, the Intelligence Bar offers delete_duplicate_customer
// (archive-only soft-delete of one empty duplicate record, always a confirm card).
function ibDeleteCustomerLive() {
  return process.env.GATE_IB_DELETE_CUSTOMER === 'true';
}
// GATE_WATERING_CATCHUP read at CALL time, strict `=== 'true'`, dark in every environment. On: the Monday
// irrigation email catch-up ticks run, and the weekly watering-plan push may go out Tuesday or Wednesday.
function wateringCatchupLive() {
  return process.env.GATE_WATERING_CATCHUP === 'true';
}

function gateEnvValue(envName) {
  return ['1', 'true', 'on'].includes(String(process.env[envName] || '').toLowerCase());
}

// Pest Insider proof approval — read at CALL time so turning the gate off
// takes effect without a redeploy at every point that matters: approval
// (newsletter-proof.js maybeHandleProofApproval) and dispatch of an
// already-approved issue (newsletter-sender.js processScheduledSends).
// Off = no approval and no dispatch, which is
// what "kill switch" has to mean: a proof that went out while the gate was
// on cannot be approved or dispatched after it is turned off.
// GATE_PUBLIC_WATERING_PLAN read at CALL time, strict `=== 'true'`, dark in every environment. Off = every
// /api/public/watering-plan request answers the generic 404. Kill switch = unset.
function publicWateringPlanLive() {
  return process.env.GATE_PUBLIC_WATERING_PLAN === 'true';
}

// GATE_SMS_VOICE_PROFILE_PIN read at CALL time. Owner 2026-10-24: a voice_profiles.version (positive whole number).
// Anything else (unset, empty, 'true', '5.5', '0', '-3') reads as NO PIN, so a typo can never pin a wrong profile.
// Returns the version number or null. Read by sms-shadow-drafter.js (resolveEffectiveVoiceProfile, prompt version).
function smsVoiceProfilePinVersion() {
  const raw = String(process.env.GATE_SMS_VOICE_PROFILE_PIN || '').trim();
  if (!/^[0-9]{1,9}$/.test(raw)) return null;
  const n = Number(raw);
  return n > 0 ? n : null;
}

// GATE_SMS_PROMPT_B1 read at CALL time — strict opt-in via gateEnvValue, dark. Owner 2026-10-24. The change is part of the
// real-answers prompt, so it applies only while GATE_SMS_REAL_ANSWERS is also on. Read by sms-shadow-drafter.js (prompt,
// facts, checks, prompt version) and context-aggregator.js (the latest visit's notes and findings). Suggestion cards only.
function smsPromptB1Live() {
  return gateEnvValue('GATE_SMS_PROMPT_B1') && gateEnvValue('GATE_SMS_REAL_ANSWERS');
}

// GATE_SERIES_MOVE_CARRIES_VISIT read at CALL time — strict `=== 'true'`.
// Owner ruling 2026-10-01: a pest visit riding a lawn visit is ONE appointment;
// when either moves, both move. Unset = a staff series move that sweeps an
// occurrence sitting in a grouped visit is refused (VISIT_SERIES_MOVE_UNSUPPORTED),
// byte-identical to before. Read by rebooker.js and visit-groups.js.
function seriesMoveCarriesVisitLive() {
  return process.env.GATE_SERIES_MOVE_CARRIES_VISIT === 'true';
}

// GATE_SERIES_MOVE_TEXT_COALESCE read at CALL time — strict `=== 'true'`, dark.
// Owner ruling 2026-10-06: a customer got two series-move texts a minute
// apart because staff moved the same series twice. On, a staff board or Edit
// appointment series move holds its customer text 3 minutes and drops it when
// a newer staff move covers the same visit (services/series-move-text-
// coalesce.js, read by routes/admin-dispatch.js applySeriesMoveEffects).
// Unset = the text goes out the moment the move commits, byte-identical to
// before. A held text already waiting when the gate is turned off goes out at
// the next pass (the 15-minute reconciler).

function seriesMoveTextCoalesceLive() {
  return process.env.GATE_SERIES_MOVE_TEXT_COALESCE === 'true';
}

// GATE_MULTI_TECH_TEXT_TIMES read at CALL time — strict `=== 'true'`, dark.
// Multi-technician booking PR 4 (owner "go PR 4" 2026-10-06). The callers that
// only READ appointment times — the lead reply agent's check_next_availability
// (lead-response-tools.js), the text drafter's city-based OPEN TIMES fallback and
// its send-time recheck (sms-shadow-drafter.js) and the estimate converter's
// first service day (estimate-converter.js) — ask the website booking engine
// (routes/booking.js, per technician, route-aware) through
// services/scheduling/text-offer-times.js instead of the old by-city engine
// (services/availability.js getAvailableSlots: no technicians, no routes). A
// lead known only by city is placed at that city's centre. Unset = the old
// by-city engine, byte-identical; the old path is the rollback.
function multiTechTextTimesLive() {
  return process.env.GATE_MULTI_TECH_TEXT_TIMES === 'true';
}

// GATE_KB_SPECIES_QA read at CALL time (server/services/knowledge/wiki-qa.js).
// Unset = WikiQA answers from knowledge_base alone, byte-identical to before.
function kbSpeciesQaLive() {
  return process.env.GATE_KB_SPECIES_QA === 'true';
}

// GATE_SMS_UNANSWERED_REPLY read at CALL time (server/services/sms-unanswered-reply.js):
// strict `=== 'true'`, dark in every environment. Unset = no draft is stamped,
// the sweep does nothing and every claim in flight refuses at its next check.
function smsUnansweredReplyLive() {
  return process.env.GATE_SMS_UNANSWERED_REPLY === 'true';
}

// GATE_SHORTLINK_LEGACY_EXPIRE read at CALL time — strict `=== 'true'`, dark.
// Security audit 2026-10-02: 5-char codes minted 2026-04-19..2026-08-07 (~26
// bits) are still live and front never-expiring bearer-token URLs. On, the /l
// route answers 410 for any 1-7 char code and resolveShortCode returns null
// for it (services/short-url.js `isLegacyShortCode`). Unset = byte-identical.
function shortlinkLegacyExpireLive() {
  return process.env.GATE_SHORTLINK_LEGACY_EXPIRE === 'true';
}

// GATE_TS_TECH_FINDINGS_COPY read at CALL time — strict `=== 'true'`, dark in
// every environment. The canonical reader for the T&S tech-findings freeze, the
// report builders' tech-decision overlay and the palm-crown copy rule.
function tsTechFindingsCopyLive() {
  return process.env.GATE_TS_TECH_FINDINGS_COPY === 'true';
}

// GATE_TS_WATCH_LIST read at CALL time — strict `=== 'true'`, dark in every
// environment. The canonical reader for the T&S photo read's watch-list block,
// the fast-context `watchList` and the completion freeze of watch items.
function tsWatchListLive() {
  return process.env.GATE_TS_WATCH_LIST === 'true';
}

// GATE_TS_OUTLINE read at CALL time — strict `=== 'true'`, so an unset variable is the kill switch. The canonical reader
// for building, regenerating and sending a Tree & Shrub outline and for its Estimates entry; off = no Tree & Shrub
// outline can be made or sent.
function tsOutlineLive() {
  return process.env.GATE_TS_OUTLINE === 'true';
}

// GATE_PEST_OUTLINE read at CALL time — strict `=== 'true'`, so an unset variable is the kill switch. The canonical
// reader for building, regenerating and sending a Pest Control outline and for its Estimates entry; off = no Pest
// Control outline can be made or sent.
function pestOutlineLive() {
  return process.env.GATE_PEST_OUTLINE === 'true';
}

// GATE_MOSQUITO_OUTLINE read at CALL time — strict `=== 'true'`, so an unset variable is the kill switch. The canonical
// reader for building, regenerating and sending a Mosquito outline and for its Estimates entry; off = no Mosquito
// outline can be made or sent.
function mosquitoOutlineLive() {
  return process.env.GATE_MOSQUITO_OUTLINE === 'true';
}

// GATE_TS_LIGHTING read at CALL time — strict `=== 'true'`, dark in every
// environment. The canonical reader for the T&S photo read's light ask, the
// stored visit light and the report's Leaf Color & Vigor trend condition.
function tsLightingLive() {
  return process.env.GATE_TS_LIGHTING === 'true';
}

// GATE_TS_PEST_CHECK read at CALL time — strict `=== 'true'`, dark in every
// environment. The canonical reader for the T&S fast-context `pestCheck` and
// the completion freeze of the live-insect answers.
function tsPestCheckLive() {
  return process.env.GATE_TS_PEST_CHECK === 'true';
}

// GATE_TS_TECH_PARAGRAPH read at CALL time — strict `=== 'true'`, dark in every
// environment (customer copy). The one reader for the tree & shrub report's
// "From your technician" paragraph (tree-shrub-tech-paragraph.js): the
// completion step makes its one model call and freezes the text, and the report
// build hands a frozen text to the report, only while this is live. It also
// needs GATE_TS_TECH_FINDINGS_COPY: the technician's hide / confirm / edit
// decisions must govern the report the paragraph sits in. Off = no model call,
// no read, and the payload, the PDF and its cache key are byte-identical.
function tsTechParagraphLive() {
  return process.env.GATE_TS_TECH_PARAGRAPH === 'true' && tsTechFindingsCopyLive();
}

// GATE_RESERVICE_ASKS read at CALL time — strict `=== 'true'`, dark in every
// environment. The canonical reader for the re-service asks route and the
// report writer's wider one-time window on a re-service.
function reserviceAsksLive() {
  return process.env.GATE_RESERVICE_ASKS === 'true';
}

// GATE_LAWN_FAST_COMPLETE read at CALL time — strict `=== 'true'`, dark in every
// environment. The canonical reader for the lawn Fast Complete context and
// watering-preview routes, the /complete `lawnFast` preflight and the schedule
// payload's `lawnFastCompleteEnabled`.
function lawnFastCompleteLive() {
  return process.env.GATE_LAWN_FAST_COMPLETE === 'true';
}

// GATE_NOTE_BOX_PHOTOS read at CALL time — ships DARK, off unless exactly
// 'true'. The schedule payload's per-service `noteBoxPhotosEnabled`.
function noteBoxPhotosLive() {
  return process.env.GATE_NOTE_BOX_PHOTOS === 'true';
}

// GATE_LANE_VOICE_FILL read at CALL time — ships DARK, off unless exactly
// 'true'. POST /admin/dispatch/:id/lane-facts (services/visit-lane-facts.js).
function laneVoiceFillLive() {
  return process.env.GATE_LANE_VOICE_FILL === 'true';
}

// GATE_TYPED_VOICE_FILL read at CALL time — ships DARK, off unless exactly
// 'true'. POST /admin/dispatch/:id/typed-facts (services/visit-typed-facts.js).
function typedVoiceFillLive() {
  return process.env.GATE_TYPED_VOICE_FILL === 'true';
}

// GATE_FAST_COMPLETE_VOICE_FILL read at CALL time — strict `=== 'true'`, dark in
// every environment. The canonical reader for the Fast Complete voice-fill route
// (POST /:serviceId/fast-complete/voice-fill/clip).
function fastCompleteVoiceFillLive() {
  return process.env.GATE_FAST_COMPLETE_VOICE_FILL === 'true';
}

// GATE_FAST_COMPLETE_INVOICED_VISITS read at CALL time — strict `=== 'true'`,
// dark in every environment. The schedule row's `invoicedVisitFastCompleteEnabled`
// lets admin Dispatch open a Fast Complete sheet for a visit that is already
// invoiced or returning from payment (the sheet then sends invoiceAlreadySent
// exactly as the full form does).
function fastCompleteInvoicedVisitsLive() {
  return process.env.GATE_FAST_COMPLETE_INVOICED_VISITS === 'true';
}

// GATE_SERVER_DICTATION read at CALL time — strict `=== 'true'`, dark in every
// environment. Every staff mic (useSpeechDictation) records a clip and the
// server transcribes it (routes/tech-dictation.js); off = browser speech.
function serverDictationLive() {
  return process.env.GATE_SERVER_DICTATION === 'true';
}

// GATE_LLM_COST_TRACKING read at CALL time — ships DARK, off unless exactly
// 'true'. The one reader for estimated AI spend (services/llm-cost.js: the
// price pull and the daily spend check; agent-control/hub-read.js: the
// Control center's cost numbers). Off = no price fetch, no cost on the hub.
function llmCostTrackingLive() {
  return process.env.GATE_LLM_COST_TRACKING === 'true';
}

// GATE_LLM_CIRCUIT_BREAKER read at CALL time — ships DARK, off unless exactly
// 'true'. Enables the sliding-window provider circuit breaker in
// services/llm/circuit-breaker.js for multi-provider dispatchWithFallback chains.
function llmCircuitBreakerLive() {
  return process.env.GATE_LLM_CIRCUIT_BREAKER === 'true';
}

// GATE_PACKAGE_FOLLOWUP_AUTOBOOK read at CALL time — strict `=== 'true'`. Gates
// package-followup-booking.ensurePackageFollowUpVisit (visit 2 of a cockroach /
// flea / bed bug package booked with visit 1), the call pipeline's package
// follow-up plan and child shape, and the office-confirm hook in job-status.
function packageFollowupAutobookLive() {
  return process.env.GATE_PACKAGE_FOLLOWUP_AUTOBOOK === 'true';
}

// GATE_FAST_COMPLETE_REPORT read at CALL time — strict `=== 'true'`, dark in
// every environment. The canonical reader for the schedule payload's
// `fastCompleteReportEnabled` and the voice-facts route.
function fastCompleteReportLive() {
  return process.env.GATE_FAST_COMPLETE_REPORT === 'true';
}

// GATE_SETUP_FEE_APPLICATION_SETTLED read at CALL time — strict `=== 'true'`; unset = kill.
// setup-fee-alert-reconcile.js: a parked visit's application is billed when a live prepay
// year bought it or the visit's own invoices bill its frozen charge (base + its add-ons).
function setupFeeApplicationSettledLive() {
  return process.env.GATE_SETUP_FEE_APPLICATION_SETTLED === 'true';
}

// GATE_SETUP_FEE_OPEN_INVOICE_NOTICE read at CALL time — strict `=== 'true'`; unset = kill.
// setup-fee-alert-reconcile.js: an unpaid fee already on open invoices reads "do NOT bill it
// again" instead of "still owed" (setupFeeSettledElsewhere's `open`).
function setupFeeOpenInvoiceNoticeLive() {
  return process.env.GATE_SETUP_FEE_OPEN_INVOICE_NOTICE === 'true';
}

// GATE_CALL_PROMISE_AI_NO_CUSTOMER read at CALL time — strict `=== 'true'`; unset = off.
// call-promise-ai-close.js: the AI check also judges an open Waves promise on a call with no customer
// record, by the caller's phone identity (texts and calls both ways). Off = such calls are never listed.
function callPromiseAiNoCustomerLive() {
  return process.env.GATE_CALL_PROMISE_AI_NO_CUSTOMER === 'true';
}

// Truck clock-in (services/truck-clock-in.js, services/truck-start-apply.js), read at CALL time:
// 'off', 'shadow' or 'start'. 'shadow' (exactly, trimmed, any case) decides and records one
// truck_clock_in_shadow row per technician per Eastern work day and never writes time_entries.
// 'start' does the same recording AND lets the small follow-up job (truck-start-apply, every 2
// minutes) set the day's shift start from that row. Anything else, 'true' and 'live' included,
// is off: no code path runs. Unset is the kill, no redeploy.
function truckClockInMode() {
  const value = String(process.env.GATE_TRUCK_CLOCK_IN || '').trim().toLowerCase();
  return value === 'shadow' || value === 'start' ? value : 'off';
}

// Caller demotion + booking-confirmation replay after an on-site contact's YES
// (services/recipient-optin.js settleOnSiteFollowUps), read at CALL time.
// Strict `=== 'true'`, dark in every environment.
function onSiteCallerDemoteLive() {
  return process.env.GATE_ONSITE_CALLER_DEMOTE === 'true';
}

// GATE_IB_INVOICE_ACTIONS read at CALL time — strict `=== 'true'`, dark. The
// Intelligence Bar's send_invoice tool
// (services/intelligence-bar/invoice-action-tools.js): offered and executable
// only while on. Kill: unset.
function ibInvoiceActionsLive() {
  return process.env.GATE_IB_INVOICE_ACTIONS === 'true';
}

// GATE_IB_INVOICE_EMAIL read at CALL time — strict `=== 'true'`, dark. The
// Intelligence Bar's send_invoice email channel (channel: 'email', optional one
// CC): offered and executable only while on AND GATE_IB_INVOICE_ACTIONS is on.
// Off: send_invoice stays text-only, exactly as before. Kill: unset.
function ibInvoiceEmailLive() {
  return process.env.GATE_IB_INVOICE_EMAIL === 'true' && ibInvoiceActionsLive();
}

// Contact login (middleware/auth.js, routes/auth.js, the per-contact
// notification filter in services/contact-notification-prefs.js), read at
// CALL time. Strict `=== 'true'`, dark in every environment. Kill: unset —
// a contact token is refused at its next request and the senders ignore the
// per-contact table.
function contactLoginLive() {
  return process.env.GATE_CONTACT_LOGIN === 'true';
}

// Contact login only for a phone the holder's portal save attested
// (services/customer-contact.js contactSlotMayLogIn), read at CALL time. Strict `=== 'true'`, dark in every
// environment. Off = the account-level consent stamp alone authorizes a
// contact sign-in, as before. Kill: unset.
function contactLoginHolderOnlyLive() {
  return process.env.GATE_CONTACT_LOGIN_HOLDER_ONLY === 'true';
}

// GATE_IB_REPRICE_VISITS read at CALL time — strict `=== 'true'`, dark. The
// Intelligence Bar's reprice_future_visits tool (services/intelligence-bar/
// reprice-visits-tools.js): offered and executable only while on. Kill: unset.
function ibRepriceVisitsLive() {
  return process.env.GATE_IB_REPRICE_VISITS === 'true';
}

// GATE_IB_BOOK_PLAN_VISITS read at CALL time — strict `=== 'true'`, dark, and it needs
// GATE_IB_PLATFORM (the tool exists only on the platform path). The Intelligence Bar's
// book_plan_visits tool (services/intelligence-bar/book-plan-visits-tools.js): offered and
// executable only while on. Kill: unset.
function ibBookPlanVisitsLive() {
  return process.env.GATE_IB_BOOK_PLAN_VISITS === 'true';
}

// GATE_IB_LEAD_CONVERT read at CALL time — strict `=== 'true'`, dark, and it needs
// GATE_IB_PLATFORM (the tool exists only on the platform path). The Intelligence
// Bar's convert_lead tool (services/intelligence-bar/lead-convert-tools.js):
// offered and executable only while on. Kill: unset.
function ibLeadConvertLive() {
  return process.env.GATE_IB_LEAD_CONVERT === 'true' && gateEnvValue('GATE_IB_PLATFORM');
}

// GATE_IB_VOID_INVOICE read at CALL time — strict `=== 'true'`, dark, and it needs
// GATE_IB_PLATFORM (the tool exists only on the platform path). The Intelligence
// Bar's void_invoice tool (services/intelligence-bar/void-invoice-tools.js):
// offered and executable only while on. Kill: unset.
function ibVoidInvoiceLive() {
  return process.env.GATE_IB_VOID_INVOICE === 'true' && gateEnvValue('GATE_IB_PLATFORM');
}

// GATE_IB_PREPAY_SWITCH read at CALL time — strict `=== 'true'`, dark, and it needs
// GATE_IB_PLATFORM (the tool exists only on the platform path). The Intelligence
// Bar's switch_visit_to_annual_prepay tool (services/intelligence-bar/prepay-switch-tools.js):
// offered and executable only while on. Kill: unset.
function ibPrepaySwitchLive() {
  return process.env.GATE_IB_PREPAY_SWITCH === 'true' && gateEnvValue('GATE_IB_PLATFORM');
}

// GATE_IB_INVOICE_EDITS read at CALL time — strict `=== 'true'`, dark, and it needs
// GATE_IB_PLATFORM (the tools exist only on the platform path). The Intelligence
// Bar's edit_invoice (title, notes, due date only) / archive_invoice / unarchive_invoice /
// unvoid_invoice tools (services/intelligence-bar/invoice-edit-tools.js): offered
// and executable only while on. Kill: unset.
function ibInvoiceEditsLive() {
  return process.env.GATE_IB_INVOICE_EDITS === 'true' && gateEnvValue('GATE_IB_PLATFORM');
}

// GATE_IB_INVOICE_REMINDERS read at CALL time — strict `=== 'true'`, dark, and it needs
// GATE_IB_PLATFORM (the tools exist only on the platform path). The Intelligence
// Bar's pause_invoice_reminders / resume_invoice_reminders / stop_invoice_reminders /
// send_invoice_reminder_now / schedule_invoice_send tools
// (services/intelligence-bar/invoice-reminder-tools.js): offered and executable
// only while on. Kill: unset.
function ibInvoiceRemindersLive() {
  return process.env.GATE_IB_INVOICE_REMINDERS === 'true' && gateEnvValue('GATE_IB_PLATFORM');
}

// GATE_IB_PAYMENT_PLAN read at CALL time — strict `=== 'true'`, dark, and it needs
// GATE_IB_PLATFORM (the tools exist only on the platform path). The Intelligence
// Bar's create_payment_plan / cancel_payment_plan tools
// (services/intelligence-bar/payment-plan-tools.js): offered and executable only
// while on. Kill: unset.
function ibPaymentPlanLive() {
  return process.env.GATE_IB_PAYMENT_PLAN === 'true' && gateEnvValue('GATE_IB_PLATFORM');
}

// GATE_IB_SET_BILL_TO read at CALL time — strict `=== 'true'`, dark, and it needs
// GATE_IB_PLATFORM (the tool exists only on the platform path). The Intelligence
// Bar's set_customer_bill_to tool (services/intelligence-bar/bill-to-tools.js):
// offered and executable only while on. Kill: unset.
function ibSetBillToLive() {
  return process.env.GATE_IB_SET_BILL_TO === 'true' && gateEnvValue('GATE_IB_PLATFORM');
}

// GATE_IB_UNBLOCK_SENDER read at CALL time — strict `=== 'true'`, dark, and it
// needs GATE_IB_PLATFORM. The Intelligence Bar's unblock_sender tool
// (services/intelligence-bar/unblock-sender-tools.js): offered and executable
// only while on. Kill: unset.
function ibUnblockSenderLive() {
  return process.env.GATE_IB_UNBLOCK_SENDER === 'true' && gateEnvValue('GATE_IB_PLATFORM');
}

// GATE_IB_SCHEDULE_SMS read at CALL time — strict `=== 'true'`, dark, and it needs
// GATE_IB_PLATFORM (the tool exists only on the platform path). The Intelligence
// Bar's schedule_sms tool (services/intelligence-bar/schedule-sms-tools.js):
// offered and executable only while on. It texts a customer later: the flip is the owner's. Kill: unset.
function ibScheduleSmsLive() {
  return process.env.GATE_IB_SCHEDULE_SMS === 'true' && gateEnvValue('GATE_IB_PLATFORM');
}

// GATE_IB_AGENT_REVIEW_DRAFTS read at CALL time — strict `=== 'true'`, dark, and it needs
// GATE_IB_PLATFORM (the tools exist only on the platform path). The Intelligence Bar's Agent Review
// draft tools (services/intelligence-bar/agent-review-tools.js): offered and executable only while
// on. Kill: unset.
function ibAgentReviewDraftsLive() {
  return process.env.GATE_IB_AGENT_REVIEW_DRAFTS === 'true' && gateEnvValue('GATE_IB_PLATFORM');
}

// GATE_IB_COMPOSE_EMAIL read at CALL time — strict `=== 'true'`, dark, and it needs
// GATE_IB_PLATFORM (the tool exists only on the platform path). The Intelligence
// Bar's compose_email tool (services/intelligence-bar/compose-email-tools.js):
// offered and executable only while on. It emails a person: an owner flip. Kill: unset.
function ibComposeEmailLive() {
  return process.env.GATE_IB_COMPOSE_EMAIL === 'true' && gateEnvValue('GATE_IB_PLATFORM');
}

// GATE_IB_GENERAL_READ read at CALL time — strict `=== 'true'`, dark, and it
// needs GATE_IB_PLATFORM. The Intelligence Bar's find_admin_reads /
// read_admin_data tools (services/intelligence-bar/admin-read-tools.js):
// offered and executable only while on, and only on the owner login. Only the
// platform path has the owner-only access model (fullAccess), so with
// GATE_IB_PLATFORM off nothing offers the tools and a forced call is refused:
// this reader is false then, everywhere. Kill: unset either variable.
function ibGeneralReadLive() {
  return process.env.GATE_IB_GENERAL_READ === 'true' && gateEnvValue('GATE_IB_PLATFORM');
}

// GATE_IB_GENERAL_EDIT read at CALL time — strict `=== 'true'`, dark, and it
// needs GATE_IB_PLATFORM. The Intelligence Bar's find_admin_edits /
// propose_admin_edit tools (services/intelligence-bar/admin-write-tools.js):
// offered and executable only while on, and only on the owner login, always
// behind a confirm card. Only the platform path has the owner-only access
// model (fullAccess), so with GATE_IB_PLATFORM off this reader is false,
// everywhere. Kill: unset either variable.
function ibGeneralEditLive() {
  return process.env.GATE_IB_GENERAL_EDIT === 'true' && gateEnvValue('GATE_IB_PLATFORM');
}

// GATE_IB_BILLING_MODE_EDIT read at CALL time — strict `=== 'true'`, dark.
// The Intelligence Bar's update_customer billing type + per-application fee
// edit (services/intelligence-bar/billing-mode-change.js). Kill: unset.
function ibBillingModeEditLive() {
  return process.env.GATE_IB_BILLING_MODE_EDIT === 'true';
}

// GATE_IB_TIER_UPGRADE_EMAIL read at CALL time — strict `=== 'true'`, dark. An
// Intelligence Bar update_customer card that raises the WaveGuard tier and
// changes the billed monthly rate emails the customer the tier-upgrade notice
// (services/intelligence-bar/tier-upgrade-email.js). Kill: unset.
function ibTierUpgradeEmailLive() {
  return process.env.GATE_IB_TIER_UPGRADE_EMAIL === 'true';
}

// Staff Auto Pay-off step of the Intelligence Bar's remove_saved_payment_method
// (services/intelligence-bar/billing-write-tools.js), read at CALL time.
// Strict `=== 'true'`, dark in every environment.
function ibStaffAutopayOffLive() {
  return process.env.GATE_IB_STAFF_AUTOPAY_OFF === 'true';
}

// Catch-up for three money-notice jobs (autopay pre-charge, renewal notices, invoice
// follow-ups), read at CALL time. Strict `=== 'true'`, dark in every environment;
// unsetting it is the kill switch. Off = every job matches only its exact day.
function moneyNoticeCatchupLive() {
  return process.env.GATE_MONEY_NOTICE_CATCHUP === 'true';
}

// Staff form prefill (routes/tech-staff-documents.js GET /versions/:id/prefill), read at
// CALL time. Strict `=== 'true'`, dark in every environment. Reads only.
function staffDocPrefillLive() {
  return process.env.GATE_STAFF_DOC_PREFILL === 'true';
}

// Review bonus attribution (services/review-incentives.js resolveTechnicianForGoogleReview),
// read at CALL time. Strict `=== 'true'`, dark in every environment. Bonus pay: the owner flips it.
function reviewBonusAskFirstLive() {
  return process.env.GATE_REVIEW_BONUS_ASK_FIRST === 'true';
}

// Leaderboard callback credit (routes/admin-dashboard.js, services/callback-credit.js),
// read at CALL time. Strict `=== 'true'`, dark in every environment. Reads only.
function callbackSourceTechLive() {
  return process.env.GATE_CALLBACK_SOURCE_TECH === 'true';
}

// Visit tech relay (routes/twilio-webhook.js -> services/visit-tech-relay.js), read at
// CALL time. Strict `=== 'true'`, dark in every environment. Sends nothing to a customer.
function customerTextToVisitTechLive() {
  return process.env.GATE_CUSTOMER_TEXT_TO_VISIT_TECH === 'true';
}

// Intelligence Bar accept_estimate (services/intelligence-bar/estimate-accept-tools.js),
// read at CALL time. Strict `=== 'true'`, dark in every environment.
function ibAcceptEstimateLive() {
  return process.env.GATE_IB_ACCEPT_ESTIMATE === 'true';
}

// Intelligence Bar send_estimate (services/intelligence-bar/estimate-send-tools.js),
// read at CALL time. Strict `=== 'true'`, dark in every environment.
function ibSendEstimateLive() {
  return process.env.GATE_IB_SEND_ESTIMATE === 'true';
}

// GATE_IB_RECORD_PAYMENT read at CALL time — strict `=== 'true'`, dark, and it needs
// GATE_IB_PLATFORM (the tool exists only on the platform path). The Intelligence
// Bar's record_payment tool (services/intelligence-bar/record-payment-tools.js):
// offered and executable only while on. Kill: unset.
function ibRecordPaymentLive() {
  return process.env.GATE_IB_RECORD_PAYMENT === 'true' && gateEnvValue('GATE_IB_PLATFORM');
}

// GATE_DUPLICATES_SAME_ADDRESS read at REQUEST time — strict `=== 'true'`, dark.
// Adds the "Same address, different phone" section to the admin Duplicates
// review queue (customer-dedupe.js findSameAddressGroups). Review-only: the
// auto-merge cron never reads that group kind. Off = byte-identical.
function duplicatesSameAddressLive() {
  return process.env.GATE_DUPLICATES_SAME_ADDRESS === 'true';
}

// GATE_DUPLICATES_SAME_NAME read at REQUEST time — strict `=== 'true'`, dark.
// Adds the "Same name, different phone and address" section to the admin
// Duplicates review queue (customer-dedupe.js findSameNameGroups). Review-only:
// the auto-merge cron never reads that group kind. Off = byte-identical.
function duplicatesSameNameLive() {
  return process.env.GATE_DUPLICATES_SAME_NAME === 'true';
}

// GATE_ESTIMATE_SENT_CLOSES_ASSESSMENT read at CALL time — strict `=== 'true'`,
// dark. On, the ten-minute sweep (assessment-estimate-closeout.js) completes
// an open Waves Assessment visit once an estimate has been sent to its
// customer after it (owner ruling 2026-10-04). Off = the sweep returns before
// reading anything. Kill switch: unset it.
function estimateSentClosesAssessmentLive() {
  return process.env.GATE_ESTIMATE_SENT_CLOSES_ASSESSMENT === 'true';
}

// GATE_SHORT_CALL_RECORDING_SWEEP read at CALL time, strict `=== 'true'`, dark by default (owner 2026-11-19, "FIX").
// config/call-extraction-retry.js: the recording sweep (and every reader of its length rule) also takes a recording of
// 10 seconds or less while its call is under 24 hours old. Paid transcription + extraction, and a processed call can
// text the caller, so the owner flips it. Off = over 10 seconds only, byte for byte. Kill = unset.
function shortCallRecordingSweepLive() {
  return process.env.GATE_SHORT_CALL_RECORDING_SWEEP === 'true';
}

// GATE_BACKLINK_SIGNUP_URL_GUARD read at CALL time — strict `=== 'true'`, dark by
// default. URL and egress guard for the backlink signup worker's browser.
function backlinkSignupUrlGuardLive() {
  return process.env.GATE_BACKLINK_SIGNUP_URL_GUARD === 'true';
}

// GATE_EMAIL_AUTH_STRICT read at CALL time, strict `=== 'true'`, dark. On, hasAlignedAuth
// (services/email/inbox-hygiene.js) reads only real method results of Google's
// Authentication-Results (comments and quoted strings dropped, authserv-id mx.google.com), so a quoted
// envelope sender cannot fake a DKIM pass, and processVendorInvoice (services/email/invoice-processor.js)
// books an expense only when the sender authenticated as its From domain. Sends nothing. Off = today's behavior.
function emailAuthStrictLive() {
  return process.env.GATE_EMAIL_AUTH_STRICT === 'true';
}

// GATE_NEWSLETTER_CLICK_BOUND read at CALL time — strict `=== 'true'`, dark by
// default. Binds the newsletter event-click redirect to the send's lineup and
// to the URLs snapshotted on the send (security audit run 2).
function newsletterClickBoundLive() {
  return process.env.GATE_NEWSLETTER_CLICK_BOUND === 'true';
}

// GATE_NEWSLETTER_AUTO_SEND read at CALL time, strict `=== 'true'`, dark by
// default (owner 2026-10-30, option A). On, the weekly proof step queues the
// issue for its Thursday 6:00 AM ET target and the owner's copy is FYI (reply
// HOLD to skip the week); the inactive-reader check-in email queues itself.
// Off = the issue waits for an APPROVED reply. Emails the list.
function newsletterAutoSendLive() {
  return process.env.GATE_NEWSLETTER_AUTO_SEND === 'true';
}

// GATE_CAGE_TWO_SIZES read at CALL time — strict `=== 'true'`, dark by default
// (owner 2026-11-19, "cage 1000"). The pool cage has two sizes: Medium up to
// 1,000 sq ft and Large above. Writers (the property lookup, the estimate tool's
// box) emit Medium or Large only; the pricing engine keeps all four sizes so a
// saved estimate keeps its saved price. It has a gate because it changes a
// starting price. Off = four sizes exactly as before. Kill = unset.
function cageTwoSizesLive() {
  return process.env.GATE_CAGE_TWO_SIZES === 'true';
}

// GATE_PEST_PRICE_PHOTO_FACTS read at CALL time — strict `=== 'true'`, dark by
// default (owner 2026-11-21, "1, 2"). services/customer-pricing-ai.js: when the
// property lookup's only doubt is the lawn area, the customer price path hands
// the pest line the photo's shrubs, complexity and near-water facts
// (propertyInput.pestPhotoFacts; the engine's recurring pest step reads them).
// Every other line keeps today's facts. It has a gate because it changes a
// price. Off = today's prices. Kill = unset.
function pestPricePhotoFactsLive() {
  return process.env.GATE_PEST_PRICE_PHOTO_FACTS === 'true';
}

// GATE_MOSQUITO_MISTING read at CALL time (gateEnvValue: '1'/'true'/'on'), dark by
// default. The mosquito misting system pricer in the estimate engine, the
// legacy mapper's plan and install rows, and the two public price-range rows.
// Off = the services.mosquitoMisting key is ignored and output is unchanged.
// Also gates the misting system records (owner 2026-10-30): the admin-only Misting system
// panel on Customer 360 and /api/admin/misting-records (install calibration and refill
// log). Off = those routes answer 404 and the panel renders nothing.
// Also gates the customer app's Home card, GET /api/misting-system: off = `{ system: null }`
// with no read.
function mosquitoMistingLive() {
  return gateEnvValue('GATE_MOSQUITO_MISTING');
}

// GATE_DEAD_ANIMAL_REMOVAL read at CALL time (gateEnvValue: '1'/'true'/'on'), dark by
// default. NEW QUOTES ONLY: off = the estimator hides the Dead Rodent Removal & Odor
// Treatment choice and pricing a services.deadAnimalRemoval input throws a 400
// failClosed DEAD_ANIMAL_REMOVAL_GATED error, so nothing is dropped silently. A saved
// estimate that already carries the line is not re-gated: send, accept, booking and
// completion work like any rodent line.
function deadAnimalRemovalLive() {
  return gateEnvValue('GATE_DEAD_ANIMAL_REMOVAL');
}

// GATE_REVIEW_ALREADY_REVIEWED read at CALL time, strict `=== 'true'`, dark by default. The one reader for the completion panel's
// "Already left a Google review" box (GET /api/admin/reviews/send-time-preview with a serviceId) and the first review ask's second off
// reason, "Already left a review" (ReviewService.firstAskLockChoice; complete-scheduled-service.js marks the customer reviewed with the
// record). Off: the box, the preview and the saved choice are byte for byte as before. Kill: unset.
function reviewAlreadyReviewedLive() {
  return process.env.GATE_REVIEW_ALREADY_REVIEWED === 'true';
}


// GATE_COMMERCIAL_PROPOSAL_SIGN read at CALL time, strict `=== 'true'`, dark by default in every environment. The one reader
// for "Accept & sign agreement" on an authored commercial proposal: POST /api/estimates/:token/commercial-agreement
// (services/commercial-proposal-agreement.js), the `cta.commercialAgreement` block on GET /:token/data, the sign hook in
// routes/contracts-public.js and the agreement line on GET /api/admin/estimates/:id/proposal. Off: the route answers the generic 404,
// /data and the admin read carry nothing new, the sign hook is inert; every surface is byte-identical to before. On, a proposal
// recipient can sign the Commercial Pest Service Agreement online; the signed copy goes to the customer through the existing
// signed-contract email. The estimate is never accepted and no visit, invoice or charge is made. Kill: unset.
function commercialProposalSignLive() {
  return process.env.GATE_COMMERCIAL_PROPOSAL_SIGN === 'true';
}

// GATE_COMMERCIAL_AUTOPAY read at CALL time, strict `=== 'true'`, dark by default in every environment (owner 2026-10-24,
// "autopay default"). The one reader for Auto Pay as a commercial proposal payment term: the builder's Auto Pay choice and
// prefill (GET/PUT /api/admin/estimates/:id/proposal), the signing chokepoint (services/commercial-proposal-agreement.js
// agreementTermsConflict) and the Auto Pay setup step after an Auto Pay agreement is signed (routes/contracts-public.js).
// Off: Auto Pay cannot be saved or signed and every surface is as before. A proposal already saved with Auto Pay keeps
// it, prints it, and cannot be signed online. Kill: unset.
function commercialAutopayLive() {
  return process.env.GATE_COMMERCIAL_AUTOPAY === 'true';
}

// GATE_SLAB_HOME_NO_TAX read at CALL time (so a flip needs no redeploy).
function slabHomeNoTaxLive() {
  return gateEnvValue('GATE_SLAB_HOME_NO_TAX');
}

// GATE_BUILDING_USE_TAX read at CALL time (so a flip needs no redeploy).
function buildingUseTaxLive() {
  return gateEnvValue('GATE_BUILDING_USE_TAX');
}

// GATE_UNDO_MANUAL_PAYMENT read at CALL time (so a flip needs no redeploy). Strict `=== 'true'`.
function undoManualPaymentLive() {
  return process.env.GATE_UNDO_MANUAL_PAYMENT === 'true';
}

// GATE_CHECKOUT_TENDER_RECEIPT read at CALL time (so a flip needs no redeploy). Strict `=== 'true'`. On, a record-payment from the
// dispatch checkout's Cash / Check sheet (`checkoutTender: true`) queues the receipt and records exactly the amount the sheet showed.
function checkoutTenderReceiptLive() {
  return process.env.GATE_CHECKOUT_TENDER_RECEIPT === 'true';
}

// GATE_PARTIAL_PAYMENTS read at CALL time (so a flip needs no redeploy). Strict `=== 'true'`.
function partialPaymentsLive() {
  return process.env.GATE_PARTIAL_PAYMENTS === 'true';
}

// GATE_IB_RECORD_PAYMENT_PARTIAL read at CALL time. Strict `=== 'true'`. The Intelligence Bar's record_payment card may record a part of the
// balance only while this AND GATE_PARTIAL_PAYMENTS are on (recordManualPayment re-checks both when the bar marks a part).
function ibRecordPaymentPartialLive() {
  return process.env.GATE_IB_RECORD_PAYMENT_PARTIAL === 'true';
}

// GATE_TAX_SERVICE_COUNTY read at CALL time (so a flip needs no redeploy).
function taxServiceCountyLive() {
  return gateEnvValue('GATE_TAX_SERVICE_COUNTY');
}

// GATE_SLAB_BUSINESS_SITE_TAX read at CALL time (so a flip needs no redeploy).
function slabBusinessSiteTaxLive() {
  return gateEnvValue('GATE_SLAB_BUSINESS_SITE_TAX');
}

// GATE_PORTAL_CHAT_CUSTOMER_CAP read at CALL time (so a flip needs no redeploy); strict 'true'.
function portalChatCustomerCapLive() {
  return process.env.GATE_PORTAL_CHAT_CUSTOMER_CAP === 'true';
}

// GATE_PUBLIC_LLM_SHARED_CAP read at CALL time (so a flip needs no redeploy); strict 'true'.
function publicLlmSharedCapLive() {
  return process.env.GATE_PUBLIC_LLM_SHARED_CAP === 'true';
}

// GATE_PEST_INSIDER_AUTO_SEND read at CALL time, strict `=== 'true'`, dark by
// default. On: a Waves Pest Insider issue the planner built becomes a draft,
// the proof step emails the owner an FYI copy and queues it for its Thursday
// 7:00 AM ET target, and processScheduledSends sends it in the 7:00-10:00 AM
// ET window. Off (kill = unset): the planner records shadow rows only, and an
// issue the switch already queued stays queued and unsent.
function pestInsiderAutoSendLive() {
  return process.env.GATE_PEST_INSIDER_AUTO_SEND === 'true';
}

// GATE_DISCOUNT_STACKING read at CALL time — strict `=== 'true'`, NOT
// gateEnvValue's more permissive '1'/'true'/'on' case-insensitive rule,
// because this gate's documented contract (and the endpoint test locking it
// in) is that any other spelling or casing — 'TRUE', '1', unset — is off.
// The `discountStacking` gates-map entry above is for logGateStatus only;
// this is the one canonical reader every caller must use — today
// server/routes/admin-discounts.js's GET /stacking, and later whichever
// schedule/invoice slice wires an actual caller — so none of them can drift
// from what the endpoint reports (Codex pre-push audit P1: the route used
// to read the load-time gates-map value via isEnabled(), which never sees a
// flip until the process restarts).
function discountStackingLive() {
  return process.env.GATE_DISCOUNT_STACKING === 'true';
}

// GATE_INVOICE_ESTIMATE_DISCOUNT_LINES read at CALL time (strict 'true'):
// buildScheduledServiceInvoiceLines (services/invoice.js) asks it per visit.
function invoiceEstimateDiscountLinesLive() {
  return process.env.GATE_INVOICE_ESTIMATE_DISCOUNT_LINES === 'true';
}

// GATE_EMAIL_AREA_INTEL read at CALL time. Unset = the scheduler tick
// (server/services/scheduler.js) returns immediately.
function emailAreaIntelLive() {
  return process.env.GATE_EMAIL_AREA_INTEL === 'true';
}

// GATE_REPORT_PHOTO_CONTENT read at CALL time — off unless exactly 'true'
// (repo gate convention, matching discountStackingLive above). On, the AI
// report writer's grounding (POST /generate-report, admin-schedule.js) may
// include the technician's own tech-reviewed photo captions / photo summary,
// labeled as a TECHNICIAN PHOTO OBSERVATIONS block. Off, byte-identical to
// before this lane: no captions or summary reach the model. The
// `reportPhotoContent` gates-map entry above is for logGateStatus only.
function reportPhotoContentLive() {
  return process.env.GATE_REPORT_PHOTO_CONTENT === 'true';
}

// GATE_ADMIN_MFA / GATE_ADMIN_MFA_ENFORCE read at CALL time — strict
// `=== 'true'`, ships DARK. The ONLY readers (server/services/staff-mfa.js):
// off, every persisted enrollment is ignored, so unset is the kill switch and
// needs no redeploy. Enforce is honoured only while the master gate is on.
function adminMfaLive() {
  return process.env.GATE_ADMIN_MFA === 'true';
}

function adminMfaEnforceLive() {
  return adminMfaLive() && process.env.GATE_ADMIN_MFA_ENFORCE === 'true';
}

// GATE_STAFF_GOOGLE_SIGNIN read at CALL time — strict `=== 'true'`, ships
// DARK. The only reader is server/services/staff-google-signin.js; unset is
// the kill switch (no redeploy): the Google routes answer 404 and the button
// and Team tab field hide.
function staffGoogleSigninLive() {
  return process.env.GATE_STAFF_GOOGLE_SIGNIN === 'true';
}

// GATE_TYPED_DECISIONS read at CALL time — ships DARK, off unless set
// (gateEnvValue: true / 1 / on). Off, askPackage (typed-decisions/jev.js)
// returns { ok:false, reason:'gate_off' } before any provider call, so a flip
// needs no redeploy and unset is the kill.
function typedDecisionsLive() {
  return gateEnvValue('GATE_TYPED_DECISIONS');
}

// GATE_CALL_INCIDENTS read at CALL time — ships DARK, off unless set, and
// honoured only while GATE_CALL_SELF_AUDIT is on (its findings are the
// evidence). Off, the nightly adjudicator and the Sunday call proposer return
// before any read or provider call; unset is the kill, no redeploy.
function callIncidentsLive() {
  return gateEnvValue('GATE_CALL_INCIDENTS') && process.env.GATE_CALL_SELF_AUDIT === 'true';
}

// GATE_TYPED_DECISIONS_CLEF read at CALL time — ships DARK, off unless set,
// and honoured only while GATE_TYPED_DECISIONS is also live (the second
// provider answers the same packages into the same review lane). Off,
// askPackage(..., { provider: 'cloudflare' }) returns gate_off before any
// provider call; unset is the kill, no redeploy.
function typedDecisionsClefLive() {
  return typedDecisionsLive() && gateEnvValue('GATE_TYPED_DECISIONS_CLEF');
}

// GATE_VISIT_ACCESS_FLAGS read at CALL time — ships DARK, both values need
// GATE_TYPED_DECISIONS live (the sweep's answers are decision_reviews rows).
// 'shadow' and 'on' run the visit-access sweep
// (typed-decisions/visit-access-shadow.js); off, it returns before any read
// or provider call. Only 'on' shows the flags to a technician and takes their
// Right / Wrong tap (visitAccessCardsLive); 'shadow' shows nothing. Unset or
// any other value is the kill, no redeploy.
function visitAccessValue() {
  return typedDecisionsLive() ? String(process.env.GATE_VISIT_ACCESS_FLAGS || '').trim().toLowerCase() : '';
}
function visitAccessSweepLive() {
  return ['shadow', 'on'].includes(visitAccessValue());
}
function visitAccessCardsLive() {
  return visitAccessValue() === 'on';
}

// GATE_PHOTO_PRIVACY read at CALL time: 'shadow' while the variable says
// shadow AND the Clef typed-decision leg is live (the photo questions go to
// Clef only), otherwise 'off'. `suggest` and `act` are not built: any other
// value is off, so a later mode can never switch on by a typo. Unset is the
// kill, no redeploy.
function photoPrivacyMode() {
  if (!typedDecisionsClefLive()) return 'off';
  return String(process.env.GATE_PHOTO_PRIVACY || '').toLowerCase() === 'shadow' ? 'shadow' : 'off';
}

// GATE_PREPAY_MINT_PRICE_HOLD read at CALL time: 'shadow', 'true' or 'off'.
// The stamp-time price check (annual-prepay-renewals.js holdPriceDriftedRows)
// for annual prepay terms that are not a /secure pick. 'shadow' records each
// covered visit's price when a term is created and only logs a visit the
// check would hold; 'true' also holds it. Any other value is off: nothing is
// recorded or read. Unset is the kill, no redeploy.
function prepayMintPriceHoldMode() {
  const value = String(process.env.GATE_PREPAY_MINT_PRICE_HOLD || '').trim().toLowerCase();
  return value === 'shadow' || value === 'true' ? value : 'off';
}

// GATE_REPORT_WRITER_RULES read at CALL time — off unless exactly 'true'.
// On, POST /generate-report (admin-schedule.js) gives every report writer
// except lawn and tree/shrub/palm the owner rules block, withholds product
// names, rates and footage from the model, labels and scrubs customer
// messages, and screens the output for what the rules forbid
// (server/services/service-report/report-writer-rules.js). Off, prompts,
// inputs and screens are byte-identical to before this lane.
function reportWriterRulesLive() {
  return process.env.GATE_REPORT_WRITER_RULES === 'true';
}

// GATE_REPORT_BLOG_POST read at CALL time — strict `=== 'true'`, dark in
// every environment. Off, the blog search answers unavailable, a picked post
// is ignored at completion and no report shows one (frozen picks included).
function reportBlogPostLive() {
  return process.env.GATE_REPORT_BLOG_POST === 'true';
}

// GATE_REPORT_ASK_AI read at CALL time — strict `=== 'true'`, dark in every
// environment. Off, POST /api/reports/:token/ask answers with the fixed-rule
// text alone and makes no model call.
function reportAskAiLive() {
  return process.env.GATE_REPORT_ASK_AI === 'true';
}

// GATE_REPORT_PLAN_RESCHEDULE read at CALL time — strict `=== 'true'`, dark in
// every environment. On, the service report merges "Your plan" with "Your
// upcoming visits" and each visit carries a Reschedule link.
function reportPlanRescheduleLive() {
  return process.env.GATE_REPORT_PLAN_RESCHEDULE === 'true';
}

// GATE_LAWN_REPORT_CLARITY read at CALL time — strict `=== 'true'`, dark in every
// environment. On, a water-in frozen at completion with no sprinkler setup on file
// gives the amount and no minutes, and a lawn report's plan card shows only the
// next lawn visit. Off, both stay exactly as before.
function lawnReportClarityLive() {
  return process.env.GATE_LAWN_REPORT_CLARITY === 'true';
}

// GATE_BLOG_SEARCH_SUGGEST read at CALL time — strict `=== 'true'`, dark in
// every environment. Off, the blog search answers suggest:false, the
// suggestion route answers 404 and the queue claims no queued suggestion.
function blogSearchSuggestLive() {
  return process.env.GATE_BLOG_SEARCH_SUGGEST === 'true';
}

// GATE_RELAY_UNBOOKED_HANDOFF read at CALL time — ships DARK, off unless
// exactly 'true'. The one reader for Sandy's unbooked-call hand-off.
function relayUnbookedHandoffLive() {
  return process.env.GATE_RELAY_UNBOOKED_HANDOFF === 'true';
}

// GATE_VOICE_RELAY_OPENAI read at CALL time — the one reader every entry
// point into a non-Anthropic voice-relay session model must use: the session
// allowlist (relay-conversation.js's resolveSessionModel/isAllowedOverride
// Model), the eval harness (voice-relay-replay.js), and the benchmark runner
// (run-voice-relay-benchmark.js), so a candidate OpenAI model is accepted
// consistently across inbound, sandbox and eval alike. Unset (the production
// default) or any spelling other than exactly 'true' keeps every non-
// Anthropic override rejected — the existing reject → fallback → warn-once →
// stamped model_fallback_reason path applies unchanged.
function voiceRelayOpenaiLive() {
  return process.env.GATE_VOICE_RELAY_OPENAI === 'true';
}

// GATE_LEAD_INSPECTION_LINK read at CALL time — strict `=== 'true'`, same
// convention as discountStackingLive(). The `leadInspectionLink` gates-map
// entry above is for logGateStatus only; this is the one canonical reader
// every caller (the public page route, buildLeadConsultationLink, and the
// new_lead email runner) must use, so none of them can drift from what an
// admin flip actually does.
// GATE_RECURRING_SERIES_TOPUP read at CALL time — strict `=== 'true'`, same
// convention as discountStackingLive() / leadInspectionLinkLive(). The
// `recurringSeriesTopUp` gates-map entry above is for logGateStatus only;
// this is the one canonical reader the nightly cron (scheduler.js) and the
// one-shot ops script (scripts/recurring-series-topup.js) both use, so a
// flip is a live kill/enable with no redeploy and neither caller can drift
// on what "on" means.
function recurringSeriesTopUpLive() {
  return process.env.GATE_RECURRING_SERIES_TOPUP === 'true';
}

// Same live-read contract as recurringSeriesTopUpLive: a flip is a live
// kill/enable with no redeploy. Kill = unset GATE_CANCEL_RESEEDS_RECURRING.
function cancelReseedsRecurringLive() {
  return process.env.GATE_CANCEL_RESEEDS_RECURRING === 'true';
}

// GATE_RATE_REVIEW read at CALL time — strict `=== 'true'`, same convention
// as cancelReseedsRecurringLive(). The one reader for the monthly cron tick
// (scheduler.js), the batch builder (services/rate-review.js) and the admin
// routes (routes/admin-rate-review.js), so a flip is a live kill/enable
// with no redeploy. The `rateReview` gates-map entry above is for
// logGateStatus only. Kill = unset GATE_RATE_REVIEW.
function rateReviewLive() {
  return process.env.GATE_RATE_REVIEW === 'true';
}

// GATE_PLAN_RATE_LEDGER_RECONCILE read at CALL time — strict `'true'` only, so an unset variable is the
// kill switch. The one reader for the nightly tick (scheduler.js, checked before the cron lock) and the
// run itself (services/plan-rate-ledger-reconcile.js). Live only while GATE_PLAN_RATE_LEDGER is on too
// (gates.planRateLedger, the value every ledger writer reads): with the ledger advisory, lines that
// disagree with the billed rate are expected pre-flip data, not a defect, and parking them would bake
// half-collected data into the lines a later flip bills. Off = no query, no write, no alert.
function planRateLedgerReconcileLive() {
  return process.env.GATE_PLAN_RATE_LEDGER_RECONCILE === 'true' && process.env.GATE_PLAN_RATE_LEDGER === 'true';
}

// Same live-read contract. Kill = unset GATE_CANCEL_RESEED_IN_TERM (the
// reseed then appends at the series end, as before).
function cancelReseedInTermLive() {
  return process.env.GATE_CANCEL_RESEED_IN_TERM === 'true';
}

// GATE_COMMERCIAL_SUITE_SIZING read at CALL time — strict `=== 'true'`,
// same convention as recurringSeriesTopUpLive(). The one reader for both
// suite-sizing entry points (performPropertyLookup's opt-in and the
// estimator engine's own resolve), so a flip is a live kill/enable.
function commercialSuiteSizingLive() {
  return process.env.GATE_COMMERCIAL_SUITE_SIZING === 'true';
}

// GATE_CONDO_UNIT_FOLIO read at CALL time — strict `=== 'true'`, same
// convention as commercialSuiteSizingLive().
function condoUnitFolioLive() {
  return process.env.GATE_CONDO_UNIT_FOLIO === 'true';
}

function leadInspectionLinkLive() {
  return process.env.GATE_LEAD_INSPECTION_LINK === 'true';
}

// GATE_AUTO_DISPATCH_SHARED_MODEL read at CALL time via gateEnvValue (same
// convention as GATE_ROUTE_TIERS — it moves
// the numbers auto-dispatch ranks placements with, so the flip is deliberate
// in every environment and needs no redeploy). The one canonical reader for
// every entry point: candidate-slots.js (current-placement scoring + the
// writer-agreement pre-filter), scoring.js (the clustering term), and
// apply.js (the SLOT_TAKEN next-candidate fallback). The `autoDispatchSharedModel`
// gates-map entry above is for logGateStatus only.
function autoDispatchSharedModelLive() {
  return gateEnvValue('GATE_AUTO_DISPATCH_SHARED_MODEL');
}

// GATE_AUTO_DISPATCH_ARRIVAL_SEARCH read at CALL time: 'shadow', 'true' or
// 'off' (any other value; unset is the kill, no redeploy). The one canonical
// reader; the `autoDispatchArrivalSearch` gates-map entry above is for
// logGateStatus only. auto-dispatch/config.js also requires the shared model.
function autoDispatchArrivalSearchMode() {
  const value = String(process.env.GATE_AUTO_DISPATCH_ARRIVAL_SEARCH || '').trim().toLowerCase();
  return value === 'shadow' || value === 'true' ? value : 'off';
}

// GATE_AUTO_DISPATCH_DAY_RULES read at CALL time via gateEnvValue: unset is
// the kill, no redeploy. The one canonical reader for the night tool
// (auto-dispatch/config.js), the departure time (scheduling/departure-time.js)
// and the staff strip's Sunday label (find-time-hints.js). The
// `autoDispatchDayRules` gates-map entry above is for logGateStatus only.
function autoDispatchDayRulesLive() {
  return gateEnvValue('GATE_AUTO_DISPATCH_DAY_RULES');
}

// GATE_AUTO_DISPATCH_KEEP_TECH read at CALL time - strict `=== 'true'`. The
// one reader for the night run (auto-dispatch/config.js resolves it once per
// run as `config.keepTech`; candidate-slots.js and apply.js read that). The
// `autoDispatchKeepTech` gates-map entry above is for logGateStatus only.
function autoDispatchKeepTechLive() {
  return process.env.GATE_AUTO_DISPATCH_KEEP_TECH === 'true';
}

// GATE_AUTO_DISPATCH_DRY_TIME_ORDER read at CALL time - strict: exactly
// 'shadow' or 'true', anything else (unset is the kill) is 'off'. The one
// reader for auto-dispatch/dry-time.js. The `autoDispatchDryTimeOrder`
// gates-map entry above is for logGateStatus only.
function autoDispatchDryTimeOrderMode() {
  const value = process.env.GATE_AUTO_DISPATCH_DRY_TIME_ORDER;
  return value === 'shadow' || value === 'true' ? value : 'off';
}

// GATE_AUTO_DISPATCH_RAIN_TERM read at CALL time - strict: exactly 'shadow' or 'true', anything else
// (unset is the kill) is 'off'. The one reader for auto-dispatch/rain-term.js. The
// `autoDispatchRainTerm` gates-map entry above is for logGateStatus only.
function autoDispatchRainTermMode() {
  const value = process.env.GATE_AUTO_DISPATCH_RAIN_TERM;
  if (value === 'shadow') return 'shadow';
  if (value === 'true') return 'true';
  return 'off';
}

// GATE_ESTIMATE_CONSULTATION_OFFER read at CALL time — strict `=== 'true'`,
// same convention as leadInspectionLinkLive(). The `estimateConsultationOffer`
// gates-map entry above is for logGateStatus only; this is the one canonical
// reader server/services/estimate-consultation-offer.js uses. The offer
// additionally requires leadInspectionLinkLive() (the /inspection/:token page
// itself must be live too) — checked by the builder, not duplicated here.
// GATE_ESTIMATE_OFFER_TIERS read at CALL time — strict `'true'` only.
function estimateOfferTiersLive() {
  return process.env.GATE_ESTIMATE_OFFER_TIERS === 'true';
}

// GATE_ESTIMATE_DUE_FIRST_VISIT read at CALL time — strict `'true'` only, dark.
// On: an estimate-accept invoice (estimate-public.js acceptInvoiceDueDate) is due
// on the ET day of the first booked visit linked to the accept when that day is
// after today, and the reminder ladder starts on that due date
// (invoice-followups.js newSequenceAnchor). Off = due on the accept day and the
// ladder counts from the send, as before. Kill switch: unset it.
function estimateDueFirstVisitLive() {
  return process.env.GATE_ESTIMATE_DUE_FIRST_VISIT === 'true';
}

// GATE_ESTIMATE_FOLLOWUP_SERVICE_NAME read at CALL time, strict `=== 'true'`, dark (owner 2026-11-21).
// On, the engagement engine's follow-up emails take service_label from the stored delivery email's service summary
// (estimate-emailed-service-name.js), only for Pest Control, Lawn Care or both, and only while the estimate still infers
// that same summary. Off = no read and no change.
function estimateFollowupServiceNameLive() {
  return process.env.GATE_ESTIMATE_FOLLOWUP_SERVICE_NAME === 'true';
}

function estimateConsultationOfferLive() {
  return process.env.GATE_ESTIMATE_CONSULTATION_OFFER === 'true';
}

// GATE_ESTIMATE_EMAIL_CONSULTATION_OFFER read at CALL time — strict
// `=== 'true'`, same convention as estimateConsultationOfferLive(). The
// `estimateEmailConsultationOffer` gates-map entry above is for
// logGateStatus only; this is the one canonical reader
// server/services/estimate-email-consultation-offer.js uses. Like the page
// offer, this additionally requires leadInspectionLinkLive() (checked
// inside the shared estimateConsultationLead eligibility, not duplicated
// here).
function estimateEmailConsultationOfferLive() {
  return process.env.GATE_ESTIMATE_EMAIL_CONSULTATION_OFFER === 'true';
}

// GATE_ADS_NEGATIVES read at CALL time, strict `=== 'true'`, dark by default. The one reader for the negative keyword
// work (owner plan A, 2026-11-02): the owner's word list pushed to Google Ads, the advisor's words as bell rows with
// Add / Decline (kind negative_keyword), Undo, and the Ads page's /negatives routes. Off: those routes answer 404, the
// bell rows serve no button and a tap answers 409, the advisor writes no rows, the 6 AM sync skips the step and no
// Google write runs. Kill: unset.
function adsNegativesLive() {
  return process.env.GATE_ADS_NEGATIVES === 'true';
}

// GATE_ADS_HEALTH_ALERTS read at CALL time: 'shadow', 'true' or 'off' (services/ads/ads-health-alerts.js, owner
// 2026-11-05 "ALERT"). 'shadow' (trimmed, any case) reads Google and the upload log and writes one audit_log row when
// the problems change, with no alert; 'true' raises and closes the Google Ads bell and the upload row in Claude's
// queue. Anything else is off: no query. Unset is the kill.
function adsHealthAlertsMode() {
  const value = String(process.env.GATE_ADS_HEALTH_ALERTS || '').trim().toLowerCase();
  return value === 'shadow' || value === 'true' ? value : 'off';
}


// GATE_RESERVICE_FOLD read at CALL time, strict `=== 'true'`, dark (owner 2026-11-17). It has a gate because it texts a customer
// (the standard "visit moved" notice) and moves a regular plan visit. Off = every re-service booking path is as before. Kill = unset.
function reserviceFoldLive() {
  return process.env.GATE_RESERVICE_FOLD === 'true';
}
// GATE_RESERVICE_FOLD_LINK read at CALL time, strict `=== 'true'`, dark (owner 2026-11-17). It has a gate because it texts a customer
// (the one "visit moved" text) and moves a regular plan visit from a customer's own tap. Off = POST /api/public/reservice/:token is
// as before, with no lookup. Independent of GATE_RESERVICE_FOLD (the office path). Kill = unset.
function reserviceFoldLinkLive() {
  return process.env.GATE_RESERVICE_FOLD_LINK === 'true';
}

// GATE_BOOK_CAPACITY_COMMIT read at CALL time — the one canonical reader
// createSelfBooking's commit-time capacity re-check uses (server/routes/booking.js).
// The `bookCapacityCommit` gates-map entry above is for logGateStatus only.
// Also requires GATE_SCHEDULING_CAPACITY (scheduling/policy.js's capacityEnabled())
// — the call site checks both, since re-running the whole-route placement
// evaluation only makes sense once the offer itself comes from that model.
function bookCapacityCommitLive() {
  return gateEnvValue('GATE_BOOK_CAPACITY_COMMIT');
}

// GATE_SCHEDULING_CAPACITY=plan read at CALL time: plan-only mode (owner
// 2026-11-01, "A", after a 30-day back-test against truck GPS arrivals). The
// router plans each stop's on-site minutes from the owner planning table
// (scheduling/planning-minutes.js) instead of the whole hour, on every route
// path. Nothing else of capacity mode turns on: the one-hour slots, today's
// 8 PM day end, the hour grid and the one-stop-per-hour checks stay, with no
// capacity packing, slot reservations or self-serve grace —
// scheduling/policy.js capacityEnabled() reads 'plan' as off. 'true' is the
// full capacity mode, which already plans the table. The one canonical
// reader; the `schedulingPlanMinutesOnly` gates-map entry above is for
// logGateStatus only.
function schedulingPlanMinutesOnly() {
  return String(process.env.GATE_SCHEDULING_CAPACITY || '').trim().toLowerCase() === 'plan';
}

// GATE_BOOK_ARRIVAL_GRACE read at CALL time — the one canonical reader
// /book's offer builder (routes/booking.js buildBookingAvailability),
// find-time's packCapacityEnds opt-in, and createSelfBooking's commit share
// (services/scheduling/book-arrival-grace.js). The `bookArrivalGrace`
// gates-map entry above is for logGateStatus only. Callers additionally
// require bookInsertionOffersLive() (GATE_BOOK_CAPACITY_COMMIT AND
// GATE_SCHEDULING_CAPACITY) and a positive selfServeArrivalGraceMinutes().
function bookArrivalGraceLive() {
  return gateEnvValue('GATE_BOOK_ARRIVAL_GRACE');
}

// GATE_CUSTOMER_ROUTE_CHECK read at CALL time (owner 2026-10-29, "start the
// builds"): 'shadow' or 'true', anything else (unset too) is off. Returns
// 'off' | 'shadow' | 'on'. Customer-facing time lists run the dispatcher's
// 2-hour arrival-window route check as a drop-only filter
// (services/scheduling/customer-route-check.js). shadow = compute and log,
// serve today's list; on = drop only the starts that would make ANOTHER
// customer arrive after their window. Unset is the kill, no redeploy.
// GATE_CALL_CONFERENCE_PATH read at CALL time (owner 2026-11-16, "ok build all"): 'off' | 'test' | 'on'.
// test admits only the callers in CALL_CONFERENCE_TEST_CALLERS; true admits every main office ring
// (services/call-conference-path.js). Anything else, unset too, is off. Unset is the kill, no redeploy.
function callConferencePathMode() {
  const value = String(process.env.GATE_CALL_CONFERENCE_PATH || '').trim().toLowerCase();
  if (value === 'test') return 'test';
  return value === 'true' ? 'on' : 'off';
}

// GATE_CALL_WARM_TRANSFER read at CALL time, strict `=== 'true'`, dark (owner 2026-11-16, "ok build all"). Kill = unset.
function callWarmTransferLive() {
  return process.env.GATE_CALL_WARM_TRANSFER === 'true';
}

function customerRouteCheckMode() {
  const value = String(process.env.GATE_CUSTOMER_ROUTE_CHECK || '').trim().toLowerCase();
  if (value === 'shadow') return 'shadow';
  return value === 'true' ? 'on' : 'off';
}

// GATE_APP_RATING_PROMPT read at CALL time (owner 2026-11-02, "do the rating for everyone"):
// 'off' | 'shadow' | 'on'. The Waves customer app (a build with the in-app review plugin) asks
// POST /api/customer/app-rating/claim at most once a day from its home screen; the server answers
// ask=true at most once per 120 days per customer, and only after a finished visit
// (services/app-rating-prompt.js). on = the app asks the store for its rating card (the store
// decides whether it shows; Apple shows it at most three times a year); shadow = record the
// would-ask row, the app shows nothing. Unset is the kill, no redeploy. Sends no text, email or call.
function appRatingPromptMode() {
  const value = String(process.env.GATE_APP_RATING_PROMPT || '').trim().toLowerCase();
  if (value === 'shadow') return 'shadow';
  return value === 'true' ? 'on' : 'off';
}

// GATE_MULTI_TECH_CONFIRM read at CALL time — the one canonical reader for the
// tech-aware confirm-side conflict scope (scheduling/occupancy.js
// techScopedConfirmActive; owner 2026-10-30: it no longer also requires
// GATE_SCHEDULING_CAPACITY, so the gate alone scopes in hour mode, and the offer
// sites scope on capacity mode OR this gate). The `multiTechConfirm`
// gates-map entry above is for logGateStatus only.
function multiTechConfirmLive() {
  return gateEnvValue('GATE_MULTI_TECH_CONFIRM');
}

// GATE_ADS_CAPACITY_WORK_DAYS read at CALL time - strict `=== 'true'`. The one
// reader for BudgetManager.getTechCountForArea: on, a dated capacity count skips
// a technician on a date they are absent or do not work; off, every assignable
// technician counts every day (byte-identical to before).
function adsCapacityWorkDaysLive() {
  return process.env.GATE_ADS_CAPACITY_WORK_DAYS === 'true';
}

// GATE_ADS_GAP_RULE read at CALL time: 'shadow' -> 'shadow', 'true' -> 'live', anything else (unset, 'false', 'live') -> 'off'.
// BudgetManager.adjustBudgets and the /api/admin/ads/gap-rule routes read it. Off = the one-day capacity rule, byte-identical.
function adsGapRuleMode() {
  const v = String(process.env.GATE_ADS_GAP_RULE || '').trim().toLowerCase();
  if (v === 'shadow') return 'shadow';
  if (v === 'true') return 'live';
  return 'off';
}

// GATE_TECH_WORK_DAYS read at CALL time - strict `=== 'true'`. The one reader for
// technicians.work_days (services/technician-eligibility.js): on, a technician
// is skipped by slot offers and automatic placement on a day they do not work;
// off, work_days is ignored everywhere (byte-identical to before).
function techWorkDaysLive() {
  return process.env.GATE_TECH_WORK_DAYS === 'true';
}

// GATE_TECH_SHIFT_HOURS read at CALL time - strict `=== 'true'`. The one reader for
// technicians.shift_start / shift_end (services/technician-eligibility.js
// loadTechShifts); off, the hours are ignored everywhere (byte-identical to before).
function techShiftHoursLive() {
  return process.env.GATE_TECH_SHIFT_HOURS === 'true';
}

// GATE_TECH_JOB_TYPE_CHECKS read at CALL time - strict `=== 'true'`. The one reader for the
// catalog-first job type of a visit (services/technician-capabilities.js) and the office
// "set to Off for this job type" warning (services/technician-eligibility.js): off, both
// are byte-identical to before.
function techJobTypeChecksLive() {
  return process.env.GATE_TECH_JOB_TYPE_CHECKS === 'true';
}

// GATE_SECOND_TECH_LOWS read at CALL time - strict `=== 'true'`. The one reader for census
// lows L1 (admin dashboard tech utilization counts assignable staff on their work days,
// routes/admin-dashboard.js) and L3 (Intelligence Bar schedule tools resolve a technician
// by name through resolveTechnicianByName, services/intelligence-bar/schedule-tools.js):
// off, both are byte-identical to before.
function secondTechLowsLive() {
  return process.env.GATE_SECOND_TECH_LOWS === 'true';
}

// GATE_ALERT_CATALOG read at CALL time: 'watch' or 'off' (NotificationService.create). 'watch' (trimmed, any
// case) writes one audit_log row per Eastern day per distinct admin alert the bell policy silences, and
// refuses nothing. Anything else is off: no read, no write. Unset is the kill.
function alertCatalogMode() {
  return String(process.env.GATE_ALERT_CATALOG || '').trim().toLowerCase() === 'watch' ? 'watch' : 'off';
}

// GATE_PROMISE_RECORD_EVIDENCE read at CALL time: 'shadow', 'true' or 'off' (services/sms-commitment-fulfillment.js
// and sms-operational-actions.js). 'shadow' (trimmed, any case) records what would change and changes nothing;
// 'true' applies it. Anything else is off. Unset is the kill.
function promiseRecordEvidenceMode() {
  const value = String(process.env.GATE_PROMISE_RECORD_EVIDENCE || '').trim().toLowerCase();
  return value === 'shadow' || value === 'true' ? value : 'off';
}

// GATE_AUTOPAY_HOLD_TIMEOUT read at CALL time: 'shadow', 'true', 'charge' or 'off' (releaseStaleAutopayHolds in
// services/invoice-followups.js). 'shadow' (trimmed, any case) records what would be released and
// changes nothing; 'true' releases stale Auto Pay holds; 'charge' (owner 2026-10-28) charges the customer's
// saved Auto Pay card or bank for a stale hold first, and releases it only when that charge was declined or
// refused. 'charge' moves money: the owner flips it. Anything else is off: no query. Unset is the kill.
function autopayHoldTimeoutMode() {
  const value = String(process.env.GATE_AUTOPAY_HOLD_TIMEOUT || '').trim().toLowerCase();
  return value === 'shadow' || value === 'true' || value === 'charge' ? value : 'off';
}

// GATE_SERVICE_LINE_MAP read at CALL time: 'shadow', 'live' or 'off' (exactly, trimmed, any
// case). 'shadow' lets the six booking choice points record what the service-line map
// (services/scheduling/line-technician.js) would pick next to what was actually chosen, in
// service_line_pick_shadow. 'live' (build 4) keeps those rows and also makes the map pick:
// a mapped line's new work goes to its home technician, else its gap technician
// (lineOfferRanking / pickLineTechnician). Anything else, 'true' included, is off: no
// resolver call, no query. Unset is the kill, no redeploy.
function serviceLineMapMode() {
  const value = String(process.env.GATE_SERVICE_LINE_MAP || '').trim().toLowerCase();
  return value === 'shadow' || value === 'live' ? value : 'off';
}

// GATE_UNASSIGNED_VISIT_GUARD read at CALL time - strict `=== 'true'`. On: the office create
// modal's Auto technician choice resolves a real technician (or says it could not), and the
// daily 6:10 PM ET check reports timed unassigned visits in the next 3 days. Off = byte-identical.
function unassignedVisitGuardLive() {
  return process.env.GATE_UNASSIGNED_VISIT_GUARD === 'true';
}

// GATE_TERRITORY_ROUTING read at CALL time - strict `=== 'true'`. On: the service-line map
// (services/scheduling/line-technician.js) makes the technician who owns a visit's ZIP
// (territory_zips) the home technician of a pest, mosquito, rodent or termite line, in the
// map's shadow rows and live picks alike. Off = the line map byte-identical, no territory query.
function territoryRoutingLive() {
  return process.env.GATE_TERRITORY_ROUTING === 'true';
}

// GATE_TERRITORY_NIGHT_RUN read at CALL time - strict `=== 'true'`. On: the auto-dispatch night
// run (services/auto-dispatch/candidate-slots.js) keeps only the territory technician's slots
// for an unassigned pest, mosquito, rodent or termite visit whose ZIP has one (territory_zips).
// Off = byte-identical, no territory query.
function territoryNightRunLive() {
  return process.env.GATE_TERRITORY_NIGHT_RUN === 'true';
}


// Fresh annual contracts require the term-aware cancellation path. Read both
// switches at call time so pricing, availability and delivery agree.
function termiteAnnualPlanSelectionEnabled() {
  return gateEnvValue('GATE_TERMITE_ANNUAL_PLAN') && gateEnvValue('GATE_CANCEL_FLOW_V2');
}

// GATE_PORTAL_PLAN_START read at CALL time, strict `=== 'true'`, dark (owner 2026-11-19). It has a gate because it shows
// a bookable price and leads to card capture and booking. Off = POST /api/requests/start-plan answers 404 and the
// pricing answer carries no planStart hint. Kill = unset.
function portalPlanStartLive() {
  return process.env.GATE_PORTAL_PLAN_START === 'true';
}

// Timestamp-valued gate parsed at CALL time (rollout EPOCHS such as
// GATE_PEST_STRANDED_RECOVERY). STRICT: a full ISO-8601 timestamp WITH an
// explicit offset (`2026-08-28T14:00:00Z` / `2026-08-28T10:00:00-04:00`)
// → Date; anything else — unset, a bare date, an offset-less local time
// (Railway would read it as UTC and open the gate hours early), a number,
// a locale string — → null (fail closed: an ambiguous value never enables
// anything).
// The regex lives INSIDE the function (codex r4 P1): the `gates` object
// above evaluates gateEnvTimestamp() at module load, and a module-level
// const declared below it would be in its temporal dead zone — the server
// would fail to boot exactly when the gate is set. Calendar components are
// round-trip validated (r4 P2): `2026-02-30T…` is ISO-shaped but JS would
// normalise it to March 2 — an impossible date fails closed instead.
function gateEnvTimestamp(envName) {
  const raw = String(process.env[envName] || '').trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.exec(raw);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4], m[5], m[6] || '00'].map(Number);
  const calendar = new Date(Date.UTC(y, mo - 1, d));
  if (calendar.getUTCFullYear() !== y || calendar.getUTCMonth() !== mo - 1 || calendar.getUTCDate() !== d) return null;
  if (h > 23 || mi > 59 || s > 59) return null;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

// Same live-read convention for the #4899 emergency second opinion.
function askWavesEmergencyCheckLive() {
  return process.env.GATE_ASK_WAVES_EMERGENCY_CHECK === 'true';
}

// GATE_ASK_WAVES_JEV_CHECK read at CALL time: 'shadow', 'enforce' or 'off'.
// Anything else (unset, 'true', a typo) is off, so a mode can never switch on
// by accident; unset is the kill, no redeploy. askPackage itself still needs
// GATE_TYPED_DECISIONS.
function askWavesJevCheckMode() {
  const mode = String(process.env.GATE_ASK_WAVES_JEV_CHECK || '').trim().toLowerCase();
  return mode === 'shadow' || mode === 'enforce' ? mode : 'off';
}

// GATE_VISIT_PREP_PHOTOS read at CALL time — strict `=== 'true'`, same
// convention as estimateConsultationOfferLive(). The one canonical reader
// for every entry point (appointment-public.js's new POST + the GET's
// additive prepPhotos summary, and services/visit-prep.js's eligibility
// check) so a flip or an unset kill needs no restart. The `visitPrepPhotos`
// gates-map entry above is for logGateStatus only.
function visitPrepPhotosLive() {
  return process.env.GATE_VISIT_PREP_PHOTOS === 'true';
}

// GATE_CALL_LEAD_FORM_ADDRESS_STREET_LEVEL read at CALL time — strict
// `=== 'true'`, ships DARK (owner ruling 2026-09-30). The one canonical reader
// for call-recording-processor.js's on-file verdict path: on, a web-form lead's
// on-file address Google confirms only to the street may still satisfy the
// on-file address rule (the booking is held pending for the office). Off, byte-identical
// to before — the verdict path never looks at street-level matches.
function callLeadFormAddressStreetLevelLive() {
  return process.env.GATE_CALL_LEAD_FORM_ADDRESS_STREET_LEVEL === 'true';
}

// GATE_BOOK_PREFERRED_TIME read at CALL time — strict `=== 'true'`, dark in
// every environment (owner 2026-09-29). The one canonical reader for the
// /book "Can't find a time?" block: POST /api/booking/preferred-time answers
// the generic 404 while it is off, and GET /api/booking/config only tells the
// page to render the block while it is on.
function bookPreferredTimeLive() {
  return process.env.GATE_BOOK_PREFERRED_TIME === 'true';
}

// GATE_LAWN_WATERING_RULE read at CALL time (same 1/true/on convention as
// gateEnvValue). The one canonical reader for the lawn report's watering
// instruction: report-data.js builds it from the frozen product rules and
// hands it to buildLawnReportV2. Off = the report payload is byte-identical
// to before (no banner, no product_instruction aftercare, no afterHold plan).
function lawnWateringRuleLive() {
  return gateEnvValue('GATE_LAWN_WATERING_RULE');
}

// GATE_LAWN_WATERING_FORECAST read at CALL time (same 1/true/on convention as
// gateEnvValue). Lawn report rebuild P30: the forecast-aware water-in sentence
// frozen at completion and the live-view rain close-out. Needs the watering
// instruction (GATE_LAWN_WATERING_RULE) to exist at all. Off = the write gate
// reads no forecast, the payload and PDF are byte-identical.
function lawnWateringForecastLive() {
  return gateEnvValue('GATE_LAWN_WATERING_FORECAST');
}

// GATE_LAWN_WATERING_TEXT_FORECAST read at CALL time (same 1/true/on convention
// as gateEnvValue). Owner 2026-10-22: the forecast sentence needs both sources
// (Open-Meteo amount + NWS "rain likely"), a timed hold then a water-in gets it
// for rain after the hold, and the watering text carries it. Needs
// GATE_LAWN_WATERING_FORECAST. Off = today's forecast sentence, byte for byte.
function lawnWateringTextForecastLive() {
  return gateEnvValue('GATE_LAWN_WATERING_TEXT_FORECAST');
}

// GATE_LAWN_WATERING_TEXT_HOURS read at CALL time, strict `=== 'true'`, dark in every environment (it changes a live
// customer text, owner 2026-12-03 Option 1A). The short watering text names the lawful morning window (12:01 to 4 AM
// during SWFWMD Phase III, or 6 AM once allowed) instead of the clock deadline. Off = no extra reads, legacy text byte for byte.
function lawnWateringTextHoursLive() {
  return process.env.GATE_LAWN_WATERING_TEXT_HOURS === 'true';
}

// GATE_LAWN_WATERING_TEXT_VOICE read at CALL time, strict `=== 'true'`, dark in every environment (it changes a live
// customer text, owner 2026-12-04 "ok good"). Sends the natural deterministic tech-voice lawn watering text with the
// completing tech's first name and the condition-only "people and pets" keep-off line first (from verified
// frozenReentryForRecord), strictly GSM-7 within 2 segments. Off = no extra reads, legacy text byte for byte.
function lawnWateringTextVoiceLive() {
  return process.env.GATE_LAWN_WATERING_TEXT_VOICE === 'true';
}

// GATE_MANUAL_ACCEPT_CONSUMER_NOTICE_SEND read at CALL time (same 1/true/on
// convention as gateEnvValue). Owner 2026-10-26: a phone sale the office marks
// accepted gets the FDACS-13692 by email and text. Off = nothing is sent.
function manualAcceptConsumerNoticeSendLive() {
  return gateEnvValue('GATE_MANUAL_ACCEPT_CONSUMER_NOTICE_SEND');
}

// GATE_MANUAL_ACCEPT_CONSUMER_NOTICE_RECONCILE read at CALL time (same 1/true/on
// convention as gateEnvValue): the daily run re-sends a Mark accepted notice a
// restart lost. Off = no catch-up.
function manualAcceptConsumerNoticeReconcileLive() {
  return gateEnvValue('GATE_MANUAL_ACCEPT_CONSUMER_NOTICE_RECONCILE');
}

// GATE_LAWN_COVERAGE_HIDE_DEFAULT_ZONES read at CALL time (same 1/true/on
// convention as the other lawn report gates). Live: the lawn write gate freezes
// the coverage verdict at completion, and a render hides the coverage section
// (the A-D perimeter list under a satellite photo claimed marks nobody made)
// only when that frozen verdict says defaults only. No frozen verdict = shown as
// before. Off = the payload is byte-identical to before.
function lawnCoverageHideDefaultZonesLive() {
  return gateEnvValue('GATE_LAWN_COVERAGE_HIDE_DEFAULT_ZONES');
}

// GATE_LAWN_PROGRAM_DETAIL read at CALL time. Live (beside
// the month sentence it sits under): snapshot.seasonalDetail
// carries the month's whyNow line (lawn-program-line.js PROGRAM_DETAIL_V13).
// Off = byte-identical payload.
function lawnProgramDetailLive() {
  // Strict 'true' only (codex #6091 r1). The detail renders in the lead
  // layout's "This time of year" card.
  return process.env.GATE_LAWN_PROGRAM_DETAIL === 'true';
}

// GATE_LAWN_VISIT_MEMORY read at CALL time (same 1/true/on convention as
// gateEnvValue). The one canonical reader for the lawn treatment memory:
// report-data.js freezes the visit's entry and attaches reportV2.sinceLast only
// while it is live. Off = no reads, no writes, byte-identical payload.
function lawnVisitMemoryLive() {
  return gateEnvValue('GATE_LAWN_VISIT_MEMORY');
}

// GATE_LAWN_PAIRED_RECHECK read at CALL time (same 1/true/on convention as
// gateEnvValue). The one canonical reader for the paired-photo recheck
// (services/lawn-paired-recheck.js). THREE prerequisites, all required:
// GATE_LAWN_VISIT_MEMORY (it writes onto that store's frozen entry) and
// GATE_LAWN_PROPERTY_HISTORY (the prior visit exists only from the
// property-scoped history; without it the first render freezes sinceLast: null
// and the one chance this visit has to be rechecked would be spent for good).
// With any of them off it reports off: no hook, no extra model call, no photo
// read, no stored field, byte-identical payload.
function lawnPairedRecheckLive() {
  return gateEnvValue('GATE_LAWN_PAIRED_RECHECK') && lawnVisitMemoryLive() && gateEnvValue('GATE_LAWN_PROPERTY_HISTORY');
}

// GATE_LAWN_RAINFAST_WATCH read at CALL time (same 1/true/on convention as
// gateEnvValue). Lawn report rebuild P31: the rainfast breach watch
// (service-report/lawn-rainfast-watch.js). It writes onto the frozen visit
// memory entry, so GATE_LAWN_VISIT_MEMORY is a prerequisite. Off, or with the
// memory off: no weather read, no write, byte-identical payload.
function lawnRainfastWatchLive() {
  return gateEnvValue('GATE_LAWN_RAINFAST_WATCH') && lawnVisitMemoryLive();
}

// GATE_LAWN_DIAGNOSTIC_EVIDENCE read at CALL time (same 1/true/on convention).
function lawnDiagnosticEvidenceLive() {
  return gateEnvValue('GATE_LAWN_DIAGNOSTIC_EVIDENCE');
}

// GATE_LAWN_WATERING_SMS read at CALL time — strict `=== 'true'`, dark in every
// environment (customer messaging, explicit opt-in; owner 2026-09-30). The one
// canonical reader for the separate lawn watering text sent after the lawn
// completion text (services/service-report/lawn-watering-sms.js). The send
// also requires lawnWateringRuleLive(): no frozen instruction exists without
// it. Off = no extra reads and no structured_notes writes on completion.
function lawnWateringSmsLive() {
  return process.env.GATE_LAWN_WATERING_SMS === 'true';
}

// GATE_LAWN_WATERING_EVERY_VISIT read at CALL time — strict `=== 'true'`, dark
// in every environment (customer messaging, owner 2026-10-22). The one
// canonical reader for the every-combination watering rules: target rules and
// the label-first same-day rule when the instruction is built
// (service-report/report-data.js), and the "no watering change" text plus the
// office alert when the watering text goes out (lawn-watering-sms.js).
// It needs GATE_LAWN_WATERING_RULE: that kill switch off reads it as off
// everywhere, so the report and every other caller are back to the contracted
// payload (docs/public-route-contracts.md). The text and its office alert also
// need GATE_LAWN_WATERING_SMS, which lawn-watering-sms.js checks first.
function lawnWateringEveryVisitLive() {
  return process.env.GATE_LAWN_WATERING_EVERY_VISIT === 'true' && lawnWateringRuleLive();
}

// GATE_CALL_ADDRESS_ONFILE_ASSIST read at CALL time — strict `=== 'true'`, off
// by default. The one canonical reader for
// server/services/address-validation/onfile-assist.js. Off, the call pipeline
// is byte-identical: no extra street candidate, no on-file locality line, no
// out-of-state reclassification. The gates-map entry above is for
// logGateStatus only.
function callAddressOnFileAssistLive() {
  return process.env.GATE_CALL_ADDRESS_ONFILE_ASSIST === 'true';
}

// GATE_CALL_ROUTE_SPELLING_RETRY read at CALL time — strict `=== 'true'`, off
// by default. The one canonical reader for
// server/services/address-validation/recovery.js. Off, street recovery is
// byte-identical: no extra Address Validation request. The gates-map entry
// above is for logGateStatus only.
function callRouteSpellingRetryLive() {
  return process.env.GATE_CALL_ROUTE_SPELLING_RETRY === 'true';
}

// GATE_LAWN_ASSESSMENT_REFEREE read at CALL time — ships DARK, off unless
// exactly 'true' (owner ruling 2026-09-29). ONE gate covers both the GPT-6 Sol
// second opinion and the Claude Fable name referee in
// lawn-visit-assessment.js's analyzeVisit (the second opinion exists only to
// feed the referee). Off, analyzeVisit is byte-identical to the single
// Gemini -> Sol fallback chain: no extra call, same return shape.
function lawnAssessmentRefereeLive() {
  return process.env.GATE_LAWN_ASSESSMENT_REFEREE === 'true';
}

// GATE_BILLING_EMAIL_DETAILS read at CALL time — ships DARK, off unless exactly
// 'true' (owner-approved 2026-09-29). ONE gate covers every change of the
// billing-email-details lane: the extra detail rows on invoice.sent /
// invoice.receipt / billing.notice / billing.receipt_notice, the card label,
// attempt date and armed retry date on payment.failed, the Property row on the
// estimate follow-ups. The template
// blocks are variable-driven, so with the gate off no sender fills the new
// variables and every email renders exactly as before.
function billingEmailDetailsLive() {
  return process.env.GATE_BILLING_EMAIL_DETAILS === 'true';
}

// GATE_ESTIMATE_TWO_HOUR_EMAIL_STOPS read at CALL time, strict `=== 'true'`, dark (owner 2026-11-21).
// On, the 2-hour estimate_sent email (automation-runner.js, step 0) is not sent and its enrollment ends when the estimate is
// final (archived, declined, accepted, expired, void, past its expiry), opted out of follow-ups, or the customer replied since the
// send that enrolled them. It sends no new message and changes no words. Off = no email or stop changes.
function estimateTwoHourEmailStopsLive() {
  return process.env.GATE_ESTIMATE_TWO_HOUR_EMAIL_STOPS === 'true';
}

// GATE_NEW_LEAD_DRIP_STEPS read at CALL time, strict `=== 'true'`, dark (owner 2026-11-24).
// On, the new_lead sequence (automation-runner.js) continues past step 0 into its price email (step 1) and its one-question email
// (step 2), each with the stops in services/new-lead-drip-stops.js. Off = the runner never loads those steps: an enrollment ends
// after step 0 exactly as before, and an enrollment already waiting on step 1 ends without a send.
function newLeadDripStepsLive() {
  return process.env.GATE_NEW_LEAD_DRIP_STEPS === 'true';
}

// GATE_ESTIMATE_REPLY_PAUSE_SINCE_ESTIMATE read at CALL time, strict `=== 'true'`, dark (owner 2026-11-21).
// On, the 14-day reply pause on the engagement engine's follow-up EMAILS (estimate-follow-up.js hasRepliedRecently, called with
// { sinceEstimate: true } by estimate-engagement-engine.js only) counts only messages since the estimate was made, for a person who
// has been sent no other estimate (same customer record, same phone in any format, or an address a reply can come from); a message from before the estimate existed no longer skips them. The text stages, the deferred text
// replay and the payment-step follow-up (safetyGate) keep the full 14 days. Off = today's window. It sends no message by itself.
function estimateReplyPauseSinceEstimateLive() {
  return process.env.GATE_ESTIMATE_REPLY_PAUSE_SINCE_ESTIMATE === 'true';
}

// GATE_BILLING_MONTHLY_CATCHUP read at CALL time — ships DARK, off unless exactly 'true'
// (owner 2026-11-06, O1 "bill each missed day of this month"). On, the 10:29 / 14:29 ET
// catch-up ticks bill each missed ET date of this month after the billing-monthly bookmark
// (services/billing-monthly-catchup.js). Off, the catch-up ticks read and charge nothing.
function billingMonthlyCatchupLive() {
  return process.env.GATE_BILLING_MONTHLY_CATCHUP === 'true';
}

// GATE_PAYER_INVOICE_SMS read at CALL time — ships DARK, off unless exactly 'true' (owner
// 2026-11-01). On, a payer-billed invoice whose email the provider accepted for the payer's
// AP inbox also texts the same pay link to that payer's ap_phone (services/payer-invoice-sms.js,
// purpose payer_payment_link). Off, no payer text is ever built or sent.
function payerInvoiceSmsLive() {
  return process.env.GATE_PAYER_INVOICE_SMS === 'true';
}

// GATE_IB_CANCEL_APPOINTMENT read at CALL time — strict `=== 'true'`, same
// convention as discountStackingLive(). The one canonical reader for both
// entry points that need to know whether the Intelligence Bar may
// card-confirm a visit cancellation: proposePendingWrite (proposal site) and
// /confirm-action (confirm site) in routes/admin-intelligence-bar.js. Off =
// byte-identical to before this lane — cancel_appointment always refuses to
// the Dispatch screen (CANCEL_NOT_CARD_CONFIRMABLE_MESSAGE). The
// `ibCancelAppointment` gates-map entry above is for logGateStatus only.
function ibCancelAppointmentLive() {
  return process.env.GATE_IB_CANCEL_APPOINTMENT === 'true';
}

// GATE_IB_CANCEL_WITH_EFFECTS read at CALL time — strict `=== 'true'`, dark by default, and live only while
// GATE_IB_CANCEL_APPOINTMENT is also on. On: the bar cancels a visit that has an invoice, an inspection credit or a
// linked follow-up visit by replaying the Dispatch cancel handler (admin-dispatch.js cancelServiceFromBar). Off: the
// bar refuses those visits exactly as before.
function ibCancelWithEffectsLive() {
  return ibCancelAppointmentLive()
    && process.env.GATE_IB_CANCEL_WITH_EFFECTS === 'true';
}

// GATE_IB_SERIES_MOVE read at CALL time, strict `=== 'true'`, dark by default. On (with collective moves on): the bar's
// reschedule_appointment moves a recurring-plan visit with its later visits through a card that lists each visit's
// old and new date, and Confirm runs the Dispatch board's staff move (admin-dispatch.js planVisitMoveForStaff). Off:
// the bar refuses that move (collective_move_unsupported) exactly as before.
function ibSeriesMoveLive() {
  return process.env.GATE_IB_SERIES_MOVE === 'true';
}

// GATE_LEAD_EMAIL_LINKS read at CALL time — strict `=== 'true'`, dark by
// default. Read-only: widens which email_messages rows the Customer Activity
// timeline lists (mail sent to the customer's lead / estimate before they
// converted). Nothing is sent or written.
function leadEmailLinksLive() {
  return process.env.GATE_LEAD_EMAIL_LINKS === 'true';
}

// GATE_HOME_LINE read at CALL time — strict `=== 'true'`. The canonical
// reader for the customer home line (twilio.js deriveOutboundNumber and the
// home-line sweep); the `homeLine` gates-map entry above is for
// logGateStatus only.
function homeLineLive() {
  return process.env.GATE_HOME_LINE === 'true';
}

// GATE_LIVE_CALL_UPSET_ALERT reader for bell-banners.js (kind live_call_upset); strict `=== 'true'`, dark.
function liveCallUpsetAlertLive() {
  return process.env.GATE_LIVE_CALL_UPSET_ALERT === 'true';
}

// GATE_IN_PERSON_CARD read at CALL time — strict `=== 'true'`, dark in every
// environment. The canonical reader for the in-person card route and the
// booking window's "Customer saves it here, now" choice.
function inPersonCardLive() {
  return process.env.GATE_IN_PERSON_CARD === 'true';
}

// GATE_SMS_LINK_WRAP read at CALL time — strict `=== 'true'`, same convention
// as visitPrepPhotosLive(). The canonical reader for the sendCustomerMessage
// choke point's portal-link wrap (services/messaging/sms-link-wrap.js). Off =
// every SMS body byte-identical to before; the `smsLinkWrap` gates-map entry
// above is for logGateStatus only.
function smsLinkWrapLive() {
  return process.env.GATE_SMS_LINK_WRAP === 'true';
}

// GATE_VISIT_PREP_PEST_READ read at CALL time — strict `=== 'true'`, own
// switch INSIDE the visit-prep gate (scope doc §5.6: "the read adapter has
// its own switch inside the gate so the pipe can go live before the
// read"). ALSO requires visitPrepPhotosLive() — the read has no meaning
// without the foundation it rides on, and a stray env flip of this gate
// alone (with the foundation gate unset) must not turn anything on. The
// canonical reader for services/visit-prep-pest-read.js; the
// visitPrepPestRead gates-map entry above is for logGateStatus only.
function visitPrepPestReadLive() {
  // Also needs the technician facts surface (GATE_VISIT_FACTS, read the
  // same way as previsit-brief.js visitFactsGateEnabled), the only place a
  // read is shown: without it a paid read would be invisible (Codex #5305 r8).
  return process.env.GATE_VISIT_PREP_PEST_READ === 'true' && visitPrepPhotosLive()
    && process.env.GATE_VISIT_FACTS === 'true';
}

// GATE_VISIT_PREP_PLANT_READ read at CALL time — strict `=== 'true'`, own
// switch, sibling of visitPrepPestReadLive() for the lawn / tree & shrub
// counterpart (photo-id-v2/plant-engine.js's identifyPlantV2 — merged L3,
// no customer route yet; this lane's own daily-cap claim is its only
// runtime caller today). ALSO requires visitPrepPhotosLive() and
// GATE_VISIT_FACTS, same convention and same reason as the pest read gate.
// The canonical reader for services/visit-prep-plant-read.js; the
// visitPrepPlantRead gates-map entry above is for logGateStatus only.
function visitPrepPlantReadLive() {
  return process.env.GATE_VISIT_PREP_PLANT_READ === 'true' && visitPrepPhotosLive()
    && process.env.GATE_VISIT_FACTS === 'true';
}

// GATE_VISIT_PREP_READ_SWEEP read at CALL time — strict `=== 'true'`, same
// convention as visitPrepPestReadLive(). The canonical reader for
// services/visit-prep-pest-read-sweep.js. ALSO requires
// a live read engine — visitPrepPestReadLive() or visitPrepPlantReadLive()
// (each cascades to visitPrepPhotosLive() and GATE_VISIT_FACTS) — a stray
// flip of this gate alone, with both read lanes dark, must retry nothing.
// The sweep re-dispatches through visit-prep-read-dispatch.js, which runs
// only the live engines. The visitPrepReadSweep gates-map
// entry above is for logGateStatus only.
function visitPrepReadSweepLive() {
  return process.env.GATE_VISIT_PREP_READ_SWEEP === 'true' && (visitPrepPestReadLive() || visitPrepPlantReadLive());
}

// GATE_STAMPED_ZERO_FREE read at CALL time — strict `=== 'true'`, same
// convention as discountStackingLive(). The canonical reader for
// billing-lane.js's hasAuthoritativeZeroPrice (widens it to ANY stamped 0,
// not just the discount-engine provenance shape) and for the handful of
// charge-fallback sites that compute a visit's amount without going
// through that resolver. Off = byte-identical to today everywhere.
function stampedZeroFreeLive() {
  return process.env.GATE_STAMPED_ZERO_FREE === 'true';
}

// GATE_PAY_AFTER_FIRST_VISIT read at CALL time — strict `=== 'true'`, dark in
// every environment. The canonical reader for estimate-public.js's SSR
// pay-after-first-visit wording (renderPage opts.payAfterFirstVisitCopy) and
// recurring-card-on-file.js's payAfterFirstVisitCardRail(). Copy only: it moves
// no money and sends no message. Off = byte-identical to today.
function payAfterFirstVisitLive() {
  return process.env.GATE_PAY_AFTER_FIRST_VISIT === 'true';
}

// Per-item sub-gates of GATE_PAY_AFTER_FIRST_VISIT, read at CALL time — each
// strict `=== 'true'` on its own var AND the master gate, so one item can
// roll out (or be killed) without the others and nothing is live while the
// master is off. Dark in every environment.
function pafExistingCustomersLive() {
  return payAfterFirstVisitLive() && process.env.GATE_PAF_EXISTING_CUSTOMERS === 'true';
}
function pafSetupFeeLive() {
  return payAfterFirstVisitLive() && process.env.GATE_PAF_SETUP_FEE === 'true';
}
function pafPrepayLive() {
  return payAfterFirstVisitLive() && process.env.GATE_PAF_PREPAY === 'true';
}
function pafTermiteLive() {
  return payAfterFirstVisitLive() && process.env.GATE_PAF_TERMITE === 'true';
}

// ADMIN_ALERT_RELEVANCE read at CALL time — the one lane that ships LIVE:
// on unless set to exactly 'off', 'false' or '0' (case-insensitive), so an
// unset env is the live state and the env is a pure kill switch (owner
// ruling 2026-09-28, rule 14). The canonical reader for
// admin-alert-relevance.js's periodic sweep and for the ring-time check
// notification-service.js's createPlainAdmin runs through the existing
// ringGate seam. Off = byte-identical to before everywhere.
function adminAlertRelevanceLive() {
  return !['off', 'false', '0'].includes(String(process.env.ADMIN_ALERT_RELEVANCE ?? '').trim().toLowerCase());
}

// ALERT_EPISODES read at CALL time — ships LIVE: on unless set to exactly
// 'off', 'false' or '0' (case-insensitive), so an unset env is the live state
// and the env is a pure kill switch (owner-approved scope 2026-09-29, rule
// 14). The canonical reader for the schedule-integrity watchdog's alert
// episodes: each of its four classes closes its own bell when the problem is
// fixed (notification-service's closeAdminAlertKeys) and rings again when the
// problem comes back (raiseAdminAlertWithReopen). Off = byte-identical to
// before: no close pass, no reopen, the same notifyAdmin calls.
function alertEpisodesLive() {
  return !['off', 'false', '0'].includes(String(process.env.ALERT_EPISODES ?? '').trim().toLowerCase());
}

// GATE_TECH_LOGIN_PRIVACY read at CALL time (so a flip needs no redeploy); strict 'true'.
function techLoginPrivacyLive() {
  return process.env.GATE_TECH_LOGIN_PRIVACY === 'true';
}

// GATE_ESTIMATE_SLOT_ONE_PER_HOUR read at CALL time (so a flip needs no redeploy); strict 'true'.
function estimateSlotOnePerHourLive() {
  return process.env.GATE_ESTIMATE_SLOT_ONE_PER_HOUR === 'true';
}

// GATE_LEAD_DRAFT_PROPERTY_LOOKUP read at CALL time (so a flip needs no redeploy); strict 'true'.
function leadDraftPropertyLookupLive() {
  return process.env.GATE_LEAD_DRAFT_PROPERTY_LOOKUP === 'true';
}

// GATE_WIZARD_SUPERSEDES_FORM_DRAFT read at CALL time; strict 'true', dark by default (owner 2026-11-21, "build").
// On, a phone's untouched web-form shell drafts (same contact, same property, no price, never written again, never
// sent, viewed, scheduled, claimed or linked to a lead, no clarify ask waiting) do not block the quote wizard when
// they are every open estimate of the phone: the wizard writes its own estimate, so the person gets the booking
// link and the booking text. The shell is only read, never changed. Rule: onlyUntouchedWebFormShellsOpen
// (services/estimate-automation-duplicates.js); reader: routes/public-quote.js. It has a gate because the booking
// text is a text to a customer. Off = the shell blocks as before. Kill = unset.
// Second reader: services/lead-address-unverified.js streetKeyNoUnit. On, the shared street key folds six name words
// wherever they stand in the street name (Point, Glen, Grove, Beach, Vista, Shores), so the rule above and every
// other check on that key (county-roll hold, county-record vouch, website-quote withdrawal, staff correction,
// draft-retire sweep) read "Sample Pt Dr" and "Sample Point Dr" as one street. Off = the key is as before.
function wizardSupersedesFormDraftLive() {
  return process.env.GATE_WIZARD_SUPERSEDES_FORM_DRAFT === 'true';
}

// GATE_SMS_LEDGER_STALL_FEED read at CALL time — strict opt-in via gateEnvValue, dark. Owner 2026-11-01. Read by
// sms-pathology-ledger.js (the nightly judge-v2 feed and the base-identity count, which sms-prompt-autopromote.js uses
// for its proposal version match). Off = byte-identical to before. Sends, holds and changes nothing on its own.
function smsLedgerStallFeedLive() {
  return gateEnvValue('GATE_SMS_LEDGER_STALL_FEED');
}

// ADMIN_BODY_GUARD_ALL read at CALL time — ships LIVE: on unless set to
// exactly 'off', 'false' or '0' (case-insensitive), so an unset env is the
// live state and the env is a pure kill switch (owner ruling 2026-09-30, rule
// 14). The canonical reader for notification-service's admin brevity guard:
// on, an over-length admin BODY of ANY category is cut to one sentence with the
// full text kept in `detail` (the bell's "Show full text"); off, only
// ops_digest is cut, byte-identical to before.
function adminBodyGuardAllLive() {
  return !['off', 'false', '0'].includes(String(process.env.ADMIN_BODY_GUARD_ALL ?? '').trim().toLowerCase());
}

// PORTAL_CHAT_SELF_SERVE read at CALL time — DEFAULT ON; off only when set to
// 'off', 'false' or '0' (case-insensitive), a pure kill switch (rule 14). The
// canonical reader for the portal chat assistant (services/ai-assistant): on,
// portal chat hands the customer a Reschedule button or the portal page that
// holds the answer instead of handing off, and a hand-off rings the admin
// bell and tells the customer only what happened; off, portal chat is
// byte-identical to before (hand-off on every reschedule, queue row only).
function portalChatSelfServeLive() {
  return !['off', 'false', '0'].includes(String(process.env.PORTAL_CHAT_SELF_SERVE ?? '').trim().toLowerCase());
}

// PROMISE_EVIDENCE_CLOSE read at CALL time — DEFAULT ON (owner ruling
// 2026-09-28, "close it, show proof"); off only when set to 'off', 'false'
// or '0' (case-insensitive). On, call-commitments' fulfillment refresh closes
// an open Waves promise on association proof (and dismisses one whose
// customer left) with the evidence stored on the row, and the Owed tab offers
// Reopen. Off = byte-identical to before: association proof stays a hint.
// The one canonical reader for every entry point, so a Railway flip is a
// live kill with no redeploy.
function promiseEvidenceCloseLive() {
  return !['off', 'false', '0'].includes(String(process.env.PROMISE_EVIDENCE_CLOSE || '').trim().toLowerCase());
}

// PROMISE_CONTACT_CHECK read at CALL time — DEFAULT ON (owner ruling
// 2026-09-29); off only when set to 'off', 'false' or '0' (case-insensitive).
// On, a periodic job (call-commitment-contact-check.js) asks a model whether a
// person's later delivered text or call back to the caller delivered what an
// open Waves "other" promise from a call said it would, and closes the promise
// on a grounded yes (evidence kept on the row, Reopen on the Owed tab). It
// also needs PROMISE_EVIDENCE_CLOSE and GATE_CALL_COMMITMENTS. Off = no NEW
// checks; a promise it already closed stays closed while its witness stands.
// No customer message either way.
function promiseContactCheckLive() {
  return !['off', 'false', '0'].includes(String(process.env.PROMISE_CONTACT_CHECK || '').trim().toLowerCase());
}

// GATE_CALL_COMMERCIAL_DICTATED_BOOKING read at CALL time — strict
// `=== 'true'`, dark by default (owner ruling 2026-09-30). The canonical reader
// for call-recording-processor.js's two canAutoRoute call sites (the enforce
// lane and the audit reconstruction): on, a commercial_requires_quote hold
// clears when staff dictated the booking and the caller accepted it, both
// grounded word for word in a turn of the right speaker, with a price agreed
// and grounded (see services/call-commercial-dictated-booking.js). Inbound only, and only with GATE_CALL_AGENT_COMMIT_BOOKING on (processor).
// Off, byte-identical to before — the hold stays. The
// `callCommercialDictatedBooking` gates-map entry above is for logGateStatus only.
function callCommercialDictatedBookingLive() {
  return process.env.GATE_CALL_COMMERCIAL_DICTATED_BOOKING === 'true';
}

// GATE_CALL_COMMERCIAL_ASSESSMENT_BOOKING read at CALL time — strict
// `=== 'true'`, dark by default (owner ruling 2026-10-06). The canonical reader
// for call-recording-processor.js's canAutoRoute call sites (the enforce lane,
// the shadow pass and the audit reconstruction): on, a commercial_requires_quote
// hold clears for a Waves Assessment staff booked on the call with no price
// discussed — outbound callback calls too, once staff identity is proven
// independent of the speaker labels (see services/call-commercial-dictated-booking.js).
// Needs GATE_CALL_AGENT_COMMIT_BOOKING on (processor). Off, byte-identical to
// before. The `callCommercialAssessmentBooking` gates-map entry above is for
// logGateStatus only.
function callCommercialAssessmentBookingLive() {
  return process.env.GATE_CALL_COMMERCIAL_ASSESSMENT_BOOKING === 'true';
}

// GATE_CALL_EXTRACTION_SYSTEM_PROMPT read at CALL time — strict `=== 'true'`,
// dark by default. The canonical reader for call-recording-processor.js: on, the
// V2 extraction request carries the rules and the output contract as a static
// system part (cacheable across calls) and the call's own facts and transcript
// as the user message, and the prompt version carries the `s` / `b` cohort mark.
// Off, the one-message prompt and its version are byte-identical to before. The
// `callExtractionSystemPrompt` gates-map entry above is for logGateStatus only.
function callExtractionSystemPromptLive() {
  return process.env.GATE_CALL_EXTRACTION_SYSTEM_PROMPT === 'true';
}

// GATE_CALL_FIRST_NAME_ADVISORY read at CALL time — strict `=== 'true'`, dark by
// default (owner ruling 2026-10-02: the AI booker approved two confirmed bookings,
// then skipped one because the caller gave only a last name). The canonical reader
// for call-recording-processor.js: on, a caller with a last name and no first name
// still gets a customer row (first_name stored empty — the column is NOT NULL), the
// booking validator treats a missing first name as advisory like the last name, and
// the office gets a missing_first_name card. Off, byte-identical to before. The
// `callFirstNameAdvisory` gates-map entry above is for logGateStatus only.
function callFirstNameAdvisoryLive() {
  return process.env.GATE_CALL_FIRST_NAME_ADVISORY === 'true';
}

// GATE_CALL_AGREED_ONE_TIME_JOB read at CALL time: strict `=== 'true'`, dark by
// default (owner 2026-11-22, "fix"). The canonical reader for
// call-recording-processor.js (callAgreedOneTimeJob; the booking's hold reads
// its answer). Off, byte-identical to before. The `callAgreedOneTimeJob` gates-map
// entry above is for logGateStatus only.
function callAgreedOneTimeJobLive() {
  return process.env.GATE_CALL_AGREED_ONE_TIME_JOB === 'true';
}

// GATE_CALL_LAST_NAME_LOOKUP read at CALL time — strict `=== 'true'`, dark by
// default (owner ruling 2026-10-08). The canonical reader for
// services/call-last-name-lookup.js: on, a call that left a customer with a
// first name and no last name fires a background lookup (county owner record
// for the homeowner, our own records, the email address, the Twilio caller
// name) that posts ONE admin notification suggesting the last name. It never
// writes the name; the office saves it. Off, nothing runs. Kill: unset.
function callLastNameLookupLive() {
  return process.env.GATE_CALL_LAST_NAME_LOOKUP === 'true';
}

// GATE_STATION_FAST_COMPLETE read at CALL time — strict `=== 'true'`, dark by
// default (owner ruling 2026-10-08). On, a termite or rodent bait station visit
// opens the one-screen Fast Complete sheet in admin Dispatch with the station
// checks on it (client/src/components/tech/FastCompleteStations.jsx), and
// POST /admin/dispatch/:id/typed-facts reads station exceptions from the note
// (services/visit-station-facts.js). Off, the schedule row flag is false and
// station visits route as before. Kill: unset.
function stationFastCompleteLive() {
  return process.env.GATE_STATION_FAST_COMPLETE === 'true';
}

// GATE_PIN_PARKED_CHECK read at CALL time — strict `=== 'true'`, dark by default
// (owner "build guardrail" 2026-10-09). The canonical reader for
// services/pin-parked-check.js and the pin_suggestion part of
// routes/admin-customer-geocodes.js. Off: the daily job returns before any query,
// the review endpoints add no suggestion and the dismiss route answers 404.
// It never writes a pin and never contacts a customer. Kill: unset.
function pinParkedCheckLive() {
  return process.env.GATE_PIN_PARKED_CHECK === 'true';
}

// Shift close review (services/time-tracking.js, time-tracking-crons.js,
// payroll-runs.js), read at CALL time. Strict `=== 'true'`, dark in every
// environment; unsetting it is the kill switch.
function shiftCloseReviewLive() {
  return process.env.GATE_SHIFT_CLOSE_REVIEW === 'true';
}

// Visit-only text recipients (services/call-visit-recipient.js: the call pipeline's booking and same-call
// confirmation, appointment-reminders.js safeSendAppointment for the confirmation and reminders, twilio.js
// sendTechEnRoute), read at CALL time so unsetting it is an instant kill. Strict `=== 'true'`, dark by default.
function callGivenVisitTextsLive() {
  return process.env.GATE_CALL_GIVEN_VISIT_TEXTS === 'true';
}

// Staff guards (services/staff-sender-phones.js, routes/tech-track.js), read at CALL time. Strict
// `=== 'true'`, dark in every environment; unsetting it is the kill switch.
// Press-1 all-unknown trial (services/press1-screen-all-unknown.js, the voice
// webhook's screenCandidate and the missed-call push quiet), read at CALL time
// so unsetting it is an instant kill. Strict `=== 'true'`, dark by default.
function callScreenAllUnknownLive() {
  return process.env.GATE_CALL_SCREEN_ALL_UNKNOWN === 'true';
}

function techStaffGuardsLive() {
  return process.env.GATE_TECH_STAFF_GUARDS === 'true';
}

// Tax package W-2 labor (routes/admin-tax.js GET /export/tax-package), read at CALL time. Strict
// `=== 'true'`, dark in every environment; unsetting it is the kill switch.
function taxPackageW2LaborLive() {
  return process.env.GATE_TAX_PACKAGE_W2_LABOR === 'true';
}

// P&L and Schedule C wages from finalized pay runs (services/pnl-report.js, tax-return-engine.js,
// pay-run-books.js), read at CALL time. Strict `=== 'true'`, dark in every environment; unsetting
// it is the kill switch.
function pnlPayRunWagesLive() {
  return process.env.GATE_PNL_PAY_RUN_WAGES === 'true';
}

// Payroll bank match (services/bank-import.js, payroll-bank-match.js, payroll-runs.js, routes/admin-tax.js),
// read at CALL time. Strict `=== 'true'`, dark in every environment; unsetting it is the kill switch. Also needs
// GATE_PNL_PAY_RUN_WAGES: only then do the P&L and Schedule C leave the pay-run category out and count the pay runs.
function payrollBankMatchLive() {
  return process.env.GATE_PAYROLL_BANK_MATCH === 'true' && pnlPayRunWagesLive();
}

// Tech cost rates (services/job-costing.js, routes/admin-cost-cards.js), read at CALL time. Strict
// `=== 'true'`, dark in every environment; unsetting it is the kill switch.
function techCostRatesLive() {
  return process.env.GATE_TECH_COST_RATES === 'true';
}

// Tech open time (services/job-cost-recost.js, routes/admin-cost-cards.js, routes/admin-dashboard.js), read at CALL
// time. Strict `=== 'true'`, dark in every environment; unsetting it is the kill switch. Needs GATE_TECH_COST_RATES.
function techOpenTimeLive() {
  return process.env.GATE_TECH_OPEN_TIME === 'true';
}

// Tech card on file at the visit (routes/admin-invoices.js), read at CALL time. Strict `=== 'true'`, dark in every environment;
// unsetting it is the kill switch. Off = charge-card and charge-card-quote stay admin only.
function techCardOnFileLive() {
  return process.env.GATE_TECH_CARD_ON_FILE === 'true';
}

// Misting layout designer (routes/admin-pricing-config.js misting block), read at CALL time. Strict
// `=== 'true'`, dark in every environment; unsetting it is the kill switch. Needs GATE_MOSQUITO_MISTING.
function mistingLayoutDesignerLive() {
  return process.env.GATE_MISTING_LAYOUT_DESIGNER === 'true';
}

// GATE_SIGNUP_SINGLE_EMAIL read at CALL time — strict `=== 'true'`, dark by
// default in every environment (owner-approved 2026-09-29; the owner flips it
// after previewing the template). The canonical reader for the one-signup-email
// lane: server/services/estimate-accepted-email.js (the combined email),
// routes/estimate-public.js PUT /:token/accept (holds the separate
// membership.started and sends it only when the combined email was not
// accepted for sending; the Auto Pay confirmation is not held) and
// services/new-recurring-welcome-sms.js (skips ONLY the welcome email at queue
// delivery — the welcome text is unchanged). Off = byte-identical to before.
function signupSingleEmailLive() {
  return process.env.GATE_SIGNUP_SINGLE_EMAIL === 'true';
}

function isEnabled(gate) {
  const enabled = gates[gate];
  if (enabled === undefined) {
    console.warn(`[feature-gates] Unknown gate: ${gate}`);
    return false;
  }
  return enabled;
}

function logGateStatus() {
  console.log('[feature-gates] Status:');
  // Batch entries per log line so boot stays well under Railway's 500 logs/sec
  // rate limit (which dropped ~100 gate lines on every deploy when logged 1/line)
  // while keeping every `<name>: ENABLED/DISABLED` token intact for log filters.
  const entries = Object.entries(gates).map(
    ([name, enabled]) => `${enabled ? '✅' : '🔒'} ${name}: ${enabled ? 'ENABLED' : 'DISABLED'}`,
  );
  const BATCH_SIZE = 12;
  for (let i = 0; i < entries.length; i += BATCH_SIZE) {
    console.log(`  ${entries.slice(i, i + BATCH_SIZE).join(' | ')}`);
  }
  const allow = dunningCustomerScheduleAllowlistStatus();
  if (allow.configured) {
    console.log(allow.valid.length
      ? `  ↳ dunning customer-schedule allowlist: ${allow.valid.length} customer(s)`
      : '  ↳ dunning customer-schedule allowlist configured but has no valid ids → nobody');
    if (allow.invalidCount) console.log(`  ↳ dunning customer-schedule allowlist ignored ${allow.invalidCount} malformed entr${allow.invalidCount === 1 ? 'y' : 'ies'}`);
  }
  const cardAllow = visitLiveActivityAllowlistStatus();
  if (cardAllow.configured) {
    console.log(cardAllow.valid.length
      ? `  ↳ Lock Screen visit card allowlist: ${cardAllow.valid.length} customer(s)`
      : '  ↳ Lock Screen visit card allowlist configured but has no valid ids → nobody');
    if (cardAllow.invalidCount) console.log(`  ↳ Lock Screen visit card allowlist ignored ${cardAllow.invalidCount} malformed entr${cardAllow.invalidCount === 1 ? 'y' : 'ies'}`);
  }
  const envAudit = auditGateEnv();
  if (envAudit.unknown.length) {
    console.warn(`[feature-gates] WARN unknown/retired GATE_* env var(s): ${envAudit.unknown.join(', ')}`);
  }
  if (envAudit.blank.length) {
    console.warn(`[feature-gates] WARN blank GATE_* env var(s): ${envAudit.blank.join(', ')}`);
  }
  if (envAudit.invalid.length) {
    console.warn(`[feature-gates] WARN invalid GATE_* value(s): ${envAudit.invalid.join(', ')}`);
  }
  require('../services/staff-forward-caller-id').staffForwardInternalCallerId();
}

// Known GATE_* Railway variable names, for the Intelligence Bar's
// set_railway_gate tool (it refuses a name not listed here, so a typo can
// never create a new variable). Derived from THIS file's own source so a new
// gate is known the moment it is documented or registered here, with no
// second list to keep in step: every gate name the file mentions, in code or
// in its comments. A gate read only by some other module, and never mentioned
// in this file, is not known here.
//
// Each entry says whether the gate is a plain on/off switch (`boolean`), so
// the tool never writes 'true'/'false' into a gate that takes something else:
//   - boolean:   the header documents it as `=true`, or the code reads it as
//                exactly 'true' / gateEnvValue(...) — and nothing in this file
//                shows it taking a mode or timestamp.
//   - mode:      a mode value is visible here ('shadow', 'auto', an ISO
//                timestamp, a *_SINCE / *_AT / *_ALLOWLIST name).
//   - unverified: only mentioned in a comment; nothing shows how it is read.
// Only `boolean` gates can be flipped from the bar. Each entry also records
// its `reader` — how the code parses the value — so the bar judges the
// current state the way the runtime does: 'loose' (gateEnvValue: '1' / 'true'
// / 'on', any case), 'strict' (exactly 'true'; also assumed for a gate known
// only from the header), or 'mixed' (read both ways in this file).
// RETIRED names stay out entirely: they must not be re-enabled from the bar
// (glass: the theme gates were removed).
const RETIRED = new Set([
  'GATE_ESTIMATE_GLASS',
  'GATE_EMAIL_GLASS',
  'GATE_REPORT_GLASS',
  'GATE_PORTAL_GLASS',
  // Read by nothing: the AI blog lane runs on GATE_AUTONOMOUS_CONTENT + the
  // GATE_BLOG_* sub-gates, so flipping this from the bar changed nothing
  // (weekly sweep #6341 B1).
  'GATE_AI_BLOG_WRITER',
]);
const INVERTED_GATE_RE = /_(OFF|DISABLE|DISABLED|KILL_SWITCH)$/;
// Positive-polarity features whose English noun ends in _OFF ("time off",
// "autopay off" staff capability). Built from parts so knownGateCatalog() and
// scripts/lib/gate-scan.js do not create phantom gate entries.
const POSITIVE_OFF_GATES = new Set(['PAYROLL_TIME_OFF', 'IB_STAFF_AUTOPAY_OFF'].map((s) => `GATE_${s}`));
const isInvertedGateName = (name) => INVERTED_GATE_RE.test(name) && !POSITIVE_OFF_GATES.has(name);
let gateCatalogCache = null;

const NON_TRUE_MODE_GATES = Object.freeze({
  GATE_TRUCK_CLOCK_IN: { values: new Set(['off', 'shadow', 'start']) },
  GATE_ALERT_CATALOG: { values: new Set(['off', 'watch']) },
  GATE_ONETIME_PLAN_OFFER: { values: new Set(['off', 'shadow', 'live']), caseSensitive: true },
  GATE_REVIEW_AUTO_REPLY: { values: new Set(['off', 'shadow', 'auto']) },
  GATE_VISIT_ACCESS_FLAGS: { values: new Set(['off', 'shadow', 'on']) },
  GATE_ASK_WAVES_JEV_CHECK: { values: new Set(['off', 'shadow', 'enforce']) },
  GATE_LSA_LEAD_FEEDBACK: { values: new Set(['off', 'shadow', 'live']) },
  GATE_CALL_CONFERENCE_PATH: { values: new Set(['off', 'test', 'true']) },
  GATE_SCHEDULING_CAPACITY: { values: new Set(['false', 'plan', 'true', '1', 'on', 'off', '0']) },
  GATE_UNIFIED_CARD_ADD_TRIGGER: { values: new Set(['off', 'shadow', 'live']) },
  GATE_SMS_30007_LINK_FALLBACK: { values: new Set(['off', 'false', 'shadow', 'true']) },
  GATE_SMS_HOUSEHOLD_AUTO_LINK: { values: new Set(['off', 'false', 'shadow', 'true']) },
  GATE_CHECK_DEPOSIT_RECEIPTS: { values: new Set(['off', 'false', 'shadow', 'true']) },
  GATE_CALL_CRM_ADDRESS_LINK: { values: new Set(['off', 'false', 'shadow', 'true']) },
});

function knownGateCatalog() {
  if (gateCatalogCache) return gateCatalogCache;
  const src = require('fs').readFileSync(__filename, 'utf8');
  const tokenRe = /GATE_[A-Z0-9_]*[A-Z0-9]/g;
  const headerEnd = src.indexOf('*/');
  // A header entry is its ` *   GATE_X=value (…)` line PLUS any indented
  // ` *     …` continuation lines under it (prerequisites often live there).
  // The description is kept COMPLETE — never truncated — because the bar's
  // confirmation card shows it as what the operator approves (Codex r3 on
  // #5514).
  const headerDocs = new Map();
  const entryRe = /^ \*   (GATE_[A-Z0-9_]*[A-Z0-9])=(\S*)[ \t]*(.*(?:\n \*\s{5,}\S.*)*)/gm;
  for (const [, name, value, body] of src.slice(0, headerEnd).matchAll(entryRe)) {
    const text = body.replace(/\n \*\s+/g, ' ').replace(/^\(/, '').replace(/\)\s*$/, '').trim();
    headerDocs.set(name, { valueIsTrue: value === 'true', description: text || null });
  }
  const strictEvidence = new Set();
  const looseEvidence = new Set();
  const modeEvidence = new Set(Object.keys(NON_TRUE_MODE_GATES));
  for (const line of src.slice(headerEnd).split('\n')) {
    for (const name of line.match(tokenRe) || []) {
      if (/['"](shadow|auto)['"]/.test(line) || /(=|\|)\s*(shadow|auto)\b/.test(line) || /<ISO/.test(line)) modeEvidence.add(name);
      else {
        if (line.includes(`process.env.${name} === 'true'`)) strictEvidence.add(name);
        if (line.includes(`gateEnvValue('${name}')`)) looseEvidence.add(name);
      }
    }
  }
  const catalog = new Map();
  for (const name of new Set(src.match(tokenRe) || [])) {
    if (RETIRED.has(name)) continue;
    const doc = headerDocs.get(name);
    const mode = modeEvidence.has(name) || /(_SINCE|_AT|_ALLOWLIST)$/.test(name) || (doc && !doc.valueIsTrue);
    let kind = 'unverified';
    if (mode) kind = 'mode';
    else if ((doc && doc.valueIsTrue) || strictEvidence.has(name) || looseEvidence.has(name)) kind = 'boolean';
    let reader = 'strict';
    if (looseEvidence.has(name)) reader = strictEvidence.has(name) ? 'mixed' : 'loose';
    // Inverted (negative-polarity) gates: 'true' DISABLES the named thing
    // (GATE_IB_WRITES_DISABLED=true turns writes off), so the bar
    // never presents 'true' as "on" for these.
    const inverted = isInvertedGateName(name);
    catalog.set(name, { name, kind, boolean: kind === 'boolean', inverted, reader, description: doc ? doc.description : null });
  }
  gateCatalogCache = catalog;
  return catalog;
}

const STRICT_BOOLEAN_VALUES = new Set(['true', 'false']);
const LOOSE_BOOLEAN_VALUES = new Set(['true', 'false', '1', '0', 'on', 'off']);
let indexGateSetCache = null;

function knownIndexGateSet() {
  if (indexGateSetCache) return indexGateSetCache;
  const set = new Set();
  try {
    const indexPath = require('path').resolve(__dirname, '../../docs/gate-index.md');
    const doc = require('fs').readFileSync(indexPath, 'utf8');
    for (const m of doc.matchAll(/^- `(GATE_[A-Z0-9_]+)`/gm)) {
      if (!RETIRED.has(m[1])) set.add(m[1]);
    }
  } catch {
    // Fallback gracefully if docs/gate-index.md is absent in a stripped runtime.
  }
  indexGateSetCache = set;
  return set;
}

function isValidGateEnvValue(name, str, entry) {
  if (str !== str.trim()) return false;
  const modeRule = NON_TRUE_MODE_GATES[name];
  if (modeRule) {
    const candidate = modeRule.caseSensitive ? str : str.toLowerCase();
    return modeRule.values.has(candidate);
  }
  if (!entry || !entry.boolean) return true;
  if (entry.reader === 'loose') return LOOSE_BOOLEAN_VALUES.has(str.toLowerCase());
  return STRICT_BOOLEAN_VALUES.has(str);
}

// Read-only startup/env audit: flags unknown or retired GATE_* variables,
// blank values (e.g. `GATE_X=`), and invalid values for boolean or mode-only
// gates using each gate's reader semantics (`strict` vs `loose`, no trimming).
function auditGateEnv(env = process.env, extraKnownGates = null) {
  const catalog = knownGateCatalog();
  const known = new Set([...catalog.keys(), ...knownIndexGateSet()]);
  if (extraKnownGates) {
    for (const name of extraKnownGates) {
      if (!RETIRED.has(name)) known.add(name);
    }
  }
  const unknown = [];
  const blank = [];
  const invalid = [];

  for (const name of Object.keys(env || {}).sort()) {
    if (!name.startsWith('GATE_')) continue;
    const raw = env[name];
    if (raw === undefined) continue;
    const str = String(raw);
    if (str.trim() === '') {
      blank.push(name);
      continue;
    }
    if (RETIRED.has(name) || !known.has(name)) {
      unknown.push(name);
      continue;
    }
    if (!isValidGateEnvValue(name, str, catalog.get(name))) {
      invalid.push(`${name}=${str}`);
    }
  }

  return { unknown, blank, invalid };
}

// GATE_OUTLINK_TRACKING read at CALL time — strict `=== 'true'`, same
// convention as visitPrepPhotosLive(). The canonical reader for
// server/services/outlink-tracking.js (render-time rewrite of outside links
// in the prep email and /prep page). Only the REWRITE is gated: the /go/:code
// redirect route stays live so a link already sent keeps working after a
// kill. The `outlinkTracking` gates-map entry above is for logGateStatus only.
function outlinkTrackingLive() {
  return process.env.GATE_OUTLINK_TRACKING === 'true';
}

// Customer-level dunning gates read at CALL time — strict `=== 'true'`. The
// `dunningCustomerSchedule*` gates-map entries above are for logGateStatus
// only. The reader requires the prerequisites the schedule depends on and
// fails closed without them: GATE_DUNNING_LADDER_90 (the Day 60/90 cadence, read as
// invoice-followups.js reads it) and the pay-page balance gate
// (payIncludeBalance, read as pay-combined.js reads it, via the gates map) —
// without the first the cadence is the legacy Day 30 one, without the second
// the page shows one invoice while a reminder names the set.
function dunningCustomerSchedulePrereqsLive() {
  const balanceOn = process.env.GATE_PAY_INCLUDE_BALANCE === 'true'
    || (process.env.GATE_PAY_INCLUDE_BALANCE !== 'false' && Boolean(gates.payIncludeBalance));
  return process.env.GATE_DUNNING_LADDER_90 === 'true' && balanceOn;
}

function dunningCustomerScheduleLive() {
  return process.env.GATE_DUNNING_CUSTOMER_SCHEDULE === 'true' && dunningCustomerSchedulePrereqsLive();
}

// DUNNING_CUSTOMER_SCHEDULE_ALLOWLIST — comma-separated customer ids (uuids),
// read at CALL time. It only ever NARROWS the live gate (a canary); it never
// turns anything on by itself. Three states, deliberately distinct:
//   unset / whitespace only        -> null      (no allowlist: everyone)
//   configured, >= 1 valid uuid    -> Set       (only those customers)
//   configured, NO valid uuid      -> empty Set (nobody — a typo'd canary must
//                                    fail closed, never widen to everyone)
// A malformed entry (not a uuid) is dropped and only COUNTED in
// dunningCustomerScheduleAllowlistStatus() / logGateStatus — an entry is never
// logged (it may be a mistyped id or something that should not be in a log).
const ALLOWLIST_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Pure: one comma-separated customer-id allowlist value, read into the three states above.
function customerAllowlistStatus(value) {
  const raw = String(value || '');
  if (raw.trim() === '') return { configured: false, valid: [], invalidCount: 0 };
  const valid = [];
  let invalidCount = 0;
  for (const id of raw.split(',').map((x) => x.trim()).filter(Boolean)) {
    if (!ALLOWLIST_UUID.test(id)) invalidCount += 1;
    else if (!valid.includes(id.toLowerCase())) valid.push(id.toLowerCase());
  }
  return { configured: true, valid, invalidCount };
}

function dunningCustomerScheduleAllowlistStatus() {
  return customerAllowlistStatus(process.env.DUNNING_CUSTOMER_SCHEDULE_ALLOWLIST);
}

function dunningCustomerScheduleAllowlist() {
  const status = dunningCustomerScheduleAllowlistStatus();
  return status.configured ? new Set(status.valid) : null;
}

// GATE_ZONE_ROUTE_DAYS read at CALL time — strict `=== 'true'`, same
// convention as outlinkTrackingLive(). The canonical reader for
// scheduling/zone-route-days.js and policy.js's customerMaxDetourMinutes();
// the `zoneRouteDays` gates-map entry above is for logGateStatus only.
function zoneRouteDaysLive() {
  return process.env.GATE_ZONE_ROUTE_DAYS === 'true';
}

// GATE_PERMIT_DETAIL_SYNC read at CALL time — ships DARK, off unless exactly
// 'true'. The one reader for the Manatee permit detail collector
// (services/property-lookup/manatee-permit-detail.js): off, the weekly cron
// step returns {skipped:'gated'} before any network or DB read. Independent
// of GATE_PERMIT_SYNC (the report sync). Collection only.
function permitDetailSyncLive() {
  return process.env.GATE_PERMIT_DETAIL_SYNC === 'true';
}

// GATE_LOOKUP_BUSINESS_IDENTITY read at CALL time — ships DARK, off unless
// exactly 'true'. The one reader for the business-identity leg of the admin
// property lookup and the estimator engine (services/property-lookup/
// business-identity.js): off, no Places request is made and the lookup and
// the engine behave exactly as before.
function lookupBusinessIdentityLive() {
  return process.env.GATE_LOOKUP_BUSINESS_IDENTITY === 'true';
}

// GATE_LOOKUP_LISTING_SIZE read at CALL time — ships DARK, off unless exactly
// 'true'. The one reader for the listing-size leg of commercial suite sizing
// (services/commercial-suite-size/listing-size.js): off, no search and no
// page fetch, and the sizing ladder is exactly as before.
function lookupListingSizeLive() {
  return process.env.GATE_LOOKUP_LISTING_SIZE === 'true';
}

// GATE_LOOKUP_ADDRESS_STATUS read at CALL time — ships DARK, off unless exactly
// 'true'. The one reader for the admin lookup's address status line
// (services/property-lookup/address-status.js): off, no Address Validation
// call is made for a lookup and the route's response is exactly as before.
function lookupAddressStatusLive() {
  return process.env.GATE_LOOKUP_ADDRESS_STATUS === 'true';
}

// GATE_LOOKUP_PERMIT_FACTS read at CALL time — ships DARK, off unless exactly
// 'true'. The one reader for the permit-facts leg of the property lookup
// (routes/property-lookup-v2.js: the _permitBuildingFacts stamp and the
// enriched profile's permitBuildingFacts) and the estimator engine's
// permit-plan sqft source: off, construction_permit_records is never read
// for a lookup and the lookup, profile and draft are exactly as before.
function lookupPermitFactsLive() {
  return process.env.GATE_LOOKUP_PERMIT_FACTS === 'true';
}

// GATE_LAWN_REPORT_PHOTO_SET read at CALL time — ships DARK, off unless
// exactly 'true'. The one reader for the lawn report's photo set (report-data.js
// buildLawnAssessmentReportData, lawnAssessmentPdfSignature): off, the report
// payload and the PDF cache key are byte-identical to before.
function lawnReportPhotoSetLive() {
  return process.env.GATE_LAWN_REPORT_PHOTO_SET === 'true';
}

// GATE_LAWN_SCORE_SCALE_V2 read at CALL time, strict 'true' (owner 2026-10-24,
// lawn scoring review). The one reader for score scale 2: the visit assessment's
// prompt variant and score derivation (lawn-visit-assessment.js) and the scale
// stamp the /assess route writes. Scale-2 rows are kept apart from scale-1 rows
// by property history, so the gate needs GATE_LAWN_PROPERTY_HISTORY, and the
// prompt runs only on the one-call read (GATE_LAWN_VISIT_ASSESSMENT).
function lawnScoreScaleV2Live() {
  return process.env.GATE_LAWN_SCORE_SCALE_V2 === 'true'
    && gateEnvValue('GATE_LAWN_VISIT_ASSESSMENT') && gateEnvValue('GATE_LAWN_PROPERTY_HISTORY');
}

// GATE_LAWN_TECH_PARAGRAPH read at CALL time (same 1/true/on convention as
// gateEnvValue) — ships DARK. The one reader for the lawn report's "From your
// technician" paragraph (lawn-tech-paragraph.js): the completion gate
// (lawn-report-write-gate.js) makes its one model call and freezes the text
// only while this is live, and the report build hands a frozen text to the lead
// only while it is live. It renders only inside the lead. Off = no model call, no read, and the payload, the
// PDF and its cache key are byte-identical to before.
function lawnTechParagraphLive() {
  return gateEnvValue('GATE_LAWN_TECH_PARAGRAPH');
}

// GATE_LAWN_VISIT_SUMMARY_V2 read at CALL time, strict `=== 'true'` (customer copy),
// so an unset variable is the kill switch for NEW summaries. The one reader for the lawn Visit
// Summary composer (lawn-visit-summary.js, fixed sentences, no model): ONLY the completion gate
// (lawn-report-write-gate.js) reads it, to compose and freeze. A render shows any whole frozen
// summary whatever this says, so every pod and browser agrees during a rollout and a rollback
// leaves existing summaries in place.
function lawnVisitSummaryV2Live() {
  return process.env.GATE_LAWN_VISIT_SUMMARY_V2 === 'true';
}

// GATE_LAWN_REPORT_COPY_FIXES read at CALL time, strict `=== 'true'` (customer copy), so an
// unset variable is the kill switch. The one reader for the six lawn report copy fixes (category
// words instead of chemical names, the seasonal color line rule, "Weed Cleanliness", no pest
// re-service wording, no stale charts, the water target source line). Lawn reports only: every
// caller checks the service line first. Off = the payload, render, PDF and PDF cache key are
// byte-identical to before. Frozen entries (the tech paragraph, the v6 copy) are written in the
// category form only while this is live and replay unchanged afterwards.
function lawnReportCopyFixesLive() {
  return process.env.GATE_LAWN_REPORT_COPY_FIXES === 'true';
}

// GATE_LAWN_REPORT_LAYOUT read at CALL time, strict `=== 'true'` (customer copy), so an unset
// variable is the kill switch. The one reader for the lawn web report layout: the payload key
// `lawnLayout` (lawn-report-layout.js) is added only while it is live, and the page orders and
// trims the report from that key. Lawn reports only: every caller checks the service line first.
// Off = the payload, render, PDF and PDF cache key are byte-identical to before.
function lawnReportLayoutLive() {
  return process.env.GATE_LAWN_REPORT_LAYOUT === 'true';
}

// GATE_LAWN_REPORT_POLISH read at CALL time, strict `=== 'true'` (customer copy), so an unset variable
// is the kill switch. The one reader for the lawn report polish: the Water card's third state, the
// frozen one-label-line decision, the status card's keep-off line. Lawn reports only: every caller
// checks the service line first. Off = the payload, render, PDF and PDF cache key are byte-identical.
function lawnReportPolishLive() {
  return process.env.GATE_LAWN_REPORT_POLISH === 'true';
}

// GATE_LAWN_REPORT_STAGE1_FIXES read at CALL time, strict `=== 'true'` (customer copy), so an unset variable
// is the kill switch. The one reader for the five lawn report stage 1 fixes (the damage finding names the targeted
// pest, a second "What to expect" line, no irrigation-settings tip beside a schedule on file, the applied card not
// repeated, no email or phone in the web hero). Lawn reports only: every caller checks the service line first.
// Off = the payload, render, PDF and PDF cache key of a record with no frozen stage 1 copy are byte-identical to before;
// a second "What to expect" line frozen while the gate was live keeps replaying (and its PDF key part ':s1f=1') after it is unset.
function lawnReportStage1FixesLive() {
  return process.env.GATE_LAWN_REPORT_STAGE1_FIXES === 'true';
}

// The FREEZE half of GATE_LAWN_REPORT_POLISH (the one-label-line decision and the longer-cycles decision) is live
// only while GATE_LAWN_REPORT_FACTS is also live: both decisions are frozen INSIDE the facts block
// (lawnReportFacts.labelLines, lawnReportFacts.waterAdvice, written by the facts freeze), and with the facts gate dark
// nothing is frozen. Both gates must be live, so the dependency is stated here, once, and the freeze reads this helper
// instead of the polish gate. The Water card half (third state, basis line) and the status card half read
// lawnReportPolishLive() alone and need no facts gate. A render reads the frozen record whatever either gate says.
function lawnReportPolishFreezeLive() {
  return lawnReportPolishLive() && lawnReportFactsLive();
}

// GATE_LAWN_WATER_RAIN read at CALL time, strict `=== 'true'` (customer copy), so an unset variable is the kill
// switch. It controls ONLY the freeze at completion: a render reads the frozen record (lawnReportFacts.waterAdvice,
// version 2) whatever this gate says. Lawn reports only: every caller checks the service line first.
function lawnWaterRainLive() {
  return process.env.GATE_LAWN_WATER_RAIN === 'true';
}

// GATE_LAWN_WATER_IN_RAIN read at CALL time, strict `=== 'true'` (customer copy), so an unset variable is the kill switch.
// Read-time only: nothing is frozen, so the PDF cache key (':wir=') follows this gate while a frozen water-in instruction exists.
function lawnWaterInRainLive() {
  return process.env.GATE_LAWN_WATER_IN_RAIN === 'true';
}

// The freeze of the rain-card decision is live only while GATE_LAWN_REPORT_FACTS is also live: the decision is frozen
// INSIDE the facts block (lawnReportFacts.waterAdvice), and with the facts gate dark nothing is frozen. The one place
// the dependency is stated.
function lawnWaterRainFreezeLive() {
  return lawnWaterRainLive() && lawnReportFactsLive();
}

// GATE_LAWN_V13 read at CALL time — strict `'true'` only, so an unset variable
// is the kill switch. The one reader for the v13 lawn program: lawn-program.js
// hands every recipe reader the v13 program instead of protocols.json `lawn`,
// and getActiveLawnProtocol resolves the staged v13 protocol version for a
// visit with no assignment. Off = every output is byte-identical to before.
function lawnV13Live() {
  return process.env.GATE_LAWN_V13 === 'true';
}

// GATE_LAWN_BERMUDA_REMOVAL read at CALL time, strict 'true' only. The one
// reader for the lawn bermuda-removal add-on (services/lawn-bermuda-removal.js,
// the plan engine, the tank sheet and the cost line in service-pricing.js). Off = every output is byte-identical to before.
function lawnBermudaRemovalLive() {
  return process.env.GATE_LAWN_BERMUDA_REMOVAL === 'true';
}

// GATE_LAWN_SPOT_RULES read at CALL time — strict `'true'` only, so an unset variable
// is the kill switch. The lawn Fast Complete context adds plannedProducts.weedMix and
// spotRules only while it is on (lawn-fast-complete.js); off = the old payload exactly.
function lawnSpotRulesLive() {
  return process.env.GATE_LAWN_SPOT_RULES === 'true';
}

// GATE_LAWN_TREATMENT_GUIDE read at CALL time — strict `'true'` only, so an unset variable
// is the kill switch. Live only while the spot rules AND the v13 program are too (fail closed):
// the weed card is the spot rules' Weed spots entry, and every product comes from the staged v13
// rows. The lawn Fast Complete context, the treatment-guide route and the completion record all
// follow this one reader; off = the old behavior exactly.
function lawnTreatmentGuideLive() {
  return process.env.GATE_LAWN_TREATMENT_GUIDE === 'true' && lawnSpotRulesLive() && lawnV13Live();
}

// GATE_LAWN_TROUBLE_AREAS read at CALL time — strict `'true'` only, so an unset variable is the kill
// switch. Live only while the spot rules, the v13 program AND the treatment guide are too (fail closed): the
// place belongs to the spot rows the spot rules ask for, the per-place limits are the v13 yearly caps, and the
// guide supplies the take-all and chinch sets the places are classified and held to (the guide is live in
// production; without it the sheet has no take-all ids). The context, the clear route, the /complete preflight
// and record, and the limit reader all follow this one reader; off = the old behavior exactly.
function lawnTroubleAreasLive() {
  return process.env.GATE_LAWN_TROUBLE_AREAS === 'true' && lawnSpotRulesLive() && lawnV13Live() && lawnTreatmentGuideLive();
}

// GATE_LAWN_DEC_LARGE_PATCH_K read at CALL time — strict `'true'` only, so an unset variable is the kill switch. Live only while the
// trouble areas are too (fail closed), like the November rule: the swap reads the mapped fungus areas. Also live only while the spot
// target capture is (GATE_LAWN_SPOT_TARGET): the disease of a fungus area is known only from the target the sheet records on the fungicide
// application, so without the capture no area can be shown to be a large patch and the rule would never apply (fail closed).
function lawnDecLargePatchKLive() {
  return process.env.GATE_LAWN_DEC_LARGE_PATCH_K === 'true' && lawnTroubleAreasLive() && lawnSpotTargetLive();
}

// GATE_LAWN_NO_SEASON_BOOST read at CALL time — strict `'true'` only, so an unset variable is the kill switch (owner 2026-10-24, lawn scoring review
// "GO", step 4). New lawn visit assessments store turf_density and color_health as the model derived them, with no season multiplier; the prompt
// already asks for color "for the season". Off = the seasonal boost exactly.
function lawnNoSeasonBoostLive() {
  return process.env.GATE_LAWN_NO_SEASON_BOOST === 'true';
}

// GATE_LAWN_CHINCH_TETRINO_RATE read at CALL time — strict `'true'` only, so an unset variable is the kill switch. Live only while the
// trouble areas are too (fail closed): the rule reads the mapped chinch areas, and lawnTroubleAreasLive() already needs the v13 program.
// The plan, the tank sheet and the previsit brief follow this one reader; off = the old rate exactly.
function lawnChinchTetrinoRateLive() {
  return process.env.GATE_LAWN_CHINCH_TETRINO_RATE === 'true' && lawnTroubleAreasLive();
}

// GATE_LAWN_SPOT_TARGET read at CALL time — strict `'true'` only, so an unset variable is the kill switch. Live only while the
// treatment guide is too (fail closed): the confirmation of a row's type uses the guide's staged sets. The context key, the sheet's
// control and the completion's stored targets all follow this one reader; off = the old behavior exactly.
function lawnSpotTargetLive() {
  return process.env.GATE_LAWN_SPOT_TARGET === 'true' && lawnTreatmentGuideLive();
}

// GATE_LAWN_PHOTO_LABEL_PICK read at CALL time — strict `'true'` only, so an unset variable is the kill switch. Controls the sheet's
// "Shown to the customer as" chooser (via the assess lookup), the stored pick and the report's label; off = the old behavior exactly.
function lawnPhotoLabelPickLive() {
  return process.env.GATE_LAWN_PHOTO_LABEL_PICK === 'true';
}

// GATE_LAWN_REPORT_FACTS read at CALL time — strict `'true'` only, so an unset variable is the kill
// switch. It controls ONLY the freeze at completion (the lawn write gate): a render and the PDF key
// read what the record already carries and never this gate, so a flip cannot change a stored report.
function lawnReportFactsLive() {
  return process.env.GATE_LAWN_REPORT_FACTS === 'true';
}

// The TIE part of GATE_LAWN_REPORT_FACTS (the finding-to-product tie and its curative "What to expect" line) is
// live only while the surfaces that print it are live: the Visit Summary freeze (GATE_LAWN_VISIT_SUMMARY_V2 writes
// the tie sentences); the v6 copy that prints the "What to expect" line is always live. With the Visit Summary
// dark, no tie is frozen. The re-entry condition and the spot-product text need no other gate. This is the one
// place the dependency is stated.
function lawnReportTiesLive() {
  return lawnReportFactsLive() && lawnVisitSummaryV2Live();
}

// GATE_AIO_GAP_SWEEP_MONTHLY read at CALL time — strict 'true' only, so an
// unset variable is off. Lets the scheduler start the monthly AI Overview gap
// sweep (services/seo/aio-gap-sweep.js) on the 2nd. A manual sweep started
// from the admin route needs no gate.
function aioGapSweepMonthlyLive() {
  return process.env.GATE_AIO_GAP_SWEEP_MONTHLY === 'true';
}

// GATE_DATAFORSEO_RESOLVE_POISONED read at CALL time — strict 'true' only, so an
// unset variable is off. Adds DataForSEO's resolve_poisoned_results flag to every
// dataforseo.serpOrganic() search (services/seo/dataforseo.js). Paid: one more
// SERP page per task.
function dataforseoResolvePoisonedLive() {
  return process.env.GATE_DATAFORSEO_RESOLVE_POISONED === 'true';
}

// GATE_PAYROLL read at CALL time — strict 'true' only, so an unset variable is
// off. Gates the basic payroll settings (services/payroll-w4.js, routes/
// admin-payroll.js): W-4 elections typed from the paper form and each W-2
// technician's pay method. Stores no SSN and no bank account number.
function payrollLive() {
  return process.env.GATE_PAYROLL === 'true';
}

// GATE_PAYROLL_TAX_CALENDAR read at CALL time — strict 'true' only, so an unset
// variable is off. Gates the payroll tax deposits and filings written to
// tax_filing_calendar (services/payroll-tax-calendar.js). Off = the sync
// returns before any query.
function payrollTaxCalendarLive() {
  return process.env.GATE_PAYROLL_TAX_CALENDAR === 'true';
}

// GATE_PAYROLL_MERCURY_STATUS read at CALL time — strict 'true' only, so an unset variable is off. Gates every
// Mercury read for payroll (services/payroll-mercury.js, payroll-mercury-poller.js, mercury-client.js) and the
// payment fields on the pay run. Off = no Mercury call at all and no output gains a key.
function payrollMercuryStatusLive() {
  return process.env.GATE_PAYROLL_MERCURY_STATUS === 'true';
}

// GATE_PAYROLL_MERCURY_PAY read at CALL time — strict 'true' only, and only while the status gate is also on.
// Gates the Send to Mercury and Send again actions. Off = no request to Mercury is ever made.
function payrollMercuryPayLive() {
  return process.env.GATE_PAYROLL_MERCURY_PAY === 'true' && payrollMercuryStatusLive();
}

// GATE_PAYROLL_FORM_FIGURES read at CALL time — strict 'true' only, so an unset
// variable is off. Gates GET /api/admin/payroll/forms (services/payroll-form-
// figures.js) and the Tax forms section of the Payroll tab. Off = the route
// answers 404. Shows figures to an admin; files, pays and sends nothing.
function payrollFormFiguresLive() {
  return process.env.GATE_PAYROLL_FORM_FIGURES === 'true';
}

// GATE_PAYROLL_TIME_OFF read at CALL time — strict 'true' only, so an unset variable is
// off. Gates paid time off and holidays on pay runs (services/payroll-time-off.js,
// payroll-runs.js, payroll-calc.js, routes/admin-payroll.js). Off = every output is
// byte for byte today's.
function payrollTimeOffLive() {
  return process.env.GATE_PAYROLL_TIME_OFF === 'true';
}

// GATE_PAYROLL_PAY_LINES read at CALL time — strict 'true' only, so an unset variable is
// off. Gates the review bonus, commission, health allowance and employer HSA pay lines on
// pay runs and the regular-rate overtime they cause (services/payroll-pay-lines.js,
// payroll-regular-rate.js, payroll-runs.js, payroll-calc.js, payroll-form-figures.js,
// routes/admin-payroll.js). Off = every output and route is byte for byte today's.
function payrollPayLinesLive() {
  return process.env.GATE_PAYROLL_PAY_LINES === 'true';
}

// GATE_PAYROLL_FAMILY_EMPLOYEE read at CALL time — strict 'true' only, so an unset variable
// is off. Gates the family-employee setting and the unemployment tax exemption it causes
// (services/payroll-family-employee.js, payroll-runs.js, payroll-calc.js, payroll-w4.js,
// routes/admin-payroll.js). Off = every output and route is byte for byte today's.
function payrollFamilyEmployeeLive() {
  return process.env.GATE_PAYROLL_FAMILY_EMPLOYEE === 'true';
}

// GATE_PAYROLL_REVIEW_BONUS_IMPORT read at CALL time — strict 'true' only, so an unset variable
// is off. Gates the import of earned review bonus payouts as pay lines on pay runs
// (services/payroll-review-bonuses.js, payroll-runs.js). Needs GATE_PAYROLL_PAY_LINES. Off = nothing
// is imported and every pay run output is byte for byte today's.
function payrollReviewBonusImportLive() {
  return process.env.GATE_PAYROLL_REVIEW_BONUS_IMPORT === 'true';
}

// GATE_COMMISSION_SOLD_BY read at CALL time — strict 'true' only, so an unset variable is off.
// Gates the truck GPS check on field leads (routes/tech-field-lead.js), the estimate Sold by
// auto-fill and its admin routes (services/estimate-sold-by.js, admin-estimate-persistence.js,
// routes/admin-estimates.js) and the tech app's Neighbor flag. Off = the flag route, the modal
// and every estimate path are byte for byte today's and nothing is read, written or shown.
function commissionSoldByLive() {
  return process.env.GATE_COMMISSION_SOLD_BY === 'true';
}

// GATE_PAYROLL_COMMISSION_LEDGER read at CALL time — strict 'true' only, so an unset variable is off.
// Gates the commission ledger (services/payroll-commission.js, payroll-runs.js): commission sales,
// entries and the 'commission' pay lines made from customer payments. Needs GATE_PAYROLL_PAY_LINES.
// Off = no sales or entries are written and every open commission line comes off the next run.
function payrollCommissionLedgerLive() {
  return process.env.GATE_PAYROLL_COMMISSION_LEDGER === 'true';
}

// GATE_PORTAL_CHAT_FACTS read at CALL time — ships DARK, off unless exactly
// 'true'. The one reader for the portal assistant's account-fact tools
// (services/ai-assistant): on, the portal chat can show the customer a
// server-rendered card of their recent payments (the Billing tab's own
// rows) and the model is told only that it was shown; off, the chat has the
// PORTAL_CHAT_SELF_SERVE behavior alone (buttons, no account facts).
function portalChatFactsLive() {
  return process.env.GATE_PORTAL_CHAT_FACTS === 'true';
}


// GATE_PORTAL_CHAT_RESERVICE read at CALL time — ships DARK, off unless
// exactly 'true'. The one reader for the portal assistant's free re-service
// offer (services/ai-assistant offer_reservice). Needs PORTAL_CHAT_SELF_SERVE.
function portalChatReserviceLive() {
  return process.env.GATE_PORTAL_CHAT_RESERVICE === 'true';
}


// GATE_PORTAL_CHAT_OPEN read at CALL time — ships DARK, off unless exactly
// 'true'. The one reader for the opened-up portal assistant (services/
// ai-assistant/portal-open.js): the wider prompt, request_quote and
// request_move, the narrowed keyword hand-off, one hand-off item per chat.
// Needs PORTAL_CHAT_SELF_SERVE.
function portalChatOpenLive() {
  return process.env.GATE_PORTAL_CHAT_OPEN === 'true';
}

// GATE_PORTAL_AI_VOICE_PROFILE read at CALL time, strict `=== 'true'`, dark in every environment.
// Off, the portal assistant's instructions are today's prompts, byte for byte (no voice profile read).
function portalAiVoiceProfileLive() {
  return process.env.GATE_PORTAL_AI_VOICE_PROFILE === 'true';
}

// GATE_AWAY_WATCH read at CALL time — strict `=== 'true'`. The one reader for Away Watch + Welcome Home
// (property-preferences-schema.js writers, routes/property.js and admin-customers.js responses,
// job-card.js lines, complete-scheduled-service.js photo minimum). Off = no change anywhere.
function awayWatchLive() {
  return process.env.GATE_AWAY_WATCH === 'true';
}

// GATE_SMS_PROMPT_AUTOPROMOTE read at CALL time: 'true' = candidates, exams, activation and
// rollback; 'observe' = candidates, exams and recorded decisions only, nothing activates;
// unset or anything else = off. The canonical reader for sms-prompt-patch.js and the cron.
function smsPromptAutopromoteMode() {
  const raw = String(process.env.GATE_SMS_PROMPT_AUTOPROMOTE || '').trim().toLowerCase();
  if (raw === 'true') return 'true';
  return raw === 'observe' ? 'observe' : 'off';
}

// GATE_SMS_BARE_YES_REPLY read at CALL time — strict `=== 'true'`. The one
// reader for the inbound-SMS bare-YES rule (server/routes/twilio-webhook.js,
// decided by server/services/messaging/bare-yes-reply.js). Off = a bare YES is
// START, as before.
// GATE_CALL_HOLD read at CALL time, strict `=== 'true'`, dark (owner 2026-11-16, "ok build all"). Kill = unset.
function callHoldLive() {
  return process.env.GATE_CALL_HOLD === 'true';
}

function smsBareYesReplyLive() {
  return process.env.GATE_SMS_BARE_YES_REPLY === 'true';
}

module.exports = { gates, isEnabled, logGateStatus, gateEnvValue, gateEnvTimestamp, discountStackingLive, voiceRelayOpenaiLive, termiteAnnualPlanSelectionEnabled, leadInspectionLinkLive, recurringSeriesTopUpLive, cancelReseedsRecurringLive, rateReviewLive, cancelReseedInTermLive, estimateConsultationOfferLive, estimateEmailConsultationOfferLive, askWavesEmergencyCheckLive, commercialSuiteSizingLive, condoUnitFolioLive, autoDispatchSharedModelLive, bookCapacityCommitLive, visitPrepPhotosLive, reportPhotoContentLive, stampedZeroFreeLive, ibCancelAppointmentLive, ibCancelWithEffectsLive, emailAreaIntelLive, visitPrepPestReadLive, visitPrepReadSweepLive, outlinkTrackingLive, promiseEvidenceCloseLive, promiseContactCheckLive, adminAlertRelevanceLive, alertEpisodesLive, visitPrepPlantReadLive };
// Own-line reader exports go BELOW the object export above: an assignment above it is replaced with the object and lost
// (these three read undefined, so off, from #7911 and #7929 until 2026-11-18). feature-gates-own-line-exports.test.js checks it.
// GATE_RESERVICE_FOLD reader, on its own line so gate PRs never conflict.
module.exports.reserviceFoldLive = reserviceFoldLive;
// GATE_INVOICE_ESTIMATE_DISCOUNT_LINES reader, on its own line so gate PRs never conflict.
module.exports.invoiceEstimateDiscountLinesLive = invoiceEstimateDiscountLinesLive;
// GATE_RESERVICE_FOLD_LINK reader, on its own line so gate PRs never conflict.
module.exports.reserviceFoldLinkLive = reserviceFoldLinkLive;
// GATE_LIVE_CALL_UPSET_ALERT reader (bell-banners.js, kind live_call_upset), on its own line so gate PRs never conflict.
module.exports.liveCallUpsetAlertLive = liveCallUpsetAlertLive;
module.exports.bookArrivalGraceLive = bookArrivalGraceLive;
// GATE_CALL_HOLD reader, on its own line so gate PRs never conflict.
module.exports.callHoldLive = callHoldLive;
module.exports.ibSeriesMoveLive = ibSeriesMoveLive;
module.exports.customerRouteCheckMode = customerRouteCheckMode;
// GATE_CALL_CONFERENCE_PATH reader, on its own line so gate PRs never conflict.
module.exports.callConferencePathMode = callConferencePathMode;
// GATE_CALL_WARM_TRANSFER reader, on its own line so gate PRs never conflict.
module.exports.callWarmTransferLive = callWarmTransferLive;
// GATE_PORTAL_PLAN_START reader, on its own line so gate PRs never conflict.
module.exports.portalPlanStartLive = portalPlanStartLive;
// GATE_MOVING_ESTIMATE read at CALL time, strict `=== 'true'`, dark (owner 2026-11-02, moving PR B1). On, the Moving card's new-home estimate, its server-stamped setup-fee waiver and the accept-time move guards
// work (services/customer-moves.js). Off = no estimate action, no waiver, no guard. Kill = unset.
function movingEstimateLive() {
  return process.env.GATE_MOVING_ESTIMATE === 'true';
}
// GATE_MOVING_ESTIMATE reader, on its own line so gate PRs never conflict.
module.exports.movingEstimateLive = movingEstimateLive;
// GATE_MOVING_PORTAL read at CALL time, strict `=== 'true'`, dark (owner 2026-11-02, moving PR 2a). On, the customer app's My Plan offers "Take WaveGuard with you": the button opens the customer's own
// moving page (routes/property.js /moving), from Account Options and from the cancel flow's Moving reason. Off = no
// button and the route answers enabled:false / 404. Kill = unset.
function movingPortalLive() {
  return process.env.GATE_MOVING_PORTAL === 'true';
}
// GATE_MOVING_PORTAL reader, on its own line so gate PRs never conflict.
module.exports.movingPortalLive = movingPortalLive;
// GATE_MOVING_PAUSE read at CALL time, strict `=== 'true'`, dark (owner 2026-11-02 Q4, moving PR 2b). On, the daily 10:20 job sends the one reminder text a week before move-out, pauses the plans at the
// house a customer left with no new address, and closes the move after 60 days; the moving page's no-address receipt
// names the pause (services/customer-moves.js). Off = the job does nothing and the receipt is unchanged. Kill = unset.
function movingPauseLive() {
  return process.env.GATE_MOVING_PAUSE === 'true';
}
// GATE_MOVING_PAUSE reader, on its own line so gate PRs never conflict.
module.exports.movingPauseLive = movingPauseLive;
// GATE_MOVING_STOP_AT_MOVE_OUT read at CALL time, strict `=== 'true'`, dark (owner 2026-11-04 "YES app cancel those
// old-house visits"). On (with GATE_MOVING_PAUSE), the daily 10:20 move job also stops the plans at the house left by a
// customer who gave the new address but whose move is not applied by the move-out day, through the pause's own cancel
// (visits after move-out, no customer text, no fee), and the moving page's receipt says so (services/customer-moves.js).
// Off = only moves with no address pause, and the receipt is unchanged. Kill = unset.
function movingStopAtMoveOutLive() {
  return movingPauseLive() && process.env.GATE_MOVING_STOP_AT_MOVE_OUT === 'true';
}
// GATE_MOVING_STOP_AT_MOVE_OUT reader, on its own line so gate PRs never conflict.
module.exports.movingStopAtMoveOutLive = movingStopAtMoveOutLive;
// GATE_MOVING_AUTO_APPLY read at CALL time, strict `=== 'true'`, dark (owner 2026-11-04, option A). On, a job every 15 minutes applies a submitted move once its new-home estimate is accepted, through
// Apply move's own preview and confirm (services/customer-moves.js autoApplyAcceptedMoves). Off = the office presses
// Apply move. Kill = unset.
function movingAutoApplyLive() {
  return process.env.GATE_MOVING_AUTO_APPLY === 'true';
}
// GATE_MOVING_AUTO_APPLY reader, on its own line so gate PRs never conflict.
module.exports.movingAutoApplyLive = movingAutoApplyLive;
// GATE_MOVING_AUTO_ESTIMATE read at CALL time, strict `=== 'true'`, dark (owner 2026-11-04, option A). On (with
// GATE_MOVING_ESTIMATE), a job every 15 minutes makes the new-home estimate for a submitted in-area move, once, as a
// draft (services/moving-auto-estimate.js). It runs one paid property lookup per move. Off = the office makes
// the estimate. Kill = unset.
function movingAutoEstimateLive() {
  return movingEstimateLive() && process.env.GATE_MOVING_AUTO_ESTIMATE === 'true';
}
// GATE_MOVING_AUTO_ESTIMATE reader, on its own line so gate PRs never conflict.
module.exports.movingAutoEstimateLive = movingAutoEstimateLive;
// GATE_MOVING_AUTO_SEND read at CALL time, strict `=== 'true'`, dark (owner 2026-11-04, option A). On (with
// GATE_MOVING_AUTO_ESTIMATE), a job every 15 minutes sends the new-home estimate the app made, once, through the
// office's estimate send: email at once, the moving text from 8 AM to 8 PM ET (services/moving-auto-send.js). It
// sends customer messages. Off = the office sends the app's draft. Kill = unset.
function movingAutoSendLive() {
  return movingAutoEstimateLive() && process.env.GATE_MOVING_AUTO_SEND === 'true';
}
// GATE_MOVING_AUTO_SEND reader, on its own line so gate PRs never conflict.
module.exports.movingAutoSendLive = movingAutoSendLive;
// GATE_ONETIME_PLAN_OFFER read at CALL time, dark (owner 2026-11-19, "build"; live: owner 2026-11-20, "i want auto").
// 'shadow' = each morning a job prices the Quarterly Pest Control Service plan for every one-time pest or roach job whose
// service was done 3 to 14 days ago, for a customer the offer is for, and emails one sample of the offer to the office
// (services/onetime-plan-offer.js). It saves no estimate and no customer gets a message. 'live' = the same jobs, no office
// sample: the job makes the customer's estimate (setup fee $0, good 30 days) and sends the customer the offer email through
// the email division, once per job and once per customer per 12 months, and only once the offer template is published. 'live'
// sends a customer message: the flip is the owner's. A morning on which the price settings stop every price raises one
// admin notification. Every other value, 'true' included, is off. The value is compared as written: 'Live', 'Shadow' or a
// padded ' shadow ' is off too. Kill = unset.
function onetimePlanOfferMode() {
  const value = process.env.GATE_ONETIME_PLAN_OFFER;
  return value === 'live' || value === 'shadow' ? value : 'off';
}
// GATE_ONETIME_PLAN_OFFER reader, on its own line so gate PRs never conflict.
module.exports.onetimePlanOfferMode = onetimePlanOfferMode;
// GATE_ONETIME_PLAN_EXPANDED_SERVICES read at CALL time, strict `=== 'true'`, dark (owner 2026-11-27).
// Widens services/onetime-plan-offer.js beyond general pest & cockroach jobs to surface unconverted completed WDO
// inspections, rodent trapping jobs, stinging insect removals, and Waves Assessments (lawn_inspection) as office items
// for 1-click Pest/Lawn plan quoting (never auto-sends the general-pest template). Kill = unset.
function onetimePlanExpandedServicesLive() {
  return process.env.GATE_ONETIME_PLAN_EXPANDED_SERVICES === 'true';
}
// GATE_ONETIME_PLAN_EXPANDED_SERVICES reader, on its own line so gate PRs never conflict.
module.exports.onetimePlanExpandedServicesLive = onetimePlanExpandedServicesLive;
// GATE_INVENTORY_MARGIN_WATCHDOG read at CALL time, strict `=== 'true'`, dark (owner 2026-11-27).
// Daily read-only one-way watchdog alerting on >10% approved vendor cost spikes, <35% modeled gross margin,
// or missing/broken COGS mappings (services/inventory-margin-watchdog.js). Never auto-cuts retail prices. Kill = unset.
function inventoryMarginWatchdogLive() {
  return process.env.GATE_INVENTORY_MARGIN_WATCHDOG === 'true';
}
// GATE_INVENTORY_MARGIN_WATCHDOG reader, on its own line so gate PRs never conflict.
module.exports.inventoryMarginWatchdogLive = inventoryMarginWatchdogLive;
// GATE_APP_RATING_PROMPT reader, on its own line so gate PRs never conflict.
module.exports.appRatingPromptMode = appRatingPromptMode;
module.exports.lawnScoreScaleV2Live = lawnScoreScaleV2Live;
module.exports.packageFollowupAutobookLive = packageFollowupAutobookLive;
// GATE_LAWN_NO_SEASON_BOOST reader (kept off the end-of-file append point, where gate PRs keep colliding).
module.exports.lawnNoSeasonBoostLive = lawnNoSeasonBoostLive;
// GATE_PAYER_INVOICE_SMS reader, on its own line so gate PRs never conflict.
module.exports.payerInvoiceSmsLive = payerInvoiceSmsLive;
// Exported on its own line (not in the shared list above) so concurrent gate
// PRs appending to that one-line list never conflict with this one.
module.exports.knownGateCatalog = knownGateCatalog;
// GATE_MULTI_HOME_ALL_HOMES read at CALL time, strict `=== 'true'`, dark (owner ruling 2026-08-06 / 2026-11-04, family PR 2).
// On, the 15-minute job (services/multi-home-discount-apply.js) puts the Multi-Home Discount on the upcoming visits of
// the other homes of a family when one home's recurring plan starts with it. It changes prices, so the owner flips it.
// Off = the job returns before any query. Kill = unset (discounts already written stay).
function multiHomeAllHomesLive() {
  return process.env.GATE_MULTI_HOME_ALL_HOMES === 'true';
}
// GATE_MULTI_HOME_ALL_HOMES reader, on its own line so gate PRs never conflict.
module.exports.multiHomeAllHomesLive = multiHomeAllHomesLive;
// GATE_MULTI_HOME_DISCOUNT_EMAIL read at CALL time, strict `=== 'true'`, dark (owner 2026-11-04, family PR 3).
// On, the job right after the Multi-Home Discount job (services/multi-home-discount-email.js) sends the paying address
// ONE "Your Multi-Home Discount is on" email per source estimate once every home of the family has the discount. The owner
// flips it only after approving the copy. Off = no query, no send. Kill = unset.
function multiHomeDiscountEmailLive() {
  return process.env.GATE_MULTI_HOME_DISCOUNT_EMAIL === 'true';
}
// GATE_MULTI_HOME_DISCOUNT_EMAIL reader, on its own line so gate PRs never conflict.
module.exports.multiHomeDiscountEmailLive = multiHomeDiscountEmailLive;

// GATE_SMS_LEDGER_STALL_FEED reader, on its own line so gate PRs never conflict.
module.exports.smsLedgerStallFeedLive = smsLedgerStallFeedLive;
// GATE_PUBLIC_WATERING_PLAN reader, on its own line so gate PRs never conflict.
module.exports.publicWateringPlanLive = publicWateringPlanLive;
// GATE_UNDO_MANUAL_PAYMENT reader, on its own line so gate PRs never conflict.
module.exports.undoManualPaymentLive = undoManualPaymentLive;
// GATE_CHECKOUT_TENDER_RECEIPT reader. Below the `module.exports = {` reassignment: an export line above it is wiped.
module.exports.checkoutTenderReceiptLive = checkoutTenderReceiptLive;
// GATE_REPORT_AFTER_PAY read at CALL time (so a flip needs no redeploy). Strict `=== 'true'`. On, a payment on the visit day holds an
// arrived visit it alone bills open for its report (invoice-issued-closeout.js recordReportAfterPayHold, read back by reportAfterPayHold).
// Reader and export sit below the `module.exports = {` reassignment: an export line above it is wiped.
function reportAfterPayLive() {
  return process.env.GATE_REPORT_AFTER_PAY === 'true';
}
module.exports.reportAfterPayLive = reportAfterPayLive;
// GATE_REPORT_OWN_NOTE read at CALL time (so a flip needs no redeploy). Strict `=== 'true'`. On, POST /:serviceId/pest-recap/report-note
// answers with the technician's own note, tidied by one paid model call (report-own-note-writer.js cleanReportNote).
// Reader and export sit below the `module.exports = {` reassignment: an export line above it is wiped.
function reportOwnNoteLive() {
  return process.env.GATE_REPORT_OWN_NOTE === 'true';
}
module.exports.reportOwnNoteLive = reportOwnNoteLive;
// GATE_TECH_VISIT_TEXTS read at CALL time (so a flip needs no redeploy). Strict `=== 'true'`. On, GET /:id/visit-texts answers the visit's
// customer texts for the technician's Visit Brief. Reader and export sit below the `module.exports = {` reassignment: an export line above it is wiped.
function techVisitTextsLive() {
  return process.env.GATE_TECH_VISIT_TEXTS === 'true';
}
module.exports.techVisitTextsLive = techVisitTextsLive;
// GATE_TECH_VISIT_TEXT_PHOTOS read at CALL time. Strict `=== 'true'`. On (and GATE_TECH_VISIT_TEXTS on), GET /:id/visit-texts signs the
// customer's texted-in photos. Reader and export sit below the `module.exports = {` reassignment: an export line above it is wiped.
function techVisitTextPhotosLive() {
  return process.env.GATE_TECH_VISIT_TEXT_PHOTOS === 'true';
}
module.exports.techVisitTextPhotosLive = techVisitTextPhotosLive;
// GATE_LAWN_REC_PREPARE read at CALL time (so a flip needs no redeploy). Strict `=== 'true'`. On, the lawn Fast Complete sheet starts the
// lawn recommendation call before the Complete tap (lawn-fast-complete.js prepareLawnRecommendations). It can add paid model calls, so the
// owner flips it. Reader and export sit below the `module.exports = {` reassignment: an export line above it is wiped.
function lawnRecPrepareLive() {
  return process.env.GATE_LAWN_REC_PREPARE === 'true';
}
module.exports.lawnRecPrepareLive = lawnRecPrepareLive;
// GATE_AUTO_DISPATCH_RAIN_TERM_73H read at CALL time (so a flip needs no redeploy). Strict `=== 'true'`. On (with GATE_AUTO_DISPATCH_RAIN_TERM='true'),
// allows nightly rain-term moves to land 73+ hours ahead instead of 5+ days ahead (~$0.40-$0.80/mo extra proofreader checks; owner flips it).
// Reader and export sit below the `module.exports = {` reassignment: an export line above it is wiped.
function autoDispatchRainTerm73hLive() {
  return process.env.GATE_AUTO_DISPATCH_RAIN_TERM_73H === 'true';
}
module.exports.autoDispatchRainTerm73hLive = autoDispatchRainTerm73hLive;
// GATE_WALLET_CARD_SAVE read at CALL time (so a flip needs no redeploy). Strict `=== 'true'`, dark (owner 2026-12-14 ALL REC).
// On, enables Apple Pay & Google Pay card-saving (Express Checkout Element) under the Card tab on Estimates, Secure Appointment links,
// and Customer Portal Add Card modals, strictly after consent is checked and hidden on door-side phone handoffs. Kill = unset.
function walletCardSaveLive() {
  return process.env.GATE_WALLET_CARD_SAVE === 'true';
}
module.exports.walletCardSaveLive = walletCardSaveLive;
// GATE_ONSITE_CONTACT_AUTO_TEXTS read at CALL time (so a flip needs no redeploy). Strict `=== 'true'`, dark (owner 2026-12-15 "add auto text").
// On, shows the optional admin checkbox on Create/Edit Appointment to auto-send booking confirmation, 72h/24h reminders, and en-route map-only
// (`vr_...`) texts to a manually added single-visit on-site contact via `visit_text_recipients` (source `admin_onsite_contact`). Off = checkbox
// hidden, `autoText: true` returns 409, and `admin_onsite_contact` rows never send or open map links. Kill = unset.
function onsiteContactAutoTextsLive() {
  return process.env.GATE_ONSITE_CONTACT_AUTO_TEXTS === 'true';
}
module.exports.onsiteContactAutoTextsLive = onsiteContactAutoTextsLive;
// GATE_PARTIAL_PAYMENTS reader, on its own line so gate PRs never conflict.
module.exports.partialPaymentsLive = partialPaymentsLive;
// GATE_IB_RECORD_PAYMENT_PARTIAL reader, on its own line.
module.exports.ibRecordPaymentPartialLive = ibRecordPaymentPartialLive;
// GATE_ADMIN_MFA readers (mid-list, away from the end other gate PRs append to).
module.exports.adminMfaLive = adminMfaLive;
module.exports.adminMfaEnforceLive = adminMfaEnforceLive;
// GATE_STAFF_GOOGLE_SIGNIN reader, beside its staff sign-in siblings.
module.exports.staffGoogleSigninLive = staffGoogleSigninLive;
// GATE_IB_DELETE_CUSTOMER reader, on its own line so gate PRs never conflict.
module.exports.ibDeleteCustomerLive = ibDeleteCustomerLive;
// GATE_WATERING_CATCHUP reader, on its own line so gate PRs never conflict.
module.exports.wateringCatchupLive = wateringCatchupLive;
// Exported on its own line (not in the shared list above) so concurrent gate
// PRs appending to that one-line list never conflict with this one.
module.exports.smsLinkWrapLive = smsLinkWrapLive;
// GATE_FAST_COMPLETE_UNDO_SEND read at CALL time (so a flip needs no redeploy). Strict `=== 'true'`, dark by default.
function fastCompleteUndoSendLive() {
  return process.env.GATE_FAST_COMPLETE_UNDO_SEND === 'true';
}
module.exports.fastCompleteUndoSendLive = fastCompleteUndoSendLive;
// GATE_FAST_COMPLETE_PHASE1 read at CALL time (so a flip needs no redeploy). Strict `=== 'true'`, dark by default.
function fastCompletePhase1Live() {
  return process.env.GATE_FAST_COMPLETE_PHASE1 === 'true';
}
module.exports.fastCompletePhase1Live = fastCompletePhase1Live;
module.exports.homeLineLive = homeLineLive;
module.exports.smsVoiceProfilePinVersion = smsVoiceProfilePinVersion;
module.exports.smsPromptB1Live = smsPromptB1Live;
module.exports.signupSingleEmailLive = signupSingleEmailLive;
module.exports.leadEmailLinksLive = leadEmailLinksLive;
module.exports.callCommercialDictatedBookingLive = callCommercialDictatedBookingLive;
module.exports.callCommercialAssessmentBookingLive = callCommercialAssessmentBookingLive;
module.exports.callExtractionSystemPromptLive = callExtractionSystemPromptLive;
module.exports.callFirstNameAdvisoryLive = callFirstNameAdvisoryLive;
module.exports.callAgreedOneTimeJobLive = callAgreedOneTimeJobLive;
module.exports.callLeadFormAddressStreetLevelLive = callLeadFormAddressStreetLevelLive;
module.exports.bookPreferredTimeLive = bookPreferredTimeLive;
module.exports.lawnWateringRuleLive = lawnWateringRuleLive;
module.exports.lawnWateringForecastLive = lawnWateringForecastLive;
module.exports.lawnWateringTextForecastLive = lawnWateringTextForecastLive;
module.exports.lawnWateringTextHoursLive = lawnWateringTextHoursLive;
module.exports.lawnWateringTextVoiceLive = lawnWateringTextVoiceLive;
module.exports.lawnCoverageHideDefaultZonesLive = lawnCoverageHideDefaultZonesLive;
module.exports.lawnProgramDetailLive = lawnProgramDetailLive;
module.exports.lawnVisitMemoryLive = lawnVisitMemoryLive;
// Own line (P19b) so concurrent gate PRs appending to the shared list never conflict.
module.exports.lawnPairedRecheckLive = lawnPairedRecheckLive;
module.exports.lawnDiagnosticEvidenceLive = lawnDiagnosticEvidenceLive;
module.exports.lawnWateringSmsLive = lawnWateringSmsLive;
module.exports.lawnWateringEveryVisitLive = lawnWateringEveryVisitLive;
module.exports.dunningCustomerSchedulePrereqsLive = dunningCustomerSchedulePrereqsLive;
module.exports.dunningCustomerScheduleLive = dunningCustomerScheduleLive;
module.exports.dunningCustomerScheduleAllowlist = dunningCustomerScheduleAllowlist;
module.exports.dunningCustomerScheduleAllowlistStatus = dunningCustomerScheduleAllowlistStatus;
module.exports.zoneRouteDaysLive = zoneRouteDaysLive;
module.exports.callAddressOnFileAssistLive = callAddressOnFileAssistLive;
module.exports.callRouteSpellingRetryLive = callRouteSpellingRetryLive;
module.exports.lawnAssessmentRefereeLive = lawnAssessmentRefereeLive;
module.exports.billingEmailDetailsLive = billingEmailDetailsLive;
module.exports.estimateTwoHourEmailStopsLive = estimateTwoHourEmailStopsLive;
module.exports.estimateReplyPauseSinceEstimateLive = estimateReplyPauseSinceEstimateLive;
module.exports.newLeadDripStepsLive = newLeadDripStepsLive;
module.exports.billingMonthlyCatchupLive = billingMonthlyCatchupLive;
module.exports.multiTechConfirmLive = multiTechConfirmLive;
// GATE_ADS_CAPACITY_WORK_DAYS reader, on its own line so gate PRs never conflict.
module.exports.adsCapacityWorkDaysLive = adsCapacityWorkDaysLive;
// GATE_ADS_GAP_RULE reader, on its own line so gate PRs never conflict.
module.exports.adsGapRuleMode = adsGapRuleMode;
// GATE_TECH_WORK_DAYS reader, on its own line so gate PRs never conflict.
module.exports.techWorkDaysLive = techWorkDaysLive;
// GATE_TECH_SHIFT_HOURS reader, on its own line so gate PRs never conflict.
module.exports.techShiftHoursLive = techShiftHoursLive;
// GATE_TECH_JOB_TYPE_CHECKS reader, on its own line so gate PRs never conflict.
module.exports.techJobTypeChecksLive = techJobTypeChecksLive;
// GATE_SECOND_TECH_LOWS reader, on its own line so gate PRs never conflict.
module.exports.secondTechLowsLive = secondTechLowsLive;
// GATE_SERVICE_LINE_MAP reader, on its own line so gate PRs never conflict.
module.exports.serviceLineMapMode = serviceLineMapMode;
// GATE_UNASSIGNED_VISIT_GUARD reader, on its own line so gate PRs never conflict.
module.exports.unassignedVisitGuardLive = unassignedVisitGuardLive;
module.exports.territoryRoutingLive = territoryRoutingLive;
module.exports.territoryNightRunLive = territoryNightRunLive;
module.exports.autoDispatchArrivalSearchMode = autoDispatchArrivalSearchMode;
module.exports.autoDispatchDayRulesLive = autoDispatchDayRulesLive;
module.exports.autoDispatchKeepTechLive = autoDispatchKeepTechLive;
// Exported on its own line (not in the shared list above) so concurrent gate
// PRs appending to that one-line list never conflict with this one.
module.exports.payAfterFirstVisitLive = payAfterFirstVisitLive;
module.exports.pafExistingCustomersLive = pafExistingCustomersLive;
module.exports.pafSetupFeeLive = pafSetupFeeLive;
module.exports.pafPrepayLive = pafPrepayLive;
module.exports.pafTermiteLive = pafTermiteLive;
module.exports.adminBodyGuardAllLive = adminBodyGuardAllLive;
// PORTAL_CHAT_SELF_SERVE reader, on its own line so gate PRs never conflict.
module.exports.portalChatSelfServeLive = portalChatSelfServeLive;
// gates 1775330914
// GATE_SERIES_MOVE_CARRIES_VISIT reader, on its own line mid-block (not the
// shared list, not the file's last line) so other gate PRs never conflict.
module.exports.seriesMoveCarriesVisitLive = seriesMoveCarriesVisitLive;
// GATE_REPORT_WRITER_RULES reader, exported at the end of the file (after the
// shared list) so gate PRs adding lines above never touch this one.
module.exports.reportWriterRulesLive = reportWriterRulesLive;
// GATE_REPORT_BLOG_POST reader, on its own line beside the writer rules'.
module.exports.reportBlogPostLive = reportBlogPostLive;
module.exports.reportAskAiLive = reportAskAiLive;
module.exports.blogSearchSuggestLive = blogSearchSuggestLive;
module.exports.kbSpeciesQaLive = kbSpeciesQaLive;
// GATE_PORTAL_CHAT_FACTS reader, on its own line so gate PRs never conflict.
module.exports.portalChatFactsLive = portalChatFactsLive;
// GATE_PORTAL_CHAT_RESERVICE reader, on its own line so gate PRs never conflict.
module.exports.portalChatReserviceLive = portalChatReserviceLive;
// GATE_PORTAL_CHAT_OPEN reader, on its own line so gate PRs never conflict.
module.exports.portalChatOpenLive = portalChatOpenLive;
// GATE_PORTAL_AI_VOICE_PROFILE reader, on its own line so gate PRs never conflict. portal-ai-voice-reader-anchor
module.exports.portalAiVoiceProfileLive = portalAiVoiceProfileLive;
// GATE_TYPED_DECISIONS reader, on its own line so gate PRs adding lines above
// never touch this one.
module.exports.typedDecisionsLive = typedDecisionsLive;
module.exports.callIncidentsLive = callIncidentsLive;
// GATE_CALL_SOUND_CHECK read at RUN time, strict `=== 'true'`, dark (owner 2026-11-25 "both"). It has a gate because each
// listen is a paid Gemini call (services/call-sound-check.js holds the daily cap). Off = no download, no model call, no
// write. Kill = unset.
function callSoundCheckLive() {
  return process.env.GATE_CALL_SOUND_CHECK === 'true';
}
// GATE_CALL_SOUND_CHECK reader, on its own line so gate PRs never conflict.
module.exports.callSoundCheckLive = callSoundCheckLive;
module.exports.typedDecisionsClefLive = typedDecisionsClefLive;
module.exports.visitAccessSweepLive = visitAccessSweepLive;
module.exports.visitAccessCardsLive = visitAccessCardsLive;
module.exports.photoPrivacyMode = photoPrivacyMode;
module.exports.askWavesJevCheckMode = askWavesJevCheckMode;
module.exports.tsTechFindingsCopyLive = tsTechFindingsCopyLive;
module.exports.tsLightingLive = tsLightingLive;
module.exports.tsWatchListLive = tsWatchListLive;
// GATE_TS_PEST_CHECK reader, on its own line so gate PRs never conflict.
module.exports.tsPestCheckLive = tsPestCheckLive;
// GATE_TS_OUTLINE reader, on its own line so gate PRs never conflict.
module.exports.tsOutlineLive = tsOutlineLive;
// GATE_PEST_OUTLINE reader, on its own line so gate PRs never conflict.
module.exports.pestOutlineLive = pestOutlineLive;
// GATE_MOSQUITO_OUTLINE reader, on its own line so gate PRs never conflict.
module.exports.mosquitoOutlineLive = mosquitoOutlineLive;
// GATE_TS_TECH_PARAGRAPH reader, on its own line so gate PRs never conflict.
module.exports.tsTechParagraphLive = tsTechParagraphLive;
module.exports.lawnFastCompleteLive = lawnFastCompleteLive;
module.exports.noteBoxPhotosLive = noteBoxPhotosLive;
module.exports.laneVoiceFillLive = laneVoiceFillLive;
module.exports.typedVoiceFillLive = typedVoiceFillLive;
// GATE_LLM_COST_TRACKING reader, on its own line.
module.exports.llmCostTrackingLive = llmCostTrackingLive;
// GATE_LLM_CIRCUIT_BREAKER reader, on its own line.
module.exports.llmCircuitBreakerLive = llmCircuitBreakerLive;
// GATE_FAST_COMPLETE_VOICE_FILL reader, on its own line so gate PRs adding lines above
// never touch this one.
module.exports.fastCompleteVoiceFillLive = fastCompleteVoiceFillLive;
// GATE_FAST_COMPLETE_REPORT reader, on its own line so gate PRs adding lines
// above never touch this one.
module.exports.fastCompleteReportLive = fastCompleteReportLive;
// GATE_SERIES_MOVE_TEXT_COALESCE reader, on its own line.
module.exports.seriesMoveTextCoalesceLive = seriesMoveTextCoalesceLive;
// GATE_SMS_UNANSWERED_REPLY reader, on its own line.
module.exports.smsUnansweredReplyLive = smsUnansweredReplyLive;
// GATE_CONTACT_LOGIN reader, on its own line.
module.exports.contactLoginLive = contactLoginLive;
// GATE_CONTACT_LOGIN_HOLDER_ONLY reader, on its own line.
module.exports.contactLoginHolderOnlyLive = contactLoginHolderOnlyLive;
// GATE_IB_STAFF_AUTOPAY_OFF reader, on its own line.
module.exports.ibStaffAutopayOffLive = ibStaffAutopayOffLive;
// GATE_MONEY_NOTICE_CATCHUP reader, on its own line.
module.exports.moneyNoticeCatchupLive = moneyNoticeCatchupLive;
// GATE_STAFF_DOC_PREFILL reader, on its own line.
module.exports.staffDocPrefillLive = staffDocPrefillLive;
// GATE_IB_ACCEPT_ESTIMATE reader, on its own line.
module.exports.ibAcceptEstimateLive = ibAcceptEstimateLive;
// GATE_IB_SEND_ESTIMATE reader, on its own line.
module.exports.ibSendEstimateLive = ibSendEstimateLive;
// GATE_IB_RECORD_PAYMENT reader, on its own line.
module.exports.ibRecordPaymentLive = ibRecordPaymentLive;
// GATE_IB_LEAD_CONVERT reader, on its own line.
module.exports.ibLeadConvertLive = ibLeadConvertLive;
// GATE_SHORTLINK_LEGACY_EXPIRE reader, on its own line.
module.exports.shortlinkLegacyExpireLive = shortlinkLegacyExpireLive;
// GATE_ADS_NEGATIVES reader, on its own line so gate PRs never conflict.
module.exports.adsNegativesLive = adsNegativesLive;
// GATE_ADS_HEALTH_ALERTS reader, on its own line so gate PRs never conflict.
module.exports.adsHealthAlertsMode = adsHealthAlertsMode;
// GATE_DUPLICATES_SAME_ADDRESS reader, on its own line.
module.exports.duplicatesSameAddressLive = duplicatesSameAddressLive;
// GATE_DUPLICATES_SAME_NAME reader, on its own line.
module.exports.duplicatesSameNameLive = duplicatesSameNameLive;
// GATE_ESTIMATE_SENT_CLOSES_ASSESSMENT reader, on its own line.
module.exports.estimateSentClosesAssessmentLive = estimateSentClosesAssessmentLive;
// GATE_PERMIT_DETAIL_SYNC reader, on its own line so gate PRs never conflict.
module.exports.permitDetailSyncLive = permitDetailSyncLive;
// GATE_LOOKUP_BUSINESS_IDENTITY reader, on its own line so gate PRs never conflict.
module.exports.lookupBusinessIdentityLive = lookupBusinessIdentityLive;
// GATE_LOOKUP_LISTING_SIZE reader, on its own line so gate PRs never conflict.
module.exports.lookupListingSizeLive = lookupListingSizeLive;
// GATE_LOOKUP_ADDRESS_STATUS reader, on its own line so gate PRs never conflict.
module.exports.lookupAddressStatusLive = lookupAddressStatusLive;
// GATE_LOOKUP_PERMIT_FACTS reader, on its own line so gate PRs never conflict.
module.exports.lookupPermitFactsLive = lookupPermitFactsLive;
// GATE_LAWN_RAINFAST_WATCH reader, on its own line so gate PRs never conflict.
module.exports.lawnRainfastWatchLive = lawnRainfastWatchLive;
// GATE_LAWN_REPORT_PHOTO_SET reader, on its own line so gate PRs never conflict.
module.exports.lawnReportPhotoSetLive = lawnReportPhotoSetLive;
// GATE_RELAY_UNBOOKED_HANDOFF reader, on its own line so gate PRs never conflict.
module.exports.relayUnbookedHandoffLive = relayUnbookedHandoffLive;
// GATE_LAWN_TECH_PARAGRAPH reader, on its own line so gate PRs never conflict.
module.exports.lawnTechParagraphLive = lawnTechParagraphLive;
// GATE_LAWN_VISIT_SUMMARY_V2 reader, on its own line so gate PRs never conflict.
module.exports.lawnVisitSummaryV2Live = lawnVisitSummaryV2Live;
// GATE_LAWN_REPORT_COPY_FIXES reader, on its own line so gate PRs never conflict.
module.exports.lawnReportCopyFixesLive = lawnReportCopyFixesLive;
// GATE_LAWN_REPORT_LAYOUT reader, on its own line so gate PRs never conflict.
module.exports.lawnReportLayoutLive = lawnReportLayoutLive;

// GATE_LAWN_REPORT_POLISH reader, on its own line so gate PRs never conflict.
module.exports.lawnReportPolishLive = lawnReportPolishLive;
module.exports.lawnReportPolishFreezeLive = lawnReportPolishFreezeLive;
// GATE_LAWN_REPORT_STAGE1_FIXES reader, on its own line so gate PRs never conflict.
module.exports.lawnReportStage1FixesLive = lawnReportStage1FixesLive;
module.exports.lawnWaterRainLive = lawnWaterRainLive;
module.exports.lawnWaterRainFreezeLive = lawnWaterRainFreezeLive;
// GATE_LAWN_WATER_IN_RAIN reader, on its own line so gate PRs never conflict.
module.exports.lawnWaterInRainLive = lawnWaterInRainLive;
// GATE_ONSITE_CALLER_DEMOTE reader, on its own line so gate PRs never conflict.
module.exports.onSiteCallerDemoteLive = onSiteCallerDemoteLive;
// GATE_PREPAY_MINT_PRICE_HOLD reader, on its own line so gate PRs never conflict.
module.exports.prepayMintPriceHoldMode = prepayMintPriceHoldMode;
// GATE_ESTIMATE_OFFER_TIERS reader, on its own line so gate PRs never conflict.
module.exports.estimateOfferTiersLive = estimateOfferTiersLive;
// GATE_ESTIMATE_DUE_FIRST_VISIT reader, on its own line so gate PRs never conflict.
module.exports.estimateDueFirstVisitLive = estimateDueFirstVisitLive;
// GATE_ESTIMATE_FOLLOWUP_SERVICE_NAME reader, on its own line so gate PRs never conflict.
module.exports.estimateFollowupServiceNameLive = estimateFollowupServiceNameLive;
// GATE_LAWN_V13 reader, on its own line so gate PRs never conflict.
module.exports.lawnV13Live = lawnV13Live;
// GATE_LAWN_BERMUDA_REMOVAL reader, on its own line so gate PRs never conflict.
module.exports.lawnBermudaRemovalLive = lawnBermudaRemovalLive;
// GATE_LAWN_SPOT_RULES reader, on its own line so gate PRs never conflict.
module.exports.lawnSpotRulesLive = lawnSpotRulesLive;
// GATE_LAWN_TREATMENT_GUIDE reader, on its own line so gate PRs never conflict.
module.exports.lawnTreatmentGuideLive = lawnTreatmentGuideLive;
// GATE_LAWN_TROUBLE_AREAS reader, on its own line so gate PRs never conflict.
module.exports.lawnTroubleAreasLive = lawnTroubleAreasLive;
// GATE_LAWN_DEC_LARGE_PATCH_K reader, on its own line so gate PRs never conflict.
module.exports.lawnDecLargePatchKLive = lawnDecLargePatchKLive;
// GATE_LAWN_CHINCH_TETRINO_RATE reader, on its own line so gate PRs never conflict.
module.exports.lawnChinchTetrinoRateLive = lawnChinchTetrinoRateLive;
// GATE_LAWN_SPOT_TARGET reader, on its own line so gate PRs never conflict.
module.exports.lawnSpotTargetLive = lawnSpotTargetLive;
// GATE_LAWN_PHOTO_LABEL_PICK reader, on its own line so gate PRs never conflict.
module.exports.lawnPhotoLabelPickLive = lawnPhotoLabelPickLive;
// GATE_LAWN_REPORT_FACTS reader, on its own line so gate PRs never conflict.
module.exports.lawnReportFactsLive = lawnReportFactsLive;
// GATE_LAWN_REPORT_FACTS tie part (needs the Visit Summary and report lead gates), on its own line.
module.exports.lawnReportTiesLive = lawnReportTiesLive;
// GATE_MULTI_TECH_TEXT_TIMES reader, on its own line so gate PRs never conflict.
module.exports.multiTechTextTimesLive = multiTechTextTimesLive;
// GATE_SERVER_DICTATION reader, on its own line so gate PRs never conflict.
module.exports.serverDictationLive = serverDictationLive;
// GATE_REPORT_PLAN_RESCHEDULE reader, on its own line so gate PRs never conflict.
module.exports.reportPlanRescheduleLive = reportPlanRescheduleLive;
// GATE_IB_INVOICE_ACTIONS reader, on its own line so gate PRs never conflict.
module.exports.ibInvoiceActionsLive = ibInvoiceActionsLive;
// GATE_IB_INVOICE_EMAIL reader, on its own line so gate PRs never conflict.
module.exports.ibInvoiceEmailLive = ibInvoiceEmailLive;
// GATE_IB_REPRICE_VISITS reader, on its own line so gate PRs never conflict.
module.exports.ibRepriceVisitsLive = ibRepriceVisitsLive;
// GATE_IB_BOOK_PLAN_VISITS reader, on its own line.
module.exports.ibBookPlanVisitsLive = ibBookPlanVisitsLive;
// GATE_IB_VOID_INVOICE reader, on its own line.
module.exports.ibVoidInvoiceLive = ibVoidInvoiceLive;
// GATE_IB_PREPAY_SWITCH reader, on its own line.
module.exports.ibPrepaySwitchLive = ibPrepaySwitchLive;
// GATE_IB_SCHEDULE_SMS reader, on its own line.
module.exports.ibScheduleSmsLive = ibScheduleSmsLive;
// GATE_IB_INVOICE_EDITS reader, on its own line.
module.exports.ibInvoiceEditsLive = ibInvoiceEditsLive;
// GATE_IB_INVOICE_REMINDERS reader, on its own line.
module.exports.ibInvoiceRemindersLive = ibInvoiceRemindersLive;
// GATE_IB_PAYMENT_PLAN reader, on its own line.
module.exports.ibPaymentPlanLive = ibPaymentPlanLive;
// GATE_IB_SET_BILL_TO reader, on its own line so gate PRs never conflict.
module.exports.ibSetBillToLive = ibSetBillToLive;
// GATE_IB_AGENT_REVIEW_DRAFTS reader, on its own line so gate PRs never conflict.
module.exports.ibAgentReviewDraftsLive = ibAgentReviewDraftsLive;
// GATE_IB_UNBLOCK_SENDER reader, on its own line so gate PRs never conflict.
module.exports.ibUnblockSenderLive = ibUnblockSenderLive;
// GATE_IB_COMPOSE_EMAIL reader, on its own line so gate PRs never conflict.
module.exports.ibComposeEmailLive = ibComposeEmailLive;
// GATE_IB_GENERAL_READ reader, on its own line so gate PRs never conflict.
module.exports.ibGeneralReadLive = ibGeneralReadLive;
// GATE_IB_GENERAL_EDIT reader, on its own line so gate PRs never conflict.
module.exports.ibGeneralEditLive = ibGeneralEditLive;
// GATE_IB_BILLING_MODE_EDIT reader, on its own line so gate PRs never conflict.
module.exports.ibBillingModeEditLive = ibBillingModeEditLive;
// GATE_AIO_GAP_SWEEP_MONTHLY reader, on its own line so gate PRs never conflict.
module.exports.aioGapSweepMonthlyLive = aioGapSweepMonthlyLive;
// GATE_DATAFORSEO_RESOLVE_POISONED reader, on its own line so gate PRs never conflict.
module.exports.dataforseoResolvePoisonedLive = dataforseoResolvePoisonedLive;
// GATE_PAYROLL reader, on its own line so gate PRs never conflict.
module.exports.payrollLive = payrollLive;
// GATE_PAYROLL_TAX_CALENDAR reader, on its own line so gate PRs never conflict.
module.exports.payrollTaxCalendarLive = payrollTaxCalendarLive;
// GATE_PAYROLL_MERCURY_STATUS reader, on its own line so gate PRs never conflict.
module.exports.payrollMercuryStatusLive = payrollMercuryStatusLive;
// GATE_PAYROLL_MERCURY_PAY reader, on its own line so gate PRs never conflict.
module.exports.payrollMercuryPayLive = payrollMercuryPayLive;
// GATE_PAYROLL_FORM_FIGURES reader, on its own line so gate PRs never conflict.
module.exports.payrollFormFiguresLive = payrollFormFiguresLive;
// GATE_PAYROLL_TIME_OFF reader, on its own line so gate PRs never conflict.
module.exports.payrollTimeOffLive = payrollTimeOffLive;
// GATE_PAYROLL_PAY_LINES reader, on its own line so gate PRs never conflict.
module.exports.payrollPayLinesLive = payrollPayLinesLive;
// GATE_PAYROLL_FAMILY_EMPLOYEE reader, on its own line so gate PRs never conflict.
module.exports.payrollFamilyEmployeeLive = payrollFamilyEmployeeLive;
// GATE_PAYROLL_REVIEW_BONUS_IMPORT reader, on its own line so gate PRs never conflict.
module.exports.payrollReviewBonusImportLive = payrollReviewBonusImportLive;
// GATE_COMMISSION_SOLD_BY reader, on its own line so gate PRs never conflict.
module.exports.commissionSoldByLive = commissionSoldByLive;
// GATE_PAYROLL_COMMISSION_LEDGER reader, on its own line so gate PRs never conflict.
module.exports.payrollCommissionLedgerLive = payrollCommissionLedgerLive;
// GATE_IB_TIER_UPGRADE_EMAIL reader, on its own line so gate PRs never conflict.
module.exports.ibTierUpgradeEmailLive = ibTierUpgradeEmailLive;
// GATE_TRUCK_CLOCK_IN reader, on its own line so gate PRs never conflict.
module.exports.truckClockInMode = truckClockInMode;
// GATE_CALL_LAST_NAME_LOOKUP reader, on its own line so gate PRs never conflict.
module.exports.callLastNameLookupLive = callLastNameLookupLive;
// GATE_PIN_PARKED_CHECK reader, on its own line so gate PRs never conflict.
module.exports.pinParkedCheckLive = pinParkedCheckLive;
// GATE_LAWN_REPORT_CLARITY reader, on its own line so gate PRs never conflict.
module.exports.lawnReportClarityLive = lawnReportClarityLive;
// GATE_FAST_COMPLETE_INVOICED_VISITS reader, on its own line so gate PRs never conflict.
module.exports.fastCompleteInvoicedVisitsLive = fastCompleteInvoicedVisitsLive;

// GATE_AGENT_SESSION_GUARD read at CALL time, strict `=== 'true'`: a flip or
// an unset kill needs no restart.
function agentSessionGuardLive() {
  return process.env.GATE_AGENT_SESSION_GUARD === 'true';
}
// GATE_AGENT_SESSION_GUARD reader, on its own line so gate PRs never conflict.
module.exports.agentSessionGuardLive = agentSessionGuardLive;
// GATE_STATION_FAST_COMPLETE reader, on its own line so gate PRs never conflict.
module.exports.stationFastCompleteLive = stationFastCompleteLive;

// GATE_LEAD_SERVICE_DISPLAY read at CALL time, strict `=== 'true'`: a flip or
// an unset kill needs no restart.
function leadServiceDisplayLive() {
  return process.env.GATE_LEAD_SERVICE_DISPLAY === 'true';
}
// GATE_LEAD_SERVICE_DISPLAY reader, on its own line so gate PRs never conflict.
module.exports.leadServiceDisplayLive = leadServiceDisplayLive;

// GATE_ASSESSMENT_FAST_COMPLETE read at CALL time — strict `=== 'true'`, dark in
// every environment. On, the schedule payload's per-service
// `assessmentFastCompleteEnabled` is true for a Waves Assessment visit, and admin
// Dispatch opens its one-screen Fast Complete sheet instead of the full form.
function assessmentFastCompleteLive() {
  return process.env.GATE_ASSESSMENT_FAST_COMPLETE === 'true';
}
// GATE_ASSESSMENT_FAST_COMPLETE reader, on its own line so gate PRs never conflict.
module.exports.assessmentFastCompleteLive = assessmentFastCompleteLive;

// GATE_PET_NAME_TEXT read at CALL time, strict `=== 'true'`, dark in every environment.
function petNameTextLive() {
  return process.env.GATE_PET_NAME_TEXT === 'true';
}
// GATE_PET_NAME_TEXT reader, on its own line so gate PRs never conflict.
module.exports.petNameTextLive = petNameTextLive;

// GATE_LAWN_PREVISIT_LINE read at CALL time, strict `=== 'true'`, dark in every environment. It has a gate because it adds a sentence
// to a customer text. Off = the 24-hour reminder of a lawn visit is today's text, byte for byte. Kill = unset.
function lawnPrevisitLineLive() {
  return process.env.GATE_LAWN_PREVISIT_LINE === 'true';
}
// GATE_LAWN_PREVISIT_LINE reader, on its own line so gate PRs never conflict.
module.exports.lawnPrevisitLineLive = lawnPrevisitLineLive;

// GATE_ONE_TEXT_PER_CUSTOMER_DAY read at CALL time, strict `=== 'true'`, dark in every environment.
function oneTextPerCustomerDayLive() {
  return process.env.GATE_ONE_TEXT_PER_CUSTOMER_DAY === 'true';
}
// GATE_ONE_TEXT_PER_CUSTOMER_DAY reader, on its own line so gate PRs never conflict.
module.exports.oneTextPerCustomerDayLive = oneTextPerCustomerDayLive;

// GATE_YARD_WRAPPED read at CALL time, strict `=== 'true'`, dark in every environment.
function yardWrappedLive() {
  return process.env.GATE_YARD_WRAPPED === 'true';
}
// GATE_YARD_WRAPPED reader, on its own line so gate PRs never conflict.
module.exports.yardWrappedLive = yardWrappedLive;

// GATE_ONE_TAP_REPORT read at CALL time, strict `=== 'true'`, dark in every environment.
// On, the recurring pest report sheet starts its AI writer on the 1-5 rating tap, makes the trace optional
// (typed feet cover it) and reads no AI note for products. Off = today's sheet.
function oneTapReportLive() {
  return process.env.GATE_ONE_TAP_REPORT === 'true';
}
// GATE_ONE_TAP_REPORT reader, on its own line so gate PRs never conflict.
module.exports.oneTapReportLive = oneTapReportLive;


// GATE_AWAY_WATCH reader, on its own line so gate PRs never conflict.
module.exports.awayWatchLive = awayWatchLive;
// GATE_SMS_BARE_YES_REPLY reader, on its own line so gate PRs never conflict.
module.exports.smsBareYesReplyLive = smsBareYesReplyLive;

// GATE_ALERT_CATALOG reader, on its own line so gate PRs never conflict.
module.exports.alertCatalogMode = alertCatalogMode;

// GATE_MOVE_NOTICE_EMAIL read at CALL time, strict `=== 'true'` (customer email), dark by default in every environment. The one reader
// for the move-notice email: services/appointment-reminders.js deliverMoveNoticeEmail and bouncedNoticeKind. Off: a reschedule or
// cancellation text that reached nobody sends nothing else (today). On: the same notice goes by email. Kill: unset.
function moveNoticeEmailLive() {
  return process.env.GATE_MOVE_NOTICE_EMAIL === 'true';
}
// GATE_MOVE_NOTICE_EMAIL reader, on its own line so gate PRs never conflict.
module.exports.moveNoticeEmailLive = moveNoticeEmailLive;


// GATE_CALL_BOUNCE_OTHER_SPELLING read at CALL time, strict `=== 'true'`, dark by default (owner 2026-11-04).
// Off: a drip bounce is handled exactly as before. On: services/call-email-spelling-retry.js also tries the other spelling the
// call's settled-spelling record names (drip path only). Kill: unset.
function callBounceOtherSpellingLive() {
  return process.env.GATE_CALL_BOUNCE_OTHER_SPELLING === 'true';
}
// GATE_CALL_BOUNCE_OTHER_SPELLING reader, on its own line so gate PRs never conflict.
module.exports.callBounceOtherSpellingLive = callBounceOtherSpellingLive;

// GATE_CALL_BOUNCE_SELF_FIX read at CALL time, strict `=== 'true'`, dark by default (owner 2026-11-17).
// Off: a call-derived bounce fix stays a suggestion, exactly as before, and no re-look runs. On: services/email-bounce-rescue.js
// saves one small call-derived fix per customer and re-looks after a later call. Kill: unset.
function callBounceSelfFixLive() {
  return process.env.GATE_CALL_BOUNCE_SELF_FIX === 'true';
}
// GATE_CALL_BOUNCE_SELF_FIX reader, on its own line so gate PRs never conflict.
module.exports.callBounceSelfFixLive = callBounceSelfFixLive;

// GATE_CALL_LEAD_LAZY_STRIPE read at CALL time, strict `=== 'true'`, dark in every environment.
// services/call-recording-processor.js: a customer created from a call no longer gets a Stripe profile at once
// (every card-save and payment path creates it on demand), so a lead that never pays leaves no empty profile to
// block a later duplicate merge. Sends nothing. Off = today's behavior, byte for byte.
function callLeadLazyStripeLive() {
  return process.env.GATE_CALL_LEAD_LAZY_STRIPE === 'true';
}
// GATE_CALL_PREPAY_CHOICE read at CALL time, strict `=== 'true'`, dark in every environment. The owner flips it (it leads to a draft
// annual prepay invoice). Off = byte-identical: no billing_choice on any payload or held row, no card, the accept route answers 404.
function callPrepayChoiceLive() {
  return process.env.GATE_CALL_PREPAY_CHOICE === 'true';
}
// GATE_CALL_PHONE_YES_ACCEPT read at CALL time, strict `=== 'true'`, dark in every environment. The owner flips it (its cards
// ask the office to accept estimates, and an accept changes a customer's billing). Off = byte-identical: no card.
function callPhoneYesAcceptLive() {
  return process.env.GATE_CALL_PHONE_YES_ACCEPT === 'true';
}
// GATE_AI_CHANGE_CHECK read at CALL time, strict `=== 'true'`, dark in every environment. Off = checkAiChange is a no-op and the impact
// digest has no lost-citations leg. Read-only over stored seo_llm_mentions; no probes, no customer message.
function aiChangeCheckLive() {
  return process.env.GATE_AI_CHANGE_CHECK === 'true';
}

// GATE_SAME_QUESTION_CHECK read at CALL time, strict `=== 'true'`, dark in every environment. Off, the same-question rule only records a shadow result;
// on, it blocks the new post and queues the owner-page rewrite. Also the consumption switch for same_question_refresh rows.
function sameQuestionCheckLive() {
  return process.env.GATE_SAME_QUESTION_CHECK === 'true';
}

// GATE_PORTAL_MESSAGES read at CALL time, strict `=== 'true'`, dark in every environment.
// Off, the Portal tab has no Reply in portal, the customer portal has no Messages page, and the portal-messages
// routes answer 404.
function portalMessagesLive() {
  return process.env.GATE_PORTAL_MESSAGES === 'true';
}
// GATE_ROUTE_ENGINE_SUMMARY read at CALL time, strict `=== 'true'`, dark in every environment. Off = the route scorecard payload has no
// engine key. Read-only over the auto-dispatch run and audit tables; sends nothing.
function routeEngineSummaryLive() {
  return process.env.GATE_ROUTE_ENGINE_SUMMARY === 'true';
}

// GATE_BUG_ID_EXTENSION read at CALL time, strict `=== 'true'`, dark in every environment (paid vision for anonymous
// worldwide callers). Off = every /api/public/bug-id-extension request answers the generic 404. Kill switch = unset.
function bugIdExtensionLive() {
  return process.env.GATE_BUG_ID_EXTENSION === 'true';
}
// GATE_TECH_VOICE_LINE read at CALL time, strict `=== 'true'`, dark (owner 2026-11-01, hands-free field voice PR 3a). On,
// POST /api/webhooks/twilio/tech-voice admits a call to TECH_VOICE_NUMBER from an active technician's own cell, after
// reserving its billed minutes (services/tech-voice-usage.js: one call at a time, 3 a call, 15 a day, 150 a month per
// technician); every other call is rejected before Twilio answers ($0). Off = every call to the line is rejected.
// Kill = unset. Running it costs Twilio minutes: the owner's yes comes first.
function techVoiceLineLive() {
  return process.env.GATE_TECH_VOICE_LINE === 'true';
}
// GATE_PAYER_PACKET_AUTOSEND read at CALL time, strict `=== 'true'`, dark (owner 2026-11-01). On, a grouped closeout
// ("combined stop") whose every billed member resolves to the SAME active third-party payer mints ONE invoice billed to
// that payer and emails it to the payer's AP inbox at the packet's effects phase, as a single-visit completion already
// does (visit-completion-invoice.js, visit-completion-payer-delivery.js). Off = every payer-billed member sends the whole
// packet to office review (`payer_billed_member`). Kill = unset.
function payerPacketAutosendLive() {
  return process.env.GATE_PAYER_PACKET_AUTOSEND === 'true';
}
// GATE_TECH_SET_TEXTS read at CALL time, strict `=== 'true'`, dark (owner 2026-11-01, hands-free field voice PR 1). On,
// the Visit Brief shows set-text buttons (back gate locked, dog outside, garage access) that text the visit's customer
// fixed wording from the tech's own line, and a Last reply card with the customer's answer
// (services/tech-set-texts.js, routes/tech-line.js POST /set-text + GET /replies). Off = no buttons, both routes 404.
// Kill = unset. The owner approves the wording before it is turned on.
function techSetTextsLive() {
  return process.env.GATE_TECH_SET_TEXTS === 'true';
}
// GATE_TECH_SNAP_ID read at CALL time, strict `=== 'true'`, dark. Paid vision API spend guard + instant kill switch.
// On, GET /api/tech/snap-id returns { enabled: true } and POST /api/tech/snap-id/analyze identifies a technician's
// field photo (pest, weed/lawn, chemical label, or gate code) with deterministic Waves protocol lookup from
// protocols.json (services/tech-snap-id.js, routes/tech-snap-id.js). Stateless: stores no photos, writes no DB or
// customer records, sends no customer messages. Off = GET reports { enabled: false }, POST answers 404, zero vision
// calls. Kill = unset.
function techSnapIdLive() {
  return process.env.GATE_TECH_SNAP_ID === 'true';
}
// GATE_CALL_LEAD_LAZY_STRIPE reader, on its own line so gate PRs never conflict.
module.exports.callLeadLazyStripeLive = callLeadLazyStripeLive;
// GATE_EMAIL_AUTH_STRICT reader, on its own line so gate PRs never conflict.
module.exports.emailAuthStrictLive = emailAuthStrictLive;
// GATE_BUG_ID_EXTENSION reader, on its own line so gate PRs never conflict.
module.exports.bugIdExtensionLive = bugIdExtensionLive;

// Retired gate names, for the admin gate list (services/gate-list.js), on its own line.
module.exports.RETIRED_GATES = RETIRED;
// GATE_SHORT_CALL_RECORDING_SWEEP reader, on its own line so gate PRs never conflict.
module.exports.shortCallRecordingSweepLive = shortCallRecordingSweepLive;
module.exports.backlinkSignupUrlGuardLive = backlinkSignupUrlGuardLive;
module.exports.newsletterClickBoundLive = newsletterClickBoundLive;
// GATE_NEWSLETTER_AUTO_SEND reader, on its own line so gate PRs never conflict.
module.exports.newsletterAutoSendLive = newsletterAutoSendLive;
// GATE_CAGE_TWO_SIZES reader, on its own line so gate PRs never conflict.
module.exports.cageTwoSizesLive = cageTwoSizesLive;
// GATE_PEST_PRICE_PHOTO_FACTS reader, on its own line so gate PRs never conflict.
module.exports.pestPricePhotoFactsLive = pestPricePhotoFactsLive;
// GATE_MOSQUITO_MISTING reader, on its own line so gate PRs never conflict.
module.exports.mosquitoMistingLive = mosquitoMistingLive;
// GATE_DEAD_ANIMAL_REMOVAL reader, on its own line so gate PRs never conflict.
module.exports.deadAnimalRemovalLive = deadAnimalRemovalLive;
// GATE_REVIEW_ALREADY_REVIEWED reader, on its own line so gate PRs never conflict.
module.exports.reviewAlreadyReviewedLive = reviewAlreadyReviewedLive;
// GATE_COMMERCIAL_PROPOSAL_SIGN reader, on its own line so gate PRs never conflict.
module.exports.commercialProposalSignLive = commercialProposalSignLive;
module.exports.commercialAutopayLive = commercialAutopayLive;
// GATE_SLAB_HOME_NO_TAX reader, on its own line so gate PRs never conflict.
module.exports.slabHomeNoTaxLive = slabHomeNoTaxLive;
// GATE_PUBLIC_LLM_SHARED_CAP reader, on its own line so gate PRs never conflict.
module.exports.publicLlmSharedCapLive = publicLlmSharedCapLive;
// GATE_PORTAL_CHAT_CUSTOMER_CAP reader, on its own line so gate PRs never conflict.
module.exports.portalChatCustomerCapLive = portalChatCustomerCapLive;
// GATE_CALL_PROMISE_AI_NO_CUSTOMER reader, on its own line so gate PRs never conflict.
module.exports.callPromiseAiNoCustomerLive = callPromiseAiNoCustomerLive;
// GATE_PLAN_RATE_LEDGER_RECONCILE reader, on its own line so gate PRs never conflict.
module.exports.planRateLedgerReconcileLive = planRateLedgerReconcileLive;
// GATE_LEAD_DRAFT_PROPERTY_LOOKUP reader, on its own line so gate PRs never conflict.
module.exports.leadDraftPropertyLookupLive = leadDraftPropertyLookupLive;
// GATE_WIZARD_SUPERSEDES_FORM_DRAFT reader, on its own line so gate PRs never conflict.
module.exports.wizardSupersedesFormDraftLive = wizardSupersedesFormDraftLive;
// GATE_MANUAL_ACCEPT_CONSUMER_NOTICE_SEND reader, on its own line so gate PRs never conflict.
module.exports.manualAcceptConsumerNoticeSendLive = manualAcceptConsumerNoticeSendLive;
// GATE_SHIFT_CLOSE_REVIEW reader, on its own line so gate PRs never conflict.
module.exports.shiftCloseReviewLive = shiftCloseReviewLive;
// GATE_TECH_LOGIN_PRIVACY reader, on its own line so gate PRs never conflict.
module.exports.techLoginPrivacyLive = techLoginPrivacyLive;
// GATE_ESTIMATE_SLOT_ONE_PER_HOUR reader, on its own line so gate PRs never conflict.
module.exports.estimateSlotOnePerHourLive = estimateSlotOnePerHourLive;
// GATE_TECH_STAFF_GUARDS reader, on its own line so gate PRs never conflict.
module.exports.techStaffGuardsLive = techStaffGuardsLive;
// GATE_TAX_PACKAGE_W2_LABOR reader, on its own line so gate PRs never conflict.
module.exports.taxPackageW2LaborLive = taxPackageW2LaborLive;
// GATE_PNL_PAY_RUN_WAGES reader, on its own line so gate PRs never conflict.
module.exports.pnlPayRunWagesLive = pnlPayRunWagesLive;
// GATE_PAYROLL_BANK_MATCH reader, on its own line so gate PRs never conflict.
module.exports.payrollBankMatchLive = payrollBankMatchLive;
// GATE_MISTING_LAYOUT_DESIGNER reader, on its own line so gate PRs never conflict.
module.exports.mistingLayoutDesignerLive = mistingLayoutDesignerLive;
// GATE_REVIEW_BONUS_ASK_FIRST reader, on its own line so gate PRs never conflict.
module.exports.reviewBonusAskFirstLive = reviewBonusAskFirstLive;
// GATE_CALLBACK_SOURCE_TECH reader, on its own line so gate PRs never conflict.
module.exports.callbackSourceTechLive = callbackSourceTechLive;
// GATE_CUSTOMER_TEXT_TO_VISIT_TECH reader, on its own line so gate PRs never conflict.
module.exports.customerTextToVisitTechLive = customerTextToVisitTechLive;
// Own line so concurrent gate PRs appending to the shared list never conflict with this one.
module.exports.smsPromptAutopromoteMode = smsPromptAutopromoteMode;
// GATE_SITEONE_DEAL_AI_END_DATE read at RUN time, strict `=== 'true'`, dark (owner 2026-11-19 "B"). It has a gate because
// each deal email's end-date read is a paid Claude Haiku call. Off = the Monday SiteOne deals bell makes no model call and
// keeps its date-pattern deadlines. Kill = unset.
function siteOneDealAiEndDateLive() {
  return process.env.GATE_SITEONE_DEAL_AI_END_DATE === 'true';
}
// GATE_SITEONE_DEAL_AI_END_DATE reader, on its own line so gate PRs never conflict.
module.exports.siteOneDealAiEndDateLive = siteOneDealAiEndDateLive;
// GATE_AUTOPAY_HOLD_TIMEOUT reader, on its own line so gate PRs never conflict.
module.exports.autopayHoldTimeoutMode = autopayHoldTimeoutMode;
// GATE_TECH_COST_RATES reader, on its own line so gate PRs never conflict.
module.exports.techCostRatesLive = techCostRatesLive;
// GATE_TECH_OPEN_TIME reader, on its own line so gate PRs never conflict.
module.exports.techOpenTimeLive = techOpenTimeLive;
// GATE_TECH_CARD_ON_FILE reader, on its own line so gate PRs never conflict.
module.exports.techCardOnFileLive = techCardOnFileLive;
// GATE_MANUAL_ACCEPT_CONSUMER_NOTICE_RECONCILE reader, on its own line so gate PRs never conflict.
module.exports.manualAcceptConsumerNoticeReconcileLive = manualAcceptConsumerNoticeReconcileLive;
// GATE_SETUP_FEE_APPLICATION_SETTLED reader, on its own line so gate PRs never conflict.
module.exports.setupFeeApplicationSettledLive = setupFeeApplicationSettledLive;
// GATE_SETUP_FEE_OPEN_INVOICE_NOTICE reader, on its own line so gate PRs never conflict.
module.exports.setupFeeOpenInvoiceNoticeLive = setupFeeOpenInvoiceNoticeLive;
// GATE_BUILDING_USE_TAX reader, on its own line so gate PRs never conflict.
module.exports.buildingUseTaxLive = buildingUseTaxLive;
// GATE_PROMISE_RECORD_EVIDENCE reader, on its own line so gate PRs never conflict.
module.exports.promiseRecordEvidenceMode = promiseRecordEvidenceMode;
// GATE_TAX_SERVICE_COUNTY reader, on its own line so gate PRs never conflict.
module.exports.taxServiceCountyLive = taxServiceCountyLive;
// GATE_SLAB_BUSINESS_SITE_TAX reader, on its own line so gate PRs never conflict.
module.exports.slabBusinessSiteTaxLive = slabBusinessSiteTaxLive;
// GATE_CALL_PREPAY_CHOICE reader, on its own line so gate PRs never conflict.
module.exports.callPrepayChoiceLive = callPrepayChoiceLive;
// GATE_CALL_PHONE_YES_ACCEPT reader, on its own line so gate PRs never conflict.
module.exports.callPhoneYesAcceptLive = callPhoneYesAcceptLive;
// GATE_AI_CHANGE_CHECK reader, on its own line so gate PRs never conflict.
module.exports.aiChangeCheckLive = aiChangeCheckLive;
// GATE_SAME_QUESTION_CHECK reader, on its own line so gate PRs never conflict.
module.exports.sameQuestionCheckLive = sameQuestionCheckLive;
// GATE_ROUTE_ENGINE_SUMMARY reader, on its own line so gate PRs never conflict.
module.exports.routeEngineSummaryLive = routeEngineSummaryLive;
// GATE_PAYER_PACKET_AUTOSEND reader, on its own line so gate PRs never conflict.
module.exports.payerPacketAutosendLive = payerPacketAutosendLive;
// GATE_TECH_VOICE_LINE reader, on its own line so gate PRs never conflict.
module.exports.techVoiceLineLive = techVoiceLineLive;
module.exports.schedulingPlanMinutesOnly = schedulingPlanMinutesOnly;
// GATE_AUTO_DISPATCH_DRY_TIME_ORDER reader, on its own line so gate PRs never conflict.
module.exports.autoDispatchDryTimeOrderMode = autoDispatchDryTimeOrderMode;
// GATE_AUTO_DISPATCH_RAIN_TERM reader, on its own line so gate PRs never conflict.
module.exports.autoDispatchRainTermMode = autoDispatchRainTermMode;
// GATE_AUTO_DISPATCH_CO_VISIT_PAIRING read at CALL time (owner 2026-11-28): strict 'true', dark by default.
// Gates the pairing-only move exception (move-rules.js coVisitPairingOk) that waives the ordinary score/drive bar
// to pull a same-tech visit onto an adjacent 0-detour co-visit day (Mon-Sat). Has a gate because newly qualifying
// pairing-only moves can invoke the paid nightly move proofreader (GATE_AUTO_DISPATCH_PROOFREADER). Off = $0
// incremental spend (pair-preference tiebreaker and existing-pair protection still ship live). Kill = unset.
function autoDispatchCoVisitPairingLive() {
  return process.env.GATE_AUTO_DISPATCH_CO_VISIT_PAIRING === 'true';
}
// GATE_AUTO_DISPATCH_CO_VISIT_PAIRING reader, on its own line so gate PRs never conflict.
module.exports.autoDispatchCoVisitPairingLive = autoDispatchCoVisitPairingLive;
// GATE_AUTO_DISPATCH_NEARBY_MULTI_PROPERTY read at CALL time (owner 2026-12-02): strict 'true', dark by default.
// Gates the below-bar nearby multi-property pairing exception (move-rules.js nearbyMultiPropertyPairingOk)
// because newly qualifying moves can invoke paid Google Route Matrix lookups and the nightly move proofreader.
// Off = $0 incremental spend (tiebreaker + existing-pair protection still ship live). Kill = unset.
function autoDispatchNearbyMultiPropertyLive() {
  return process.env.GATE_AUTO_DISPATCH_NEARBY_MULTI_PROPERTY === 'true';
}
// GATE_AUTO_DISPATCH_NEARBY_MULTI_PROPERTY reader, on its own line so gate PRs never conflict.
module.exports.autoDispatchNearbyMultiPropertyLive = autoDispatchNearbyMultiPropertyLive;
// GATE_TECH_SET_TEXTS reader, on its own line so gate PRs never conflict.
module.exports.techSetTextsLive = techSetTextsLive;
// GATE_TECH_SNAP_ID reader, on its own line so gate PRs never conflict.
module.exports.techSnapIdLive = techSnapIdLive;
// GATE_RESERVICE_ASKS reader, on its own line so gate PRs never conflict.
module.exports.reserviceAsksLive = reserviceAsksLive;
// GATE_IN_PERSON_CARD reader, on its own line so gate PRs never conflict.
module.exports.inPersonCardLive = inPersonCardLive;


// GATE_DAY_REPLAN read at CALL time (so a flip needs no redeploy): exactly 'shadow' or 'true', anything else
// (unset is the kill) is 'off'. Owner 2026-11-03. PR 1: 'true' behaves as 'shadow' (services/day-replan/index.js).
function dayReplanMode() {
  const value = process.env.GATE_DAY_REPLAN;
  if (value === 'shadow') return 'shadow';
  return value === 'true' ? 'apply' : 'off';
}
// GATE_DAY_REPLAN reader, on its own line so gate PRs never conflict.
module.exports.dayReplanMode = dayReplanMode;

// GATE_BOOKING_MAKE_ROOM read at CALL time (so a flip needs no redeploy): exactly 'shadow' or 'true', anything else
// (unset is the kill) is 'off'. Owner 2026-11-06, "build this first" (services/scheduling/booking-make-room.js):
// shadow = the estimate page records which taken hours a new customer could have; the list does not change.
// PR 1: 'true' records exactly like 'shadow'.
function bookingMakeRoomMode() {
  const value = String(process.env.GATE_BOOKING_MAKE_ROOM || '').trim().toLowerCase();
  if (value === 'shadow') return 'shadow';
  return value === 'true' ? 'on' : 'off';
}
// GATE_BOOKING_MAKE_ROOM reader, on its own line so gate PRs never conflict.
module.exports.bookingMakeRoomMode = bookingMakeRoomMode;

// GATE_MAKE_ROOM_EMPTY_HOUR read at CALL time (so a flip needs no redeploy), strict `=== 'true'`, dark by default.
// Owner 2026-11-12 "C" (services/scheduling/booking-make-room.js): the booking move may also open an EMPTY hour the
// estimate page refuses for drive time, by moving the next stop later under the same rules as a taken hour. It has a
// gate because it moves regular customers' visits (named risk: instant off switch). Needs GATE_BOOKING_MAKE_ROOM=true
// to reach a customer. Off = the booking move as before; a held empty hour then answers slot-taken. Kill = unset.
function makeRoomEmptyHourLive() {
  return process.env.GATE_MAKE_ROOM_EMPTY_HOUR === 'true';
}
// GATE_MAKE_ROOM_EMPTY_HOUR reader, on its own line so gate PRs never conflict.
module.exports.makeRoomEmptyHourLive = makeRoomEmptyHourLive;

// GATE_MAKE_ROOM_LATER_DAYS read at CALL time (so a flip needs no redeploy), strict `=== 'true'`, dark by default.
// Owner 2026-11-12 "lets do this as well" (services/scheduling/booking-make-room.js): the booking move also scans the
// days after the first free day of the customer's list that have no free hour. It has a gate because it moves regular
// customers' visits for more bookings (named risk: instant off switch). Needs GATE_BOOKING_MAKE_ROOM=true to reach a
// customer. Off = only days before the first free day, as before. Kill = unset.
function makeRoomLaterDaysLive() {
  return process.env.GATE_MAKE_ROOM_LATER_DAYS === 'true';
}
// GATE_MAKE_ROOM_LATER_DAYS reader, on its own line so gate PRs never conflict.
module.exports.makeRoomLaterDaysLive = makeRoomLaterDaysLive;

// GATE_VISIT_LIVE_ACTIVITY read at CALL time (so a flip needs no redeploy); strict `=== 'true'`, dark by default.
// Owner 2026-11-11: the Lock Screen card for visit day. Off = POST /api/push/live-activity-token stores nothing
// and no card starts.
function visitLiveActivityLive() {
  return process.env.GATE_VISIT_LIVE_ACTIVITY === 'true';
}
// GATE_VISIT_LIVE_ACTIVITY reader, on its own line so gate PRs never conflict.
module.exports.visitLiveActivityLive = visitLiveActivityLive;
// VISIT_LIVE_ACTIVITY_CUSTOMER_ALLOWLIST: comma-separated customer ids (uuids), read at CALL time, with the
// three states of the dunning allowlist above (unset = everyone; valid ids = only those customers; set with
// no valid id = nobody). It only ever NARROWS GATE_VISIT_LIVE_ACTIVITY, for the first production test; it
// never starts a card by itself.
function visitLiveActivityAllowlistStatus() {
  return customerAllowlistStatus(process.env.VISIT_LIVE_ACTIVITY_CUSTOMER_ALLOWLIST);
}
function visitLiveActivityAllowlist() {
  const status = visitLiveActivityAllowlistStatus();
  return status.configured ? new Set(status.valid) : null;
}
// VISIT_LIVE_ACTIVITY_CUSTOMER_ALLOWLIST readers, on their own lines so gate PRs never conflict.
module.exports.visitLiveActivityAllowlist = visitLiveActivityAllowlist;
module.exports.visitLiveActivityAllowlistStatus = visitLiveActivityAllowlistStatus;

// GATE_RESCHEDULE_CAP_ALL read at CALL time (so a flip needs no redeploy); strict 'true', dark (security audit run 3, owner 2026-11-05).
// See the header entry. Consulted by scheduling/customer-move-limits.js and routes/reschedule-public.js.
function rescheduleCapAllLive() {
  return process.env.GATE_RESCHEDULE_CAP_ALL === 'true';
}
// GATE_RESCHEDULE_CAP_ALL reader, on its own line so gate PRs never conflict.
module.exports.rescheduleCapAllLive = rescheduleCapAllLive;

// GATE_PORTAL_MESSAGES reader, on its own line so gate PRs never conflict.
module.exports.portalMessagesLive = portalMessagesLive;

// GATE_PORTAL_MESSAGES_NIGHT_AI read at CALL time, strict `=== 'true'`, dark in every environment.
// Off, a portal Messages post outside 8 AM to 8 PM Eastern waits for the office only (no AI answer), as today.
function portalMessagesNightAiLive() {
  return process.env.GATE_PORTAL_MESSAGES_NIGHT_AI === 'true';
}
// GATE_PORTAL_MESSAGES_NIGHT_AI reader, on its own line so gate PRs never conflict. night-ai-reader-anchor
module.exports.portalMessagesNightAiLive = portalMessagesNightAiLive;

// GATE_PORTAL_MESSAGES_DAY_AI read at CALL time, strict `=== 'true'`, dark in every environment.
// Off, a portal Messages post that waits for the office stays the office's alone (no AI step-in), as today.
function portalMessagesDayAiLive() {
  return process.env.GATE_PORTAL_MESSAGES_DAY_AI === 'true';
}
// GATE_PORTAL_MESSAGES_DAY_AI reader, on its own line so gate PRs never conflict. day-ai-reader-anchor
module.exports.portalMessagesDayAiLive = portalMessagesDayAiLive;

// GATE_PORTAL_ANSWER_TEXT read at CALL time, strict `=== 'true'`, dark in every environment.
// Off, an office answer in the portal reaches the customer by the app push, else one email, and a Waves AI answer by
// the bell and the push, as before.
function portalAnswerTextLive() {
  return process.env.GATE_PORTAL_ANSWER_TEXT === 'true';
}
// GATE_PORTAL_ANSWER_TEXT reader, on its own line so gate PRs never conflict. portal-answer-text-reader-anchor
module.exports.portalAnswerTextLive = portalAnswerTextLive;

// GATE_PEST_FREQUENCY_CHANGE read at CALL time, strict `=== 'true'`, dark in every environment.
// Off, the customer portal offers no frequency change and the /api/pest-frequency routes answer not available.
function pestFrequencyChangeLive() {
  return process.env.GATE_PEST_FREQUENCY_CHANGE === 'true';
}
// GATE_PEST_FREQUENCY_CHANGE reader, on its own line so gate PRs never conflict. pest-frequency-reader-anchor
module.exports.pestFrequencyChangeLive = pestFrequencyChangeLive;
// PEST_FREQUENCY_CHANGE_CUSTOMER_ALLOWLIST: comma-separated customer ids (uuids), read at CALL time, with the
// three states of the allowlists above (unset = everyone the rules allow; valid ids = only those customers;
// set with no valid id = nobody). It only ever NARROWS GATE_PEST_FREQUENCY_CHANGE, for the first production
// test on the owner's test customer; it never offers the change by itself.
function pestFrequencyChangeAllowlist() {
  const status = customerAllowlistStatus(process.env.PEST_FREQUENCY_CHANGE_CUSTOMER_ALLOWLIST);
  return status.configured ? new Set(status.valid) : null;
}
// PEST_FREQUENCY_CHANGE_CUSTOMER_ALLOWLIST reader, on its own line so gate PRs never conflict.
module.exports.pestFrequencyChangeAllowlist = pestFrequencyChangeAllowlist;

// GATE_VOICEMAIL_TEXT_CALLER_ONLY read at CALL time (so a flip needs no redeploy); strict `=== 'true'`, dark by default.
// Security audit run 3, fix C2: the voicemail quote-link text goes only to the call's own caller number, and its name and
// service words come from our own data (services/voicemail-lead-sms.js). Off = the text goes to the resolved contact number
// with the extracted words, as today.
function voicemailTextCallerOnlyLive() {
  return process.env.GATE_VOICEMAIL_TEXT_CALLER_ONLY === 'true';
}
// GATE_VOICEMAIL_TEXT_CALLER_ONLY reader, on its own line so gate PRs never conflict.
module.exports.voicemailTextCallerOnlyLive = voicemailTextCallerOnlyLive;

// GATE_VOICE_GPT_LIVE_PRODUCTION read at CALL time (owner 2026-11-29 "promote marin"):
// strict 'true', dark by default. Promotes GPT-Live Marin across /voice, /call-complete,
// /ws/voice-live/ production audience, /api/webhooks/twilio/live-complete, and the
// VOICE_GPT_LIVE_MONTHLY_BUDGET_USD monthly spend cap (default $50). Off = existing
// ConversationRelay behavior unchanged. Kill = unset.
function voiceGptLiveProductionLive() {
  return process.env.GATE_VOICE_GPT_LIVE_PRODUCTION === 'true';
}
// GATE_VOICE_GPT_LIVE_PRODUCTION reader, on its own line so gate PRs never conflict.
module.exports.voiceGptLiveProductionLive = voiceGptLiveProductionLive;

// GATE_DICTATION_LIVE_WORDS read at CALL time, strict `=== 'true'`, dark in every environment. The one reader for the
// live-words preview (services/dictation-live.js opens a second audio path, our server to OpenAI's live transcription,
// and the availability answer in routes/tech-dictation.js tells the mic). Off = no live session opens.
function dictationLiveWordsLive() {
  return process.env.GATE_DICTATION_LIVE_WORDS === 'true';
}
// GATE_DICTATION_LIVE_WORDS reader, on its own line so gate PRs never conflict.
module.exports.dictationLiveWordsLive = dictationLiveWordsLive;

// GATE_DICTATION_CLEANUP read at CALL time (owner 2026-11-28): strict 'true', dark by default.
// Cleans raw staff dictation transcripts via gpt-5-mini (strips fillers, fixes punctuation, applies spoken self-corrections).
// Has a gate because it adds a paid OpenAI call (~$0.0003/clip). Off = raw transcript unchanged. Kill = unset.
function dictationCleanupLive() {
  return process.env.GATE_DICTATION_CLEANUP === 'true';
}
// GATE_DICTATION_CLEANUP reader, on its own line so gate PRs never conflict.
module.exports.dictationCleanupLive = dictationCleanupLive;

function settingsGateFlipLive() {
  return process.env.GATE_SETTINGS_GATE_FLIP === 'true';
}
// GATE_SETTINGS_GATE_FLIP reader, on its own line so gate PRs never conflict.
module.exports.settingsGateFlipLive = settingsGateFlipLive;

// GATE_ACH_FAILURE_EMAIL read at CALL time, strict `=== 'true'`, dark (owner 2026-11-16). It has a gate because it
// emails a customer about a failed bank payment. Off = handleAchFailure sends no email and nothing else changes.
// Kill = unset.
function achFailureEmailLive() {
  return process.env.GATE_ACH_FAILURE_EMAIL === 'true';
}
// GATE_ACH_FAILURE_EMAIL reader, on its own line so gate PRs never conflict.
module.exports.achFailureEmailLive = achFailureEmailLive;

// GATE_TECH_ESTIMATES read at CALL time, strict `=== 'true'`, dark (owner 2026-11-09). It has a gate because the later
// steps of the tool text and email customers and because the price preview runs the paid property lookup.
// Off = every /api/tech/estimates route answers 404 {enabled:false}. Kill = unset.
function techEstimatesLive() {
  return process.env.GATE_TECH_ESTIMATES === 'true';
}
// GATE_TECH_ESTIMATES reader, on its own line so gate PRs never conflict.
module.exports.techEstimatesLive = techEstimatesLive;

// GATE_ROOF_ENTRY_READ read at CALL time, strict `=== 'true'`, dark (owner 2026-11-19). It has a gate because each
// roof read is a paid vision-model call. Off = both /api/admin/roof-entry-read routes answer 404 {enabled:false} from the
// router, after the portal's global API middleware (rate limit, body parsing), with no route-level database read, staff
// login, image fetch or model call. Kill = unset.
function roofEntryReadLive() {
  return process.env.GATE_ROOF_ENTRY_READ === 'true';
}
// GATE_ROOF_ENTRY_READ reader, on its own line so gate PRs never conflict.
module.exports.roofEntryReadLive = roofEntryReadLive;
// GATE_EXCLUSION_WHOLE_HOME read at CALL time, strict `=== 'true'`, dark (owner 2026-11-19). It changes prices, so the owner
// flips it. The estimate engine (wholeHomeSealInputs) is the ONE pricing decision: off = a new whole-home request is refused,
// a stored estimate re-priced as sold keeps its terms, and the estimate tool hides the scope choice. Kill = unset.
function exclusionWholeHomeLive() {
  return process.env.GATE_EXCLUSION_WHOLE_HOME === 'true';
}
// GATE_EXCLUSION_WHOLE_HOME reader, on its own line so gate PRs never conflict.
module.exports.exclusionWholeHomeLive = exclusionWholeHomeLive;

// GATE_EXCLUSION_ROOF_STYLE_PRICING read at CALL time, strict `=== 'true'`, dark (owner 2026-11-19, choice 2A). It changes prices,
// so the owner flips it. The estimate engine (roofStyleInputs) is the ONE pricing decision: off = a new request with a roof-style
// pick is refused, a stored estimate re-priced as sold keeps its quote-time terms, and the estimate tool hides the control. Kill = unset.
function exclusionRoofStylePricingLive() {
  return process.env.GATE_EXCLUSION_ROOF_STYLE_PRICING === 'true';
}
// GATE_EXCLUSION_ROOF_STYLE_PRICING reader, on its own line so gate PRs never conflict.
module.exports.exclusionRoofStylePricingLive = exclusionRoofStylePricingLive;

// GATE_VOICE_GPT_LIVE_TEST read at CALL time, strict `=== 'true'`, dark (owner 2026-11-19). It has a gate because every
// GPT-Live call spends on OpenAI (spend cap $5 = VOICE_GPT_LIVE_TEST_MAX_USD, reserved per call).
// Off = the sandbox cell route ignores 71 and 72 and the /ws/voice-live upgrade is refused. Kill = unset.
function voiceGptLiveTestLive() {
  return process.env.GATE_VOICE_GPT_LIVE_TEST === 'true';
}
// GATE_VOICE_GPT_LIVE_TEST reader, on its own line so gate PRs never conflict.
module.exports.voiceGptLiveTestLive = voiceGptLiveTestLive;

// GATE_VOICE_SANDBOX_RECORDING read at CALL time, strict `=== 'true'`, dark (owner 2026-11-25). It has a gate because Twilio bills
// each recorded minute. On = a sandbox test call from a staff forward number is recorded (no status callback: the call recording
// pipeline never sees it). Off = the sandbox TwiML is unchanged. Kill = unset.
function voiceSandboxRecordingLive() {
  return process.env.GATE_VOICE_SANDBOX_RECORDING === 'true';
}
// GATE_VOICE_SANDBOX_RECORDING reader, on its own line so gate PRs never conflict.
module.exports.voiceSandboxRecordingLive = voiceSandboxRecordingLive;
// GATE_PEST_INSIDER_AUTO_SEND reader, on its own line so gate PRs never conflict.
module.exports.pestInsiderAutoSendLive = pestInsiderAutoSendLive;

// GATE_REVIEW_LATE_CLOSE_ASK read at CALL time, strict `=== 'true'`, dark (owner 2026-11-20, Tech Rewards Plan D6 R3 "late closes still
// ask"; widened 3 -> 7 days owner 2026-12-15 "fix coverage"). It gates a customer text, so the owner flips it. On: an admin backdated
// closeout whose worked day is within 7 ET calendar days of the close keeps the normal review ask (complete-scheduled-service.js); the
// rest of the quiet closeout is unchanged. Off = no ask.
function reviewLateCloseAskLive() {
  return process.env.GATE_REVIEW_LATE_CLOSE_ASK === 'true';
}
// GATE_REVIEW_LATE_CLOSE_ASK reader, on its own line so gate PRs never conflict.
module.exports.reviewLateCloseAskLive = reviewLateCloseAskLive;

// GATE_REVIEW_ASK_RESULTS_VISIT read at CALL time, strict `=== 'true'`, dark (owner 2026-11-20, Tech Rewards Plan D6 R2 "ask once the
// results show"). On: a recurring lawn customer's review ask waits for the 3rd completed lawn visit and a recurring tree & shrub customer's
// for the 2nd (review-request.js resultsVisitSkip); earlier visits skip with reason results_not_yet. Pest, other lines and one-time are unchanged.
function reviewAskResultsVisitLive() {
  return process.env.GATE_REVIEW_ASK_RESULTS_VISIT === 'true';
}
// GATE_REVIEW_ASK_RESULTS_VISIT reader, on its own line so gate PRs never conflict.
module.exports.reviewAskResultsVisitLive = reviewAskResultsVisitLive;

// GATE_TECH_REWARDS_SCOREBOARD read at CALL time, strict `=== 'true'`, dark (owner 2026-11-20, Tech Rewards Plan D5-4). Named risk: a technician
// sees pay estimates (season bonus, stay bonus). Off = GET /api/tech/rewards-scoreboard answers 404 and the Staff tab is hidden; the admin
// preview (/api/admin/tech-rewards-scoreboard) is not gated.
function techRewardsScoreboardLive() {
  return process.env.GATE_TECH_REWARDS_SCOREBOARD === 'true';
}
// GATE_TECH_REWARDS_SCOREBOARD reader, on its own line so gate PRs never conflict.
module.exports.techRewardsScoreboardLive = techRewardsScoreboardLive;

// GATE_TECH_REWARDS_STAY_BONUS read at CALL time, strict `=== 'true'`, dark (owner 2026-11-27 Waterfall lock / Scorecard PR 6).
// Named risk: adds flat anniversary stay bonus ($1,500 Yr 1 / $3,000 Yr 3 / $5,000 Yr 5) to W-2 technician checks
// (services/tech-rewards-pay-lines.js, payroll-runs.js). Needs GATE_PAYROLL_PAY_LINES.
// Off = no stay bonus line is written and every open one comes off the next run; paid lines stay.
function techRewardsStayBonusLive() {
  return process.env.GATE_TECH_REWARDS_STAY_BONUS === 'true';
}
// GATE_TECH_REWARDS_STAY_BONUS reader, on its own line so gate PRs never conflict.
module.exports.techRewardsStayBonusLive = techRewardsStayBonusLive;

// GATE_MAIL_HOME_PAGE read at CALL time, strict `=== 'true'`, dark (owner 2026-11-22, mailer step 2c). Named risk: it adds a
// public link page (GET /api/public/home/:token, routes/mail-home-public.js) that shows a home's address and shadow price.
// Off = every request gets the same 404 as an unknown token; no view is counted.
function mailHomePageLive() {
  return process.env.GATE_MAIL_HOME_PAGE === 'true';
}
// GATE_MAIL_HOME_PAGE reader, on its own line so gate PRs never conflict.
module.exports.mailHomePageLive = mailHomePageLive;

// GATE_MAIL_HOME_TEXT_BOOK read at CALL time, strict `=== 'true'`, dark (owner 2026-11-23, mailer step 2d-3). Named risk: it texts a
// person (the auto-reply with a home's page link, services/mail/home-text-to-book.js, hooked in routes/twilio-webhook.js). Needs
// GATE_MAIL_HOME_PAGE too. Off = the inbound text is handled as before; nothing is sent.
function mailHomeTextBookLive() {
  return process.env.GATE_MAIL_HOME_TEXT_BOOK === 'true';
}
// GATE_MAIL_HOME_TEXT_BOOK reader, on its own line so gate PRs never conflict.
module.exports.mailHomeTextBookLive = mailHomeTextBookLive;

// GATE_ESTIMATE_APPROVE_PREFERRED_TIME read at CALL time, strict `=== 'true'`, dark (owner 2026-11-23 "do all"). Named risk: a
// request for the first visit could be missed by the office. On, a customer can send preferred days instead of picking a time slot
// (POST /api/estimates/:token/first-visit-request, services/estimate-first-visit-request.js); it is not an acceptance and the office
// gets one bell. Off = the estimate page and every route are unchanged. Kill = unset.
function estimateApprovePreferredTimeLive() {
  return process.env.GATE_ESTIMATE_APPROVE_PREFERRED_TIME === 'true';
}
// GATE_ESTIMATE_APPROVE_PREFERRED_TIME reader, on its own line so gate PRs never conflict.
module.exports.estimateApprovePreferredTimeLive = estimateApprovePreferredTimeLive;

// GATE_PAYROLL_PRODUCTION_SHARE read at CALL time, strict `=== 'true'`, dark (owner 2026-11-24, production share PR 2). Named risk: it
// adds production share money to W-2 technician checks (services/payroll-runs.js, payroll-calc.js, production-share.js). Needs
// GATE_PAYROLL. Off = no share is worked out and every pay run output is what it was; a check that stored a share keeps showing it.
function payrollProductionShareLive() {
  return process.env.GATE_PAYROLL_PRODUCTION_SHARE === 'true';
}
// GATE_PAYROLL_PRODUCTION_SHARE reader, on its own line so gate PRs never conflict.
module.exports.payrollProductionShareLive = payrollProductionShareLive;

// GATE_CARD_ON_FILE_REMINDER read at CALL time: 'shadow', 'true' or 'off' (owner 2026-11-24). It has a gate because it
// emails a customer. 'shadow' (exactly, trimmed, any case) decides and records who would get the email and sends
// nothing; 'true' sends it, so that flip is the owner's. Anything else is off: no query, no email. Kill = unset.
function cardOnFileReminderMode() {
  const value = String(process.env.GATE_CARD_ON_FILE_REMINDER || '').trim().toLowerCase();
  return value === 'shadow' || value === 'true' ? value : 'off';
}
// GATE_CARD_ON_FILE_REMINDER reader, on its own line so gate PRs never conflict.
module.exports.cardOnFileReminderMode = cardOnFileReminderMode;

// GATE_CALL_SCREEN_ALL_UNKNOWN reader, on its own line so gate PRs never conflict.
module.exports.callScreenAllUnknownLive = callScreenAllUnknownLive;

// GATE_CALL_GIVEN_VISIT_TEXTS reader, on its own line so gate PRs never conflict.
module.exports.callGivenVisitTextsLive = callGivenVisitTextsLive;

// GATE_VOICE_GPT_LIVE_TOOLS read at CALL time, strict `=== 'true'`, dark (owner 2026-11-24). It has a gate because each answer
// runs paid model calls (no tool starts a paid provider request). It matters only while GATE_VOICE_GPT_LIVE_TEST is on.
// Off = every GPT-Live delegation gets the one fixed sentence. Writes stay dry runs (sandbox mode). Kill = unset.
function voiceGptLiveToolsLive() {
  return process.env.GATE_VOICE_GPT_LIVE_TOOLS === 'true';
}
// GATE_VOICE_GPT_LIVE_TOOLS reader, on its own line so gate PRs never conflict.
module.exports.voiceGptLiveToolsLive = voiceGptLiveToolsLive;

// GATE_ALERT_CLEAR_AGENT read at CALL time: 'shadow' (exactly) or 'off' (owner 2026-11-26). It has a gate because each read is a
// paid Claude call. Shadow writes alert_clear_verdicts rows and nothing else; there is no live mode in this build, so any other
// value is off: no query, no model call. Kill = unset.
function alertClearAgentMode() {
  return process.env.GATE_ALERT_CLEAR_AGENT === 'shadow' ? 'shadow' : 'off';
}
// GATE_ALERT_CLEAR_AGENT reader, on its own line so gate PRs never conflict.
module.exports.alertClearAgentMode = alertClearAgentMode;

// GATE_WDO_REPORT_HOLD read at CALL time (so a flip needs no redeploy), strict `=== 'true'`, dark by default.
// Owner 2026-11-24: Send with invoice on a WDO inspection may hold the FDACS report until the invoice is paid
// (routes/admin-projects.js, services/project-report-hold.js). It has a gate because it emails and texts customers.
// It governs CREATING holds; a hold already made always releases. Off = no hold is offered.
function wdoReportHoldLive() {
  return process.env.GATE_WDO_REPORT_HOLD === 'true';
}
// GATE_WDO_REPORT_HOLD reader, on its own line so gate PRs never conflict.
module.exports.wdoReportHoldLive = wdoReportHoldLive;

// GATE_VISIT_HOLD read at CALL time (owner 2026-11-27, "build hold"): strict 'true', dark by default. It has a gate because it
// adds a visit state (held_at) that every reminder sender, automatic mover and route view must honor, and it stops customer texts.
// Off = the hold endpoints answer 404 {enabled:false}, both apps hide the action, and no reader looks at held_at.
function visitHoldLive() {
  return process.env.GATE_VISIT_HOLD === 'true';
}
// GATE_VISIT_HOLD reader, on its own line so gate PRs never conflict.
module.exports.visitHoldLive = visitHoldLive;

// GATE_CUSTOMER_PROFILE_EDIT read at CALL time (owner 2026-11-26, "yes do all these fixes"): strict 'true'. It has a gate because a
// profile change emails the customer (an email change emails the old and the new address). Off = PUT /api/customer/profile answers
// 404 {enabled:false} before any read, and /api/auth/me reports profileEdit:false so the app hides the Edit control. Kill = unset.
function customerProfileEditLive() {
  return process.env.GATE_CUSTOMER_PROFILE_EDIT === 'true';
}
// GATE_CUSTOMER_PROFILE_EDIT reader, on its own line so gate PRs never conflict.
module.exports.customerProfileEditLive = customerProfileEditLive;

// GATE_SMS_THREAD_CONTINUITY read at CALL time (owner 2026-11-27): strict 'true', dark by default.
// It has a gate because carrying short scheduling follow-ups ("Anytime works", "Tuesday afternoon") across
// recent same-sender SMS turns can invoke the paid service-identity model call and changes which live drafts
// receive OPEN TIMES. Off = short replies are judged on their own text alone (origin/main behavior). Kill = unset.
function smsThreadContinuityLive() {
  return process.env.GATE_SMS_THREAD_CONTINUITY === 'true';
}
// GATE_SMS_THREAD_CONTINUITY reader, on its own line so gate PRs never conflict.
module.exports.smsThreadContinuityLive = smsThreadContinuityLive;

// GATE_ACCOUNTING_GL read at CALL time (owner 2026-11-27, QuickBooks-like double-entry GL core): strict 'true', dark by default.
// Gates /api/admin/accounting/* and /admin/accounting. Sends nothing to customers; every mutation requires owner full access.
// Off = /status answers {enabled:false} and all other routes answer 404 {enabled:false}. Kill = unset.
function accountingGlLive() {
  return process.env.GATE_ACCOUNTING_GL === 'true';
}
// GATE_ACCOUNTING_GL reader, on its own line so gate PRs never conflict.
module.exports.accountingGlLive = accountingGlLive;

// GATE_EMAIL_UNIFIED_REPLY_CONTEXT read at CALL time (owner 2026-11-27): strict 'true', dark by default.
// It has a gate because it expands the paid email-reply drafting prompt with unified cross-channel context
// (email-reply-context.js) and switches reply drafts to Waves' concise voice + deterministic verifier checks.
// Off = draftReplyForEmail keeps its existing email-draft-facts prompt verbatim. Kill = unset.
function emailUnifiedReplyContextLive() {
  return process.env.GATE_EMAIL_UNIFIED_REPLY_CONTEXT === 'true';
}
// GATE_EMAIL_UNIFIED_REPLY_CONTEXT reader, on its own line so gate PRs never conflict.
module.exports.emailUnifiedReplyContextLive = emailUnifiedReplyContextLive;

// GATE_SMS_POST_VISIT_REDRAFT read at CALL time (owner 2026-11-27, Decision 4D): strict 'true', dark by default.
// Also requires smsPromptB1Live() (GATE_SMS_PROMPT_B1 + GATE_SMS_REAL_ANSWERS) so fresh visit findings actually load.
// Paid Anthropic draft+verify call on visit closeout when an unanswered same-day SMS had a pre-closeout house_voice draft
// (est. 1-2/day x ~$0.02 = ~$0.60-1.20/mo on Railway; findPostVisitRedraftCandidates is a read-only discovery helper).
// Never sends SMS. Off = returns immediately with zero DB reads and $0 API cost. Kill = unset.
function smsPostVisitRedraftLive() {
  return process.env.GATE_SMS_POST_VISIT_REDRAFT === 'true' && smsPromptB1Live();
}
// GATE_SMS_POST_VISIT_REDRAFT reader, on its own line so gate PRs never conflict.
module.exports.smsPostVisitRedraftLive = smsPostVisitRedraftLive;

// GATE_NEW_LEAD_DRIP_EXTENDED read at CALL time (owner 2026-11-29 /grill-me, $0/mo extra): strict 'true', dark by default.
// Upgrades new_lead Steps 1-4 (Days 2, 5, 10, 21) to 3 service-matched click-driven email tracks with live quarterly pest range,
// stops ignoring unsent draft estimates, adds answered-call stop + 48h manual-outreach breather + hot-click watcher + safe
// Close-my-file route, and retires the dead 0-of-93 phone-only auto SMS cron. Off = Steps 3-4 never load, hot-click watcher &
// Close-my-file route return immediately/404 with zero queries. Kill = unset.
function newLeadDripExtendedLive() {
  return process.env.GATE_NEW_LEAD_DRIP_EXTENDED === 'true';
}
// GATE_NEW_LEAD_DRIP_EXTENDED reader, on its own line so gate PRs never conflict.
module.exports.newLeadDripExtendedLive = newLeadDripExtendedLive;

// GATE_NEW_LEAD_FOLLOWUP_WINBACK read at CALL time (owner 2026-11-29 /grill-me Decisions 10-12, $0/mo extra):
// strict 'true', dark by default. Gates Approve-First 90-day quiet-lead Win-Back email sends from
// Admin -> Leads -> Follow-Up (POST /api/admin/leads/followup-queue/winback/approve). Off = preview only, approve returns 409.
function leadFollowupWinbackLive() {
  return process.env.GATE_NEW_LEAD_FOLLOWUP_WINBACK === 'true';
}
// GATE_NEW_LEAD_FOLLOWUP_WINBACK reader, on its own line so gate PRs never conflict.
module.exports.leadFollowupWinbackLive = leadFollowupWinbackLive;

// GATE_NO_YEAR1_PREPAY_DISCOUNT read at CALL time (owner 2026-11-05 + 2026-11-27): strict 'true', dark by default.
// It has a gate because it changes first-year annual-prepay pricing on new estimates. When on, new estimates carry
// pricingMetadata.year1PrepayNoPercent = true so annualPrepayDiscountComponents applies 0% in Year 1 across all mixes
// (solo pest/mosquito still waive the $99 setup fee; Year 2+ renewals keep 5%; pre-gate estimates replay unchanged).
// Kill = unset (no redeploy).
function noYear1PrepayDiscountLive() {
  return process.env.GATE_NO_YEAR1_PREPAY_DISCOUNT === 'true';
}
// GATE_NO_YEAR1_PREPAY_DISCOUNT reader, on its own line so gate PRs never conflict.
module.exports.noYear1PrepayDiscountLive = noYear1PrepayDiscountLive;

// GATE_CARD_DETAILS_SYNC read at CALL time (dark in prod and dev; test-open unless 'false').
function cardDetailsSyncLive() {
  return isTest ? process.env.GATE_CARD_DETAILS_SYNC !== 'false' : process.env.GATE_CARD_DETAILS_SYNC === 'true';
}
module.exports.cardDetailsSyncLive = cardDetailsSyncLive;

// GATE_CALL_RETIRE_V1_EXTRACTION read at CALL time (owner 2026-11-28, Track B PR B3): strict 'true', dark by default.
// Named instant kill switch for retiring the redundant paid V1 call extraction LLM call (~$15-$25/mo saved) when V2
// primary adoption is active. When on, runs V2 first and synthesizes canonical extracted from flatView(v2.extraction)
// on valid V2 output, falling back seamlessly to V1 extractCallData only if V2 fails. Off = runs V1 then V2 as before.
// Kill = unset (no redeploy).
function callRetireV1ExtractionLive() {
  return process.env.GATE_CALL_RETIRE_V1_EXTRACTION === 'true';
}
// GATE_CALL_RETIRE_V1_EXTRACTION reader, on its own line so gate PRs never conflict.
module.exports.callRetireV1ExtractionLive = callRetireV1ExtractionLive;

// GATE_CALL_SPELLING_RECOVERY read at CALL time (owner 2026-11-28, Track C PR C2): strict 'true', dark by default.
// Gates the optional second Gemini audio pass for flagged email/address spelling verification inside call-sound-check.js
// (shares the existing $0.83/day call_sound_check_spend ceiling and requires GATE_CALL_SOUND_CHECK=true too).
// Has a gate because enabling it adds paid Gemini audio calls within the daily cap. Off = zero extra queries or model calls. Kill = unset.
function callSpellingRecoveryLive() {
  return process.env.GATE_CALL_SPELLING_RECOVERY === 'true';
}
// GATE_CALL_SPELLING_RECOVERY reader, on its own line so gate PRs never conflict.
module.exports.callSpellingRecoveryLive = callSpellingRecoveryLive;

// GATE_ZELLE_BANK_RECONCILE read at CALL time (dark in prod and dev; test-open unless 'false').
function zelleBankReconcileLive(env = process.env) {
  const val = env.GATE_ZELLE_BANK_RECONCILE !== undefined
    ? env.GATE_ZELLE_BANK_RECONCILE
    : process.env.GATE_ZELLE_BANK_RECONCILE;
  if (env.NODE_ENV === 'test') return val !== 'false';
  return ['true', '1', 'on'].includes(String(val || '').trim().toLowerCase());
}
module.exports.zelleBankReconcileLive = zelleBankReconcileLive;

// GATE_BORACARE_ATTIC_V2 read at CALL time (owner 2026-11-28): strict 'true', dark by default.
// Gates Bora-Care attic v2 pricing (Curative 1:1 vs Preventative 5:1, attic peak height <=6 ft vs >6 ft,
// attic difficulty +40% labor, 1x flat wall coverage, gallon-aware FlowZone refill labor).
// Has a gate because it changes prices on new Bora-Care estimates. Kill = unset (no redeploy).
function boraCareAtticV2Live() {
  return process.env.GATE_BORACARE_ATTIC_V2 === 'true';
}
// GATE_BORACARE_ATTIC_V2 reader, on its own line so gate PRs never conflict.
module.exports.boraCareAtticV2Live = boraCareAtticV2Live;

// GATE_GOOGLE_ADS_CONVERSION_ADJUSTMENTS read at CALL time: strict 'true', dark by default.
// Guards live Google Ads ConversionAdjustmentUploadService uploads (RETRACTION on cancelled/refunded jobs and
// RESTATEMENT on one-time -> recurring WaveGuard LTV upgrades). Off = dry-run preview returns the exact payload
// without calling Google Ads. Kill = unset (no redeploy).
function isGoogleAdsConversionAdjustmentsLive() {
  return process.env.GATE_GOOGLE_ADS_CONVERSION_ADJUSTMENTS === 'true';
}
// GATE_GOOGLE_ADS_CONVERSION_ADJUSTMENTS reader, on its own line so gate PRs never conflict.
module.exports.isGoogleAdsConversionAdjustmentsLive = isGoogleAdsConversionAdjustmentsLive;

// GATE_CALL_PROMISE_AUTO_FULFILL read at CALL time (owner 2026-11-28 "ok go", Wave 1C): strict 'true', dark by default.
// Gates email-only ($0) fulfillment of safe non-quote caller promises (send_appointment_confirmation, non-WDO send_report),
// requiring strict ISO-with-zone CALL_PROMISE_AUTO_FULFILL_CREATED_AFTER. Has a gate because it emails customers.
// Off = zero DB queries, zero sends. Kill = unset (no redeploy).
function callPromiseAutoFulfillLive() {
  return process.env.GATE_CALL_PROMISE_AUTO_FULFILL === 'true';
}
// GATE_CALL_PROMISE_AUTO_FULFILL reader, on its own line so gate PRs never conflict.
module.exports.callPromiseAutoFulfillLive = callPromiseAutoFulfillLive;

// GATE_CALL_ESTIMATE_AUTO_SEND read at CALL time (owner 2026-11-28 "ok go", Wave 1B): strict 'true', dark by default.
// Gates email-only ($0) auto-sending of green-lane ungrouped call-promised estimator_engine quote drafts
// after the 4-hour staff edit/stop window, requiring strict ISO-with-zone CALL_ESTIMATE_AUTO_SEND_CREATED_AFTER.
// Has a gate because it emails quotes to prospective customers. Off = zero DB queries, zero sends. Kill = unset.
function callEstimateAutoSendLive() {
  return process.env.GATE_CALL_ESTIMATE_AUTO_SEND === 'true';
}
// GATE_CALL_ESTIMATE_AUTO_SEND reader, on its own line so gate PRs never conflict.
module.exports.callEstimateAutoSendLive = callEstimateAutoSendLive;

// GATE_TECH_FIELD_PHOTO_ID read at CALL time (owner 2026-11-28, Field Tech Hub PR 3): strict 'true', dark by default.
// Gates paid Gemini Vision calls (~$0.002/photo) on POST /api/tech/pest-id inside the Field Tech Hub Help drawer.
// Off = returns 404 { enabled: false }, zero vision calls, zero spend. Kill = unset (no redeploy).
function techFieldPhotoIdLive() {
  return process.env.GATE_TECH_FIELD_PHOTO_ID === 'true';
}
// GATE_TECH_FIELD_PHOTO_ID reader, on its own line so gate PRs never conflict.
module.exports.techFieldPhotoIdLive = techFieldPhotoIdLive;

// GATE_TECH_FIELD_COACH read at CALL time (owner 2026-11-28, Field Tech Hub PR 3): dark in prod/dev (strict 'true'),
// test-open unless 'false'. Named instant kill switch for the low-cost Field Coach AI inside the Field Tech Hub
// (~$0.33-$1.50/mo on Sonnet via INTELLIGENCE_BAR_TECH_MODEL). Off = 403 non-AI fallback, zero paid calls. Kill = unset.
function techFieldCoachLive() {
  return isTest ? process.env.GATE_TECH_FIELD_COACH !== 'false' : process.env.GATE_TECH_FIELD_COACH === 'true';
}
// GATE_TECH_FIELD_COACH reader, on its own line so gate PRs never conflict.
module.exports.techFieldCoachLive = techFieldCoachLive;

// GATE_LEAD_EMAIL_INQUIRY_AUTO_REPLY read at CALL time (owner 2026-11-28 "ok go", Wave 1A): strict 'true', dark by default.
// Gates sending the first-touch Gmail reply for fresh residential non-automated email inquiries inside email-actions.js
// (requires valid ISO-with-zone LEAD_EMAIL_INQUIRY_AUTO_REPLY_CREATED_AFTER cutoff; excludes Thumbtack/automated relays,
// termite/WDO, and commercial inquiries; reuses existing Waves signature + bracket/verifier checks).
// Has a gate because it emails prospective customers. Off = draft-only as before (byte-identical). Kill = unset (no redeploy).
function leadEmailInquiryAutoReplyLive() {
  return process.env.GATE_LEAD_EMAIL_INQUIRY_AUTO_REPLY === 'true';
}
// GATE_LEAD_EMAIL_INQUIRY_AUTO_REPLY reader, on its own line so gate PRs never conflict.
module.exports.leadEmailInquiryAutoReplyLive = leadEmailInquiryAutoReplyLive;

// GATE_DRAFT_INVOICE_AUTO_SEND read at CALL time (owner 2026-11-28 "ok go", Wave 2A): strict 'true', dark by default.
// Gates auto-sending exact-match completed-visit residential draft invoices (email-only, no auto-credit, 2x daily dollar cap).
// Has a gate because it emails invoices to customers. Off = zero DB queries, zero sends. Kill = unset.
function draftInvoiceAutoSendLive() {
  return process.env.GATE_DRAFT_INVOICE_AUTO_SEND === 'true';
}
// GATE_DRAFT_INVOICE_AUTO_SEND reader, on its own line so gate PRs never conflict.
module.exports.draftInvoiceAutoSendLive = draftInvoiceAutoSendLive;

// GATE_FAILED_CARD_SMART_RETRY read at CALL time (owner 2026-11-28 "ok go", Wave 2B): strict 'true', dark by default.
// Gates automated Day +2/+5/+9 soft-decline saved-card retries (without account-credit auto-apply) and one
// email-only ($0) pay-link fallback on hard decline or exhaustion, requiring strict ISO-with-zone
// FAILED_CARD_SMART_RETRY_CREATED_AFTER. Has a gate because it initiates saved-card charges and emails pay links.
// Off = zero DB queries, zero charges, zero sends. Kill = unset (no redeploy).
function failedCardSmartRetryLive() {
  return process.env.GATE_FAILED_CARD_SMART_RETRY === 'true';
}
// GATE_FAILED_CARD_SMART_RETRY reader, on its own line so gate PRs never conflict.
module.exports.failedCardSmartRetryLive = failedCardSmartRetryLive;

// GATE_YOUTUBE_AUTO_POST read at CALL time: strict 'true', dark by default.
// Gates external YouTube Data API v3 resumable uploads of field video clips in server/services/youtube-api.js.
// Off = uploadShortClip returns { uploaded: false, skipped: 'gate_off', metadata } with zero network calls. Kill = unset.
function isYouTubeAutoPostLive() {
  return process.env.GATE_YOUTUBE_AUTO_POST === 'true';
}
// GATE_YOUTUBE_AUTO_POST reader, on its own line so gate PRs never conflict.
module.exports.isYouTubeAutoPostLive = isYouTubeAutoPostLive;

// GATE_ESTIMATOR_NEW_SERVICES_V1 read at CALL time (owner 2026-11-28): strict 'true', dark by default.
// Gates standalone Fire Ant Yard Treatment, priced Tick Control, Commercial/Restaurant German Roach
// auto-pricing, and the Pre-Drywall 2-ft Borate preset in the Admin Estimator. Kill = unset.
function estimatorNewServicesV1Live() {
  return process.env.GATE_ESTIMATOR_NEW_SERVICES_V1 === 'true';
}
// GATE_ESTIMATOR_NEW_SERVICES_V1 reader, on its own line so gate PRs never conflict.
module.exports.estimatorNewServicesV1Live = estimatorNewServicesV1Live;

// GATE_TECH_TRUCK_PHOTO_CHECK read at CALL time (owner 2026-11-27, Scorecard PR 4): strict 'true', dark by default.
// Gates payday 7-photo truck cleanliness & safety checks on Gemini 4 Carbon (~$1-2/mo).
// Off = tech routes answer 404 { enabled: false }, scorecard returns owner_missing (full points), zero vision calls. Kill = unset.
function techTruckPhotoCheckLive() {
  return process.env.GATE_TECH_TRUCK_PHOTO_CHECK === 'true';
}
// GATE_TECH_TRUCK_PHOTO_CHECK reader, on its own line so gate PRs never conflict.
module.exports.techTruckPhotoCheckLive = techTruckPhotoCheckLive;

// GATE_ESTIMATE_SECOND_LOOK read at CALL time (owner 2026-11-29 "do these 4", Decision 4): strict 'true', dark by default.
// Gates approve-first sending of weekly "Second-Look" check-in emails to eligible expired residential non-termite quotes
// (silently extends each approved quote by 14 days, zero SMS, sends estimate.second_look via EmailTemplateLibrary).
// Has a gate because it emails prospective customers and reopens expired quotes. Off = preview only; approve returns 409
// with zero emails sent and zero extensions. Kill = unset.
function estimateSecondLookLive() {
  return process.env.GATE_ESTIMATE_SECOND_LOOK === 'true';
}
// GATE_ESTIMATE_SECOND_LOOK reader, on its own line so gate PRs never conflict.
module.exports.estimateSecondLookLive = estimateSecondLookLive;

// GATE_SHARED_ARRIVAL_WINDOWS read at CALL time (owner 2026-11-29 "ok do your reccomendations", Phase 1 + home 6):
// 'shadow' or 'true' (trimmed, any case); anything else is 'off' (byte-identical).
// Named instant kill switch for nightly shared 2-hour arrival windows (up to 2 nearby <=60-min stops/hour on the
// free GPS-fitted drive clock, 15-min arrival cushion, coherent route_order, hired tech back at office by 6 PM ET).
// Zero new paid API calls ($0/mo), zero customer comms changes. Kill = unset (no redeploy).
function sharedArrivalWindowsMode() {
  const value = String(process.env.GATE_SHARED_ARRIVAL_WINDOWS || '').trim().toLowerCase();
  if (value === 'true') return 'true';
  if (value === 'shadow') return 'shadow';
  return 'off';
}
function sharedArrivalWindowsLive() {
  return sharedArrivalWindowsMode() === 'true';
}
// GATE_SHARED_ARRIVAL_WINDOWS readers, on their own lines so gate PRs never conflict.
module.exports.sharedArrivalWindowsMode = sharedArrivalWindowsMode;
module.exports.sharedArrivalWindowsLive = sharedArrivalWindowsLive;

// GATE_REFERRAL_CREDIT_NOTICES read at CALL time (owner 2026-11-29 "ok do all your rec"): strict 'true', dark by default.
// Gates the 9:00 AM ET referred-friend credit email (referral.referee_credit_earned) + app push/bell and the referring
// member's 9:00 AM ET app push/bell when a referral account credit posts (no early sign-up push, never names the friend,
// zero SMS, $0/mo extra). Has a gate because it sends new customer comms. Off = byte-identical to today. Kill = unset.
function referralCreditNoticesLive() {
  return process.env.GATE_REFERRAL_CREDIT_NOTICES === 'true';
}
// GATE_REFERRAL_CREDIT_NOTICES reader, on its own line so gate PRs never conflict.
module.exports.referralCreditNoticesLive = referralCreditNoticesLive;

// GATE_ADS_ROUTE_FILL_LIVE read at CALL time (owner 2026-11-29): strict 'true', dark by default.
// Enables once-daily deterministic Google Ads Route Fill ZIP target + budget pushes in server/services/ads/route-fill.js
// (also requires GATE_ADS_BUDGET_LIVE_PUSH=true; Meta Ads stays strictly read-only).
// Has a gate because it mutates live Google Ads spend and geo targets. Off = 100% byte-identical shadow record-only. Kill = unset.
function adsRouteFillLive() {
  return process.env.GATE_ADS_ROUTE_FILL_LIVE === 'true';
}
// GATE_ADS_ROUTE_FILL_LIVE reader, on its own line so gate PRs never conflict.
module.exports.adsRouteFillLive = adsRouteFillLive;

// GATE_REVIEW_ASK_DAY0_COMMS read at CALL time (owner 2026-11-29 "build both"): strict 'true', dark by default.
// When GATE_REVIEW_ASK_TECH_VOICE is also on, personalizes Day-0 and Day-4 review SMS (both one-time and recurring)
// from customer communications only (SMS, inbound calls, authenticated emails, portal messages/requests/chat, visit
// customer_request — never service-report gauges), on Claude Sonnet 5.5 (MODEL_REVIEW_ASK_COMMS) + GPT-6.1 Sol
// fact-check, enforcing 1 SMS segment, a 72h friction/billing-dispute hold, and a $0 skip on silent/logistics visits.
// Off = byte-identical to today (fixed Day-0 line). Kill = unset (no redeploy).
function reviewAskDay0CommsLive() {
  return process.env.GATE_REVIEW_ASK_DAY0_COMMS === 'true';
}
// GATE_REVIEW_ASK_DAY0_COMMS reader, on its own line so gate PRs never conflict.
module.exports.reviewAskDay0CommsLive = reviewAskDay0CommsLive;

// GATE_TECH_REWARDS_MONTHLY_BONUS read at CALL time, strict `=== 'true'`, dark (owner 2026-11-27 Waterfall lock / Scorecard PR 6).
// Named risk: adds flat monthly score bonus ($100 Silver / $200 Gold / $300 3rd+ straight Gold) and busy-season top prize
// ($500 flat for Gold in >=5 of 6 months Mar-Aug, skipped if 2 paid days off elected) to W-2 technician checks
// (services/tech-rewards-pay-lines.js, payroll-runs.js). Needs GATE_PAYROLL_PAY_LINES.
// Off = no monthly/top-prize line is written and every open one comes off the next run; paid lines stay.
function techRewardsMonthlyBonusLive() {
  return process.env.GATE_TECH_REWARDS_MONTHLY_BONUS === 'true';
}
// GATE_TECH_REWARDS_MONTHLY_BONUS reader, on its own line so gate PRs never conflict.
module.exports.techRewardsMonthlyBonusLive = techRewardsMonthlyBonusLive;

// GATE_COMMERCIAL_REPORT_MODE read at CALL time (Phase 3 Service Reports Redesign): strict 'true', dark by default.
// Gates Commercial Partner Mode on live commercial service reports (audit header, EPA/SDS packet, read-only CAPA,
// exceptions-first facility stations, business-only copy) and revocable read-only health-inspector share links.
// Off = commercial reports are byte-identical to before and inspector routes return 404. Kill = unset.
function commercialReportModeLive() {
  return process.env.GATE_COMMERCIAL_REPORT_MODE === 'true';
}
// GATE_COMMERCIAL_REPORT_MODE reader, on its own line so gate PRs never conflict.
module.exports.commercialReportModeLive = commercialReportModeLive;

// GATE_AUTO_DISPATCH_FULL_DAY_REPACK read at CALL time (owner 2026-11-29 /grill-me, approved "yes"):
// 'shadow' or 'true' (trimmed, any case); anything else is 'off' (byte-identical).
// Named instant kill switch for the 4:10 AM full-day cascading repack post-pass (moving a visit onto
// a destination day by atomically shifting any number of unlocked stops' hours on that destination day).
// Shadow = $0 watch-only log (zero DB writes, zero Google road calls, zero AI calls). Live = commits
// inside existing run caps with zero customer comms. Kill = unset (no redeploy).
function autoDispatchFullDayRepackMode() {
  const value = String(process.env.GATE_AUTO_DISPATCH_FULL_DAY_REPACK || '').trim().toLowerCase();
  if (value === 'true') return 'true';
  if (value === 'shadow') return 'shadow';
  return 'off';
}
function autoDispatchFullDayRepackLive() {
  return autoDispatchFullDayRepackMode() === 'true';
}
// GATE_AUTO_DISPATCH_FULL_DAY_REPACK readers, on their own lines so gate PRs never conflict.
module.exports.autoDispatchFullDayRepackMode = autoDispatchFullDayRepackMode;
module.exports.autoDispatchFullDayRepackLive = autoDispatchFullDayRepackLive;

// GATE_RAINOUT_BATCH_MOVER read at CALL time (owner 2026-12-01, approved): strict 'true', dark by default.
// Unlocks the office 1-tap Post-Rain Route Mover (today or tomorrow) in Dispatch, outdoor-only morning self-book
// weather holds, and batch rain-out SMS/Pick-Link commits (held until 7:30 AM ET when committed early).
// Off = endpoints return 404 { enabled: false }, Dispatch hides the button, and self-booking skips weather holds ($0 spend).
// Kill = unset (no redeploy).
function rainoutBatchMoverLive() {
  return process.env.GATE_RAINOUT_BATCH_MOVER === 'true';
}
// GATE_RAINOUT_BATCH_MOVER reader, on its own line so gate PRs never conflict.
module.exports.rainoutBatchMoverLive = rainoutBatchMoverLive;

// GATE_CALL_MARIN_POST_PROCESS read at CALL time (owner 2026-12-01 "go fixes"): strict 'true', dark by default.
// Admits completed non-sandbox GPT-Live Marin AI calls (answered_by='ai_agent', transcription_provider='voice_relay',
// no recording_url, gpt_live.close_reason set, duration_seconds > 10) into call-recording-processor.js's 5-min sweep
// using the already-scrubbed transcript ($0 audio transcription) with zero customer SMS or emails.
// Off = Marin calls stay out of the sweep byte-identically to before. Kill = unset (no redeploy).
function callMarinPostProcessLive() {
  return process.env.GATE_CALL_MARIN_POST_PROCESS === 'true';
}
// GATE_CALL_MARIN_POST_PROCESS reader, on its own line so gate PRs never conflict.
module.exports.callMarinPostProcessLive = callMarinPostProcessLive;

// GATE_CALL_FLEX_TIME_AUTO_BOOK read at CALL time (owner 2026-12-01 mouse call ruling): strict 'true', dark by default.
// Enables auto-dispatch slot selection & booking for calls with an agreed day/range and flexible time ("all day",
// "morning", "afternoon") when staff commits to booking it. Off = unchanged triage hold. Kill = unset.
function callFlexTimeAutoBookLive() {
  return process.env.GATE_CALL_FLEX_TIME_AUTO_BOOK === 'true';
}
module.exports.callFlexTimeAutoBookLive = callFlexTimeAutoBookLive;

// GATE_CALL_LIVE_COPILOT_ACTIONS read at CALL time (Moonshot 2, owner 2026-12-02 "go moonshot 2"): strict 'true', dark by default.
// Enables inline 1-click booking, flex-time auto-dispatch booking, and draft quote preview/send from Admin Live Call Co-Pilot.
// Off = panel keeps existing new-tab links and action endpoints refuse 409. Kill = unset (no redeploy).
function callLiveCopilotActionsLive() {
  return process.env.GATE_CALL_LIVE_COPILOT_ACTIONS === 'true';
}
module.exports.callLiveCopilotActionsLive = callLiveCopilotActionsLive;

// GATE_PRESLAB_LARGE_RULES read at CALL time (owner 2026-12-02 "do the whole fix, lets get it accuarte"): strict 'true', dark by default.
// Enables accurate large-slab pre-slab pricing rules: rig-paced labor curve above 5,000 sq ft (2,200 sf/hr up to 16h cap),
// $0.12/sq ft minimum rate floor above 5,000 sq ft (scaled by builder volume discount), and size-scaled 5-year extended warranty
// (+$50 per 1,000 sq ft above 2,500 sq ft). Has a gate because it changes prices on >2,500 sf extended warranties and >5,000 sf slabs;
// saved quotes keep their quote-time rule via preSlabLargeRulesReplay. Off = legacy 5h labor cap, $170 flat warranty, and $510 floor. Kill = unset.
function preSlabLargeRulesLive() {
  return process.env.GATE_PRESLAB_LARGE_RULES === 'true';
}
module.exports.preSlabLargeRulesLive = preSlabLargeRulesLive;

// GATE_TURF_PRICING_V2 read at CALL time (owner 2026-12-02 "do what you rec or your picks"): strict 'true', dark by default.
// Enables Fire Ant $129 standalone min / $99 same-visit lawn-member min, unblocks instant/Marin quoting for Fire Ant & Web Sweep,
// and switches Lawn Plugging to 12"-only whole 64-plug trays (<=4 trays / 256 sq ft auto-quote, >4 trays sod custom quote,
// pickup/watering/no-die-off-guarantee terms, and 12"-only public ranges). Saved quotes keep quote-time rules via replay stamps.
// Off = byte-identical legacy Fire Ant tiers, Plugging formula, and quoting surfaces. Kill = unset.
function turfPricingV2Live() {
  return process.env.GATE_TURF_PRICING_V2 === 'true';
}
// GATE_TURF_PRICING_V2 reader, on its own line so gate PRs never conflict.
module.exports.turfPricingV2Live = turfPricingV2Live;

// GATE_ONE_TIME_PEST_MEMBER_PERK_UNCLAMP read at CALL time (owner 2026-12-02 "all rec"): strict 'true', dark by default.
// Exempts existing WaveGuard recurring members from the $99-inclusive Visit-1 clamp on one-time pest while keeping the $199 floor;
// saved quotes keep their quote-time rule via oneTimePestMemberPerkUnclampedReplay. Off = legacy Visit-1 clamp. Kill = unset.
function oneTimePestMemberPerkUnclampLive() {
  return process.env.GATE_ONE_TIME_PEST_MEMBER_PERK_UNCLAMP === 'true';
}
module.exports.oneTimePestMemberPerkUnclampLive = oneTimePestMemberPerkUnclampLive;

// GATE_PEST_LARGE_HOME_BRACKETS read at CALL time (owner 2026-12-02 "all rec"): strict 'true', dark by default.
// Raises 3,000 / 4,000 / 5,500 sq ft new general pest footprint brackets from +6/+10/+16 to +12/+20/+32 ($124/$132/$144 quarterly at $112 base);
// >5,500 +$8/1,000 sq ft continues from that anchor, and saved quotes replay on quote-time brackets via pestLargeHomeBracketsReplay. Off = legacy +6/+10/+16. Kill = unset.
function pestLargeHomeBracketsLive() {
  return process.env.GATE_PEST_LARGE_HOME_BRACKETS === 'true';
}
module.exports.pestLargeHomeBracketsLive = pestLargeHomeBracketsLive;

// Shared estimator/config flag bundle for the lawn_pricing_v2 startup config row and /calculate-estimate response.
function lawnV2FeatureFlags() {
  return {
    ...(cageTwoSizesLive() === true ? { poolCageTwoSizes: true } : {}),
    ...(boraCareAtticV2Live() === true ? { boraCareAtticV2: true } : {}),
    ...(preSlabLargeRulesLive() === true ? { preSlabLargeRules: true } : {}),
    ...(oneTimePestMemberPerkUnclampLive() === true ? { oneTimePestMemberPerkUnclamped: true } : {}),
    ...(pestLargeHomeBracketsLive() === true ? { pestLargeHomeBrackets: true } : {}),
    ...(estimatorNewServicesV1Live() === true ? { estimatorNewServicesV1: true } : {}),
    ...(turfPricingV2Live() === true ? { turfPricingV2: true } : {}),
    ...(palmPricingV2Live() === true ? { palmPricingV2: true } : {}),
    ...(foamSpotFloor225Live() === true ? { foamSpotFloor225: true } : {}),
    ...(termiteTreatmentRenewal249Live() === true ? { termiteTreatmentRenewal249: true } : {}),
  };
}
module.exports.lawnV2FeatureFlags = lawnV2FeatureFlags;

// GATE_INTEGRITY_PROPOSAL_BUTTONS read at CALL time (owner 2026-11-29 + 2026-12-02 Option A rescope, $0/mo, zero immediate customer texts):
// strict 'true', dark by default. Enables Account Integrity Phase 3 across Option A Dispatch Action Queue unbilled-arrived
// callout + "Open closeout" link, Morning Bell 1-tap loyalty tier-badge sync (max 6/day, label only), and Data Hygiene API
// explicit-dollar visit base-price fix (with 1-click Undo before invoicing; recurring slot booking split to follow-up PR).
// Off = Action Queue unchanged, zero bells raised, Phase 3 apply/scan disabled. Kill = unset (no redeploy).
function integrityProposalButtonsLive() {
  return process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS === 'true';
}
// GATE_INTEGRITY_PROPOSAL_BUTTONS reader, on its own line so gate PRs never conflict.
module.exports.integrityProposalButtonsLive = integrityProposalButtonsLive;
// GATE_MEMBER_FREE_TIER1_WASP read at CALL time (owner 2026-12-02 `all rec`, dark by default): strict 'true'.
// Honors $0 Tier-1 Paper Wasp / Mud Dauber standalone quotes for existing active recurring pest members
// (priorQualifyingServices includes 'pest_control'), capped at 2 free visits per Eastern calendar year.
// Preserves saved quotes via memberFreeTier1Wasp / legacyMemberFreeTier1Wasp replay stamps.
// Off = existing recurring members pay standard 15%-off Tier-1 rate ($127.50) on standalone quotes. Kill = unset (no redeploy).
function memberFreeTier1WaspLive() {
  return process.env.GATE_MEMBER_FREE_TIER1_WASP === 'true';
}
// GATE_MEMBER_FREE_TIER1_WASP reader, on its own line so gate PRs never conflict.
module.exports.memberFreeTier1WaspLive = memberFreeTier1WaspLive;
// GATE_COMMERCIAL_MANUAL_ONLY read at CALL time (owner 2026-12-02 "ok do ... and the rest of your picks", $0/mo): strict 'true',
// dark by default. Routes new commercial recurring services (pest, lawn, tree_shrub, mosquito, termite_bait, rodent_bait) to
// Manual Proposal instead of auto-pricing; saved auto-priced commercial quotes replay unchanged via legacyCommercialAutoPrice.
// Off = commercial auto-pricers run byte-identically as before. Kill = unset (no redeploy).
function commercialManualOnlyLive() {
  return process.env.GATE_COMMERCIAL_MANUAL_ONLY === 'true';
}
// GATE_COMMERCIAL_MANUAL_ONLY reader, on its own line so gate PRs never conflict.
module.exports.commercialManualOnlyLive = commercialManualOnlyLive;
// GATE_CALL_SCREEN_POP read at CALL time (owner 2026-12-02 "ok go, put a gate on this, dark to start", $0/mo extra API spend, 0 customer comms):
// strict 'true', dark by default. Enables the global admin-only inbound call screen-pop (desktop docked drawer, mobile field sheet,
// Socket.IO admins:only events, and adminOnly APNs call banners). Off = byte-identical (zero DB queries, zero socket/push events). Kill = unset.
function callScreenPopLive() {
  return process.env.GATE_CALL_SCREEN_POP === 'true';
}
// GATE_CALL_SCREEN_POP reader, on its own line so gate PRs never conflict.
module.exports.callScreenPopLive = callScreenPopLive;
// GATE_PALM_PRICING_V2 read at CALL time (owner 2026-12-02 "all rec", $0/mo): strict 'true', dark by default.
// Retires trunk palm nutrition on new quotes, enforces $150 standalone / $95 stacked visit minimum, removes Gold/Platinum
// $10/palm flat credit, marks insecticide & Tree-Age assessment-only, and adds optional Lethal Bronzing UF lab pass-through.
// Pre-gate quotes replay byte-identically via stamped palmPricingV2. Kill = unset (no redeploy).
function palmPricingV2Live() {
  return process.env.GATE_PALM_PRICING_V2 === 'true';
}
// GATE_PALM_PRICING_V2 reader, on its own line so gate PRs never conflict.
module.exports.palmPricingV2Live = palmPricingV2Live;

// GATE_FOAM_SPOT_FLOOR_225 read at CALL time (owner 2026-12-02 audit, DARK by default).
// Strict `=== 'true'`. Enforces a $225 minimum on one-time Spot Termite Foam ONLY (recurring foam untouched; replay-pinned).
function foamSpotFloor225Live() {
  return process.env.GATE_FOAM_SPOT_FLOOR_225 === 'true';
}
module.exports.foamSpotFloor225Live = foamSpotFloor225Live;

// GATE_TERMITE_TREATMENT_RENEWAL_249 read at CALL time (owner 2026-12-02 audit, DARK by default).
// Strict `=== 'true'`. Exposes an opt-in $249/yr retreatment-only renewal offer on Trenching & Bora-Care (never auto-added to totals; replay-pinned).
function termiteTreatmentRenewal249Live() {
  return process.env.GATE_TERMITE_TREATMENT_RENEWAL_249 === 'true';
}
module.exports.termiteTreatmentRenewal249Live = termiteTreatmentRenewal249Live;

// GATE_LAWN_PHOTO_LIGHT_MATCH read at CALL time (owner 2026-12-03, DARK by default).
// Strict `=== 'true'`. Enables Method A neutral-hardscape light-matched lawn photos on customer reports and portal sliders
// (with a 1-tap View original toggle). Off = untouched photos only. Kill = unset (no redeploy).
function lawnPhotoLightMatchLive() {
  return process.env.GATE_LAWN_PHOTO_LIGHT_MATCH === 'true';
}
// GATE_LAWN_PHOTO_LIGHT_MATCH reader, on its own line so gate PRs never conflict.
module.exports.lawnPhotoLightMatchLive = lawnPhotoLightMatchLive;

// GATE_LSA_LEAD_FEEDBACK read at CALL time (owner 2026-12-03, "build"): 'off' | 'shadow' | 'live', dark by default.
// Anything else (unset, 'true', typo) resolves to 'off' so live API mutations can never enable accidentally.
function lsaLeadFeedbackMode() {
  const value = String(process.env.GATE_LSA_LEAD_FEEDBACK || '').trim().toLowerCase();
  return value === 'shadow' || value === 'live' ? value : 'off';
}
function lsaLeadFeedbackEnabled() {
  return lsaLeadFeedbackMode() !== 'off';
}
function lsaLeadFeedbackLive() {
  return lsaLeadFeedbackMode() === 'live';
}
// GATE_LSA_LEAD_FEEDBACK readers, on their own lines so gate PRs never conflict.
module.exports.lsaLeadFeedbackMode = lsaLeadFeedbackMode;
module.exports.lsaLeadFeedbackEnabled = lsaLeadFeedbackEnabled;
module.exports.lsaLeadFeedbackLive = lsaLeadFeedbackLive;
// GATE_ESTIMATE_PRODUCT_DOCS read at CALL time (owner 2026-12-03, LIVE by default): instant kill switch.
// `!== 'false'` so attaching product labels/SDS on estimate emails is enabled immediately; set 'false' to disable with zero redeploy.
function estimateProductDocsLive() {
  return process.env.GATE_ESTIMATE_PRODUCT_DOCS !== 'false';
}
// GATE_ESTIMATE_PRODUCT_DOCS reader, on its own line so gate PRs never conflict.
module.exports.estimateProductDocsLive = estimateProductDocsLive;
module.exports.auditGateEnv = auditGateEnv;

// GATE_VOICE_REALTIME_V2 read at CALL time (owner 2026-12-03 "OK GO", DARK by default).
// Strict `=== 'true'`. Scaffolded here with no runtime caller yet (enabling is a no-op until the
// bridge + sandbox cell 73 PR lands). Off = legacy bridge unchanged. Kill = unset.
function voiceRealtimeV2Live() {
  return process.env.GATE_VOICE_REALTIME_V2 === 'true';
}
// GATE_VOICE_REALTIME_V2 reader, on its own line so gate PRs never conflict.
module.exports.voiceRealtimeV2Live = voiceRealtimeV2Live;

// GATE_VOICE_AI_ALLOWLIST_BOOKING read at CALL time (owner 2026-12-03 "OK GO", DARK by default).
// Strict `=== 'true'`. Wired in realtime-v2-tools.js for Stage 3+ direct allowlist booking up to
// VOICE_AI_ALLOWLIST_DAILY_CAP (needs GATE_VOICE_AI_BOOKING=true). Off = pending office review. Kill = unset.
function voiceAiAllowlistBookingLive() {
  return process.env.GATE_VOICE_AI_ALLOWLIST_BOOKING === 'true';
}
// GATE_VOICE_AI_ALLOWLIST_BOOKING reader, on its own line so gate PRs never conflict.
module.exports.voiceAiAllowlistBookingLive = voiceAiAllowlistBookingLive;

// GATE_CALL_SPLIT_INSTALLMENT read at CALL time (owner 2026-12-04 "BUILD FIX", DARK by default).
// Strict `=== 'true'`. When a two-treatment package call agrees to split the package total into
// two equal installments (e.g. $350 -> $175 Visit 1 + $175 Visit 2), bills each visit at its
// installment instead of $350 on Visit 1 + $0 included on Visit 2. Off = existing $350 + $0
// included shape. Kill = unset (no redeploy).
function callSplitInstallmentLive() {
  return process.env.GATE_CALL_SPLIT_INSTALLMENT === 'true';
}
// GATE_CALL_SPLIT_INSTALLMENT reader, on its own line so gate PRs never conflict.
module.exports.callSplitInstallmentLive = callSplitInstallmentLive;

// GATE_UNIFIED_CARD_ADD_TRIGGER read at CALL time (owner 2026-12-04 "build 10 min"):
// 'off' | 'shadow' | 'live', dark by default. Requires GATE_UNIFIED_CARD_ADD_SINCE (valid ISO timestamp)
// so flip day never blasts pre-flip bookings. Off = byte-identical legacy card-add triggers & 10:26 AM sweep.
function unifiedCardAddTriggerMode() {
  const value = String(process.env.GATE_UNIFIED_CARD_ADD_TRIGGER || '').trim().toLowerCase();
  return value === 'shadow' || value === 'live' ? value : 'off';
}
function unifiedCardAddTriggerEnabled() {
  return unifiedCardAddTriggerMode() !== 'off';
}
function unifiedCardAddTriggerLive() {
  return unifiedCardAddTriggerMode() === 'live';
}
const STRICT_ISO_WITH_OFFSET_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
function unifiedCardAddSinceDate() {
  const raw = String(process.env.GATE_UNIFIED_CARD_ADD_SINCE || '').trim();
  if (!STRICT_ISO_WITH_OFFSET_RE.test(raw)) return null;
  const parsed = new Date(raw);
  if (!Number.isFinite(parsed.getTime())) return null;
  const [y, m, d] = raw.slice(0, 10).split('-').map(Number);
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() + 1 !== m || check.getUTCDate() !== d) return null;
  return parsed;
}
// GATE_UNIFIED_CARD_ADD_TRIGGER readers, on their own lines so gate PRs never conflict.
module.exports.unifiedCardAddTriggerMode = unifiedCardAddTriggerMode;
module.exports.unifiedCardAddTriggerEnabled = unifiedCardAddTriggerEnabled;
module.exports.unifiedCardAddTriggerLive = unifiedCardAddTriggerLive;
module.exports.unifiedCardAddSinceDate = unifiedCardAddSinceDate;

// GATE_FULL_AUTO_INVENTORY read at CALL time (owner 2026-12-04 "build live now", DARK by default).
// Strict `=== 'true'`. Enables live Friday SiteOne Will Call auto-ordering for Taurus SC and
// LESCO Crosscheck Plus only ($200/order, $450/mo isolated caps, Branch #238, Mac runner only).
// Off = shadow-only ($0, zero orders placed). Kill = unset (stops both enqueue and Mac checkout).
function fullAutoInventoryLive(env = process.env) {
  return env.GATE_FULL_AUTO_INVENTORY === 'true';
}
// GATE_FULL_AUTO_INVENTORY reader, on its own line so gate PRs never conflict.
module.exports.fullAutoInventoryLive = fullAutoInventoryLive;

// GATE_MULTI_SERVICE_SEPARATE_VISITS read at CALL time (owner 2026-12-04, Same-Driveway PR 2, DARK by default).
// Strict 'off' | 'shadow' | 'true'. Unset or any other value is 'off'.
// In 'shadow', logs the cent-exact split plan while saving the legacy combined visit ($0, zero customer change).
// In 'true', saves qualifying 2+ full-treatment office bookings as independent same-slot visits in one atomic DB trx.
// Owner flips separately because split visits send separate completion reports/invoices (+$0.32/extra split stop).
function multiServiceSeparateVisitsMode(env = process.env) {
  const value = env.GATE_MULTI_SERVICE_SEPARATE_VISITS;
  return value === 'shadow' || value === 'true' ? value : 'off';
}
// GATE_MULTI_SERVICE_SEPARATE_VISITS reader, on its own line so gate PRs never conflict.
module.exports.multiServiceSeparateVisitsMode = multiServiceSeparateVisitsMode;

// GATE_SMS_30007_LINK_FALLBACK read at CALL time (owner 2026-12-04 "Yes (build resend):", DARK by default).
// Strict 'off' | 'shadow' | 'true'. Unset or any other value is 'off'.
// In 'shadow', claims and logs eligible 30007 tech_en_route bounces without sending any SMS ($0).
// In 'true', resends ONCE without the tracking link via sendCustomerMessage (~$0.01/text, ~$0.55/mo).
// Kill = unset or 'off'.
function sms30007LinkFallbackMode(env = process.env) {
  const value = String(env.GATE_SMS_30007_LINK_FALLBACK || '').trim().toLowerCase();
  return value === 'shadow' || value === 'true' ? value : 'off';
}
function sms30007LinkFallbackLive(env = process.env) {
  return sms30007LinkFallbackMode(env) === 'true';
}
// GATE_SMS_30007_LINK_FALLBACK readers, on their own lines so gate PRs never conflict.
module.exports.sms30007LinkFallbackMode = sms30007LinkFallbackMode;
module.exports.sms30007LinkFallbackLive = sms30007LinkFallbackLive;

// GATE_ESTIMATE_FOLLOWUP_GUARDS_SINCE read at CALL time (owner 2026-12-04 "ok go", ask 41, DARK by default).
// Strict ISO-8601 timestamp with explicit offset/Z; unset or invalid returns null (100% legacy behavior).
// Applies forward-only ONLY to estimates whose immutable first delivery timestamp (firstDeliveryEvidenceMs) >= cutoff:
//   1. Completed or past-date free Waves Assessments do not suppress follow-ups/Second-Look (upcoming assessments still pause; paid WDOs still convert).
//   2. Reply-pause window (when GATE_ESTIMATE_REPLY_PAUSE_SINCE_ESTIMATE is on) anchors to immutable first delivery time instead of created_at.
// Kill = unset (no redeploy, zero retroactive burst on old quotes).
function estimateFollowupGuardsSinceDate(env = process.env) {
  const raw = String(env.GATE_ESTIMATE_FOLLOWUP_GUARDS_SINCE || '').trim();
  if (!STRICT_ISO_WITH_OFFSET_RE.test(raw)) return null;
  const parsed = new Date(raw);
  if (!Number.isFinite(parsed.getTime())) return null;
  const [y, m, d] = raw.slice(0, 10).split('-').map(Number);
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() + 1 !== m || check.getUTCDate() !== d) return null;
  return parsed;
}
// GATE_ESTIMATE_FOLLOWUP_GUARDS_SINCE reader, on its own line so gate PRs never conflict.
module.exports.estimateFollowupGuardsSinceDate = estimateFollowupGuardsSinceDate;

// GATE_VOICEMAIL_ADDRESS_DRAFT read at CALL time (owner 2026-12-06 "ok go", DARK by default).
// Strict 'true'. When enabled alongside GATE_ESTIMATOR_ENGINE=true, workable new-lead
// voicemails carrying a street-numbered address and concrete service intent trigger
// estimator drafting without requiring quote_requested=true. Spoken voicemail drafts stay
// manual-review (never auto-emailed). Estimated spend: ~$0.05-$0.15/draft (~5-10 extra
// drafts/mo = ~$0.50-$1.50/mo, ~$0.02-$0.05/day). Kill = unset.
function voicemailAddressDraftLive(env = process.env) {
  return String(env.GATE_VOICEMAIL_ADDRESS_DRAFT || '').trim().toLowerCase() === 'true';
}
// GATE_VOICEMAIL_ADDRESS_DRAFT reader, on its own line so gate PRs never conflict.
module.exports.voicemailAddressDraftLive = voicemailAddressDraftLive;

// GATE_STAFF_FORWARD_INTERNAL_CALLER_ID read at CALL time (owner 2026-12-07 "ok do both", DARK by default).
// Strict 'true'. When enabled and INTERNAL_ALERT_CALLER_ID is a dedicated non-customer internal line
// (TWILIO_NUMBERS.internalAlertLine()), staff-forwarded inbound rings present that Caller ID so staff phones
// can safely run Apple Call Screening. Turn off iPhone Ask Reason for Calling before turning this gate off.
// Off = byte-identical TwiML and REST calls. Kill = unset.
function staffForwardInternalCallerIdLive(env = process.env) {
  return env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID === 'true';
}
// GATE_STAFF_FORWARD_INTERNAL_CALLER_ID reader, on its own line so gate PRs never conflict.
module.exports.staffForwardInternalCallerIdLive = staffForwardInternalCallerIdLive;

// GATE_SMS_RICH_AI_DRAFT read at CALL time (owner 2026-12-07, DARK by default).
// Strict 'true'. Upgrades POST /api/admin/communications/ai-draft to build full
// verified cross-channel context (texts, calls, emails, appointments, billing,
// estimates, leads, company facts, local FTS knowledge) on MODEL_SMS_SONNET with
// deterministic safety/compliance guards. Admin-only (403 for tech); refuses
// spoke/AI/internal lines. Kill = unset.
function smsRichAiDraftLive(env = process.env) {
  return String(env.GATE_SMS_RICH_AI_DRAFT || '').trim().toLowerCase() === 'true';
}
// GATE_SMS_RICH_AI_DRAFT reader, on its own line so gate PRs never conflict.
module.exports.smsRichAiDraftLive = smsRichAiDraftLive;

// GATE_MANATEE_PIXEL_TURF_SHADOW read at CALL time (owner 2026-12-07 "ok do 1", DARK by default).
// Strict 'true'. Shadow-only in PR 1: runs Manatee 2025 RGB+NIR pixel turf measurement fire-and-forget
// in a worker_thread after property_lookups persistence and records property_record._pixelTurfShadow.
// Never changes estimatedTurfSf, turfSource, or any quote price ($0/mo public county imagery). Kill = unset.
function manateePixelTurfShadowLive(env = process.env) {
  return env.GATE_MANATEE_PIXEL_TURF_SHADOW === 'true';
}
// GATE_MANATEE_PIXEL_TURF_SHADOW reader, on its own line so gate PRs never conflict.
module.exports.manateePixelTurfShadowLive = manateePixelTurfShadowLive;

// GATE_VISIT_FOLLOWUP_COMPOSER read at CALL time (owner 2026-12-07 "build thin", DARK by default).
// Strict 'true'. Enables the admin-only Follow-Up & Review composer inside Complete Service (personal
// review middle line + 0-30 wait days, plus independent no-link follow-up texts up to 2 pending per
// customer). Flipping OFF hides the UI and immediately stops unsent queued post_visit_followup texts.
// Estimated spend once live: ~$0.35-$1.25/mo solo (~$0.70-$2.50/mo with 2 techs), $0 AI. Kill = unset.
function visitFollowupComposerLive(env = process.env) {
  return env.GATE_VISIT_FOLLOWUP_COMPOSER === 'true';
}
// GATE_VISIT_FOLLOWUP_COMPOSER reader, on its own line so gate PRs never conflict.
module.exports.visitFollowupComposerLive = visitFollowupComposerLive;

// GATE_MANATEE_PIXEL_TURF_LIVE read at CALL time (owner 2026-12-07 "strip in", DARK by default).
// Strict 'true'. Uses Manatee 2025 RGB+NIR pixel-counted turf (in-lot + curb strip) as estimatedTurfSf
// for eligible pre-2025 Manatee SFR lookups <= 1 acre; falls back to AI vision on timeout or guard failure.
// Never overwrites measuredTurfSf. $0/mo public county imagery. Kill = unset.
function manateePixelTurfLive(env = process.env) {
  return env.GATE_MANATEE_PIXEL_TURF_LIVE === 'true';
}
// GATE_MANATEE_PIXEL_TURF_LIVE reader, on its own line so gate PRs never conflict.
module.exports.manateePixelTurfLive = manateePixelTurfLive;

// GATE_SMS_RICH_LEAD_DRAFTS read at CALL time (owner 2026-12-07, DARK by default).
// Strict 'true'. Auto-drafts rich cross-channel replies for inbound new leads
// on hub/main/office/GBP/ad lines into pending_review agent_decisions rows
// (workflow=sms_rich_lead_draft) after a 90s burst debounce with 25/day + 3/phone/day
// caps. Never auto-sends; excludes customers, spokes, AI, tech, recruiting, opt-outs.
// Rollback (unset) stops new drafts AND hides/blocks pending rows fail-closed.
function smsRichLeadDraftsLive(env = process.env) {
  return String(env.GATE_SMS_RICH_LEAD_DRAFTS || '').trim().toLowerCase() === 'true';
}
// GATE_SMS_RICH_LEAD_DRAFTS reader, on its own line so gate PRs never conflict.
module.exports.smsRichLeadDraftsLive = smsRichLeadDraftsLive;

// GATE_FIELD_AI_SPOT_MIX read at CALL time (owner 2026-12-08 "okdo your picks", DARK by default).
// Strict 'true'. Enables POST /api/tech/spot-mix/evaluate (20-stop silent shadow check before live
// owner-signed spot-treatment pre-load; base lawn fertilizer strictly locked; 3-sec physical hand check
// required before curative fungicides/insecticides). Est. spend: ~$1.00-$1.75/mo (~$0.03-$0.06/day). Kill = unset.
function fieldAiSpotMixLive(env = process.env) {
  return env.GATE_FIELD_AI_SPOT_MIX === 'true';
}
// GATE_FIELD_AI_SPOT_MIX reader, on its own line so gate PRs never conflict.
module.exports.fieldAiSpotMixLive = fieldAiSpotMixLive;

// GATE_TECH_REPORT_CALL_COMMS read at CALL time (owner 2026-12-08 "all rec", DARK by default).
// Strict 'true'. Amends owner 2026-11-04 D1 A: when ON alongside GATE_REPORT_WRITER_RULES,
// technician report drafts may include strictly allowlisted {issue, location, date} customer call
// concerns (never lead_synopsis, raw transcripts, prices, billing, complaints, staff promises, or
// access codes) alongside inbound texts and emails. Off = excludeCalls: true for technicians. Kill = unset.
function techReportCallCommsLive(env = process.env) {
  return env.GATE_TECH_REPORT_CALL_COMMS === 'true';
}
// GATE_TECH_REPORT_CALL_COMMS reader, on its own line so gate PRs never conflict.
module.exports.techReportCallCommsLive = techReportCallCommsLive;

// GATE_PROPERTY_SIZED_PRODUCT_AUTOFILL read at CALL time (owner 2026-12-08 "all rec", DARK by default).
// Strict 'true'. Reverses 2026-12-03 no-autofill rule behind an instant kill switch: pre-fills
// editable property-sized tank gallons & product amounts on Fast Complete sheets (General Pest
// 3/4/6/8 gal tiers + Mosquito/Fire Ant/Tick) while enforcing Taurus SC 0.03% (0.4 fl oz/gal)
// & 4x/yr and TopChoice EPA 432-1217 1x/12-mo compliance caps, and skipping bait station cartridges.
// Off = byte-identical context payload & no auto-fill ($0 spend). Kill = unset.
function propertySizedProductAutofillLive(env = process.env) {
  return env.GATE_PROPERTY_SIZED_PRODUCT_AUTOFILL === 'true';
}
// GATE_PROPERTY_SIZED_PRODUCT_AUTOFILL reader, on its own line so gate PRs never conflict.
module.exports.propertySizedProductAutofillLive = propertySizedProductAutofillLive;

// GATE_FAST_COMPLETE_ONE_TAP_SEND read at CALL time (owner 2026-12-08 "all rec", DARK by default).
// Strict 'true'. Enables 1-tap Complete & send on Screen 1 of eligible Fast Complete sheets and
// auto-closes staged closeouts into a quiet non-blocking 60s Undo pill on the schedule/visit view.
// Defers AI report generation until the 60s hold commits (0 tokens on Undo). Enforces 30-day new-tech
// preview guard fail-closed on both client and server. Requires GATE_FAST_COMPLETE_UNDO_SEND=true.
// $0/mo extra spend. Kill = unset.
function fastCompleteOneTapSendLive(env = process.env) {
  return env.GATE_FAST_COMPLETE_ONE_TAP_SEND === 'true';
}
// GATE_FAST_COMPLETE_ONE_TAP_SEND reader, on its own line so gate PRs never conflict.
module.exports.fastCompleteOneTapSendLive = fastCompleteOneTapSendLive;

// GATE_CALL_SCREEN_SMART_SIGNALS read at CALL time (owner 2026-12-08 "smart lookup", DARK by default).
// Strict 'true'. Enables expanded safe bypasses (including on STIR-B) + $0 Smart Risk Shield signals
// on POST /api/webhooks/twilio/voice (requires GATE_CALL_PRECONNECT_SCREEN). Kill = unset.
function callScreenSmartSignalsLive(env = process.env) {
  return env.GATE_CALL_SCREEN_SMART_SIGNALS === 'true';
}
// GATE_CALL_SCREEN_SMART_SIGNALS reader, on its own line so gate PRs never conflict.
module.exports.callScreenSmartSignalsLive = callScreenSmartSignalsLive;

// GATE_CALL_SCREEN_VOIP_LOOKUP read at CALL time (owner 2026-12-08 "smart lookup", DARK by default).
// Strict 'true'. Enables live Twilio Lookup v2 line_type_intelligence check (~$0.008/miss, 180d cache,
// 800ms hard fail-open) for unknown callers not bypassed or already flagged (requires
// GATE_CALL_PRECONNECT_SCREEN + GATE_CALL_SCREEN_SMART_SIGNALS). Est. spend ~$0.48-$0.80/mo. Kill = unset.
function callScreenVoipLookupLive(env = process.env) {
  return env.GATE_CALL_SCREEN_VOIP_LOOKUP === 'true';
}
// GATE_CALL_SCREEN_VOIP_LOOKUP reader, on its own line so gate PRs never conflict.
module.exports.callScreenVoipLookupLive = callScreenVoipLookupLive;

// GATE_NEWSLETTER_TURNSTILE read at CALL time (owner 2026-12-14 "ADD TUNSTILE", DARK by default).
// Strict 'true'. Enforces Cloudflare Turnstile on POST /api/public/newsletter/subscribe across all
// sources after Astro fleet rollout + shadow verification ($0 spend). Off = shadow-verify + log only.
// Kill = unset.
function newsletterTurnstileLive(env = process.env) {
  return env.GATE_NEWSLETTER_TURNSTILE === 'true';
}
// GATE_NEWSLETTER_TURNSTILE reader, on its own line so gate PRs never conflict.
module.exports.newsletterTurnstileLive = newsletterTurnstileLive;

// GATE_CALL_REALTOR_BUYER_BOOKING read at CALL time (owner 2026-12-14 "build direct", DARK by default).
// Strict 'true'. Promotes a single unambiguous paying home_buyer on realtor/lender calls to primary
// customer (realtor in slot 1, listing agent in slot 2, direct buyer AutoPay/confirmations) and extends
// realtor/lender/home_buyer auto-booking to paid Rodent Inspection Service (never onto a realtor account).
// Est. spend ~$0.09/mo SMS, $0 extra AI. Off = byte-identical legacy behavior. Kill = unset.
function callRealtorBuyerBookingLive(env = process.env) {
  return env.GATE_CALL_REALTOR_BUYER_BOOKING === 'true';
}
// GATE_CALL_REALTOR_BUYER_BOOKING reader, on its own line so gate PRs never conflict.
module.exports.callRealtorBuyerBookingLive = callRealtorBuyerBookingLive;

// GATE_CALL_SCREEN_VOICE_KEY read at CALL time (owner 2026-12-14, DARK by default).
// Strict 'true'. Upgrades pre-connect screen to hands-free "Press 1 or Say Hello"
// (single <Gather input="dtmf speech"> after opening + FL §934.03 disclosure; Gather #2
// stays $0 DTMF-only; requires GATE_CALL_PRECONNECT_SCREEN). Est. ~$1.95/mo. Kill = unset.
function callScreenVoiceKeyLive(env = process.env) {
  return env.GATE_CALL_SCREEN_VOICE_KEY === 'true';
}
// GATE_CALL_SCREEN_VOICE_KEY reader, on its own line so gate PRs never conflict.
module.exports.callScreenVoiceKeyLive = callScreenVoiceKeyLive;

// GATE_ESTIMATE_REPLY_AUTO_CLOSE read at CALL time (owner 2026-12-14 "BUILD SHAWDOWN", DARK by default).
// Strict 'true'. Enables auto-closing residential estimates on strict-authenticated, short (<=40w),
// unambiguous email replies to the final close-out email (`estimate.engage_expiring`) with zero
// customer comms and zero refunds. Off = shadow mode (logs "would close" digest entries only).
// $0/mo spend. Kill = unset.
function estimateReplyAutoCloseLive(env = process.env) {
  return env.GATE_ESTIMATE_REPLY_AUTO_CLOSE === 'true';
}
// GATE_ESTIMATE_REPLY_AUTO_CLOSE reader, on its own line so gate PRs never conflict.
module.exports.estimateReplyAutoCloseLive = estimateReplyAutoCloseLive;

// GATE_COLD_TEXT_AUTO_REPLY read at CALL time (owner 2026-12-14 "do auto text", DARK by default).
// Strict 'true'. Sends one 1-segment GSM-7 auto-reply asking for name and street address (plus
// wavespestcontrol.com/quote link only when the texter asked for a quote/price) to verified clean
// residential/commercial service inquiries from unknown US/NANP non-toll-free senders on non-spoke
// Waves lines (all 16 spoke domains, AI chat, tech, and internal lines excluded; daily cap 5/ET day;
// thread stays unread/needs-reply). Est. spend ~$0.06/mo Twilio SMS. Owner-flip only. Kill = unset.
function coldTextAutoReplyLive(env = process.env) {
  return env.GATE_COLD_TEXT_AUTO_REPLY === 'true';
}
// GATE_COLD_TEXT_AUTO_REPLY reader, on its own line so gate PRs never conflict.
module.exports.coldTextAutoReplyLive = coldTextAutoReplyLive;

// GATE_LEAD_CALL_FALLBACK read at CALL time (owner 2026-12-14 "ok do your rec", DARK by default).
// Strict 'true'. Routes bare CALL replies Mon-Fri 8 AM-5 PM ET to Virginia first (18 s timeout),
// cascades to Adam on no-answer, and sends one 1-segment GSM-7 fallback text if final ring misses
// (8 AM-8 PM ET, <=3 automated outbound texts/phone/24h). Est. ~$0.10-$0.20/mo. Kill = unset.
function leadCallFallbackLive(env = process.env) {
  return env.GATE_LEAD_CALL_FALLBACK === 'true';
}
// GATE_LEAD_CALL_FALLBACK reader, on its own line so gate PRs never conflict.
module.exports.leadCallFallbackLive = leadCallFallbackLive;

// GATE_SMS_HOUSEHOLD_AUTO_LINK read at CALL time (owner 2026-12-14, DARK by default).
// Values: 'shadow' (log deterministic name+address matches only, 0 customer writes),
// 'true' (store unconfirmed link in server-owned service_preferences.auto_linked_sms_contacts
// only — never touches service_contact*_phone until staff confirm), or unset/'false' (off). $0/mo. Kill = unset.
function smsHouseholdAutoLinkMode(env = process.env) {
  const raw = String(env.GATE_SMS_HOUSEHOLD_AUTO_LINK || '').trim().toLowerCase();
  if (raw === 'true' || raw === 'shadow') return raw;
  return 'off';
}
function smsHouseholdAutoLinkLive(env = process.env) {
  return smsHouseholdAutoLinkMode(env) === 'true';
}
function smsHouseholdAutoLinkShadow(env = process.env) {
  return smsHouseholdAutoLinkMode(env) === 'shadow';
}
// GATE_SMS_HOUSEHOLD_AUTO_LINK readers, on their own lines so gate PRs never conflict.
module.exports.smsHouseholdAutoLinkMode = smsHouseholdAutoLinkMode;
module.exports.smsHouseholdAutoLinkLive = smsHouseholdAutoLinkLive;
module.exports.smsHouseholdAutoLinkShadow = smsHouseholdAutoLinkShadow;

// GATE_ESTIMATE_CONVERT_ONSITE_ASSESSMENT read at CALL time (owner 2026-12-14 "build now", DARK by default).
// Strict 'true'. Enables the default-OFF "Offer to treat today as Visit 1" toggle on single-service quotes
// while the tech is actively on_site (arrived_at set) on a free Waves Assessment today (30-min live window,
// pauses assessment-estimate-closeout.js, auto-expires when tech taps en_route on another stop). On customer
// opt-in (un-preselected button + same-day charge notice), closes the free assessment quietly and creates a
// fresh paid Visit 1 already on_site via createScheduledService (zero extra booking/reminder/arrival texts;
// Oct 21 protection on future/unarmed/multi-service assessments stays literal). $0/mo. Kill = unset.
function estimateConvertOnsiteAssessmentLive(env = process.env) {
  return env.GATE_ESTIMATE_CONVERT_ONSITE_ASSESSMENT === 'true';
}
// GATE_ESTIMATE_CONVERT_ONSITE_ASSESSMENT reader, on its own line so gate PRs never conflict.
module.exports.estimateConvertOnsiteAssessmentLive = estimateConvertOnsiteAssessmentLive;

// GATE_PAYMENT_DECLINE_DIAGNOSIS read at CALL time (owner 2026-12-15 "ok go" / "do your picks", DARK by default).
// When true: enables deterministic Class A/B decline diagnosis copy in payment-status-contract and
// SPF/DKIM-verified email draft facts; Class C stays byte-identical to Class B + admin bell;
// insufficient_funds stays staff-reply-only. Unset/'false' = byte-identical legacy. $0/mo. Kill = unset.
function paymentDeclineDiagnosisLive(env = process.env) {
  return String(env.GATE_PAYMENT_DECLINE_DIAGNOSIS || '').trim().toLowerCase() === 'true';
}
// GATE_PAYMENT_DECLINE_DIAGNOSIS reader, on its own line so gate PRs never conflict.
module.exports.paymentDeclineDiagnosisLive = paymentDeclineDiagnosisLive;

// GATE_CUSTOMER_GPS_VISIT_TIMES read at CALL time (owner 2026-12-15 "gps when matching", DARK by default).
// Strict 'true'. States technician arrival and departure clock times ONLY when Bouncie GPS and the visit
// record agree within tolerance; mismatch falls back to "checking with the tech" + raises a deduped Schedule
// admin alert; never exposes coordinates, IMEIs, live truck position, or other stops. $0/mo. Kill = unset.
function customerGpsVisitTimesLive(env = process.env) {
  return env.GATE_CUSTOMER_GPS_VISIT_TIMES === 'true';
}
// GATE_CUSTOMER_GPS_VISIT_TIMES reader, on its own line so gate PRs never conflict.
module.exports.customerGpsVisitTimesLive = customerGpsVisitTimesLive;

// GATE_CHECK_DEPOSIT_RECEIPTS read at CALL time (owner 2026-12-15 "do your picks", DARK by default).
// Values: 'shadow' (log matched check deposits only, 0 customer receipts), 'true' (enqueue paid
// self-pay invoice receipts via receipt-delivery-queue when a recorded check matches a posted
// Capital One Mobile Deposit in Plaid), or unset/'false' (off). Est. ~$0.07-$0.13/mo SMS.
// Owner-flip only. Kill = unset.
function checkDepositReceiptsMode(env = process.env) {
  const raw = String(env.GATE_CHECK_DEPOSIT_RECEIPTS || '').trim().toLowerCase();
  if (raw === 'true' || raw === 'shadow') return raw;
  return 'off';
}
function checkDepositReceiptsLive(env = process.env) {
  return checkDepositReceiptsMode(env) === 'true';
}
function checkDepositReceiptsShadow(env = process.env) {
  return checkDepositReceiptsMode(env) === 'shadow';
}
// GATE_CHECK_DEPOSIT_RECEIPTS readers, on their own lines so gate PRs never conflict.
module.exports.checkDepositReceiptsMode = checkDepositReceiptsMode;
module.exports.checkDepositReceiptsLive = checkDepositReceiptsLive;
module.exports.checkDepositReceiptsShadow = checkDepositReceiptsShadow;

// GATE_CALL_CRM_ADDRESS_LINK read at CALL time (owner 2026-12-15 "fix the code first", DARK by default).
// Values: 'shadow' (resolve stated street addresses across customers + active customer_properties and log
// link decisions only, 0 DB writes), 'true' (link qualifying unknown-caller calls and store the pending
// contact ONLY in server-owned service_preferences.auto_linked_sms_contacts with source 'call_crm_address_link'
// — never writes service_contact*_phone/name/email or secondary_phone, never backfills customer email/phone,
// never mutates extracted address fields, never sends unconsented SMS/email), or unset/'false' (off). $0/mo. Kill = unset.
function callCrmAddressLinkMode(env = process.env) {
  const raw = String(env.GATE_CALL_CRM_ADDRESS_LINK || '').trim().toLowerCase();
  if (raw === 'true' || raw === 'shadow') return raw;
  return 'off';
}
function callCrmAddressLinkLive(env = process.env) {
  return callCrmAddressLinkMode(env) === 'true';
}
function callCrmAddressLinkShadow(env = process.env) {
  return callCrmAddressLinkMode(env) === 'shadow';
}
// GATE_CALL_CRM_ADDRESS_LINK readers, on their own lines so gate PRs never conflict.
module.exports.callCrmAddressLinkMode = callCrmAddressLinkMode;
module.exports.callCrmAddressLinkLive = callCrmAddressLinkLive;
module.exports.callCrmAddressLinkShadow = callCrmAddressLinkShadow;

// GATE_CUSTOMER_DOC_UPLOAD_EMAIL read at CALL time (owner 2026-12-15 "EMAIL TOO", DARK by default).
// Strict 'true'. Enables the admin-only manual email endpoint POST /api/admin/customers/:customerId/documents/:docId/email
// for already-uploaded customer_documents rows (backend API PR 1; Customer 360 UI ships in follow-up PR 2; uploads stay
// silent; excludes wdo_inspection, service_report, and invoice; requires expectedEmail match under customer-comms + email
// locks, fail-closed suppression check, and atomic send-once claim). $0/mo on existing SendGrid plan. Owner-flip only
// after inspecting one sample email. Kill = unset.
function customerDocUploadEmailLive(env = process.env) {
  return env.GATE_CUSTOMER_DOC_UPLOAD_EMAIL === 'true';
}
// GATE_CUSTOMER_DOC_UPLOAD_EMAIL reader, on its own line so gate PRs never conflict.
module.exports.customerDocUploadEmailLive = customerDocUploadEmailLive;

// GATE_OUTLINE_REUSE read at CALL time (owner 2026-12-15 "PACK, MAKE THEM ALL OPTIONAL FOR NOW", DARK by default).
// Strict 'true'. On (with GATE_TREATMENT_ZONE_MAP on), optionally freezes a property's prior hand-saved
// same-service outline onto a future completed visit with confirmed exterior treatment (unless the tech
// draws a fresh trace or taps "Skip this visit"). Never backfills old reports at read time; never crosses
// service families or moved properties; never carries interior wash. $0/mo (reuses S3 snapshot). Kill = unset.
function outlineReuseLive(env = process.env) {
  return env.GATE_OUTLINE_REUSE === 'true';
}
// GATE_OUTLINE_REUSE reader, on its own line so gate PRs never conflict.
module.exports.outlineReuseLive = outlineReuseLive;

// GATE_CARD_ASK_RETURNING_ONETIME read at CALL time (owner 2026-12-15 "ok do your piocks", DARK by default).
// Modes: 'off' | 'shadow' | 'live'. Requires GATE_CARD_ASK_RETURNING_ONETIME_SINCE (valid ISO timestamp
// with offset) so flip day never blasts pre-flip backlog. Admits returning self-pay cardless customers
// on priced one-time bookings only (30-day per-customer cooldown, fail-closed on card/plan lookup errors).
// Off = byte-identical July 30 first-timer-only card ask. Kill = unset.
function cardAskReturningOneTimeMode(env = process.env) {
  const value = String(env.GATE_CARD_ASK_RETURNING_ONETIME || '').trim().toLowerCase();
  return value === 'shadow' || value === 'live' ? value : 'off';
}
function cardAskReturningOneTimeEnabled(env = process.env) {
  return cardAskReturningOneTimeMode(env) !== 'off';
}
function cardAskReturningOneTimeLive(env = process.env) {
  return cardAskReturningOneTimeMode(env) === 'live';
}
function cardAskReturningOneTimeSinceDate(env = process.env) {
  const raw = String(env.GATE_CARD_ASK_RETURNING_ONETIME_SINCE || '').trim();
  if (!STRICT_ISO_WITH_OFFSET_RE.test(raw)) return null;
  const parsed = new Date(raw);
  if (!Number.isFinite(parsed.getTime())) return null;
  const [y, m, d] = raw.slice(0, 10).split('-').map(Number);
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() + 1 !== m || check.getUTCDate() !== d) return null;
  return parsed;
}
// GATE_CARD_ASK_RETURNING_ONETIME readers, on their own lines so gate PRs never conflict.
module.exports.cardAskReturningOneTimeMode = cardAskReturningOneTimeMode;
module.exports.cardAskReturningOneTimeEnabled = cardAskReturningOneTimeEnabled;
module.exports.cardAskReturningOneTimeLive = cardAskReturningOneTimeLive;
module.exports.cardAskReturningOneTimeSinceDate = cardAskReturningOneTimeSinceDate;

// GATE_EXCLUSION_PRICING_V2 read at CALL time (owner 2026-12-15 "ok go", DARK by default).
// Strict 'true'. Raises whole-home exclusion minimums ($795/$1,095/$1,495/$1,995), sets eligible roof/high
// two-story and tile multipliers to 1.50x/1.50x, credits the $75 rodent inspection on whole-home exclusions,
// defaults new exclusion quotes to whole-home first, and replaces 7%-10% rodent exclusion bundle cuts with
// that credit. Saved quotes keep their quote-time terms via stamped exclusionPricingV2. $0/mo. Owner-flip only. Kill = unset.
function exclusionPricingV2Live(env = process.env) {
  return env.GATE_EXCLUSION_PRICING_V2 === 'true';
}
// GATE_EXCLUSION_PRICING_V2 reader, on its own line so gate PRs never conflict.
module.exports.exclusionPricingV2Live = exclusionPricingV2Live;

// GATE_AD_PAID_CLICKS read at CALL time (owner 2026-12-17 "build both, use fable and astra as advisors", DARK by default).
// Strict 'true'. Enables POST /api/public/visit-check to log GCLID-only paid Google Ads clicks (gclid, ip, truncated UA,
// webdriver flag) for 60 days on wavespestcontrol.com to surface repeat-IP click-fraud evidence in Ad Health.
// Named kill-switch risk: public write endpoint retaining visitor IPs; off = generic unknown-route 404 before limiter/parser.
// The 60-day retention purge always runs regardless of gate state. $0/mo. Kill = unset.
function adPaidClicksLive(env = process.env) {
  return env.GATE_AD_PAID_CLICKS === 'true';
}
// GATE_AD_PAID_CLICKS reader, on its own line so gate PRs never conflict.
module.exports.adPaidClicksLive = adPaidClicksLive;

// GATE_RECURRING_BIRTH_CORRIDOR read at CALL time (owner 2026-12-17 "do both phases" / "build our own", DARK by default).
// Modes: 'off' | 'shadow'. Read-only 12-month multi-cycle birth-time corridor scorer shadow pass when new recurring series
// seed (zero seeded-date mutations, zero customer comms, $0/mo). Any value other than 'shadow' reads as 'off'. Kill = unset.
function recurringBirthCorridorMode(env = process.env) {
  return String(env.GATE_RECURRING_BIRTH_CORRIDOR || '').trim().toLowerCase() === 'shadow' ? 'shadow' : 'off';
}
// GATE_RECURRING_BIRTH_CORRIDOR reader, on its own line so gate PRs never conflict.
module.exports.recurringBirthCorridorMode = recurringBirthCorridorMode;

// GATE_AUTO_DISPATCH_MULTIDAY_SOLVER read at CALL time (owner 2026-12-17 "do both phases" / "build our own", DARK by default).
// Modes: 'off' | 'shadow'. Read-only pure-Node multi-day group route optimizer shadow soak after 4:40 AM day re-plan
// (zero DB writes, zero customer comms, $0/mo). Any value other than 'shadow' reads as 'off'. Kill = unset.
function autoDispatchMultidaySolverMode(env = process.env) {
  return String(env.GATE_AUTO_DISPATCH_MULTIDAY_SOLVER || '').trim().toLowerCase() === 'shadow' ? 'shadow' : 'off';
}
// GATE_AUTO_DISPATCH_MULTIDAY_SOLVER reader, on its own line so gate PRs never conflict.
module.exports.autoDispatchMultidaySolverMode = autoDispatchMultidaySolverMode;

// GATE_REMINDER_24H_ALWAYS_EMAIL read at CALL time (owner 2026-12-18 "ok go", DARK by default).
// Strict 'true'. Promotes the default 24-hour appointment reminder channel from 'sms' to 'both'
// (Text + Email) when a deliverable email is on file and the customer has not explicitly opted out.
// $0/mo within existing SendGrid plan. Owner-flip only (customer comms). Kill = unset.
function reminder24hAlwaysEmailLive(env = process.env) {
  return env.GATE_REMINDER_24H_ALWAYS_EMAIL === 'true';
}
// GATE_REMINDER_24H_ALWAYS_EMAIL reader, on its own line so gate PRs never conflict.
module.exports.reminder24hAlwaysEmailLive = reminder24hAlwaysEmailLive;

// GATE_SAME_DAY_REMINDER_DIGEST read at CALL time (owner 2026-12-18 "combine only their 72-hour and 24-hour reminders
// into one list., for multi services at one address too", DARK by default).
// Strict 'true'. Combines 2+ eligible SMS-channel 72h or 24h appointment reminders for the same customer_id on the
// same ET day (multi-home landlords and same-home multi-service visits at different times/techs) into one plain-text
// GSM-7 list; En Route and On Site stay untouched. Never merges across customer accounts. $0/mo. Owner-flip only. Kill = unset.
function sameDayReminderDigestLive(env = process.env) {
  return env.GATE_SAME_DAY_REMINDER_DIGEST === 'true';
}
// GATE_SAME_DAY_REMINDER_DIGEST reader, on its own line so gate PRs never conflict.
module.exports.sameDayReminderDigestLive = sameDayReminderDigestLive;
