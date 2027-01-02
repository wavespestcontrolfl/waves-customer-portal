# Admin notifications: the rule

Owner ruling 2026-09-30. Applies to every notification an admin sees: the bell, push,
the dashboard Action Inbox, page banners, and the Agents Activity feed. It is written for
two readers: the owner, who reads the copy, and a Claude session, which reads the
structured fields and acts on them.

If you are adding or changing an admin notification, this page is the contract. Raise it
through `composeAdminAlert` (`server/services/admin-alert-compose.js`), never with a
hand-written title and body.

## 1. Two kinds, two surfaces

- **An event** is something that just happened and needs a person or Claude: a customer
  texted, a card declined, a visit completed unpriced, a check found a new exception.
  An event rings the bell once per episode.
- **A standing condition** is a state that persists: 25 drafts unsent, 63 hygiene
  exceptions, 7 callbacks due today. A standing condition never rings. It is a count in
  the dashboard Action Inbox (`server/services/dashboard-alerts.js`) and on the page where
  the work happens, and it clears itself at zero. It may ring once when it first appears
  or when a new member joins (`count` / `newCount` / `itemKeys`, ring only on change).
- **One exception: self-clearing work** (owner 2026-12-24, when the Alerts page was retired: "everything's going to admin
  notifications", and each must "have a way to trigger that they're done"). A named record that waits for a person rings
  one bell of its own and closes it when the record is settled. See "Self-clearing bells" in section 4.

Test before you add a bell: can someone do something about this now, is it new, and would
they miss it if it were only a count on a page? If any answer is no, it is not a bell.

## 2. The eight parts

| Part | Limit | Rule |
|---|---|---|
| **Area** | one of nine | Comms, Schedule, Billing, Estimates, Leads, Customers, Inventory, Content, System. |
| **Headline** | 60 chars | `<Area> — <what to do>`. Verb-led and self-contained: it reads correctly with nothing else visible. No `ACT:` / `FIX:` / `[Review]` prefix. |
| **Why** | 110 chars, one sentence | The fact that makes it worth doing now: who, how much, how old. |
| **Severity** | `needs-you` / `broken` / `fyi` | `needs-you`: a person decides or acts; rings the bell. `broken`: something of ours failed; goes to the Activity feed, not the bell. `fyi`: never rings and writes no row. |
| **Link** | one | Opens the record where the fix is made, not a list page, whenever a record id is known. Never the Activity feed for a `needs-you` row. |
| **Subject** | `{type, id}` | What the row is about: `customer`, `visit`, `invoice`, `estimate`, `lead`, `call`, `check`, `equipment` (a truck or a tool). One open row per subject per class. |
| **Done-when** | a named predicate | The condition that clears it, e.g. `invoice_sent`, `visit_priced`, `promise_fulfilled`, `count_zero`. The emitter that raises a row owns clearing it. |
| **Who** | `person` / `claude` / `either` | Who may resolve it. See section 5. |

Examples:

| Headline | Why |
|---|---|
| Billing — charge 5 invoices with a card on file | $1,254 never charged; the oldest is 41 days old. |
| Schedule — book Diane Dizon's wasp removal | She confirmed Sat Oct 4 at 11:00 on a call; nothing is on the calendar. |
| Comms — call Mona Refay back | Promised on a 3:22 PM call; an hour has passed with no contact. |
| System — Venice review sync silent 3 days | No new reviews fetched since Sat; Google shows 2. |

**Say who and what** (owner audit 2026-10-01). A bell is read before anything is opened, so
the customer's name (or the sender's) belongs in the headline and the words behind the alert
belong in the why: a text, an email, a promise we made, the failed amount, the visit date.
"Comms — send Albert Clark the estimate" with "“Swarming termites mobile home tenting free
estimate” (Sep 29) — no estimate sent yet." works; "An SMS request needs follow-up" does not.
Quote the customer, redacted the way every bell body is (`redactSensitiveText`, so a phone
number or street address is masked), cut to the 110 characters at a word, and keep the whole
quote in `detail`. One exception: the SMS reader's review bell ("Comms — check <name>'s text
note") never stores the text, because a text can hold a code or a word that opens a door and no
screen catches every form; the bell list reads it from the text itself while it serves the list
(`withTextNoteSources` in `server/services/sms-operational-actions.js`, admin role only, masked
the same way) and the bell shows it in quotes as `source_text`. The phone-yes card bell (`server/services/call-phone-yes-bell.js`)
never stores the caller's words either, for the same reason (a spoken turn can hold a gate code or a card number); the card in
Triage shows them. `server/services/admin-alert-names.js` has the helpers (`fitAction` keeps a
long name inside the 60-character headline; `whyWithQuote` budgets the quote; `nameOnFileForPhone` names the
person behind a number with no customer link: the customer records on it, then estimates, then leads, only when
they agree on one person. The promise chaser, a text to a website line and a voicemail use it; owner 2026-10-21 and
2026-11-04, "it should be the name of the person rather than just the number, if possible, if we have it on file"). Where an
alert is about a visit or an invoice, the link opens that visit or invoice, not a list page.

**An alert says who in its own words** (owner 2027-01-01): the customer's name, else the caller's last four digits. Use `admin-alert-names.js`
(`lookupCustomerName`, `nameOnFileForPhone`, `fitAction`); a number two people share names neither.
Pass a name through `safeName` first: the rule refuses "J. Fixture" as two sentences, and a refused alert is never written.

**The bell names the customer** (admin logins only). Many rows still never name the customer (an older raw emitter, an ops check):
- The bell list serves the customer a row is about (`customer: { id, name }`), read by
  `server/services/admin-alert-customer.js` from the record behind it: a customer id (subject, top level,
  trigger payload, SMS thread, a customer page link), else the visit, estimate, invoice, lead or call it names,
  in one query per table for the page. An estimate or lead with no customer keeps its own name. The bell shows
  "Customer: Name" under the title unless the title already carries the whole name. For an admin login the bell
  list always gets this line (owner 2026-11-05): the name read (a database read, no AI call) adds `customer`
  to each row, and the card shows the whole text. Only the bell list gets names; the done list does not.

### A ninth part: Buttons (optional; owner 2026-10-29)

A row may carry up to three buttons, so a person can act from the bell without opening the page.
The owner's rules ("ok go" on the plan, Oct 29):

1. A button does only what a button on the linked page already does, through the same server
   step and the same checks.
2. The server reads the record again at the tap. It never trusts the row's words.
3. No button texts or emails a customer, moves money or flips a gate, unless the owner rules so
   for that kind of notification. A kind whose step can do one of those holds the button back in
   those cases, and the page does it instead.
4. The server sets a row's buttons when it raises the row. The phone or browser cannot add one:
   a tap names a button the row carries, and nothing else runs.
5. A tap records who pressed what and when (`metadata.buttonTaps`, one entry per tap), and
   closes the row. One tap runs at a time: it claims the row in one conditional write against the
   version the bell served, so a second tap at the same moment, or after, does nothing. The one
   exception is **Call** (kind `call_back` below): a call can ring out, so its step answers
   `keepOpen`, the row stays open (the bell reads its list again for the new version), and the row
   closes by its own done-when, its close button or Done. A later tap calls again, as the page's own
   button would.

How: `buttons: { kind, items: [{ id, label, prompt?, args? }] }` in the spec, kept as
`metadata.buttons`. `kind` names a handler in `server/services/admin-alert-buttons.js` (`KINDS`).
`id` is a slug; `label` is at most 32 characters; `prompt` is one sentence of at most 110 characters
that the bell asks before it sends (give one to any step the bell cannot undo); `args` holds up to
four short strings or numbers that the handler checks again at the tap. `composeAdminAlert` checks
the shape and the section 3 tokens in labels and prompts. The bell list serves a row's buttons as
`actions` (`{ id, label, prompt }`) to the admin role only, on open rows, while the kind's gate is
on. A kind whose buttons depend on the record as it stands now gives its handler `visibleItems(rows)`:
one read for that kind's rows on the page, answering which stored buttons each row serves (a row it
leaves out serves none; a failed read serves none of that kind). The tap still checks again. A tap is `POST /api/admin/notifications/:id/actions/:actionId` with the row's `version` (the
Done fence). A changed row, a second tap or a refusal by the step answers 409 with a short message,
and the bell reloads its list.

**Text** is not one of those buttons (owner 2026-12-24, the approved notifications design). The bell list marks a row
`text: 'draft'` when `server/services/alert-text-draft.js` has words for its kind. `POST /:id/text-draft` answers
`{ to, customerId, body }` and sends nothing; a person reads it, changes it if they like, and their own Send goes through
`POST /api/admin/communications/sms` with that route's checks. `text: 'estimate'` is an estimate never sent: it uses the
estimate's own preview and send. The record is read again when the words are asked for: one already settled (paid,
accepted, visited) gets no text, an overdue bill needs an open balance, and an accepted estimate with its first visit
booked is not asked for a day.

Kinds today:
- `referral_inbound` (`server/services/referral-inbound-bell.js`): the
  row for a card in Referrals → Queue, with **Confirm <referrer>** and **Not a referral**, the
  Queue's own `confirmInboundReferral` and `dismissInboundReferral`. Confirm is offered only for one
  sure referrer (the link code's owner, or the one customer whose first and last name match the name
  the caller gave), only while the program pays rewards at the first visit, only before the
  friend's first plan visit, and only when it is not the referrer's 3rd, 5th or 10th referral. Then
  the tap sends nothing and moves no money: the $25 credits and the referrer's 9:00 AM email follow
  the first plan visit. The confirm step itself (`deferredOnly`) checks each of these again under its
  locks and saves nothing when one fails. Any other case is answered in the Queue.
- `referral_joined` (`server/services/referral-joined-bell.js`, always on; owner 2026-12-28): the row for a friend
  a member gave us ahead of time (an open referral) who is now on a plan, matched by phone, with **Confirm <referrer>**:
  the Queue's own Convert with `deferredOnly`. Offered only for one open referral, only while rewards wait for a plan
  visit, and not when it earns the referrer a milestone. The tap sends nothing and moves no money: the credits follow
  the next completed plan visit. The row closes when the referral is answered anywhere (the 15-minute sweep).
- `close_note` (`server/services/admin-alert-buttons.js`): close-only
  buttons. **Handled** on a customer's texts (the `sms_reply` thread row), **Called back** on a
  text call-back follow-up (an `sms_operational_followup` row for a call-back promise; other
  promise kinds and email follow-ups get no button) and on a missed call (`customer_missed_call`). The step is the bell's own
  Done with the button's label as the note, fenced on the version the tap claimed (a new message
  that rewrote the row meanwhile is never closed unseen), and it settles a text follow-up the row
  speaks for, as Done does. It sends no reply and places no call. A follow-up row that is no longer
  call-back only writes `buttons: null`, so a refresh drops the old button. The emitters set the button when they raise the
  row (`closeNoteButtons`), so rows raised before the change carry none.
- `bid_decision` (`server/services/bid-desk/alert-buttons.js`, always on;
  owner 2026-10-29): **No bid** and **Bid** on a new bid invite's row (`bid-desk:new:<bid>`). Both
  are stored at raise; `visibleItems` serves No bid while the bid is still new, and Bid only once
  its due date is confirmed on the Bid desk (a bid still new is reminded on no other date). A tap is the Bid
  desk's own save step (`saveBidUpdate` in `server/routes/admin-bid-desk.js`, behind the page's Save
  decision) with the same checks again under its row lock: still new, and a confirmed date for Bid.
  It sends nothing to a buyer or customer and moves no money.
- `customer_duplicate` (`server/services/duplicate-alert-buttons.js`, always on; owner 2026-12-24 "ok go ahead"):
  **Merge**, **Tie to home** and **Not a duplicate** on an alert about two customer records. Each is the Duplicates
  page's own step, checked again at the tap; none texts, emails or bills anyone. Merge asks first, by name, and says it
  cannot be undone with one tap. It is left off when the page must decide something: two Stripe profiles, two addresses,
  or two people. A tap refuses, and sends the person to the page, when the merge would clear a permission to text. Tie to
  home saves the role "Other"; the customer page changes it.
- `call_back` (`server/services/alert-call-button.js`, always on — gate removed 2026-12-01; owner 2026-11-02 +
  2026-12-04 `"fast path"`): **Call** on a row about one caller or single customer/lead. The owner's ruling for
  this kind under rule 3: a tap places a call, and only after the owner presses 1 on their own phone does it ring
  the customer. The row names one record in `args`: its call (`callLogId`, or `callSid` for an urgent Sandy caller
  or single-call estimator alert) on a missed call, a voicemail, a promise chaser, a repeat caller, a Sandy
  hand-off, a single-customer overdue callback promise (`call-commitments-watchdog.js`, never multi-customer
  summaries), and a single-lead estimator alert (`estimator-engine/index.js`); its lead (`leadId`) on a new-lead
  or estimator alert; its customer (`customerId`) on a web form whose lead row failed, a landline, a lead's
  call-back bells, a text call-back follow-up, a stuck-booking estimate (`estimate-stuck-alert.js`), a hot
  multi-view estimate (`estimate-hot-view-alert.js`), a termite/high-value quote rescue alert
  (`termite-quote-rescue-alerts.js`), or a single-customer unquoted assessment alarm
  (`assessment-unquoted-alarm.js`, cleared on refresh if a second customer joins); or an inbound text (`smsSid`)
  on customer text alerts (`sms_reply`, dialing the exact number that texted with fallback to `customerId`) and
  unknown-sender new-lead texts. The tap reads that record again and runs the handler behind
  `POST /api/admin/communications/call` in-process (`placeCallFromAlert`) with the body the linked page's own
  button sends. The step's own refusal (a callback already ringing) is shown as it reads. The row stays open
  (rule 5). A row that had a close button keeps it after Call (**Called back** on a missed call and a text
  call-back follow-up, **Handled** on customer texts); that button is the `close_note` step itself and both Call
  and the close button are always served (`visibleItems`). Admin customer text rows (`inbound_sms`) also show a
  primary **Reply →** button (`NotificationBell.jsx`) that jumps straight to `/admin/communications?...&focus=reply`
  and focuses the reply composer (`CommunicationsPageV2.jsx`). Every server button tap (`admin-alert-buttons.js`
  `finishTap`) and client-only bell button tap (`POST /api/admin/notifications/:id/button-tap` for `reply_open` /
  `voicemail_listen`, admin-only) writes a zero-PII `audit_log` row (`notification.bell_button.tapped`) so real
  tap volume can be measured.
  **On the phone push** (owner 2026-11-02, "A Call button on the phone push notification itself"):
  a registry alert whose row carries Call pushes to admin-role logins with `apnsCategory: 'WAVES_CALL'`
  (APNs `aps.category`) and `callAction: '<row id>.<version>'` (`pushCallAction`, the version the bell
  serves right after the write). The Waves Admin iPhone app (1.8 and later) registers that category
  with a **Call** action, shown when the notification is pressed or pulled down. The action hands
  `<row id>.<version>` to the open staff page as a cancelable `wavesadmin:alertcall` window event, or,
  with no page to take it, loads `/admin/dashboard?alertCall=<row id>.<version>` (`/admin` redirects and
  drops the query); either way the bell runs that
  row's Call through `POST /api/admin/notifications/:id/actions/call` with that version (only inside
  the app, once the staff session is verified; the address loses the param first). The answer waits outside
  the bell for whichever bell is on screen when it lands, so a bell the layout or a route change mounts again
  still shows it. A row that changed since the push answers 409 and the bell shows its list. Alerts raised through `raiseAdminAlert` ring the bell only and send no push.
- A lasting request in a text or an email saves itself and rings nothing (`server/services/message-note-save.js`; owner
  2027-01-01): special instructions, access, pet and parking notes get the customer's words as a new `[text <date>]` or
  `[email <date>]` line, also when it is unclear whether it lasts. It saves only from the customer's main phone (an email:
  an address on exactly one customer), for a customer with one home, and never with one-visit words. What it holds back
  rings the bell below.
- `text_note` (`server/services/sms-text-note-buttons.js`; owner 2026-11-02
  "C"): **Save to profile** and **One visit only** on the SMS reader's review bell ("Comms — check
  <name>'s text note", `sms-property-instructions:<sms>`) and the email reader's ("email note",
  `email-property-instructions:<email>`). Both are stored at raise; `visibleItems`
  serves Save only while it would write something. Save re-reads the held-back facts of the bell's
  source text (`bellExceptions`, the set the bell rang for) and writes each through the SMS lane's
  shared compare-and-set writer (`data-hygiene/property-preferences.js`) under the
  `property-preferences` lock: a long-text note (special instructions, access, pet, parking and the two
  irrigation notes) gets the text as a new `[text <date>]` line, and any other field (the four codes,
  the controller location, the contact preference) is filled only while it is empty, so a value on
  file is never overwritten. The profile row is the customer's, so Save writes only for a customer
  with exactly one active property, read at the tap, and only facts that name no property or that one;
  a fact the reader could not pin to one value or topic, or a "no" / "not sure" pet or irrigation report
  it held for a person to read, is left for the profile too. Save follows the reader's own rules: it is off
  while `GATE_SMS_OPERATIONAL_ACTIONS` is off or for a text from before `GATE_SMS_OPERATIONAL_ACTIONS_SINCE`,
  it refuses while a later text's suggestion for the same field waits in Data hygiene, and it retires only
  suggestions from this text or older ones. Each write is audited as
  `sms.property_preference.updated` (field names only), and the bell closes on the version the tap
  claimed; a bell that changed rolls the write back. One visit only is the bell's own Done, fenced the
  same way. Neither sends anything to a customer.
- `negative_keyword` (`server/services/ads/negative-keyword-buttons.js`, `GATE_ADS_NEGATIVES`; owner plan A,
  2026-11-02): **Add** and **Decline** on one ads-advisor word's row (`ads-negative:<id>`, area Leads, category
  `system`, link `/admin/ppc?tab=advisor&negative=<id>`). Both are stored at raise; `visibleItems` serves them only
  while the word is still pending on the Ads page. A tap is the Ads page's own decide step
  (`decideSuggestion` in `server/services/ads/negative-keyword-actions.js`, the route
  `POST /api/admin/ads/negatives/:id/decide`) with its checks again under the row lock: the campaign is still a linked
  Google Ads campaign, the word is not a brand, service or city word, and no search with it brought a conversion in
  90 days. Add writes a phrase-match negative to Google Ads; Decline only records the answer. Each outcome that leaves
  the word not pending closes the row. A Google error leaves the row open to try again. At most 3 new rows a day
  (Eastern); the rest wait on the Ads page and ring on later days, oldest first, and a backlog is never a bell row.
  The owner's own word list sends no bell. It sends nothing to a customer and moves no money; it changes where the ad
  can show, and **Undo** is on the Ads page.
