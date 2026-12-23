# Call-extraction hardening runbook

Context: an inbound call (human-answered by Adam) for a bed-bug job produced a
lead with **no last name** and an **unverified, wrong service address**
("7620 Charleston St, Sarasota"). Root cause: the live lead/customer write uses
the **legacy V1 extraction**, which persists whatever address/name the model
returns with **no validation**. The V2 stack (Google Address Validation +
structured triage flags) already runs on every call but in **shadow**
(`CALL_EXTRACTION_V2_ENABLED=true`, `CALL_EXTRACTION_V2_DRIVES_ROUTING=false`),
so none of it touched the live record.

This runbook covers the three hardening layers.

---

## 1. Address-validation bridge (shipped in this PR)

While V2 is in shadow, the live write now consumes **just** the already-computed
Google verdict (`v2AddressValidation`) — no appointment/routing changes:

- **Auto-correct** — when Google decisively accepts/corrects an in-area premise
  (`validated_accept` / `corrected`), the normalized address (e.g. the fixed
  ZIP/street) is written into both the customer and the lead.
- **Flag, don't silently persist** — when a street was given but Google can't
  resolve it (`missing_component` / `ambiguous` / `confirm_needed` /
  `out_of_service_area`), the raw address is kept **and** the call is flagged:
  - lead AI-triage activity gets a `⚠ CONFIRM BEFORE DISPATCH: …` line,
  - `leads.extracted_data.needs_confirmation` records the reasons,
  - `call_log.review_status = 'open'`.
