# Journey Coverage Grid

Tracks every end-to-end journey run by `npm run qa:e2e` (`scripts/qa/e2e.js` + `scripts/qa/journeys/*.js`) against a private per-worktree Postgres database and local server, alongside known blind spots not yet covered by full-stack E2E.

`server/tests/qa-journey-coverage-grid.test.js` runs in `server-unit` CI and enforces 1-to-1 sync between `scripts/qa/e2e.js`, `scripts/qa/journeys/*.js`, and Table 1 below (including exact execution order and truthful `Phone (390px)` flags).

## Live `qa:e2e` Journey Coverage Grid

| Journey | Domain | Happy Path | Error / Refusal | Cancel / Hold / Refund | Retry / Race | Surface | Phone (390px) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| staff-login-and-role-isolation | Auth & Access | yes | yes (401, 403) | no | no | UI (1440px) + API | no |
| customer-otp-login-and-permissions | Auth & Access | yes | yes (401) | no | no | UI (1440px) + API | no |
| communications-policy-delivery-and-read-boundary | Comms & SMS | yes | yes (403) | yes (opt-out/policy block) | yes (async dual-write + status callback) | API | no |
| account-property-switch-and-record-isolation | Auth & Multi-Property | yes | yes (403, 404) | no | no | API | no |
| accessibility-wcag-audit | Accessibility (WCAG) | yes | no | no | no | UI (1440px: `/login`, `/book`, `/estimate/:token`) | no |
| estimate-acceptance-is-idempotent | Booking & Estimates | yes | yes (409) | yes (stale accept refusal) | yes (concurrent `Promise.all` + replay) | API | no |
| reschedule-detects-unassigned-conflict-and-preserves-duration | Dispatch & Schedule | yes | yes (422) | no | no | API | no |
| technician-photo-ownership-interruption-retry-and-deduplication | Field & Photos | yes | yes (400, 403, 413, 500) | no | yes (interrupted upload + concurrent dedupe) | UI (390px + 1440px: `/admin/today`) + API | yes |
| completion-and-report-redaction | Field & Reports | yes | yes (400, 409) | no | yes (idempotent key) | UI (1440px: `/report/:token`) + API | no |
| completion-replay-and-new-key-refusal | Field & Billing | yes | yes (409) | yes (new-key refusal) | yes (replay + duplicate key) | API | no |
| completed-photo-concurrent-retry | Field & Photos | yes | no | no | yes (concurrent upload race) | API | no |
| completion-invoice-lineage | Billing & Invoices | yes | no | no | no | DB / API | no |
| payment-webhook-settles-once | Billing & Stripe | yes | yes (503) | no | yes (duplicate webhook race) | UI (1440px: `/receipt/:token`) + API | no |
| saved-card-charge-matches-shown-total | Billing & Stripe | yes | yes (400) | yes (mismatch refusal) | yes (webhook settle + replay) | UI (1440px: `/pay/:token`, `/receipt/:token`) + API | no |
| refund-matches-entered-amount-once | Billing & Stripe | yes | yes (400, 404, 500) | yes (partial + full refund) | yes (concurrent submit + webhook once) | API | no |
| visit-reminder-text-names-the-visit-once | Comms & SMS | yes | no | no | yes (second pass sends nothing) | Job / DB | no |
| completion-text-names-service-and-report-once | Comms & SMS | yes | yes (409) | yes (second-key refusal) | yes (replay sends once) | API | no |
| prepayment-and-series-cancellation-race | Billing & Schedule | yes | yes (409) | yes (series cancel vs prepay) | yes (concurrent race) | API | no |
| visit-hold-release-and-reschedule-lifecycle | Dispatch & Schedule | yes | yes (404, 409) | yes (hold + release) | yes (hold/release transitions) | API | no |
| tech-two-service-split-and-capability-isolation | Tech #2 & Dispatch | yes | yes (403, 404) | yes (disallowed assign refusal) | no | API | no |
| mobile-admin-and-customer-portal | Mobile Chrome & Auth | yes | yes (redirect `/admin/login`) | no | no | UI (`390px`: `/`, `/admin/*`) | yes |
| tech-two-browser-schedule-and-closeout | Tech #2 & Field Closeout | yes | yes (403, 409, role redirect) | no | yes (duplicate complete refusal) | UI (`390px`: `/admin/today`) + API | yes |
| public-book-checkout-and-slot-collision | Booking & Schedule | yes | yes (403, 400, 409) | no | yes (`SLOT_TAKEN` collision) | UI (`390px`: `/book`) + API | yes |
| customer-self-service-cancel-and-reschedule | Self-Service Cancel & Reschedule | yes | yes (409 `SELF_SERVE_NOTICE`) | yes (24h lock + plan cancel) | no | UI (`390px`: `/`, `/reschedule/:token`) + API | yes |
| inbound-customer-text-reaches-staff-and-closes | Comms & SMS | yes | yes (403) | no | yes (duplicate delivery) | UI (1440px: `/admin/communications`) + API | no |
| office-plan-downgrade-tier-change-and-cancel | Plans & Billing | yes | yes (401, 403, 409) | yes (one service + whole plan) | yes (double click, repeat + retry) | API | no |
| prepay-at-booking-matches-quoted-total | Booking & Stripe | yes | yes (402 unacknowledged/stale) | no | yes (repeat accept + webhook idempotency) | API | no |
| screens-open-with-few-requests | Speed (`docs/speed-rules.md`) | yes | yes (signed out, refused or unanswered read fails) | no | no | UI (1440px: every `/admin/*` screen, `/`, `/book`, `/estimate/:token`, `/receipt/:token`) | no |
| lists-do-not-look-up-row-by-row | Speed (`docs/speed-rules.md`) | yes | yes (a read that stops answering fails) | no | no | API (every read the `/admin/*` screens send) | no |

## Tracked Blind Spots (Not Yet Covered by `qa:e2e`)

| Blind Spot | What Is Missing | Current Partial Coverage | Priority |
| --- | --- | --- | --- |
| Public `/book` in-route out-of-area ZIP refusal | `server/routes/booking.js` currently relies on `GATE_BOOKING_CUSTOMERS_ONLY` and unresolvable-city `400`; explicit `isInServiceAreaBox` / ZIP check lives in `server/routes/property-lookup-v2.js` & `/inspection`, not `/book` | `server/tests/address-validation.test.js` | Low |
| Returning setup-fee gap | A returning customer's setup fee is not exercised end-to-end across UI -> DB -> Stripe/invoice in `qa:e2e` | `server/tests/waveguard-and-returning-setup-fee.property.test.js` | Medium |

## Maintenance Rule

Any PR that adds, renames, removes, or reorders a file in `scripts/qa/journeys/` or `scripts/qa/e2e.js` (or adds a `390px` mobile viewport to an existing journey) must update `docs/qa/journey-coverage-grid.md` in the same PR.