- `setup_fee_bill` (`server/services/setup-fee-bill-button.js`, `GATE_SETUP_FEE_BILL_BUTTON`, #8474): **Bill and send** on the
  "Completed first visit needs manual billing" row. It makes the invoice and texts it to the customer. The row stays open for the
  invoice check to close.
- `visit_hold_suggestion` (`server/services/visit-hold-suggestions.js`, `GATE_VISIT_HOLD`, #8975): **Put on hold** and **Not now**
  when a customer said on a call or by text that they will get back to us.
- `integrity_tier_badge` (`server/services/account-integrity-tier-button.js`, `GATE_INTEGRITY_PROPOSAL_BUTTONS`, #9102): corrects a
  customer's plan tier label. It changes no price or invoice and sends nothing.
- `estimate_draft_send` (`server/services/estimate-draft-send-button.js`, #9411): **Approve & send** on an estimate draft with nothing
  left to check. It sends the estimate to the customer. The row stays open when one of two sends did not confirm.
- A `call_back` row about a call can also carry **Save phone** (adds the caller's number to the customer as a contact with no
  permission to text) or **Junk** (that number goes to voicemail without ringing for 90 days) (#9367).

**Listen on a voicemail** (owner 2026-11-04: "for voicemails, can we have a button where we can click on the
voicemail and listen to it within the admin section"). A voicemail row (`customer_voicemail_callback`; not the AI-call
callback, `reason` `sandy_provider_failure`, raised before any recording exists) shows **Listen** above its buttons, for
the admin role. One tap loads the recording of the call the row names (`payload.callLogId`) through the admin-only audio
proxy the Calls tab uses (`GET /api/admin/call-recordings/audio/:id`) and plays it in the bell
(`AuthenticatedCallAudio` with `playOnLoad`). It is not a button kind: it runs no server step, changes nothing on the
row and never opens it; the row closes by its own done-when as before.

**Text on a customer's text** (owner 2026-12-24: reply in place). A `sms_reply` row whose sender is on file shows **Text**
for the admin role. It opens an empty box in the row, addressed to the number that texted (`textDraftFor`,
`server/services/alert-text-draft.js`); nothing is written for the person. Send is the Messages send
(`POST /api/admin/communications/sms`) and closes the row "Text sent". A text to a technician's or a tracking line is answered
from that line. A sender who is not on file, and a technician's bell, keep the link to the conversation.

## 3. Never in a headline or a why

Timestamps and ISO dates, UUIDs and hashes, table and column names, `GATE_*` and other
env names, file paths, status values in code form (`on_site`), bracketed check names
(`[venice:silent_empty]`), the phrase "0 new", counts of things that did not change, good
news, emoji, exclamation marks. Those belong in `detail` or in the record behind the link.

A weekday or a short date a person would say ("Sat Oct 4 at 11:00") is fine.

**What counts as one sentence.** The check is deliberately simple: a `.`, `?` or `!`
followed by a space and a capital letter ends a sentence, except after a title that is
always followed by a name (Mr, Mrs, Ms, Dr, St, Mt, Ft). So "Acme Inc. Retry it now" and
"plan A. Review it" are two sentences, and "J. Rivera asked" reads as two as well: write
the full name. `firstSentence(text)` in the same module takes the first sentence of a
customer's message by this rule.

## 4. Lifecycle

1. **Ring once per episode.** A refresh of the same subject and class updates the row in
   place and keeps its read state (`refreshOnDedupe` with `ringOnRefresh`). A comeback
   after the row was cleared rings again.
   A customer who keeps texting is one subject: a known sender's texts share ONE bell row
   (`dedupeKey` `sms-thread:<customerId>`, `refreshOnDedupe` + `bumpOnRefresh`). Each new
   text rewrites it (latest text as the body, "3 texts from Name" in the title, unread,
   moved to the top) and still pushes; the count restarts once the row was read or done.
   The link keeps its `?thread=<customerId>` prefix, which the thread-read matchers use.
   One text keeps its own row instead (owner 2026-12-24): "sorry wrong number" from a customer on file
   (`raiseWrongNumberCheck`, `server/services/messaging/unclear-wrong-number.js`, `dedupeKey`
   `sms-wrong-number:<MessageSid>`, doneWhen `wrong_number_checked`). It quotes the text and says texts are still on, so
   that text writes no thread row and only pushes. An answer by text does not close it. A person does, or the sweep class
   `sms_wrong_number` once that number is suppressed (the 30-day ceiling below still applies). The opt-out alert
   (`sms-opt-out:<MessageSid>`, `opt_out_reviewed`) closes by class `sms_opt_out` once the customer's own START clears
   that number (both in `server/services/admin-alert-sms-consent-relevance.js`); a plain STOP alert stays open.
   A number with no customer record texting a website or van-wrap line is one subject too
   (owner screenshot 2026-11-04: two texts from one number rang two rows): its texts share
   one `new_lead` row (`dedupeKey` `sms-tracking-thread:<hash of the number>`, the same
   refresh, `ringTrackingLineTextBell` in `server/services/sms-reply-alert-delivery.js`),
   "2 texts from wavespestcontrol.com" in the title and the latest text quoted in the why,
   masked like every bell body, then the masked number; with a name on file for the number
   (`nameOnFileForPhone`), the name leads the title and the why ends "via <the line>".
   Its link and Call follow the latest text.
   A number with no customer record (owner 2026-11-04, "ring new") texting a location line
   or a Google Business Profile line rings the same row (`ringUnknownOfficeText`, source "the Parrish (Pest) line"), and the quiet `inbound-text`
   Activity row is skipped when the ring lands (kept when it fails). The AI line, tech lines,
   staff senders, reactions and courtesy closers are not rung. The `tracking_text` sweep class
   closes these rows once a person answers, like a tracking-line row.
   A customer's overdue text follow-ups are one subject too (owner 2026-11-16, "one alert for each
   customer"): they share ONE bell row (`dedupeKey` `sms-commitment-customer:<customerId>`,
   `ringSmsCustomerBell` in `server/services/sms-operational-actions.js`). The row lists its promises
   in `metadata.commitment_ids` (and `itemKeys`), the promises of the text that rang last first. A promise joins
   when its own overdue check rings, together with the other open promises from its text. The row
   rings exactly when the row of one text rang before the fold: when it
   first appears and again, unread and moved to the top, when a promise joins from a text that has
   no promise on the row. A text with a promise on the open row never rings it again (owner
   2026-10-22: one text, one ring). A promise that is done, dismissed, expired or held by a booked
   visit leaves the row without a ring, and the row closes when no promise is left on it.
   `metadata.spoke_for` keeps the id of every text the row has listed a promise from: a promise
   whose text is there does not ring "kept late" (a row keyed on that text kept its key after it
   closed, and stopped that ring the same way).
   Done on the row, and Called back, settle the promises it lists. A row whose open promises all
   belong to the customer, but which is keyed on another customer's key, takes the customer's key
   (an unread row first) and the others close as "Replaced by one alert for this customer", with no
   ring. A merge moves the listed promises to the surviving customer's row the same way. Every writer takes the alert service's
   lock for the customer's key before it reads or locks the row. An email follow-up keeps one row
   per promise (`email-commitment:<promise id>`).
   A customer's number that keeps failing texts is one subject too (owner 2026-11-04, "fix check",
   `server/services/dead-number-alert.js`): the second failed text in a row (Twilio 30003 or
   30005; no delivered text in between, ordered by send time) to the same number in 180 days raises ONE row,
   "Customers — Jane D.'s phone can't get texts" (`dedupeKey` `dead-number:<customerId>:<last10>`, open-only,
   done-when `phone_replaced`). It closes at the customer's next delivered text when that text went to the dead
   number and was sent after its last failure, or the number is no longer their phone or secondary phone.
   A vehicle's check engine light is one subject per episode (owner 2026-12-26, `server/services/check-engine-alert.js`):
   the first verified Bouncie `mil` ON event after an OFF raises ONE row, "Inventory — check engine light is on in <vehicle>"
   (`dedupeKey` `check-engine:<tracker>:<lowest log id of the episode's ON events>`, done-when `check_engine_light_off`). A repeat is
   silent, a new trouble code rings the same row again, and a verified OFF closes it.
   A technician's truck has three (owner 2026-12-27, `server/services/truck-watch.js`, raised through `tellOffice`, so they follow
   the "Route and clock changes" setting; the owner's own truck is never judged): `truck-not-started:<technician>:<day>`, once a day
   when it is time to leave for the first stop and the truck has made no trip (closes itself when the truck moves, a stop starts or no
   stop is left); `truck-off-hours:<technician>:<first trip of the outing>`, a finished drive on a day off or outside work hours; and
   `truck-extra-stop:<technician>:<trip that ended there>`, a stop of 15 minutes or more in the work day that was not home, a customer,
   a supplier or one of our places, told when the truck drives off again.
   Bids with no decision are one row (`server/services/bid-desk/undecided-alert.js`, `dedupeKey` `bid-desk:undecided`, done-when
   `bid_decided`): from a day after a bid is filed (at once when it is due within 2 days) it names every bid still new, rings with one phone banner (`bids_undecided`) once a
   day, Monday to Saturday, 8 AM to 6 PM Eastern, and closes by itself when none waits. Done hides it until the next day's ring. A new bid due within 2 days that arrives after the
   day's ring rings it again.
   A contract another company holds rings 3 months before it ends (`server/services/bid-desk/contracts.js`, `dedupeKey` `bid-desk:contract:<contract>:<end date>`, done-when
   `contract_asked`; owner 2026-12-30): once per end date, bell only, Monday to Saturday, 8 AM to 6 PM Eastern. It opens the contract and closes when its email goes out or the end date changes.
   Quoted SiteOne prices that are not held are one row (`server/services/price-scan/quote-alert.js`, `dedupeKey`
   `siteone-quotes-not-honored`, done-when `quotes_honored`; owner 2026-12-30): checked daily with the 5:45 AM price scan, it names every
   item SiteOne's newest invoice or newer signed-in price puts above the rep's quote, also after the quote ended. It rings when an item
   joins or its price moves, and closes by itself when none is left.
   Saved prices that look wrong are one row (`server/services/price-scan/saved-prices.js`, `dedupeKey` `saved-prices-to-check`,
   done-when `saved_prices_agree`; owner 2026-12-30): each day the price check compares every saved price with its store, and names the ones it
   may not correct by itself: a change over 25%, a product that sets customer quotes, sold out, or not surely the same thing. It rings when an
   item joins or its price moves, keeps an item that could not be read that day, and closes by itself when none is left.
   A standing backlog (overdue promises past five) is a count on its page, never a bell:
   its aggregate row is Activity-only (`metadata.feed = 'activity'`). Engineering work a
   Claude window picks up by itself (an Intelligence Bar gap) goes to the Activity feed
   as an `ops_digest` row, not the bell.
   Equipment service that newly came due is one row per nightly check (owner 2026-12-26, `server/services/service-due-bell.js`,
   `dedupeKey` `service-due:<first maintenance alert>`, done-when `service_alerts_resolved`): it names every item, an alert already
   open rings nothing, and a later check closes the row once every service it names is done.
   Two kinds repeat (owner 2027-01-01): an overdue oil change on anything, and any overdue service on a pump. They ring again
   every Monday until they are logged, together on one row (`service-due:weekly`, `dedupeVersion` the date). Done quiets it until the next Monday.
   A lead is one subject (owner 2026-12-24, `server/services/lead-one-alert.js`): after each relevance sweep's closes,
   the lead's newest alert stays and its older "reach this lead" alerts (`new_lead`, and the keys in `REACH_KEYS`) are
   done as "Replaced by a newer alert about this lead" (`metadata.foldedInto`). Never folded: a call-back at a set time, a
   quote promised on a call, an alert that carries a draft to review, one a person reopened. An alert somebody turned
   off is never the one that stays. The one left gets louder: `new-lead-reminder.js` marks it unread and pushes it once
   more at 15 business minutes. The 15-minute list (`lead-quote-sla-alarms.js`) takes only leads with no open alert,
   except outside that reminder's hours (evenings, Sunday), when it takes every lead.
   A promise made on a call is one subject too (`server/services/promise-own-alert.js`): while its own alert is open (the
   call's quote bell, or "called back, we still owe"), the one-hour list and the overdue reminder add no row. They mark
   that alert unread and push it again, once a day and never from 9 PM to 7 AM. When it is closed and the promise is still owed, they take it over.
   A technician hears of a storm once (`storm-watch.js`): no second alert for 4 hours, whatever the stop, unless the
   weather service names a severe warning they have not been told about. A customer's unanswered texts are one card on a
   technician's list (`server/services/tech-text-card.js`), each with its own push. A visit with no departure or arrival
   marked ("Leave now") is never folded, capped or counted as folded (`TechNoticeFeed.jsx`).
   Tax deadlines, the Sunbiz report, the monthly close and the weekly tax report are the owner's alone
   (`metadata.ownerOnly`). So are the pay alerts (Mercury payments and key) and the production share refund alerts
   (owner 2026-12-26). The other `payroll` alerts, about hours (timesheets to approve, truck clock-in and clock-out,
   missed time), stay with the office too.
2. **Clear yourself.** An emitter that re-raises a stable key closes it when its
   done-when holds (`server/services/admin-alert-episodes.js`). The relevance sweep
   (`server/services/admin-alert-relevance.js`) is the backstop for one-shot classes, and
   for the customer-contact bells (owner 2026-10-24: "most of these should close
   automatically ... text sent, agent confirms resolved, appt booked, rescheduled").
   A customer's text, voicemail callback request, email or new lead closes once
   a person answered it (a text to a website or van-wrap line from a number with no customer
   record too, judged by that text's sender number: owner 2026-11-04, "D") (a missed-call bell is closed by `server/services/missed-call-bell.js`,
   its one owner, on the same facts: a person's text, a booked visit, a handed-off quote, beside
   its own called-back proof), judged only by what happened AFTER the text, call or email the bell
   is about, and only by the repo's shared witnesses: the Messages "needs a reply" reader
   for a text, a person's text, a person's call back, a call a human answered, a booked
   visit, a quote handed off, a person's Gmail reply. Never because someone opened or read
   the bell (`read_at` is not evidence). Emailing someone back counts for every kind (owner 2026-12-24): a
   person's email to that customer (or to a lead's own address), in any thread, closes their text, voicemail,
   missed call and new lead, and so does an estimate handed off to them. A reply the lead agent sent by itself
   never counts (`personEmailsAfter`, `admin-alert-contact-witnesses.js`). The sweep runs every 2 minutes. A text
   on a technician's own line leaves their Today by the same facts (`TEXT_ANSWERED_SQL`, `tech-notice-scope.js`). Two more rules close by themselves: a voicemail
   closes once the customer's own visit completed after it the same Eastern day, or once the Communications
   Voicemail list (a filter inside Calls) counts it done: Done on its call (`call_log.voicemail_done_at`; Reopen there re-arms the bell, and from then on only contact after the reopen counts)
   or the caller's later call the AI answered (owner 2026-12-21); the unreturned-voicemail reminder reads the same
   two. A Leads bell
   with `doneWhen: 'lead_contacted'` and a lead id closes once a person reached the lead (text, call or email),
   booked or quoted after the bell. A portal chat hand-off bell (`doneWhen: 'customer_answered'`)
   closes once a person called back, answered the customer's call, texted or emailed that
   customer after the bell (never the email-change bell).
   Details in `docs/gates-and-env.md`.
   A complaint-call bell (`Comms — call <name> about a complaint`, `doneWhen: 'complaint_answered'`, dedupe key
   `call-complaint:<call id>`) rings once per call, right after the call gets the final label `complaint_escalated`,
   for a known customer (never a test customer or a sandbox call) and only for a call that ended in the last 24 hours.
   It closes by itself once a person reached that customer after the bell: a call
   back, an answered call, a text or an email. A booked visit or a sent estimate alone leaves it open. A reprocess of the
   same call never rings it again or re-opens it, and only the pass that still owns the call's generation may ring it.
   A hold voicemail bell (`Comms — call <name> back`, `doneWhen: 'caller_reached'`, dedupe key
   `call-hold-voicemail:<CallSid>`, `GATE_CALL_HOLD`) rings once when the star-key hold sends the caller to voicemail
   (5 minutes on hold, or the staff phone hung up during the hold). It closes by itself like a voicemail callback, judged
   by the caller's number from the bell's time: a call back, a call a person answered or a person's text after the
   bell. The held call itself counts only until its hold went to voicemail, so it never closes its own bell.
   A linked same-day jobs bell (`doneWhen: 'linked_jobs_sent'`, area Billing, `linked-day-alerts.js`) rings once per
   customer and day: `linked-jobs-waiting:<group id>` at 7 AM when a day ended with finished jobs still waiting for a
   linked one, and `linked-jobs-failed:<group id>` after three failed tries to send them. It opens the visit, where the
   Same-day jobs box has Send. Both close once every finished job of the group has gone out. `linked-jobs-unsent:<invoice id>`
   (`doneWhen: 'invoice_sent'`) rings when a waiting job went out but no text carried its invoice, still a draft. It opens the
   invoice and closes within the hour once that is sent, paid or voided.
   A waiting finish text bell (`doneWhen: 'finish_text_sent'`, area Comms, `stop-text-hold.js`, `GATE_HOLD_STOP_TEXT`) rings once per
   customer and day, `stop-text-waiting:<customer id>:<day>`: at 7 AM when a job at the stop was left open, so the text about the
   finished ones is still waiting, or after three failed tries. It opens the visit, where the Same-day jobs box has Send, and closes once the text is out.
   A staff action also answers a text: a visit a person booked in the admin or moved to another day, or a payment a person recorded,
   for the text's customer (by customer id) within 24 hours after the text. The Messages
   reader counts the text as answered too, so the Unanswered filter and the evening digest agree.
   A note bell (the text reader's "Comms — check <name>'s text note" and its email twin, `doneWhen: 'text_note_checked'`)
   never closes by itself (owner 2027-01-01, which replaces his 2026-11-02 rule): an answer and a finished visit do not
   save the note. It stays until somebody saves it, taps One visit only or marks it done. The 3-day and 30-day sweeps skip it
   (`KEEP_UNTIL_SETTLED_DEDUPE_PREFIXES`).
   The estimator's call bells (category `lead`, `estimator_engine`, a `callSid`: "Quote promised on call",
   "AI estimate draft needs review", the commercial scaffold) close by themselves, with no gate (owner
   2026-11-09), once a quote was handed off to the call's customer or lead (`handedOffWithin`, never
   `sent_at`) or a live top-level visit was booked for them, after the CALL STARTED (`callStartedAtSql` over
   the call's `call_log` row, not the bell's `created_at`: a quote can go out between the call and the bell).
   The lead is the bell's own and the one the call is stamped with or that carries the call's sid
   (`call_log.metadata` `lead_id` or `relay_lead_id`; `leads.twilio_call_sid`; an estimator bell links to the estimate and carries no `leadId`). No call row, or a call
   with no customer and no lead, leaves the bell open. A text-origin bell (a
   `smsThreadKey`, no `callSid`) is not in the class. Re-armed like every class if the evidence goes.
   A new text from the same sender rings a fresh bell: the thread row is rewritten, rung and
   re-opened. The sweep never contacts a customer.
3. **Budget.** Rows that are not a customer reaching out should ring at most 10 times a
   day in total. A class that would push past that becomes a standing count.
   Exception (owner ruling 2026-10-01): time-critical field work, a visit due today or
   tomorrow with no time or technician (`server/services/combined-booking-check.js`), always
   rings; tomorrow it may be too late to act.
   Exception (owner audit 2026-10-22, finding 1): the auto-dispatch move-check-down notice
   (`server/services/auto-dispatch/check-down-notice.js`) rings once per outage and is never
   held back by the allowance; it counts toward it. A tool that has stopped moving visits is
   the notice that must reach a person.
   Exception (owner ruling 2026-11-19, decision page "Same-time visit check", option A; updated 2026-12-15 "30 DAYS" + "KEEP PAIRS"): a new
   same-start pair within the next 30 days (`server/services/same-start-visits-check.js`, the schedule
   watchdog's last class) alerts unless it is a proven intentional same-home, same-tech co-visit pair (distinct services, no 3rd visit on the slot); conflicts beyond 30 days stay silent until they enter the 30-day window. A new pair for tomorrow always rings, even when the run's allowance is spent, and it counts
   toward it; so does a new pair later today whose start is still ahead. By the next run the
   pair may be under way. At most one bell per customer.
   Far double bookings (owner audit 2026-10-22, decision D1):
   a visit auto-dispatch leaves in conflict more than 14 days out is a line on one standing
   Activity row (ops digest `auto-dispatch-far-conflicts`, audience fyi), outside the allowance
   and off the bell; it rings as the ordinary needs-a-person notice once it is within 14 days.
4. **Retention.** An `fyi` fact lives on its page for 7 days at most. A `needs-you` row
   unread for 14 days belongs in the Monday summary, not in the bell.
   Built (owner 2026-10-26, `server/services/admin-alert-retention.js`,
   nightly 1:32 AM ET): a bell row not done whose last activity is more than 30 days old is marked
   done, read or unread; an `fyi` row (and an `ops_digest` row of audience `fyi`) idle for more than
   7 days is marked done. Last activity is the latest of `created_at`, `metadata.rungAt`,
   `metadata.observedAt` and `metadata.lastFailureAt`, so a row its emitter still refreshes with a
   ring stays; a quiet refresh leaves no stamp and ages from the last ring. The row is marked done
   (`done_by` `retention`, a plain `resolution`, `metadata.retention` with the run time), never
   deleted, and its read state is not touched. The 14-day Monday-summary rule is not built. An
   emitter that dedupes on open rows only (`dedupeOpenOnly`) raises a fresh row when its condition
   still holds after the old one expired; `RERING` in the module names each one, caps the ones a
   sweep raises again with no new event, and skips an overdue-promise row while its promise is open.
   `server/scripts/undo-admin-alert-retention.js` reopens one run.
   Promise age-out (owner 2026-11-16, "an age-out rule. A promise from September still reads open";
   `server/services/promise-age-out.js`, nightly 1:44 AM ET): an open promise the customer made that no person has touched
   (`human_state` NULL) and whose last date is more than 30 days old is dismissed, never deleted. Last date is the
   latest of when the promise was recorded, its stated due time, a callback deadline and a snooze. Call, text and
   email promises. A promise Waves made never expires (owner 2026-12-30): it stays open and late until it is done, not
   needed or moved. A row a later pass of its call no longer detected is left. The promise gets status `dismissed` and a `fulfillment` of kind
   `aged_out` with its own `closed_by` (`promise_age_out`), so the evidence re-judge never reopens it. A text
   promise's alert closes through the text lane's closer and an email promise's by its key (`done_by`
   `promise-age-out`, resolution "The promise expired: no action in 30 days"); the watchdog retires a call promise's
   reminder. The Owed tab lists an expired Waves call promise under "Closed automatically" for 7 days with Reopen;
   a Reopen makes the promise the office's, so it does not expire again. A run that dismissed a promise is recorded
   (audit_log `promise_age_out.expire`), and every promise it dismissed carries its run id (`fulfillment.run`), so
   a run is found from the promises also when that row was never written. `server/scripts/promise-age-out-dry-run.js`
   prints what a run would dismiss; `server/scripts/reopen-promise-age-out.js` lists the runs, and with
   `--run <id> [--apply]` reopens one: its promises, each with the suggested proof it carried (kept as
   `fulfillment.prior`), and the alerts it closed for them (open again, and unread again when the close is what
   marked them read). A text promise the run only took off a customer's alert that stayed open goes back on that
   alert without a ring (`restoreSmsCommitmentAlerts`); when a person has closed that alert since, the promise's
   next overdue check rings a fresh one.
   Quiet policy (owner ruling 2026-11-04, "IF THE ALERT IS OVER 3 DAYS OLD,, IT SHOULD FALL OFF"):
   a second policy of the same module, `runAdminAlertQuietPolicy` in
   `server/services/admin-alert-retention.js`. It shares the nightly policy's candidates, activity stamps, `RERING`
   registry, version-fenced writer and cursor helpers, and differs in cadence (its own cron, every 10 minutes, its own
   lock and its own cursor key) and rules. An open bell row with no new activity for 72 hours is marked done
   (`done_by` `quiet-72h`, resolution "No new activity for 3 days"), never deleted, read state untouched, at most 200
   rows a tick. Last activity is the latest of `created_at`, `metadata.rungAt`, `observedAt`, `lastFailureAt` and
   `quietHoldFrom`; a quiet refresh is not news. These stay (owner ruling 2026-11-05, "A": money alerts stay until
   settled): the `billing`, `payment`, `dispute`, `refund`, `tax`, `payout`, `payroll` and `llm_cost` categories
   (`KEEP_UNTIL_SETTLED_CATEGORIES`, one line each; `payment_failed` and `bill_payment_error` both write `payment`).
   A person marks them done; a dispute alert stays until then, which covers "until the dispute closes". Unanswered
   customer texts and emails (`KEEP_OPEN_CONTACT_CATEGORIES`: `inbound_sms`, `inbound_email`, `new_lead`; owner ruling
   2026-12-04 `"fast path"`; `voicemail_callback`, owner 2026-12-24) are also excluded from `quiet-72h` so they stay open until answered, closed by a
   person, or hit the 30-day `age30` safety ceiling; nothing rings them a second time: the Monday review
   bell that listed those unanswered >72 hours was turned off 2026-12-23 (#10815). A customer's call
   request on an estimate (category `estimate_change_request` with a `call_back` button; owner 2026-12-22) stays the
   same way: it closes when a person calls, texts or emails the customer, on Done, or at 30 days. Done or an answer
   also closes its request row (`portal-inbox.js` `closeCallRequestsOfDoneAlerts`). Also kept:
   Activity-only rows, non-ops Claude-queue rows (`claudeQueue` other than `'ops-job'`, plus `sentToClaude`; owner 2026-12-15 `"OPS 72"`: main-bell `ops-job` dev/ops reminders expire after 72 quiet hours), and the rows of an emitter that raises a fresh row by itself while its
   condition holds (the row's first `RERING` match is `periodic`: held, never closed). Recently done offers Reopen for a
   `quiet-72h` row; the Reopen stamps `metadata.quietHoldFrom`, so the row gets 72 more hours (a relevance re-arm
   stamps it too, and a quiet refresh keeps the row's own stamp). A new emission with changed content rings a
   fallen-off alert back, as after a person's Done, and a ringing refresh drops the stamp. The auto-dispatch schedule
   notices (a visit with no arrival time, a visit that needs a person) change their words once, 7 days before the
   visit (`server/services/auto-dispatch/audit.js` `visitSubject`; owner 2026-11-08, dispatch audit), so a fallen-off
   one rings once more while its problem stands. `shadow` counts and logs,
   writes nothing. A run is recorded (audit_log `admin_alert_quiet_fall_off.close`, `metadata.retention` on each row)
   only when it closed a row. `server/scripts/quiet-fall-off-dry-run.js` prints what would close;
   `server/scripts/reopen-quiet-fall-off.js (--since <ISO> | --run <id>) [--apply]` reopens what the policy closed.
5. **Read is not done.** A row has a `done` state (`notifications.done_at`, `done_by`,
   `resolution`), the GitHub inbox model. Reading a row only stops it counting as unread; a
   done row leaves the bell, its unread count and mark-all-read. A row goes done when the
   condition it was about has cleared (the emitter's own close, or the relevance sweep) or when
   a person marks it done by hand. A done row keeps a one-line `resolution` of what fixed it,
   and a comeback of the same alert clears the done state and rings again.

### The bell as an inbox (owner 2026-12-24)

`server/services/bell-inbox.js`, admin role only. `GET /api/admin/notifications/inbox` gives the counts and the Cleared line.

- **Filters.** People (Comms, Leads, Customers), Money (Billing, Estimates), Visits (Schedule). A row with no Area goes by its
  category. Inventory, Content and System rows are under All only.
- **Later** (`PUT /:id/later`, Undo is `DELETE`). Hides a row from every admin until 1 PM (tapped before noon Eastern) or
  8 AM the next day. The row stays open work. `read_at` is set to `metadata.laterFrom`, and the row is hidden only while the two are
  equal, so any writer that rings it again (a customer's next text on the same row) clears `read_at` and brings it back at once. When
  `metadata.laterUntil` passes it is listed and counted unread again. No push is sent then, and nothing runs on a timer.
  "Unread" on an admin row is always `UNREAD_SQL` / `unreadSql(alias)` / `isUnread` (bell-inbox.js), never a bare `read_at IS
  NULL`; a quiet rewrite of a row's whole metadata goes through `quietMetadata` (notification-service.js), which keeps the
  row's own Later and Undo stamps. One reader still uses the bare form: dismissing a single live dashboard alert
  (`dismissLiveAlerts`), so a stored copy whose Later is over stays unread until it is opened.
- **Cleared, with Undo.** One line for the row that closed last in the past 10 minutes: this person's own Done, "Text sent" or
  "Estimate sent", or a close by a person's contact with the customer (`metadata.retired.undo`, and a returned missed call). A
  button's own work and a follow-up promise are never offered. Undo is the reopen; it ends the row's Later, stamps `metadata.keptOpenAt`, and only
  contact after that closes the row again. A returned missed call that was put back stays until Done.

### Self-clearing bells (owner 2026-12-24)

`server/services/attention-bell-kinds.js` lists the kinds, `server/services/attention-bells.js` raises and closes them on the
5-minute estimate tick. One bell per record, dedupeKey `<prefix><record id>`.

| Bell | Opens | Clears itself when |
|---|---|---|
| `estimate-viewed:` | first open (the estimate page, at once) | accepted, declined, expired, archived, or now listed as expiring |
| `estimate-declined:` | the decline (at once) | accepted, sent again or archived |
| `estimate-expiring:` | the day before it expires | accepted, declined, expired, archived or given more time |
| `estimate-unsent:` | a draft waits 24 hours | sent, or closed any other way |
| `needs-estimate:` | a caller waits 2 days with no estimate or visit | an estimate goes out (to the lead, or to its customer after they asked), a visit is booked, the lead closes |
| `invoice-overdue:` | more than 30 days past due, billed to the customer | paid, voided, written off or archived |
| `invoice-unsent:` | a scheduled invoice failed five times, or its send stopped partway and nobody knows if it arrived | sent, scheduled again, voided or archived |
| `promo-charge-blocked:` | a saved card was not charged by a grouped-visit closeout, the balance sweep or the failed-card retry, because the bill's promo code could not be applied (at once; `promo-charge-bell.js`) | the code is applied or cancelled, or the bill is paid or closed |
| `unbilled-completion:` | a visit was completed with nothing billed and nothing covering it (at once; `unbilled-visit-bell.js`) | it has a bill that was sent, it is on the customer's annual prepay, or the office settled it in Billing Recovery |
| `visit-overdue:` | the visit's day passed and it is still open; one per stop (customer, day, address), however many services. The only alert for a past open visit: the 6 PM closeout alert counts today's stops, and the nightly stale-visits alert is gone (owner 2027-01-01) | completed, cancelled or moved |
| `stock-low:` | at its low mark, or short for the booked visits; with two trucks in use, also each truck that is low | restocked |
| `truck-restock:` | with two trucks in use, stock came in that names no technician | a truck is picked under Movement History, or the restock is undone |
| `truck-count:` | with two trucks in use, a product's trucks do not add up to the company total, or one used more than it held | a truck is counted |
| `stock-unit:` | the unit needs review | the unit is set |
| `may-cancel:` | the latest health score is at risk | the score recovers |
| `card-expiring:` | an Auto Pay card expires within 7 days | the card is updated or no longer charged |
| `bank-approval-ended:` | a customer's bank approval was withdrawn or rejected and that turned Auto Pay off; always by name (owner 2026-12-29) | Auto Pay is switched on again, or off by a person, or the customer is no longer active |
| `customer-duplicate:` | two customers look like one person (the Duplicates page's own lists) | they are merged, or marked as not a duplicate |
| `neighborhood-duplicate:` | two neighborhoods look like one place | they are merged, or marked as different places |
| `payer-unconfirmed:` | an upcoming visit bills to a payer with no invoice email; one per payer | the email is added, or no booked visit bills to them |
| `payer-not-told:` | the office left "Email and text payer" on while booking, and neither the email nor the text is known to have gone out | the visit is over or canceled, or a person marks it done |
| `visit-billed-twice:` | one visit has two live bills | one bill is left |
| `visit-booked-twice:` | one service is booked twice in one day, more than 7 days out (the 5:30 AM email has the nearer ones) | one visit is left, or the day enters the email's 7 days |
| `home-saved-twice:` | one customer has the same address on two properties | one property is left |
| `gate-code-failing:` | a neighborhood gate code was reported wrong on two visits since it was last confirmed; the alert never shows the code | it works again, or the office confirms, changes or retires it |
| `siteone-ready:` | SiteOne emailed that an order is ready to pick up (`procurement/siteone-ready.js`); one per order number, never past the last day SiteOne keeps it | Picked up is tapped on the Truck tab, its stop there is done, SiteOne sends the invoice, or SiteOne canceled the order |
| `order-late:` | a SiteOne order is past the day it was asked for and more than 3 days old with no ready email, or Amazon emailed that an order of a product we stock is late (`procurement/late-orders.js`); a new day changes its words without ringing | the order is ready, ships, comes or is canceled, or is no longer followed (SiteOne: 30 days after it was placed; Amazon: 60 days after its last delay email) |
| `code-saved-twice:` | the same access code is on a customer twice; two different codes never ring | one code is left |
| `visit-alert:` | a customer's concern, a product over its limit, a visit status that did not save, or a dispatch alert of a kind added later | the alert is resolved: Done here or in Follow-ups, or by itself |
| `visit-check:` (list, never rings) | visit photos to check, or a product to rotate next time | the same |
| `billing-alert:` | a setup fee to bill, a held invoice that will not send, or a closeout to check | the same |
| `stuck-…:` eleven kinds (`stuck-message-bell-kinds.js`): a bill, balance, review or document reminder, a card request, a moving text, a follow-up email to an estimate or a lead, the emailed copy of accepted terms, a renewal card text, a late payment call | the message was marked as taken more than 30 minutes ago (and within 7 days) and never finished: a restart cut it off, so the customer may or may not have it. Nothing sends it again | it turns out sent, is sent again, or is no longer needed (paid, cancelled, signed, declined) |
| `closeout-gap` (counted only) | a visit completed today is not closed out | it is closed out, or the day ends |
| `plan-at-risk` (counted only) | a recurring account's next bill cannot be counted on | none are left |
| `builder-warranty` (counted only) | a lead's builder warranty is ending | the window passes or the lead closes |
| `lead-source` (counted only) | a lead this week has no source | the source is added, or the week passes |
| `number-unknown` (counted only) | a number that is not set up rang today | it is set up, or the day ends |
| `lawn-price` (counted only) | the lawn price check failed | the check passes |

- The three alert bells (`dispatch-alert-bell-kinds.js`) read the open `dispatch_alerts` that Schedule > Follow-ups lists
  under "To check". Done on the bell resolves the alert, and Done in the list closes the bell, so neither offers Undo.
  Two kinds also resolve by themselves just before each pass (`dispatch-alert-fixes.js`): a visit status that saved after
  all, or whose visit was cancelled, and a held invoice that was sent, paid, void or archived, or queued where the sender
  takes it.
- The last six (`attention-bell-checks.js`) read the item `dashboard-alerts.js` computes. A count held through an outage
  changes nothing.
- The viewed, declined, expiring and may-cancel bells also clear once a person calls, texts or emails the customer
  (`attention_contacted`, `admin-alert-relevance.js`).
- Done by hand stays done while the same work stands. Work that was settled and comes back rings again.
- Work already waiting on the first run, or more than five new records of a kind at once, does not ring by name: one bell
  counts it (`attention-group:<kind>`), changes its number without ringing and clears at zero. Unsent estimates have
  no such bell.
- An unsent estimate or a waiting caller stays quiet while another open alert names the same record.
- A read that fails raises nothing and closes nothing for its kind. The 3-day fall-off still applies, except to the billing
  bells, which stay until settled. Kill switch: `ATTENTION_BELLS=off`.

### Technician cards: now, later, Undo (owner 2026-12-24)

What needs the technician now always shows: Leave now, a customer's text, treat today approved, a stop still open, weather
(`TechNoticeFeed.jsx` `NOW_TYPES`). The rest wait behind one "Later" line on Schedule. A card they close, or a text somebody
answered, shows "Cleared" with Undo for 15 seconds (`useNoticeUndo.jsx`, `POST /api/tech/notifications/:id/restore`, own cards only).
Undo stamps `payload.kept_at`: only an answer after that takes the text's card away again.

## 5. Who may act

- **`claude`**: a Claude session may resolve it without asking. Owner-approved classes:
  engineering failures (`broken`), deterministic data-hygiene fixes, re-sends of failed
  system email, and reminders about stale drafts (the reminder, never the send).
- **`person`**: money decisions, anything that contacts a customer, gate flips, and
  anything behind a kill switch.
- **`either`**: Claude drafts, a person approves.

A Claude session that resolves a row says what fixed it (the PR or the change). It never
resolves a `person` row.

**Claude's own queue** (owner 2026-10-26, updated 2026-12-04 "main bell"). Rows stamped
`who = 'claude'` and `claudeQueue = <class>` stay in Claude's queue so `needs-me --who claude`
and the Mac dispatcher work them:
- a reminder from a Claude job on the owner's Mac (`metadata.opsJob`, stamped by
  `~/ops-oneshots/lib/bell.js`). A job marks an ask that is the owner's (a gate flip for the
  owner's gates, a money ask) with `metadata.opsWho = 'person'`; that row stays in the bell with
  no `claudeQueue`. Every other job row is stamped `claudeQueue = 'ops-job'` and `who = 'claude'`:
  an `ask` job row is `needs-you` and stays visible in the **main admin bell and unread badge**
  unless the caller explicitly set `metadata.feed = 'activity'` (owner 2026-12-04 "main bell";
  quieted daily checks like `appt-sweep-ask` keep `feed = 'activity'`), while an `fyi` job row is
  `fyi` and stays Activity-only.
- one of our own engineering faults, from the named table in
  `server/services/admin-alert-routing.js` (`CLAUDE_QUEUE_CLASSES`): the SMS draft canary
  (`sms-draft-canary:`), a Mac reminder job that failed (`ops-reminder-broken:`), a Google
  review sync that is degraded or cannot store rows (`metadata.reason` `gbp_sync_degraded`), and
  the review sync health escalation marker (`metadata.opsKey` `gbp-sync-health`). These are
  `broken`. The table also names the monthly SiteOne programs check, an outside job that stopped reporting
  (`external-heartbeat:`) and voice dictation that keeps failing (`dictation-health:`). Add a class there when a new engineering fault would otherwise ring the owner.
- a list Claude works through by itself, a class in the same table that names its own severity:
  the 8:05 AM list of AI-test cases with no grade yet (`typed-decisions-review:`,
  `server/services/typed-decisions/daily-review-item.js`), an `fyi` the Claude labeler grades
  each night (owner 2026-11-02: plain words, not the owner's to-do).
- work a job on the owner's Mac already does (owner 2026-11-02, "A"): the daily list of website
  posts that wait for a terminal draft (`Content — write N website posts in the terminal`,
  `metadata.terminalDue` `claude`, class `content-terminal-due`). The 9:15 AM blog-run job on the
  Mac writes those drafts, so the row is `fyi`. Its emitter stamps it only while
  `AUTONOMOUS_CONTENT_TERMINAL_DUE_QUIET` is not `false`; the owner's bell gets its own row,
  `Content — blog-run left N website posts for 2 days` (`content-terminal-stalled:<ET date>`, never
  routed), when rows wait 44 hours on the same brief with no draft.
The routing is server-side, in `NotificationService.create` and `notifyAdmin`. Engineering faults,
`fyi` job rows, explicit `feed = 'activity'` job rows, and the automated-list classes are written
Activity-only (`metadata.feed = 'activity'`); non-FYI `ops-job` asks stay in the main bell while
carrying `who = 'claude'` and `claudeQueue = 'ops-job'`. Every routed row is written even when the
bell policy would silence a ring, and a refresh keeps its target visibility (`fyi -> ask` moves
into the main bell; `ask -> fyi` and Activity-only classes move off the bell). Never routed: a customer-contact category (`inbound_sms`, `inbound_email`,
`missed_call`, `voicemail_callback`, `new_lead`), a trigger-registry row, a row tied to a
customer, and an `ops_digest` row (owner 2026-09-11: ACT / FIX exceptions from the Mac ops
checks stay in the bell). The Agents Activity feed shows every routed row (`metadata.claudeQueue`: open ones however old, plus ones created or closed in the window) under the agent "Claude's queue", fyi rows included (`needs-me` leaves fyi out because it is never work); the feed's Done is the same fenced done write. Rows already open in the bell move once with
`server/scripts/reroute-claude-queue-rows.js` (dry run by default).

**Dropped faults go to Claude's queue** (owner 2026-11-02, "build all"). The bell
policy writes no row for an alert it silences, so a fault the code marks "Claude fixes this" used to vanish (the
property-lookup canary failed for weeks with no row anywhere). The two drop points
(`NotificationService.create` and `triggerNotification`) write such an alert to Claude's queue instead: Activity-only,
`who = 'claude'`, `severity` `broken`, `claudeQueue` = the trigger key or class, and no phone push. Only an alert the
policy would drop is rescued, so nothing that rings today stops ringing and nothing new rings. Rescued: the
trigger-registry alerts named in `CLAUDE_FAULT_TRIGGERS` (`property_lookup_canary_failed`, `seo_sync_failed`,
`event_sources_unhealthy`) and a `token_alert` row (a credential check that broke; an expired key is only on the owner's
row, which names it, since 2027-01-01). Left out on purpose,
with the reason in `CLAUDE_FAULT_TRIGGERS_LEFT_OUT`: `internal_admin_alert` (its text can be anything) and the three
service-report failures (each is about one customer's report). A customer-tied alert (`customerId`, `customer_id`,
`threadId`, `scopeCustomerId`, top level or in the payload) is never rescued. `server/tests/admin-alert-routing.test.js`
fails when a registry rule says `who: 'claude'` and neither list names it. On the owner's Mac, the notif-dispatch
launcher opens one Claude tab per `broken` queue row.

**Send to Claude was removed** (owner 2026-12-24, "remove this from code collectively", everywhere). The bell's **Send to Claude**
and **Send a copy to Claude (read-only)** buttons, the Ask box's **Send to Claude** button and the line under a stuck answer are
gone, with their routes. Nothing in the portal writes a `sent-to-claude` row any more. Rows sent before then keep
`claudeQueue` `sent-to-claude` and a `sentToClaude` stamp until they are closed, so three guards stay: a refresh of an open
sent row keeps it in Claude's queue (`keepSentToClaude` in `admin-alert-routing.js`; a ring after it was closed brings it back
to the bell without the stamp), `needs-me` shows it by its kind only and never by its own words, and an `ownerOnly` row
(metadata) is served to the owner login alone (`ibFullAccess`): the bell, the Recently done list and the Activity feed leave
it out for any other login, and Done, Reopen and a row's own button answer such a login 404 `not_found`, as for an unknown row.

### Bell order and Area chip (owner 2026-11-05)

The bell lists the alerts that need the owner first. Rank 0 is `metadata.severity` `needs-you`; rank 1 is a row with no
severity label (an older alert stays above known FYI rows); rank 2 is any other severity. Inside a rank the order is newest
first. Each row whose `metadata.area` is one of the nine Areas also shows one Area chip (`areaChip`). The list response says
`order: 'needs-you-first'` and the bell keeps that order (no day groups). The paging cursor is `<rank>~<timestamp>~<id>`. A cursor of
the other order (a two-part one, from a panel left open across a deploy) restarts at page 1 with `restart: true`, and the bell replaces its list. The unread count and the Recently done list do not change. See `docs/gates-and-env.md`.

## Spoken alerts in the glasses (owner 2026-12-21)

`server/services/spoken-alerts.js` decides what Waves says when the truck parks: texts and missed calls from that day's
customers, at most 3 notes about the house, and an earlier report still open. `spoken-alert-words.js` writes the sentences,
`spoken-alert-push.js` sends them and takes the phone's receipts.

- It is its own push, sent after the text's own alert and never part of it: `interruption-level` passive with
  `content-available`, no sound, one collapse id (`waves-spoken`). The screen shows counts only ("1 text, 2 house notes").
- Only to an iPhone that signed up with `speaks: true`, only while that person's switch is on (the bell's gear,
  `notification_preferences` key `spoken_alert`, off without a row, read at every send).
- `speak`: `{ v: 1, id, sentAt (ms), exp (s), atStop, offAt? (s), items: [{ ids, say, more? }] }`. `id` is the `spoken_alerts` row,
  `exp` is 90 s after the trip-end's own time (or after the text came in), `atStop` is true only when the truck was seen within 250 m of the house he has just reached.
- A text with a gate, door or stored code, card, account or sign-in details, a longer number or a link is announced by its topic only;
  its words stay on the phone. Only a truck event the webhook proved is sent, and the visits are read again right before the send.
- An item is sent again at the next engine off until a receipt says it was heard. The open Waves Admin page carries the receipts
  (`client/src/native/wavesAdminPush.js`). Rows, logs and receipts hold ids and codes, never a word of what was said.

## 6. What is enforced today

| Rule | Where | State |
|---|---|---|
| Headline 60, why 110 and one sentence, Area from the list, severity / subject / done-when / who present, a link that opens an admin page other than the Activity feed | `composeAdminAlert` throws on a violation | enforced for every caller of the helper |
| Forbidden tokens in headline and why | `composeAdminAlert` throws | enforced for every caller of the helper |
| New code must use the helper | `server/tests/admin-alert-raw-callsite-ratchet.test.js` counts raw `notifyAdmin(` call sites per file against a checked-in ceiling; a file may not gain one | ratchet |
| No emoji in admin text | `notification-service.js` | enforced, all categories |
| Done state: a done row is hidden from the bell list, its unread count and mark-all-read (the Activity feed keeps it, marked Done). Every id-addressed done write is `NotificationService.markAdminDone`; emitters that close inside their own fenced update spread `doneColumns` into it. Auto-done sources: the quiet fall-off (`quiet-72h`, a row with no activity for 72 hours; the only system close that Recently done offers Reopen for, with a close by a person's contact: section 4, The bell as an inbox), episode closes (`closeAdminAlertKeys`, `done_by` `episodes`), the relevance sweep (`relevance`; also the customer-contact bells once a person answered: a text-note bell once a person answered the customer and a visit of theirs was completed after it, a text no longer needing a reply, a voicemail callback request after a person called back or texted or a visit or quote followed, a complaint-call bell after a person called back, answered their call, texted or emailed that customer, and, closed by `missed-call-bell.js` instead (`done_by` `supersede`), a missed call after a person texted the caller or a visit or quote followed, an email a person replied to, a lead a person contacted), an ops-digest fall-off resolve, a newer digest of the same check (`supersedePrior` on `deliverOpsDigest`, used by the parked-run digest and others: each send closes the older open copy with `resolution` "Replaced by a newer digest from the same check" and `done_by` the sender's key, so one stays open; the SMS draft canary closes its old keyless FAILING rows the same way), a superseded missed-call bell (a voicemail on the same call, or the caller got through on a later call within 7 days: `retireCalledBackMissedCalls`, 2-minute call-alert cron), the plan price bell of a series whose top-up refused a cancelled first visit's price (`done_by` `series-price-guard`, once the top-up adds the same refused date at a price a paid visit backs), a retired missing-deduction bell, a superseded promise-chaser bell, a resolved no-show dispatch tracking bell, a booking-miss bell once its visit is booked, done on another day, or 14 days after its agreed day (`call-booking-miss-watchdog.js`; a visit booked on another day turns the bell into a date check), a logged-delivery bell once no live restock request may cover it (`purchase-receipts/sweep.js`; a delivery with no such request writes none), and every other system retire (a newer bell replaced it, a batch absorbed it, the work was done: the call-commitments watchdog, the follow-up pager, procurement, collections cards, the setup-fee and first-application alerts, the cancellation review bell). A system writer never retires an alert with `read_at` alone; `server/tests/notification-system-retire-closes-done-contract.test.js` fails any non-null `read_at` write that does not also close done, unless it is a named person's read or another table. Not done: any mark-read by a person (a thread open, mark-all-read, a dashboard dismiss). | `PUT /api/admin/notifications/:id/done` (admin only) and `/:id/reopen` (admin only; body `{ doneAt }` is the `done_at_token` the Recently-done list served, a row done again since answers 409 `changed`, and only a row a person closed (`done_by` a technician id or `claude`), the quiet fall-off closed, or a person's contact closed can be reopened, a system close answers 409 `not_reopenable`; a text follow-up alert that an older build keyed on its promise or its text takes the customer's key as it reopens, on this path and on the age-out, retention and quiet fall-off undos: `adoptOlderKeyAlerts`, `sms-operational-actions.js`); the bell's Done control | enforced |
| Claude's queue routing: non-FYI Mac job asks (`metadata.opsJob`, `opsWho !== 'person'`, `opsKind !== 'fyi'`, no explicit `feed = 'activity'`) stay visible in the main bell while stamped `who = claude`, `severity = needs-you`, `claudeQueue = ops-job` (owner 2026-12-04 "main bell"); Mac `fyi` / explicit `feed = 'activity'` job rows, engineering faults, and automated-list classes stay Activity-only (`feed = activity`); customer-contact categories, registry events, customer-tied rows and `ops_digest` rows are never routed | `server/services/admin-alert-routing.js`, applied in `NotificationService.create` and `notifyAdmin`; `server/scripts/reroute-claude-queue-rows.js` stamps rows already open | enforced |
| A fault the code marks "Claude fixes this" that the bell policy would drop is written to Claude's queue instead (Activity-only, `who = claude`, `broken`, no push): the registry alerts in `CLAUDE_FAULT_TRIGGERS` and `token_alert` rows; customer-tied alerts and the `CLAUDE_FAULT_TRIGGERS_LEFT_OUT` triggers stay dropped | `rescueClaudeFault` in `server/services/admin-alert-routing.js`, called at the drop in `NotificationService.create` and `triggerNotification` | enforced |
| Retention: a bell row idle 30 days, and an `fyi` row idle 7 days, is marked done (never deleted, read state kept). Rows keyed `unpriced-series:`, `visit-hold-day14:` or `approvals:` are left alone. The Monday review bell (`server/services/monday-review-bell.js`) was turned off 2026-12-23 (#10815, `OFF_KEYS` in `admin-alert-levels.js`): its job still runs and no row is written | `runAdminAlertRetention` in `server/services/admin-alert-retention.js`, nightly 1:32 AM ET (one audit_log summary row per run); undo with `server/scripts/undo-admin-alert-retention.js` | enforced |
| Stale-rule check (owner request 2026-11-24, no gate): a hold bell is one that says the system held or skipped an action for a person; staff that keep closing the same one by hand mean its rule may be out of date (the 08-24 first-visit setup-fee hold rang 5 times in 60 days after the 09-30 ruling said to bill it). Tuesdays 9:40 AM ET, `server/services/stale-rule-check.js` reads the last 60 days of admin bells (read only), keeps those whose title, body or detail matches `HOLD_MATCHERS` (the one list to extend; not ops_digest or system rows, payment-failed or job-failure titles, or its own `rule-check:` bells), groups them by a normalized title (text after a colon, digits, money and names removed) and flags a group of 3 or more with at least half handled (done and `done_by` not one of `NON_RESOLUTION_CLOSERS`: quiet-72h, retention, episodes, supersede, promise-age-out; so a person, `claude`, `relevance` (subject moved on) or a subject closer such as `setup-fee-alert` counts; an open row, a NULL closer or a bare read does not). It rings ONE System bell a week (dedupeKey `rule-check:<ISO week>`, detail lists each group with counts and dates) and nothing when no group is flagged. | `runStaleRuleCheck` in `server/services/stale-rule-check.js`; `runExclusive('stale-rule-check')` in `server/services/scheduler.js` | enforced |
| Catalog (owner 2026-10-29, step D1): every `TRIGGER_REGISTRY` type declares a `rule`: area, severity, who, and either `doneWhen` + `closedBy` (the module that marks its rows done) or `expiryDays` (30 for needs-you and broken, 7 for fyi; only the retention sweep closes it). Severity `fyi` replaces the old `informational` flag. In watch mode a muted alert is countable: when the bell policy silences an admin row, one `audit_log` row per Eastern day per distinct alert records its category, trigger key and digit-free title stem, and for a composer alert its declared area, severity and who, with its kind (the dedupe key's class prefix). Nothing is refused | `server/tests/admin-alert-catalog-contract.test.js` fails a type with no valid rule; `auditBellPolicyMuted` in `server/services/audit-log.js`, called at both silence points (`NotificationService.create`, and `triggerNotification`, which checks the policy itself and returns before create), action `notification.bell_policy.muted` | contract enforced; watch mode behind `GATE_ALERT_CATALOG=watch` (dark by default) |
| Customer declaration (owner 2026-10-29, "small" E1): a registry `rule` or a composed spec may declare `contact: true` (a customer reached us) or `promise: true` (a follow-up we owe a customer): only `true`, never both, and only on a `needs-you` type for a person. A declared alert rings whatever the bell policy's later steps say (a site's explicit `bell: false` still wins), and a customer's failed invoice payment (`bill_payment_error`) rings beside `payment_failed` | `bellAllowed` in `server/services/notification-bell-policy.js` (step 1b), fed by `triggerNotification` (the type's rule; its bell write then carries `bell: true`) and `NotificationService.create` (the row's metadata); the shape is checked by `server/tests/admin-alert-catalog-contract.test.js` and `composeAdminAlert` | enforced (requires `GATE_ADMIN_BELL_POLICY`, the policy it changes) |
| Body over 110 chars moves to `detail`, which the bell card shows whole in place of the cut body | `notification-service.js`, kill switch `ADMIN_BODY_GUARD_ALL` | enforced, all categories |
| The bell names the customer a row is about (section 2) | `server/services/admin-alert-customer.js`, admin role only | enforced: the customer line always |
| Buttons (section 2, part 9): only a button the row carries runs; its handler reads the record again; a tap is admin only, claims the row against the version the bell served (one tap at a time), is recorded on the row, and closes it | `server/services/admin-alert-buttons.js` (`withAlertButtons`, `runAlertButton`) behind `POST /api/admin/notifications/:id/actions/:actionId`; the shape is checked by `composeAdminAlert` | enforced (`referral_inbound` and `call_back` always; `call_back`, and a `setup_fee_bill` or `estimate_draft_send` tap that needs a follow-up, leave the row open) |

Alert sounds (owner 2026-11-03): a Waves Admin iPhone push plays a sound per alert type. The map from
trigger key to sound file lives in `server/services/alert-sounds.js`; `triggerNotification` and the
missed-call re-push add the name to the push only when the admin's Sound switch is on. The files ship in the
app bundle (`ios/WavesPay/Resources/Sounds`). iOS plays its default sound when the named file is missing, so an
older app version still rings. A Sound switch set to off now holds on iOS too: `apns.js` sends no `aps.sound`
for a `silent` push. A new alert type gets a sound by adding a line to the map and a file to the app.
One sound per kind of alert, not per alert (owner 2026-12-24): Text, Call, Voicemail, Email, Lead, Money problem, Reminder,
Urgent (someone needs you now: an upset or urgent caller, texts not sending, Leave now, a storm), Win (a sale, a review) and
Route (a technician's visit added, moved or cancelled). A technician's push is not a registry trigger: its sender names the
kind as `techAlert`, and `sendStaffAlert` in `push-notifications.js` adds the sound from `TECH_ALERT_SOUNDS` and keeps the
kind off the phone. An event that reaches both roles plays the same sound for both.

### What each person picks (owner 2026-12-24)

The gear in the bell opens the alert settings in the same panel, for the office and technicians alike (`?bell=settings` opens it from a link;
Today → More still shows them until that screen is removed): an Office lane and a Tech lane. Each alert is **Ring** (sound and banner), **List** (waits in the
bell as read, no count) or **Off** (not shown to that person, important or not). Kinds that never ring sit under "Bell only" as groups:
**All**, **Main** (the default: only what the bell policy allows) or **Off**. A tap saves at once. One switch at the top turns every phone
and browser alert off for that person, on every device; the bell still fills and the picks come back with it. A technician login gets the Tech lane
plus the office alerts a technician can receive.

- Rows, names and groups live in `alert-settings-catalog.js`. A new trigger, technician kind or category needs a row there
  (`alert-settings-catalog.test.js`).
- Picks are per person: `notification_preferences.level`, read and saved by `alert-choices.js`. A row with no level was written by the
  old Save button, which stored every switch; it counts only where it turned something down.
- The alert row is still written once for everyone. `alert-choice-scope.js` hides it, or shows it as read, for the person who turned it
  down. So one person's Off never costs another the alert, and turning it back on brings the open ones back.
- Some alerts start on List until a person picks Ring (owner 2026-12-24): office `LIST_TRIGGERS`, technician `TECH_LIST_KINDS`
  (`admin-alert-levels.js`). A technician's are heat or wind, customer photos, truck clock-ins, weekly recaps and
  `tech_visit_later`: a visit change that touches neither today nor tomorrow. A stop that leaves today still rings.
- Heat and wind each go out once a day per technician. A report or text that failed to send goes to the office only.
- `GET` and `PUT /api/admin/push/alert-settings` refuse an alert the login may not see (owner-only, or office alerts for a technician).
- The play button uses `client/public/audio/alerts/`, MP3 copies of the app's sounds. Replace both when a sound changes.

Bell-only kinds that also push (owner 2026-11-03, "ok add", choices A and B): three
kinds of alert reached only the portal bell and then also sent a phone banner when a write rings. A: `sms_operational_followup`
(a text follow-up due) and `call_commitment_overdue` (a promise to a caller overdue) push only from 7:00 AM up to 9:00 PM
Eastern, judged when the banner is sent; outside those hours the bell row stays and no banner goes (each gets its own
banner at 8 AM). B, the Facebook message bell, was removed with the Messenger inbox on 2026-12-22. `NotificationService.notifyAdmin` calls `bannerAfterWrite` in `server/services/bell-banners.js` once per write; a banner
goes only for a fresh unread row or a refresh that rang again, never for a repeat, a withheld bell, an Activity-only row (the
call-commitment backlog summary) or a row routed to Claude's queue, and only after the row commits (a rollback sends
nothing; a write inside a nested transaction waits for the outermost commit). It goes out through `triggerNotification` with
`pushOnly`, to admin-role phones, with the row's own title, body and link and a tag per row. A new kind of this sort is one
line in `BELL_BANNER_KINDS`, one registry entry whose `build` takes `alertTitle` / `alertBody` / `alertLink`, and a sound line.

Quiet and off alerts (owner 2026-12-24): `server/services/admin-alert-levels.js` names them, and
`NotificationService.notifyAdmin` applies it to every admin alert. **Off** writes nothing: forgotten money, quiet overdue
invoices, unsent drafts, untouched leads, the email digest, the Monday review, the weekly bad-call count, and a time request
that closed because the customer booked. **List** writes the row already read, so it waits in the bell with no dot, count,
sound or banner: visits left open or not closed out, truck kit, restock asks, job applications, a report or completion text
that failed, and any alert with nothing left to do (`doneWhen: 'already_done'`). An accepted estimate always rings
(`estimate_accepted`: bell row plus one banner with the Win sound, no banner from 9:00 PM to 7:00 AM Eastern; one accepted
overnight and still unread gets its banner at 8:00 AM, `sendOvernightBanners`), and so does a
one-tap purchase (`one_tap_purchase_completed`).

One alert instead of several (owner 2026-12-24):
- **Ad spend:** `ads-spend:<month>` holds every spend problem (the monthly cap, a campaign over its cost limit, a campaign with
  no wins). It rings again only for a problem, or a pause outcome, it did not show yet (`metadata.itemKeys`).
- **Ad spend sync:** `ads-portfolio:spend-sync-stale:<day>`. Today's alert replaces the days before it, and it closes by itself once
  the sync has run again.
- **A text and its follow-up:** once everything a customer's text asked for has its own follow-up alert (`sms_operational_followup`),
  the text's alert closes ("Its follow-up has its own alert"), unless they sent another text we have not answered.
- **Texts or calls not sending:** the third number that fails within an hour opens one alert (`twilio-outage:<channel>:<time>`)
  that counts the rest without ringing, until it is marked done or 6 hours pass. A dead number, a landline, an opt-out or a
  call nobody picked up is not an outage and stays its own alert.
- **A technician's evening:** the open-visits card also says to clock out while the shift runs (`payload.clock_out`), and the
  9 PM clock-out reminder then stays away.

A technician's own number (owner 2026-12-24): `tech-line-call-alerts.js`, on the 2-minute missed-call sweep, sends one push per
call nobody answered (`tech_line_call`, or `tech_line_voicemail` when the caller left a message). No card: the call is already
listed in Messages. Nothing while `GATE_TECH_LINES` is off, on the technician's day off, for a stranger who hung up within 15 seconds or whom the
office's own alert keeps quiet (silent voicemail, a likely robocall, a withheld number), or for an admin who
holds a number (the office alert covers them).

Two alerts that close themselves (owner 2026-12-24): a parked Auto Pay charge (`autopay-sca-parked:`) closes once its month
is paid, only if the stuck charge was cancelled at Stripe; a blocked visit text (`property-prefs-unreadable:`) closes once a
person contacts that customer.

Chargebacks (owner 2026-12-24): the `dispute` category rings by default (Settings can still turn it off). A chargeback that
opens also sends one phone banner (kind `dispute_opened`, the payment sound, none from 9:00 PM to 7:00 AM Eastern). How a
dispute ended, with nothing left to do, goes to the Feed without ringing; a won dispute that needs reconciling rings.
Also ringing since then: a phone booking that overlaps the schedule, an appointment notice that reached nobody, a paid deposit
not credited, and a customer who opts out of, or asks for a call back from, a billing call.
Every opened dispute raises one alert, "Billing — Answer a $X payment dispute" (`raiseDisputeOpenedAlert` in
`server/routes/stripe-webhook.js`, key `dispute-opened:<dispute id>`). If it cannot be saved, the Stripe event fails, so
Stripe sends it again until the alert is there. A person answers the dispute in Stripe, then marks the alert done.

New-lead email banner (owner 2026-11-04, "ring new"): a lead created from an email, and a follow-up email that completed a quote request, put ONE phone
banner on the owner's phone at any hour (kind `new_lead_email`, the New lead sound). The writer (`email-actions.js`) keys the
existing `new_lead` bell row on the email id (`email-lead:<lead|draft>:<email id>`) and names the kind with
`notifyAdmin`'s `bannerKind` option, which is never stored on the row; a retry or re-sync finds the row and sends no
second banner, and no second bell row is written.

Website quote banner (owner 2026-11-19, "do phase 1 first": the lead plan's "missing push for website quotes"): the public
quote wizard's new-lead bell ("Calculator quote: ...", "Manual quote needed: ...", "Estimate requested: ...") reached
only the portal bell, with no phone banner until the 15-minute re-alert. Each such bell
row that rings now also puts ONE phone banner on admin-role phones at any hour, like a web form lead (kind
`new_lead_quote`, the New lead sound, its own row in Alert settings). The writer (`routes/public-quote.js`) names the kind
with `notifyAdmin`'s `bannerKind` option, so the bell row is written exactly as before: one row per wizard run, a repeat
run included, and one banner per row. A row the bell policy withholds sends none. The 15-minute new-lead re-alert
(`new-lead-reminder.js`) is separate and unchanged: it reads only the bell row.

Lead call-back reminder banner (owner 2026-11-05, "remind"): two kinds of lead
bell reach only the portal bell. A "Missed call request" bell (`lead-call-reply-missed:<callLogId>`, a press-1 ring nobody
answered) and a night call-back bell (`lead-call-text-followup:<requestId>`, raised by `lead-call-text-followup.js`
`raiseLeadBell`) send no bell banner of their own. The alert-relevance sweep (every 10 minutes, after its closes) runs
`server/services/lead-call-reminder.js`. A bell of those kinds that is still open one business hour after its latest
event (the follow-up SLA's clock, 8 AM to 8 PM ET) sends ONE banner (`lead_call_reminder`, the Missed call sound) when
nobody has reached the lead since. "Reached" uses the shared contact witnesses after that event: a person's text, a call
a person placed and spoke on, an inbound call a person answered, a person's Gmail send to the lead's customer's own
address, a visit booked for that customer, or an estimate handed off. A deleted lead, or one a person closed, sends nothing. Banners go out
only from 8:00 AM up to 8:00 PM Eastern (asked again with a fresh clock before each stamp and at the banner's dispatch),
and only for bells of the last 24 hours. Each banner expires at the push provider at 8:00 PM that day
(`payload.expiresAt`, which `pushExpiryFor` turns into the web push TTL, the APNs expiration and the FCM ttl), so a
phone that was offline does not show it later. The banner carries the row's own title,
body and link, led by "Reminder: nobody has reached this lead yet.", `pushOnly` to admin-role phones with a tag per row.
The bell row is not rewritten: it is stamped `metadata.leadCallReminderAt` in one statement fenced on the row being open
and unchanged since it was read, under notifyAdmin's advisory lock for the row's dedupe key (a refresh rewrites the
metadata under that lock), so a row sends at most one banner. The banner goes only while the row is still an open bell in
the bell feed with exactly the stamped metadata: a bell that rang again or moved to Activity since the stamp sends
nothing. Before that row read, the lead is judged again with fresh reads (`lead-reminder-sweep.js` `waitingNow`): a lead
a person reached, or one that closed, since the sweep read it sends nothing, and a failed read sends nothing. The row
read is the last read before the handoff, so a Done or a new ring during the lead's reads still stops it. The same check
runs again before each device's handoff (the push service's `beforeHandoff`, passed through `triggerNotification`), so a
Done, a contact or the hours closing while an earlier device's request runs stops the remaining devices. Neither reminder's stamp is part of the bell's content version (`NOTIFICATION_VERSION_SQL` leaves out
`REMINDER_STAMP_KEYS`), so a stamp that lands after an admin opened the bell never refuses that admin's Done. The stamp is not a ring, so the 3-day quiet fall-off
still counts from the bell's own event. The owner turns it off in Alert settings (Leads & Sales group, "Reminder: a lead
still waits for a call"). It sends nothing to a lead.

New-lead re-alert (owner 2026-11-19, "do phase 1 first"; no gate: the push goes to admin users only): in the 12 weeks to
2026-11-19, 82 of 437 leads never got a call, text, email or estimate from a person and none booked. A form lead gets one bell
and one push; 44 of 129 form bells in 30 days were never opened. The alert-relevance sweep (every 10 minutes, after its
closes) also runs `server/services/new-lead-reminder.js`. An open `new_lead` bell that names a lead, or an open repeat-form
bell (`lead-repeat-form:`, category `lead`: a lead sent the quote form again; the relevance sweep's `lead_repeat_form`
class), that no person has reached gets ONE more phone push 15 minutes after its latest event (`lead_call_reminder`, `pushOnly`, admin users only, the
row's own title, body and link). The clock counts only Monday to Saturday, 8:00 AM to 6:00 PM ET (`staffedDeadline`; holidays
are not skipped), and nothing is sent outside those hours: they are judged again with a fresh clock before each stamp and before
each push goes, and a sweep that runs past 6 PM stops and leaves the rest unstamped. A push more than 2 business hours past due is dropped,
also when that time passes while the sweep reads (checked again before the stamp, and before and after the push's open-row read). Bells of
the last 48 hours only. Each push expires at the push provider at 6:00 PM that day, or at the end of its late window if that
comes first (`payload.expiresAt`, as for the call-back banner). The push is stamped first, fenced on the row being open and unchanged (`metadata.newLeadRealertAt`),
under the same dedupe-key lock (the hours and the late window are asked again once the lock is held), so a row gets
at most one for each event of the row. A lead gets at most one push in 48 hours (the plan's "at most twice per lead" is
this push and the 60-minute call): the stamp also takes an advisory lock on the lead, after the dedupe-key lock, and holds
back a bell when any bell, itself included, holds a push for its lead in the 48 hours before. Each stamp keeps the lead it
was for (`metadata.newLeadRealertLeads`, left out of the bell version like the stamps), because the repeat-form row is
keyed by customer and a form for the customer's other lead refreshes it: the first lead stays capped, and the other lead
is judged on its own. So a lead with an open intake
bell and a repeat form gets one push, for the latest inquiry: the lead's latest inquiry sets its clock, so an older open
bell of the lead waits for the newer one (the sweep reads every page before it judges any row), and a form sent again
just before the older bell falls due gets the push 15 minutes after that form. A bell of that lead written or rung in
the next 48 hours gets none (the writer's own ring still
reaches the phones). A row that rang again after its stamp (a repeat form refreshes its row and keeps the stamp) is read
again, so after those 48 hours it can push for its new event. The stamp is the clock when it is written, and the hours
and the late window are asked last, just before that write. As with the call-back reminder, it goes only while the row is
still an open bell in the bell feed with exactly the stamped metadata, and while the lead still waits when judged again
with fresh reads (a person who reached it, or a lead closed or quoted, since the sweep read it sends nothing). The owner turns it off in Alert settings (Leads & Sales group, "Reminder: a lead still waits for a
call"). "Reached" is judged on the lead, whatever the close gates say, and not only after the bell (a "New call lead" bell
is written minutes after a call a person already answered): a deleted lead, a lead outside the shared open-lead predicate
(`lead-statuses.js`: status new, contacted, estimate_sent or estimate_viewed, and not converted, so spam, cancelled, won, lost and the
like are out), or one with an estimate sent or viewed; the call that made the lead answered by a
person (`answered_by = 'human'`; only for the intake bell: the one the new-lead trigger writes for a lead its writer
created, `metadata.triggerKey` `new_lead` as the relevance sweep's `new_lead` class defines it, with `payload.createdLead`
set by that writer (the form webhook, the call processor's `notifyNewCallLead`, the /book preferred-time request); the
call processor's bell by its title (`New call lead`, `New voicemail lead`; no other writer uses them), also one written
before the mark existed, so its call, which ends before the bell, is still judged; or the quote wizard's bell for its own row (`public-quote.js` writes it straight to `notifyAdmin`, with `metadata.createdLead`, only
for a `quote_wizard` lead: never on a repeat filed as a duplicate, nor on a voicemail or inbound-call lead the prefill token
attached the form to), within 15 minutes of the lead's creation; every other bell, such as a repeat form, a form
attached to an open call lead (`createdLead` false), an email follow-up's draft or another bell written before the mark existed, is
a fresh inquiry); a person's text, call or Gmail send, or a visit booked, for the lead's customer or phone after
the bell's inquiry began (a text or call tied to another customer never counts, even for a lead with no customer; one tied to
no customer counts on the lead's own phone only while no other open lead holds that phone, by `lead-contact-sync.js`
`openLeadIdentities`; the customer's file phone is not added), with no look-back before it (the shared contact witnesses, kind `customer`; for the intake bell, the
earlier of the bell and the lead's `first_contact_at`, else `created_at`; for a later bell, such as a form sent again on a
lead made days ago, the bell itself); a person's email to the lead's own address since that moment (only one the shared email linkage,
`emailCustomerLink`, ties to the lead's customer, or shows names no customer at all: Cc and Bcc captured, no customer in its
thread, no recipient on a customer's file, and no other open lead holding the address, by `lead-contact-sync.js`
`openLeadIdentities`; a send the linkage cannot settle, such as a mixed thread, is no proof; a bell that names an email, `metadata.emailId`, counts from that message's `received_at`: a follow-up
bell is written after classification and drafting; the push deadline stays on the bell); or an estimate sent (`sent_at`, as
`newLeadMovedOn` reads it: the one the bell names, `metadata.estimateId`, the lead's own, or any to its customer) or handed off. A lead needs a customer, a 10-digit phone or an email
address to be judged, so a lead from email intake with no phone is judged on email and estimate evidence. A missing lead
row, or a read that fails, sends nothing. The quiet 72 h close and the 21-day staleness are unchanged. Sends nothing to a
lead or a customer. The scan, the once-only stamp, the open-row recheck and the push are shared with the lead call-back
reminder above (`server/services/lead-reminder-sweep.js`). A sweep reads at most 5 pages of 100 bells; one that stops at the
cap remembers where (a module variable, as the relevance sweep's own cursor) and the next sweep resumes after it, so old
reached bells cannot hide a due one. A restart starts again from the oldest bell.

The relevance sweep both reminders above run in has gone every 2 minutes, not every 10, since 2026-12-23 (#10779).

Existing raw `notifyAdmin` call sites keep working. They are converted by Area in later
changes, and the ratchet's numbers only fall.

The 8 AM banners (owner 2026-12-28; before that, one banner said "N items wait for you" and named none of them): at 8:00
AM ET `sendOvernightBanners` (`server/services/bell-banners.js`) sends each alert the night held back its own banner, in
the alert's own words, and a tap opens its record. The kinds are the ones marked `nextMorning` in `BELL_BANNER_KINDS`: a
text that still needs action, an overdue promise, a customer stuck booking, a phone-yes card, a chargeback and an accepted
estimate. Only a row that last rang between 9:00 PM and 7:00 AM and is still unread and open goes out, once (an
`sms_send_claims` row per ring, so one that rings again on a later night goes out again). None waiting sends nothing. Each kind keeps its own Ring, List or Off switch. It sends
nothing to a customer.

The 9 AM "Call today" banner (owner 2026-11-19, plan page "Lead to Customer Plan", phase 1; no gate, an internal admin
push): one banner a day to the admin phones says "Call today: N estimates" ("1 estimate" when one), body "Follow up on
these recently active estimates." (the list can include an estimate that was called before the customer reopened it,
or one called without an answer, so the words never claim nobody has called), and a tap opens `/admin/estimates?view=call_today`, the Estimates page on its Call
today filter. N is that page's own list: `services/estimate-call-today-push.js` takes the rows the page loads (`estimateListQuery` in
`services/estimate-call-list.js`, the list route's own selection: sent-list rows, newest 2,000, unarchived), then applies `isCallTodayEstimate` from
`shared/estimate-call-today.cjs` (the one home of the rule; the page imports it too) to rows built by
`callTodayFields` in `services/estimate-call-list.js` (the same mapping the list route uses). A customer who sent a
reason under "What would help you decide?" on the estimate page (owner 2026-11-21, estimate page changes, change 1) is
on the list at once: the rule skips its 2-hour wait for that row and keeps it until a call, a follow-up or an outcome
is newer than the reason, or 48 hours pass since the customer's last touch. The skip lasts 48 hours from the reason;
after that a new open follows the plain 2-hour rule. The reason is the day's
`estimate_customer_still_deciding` `activity_log` row (`metadata.reason`), read in one batch by
`stillDecidingByEstimateId`; an open row (sent or viewed) shows it as "Still deciding: wants a lower price · 9:42 AM",
and a settled row (accepted, declined, expired) never carries it. This list, not the
`estimate_stuck` bell, is where a promised call waits: it does not depend on the bell category being on, and a later
booking problem cannot rewrite it. A failed reason read costs only the reasons (the count can be low, never high), so
the banner still goes out. The words carry a count
only, never a customer name or phone. With nothing on the list it sends nothing. It is the `estimate_call_today`
trigger (area Estimates, fyi, expires in 7 days), sent `pushOnly`: no bell row, admin-role phones only, one banner per ET
day (the send first takes a `sms_send_claims` row `estimate_call_today:<ET date>`; a day missed while the server was down
is not made up). The banner expires with its day: it carries `expiresAt` (the next ET midnight, `pushExpiryFor` in
`notification-triggers.js`), which web push sends as its TTL, APNs as `apns-expiration` and FCM as `android.ttl`, so a
phone offline past the day never shows an old count. The banner counts as sent only when a phone accepted it: with push off, no device to send to, or one of the dispatcher's own pre-send skips (`claude_queue`, `bell_policy`, `superseded_before_push`; a failed device counter comes first) the day's claim is released
(a later run may try); after a device failure, no result at all, or any result it does not recognize, it is kept (no second banner). A device the push service skipped because its provider has no credentials (APNs, FCM or web push not configured) is a failure, not a skip: its claim is released and the run reports `push_not_configured`, so job health shows a banner lost for want of keys. The dispatcher marks a
throw in its push path (`pushFailed`; it leaves `push: null`, like a push that is off): a throw in its recipient lookup, or in the push
block before the first device's banner is built (the subscription lookup), reached no provider, so its claim is released; a throw after a
device send began may have reached a phone, so its claim is kept. Both are failures. A count, claim or delivery failure
throws inside the cron's `runExclusive` callback, so job health records the run as failed; a skip stays a success. The cron is `0 9 * * *` in `America/New_York` (`scheduler.js`). Each admin turns it off in Alert settings
(Alerts group, "Morning list: estimates to call today"). It sends nothing to a customer.

The owner's open-visit banner (owner 2026-11-04, "banner"): the evening open-visit nudge
(`server/services/tech-open-visit-nudge.js`; when it goes out: `evening-nudge-timing.js`, owner 2026-12-23) reaches the owner as a Waves Admin banner instead of a text. It is the
`open_visits_nudge` trigger, sent `pushOnly` to his own admin user only (`onlyUserIds`): no bell row, one banner per ET day
(the nudge's own per-technician claim), same words as the text; both open the alert cards on Schedule. It counts as delivered only when a phone
accepted it; otherwise the text goes out (only with `GATE_TECH_OPEN_VISIT_NUDGE` on). The owner can turn the type off in Alert settings (Alerts group,
"Evening nudge: visits still open"), which sends the text instead. It sends nothing to a customer.

"Finish Dana P.?" (owner 2026-12-23; no gate): `server/services/truck-left-stop.js` runs on each truck position the
Bouncie receiver handles. When the truck is over 400 m from a visit still marked On site, and was within 250 m of it since
the arrival, a 5-minute wait starts (owner 2026-12-23), counted from when the truck was last at the stop. If the visit is
still On site then and the truck has not come back, that visit's technician (the owner included) gets one Today card
(`truck_left_stop`) and one push whose tap opens the visit's closeout; the every-minute push sweep sends it. One per arrival (`dedupe_key`); none while a closeout waits out its 60-second undo. The card
goes by itself once the visit is no longer On site. It sends nothing to a customer.

Handled alerts leave the iPhone screen (owner 2026-12-23; no gate, needs Waves Admin 1.13 on the phone):
`server/services/shown-alerts.js` records each staff alert sent to such a phone (`push_shown_alerts`) with the bell row,
technician card or staff chat message it speaks for (`alertRef` on the notification a sender builds). Once that row is
read, done, dismissed or no longer in the feed, on any device, the alert comes off the phone: the open app asks every 30
seconds, and an every-minute sweep sends one background push per phone. A new staff push that writes a row must pass
`alertRef`, or its banner stays until it is tapped or swiped away.

Stuck-booking alert (owner 2026-11-05, "1, 2 and 3": the estimate page audit's fix 3 and fix 1's second step; no gate):
`server/services/estimate-stuck-alert.js` raises one standing bell per estimate (category `estimate_stuck`, dedupeKey
`estimate_stuck:<estimate id>`) when a customer gets stuck on the estimate page: the 90-day look-ahead found no times,
five date or Waves AI searches in a row came back empty, a time they picked expired with no booking, the time list
answered an error, or Approve was refused for a reason the page does not walk them through. The same row says when a
customer came back to an expired estimate. It rings at most once per Eastern day (the day is the `dedupeVersion`, and
`ringOnRefresh` rings only a new day); a second reason the same day rewrites the row without a ring. The same row reads
"<name> is still deciding" when the customer taps "I'm still deciding" on the estimate page and picks what would help
(owner 2026-11-21; `noteStillDeciding`, called by `recordEstimateStillDeciding` after its commit). The why is the reason:
"Wants a lower price.", "Wants to talk to a person first; the page said we will call." (or "the estimate has no phone
number", and then the page promised no call: the page promises it only when `noteStillDeciding` answers `callPromised`,
which needs this bell raised), "Is comparing other quotes.", "Says it is not the right time yet." or
"Picked Something else and gave no detail." This reason also rings over a row that says something else that day, so a
customer who asked for a call is never hidden behind an earlier stuck alert; a second still-deciding reason that day
does not ring (`metadata.decidingDay`), except the first request that day to talk to a person (`metadata.decidingCallDay`):
that one rings and reopens a row the office had marked done. A tap with no reason raises nothing. It raises on a live quote with no send stamp too. A ring also sends a
phone banner with the New lead sound (`bell-banners.js` kind `estimate_stuck`, 7:00 AM to 9:00 PM Eastern). The category
rings by default and the owner can silence it under Alert settings ("Customers stuck or still deciding on an estimate"); while it is
silenced nothing raises or refreshes (notifyAdmin reads the mute only on a fresh insert) and the 5-minute pass closes the
open rows. Bots, staff
browsers and the office network never raise it. The 5-minute estimate tick closes a row once its estimate is accepted,
declined or archived. Each date search, hold start and hold end is an `audit_log` row (`estimate_slot_search`,
`estimate_hold_started`, `estimate_hold_ended`) for the next booking audit. It sends nothing to a customer.

`server/services/live-call-early-summary.js` raises one bell row per call an office person (not the owner) answered, after it saves the call's early summary (category `live_call_next_step`, dedupeKey `live-call-next-step:<callSid>`, area Comms, who person; needs-you when the call left a next step, else an FYI row, written with `fyiRow`). Fixed words only, never call text (a spoken gate code, card or address has too many shapes to screen for a lock screen): headline "Comms — next step on Virginia's call" (or "read Virginia's call summary" when no next step), why "Open the call to see the next step and what was promised." Skipped when every admin turned its Bell switch off (bellWanted), and an internal test customer's call rings nobody (customerId in the metadata). The link opens the call in Communications. Phone banner (`bell-banners.js` kind `live_call_next_step`, 7:00 AM to 9:00 PM Eastern); no gate of its own (it rides `GATE_CALL_EARLY_SUMMARY`). Nobody is raised when the owner answered, the answerer's number is unknown, or the call has no `forward_acceptance`.

Alerts that wait for proof (owner 2026-12-27). A text of ours that only PROMISES something does not finish an alert:
- A staff text promising a visit, a move or a cancellation is stamped at intake with what the calendar must show
  (`sms_context.calendar`, `server/services/text-promise-calendar.js`). Only `scheduled_services` keeps it: no later text, no
  thumbs-up, no model. A move to a named day counts only on that day, and a visit that ran anyway is not a cancellation. The office hears two hours after the text, or at once when that would be in the quiet hours. A text naming
  two days, or a visit with no day or time, is left to the ordinary rules.
- While such a promise, or a promise of a quote not sent, is open, the relevance sweep closes no alert of that customer on contact
  alone (`server/services/admin-alert-open-promises.js`), unless the promise already has its own open alert. A staff text the reader
  has not read yet holds it for at most 20 minutes. A call-back ask is not held: any contact clears it (owner 2026-12-26).
- A callback on the open follow-up list (`followup-sla-watcher.js`) stays listed past its 24 hours until someone reaches the
  person, without ringing again, and the 72-hour quiet close leaves that list alone. The nightly age-out no longer ends it
  (owner 2026-12-30); a callback it expired before then still reads as expired on its list. A list a person marked done keeps nothing.
  A visit we promised to schedule stays listed the same way until it is booked or someone follows up.
- An accepted estimate that left nothing to do still rings, then closes a day later once nothing is left to schedule. The reschedule page's
  alerts (`reschedule-request`, `reschedule-left`) close when the visit is cancelled, run or moved by a person, the customer leaves, or a
  person contacts them. "Quote promised on call, estimate already open" closes from the Activity list when the quote goes out.
- `live_call_upset` closes when the call ends. `live_call_next_step` also closes once every promise of the call is kept.
- "See you then", a thank-you with a name in it, and "I was able to ... DONE!" need no reply.
- A promised follow-up visit is kept once the technician arrived on the promised day, even for a visit made before the call.

One alert per customer problem, and quiet nights (owner 2026-12-27, "fix alerts" points 3 and 4):

- Schedule banners (`tech_alert_office`, `tech-alerts.js`) rest from 9 PM to 7 AM; the row waits in the alert list, and no banner
  follows in the morning. The one exception
  is "leave now" (`bannerAnyHour`): the stop is due within minutes.
- A stop with several services is one "leave now". Stops at different addresses, or of different customers, stay separate.
- `live_call_next_step` closes once another alert covers the call: the lead, missed-call or voicemail alert raised after it, the next
  step of the same customer's next call within the hour, or the open follow-up list naming a promise of the call.
- "Follow up on viewed quote" takes over from "viewed their estimate", and another look rings nothing while it is open. "Send termite draft"
  is not raised while "estimate was not sent" is open for the same estimate.

Held technician estimate (owner 2026-11-09, technician estimate tool step 2b; under `GATE_TECH_ESTIMATES`, no gate of its own):
`server/services/tech-estimate-office-bell.js` raises one bell when a technician saves a NEW estimate that the office must check
first (`tech_estimates.office_first_reasons` is not empty), after the save commits. Category `estimate` with `bell: true`, headline
"Estimates — check <technician first name>'s estimate for <who>", link `/admin/estimates?estimateId=<id>`, done-when
`estimate_sent_or_closed`, dedupeKey `tech-estimate-office-first:<estimate id>` without `dedupeOpenOnly` (a closed row still holds the
key, so an estimate that never went out rings once and no `RERING` entry is owed). When a technician taps Send on one the customer
already has and the office must send it, the key adds `:<sent time>`: one bell per send, closed by the next send after the bell. The why names the first reason in a fixed order (a changed
fact, a one-time job over the limit, an engine line to review, a possible current customer); the full list is in `detail`. The
relevance sweep (class `tech_estimate_office_first`) closes the row once the estimate is sent, accepted, declined, expired, archived
or gone. A send that is only queued, in flight or failed keeps the row open, because the close is final. A failure to raise is
logged with ids only and never fails the technician's create. It sends nothing to a customer.

Phone-yes card bell (owner 2026-11-18 "ok go", phone-yes step 1, page v4; under `GATE_CALL_PHONE_YES_ACCEPT`, no gate of its own):
`server/services/call-phone-yes-bell.js`, run by the phone-yes sweep (every 10 minutes while the gate is on, after its filing and its
moot close), rings the bell once for each `call_phone_yes` card when it is filed, and once more while the card is open and time runs
short: an open estimate on the card expires within 24 hours, or the soonest visit to come that keeps the card open (a pest visit the
call booked, on the calendar and not linked to an estimate) starts within 48 hours, the edge included (a card filed at the edge
rings the time-short bell alone). Only a visit still to come (`pending`,
`confirmed`, `en_route`) makes time short: a visit parked for a new slot (`rescheduled`, which keeps its old date and time), under
way or done keeps the card open but is no time to ring for. Only a card with status `open` whose evidence
still matches it rings or is rewritten: the pass reads the card's state again under the lock (`cardState`), and a card with a
change not yet written (an estimate accepted, a yes taken back) or whose read fails rings nothing until a later run writes it.
While a call in the card's word window still owes a read, or the call with the card's yes is read again (the card's
`yes_rechecking` mark, which the moot pass sets; a resend can move the window past that call), the card rings nothing new (the
read may take the yes back, and the tap refuses meanwhile), but its open row still follows the card quietly. A ring held this
way is not spent: it goes out once the read ends.
The time short is read by the clock after the card's lock. A claimed card (`in_progress`) keeps its row until it closes. Nothing rings while every active admin has the type's Bell switch off in
Alert settings (no row, so no banner either; open rows are still rewritten and closed): the switch is read for each ring, under the
card's lock, by the rule `triggerNotification` writes a shared bell row by (`bellWanted`); a card that rang nothing meanwhile
rings once the switch is on again, if it is still open. Category `estimate` with
`bell: true`, headline "Estimates — check <who>'s estimate" (the why says whether the caller said yes, no yes was heard, or the
yes is being read again) or "check <who>'s booked visit" once an estimate on the card was accepted and the visit is not linked;
never "accept": the card's tap decides whether it can accept, checking everything again under its own locks when tapped, and no
bell can keep that answer true until the office taps. Subject the booking call, link `/admin/agents` (the card in Waiting and its tap), done-when `phone_yes_card_closed`.
Keys `call-phone-yes:<card id>` (filed) and `call-phone-yes-due:<card id>` (time short), both without `dedupeOpenOnly`: a closed row
still holds its key, so each key rings at most once and no `RERING` entry is owed. The filed row closes in the commit that writes the
time-short row (every pass retries that close, and a raise that wrote no row closes nothing), so a card has one open row; the close also
takes over a filed row a person already marked Done, so Reopen cannot bring it back beside the time-short row; a card filed when
time is already short rings the time-short bell alone, and nothing rings for a card after its time-short bell. Between rings the
open row is rewritten quietly when the card's words change (a yes taken back, an estimate accepted, the visit moved):
`refreshOnDedupe` with `ringOnRefresh` false, so no ring, no banner, and the row keeps its read state. The bell never stores the
caller's words (headline, why, detail or metadata), as the SMS reader's review bell keeps a text's words off its row: a spoken turn
can hold a gate code or a card number, no screen catches every form, and the why reaches a phone's lock screen. The why says the
caller said yes to pay per application and names the visit day; `detail` holds the card's summary and points to the card in
Triage, which shows the words. Each card rings in a transaction of its own that holds its call's
triage lock (the lock every card writer takes first; the ring takes it without waiting, as the tap does, so a card whose call
another change holds rings nothing this run and one busy call never holds up the pass) and reads the card and its evidence again
there, so a card the tap accepts, a person claims or a customer's accept changes while the pass runs rings nothing. A customer's own accept takes no
triage lock, so the ring also holds every row it reads FOR SHARE to its commit, as the tap does (`holdCardRows`: the customer's row,
whose numbers decide which unlinked calls are theirs, their estimates, their calls in the window the card's check reads, by id
the booking call and the call the yes came from (the check reads both by id, also when a resend moved the window past them), the
service catalog with the tap's own SHARE lock taken before the visits, the call's visits); a row changing right now skips the card this run
(NOWAIT). A call or a visit inserted meanwhile has no row to hold; the next run reads it. Each ring sends a phone banner with the New lead sound
(`bell-banners.js` kind `call_phone_yes`, 7:00 AM to 9:00 PM Eastern; a ring at night gets its own banner at 8 AM). The same pass closes
the rows of every card that is no longer open, listed again after the rings: accepted by the tap, resolved or dismissed by a
person, or closed as moot. With the
gate off the sweep does not run, so open rows stay as they are until it runs again. A failed ring is logged with ids only and is
tried again on the next run. It sends nothing to a customer.

Paid-at-the-visit receipt check (owner 2026-11-18, "the daily check"; no gate, read-only): `server/services/paid-visit-receipt-check.js`
runs hourly at :50 from 9 AM to 7 PM Eastern (scheduler job `paid-visit-receipt-check`, under `runExclusive`). A customer paid by
check at checkout; the dispatch check and cash tender sheets recorded it with `sendReceipt: false`, no receipt went out and nobody saw
it until the customer texted. It rings ONE bell per invoice that is `paid`, has no `receipt_sent_at` and no `receipt_sms_sent_at` (an accepted receipt text), is not archived, has a total above 0,
is not a payer statement child or payer-billed (stamped, or right now through `invoicePayerOwnership`: a payer assigned through
the visit or the customer default after the invoice was minted; an owner that cannot be verified fails that row closed), links to a visit (directly, or through its service record) whose `scheduled_date` is the Eastern day of `paid_at`, was paid
between 7 days and 2 hours ago, is not owned by today's closeout item (a completed visit
scheduled today already shows its `paid_receipt_not_sent` gap in `closeout_gaps_today`; that item covers today only, so this bell
takes over the next day), and whose customer is not an internal test customer and has not turned `payment_receipt` off in
`notification_prefs`. An accepted receipt email (`email_messages` with `trigger_event_id` `invoice_receipt:<id>`, or
`invoice:<id>:receipt` from the routed billing Email leg in `billing-channel-email.js`, and
status sent, delivered, opened, clicked, spam_report or unsubscribed (the last two only follow a delivered email), or a
`delivered_at` / `opened_at` / `clicked_at` stamp; every templated receipt send stamps it, the inspection-credit resend included), an
accepted receipt text (`findAcceptedBillingTextLeg` on the key `invoice:<id>:receipt`: provider-accepted rows only, send reservations
excluded), or a job
that delivered a leg (`email_result.ok`, `sms_result.sent`, read even on a job still running) is skipped: the customer has the
receipt. A `receipt_delivery_jobs` row still in flight (any status but `completed` or `failed`) holds it back; a failed job that
delivered nothing is a hit. A Text leg the visit summary carried (`carried_by_visit_summary`) but never got accepted is skipped only while the
queue's own carried-receipt alert (`CARRIED_RECEIPT_ALERT_PREFIX`, `summary-carried-receipt-email:<invoice id>`) stands for it, so one
invoice keeps one bell. Category `billing` with `bell: true` (billing is silenced by default), headline "Billing — confirm
<name> got a receipt", why "The $125.00 invoice was paid by check at the Nov 18 visit; no sent receipt is on record." (the invoice's
total, not the tender), link `/admin/invoices?invoice=<id>`. One wording for every hit: a send whose outcome is unknown (an operator
send held for reconciliation, a provider hand-off marked uncertain) may have reached the customer, so the bell never says none went
out, and no standing bell carries a stale instruction. The invoice's stamps are read again right before each raise (no row lock: a sweep never row-locks invoices).
Done-when `receipt_sent`, dedupeKey `paid-visit-no-receipt:<invoice id>` raised through `raiseAdminAlertWithReopen` (once per
episode; a person's Done stays done). Each run first closes every open bell whose invoice now has a receipt stamp, is no longer
paid, is archived or is gone, is billed to a payer now, whose receipt email or text was accepted or a job delivered it, whose carried receipt the queue's alert now covers, or whose customer turned receipts off since
(a job still in flight keeps it open). A lookup that throws fails closed for that row (no raise, no close) and the run throws at the end so
`job_health` shows it. No `RERING` entry is owed (no `dedupeOpenOnly`). It sends nothing to a customer.

**Newsletter Gmail check** (owner 2026-11-22, "gmail"; `server/services/newsletter-gmail-check.js`, hourly at :23, no gate). Gmail
sends no spam reports, so the spam-report stop cannot see an issue that Gmail filed as spam. For each issue (status `sent`, or
`failed` part way), 50 to 72 hours after it went out (the later of its `sent_at` and its newest mailed copy, so a resumed send
is judged from the resume), the check compares the share of delivered copies that Gmail readers opened with the share that all other
readers opened (`gmailOpenCounts` in `newsletter-sender.js`: opens by a person only, read from the SendGrid event log, where a
machine open is marked; a click is not an open). Every hourly run counts the same copies and opens, the ones of the issue's first
48 hours (the first run waits 2 more hours for SendGrid's last events), so the runs are one test and not 22. It raises one bell when Gmail's rate is under half of the other readers' rate
and chance does not explain the gap (under 1 in 100 by Fisher's exact test, which takes neither rate as exact); with fewer than 20
delivered copies in either group it gives no verdict.
Category `newsletter` with `bell: true` (newsletter is silenced by default), headline "Content — check Gmail delivery of
Waves Insider" (or "the Waves Newsletter"), why "Gmail readers opened 2 of 50 copies (4%); all other readers opened 20 of 40
(50%).", link `/admin/newsletter?tab=history`, done-when `report_read`, who `person`. dedupeKey `newsletter-gmail-check:<send id>`
with neither `dedupeOpenOnly` nor `refreshOnDedupe`: one bell per issue, and a person's Done stays done, so no `RERING` entry is
owed. A failed read or an alert that could not be written throws, so `job_health` shows it. It holds no send and sends nothing to a customer.

**A technician reported a no-show** (owner 2026-12-26; `server/services/tech-no-show.js`). One open row per visit and day, however
many taps: category `schedule` with `bell: true`, area Schedule, headline "Schedule — decide <name>'s no-show", why "<Tech> went today
and nobody was home.", link the visit on its day, subject the visit, done-when `admin_reviewed`, who `person`, dedupeKey
`tech-no-show:<visit id>:<date>` with `dedupeOpenOnly` (a report after Done rings again). It changes nothing on the visit, charges
nothing and sends the customer nothing. If the bell cannot be written, the technician is told to call the office.

**A technician cancelled a visit or a plan** (owner 2026-12-26; `server/services/tech-cancel-visit.js`, `GATE_TECH_CANCEL_VISITS`). Category
`schedule` with `bell: true`; the fee decision, whether the customer is texted and the note are in `detail`.

**A technician moved a whole plan** (owner 2026-12-26; `server/services/tech-move-series.js`, `GATE_TECH_MOVE_SERIES`). One row per move:
category `schedule` with `bell: true`, dedupeKey `tech-move-series:<series_moves id>`.

**A technician booked a plan, or a visit at a price they typed** (owner 2026-12-26; `server/services/tech-book-visit.js`,
`GATE_TECH_BOOK_SERIES`). One row per booking: category `schedule` with `bell: true`, area Schedule, headline "Schedule — check <name>'s new
plan" (or visit), why "<Tech> booked a plan from Jan 8, every 3 months.", `detail` the service, the day, the price and the usual price, link
the customer's record, subject the visit it was booked from, done-when `admin_reviewed`, who `person`, dedupeKey
`tech-book:<new visit id>`. One visit at the usual price rings nothing.

**A technician changed a plan** (owner 2026-12-26; `server/services/tech-change-plan.js`, `GATE_TECH_CHANGE_PLAN`). One row per change, `bell: true`,
who `person`, link the customer's record. The price: category `billing`, headline "Billing — check <name>'s new plan price", why
"<Tech> changed the plan from $117.00 to $99.50 a visit.", subject the plan's next visit, dedupeKey `tech-plan-price:<visit id>:<its row version>`. How often:
category `schedule`, headline "Schedule — <name>'s pest plan changed" (an FYI kept as a row), from `pest-frequency-change.js` with the old and new price, the dates replaced and the
dates booked, dedupeKey `pest-frequency-change:<version>`.

**A technician corrected a customer's name, phone, email or address** (owner 2026-12-26; `server/services/tech-customer-contact.js`). One row per change:
category `customer` with `bell: true`, area Customers, headline "Customers — check <name>'s new phone" (or name, email, address, or several), why "<Tech>
changed the phone on the record.", `detail` the old and the new value, link and subject the customer, done-when `admin_reviewed`, who
`person`, dedupeKey `tech-contact:<customer id>:<time>`: two changes are two rows. A save that changes nothing rings nothing.

**A technician added a customer** (owner 2026-12-26; `server/services/tech-add-customer.js`). One row per customer: category `customer` with
`bell: true`, area Customers, headline "Customers — check <name>, a new customer", why "<Tech> added this customer.", `detail` the phone and
address, link and subject the customer, done-when `admin_reviewed`, who `person`, dedupeKey `tech-add-customer:<customer id>`.

**A technician changed the price of an estimate** (owner 2026-12-30; `server/services/tech-price-terms.js`, `GATE_TECH_PRICE_CHANGES` for a raise,
`GATE_TECH_ESTIMATE_DISCOUNTS` for a discount, a setup-fee waiver or first-visit money off). One row per save that changes one of them, written with the
save, so neither is kept without the other: category `estimate` with `bell: true`, area Estimates, headline
"Estimates — check <Tech>'s price change for <name>", why "<Tech> changed the price: no discount to 10% off, “<reason>”." (the reason is left out when it does not
fit; `detail` always has every change, its reason, and the totals before and after), link and subject the estimate, done-when `admin_reviewed`, who
`person`, dedupeKey `tech-price-change:<estimate id>:<its version>`. A preview, or a save that changes none of them, rings nothing.

**A technician changed a visit's price** (owner 2026-12-23; `server/services/tech-price-changes.js`, `GATE_TECH_PRICE_CHANGES`). One row per
change, never folded into an earlier one: category `billing` with `bell: true`, area Billing, headline "Billing — check <name>'s new visit
price", why "<Tech> changed the Dec 23 visit from $135.00 to $110.00: <reason>" (the reason is left out of the why when it does not fit or
breaks a copy rule; `detail` always has it), link the customer's record, subject the visit, done-when `admin_reviewed`, who `person`,
dedupeKey `tech-price:<visit id>:<row version before the change>`. An item or discount a technician adds at checkout rings the same way when
it lands on a new invoice: headline "Billing — check <name>'s checkout", why "<Tech> added $45.00 to and took $20.00 off the Dec 23 visit:
<reason>", every line in `detail`, dedupeKey `tech-extras:<invoice id>`.

Since 2026-12-24 (#10858) both are on the quiet list (`LIST_KEYS` in `admin-alert-levels.js`): the row is written already read and does not ring.

**Broken jobs and look-ups** (owner 2026-12-30, "yes, build the alerts that way"). Each night after the failing-jobs check,
`server/services/broken-lookups-check.js` runs every free look-up of Ask Waves that needs no details, and runs a failure again a minute later. What
failed twice (unless the 7 AM check already reported its key as refused) is one engineering `broken` row for Claude (`ops-digest`, key `broken-lookups-check`, retired on a clean night) and one line in the
5:30 AM Morning Ops email until it is fixed. A new look-up goes on one of that file's lists; its test fails otherwise. The phone rings only when
what broke touches customers, money or the schedule: `server/services/broken-work-alert.js`, hourly from 7:05 AM to 10:05 PM ET on the external
heartbeat cron, reads failing jobs (two failures in a row, or a run that never ended) against its `RING_JOBS` and last night's look-ups against
`RINGS`. One standing row: category `system` with `bell: true`, banner kind `broken_work` (no banner from 9 PM to 7 AM, then one at 8 AM), dedupeKey
`broken-work`, who `either`, done-when `count_zero`, link `/admin/agents`. It rings when something new breaks and closes itself. Names
only, never error text.

**Stripe webhook health** (owner 2026-11-26, "shouldn't these all be admin notifications now"; `server/services/stripe-webhook-health.js`,
daily 7:04 AM ET, kill `STRIPE_WEBHOOK_HEALTH_DISABLED`). It replaced the daily FIX email to contact@. The check finds Stripe events the app
failed to apply (a ledger row with an error or an abandoned claim, no time window) and Stripe-side deliveries our ledger does not show; a check
that cannot finish (probe error, scan cap, key missing in production) is a finding too, because `job_health` tells nobody. One standing row:
category `billing` with `bell: true`, area Billing, headline "Billing — check 3 stuck Stripe events" (or "check N Stripe events we may have
missed", or "fix the daily Stripe webhook check"), why one plain sentence, link `/admin/invoices` (`/admin/settings?tab=integrations` when only
the check broke), done-when `count_zero`, who `either`. The event ids and types go in `detail`; stored error text and thrown error text never do.
dedupeKey `stripe-webhook-health`, raised through `raiseAdminAlertWithReopen` with `refreshOnDedupe`: it rings when it first appears and again
only when a new event or a newly broken check joins the set or the total grows, so one standing problem never rings daily. A clean run closes it
(`closeAdminAlertKeys`); a person's Done on a still-standing problem stays done. No `RERING` entry is owed (no `dedupeOpenOnly`).

**Knowledge gaps, weekly** (same ruling; `server/services/knowledge/knowledge-gaps-weekly.js`, Monday 8:43 AM ET plus hourly catch-up
through Tuesday, kill `KNOWLEDGE_GAPS_WEEKLY=off`). It replaced the Monday email. Exception-based: a week with no unanswered question writes
nothing (the old "none recorded" email was reassurance, not a signal). Category `knowledge` with `bell: true`, headline "Content — fill 12
knowledge gaps from last week", why "Most asked: “<question>”" (masked like every bell body; a plain line when the words break the section 3
rules), link `/admin/knowledge`, done-when `gaps_reviewed`, who `either`. The top 10 questions, who asked and the unrated count go in
`detail`. dedupeKey `knowledge-gaps-weekly:<ET date of the report week's end>`, with neither `dedupeOpenOnly` nor `refreshOnDedupe`, so the
catch-up ticks dedupe onto the week's row and a person's Done stays done. The 72-hour quiet policy retires an old week's row.

**Bad calls by lead source, weekly** (owner 2026-11-26, "ok build"; `server/services/call-bad-call-count.js`, Mondays 7:58 AM ET plus a 1:58 PM
catch-up, no gate: it sends nothing to a customer). One Leads row a week for the last Monday-to-Sunday week, raised under category `system` with
`bell: true`, headline "Leads — review last week's bad calls by lead source", why "<n> of <n> inbound calls were not a real prospect, across <n>
sources.", link `/admin/leads`, done-when `report_read`, who `person`. `detail` has one line per source: inbound calls, answered by a person, voicemail,
each bad-call reason and the median answer time in seconds. No customer name or phone number. dedupeKey `bad-call-count-weekly:<ET date of the report
week's end>`, so the catch-up dedupes onto the week's row. A week with no inbound calls writes nothing. The counts read `call_log.invalid_reason`
(stamped by `server/services/call-invalid-reason.js`), `call_log.source` (the dialed number's lead source, filled when the inbound row is created) and
`call_log.answer_seconds` (stamped when a person presses 1); a row older than those columns is judged at read time from the same number registry and the
row's own signals.

Turned off 2026-12-23 (#10815, `OFF_KEYS` in `admin-alert-levels.js`): the count still runs and is logged, and no row is written.

**Receipt lines that failed** (owner 2026-11-27, "build fixes", auto-buy audit 9a; `server/services/purchase-receipts/failed-lines-alert.js`, called at the end of the purchase-receipt restock sweep). A line that throws rolls back whole and leaves no `purchase_receipt_lines` row; the sweep retries it only while its email is inside the 7-day lookback, and `job_health` records the run as a success. A SiteOne invoice email whose read throws before any line is attempted is the same kind of silent loss. ONE standing row: category `inventory` with `bell: true`, headline "Inventory — check 3 failed receipt items", why "Their stock was not added; log it by hand if it is stock.", link `/admin/inventory?tab=products`, done-when `count_zero`, who `person`. `detail` lists up to 5 entries ("Vendor, date: product - masked reason", or "invoice email could not be read: Vendor date") and "and N more"; every open key stays in `metadata.failedLines` (about 250 bytes each, no cap). dedupeKey `purchase-receipt-failed-lines`, raised through `raiseAdminAlertWithReopen` with `refreshOnDedupe`: it rings when it first appears and again only when a NEW entry joins the set; the same set refreshes quietly. An entry stays counted past the lookback and drops only on positive evidence: a `purchase_receipt_lines` row exists for it under the same vendor and shipment key (the invoice number) from ANY email, by line number, or, one-to-one, by product text from ANOTHER email's row when that text is on exactly one recorded row and one failed entry of the invoice (a recorded sibling line with the same text never clears a failed one), so the other copy of an invoice counts (an email: only a row whose source email is that email), checked after both vendors ran, or this run recorded an outcome for that exact key (an email: read without throwing). Not attempting an entry is not evidence. Nothing left closes the row (`closeAdminAlertKeys`, `count_zero`); a person's Done stays done until a new entry fails, and a PERSON's Done (not the 72-hour quiet fall-off) marks every entry the row held as handled (`metadata.handledKeys`): a reopened row lists and counts only the new entries, and resolves when only handled ones remain. An entry whose email came before `PURCHASE_RECEIPT_SINCE` is retired (the physical count includes it). A line number from another copy clears an entry only with the same product text. If the alert cannot be saved the sweep throws after every line was processed, so `job_health` records a failed run and the next tick rewrites it. No `RERING` entry is owed (no `dedupeOpenOnly`).

**Weekly buy list** (owner 2026-11-27, "once a week look at upcoming appts, and buy for the entire week, based on current inventory";
`server/services/procurement/weekly-buy-alert.js`, job `weekly-buy-list`, Monday to Saturday 7:00 AM ET, no gate: it writes admin
notifications only and orders, texts and charges nothing). ONE alert for everything to buy (owner 2026-12-22, "one combined alert"): a part for
each technician (and for visits with no technician) with something to buy, a fertilizer-blackout hold or a warning for the Monday-to-Saturday
week, then "Also low" (`low-stock-list.js`: products low by the schedule's own rule that no list names, except one marked "Don't restock" in Inventory that no booked visit needs, with whole packs back to the low level),
then up to 12 products missing a count, unit or container size, which never raise the alert by themselves. Raised under category `system` with
`bell: true`, headline "Inventory — buy supplies, week of Dec 7" ("check" instead of "buy" when nothing is to be bought: only holds or
warnings), why "<n> products to buy, preferred store <supply store>, about $<total>, <n> unpriced; <n> held for the fertilizer blackout; <n> warnings to
check; <n> missing details.", link `/admin/schedule?cart=1` (opens the cart over the schedule), done-when `supplies_bought`, who `person`. A held line (N/P fertilizer, June 1 to Sept 30) is
not a product to buy. A line to buy with no price makes the total partial, and the body says how many lines it leaves out. `detail` has the
preferred store (`technicians.supply_store`), the week and one line per product ("2 x 1 gal Product from <vendor> (need N, on hand M, already ordered K)"; the vendor is the one whose price row set the pack and price, which may not be the store; "already ordered" is bought and not yet received), the estimated total, notes and
warnings (a lawn visit with no plan, visits of types the list does not plan yet, a house-mix product missing from the catalog). Estimate-slot
holds, moved, no-show and skipped visits are not counted. Taurus SC is left out of a visit's mix where the home's yearly label limit is reached or its count is unknown, as at close-out (visits at one home are judged in order of day, window start, id). One container's worth of each everyday pest liquid (CrossCheck, Taurus) should remain after the week, worked out as a volume company-wide, once, after every technician's purchase: on hand + on order + the volume bought - the week's need; under one pack size left adds one pack (the first technician with the need), otherwise nothing and no note. A liquid with no pack size on file gets a warning instead. Every read (visits, lawn forecast, Taurus yearly ledger, catalog, prices, on order) runs in one REPEATABLE READ read-only snapshot. A pack's cost is resolved as the Inventory price comparison resolves a row (`scoreVendorRows`: stated shipping and tax, the price-sync worker's landed unit price, a shipping estimate, a vendor shipping rule); a row whose delivery cannot be turned into a pack cost leaves the line unpriced with a note, never the sticker price; a stated-shipping row reads "plus shipping" only for a delivery charge its total does not hold (a hazmat fee, or a shipping estimate that is not the same figure as its shipping cost: a manual quote stores one shipping in both columns); a landed price with no stated unit has no delivered cost. Inspections and internal-only visits add no treatment demand and no forecast warning on the line and in the total. A technician's supply store picks the price row: a row whose `vendor_pricing.branch_name`, as whole words (case, spacing and punctuation ignored, no fuzzy matching), is part of the store text ("SiteOne Sarasota" matches branch "Sarasota") wins, within the product's set vendor when it has one; a store text with words beyond the branch name is taken to name a supplier, and then the row's vendor must be one of those words too; with no such row the usual pick stays and the line says "price not from the store's branch". A pack sold by item count is costed with its delivery like any other pack (never a bare sticker total). An order with no unit counts in the product's stock unit, as Receive reads it. The Team tab sends `supplyStore` on save only when the admin changed it. The lawn forecast drops finished, moved, skipped and no-show visits and estimate-slot holds before its 300-visit limit (`narrow`). A caught database error around a read inside the snapshot (the Taurus ledger, a forecast plan) runs in a savepoint, so the snapshot stays usable. The alert writer is given a hash of the signature as `dedupeVersion`, so a change the text does not show (a product swapped, a shortage growing inside the rounding) still refreshes the row and its metadata. A lawn visit whose plan gave no usable amounts counts as "no usable plan" on its technician's list (its need is unknown, not zero). An order still being placed, or parked for review after submit, counts as on order but keeps a warning on the list until it settles. dedupeKey `weekly-buy:all:<ET Monday>`, with
`refreshOnDedupe`, raised through `raiseAdminAlertWithReopen`. Monday raises the week and closes every earlier week's alert. Tuesday to Saturday
recounts from today: a list that gains a short product or more packs than the alert last stated rings once more (packs are compared only when both sides are whole packs of the same size, otherwise the short amount in stock units); any other change to what the
alert says (a store, pack label, price, note, warning, or a smaller need) rewrites it quietly; an identical list writes nothing; a list with
nothing left to buy and no warning closes (`closeAdminAlertKeys`). A person's Done stays done until the list grows.
Read-only preview: `node server/scripts/weekly-buy-list.js [--json] [--date YYYY-MM-DD]`.

Retired 2027-01-01 (#12576): Taurus SC in the weekly buy list. Navigator SC takes its place in the visit mix, the yearly-limit check and the spare container.

**Automatic restock request open over 7 days** (owner 2026-11-27, "build fixes"; `server/services/procurement/stale-request-alert.js`, run by the
server's daily `runVendorOrderDispatch` reconcile step, no gate: it writes admin notifications only). One standing bell per request from the
auto-reorder sweep (`source` `auto_reorder`, any status but received or cancelled) older than 7 days. Category `system` with `bell: true`, area
Inventory, headline "Inventory — check the <product> restock, open N days", why "Open since Nov 23; no order recorded, check the Sticker Mule account." (an order may exist that the portal never recorded: an ambiguous submit, or one placed by hand) (or "marked ordered,
nothing received"), link `/admin/inventory?tab=restock&requestId=<request id>` (the tab loads that row), done-when `request_closed`, who `person`. dedupeKey `restock-open:<request id>`, raised
through `raiseAdminAlertWithReopen` with `refreshOnDedupe` and a `ringOnRefresh` that is always false: it rings once, the day count then refreshes
the row quietly, and a person's Done stays done. Each run closes (`closeAdminAlertKeys`) the alert of a request that is received, cancelled or
gone. It does not overlap `macWatchdog` (a SiteOne request the Mac did not touch for 30 hours goes to the office); this one reports any
automatic request that stays open a week, whatever stalled it. No `RERING` entry is owed (no `dedupeOpenOnly`).

The auto-order park alert (`auto-order:<ledger id>:<version>`) of a park BEFORE the buy click (`server/services/procurement/order-dispatch.js`) says
"The robot stopped before buying: <reason>. Buy it yourself and press Mark Ordered, or press Cancel and the next morning check opens a fresh request."
Nothing retries on its own: only a dry-run park is re-claimed. Cancel is open on such a park. A park after the click ("Do NOT re-order") refuses both
Mark Ordered and Cancel while its order is unrevoked. One rule decides "an order may be out" everywhere (`maybePlacedSql` / `isMaybePlaced` in order-dispatch.js):
unrevoked AND (`placed_at` set OR the error is a post-submit reason). It also drives the sweep's hand-off after a gate closes, the claim guards, the month's spend,
the on-order list, bell re-rings, Record vendor cancellation (service, route and the Restock tab's `order.outstanding`).

**A technician asked for a product** (owner 2026-12-21, the Inventory Order tab; `notifyTechRestockAsk` in `server/services/inventory-operations.js`).
One bell per NEW ask, from the Order tab or the visit card's "Add to order list"; asking for a product that is on the list already rings nothing.
Category `alert` with `bell: true`, area Inventory, headline "Inventory — Sam asked for Taurus SC", why "Sam asked for 2 × 78 fl oz of Taurus SC.", link
`/admin/inventory?tab=restock&requestId=<request id>`, done-when `restock_request_closed`, who `person`, dedupeKey `tech-restock-ask:<request id>`.
It is written in a savepoint of the request's own transaction, so a failed bell never loses the ask. It closes (`closeAdminAlertKeys`) when the office
works the line (Bought, Receive, Close already counted, Cancel) and when SiteOne invoices cover the amount asked for
(`server/services/purchase-receipts/order-list-close.js`). No text, no email, no phone banner.

Since 2026-12-23 (#10815) this row is on the quiet list too: written already read, with no ring.

## 7. How to raise one

`composeAdminAlert(spec)` is pure. It validates the eight parts and returns
`{ headline, why, link, metadata }`, where metadata carries:

```
metadata.area        one of the nine Areas
metadata.severity    needs-you | broken | fyi
metadata.subject     { type, id }
metadata.doneWhen    predicate name
metadata.who         person | claude | either
metadata.buttons     { kind, items } when the spec has buttons (section 2, part 9)
```

Then, by severity:

- **`needs-you`**: `raiseAdminAlert(category, spec, opts)` composes and calls
  `NotificationService.notifyAdmin(category, headline, why, { ...opts, link, metadata })`.
  `category` stays the emitter's own, because notification preferences and the bell policy
  key on it. `opts` are `notifyAdmin`'s own (`dedupeKey`, `refreshOnDedupe`,
  `ringOnRefresh`, `trx`, `bell`).
- **`broken`**: the Activity feed reads `ops_digest` rows only, so an engineering finding
  goes through `deliverOpsDigest` (`server/services/ops-digest.js`) with the composed
  `headline` and `why` as its `headline` and `summary`, `audience: 'engineering'`, and
  the full finding as `text`. `raiseAdminAlert` refuses a `broken` spec and says so.
- **`fyi`**: `raiseAdminAlert` writes nothing and returns
  `{ id: null, suppressed: true, reason: 'fyi' }`. An FYI fact belongs on its page.
  The one exception is an emitter the owner has ruled should leave a row: it passes
  `fyiRow: true` in `opts` and the FYI is written like a `needs-you` row, with
  `metadata.severity` still `fyi` (search `fyiRow: true` for the emitters that do).

A rule violation never costs an alert. Outside tests, a `needs-you` spec that breaks the
rule still rings, with its headline cut to 60, the structured fields that are valid
(area, severity, subject, done-when, who) kept, a link the rule refuses dropped, and `metadata.ruleViolations` naming the
rules it broke, and a warning is logged with the category and rule names only. Under
`NODE_ENV=test` the same violation throws, so the emitter's own tests catch it.

A why that quotes a customer's own words (a service request, a text) can trip the
section 3 checks through no fault of the emitter. That is the fallback's job; do not
rewrite what the customer said to get past it.

## 8. For Claude specifically

Read what is open in one call instead of reading alert text and guessing. Each item comes
back in the shape of section 2: area, headline, why, severity, link, subject, done-when,
who. Pick the ones a session may fix alone with `who=claude` (exact: it returns `claude` only,
never `either`, where a person still approves; `who=either` lists those; section 5 says what each
may do), and never resolve a `person` item.

- Route: `GET /api/admin/needs-me?who=&area=&limit=` (`server/routes/admin-needs-me.js`),
  scoped to the caller's role like the bell list.
- Intelligence Bar tool: `needs_me` (`server/services/intelligence-bar/needs-me-tools.js`).
- One alert in full: `explain_alert` in the same file (`server/services/alert-explain.js`), behind **Explain** in a bell row's
  More menu (office logins; owner 2026-12-23, "ok build steps"). It says who the alert is about, whether it is still true
  (`no` only from a live rule of `admin-alert-relevance.js`, a live count or the saved close reason; `yes` only from a live
  count; `not_settled` when a rule looked and found nothing that settles it; else `cannot_tell`), and one next step.
  The tap sends fixed words and the alert's id, never its title: a title can hold a customer's words.
- CLI: `railway run --service Postgres node ops/agents/needs-me.js --who claude`
  (`--json` for the full object). It always gives each alert's customer id ("Customer id:" under the row, `customer`
  in JSON), read from the record behind the alert; the route and the bar tool do so too. The id only (Codex security review): a customer sets their own name, so a session that reports on an alert
  reads the name from the record, as data, and names the customer in its report. A row the owner sent from the bell ("Send to Claude") carries `sent: true`: the Mac launcher gives it its
  own tab.
- All three are one reader, `listNeedsMe` in `server/services/needs-me.js`. It lists open
  admin rows that are not done, including Activity-feed rows (the bell never shows those; they
  carry `activityOnly: true`, and engineering `broken` findings are among them), and the
  dashboard's standing counts, which are `needs-you`, `person`, done when the count is zero.
An `ops_digest` row for the `fyi` audience is severity `fyi` and is never listed. An alert
carries `detail`, the full finding (bounded to 2,000 characters; an engineering digest's
diagnosis may live only there); when the row has no body, `why` is the first sentence of it.
Every open row joins one global order (no scan cap: the walk reads only what classifying and ordering need, and body/detail are read for the returned page alone). A digest already marked `resolved` is closed even without `done_at`. A source that partly fails says so in `warnings`: a dashboard queue that threw is named
(`{ source: 'dashboard_alerts', generator, error }`) instead of reading as empty.

**Unsorted** (owner 2026-10-01): a raw `notifyAdmin` row with no stamped severity that is
neither an `ops_digest` nor a registry event (`metadata.triggerKey`) carries no signal for work
versus note. It is listed with `unsorted: true` and `severity: null`, after all known work, and
is left out of `total` and `counts`; `unsortedTotal` counts it. The bar tool returns these in
`unsorted`, the CLI under its own heading. A source leaves the pile by raising through
`raiseAdminAlert` (or the trigger registry).
An older raw call may stamp `area`, `severity` and `who` in its metadata instead, with its title unchanged, because closers match
on titles and keys (owner 2026-12-28: the quote bells, new leads by email or calculator, accepted-plan schedule reviews, first
visits to bill by hand, edited reviews). It stamps no `doneWhen` unless a rule really closes it.

An item with `derived: true` comes from an older raw `notifyAdmin` call that never stamped
the eight parts (a dashboard standing condition is not one of these: it is `derived: false`).
**Claude needs the owner** (owner 2026-12-28 and 2026-12-30; `server/services/intelligence-bar/approvals-bell.js`). It rings for a change Claude asked for and
for a check a chat answered with something he must do (`server/services/agent-checks.js`). A repeating job neither Claude account started, or that did not finish in its hours, is answered by the portal and rings the same way (`server/services/claude-jobs.js`). Category `system`, owner login only
(`ownerOnly`), headline "System — see what Claude needs from you", why "It asked for a change, or a check found something for you.", link `/admin/agents?tab=needs-you`,
done-when `requests_decided`, who `person`, dedupeKey `approvals:<login id>`. One row for the page, not one per request: each new request rings
on the same row. It closes when the last request is confirmed or dropped and no check waits on him, and neither the 3-day nor the 30-day rule closes it. The words name no
request, so nothing on it goes out of date.

**A technician added or changed a gate code** (owner 2026-12-27; `ringGateChange` in `server/services/technician-gates.js`, raised by the `/mine` writes of
`server/routes/admin-neighborhood-access.js`). Category `access_codes`, headline "Schedule — check the gate code at Alder Run", why "<technician> changed a gate
code.", link the neighborhood on Gates, done-when `code_checked`, who `person`, dedupeKey `gate-code-by-tech:<entry id>`. Each change rings, on the same row for the
same entrance. The office confirming, changing or retiring that entrance closes it. The code is live either way, and the bell never carries it.

**A gate code saved at a home with no neighborhood** (owner 2026-12-20, "save the code to the home, but also let admin know that you
need to add the neighborhood"; `server/services/visit-home-gate-code.js`, raised by `POST /admin/neighborhood-access/visits/:visitId/entries`
when the stop is in no active neighborhood). The code is saved as that home's own standing gate code and is live at once on that
customer's stops. One bell per home: category `access_codes`, headline "Customers — add Sample Owner's neighborhood", why "A gate code was
saved at this home on a visit; other stops there get it once the home is placed.", link the customer's record
(`/admin/customers?customerId=<id>`, where the neighborhood picker is), subject the customer, done-when `home_placed`, who `person`,
dedupeKey `home-gate-code-unplaced:<property id>` (a second code at the same home dedupes onto the open row). It does not ring when the
office already decided the home's neighborhood (`neighborhood_source = 'office'`, linked or cleared). The office pick
(`PUT /admin/neighborhood-access/properties/:propertyId/neighborhood`, a link or a clear) closes it (`closeAdminAlertKeys`); a home the
county lookup places later keeps its row until a person marks it done. The bell never carries the code.

**A gate reported from a visit** (owner 2026-12-31, one tap marks a gate resident-only for everyone, "with the office told after";
`server/services/gate-report-bell.js`, raised by `POST /admin/community-gates/visits/:visitId/report` for the outcomes resident only,
closed and guard turned away, whoever sent it). One bell per neighborhood: category `access_codes`, headline "Schedule — check the
entrances at Sample Lakes", why "A technician reported a gate there on a visit.", link Gates > Entrances, where the pins are listed by neighborhood
(`/admin/dispatch?tab=gate-codes&view=entrances`), subject `check` `gate-report:<neighborhood id>`, done-when `entrance_checked`,
who `person`, dedupeKey `gate-report:<neighborhood id>`, open rows only (a second report dedupes onto the open row; one after the bell closed rings a new one). The office adding, changing or
removing an entrance in that neighborhood closes it (`closeAdminAlertKeys`). The bell never carries a code, a label, a note or a place.

Its area is inferred from the admin page its link opens, else from the category, its severity is `broken` only for a
`FIX` digest (for a digest with no stamped kind, the legacy title prefix decides: `FIX:` broken,
`ACT:` / `[Review]` needs-you, `FYI:` / `OK:` fyi and left out), a registry event whose rule declares severity `fyi` (a payment received, a job completed) is `fyi` and left out, its who is `person` (an engineering digest is `claude`), its subject is read
from the ids in its metadata, and its done-when is unknown. Treat those as best guesses and
read the record behind the link before acting.