- **Identity signals** on real (hot/warm) prospects — `caller_not_authorized`
  (caller arranging service for someone else, e.g. Elaine for her fiancé Martin)
  and a missing surname are added to the same `needs_confirmation` list.
  Exception (owner ruling 2026-09-26, call 17ed9362): a `real_estate_agent` or
  `lender` arranging a WDO inspection with a confirmed time on the call is an
  authorized caller — `isAuthorizedWdoArrangerBooking` in `call-triage-flags.js`
  keeps `caller_not_authorized` off this list too, in both the enforce path
  and this shadow bridge. A `home_buyer` (schema 1.15.0: a buyer under
  contract, not the owner yet) ordering their own WDO inspection is covered
  the same way (owner ruling 2026-09-26). A `family_member` (schema 1.18.0: a
  relative of the homeowner/resident — grandchild, child, parent, sibling,
  in-law — booking service AT THAT RELATIVE'S home) with a confirmed time is
  also authorized, for any service type — `isAuthorizedFamilyMemberBooking`
  (owner ruling 2026-09-28, live miss call f5a54dbd). Every other third-party
  relationship is unchanged.
- **Disclaimed caller ID** — `callback_number_needed` (schema 1.14.0, live miss
  2026-09-25, call 6fee5f34: "this is our office line... they don't pick up, I
  pick up, and then text"). The model sets `caller.caller_id_disclaimed = true`
  (with `caller.phone_note` carrying the caller's own words) when the caller
  explicitly says the incoming Twilio ANI is NOT their own number — a shared
  or office line. `computeDeterministicTriageFlags` (`call-triage-flags.js`)
  raises `callback_number_needed` when that's true AND no spoken callback
  number also covers it (`phone_source` not `spoken`/`both`). It's advisory
  to the APPOINTMENT (not in `BLOCKING_TRIAGE_FLAGS` — the visit still books
  off the ANI, which is the only key available) but hard-blocks the
  confirmation/reminder SMS leg for that call (`call-recording-processor.js`
  forces `v2SmsBlocked = true` when the flag is present, regardless of what
  TCPA consent decided — someone else answering that line never gave THIS
  caller's consent). The hold is keyed on the NUMBER, not the visit: the
  processor records the disclaimed number in `disclaimed_number_holds`
  (`disclaimed-number-holds.js`), and every SMS — `sendCustomerMessage`
  (step 6.45 + its provider-boundary recheck) and `twilio.js` `sendSMS`'s
  final dispatch, so legacy direct callers too — is refused
  (`CALLBACK_NUMBER_HOLD`, retryable; read errors fail closed) while an
  uncleared row exists for its destination. Visit notices with an email on
  file fall back to email. Only resolving the `callback_number_needed` card
  clears the row; a customer phone edit clears nothing (the new number just
  has no hold). Never auto-resolved (human verdict only, same as
  `missing_unit_number`) — the office gets a real cell number on the
  callback. The new customer this call creates also gets a `crm_notes` stamp
  (`callerIdDisclaimedNoteText` in `extraction-compat.js`) marking the phone
  unverified, since there is no dedicated phone-verification column for
  "not this caller's number" (distinct from `customers.line_type`, which is
  Twilio Lookup's physical mobile/landline/VOIP classification). CSR Coach
  also appends a deterministic coaching line ("Caller said this number isn't
  theirs — ask for a cell before ending the call") when the call ends with
  the flag set and no cell captured.
- **Line that cannot get texts** (schema 1.25.0, owner ruling 2026-10-08, CARD-ONLY) —
  `caller.ani_cannot_text` + `caller.text_phone_e164`. A deaf relay service, an office
  landline, "you can't text this one". It is NOT `caller_id_disclaimed`: the caller still
  owns that line for calls, so the disclaimed consumers (crm_notes stamp, CSR coaching,
  the booking-link `caller_id_disclaimed` skip) never read it. **Automation never uses the
  dictated text number**: no `customers.phone`/`secondary_phone` write, no confirmation or
  booking-link text to it (a caller can name any third party's mobile, and a text number in
  `customers.phone` would make callbacks and collections dial it). Instead:
  `computeDeterministicTriageFlags` raises `callback_number_needed` for the call, which arms
  the existing number-keyed SMS hold on the calling line (confirmation, reminders and every
  other sender skip it; a customer whose `customers.phone` is that line is held with it).
  The booking-link lane skips (`ani_cannot_text`). The processor files one advisory
  `text_number_differs` card for a new or an existing customer (payload `ani_phone`,
  `text_phone` only when dialable, `customer_phone`, `note`: "caller said this line cannot
  get texts — texts go to X, calls to Y; update the customer's phones"). The
  `callback_number_needed` card is dropped for this case (same ask), kept if the caller also
  disclaimed the number. `text_number_differs` has its own Resolve; a call verdict on a
  sibling card does not sweep it. RESOLVE ("Resolve when the phones are updated — the calling line stays blocked for texts") keeps the
  number-keyed SMS hold on the calling line and lifts only the visits' clearance; DISMISS just closes
  the card (nothing changes). Exactly ONE action releases the hold: the card's own "Line can get texts"
  button (confirm copy "Texts to <number> will resume"; `PUT /:id/resolve` with `line_can_get_texts: true`),
  so a line wrongly marked no-text is never held forever (the button stays on a card already closed by Resolve or Dismiss: version-checked, the card stays closed). Both cards of a no-text hold carry
  `payload.no_text_hold` (stamped in `call-routing-gates.js`): closing `callback_number_needed` on a
  marked card never releases it, in either close order and whatever the text card's state; the
  explicit action also defers to a plain disclaimed `callback_number_needed` card that is still open.
  The card is version-bound (`expected_updated_at`). Same tech-or-admin access as the
  `callback_number_needed` card. A call
  vetoed for spam, out-of-area or do-not-contact gets neither the hold nor the card in ENFORCE mode;
  in SHADOW mode the legacy pipeline still runs, so the hold is armed regardless, and the
  `text_number_differs` release card is filed WITH it in the same transaction (a hold never exists
  without the card that releases it). A non-workable voicemail that says the line cannot get texts
  arms the hold and card too; spam does not. The model sets `ani_cannot_text` whenever the caller says the
  line cannot get texts, with or without another number; it is independent of `caller_id_disclaimed`
  (both are set for a borrowed line that cannot get texts) (prompt v30). "Line can get texts" while
  this call's "not my number" card is still open closes the text card but keeps the hold, and the
  inbox says so. The inbox shows
  the customer's live phone, with the phone at the time of the call only when it differs. The appointment-contact backfill never saves a no-text
  line into a blank `customers.phone`. The office updates the phones by hand.
  **Held lines.** The Resolved and Dismissed tabs show only the newest 100 cards, but the number-wide hold
  outlives its card, so the inbox has a "Held lines" panel (chip next to the status tabs) backed by
  `GET /admin/triage/held-lines`: every active hold row whose call has a `text_number_differs` card, newest
  first (limit 500), with the newest such card per call. One row per line; its "Line can get texts" button and
  confirm are the card's, and it calls `PUT /admin/triage/:id/resolve` with `line_can_get_texts: true`
  on that card, then reloads. **Lock order for every line release** (`releaseNoTextHold`, shared by the open-card
  and closed-card paths): the per-call `lockTriageCall`, then a phone-wide
  `pg_advisory_xact_lock(hashtext('no_text_line:' || E.164))` for each line the call holds (sorted), and only then
  the hold rows and visit rows. The ARMING path takes the same lock in the same order: `armDisclaimedNumberHold`
  (the one writer that arms or re-arms a no-text hold, and the card write it carries) takes `lockTriageCall`, then
  `lockNoTextLines` for its line, then the claim fence and the hold upsert. So a release of line L that began first
  cannot clear a hold another call arms on L after it (the arm waits for the release to commit), and a release that
  starts after the arm sees the new hold with its card. Two staff releasing one shared line from cards on different
  calls queue on the phone lock instead of taking row locks in opposite orders. **Which lines:** a call can hold several lines. The
  panel sends `line_e164` with the request: only that line is released, on the call and on every other call that holds
  it, and a line the call does not actively hold is a 409 `NO_TEXT_LINE_NOT_HELD`. The inbox card sends no line and
  releases EVERY line the call ACTIVELY holds (each under its own phone lock, sorted), never "the newest" and never a line the call already released (that line may have been re-held by another call); with none active the card still resolves and `lines_released` is empty; for the usual
  one-line call that is the same single line. The reply lists `lines_released`.
  **Visits:** releasing some lines of a call stamps the call-wide clearance (`call_sms_cleared_at`) only on visits whose
  customer phone is not a line the call still actively holds (the visit evidence helper reads "stamped, not cleared,
  active hold on the customer's phone" as held); those visits clear when their line is released. **Shared lines:** the
  release checks the LINE, not only the clicked call: if ANY active hold on the line (a no-text hold, or a call that
  only disclaimed the number) belongs to a call with an unresolved "not my number" card, that line is not released on
  any call, the card still resolves, and the reply says `release: 'deferred'` with `lines_blocked`. **Sibling calls:** when a release clears a hold on ANOTHER call, that call's card for the line is settled in the same
  transaction (`settleSiblingTextCards`): a legacy card is bound to the hold being cleared first (its provenance is then
  immutable), then the call's open `text_number_differs` card is closed (resolved, note `line released from ***1234 via
  call <id>`) unless it is still bound to another active line of that call, and `call_log.review_status` follows. Both writes pick
  their rows with `FOR UPDATE SKIP LOCKED`: a transition locks its own card row first and the line lock after, so waiting
  here on a card row a sibling's transition holds would deadlock against it. A locked card is being transitioned by its
  owner right now; that owner's release then finds its hold already cleared and resolves its own card normally. If that
  release names the line (`line_e164`, the panel), a line this call held and no longer holds is treated as already
  released: no lock, no propagation, reply `release: 'ok'`, `lines_released: []`, `already_released: [line]`, and the
  card resolves. Only a line the call never held (or still holds as ownership-only) is a 409 `NO_TEXT_LINE_NOT_HELD`.
  `call_log.review_status` for the sibling is recomputed by locking the `call_log` row first and running the UPDATE as a
  new statement (`recomputeCallReviewStatus`): under READ COMMITTED a single UPDATE with a subquery counts cards from the
  snapshot taken before it waited for the row lock, so two concurrent resolutions could both write `open`; the same lock
  is taken by the transition's own review-status sync. A later
  ownership-only re-arm of that call is then neither listed nor cleared by that card. **Access:** `GET /held-lines` and a
  resolve that names a line (`line_e164`) are admin-only (403 for technicians); the inbox-card release with no line
  keeps its existing reach. The panel shows
  the same warning when any call on the line is blocked.
  **What counts as a no-text hold:** a hold row (one per line and call) with a `text_number_differs` card bound to its
  CURRENT arming. The binding is exact per (line, arming): the card carries
  `payload.hold_bindings = [{ line_e164, held_at }, ...]`, the hold row's own canonical `phone_e164` and full-precision
  `held_at`. A call can hold several lines but has one open text card, so `stampOpenNoTextCards` APPENDS one binding per
  card write: the line and arming that write is for (`afterArm` hands in the `held_at` the arm returned), never every
  active hold of the call. An ownership-only hold on another line of the same call stays unbound, so a card filed for
  Y cannot release X. A card write for an arming it already lists appends nothing; a refresh keeps the list via
  `refreshedCardPayload`. The card is built before the hold row gets `held_at = now()`, so no `created_at`
  comparison can bind them, and no phone matching is involved for stamped cards (the hold row names the line). A hold
  released and re-armed later (ownership-only, or a new no-text pass) has a new `held_at`, so an older closed card no
  longer binds: the hold is not listed and "Line can get texts" does not clear it. One predicate
  (`NO_TEXT_CARD_FOR_HOLD_SQL`) drives the list, the cross-call release, the lines a release may touch and the closed-card
  version check: a card is superseded when a newer card is bound to the same line. The list has one row per line (the
  newest hold, with `calls_on_line` and `line_since`) and the 500 cap applies to lines; its blocked flag is the whole
  line's (`lineOwnershipBlockSql`, the same predicate as the release check).
  **Legacy cards** (filed before the bindings, no `hold_bindings`): a legacy card binds only when the match is
  unambiguous. The hold is of the same call, on the card's line, armed within 5 minutes of the card's `created_at`
  and not after the card closed (`resolved_at`), and no other unstamped card of that call ON THE SAME LINE fits the same arming (an X card and a Y card of one call do not
  compete).
  A card that fails any of these binds to nothing: it is not listed and releases nothing. The line match is the hold
  writer's own rule (`holdPhoneKey`: `toE164`, accepted only when `isLikelyE164`), in SQL as `holdPhoneKeySql`; a
  `+` number keeps its country code and needs 10 to 15 digits, any other input with at least ten digits is
  `+1` plus its last ten, so `+44...` and `+55...` never match and an unprefixed 11 to 15 digit value matches the
  hold the writer stored. The Postgres suite runs the SQL and `holdPhoneKey` over one fixture list and asserts they
  agree. Limit: a hold row keeps only its latest `held_at`, so earlier armings of one (call, line) cannot be counted;
  the close time and the one-card-per-arming check are what rule out a later re-arm. To make legacy cards exact, the
  owner runs the one-time backfill (dry run is the default; do not skip the dry run):
  `node scripts/backfill-no-text-card-bindings.js` lists the cards it would stamp (card id, call id, number of lines;
  it never prints a phone number), the cards it reports as `unbound: ambiguous`, and how many stay unbound; `node scripts/backfill-no-text-card-bindings.js --apply` writes
  the bindings in one transaction. It stamps each unambiguous legacy card with the hold of its own call and line
  armed within 5 minutes of it, skips ambiguous ones, is idempotent and skips stamped cards. The Postgres suite
  `no-text-held-lines-postgres.test.js` pins all of this with the processor's real order (card first, hold after).

- **Multi-property / occupancy signals** (the customer model is one-address-per-
  profile, with no rental/primary field):
  - `rental_or_tenant_occupied` — a tenant / property-manager caller, or an owner
    calling about their tenants ("my tenants have ants"). Office plans property
    access and decides whether to tag it a rental.
  - `second_service_address` — a returning caller gave a service address that
    differs from the one on their customer record (e.g. a landlord's rental at
    12338 vs. their own home at 12398). The address is NOT overwritten — flagged
    so the office captures the second property instead of dropping it.

Spelled-out names/emails are now authoritative in both extraction prompts: when a
caller spells "B-I-V-O-N-A" / "V as in Victor", the spelled letters win over the
phonetic word ("Bavona"), and "first name dot last name" emails are built from the
spelled parts — so estimates stop bouncing on a misheard address.

Decision logic is the pure, unit-tested `deriveCallReviewBridge()` in
`server/services/call-triage-flags.js`. The bridge **auto-disables** the moment
routing is promoted (it is guarded on `!CALL_EXTRACTION_V2_DRIVES_ROUTING`), so it
never double-acts with the enforce-mode gate.

### 1b. Garbled-street recovery + email garble guard (2026-07-03)

Validation alone can't fix a phonetic mis-transcription — the caller said
"5039 **Seafoam** Trail" (Lakewood Ranch), the transcriber wrote "5039 **C
Phone** Trl", Google returned `missing_component`, and the raw garble persisted
onto the lead/customer with only an advisory flag. Two additions:

- **Address recovery** (`server/services/address-validation/recovery.js`) — on
  `missing_component` / `ambiguous` / `confirm_needed` with a house number, try
  Places Autocomplete on the street as heard, then Gemini phonetic re-hearings
  ("C Phone" → "Seafoam"), each candidate re-confirmed through Address
  Validation (premise-level, house number + caller ZIP/city must corroborate).
  Exactly ONE confirmed premise → adopted into the write with the advisory
  `address_recovered` read-back flag; anything weaker → candidates attached to
  the `address_unverified` triage payload ("did you mean …"). Fail-open; kill
  switch `ADDRESS_RECOVERY_ENABLED=false`; model override
  `GEMINI_RECOVERY_MODEL` (defaults to the extraction model).
- **Email garble guard** — a spelled "W, C-as-in-Charlie, W, 63" transcribed as
  "www.cw63 at gmail.com" is syntactically valid but not a mailbox (and may be
  a **stranger's**). URL-shaped local parts (`www.`/`http`) are demoted to
  `email_raw` (nothing stores or emails them) and flagged `email_invalid`; both
  prompts now decode ASR-concatenated phonetic tokens ("blikenboy" = "B like in
  boy") and trust decoded letters over the caller's transcribed read-back.
- `leads.extracted_data.needs_confirmation` is now **merged across calls** (a
  follow-up call no longer erases the earlier call's read-back warnings).

### 1c. Contact-field dictation decoder — transcript is evidence, not truth

**Fact that shapes this design:** one engine repeats its own mishearing, so a
second listen by the same model adds nothing (30-call replay 2026-12-22:
`gpt-transcribe` again corrected 0 details, `gemini-transcribe-1` corrected 4).
The transcript itself should never be forced to double as
the operational value ("six three" must stay "six three" in the literal
transcript, and become `63` only in a normalized field).

Pipeline (all fail-open, kill switch `CONTACT_DICTATION_ENABLED=false`):

1. **Primary transcript** — unchanged, the literal record.
2. **Dictation signal detector** — regex gate for email/address dictation.
3. **Second full-call pass** (`server/services/call-contact-pass.js`) on
   Google `gemini-transcribe-1` with our word list, falling back to
   `gpt-transcribe` with a dictation-focused literal prompt when Google fails,
   stops early or answers with too many words (`OPENAI_CONTACT_PASS_MODEL=gpt-transcribe`
   moves it off Google with no deploy). Card numbers are scrubbed there and still
   quarantine the recording. `contact_pass_model` records the engine whose words
   were kept, `contact_pass_failure` what failed first; both failing files one
   `contact-pass-down` row a day in the Activity feed. Stored in
   `call_log.transcript_structured.contact_pass_transcript` for audit.
4. **Structured decoder** (`server/services/contact-dictation.js`, Gemini):
   both transcripts in → normalized email/address CANDIDATES out, each with
   confidence, basis, risks, and a ready-to-read `confirmation_question`.
   Number words → digits happens here; "oh" stays ambiguous (o and 0
   candidates) unless context resolves it.
5. **Deterministic validation** — candidates must pass email syntax + the
   URL-shape quarantine; street alternatives feed the address-recovery lookup
   (tried before recovery's own phonetic model call).
6. **Adoption policy** — exactly ONE candidate ≥ 0.75 confidence that doesn't
   contradict a clean extracted value → adopted (behind the cross-customer
   ownership gate). Anything else → review card with candidates + the
   confirmation question. Nothing ambiguous ever reaches a send.
7. **Spelled names (card-only)** — the decoder also returns `names` entries (a
   first or last name spelled out letter by letter) and the MODEL labels each
   `whose: "caller" | "other"`; no regex decides whose name it is. An entry is
   kept only when its `raw_spoken` is in a source transcript and its letters
   make `spelled_value`. **Nothing is written from a spelling**: no extraction,
   customer or lead name changes. When an entry the model attributed to the
   caller (≥ 0.75, in a `Caller:`-labeled turn when labels exist, not in email
   wording) differs by letters (any case) from the name being saved for the
   caller (the linked customer's name when linked, else the extracted name), the
   processor files ONE advisory `name_spelling_differs` card (category
   `name_review`): payload `{ spelled_value, field, saved_value, quote, confidence }`,
   where `quote` is the caller turn with the spelling. Equal letters, no saved
   name (the missing-name cards cover it), or disagreeing caller spellings of
   one field file nothing. A reprocess refreshes the open card in place
   (`onConflict` merge), so Resolve / Dismiss are version-bound; a verdict on a
   sibling card never sweeps it; a spelling the office already settled on the
   call is not re-filed. Roles and technician rules are the same as the other
   `name_review` cards.

### 1d. CSR read-back script (dictation-quality upstream fix)

The decoder is only as good as the dictation. On every new-lead call:

- **Email**: "Please spell the part before the at-sign; for numbers say
  'digit', like 'digit six'." Then read it back letter-by-letter and get an
  explicit yes. The read-back confirmation is what makes the value safe to
  send an estimate to.
- **Address**: "House number first, then street, city, ZIP." Read back the
  full address including ZIP and get an explicit yes.
- If the caller's audio is choppy or the spelling is unclear, offer to take it
  by text instead — a typed address/email beats fighting the audio (SMS
  fallback flow is a planned follow-up, owner-gated; per standing directive no
  automated customer message goes out without the owner enabling it).

---

## 2. CSR / field call-handling checklist (process, no code)

The defective call was human-answered. Cheapest possible hardening — confirm on
the call:

- [ ] **Account holder name, spelled** — and explicitly identify *who the account
      is for* when the caller ≠ the person being serviced ("Is this for you, or
      someone else?"). The caller's name is not always the customer's.
- [ ] **Full service address read back**, including ZIP. ("Let me read that back…")
- [ ] **Email confirmed letter-by-letter** when given.
- [ ] **Best callback number** if different from the line they're on.

Pair with the worklist below: leads with `needs_confirmation` / calls with
`review_status='open'` are what Virginia clears before dispatch.

---

## 3. Promotion decision — shadow → enforce

The real fix is promoting V2 to drive routing (`CALL_EXTRACTION_V2_DRIVES_ROUTING=true`),
which routes unverifiable-address / caller-not-authorized calls into the
`triage_items` review queue automatically. It's a money-path change, so verify
shadow agreement first. Run against prod (read-only):

```sql
-- a) Google address-validation verdict distribution (last 30d).
--    High share of validated_accept/corrected => promotion mostly auto-routes;
--    high confirm_needed/missing_component => more goes to human review.
SELECT (ai_address_validation::jsonb ->> 'status') AS av_status, COUNT(*)
FROM call_log
WHERE created_at > now() - interval '30 days'
  AND ai_address_validation IS NOT NULL
GROUP BY 1 ORDER BY 2 DESC;

-- b) Shadow routing outcome: how many calls WOULD auto-route vs need review.
-- The decision column is `final_action_taken` (values shadow_auto_route_candidate
-- / shadow_needs_review_candidate); scope to the V2 decision_version so legacy
-- `legacy-call-v1` shadow rows don't mix into the V2 readiness numbers.
SELECT final_action_taken, COUNT(*)
FROM route_decisions
WHERE mode = 'shadow' AND decision_version = 'v2-1.0.0'
  AND created_at > now() - interval '30 days'
GROUP BY 1 ORDER BY 2 DESC;

-- c) V2 schema-pass rate by prompt version (promotion readiness — want ~all 'valid').
SELECT ai_extraction_prompt_version, v2_extraction_status, COUNT(*)
FROM call_log
WHERE created_at > now() - interval '30 days' AND v2_extraction_status IS NOT NULL
GROUP BY 1, 2 ORDER BY 1, 3 DESC;
```

(`ai_address_validation` / `ai_validation` are JSON text — cast `::jsonb` as above.)

Promote when: (c) shows near-100% `valid` on the current prompt version, and
(b)'s `shadow_needs_review_candidate` rate is an acceptable manual-review volume.
Then set `CALL_EXTRACTION_V2_DRIVES_ROUTING=true` on Railway and redeploy. The
bridge in §1 goes inert automatically.
