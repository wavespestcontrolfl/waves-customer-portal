# Bid Desk checklist

Part of the Bid Desk. The row in `docs/gates-and-env.md` has the full contract; this page is the working guide.

Nothing here is sent to a buyer, a general contractor or an agency. Alerts go to admins only: the bell, and a daily phone banner while a bid has no decision (`server/services/bid-desk/undecided-alert.js`).

## What a bid carries

| Field | Where | Notes |
| --- | --- | --- |
| Solicitation type | `bid_opportunities.solicitation_type` | quote, itb, rfq, rfp, itn, federal, gc_subcontract, other. Checked by the database. |
| Scored or pass/fail | `scored` | true = scored proposal, false = pass/fail, NULL = not set. |
| Questions due | `questions_due_at` | Typed by the operator (Eastern time). Never read from mail, so a value counts as confirmed. |
| Job walk | `job_walk_at`, `job_walk_mandatory`, `job_walk_confirmed` | The date may be read from a BuildingConnected or Procore invite; a read date is unconfirmed. A date the operator changes is confirmed; sending the stored value again is not an edit and leaves the flag as it is (the page sends a date only after the operator edits that field); clearing resets it. **Confirm visit** (`jobWalkConfirmed: true`) confirms a read date without retyping. A mandatory walk is named so in its reminder. |
| Estimate and proposal | `estimate_id` | Must be an existing estimate. The page links to `/admin/estimates/:id/proposal`. |
| Documents | read-only, from `email_attachments` | Every attachment of every email linked to the bid. Listed by reference; downloaded through `/api/admin/email/message/:emailId/attachment/:attachmentId`. No file is copied. |
| Checklist | `bid_checklist_items` | See below. |
| Submission record | `submitted_at`, `submission_confirmation` | Typed by the operator. Setting the status to Submitted invites these fields; it never requires them. |

## Checklist

`shared/bid-checklist-templates.cjs` is the one place to edit the wording. A started list is, in this order:

1. the type's **stop checks** (section `stop`, go / no-go questions: if the answer is no, do not bid; the label starts "Stop check:" except the ITB pre-bid meeting line);
2. the **ten base rows** (section `base`): the bid-form responsiveness check, reworded with "done when" detail from a harvest of 12 local pest solicitations;
3. the type's **own rows**.

| Type | Stop checks | Base | Own rows | Total |
| --- | --- | --- | --- | --- |
| other, or none | 0 | 10 | 0 | 10 |
| quote, rfq | 3 (license type, experience, price cap) | 10 | 5 | 18 |
| itb | 4 (local office, license and staffing, reference rules, pre-bid) | 10 | 11 | 25 |
| rfp, itn | 2 (criteria matrix, participation) | 10 | 9 | 21 |
| gc_subcontract | 2 (GC insurance, scope fit) | 10 | 6 | 18 |
| federal | 2 (set-aside, SAM active) | 10 | 5 | 17 |

The type's own rows:

- quote: the agency's form, references, insurance certificate, public-records answer, no contact before award;
- itb: the five papers Sarasota County Schools rejected bids for with bid 24-0118, then references form, local preference, post-opening deadlines, responsibility evidence, protest window, no contact;
- rfp: section order, evaluation criteria with page references, page limits, separate price, reference surveys, narrative, three similar contracts, presentation, no contact;
- gc_subcontract: the GC's bid form with every acknowledgment line initialed, the GC's prequalification form, insurance that meets the GC's insurance exhibit, price hold period stated and met, alternates and deducts priced, warranty terms matching the specification (model: the Cove + Willoughby termite package);
- federal: SAM registration, reps and certs, SF 1449, wage determination, past performance.

An RFQ uses the quote rows and an ITN uses the RFP rows (same keys, so changing between them adds nothing twice).

`add=missing` after a type change adds the new type's stop checks and own rows after the lines already on the bid (positions only grow); the page shows them in position order.

Routes (all under `/api/admin/bid-desk/:id/checklist`):

- `POST /start` with an optional `{ "type": "..." }` copies the template lines into the bid, once. A second press changes nothing. The type in the body is saved on the bid. `POST /start?add=missing` adds only template lines the bid does not carry; a line the operator archived still counts as carried and does not come back. A bid with no live lines counts as not started: a plain start inserts every template line the bid does not carry, so a custom line added and then removed never blocks it. A template line removed on purpose (archived) is not brought back; when every template line was removed, start adds nothing and answers `allRemoved` with a plain message the page shows. GET also returns `checklist_missing`, the number of template lines for the bid's type not carried; the page offers **Add missing** whenever it is above 0.
- `POST /` adds a custom line (`label`, optional `sourceText` = the quote or page from the solicitation, `notes`, `required`).
- `PATCH /:itemId` edits a line, or ticks it (`{ "checked": true }`, which stamps `checked_at` and `checked_by`) or unticks it.
- `POST /reorder` with `{ "ids": [...] }`: every live line, each once, in the new order. A stale list answers 409.
- `DELETE /:itemId` archives the line (`archived_at`); the row stays.

Progress is `checked / required`: ticked required lines out of required lines.

## Reminders

Admin bell only. Each fires once for the date it was computed for; the date is in the dedupe key, and the route clears the sent stamp when the date changes.

| Reminder | When | Needs |
| --- | --- | --- |
| 14-day | more than 7 and at most 14 days before `due_at` | a confirmed due date, or status bid |
| 7-day, 2-day | at most 7 and at most 2 days before `due_at` | a confirmed due date, or status bid |
| Questions | 2 days before `questions_due_at` | the date |
| Job walk | 2 days before `job_walk_at` | a confirmed date (`job_walk_confirmed`) |

For all of them: the bid is not historical, its status is new or bid, and a SAM.gov notice is still open. A Check bid (its title does not name our work) with no decision never reminds.

A bid with no decision gets due-date reminders only once the date is confirmed and not flagged `needs_date_confirmation` (an addendum may move it; confirming the due date clears the flag). A bid marked bid gets them on the date we have, and the words say when it is not confirmed (#12162, `reminderDue` in `server/services/bid-desk/rules.js`).

The questions and job-walk reminders stop for every bid while that flag is set. A site-visit date read from an invite never reminds until it is confirmed. The questions date is always typed, so it counts as confirmed.

## Reading the page

An open bid shows its due date, decision and readiness, then Bid details, Estimate and proposal, Documents (when there are any), Checklist and Submission record. With `GATE_BID_DRAFT` on, a Draft section comes first. The list shows a progress chip such as 7 of 12 checked.
