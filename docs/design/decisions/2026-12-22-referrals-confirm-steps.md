# 2026-12-22 — Referrals: confirm before a text, a payout or a rejection

**Decision:** Submit referral, payout Approve and queue Reject each ask once before they act, and Submit referral picks the referring customer by search instead of a typed Promoter ID (owner OK on mockups 2026-12-22).

**Context:** Submitting texts the friend at once and nothing on the form said so. The Promoter ID is an internal id that staff do not have, and submitting without it was refused. Approve and Reject acted on one tap and the page has no undo for either.

**Reasoning:** The questions use the shared `useConfirmDialog` and name the person, the phone number or the amount, so a wrong row is caught before it acts. The form sends `customerId`, which the submit route already accepts and turns into the household's promoter. Contacted stays one tap: it sends nothing and the row stays in the queue.

**Revisit if:** the page gains an undo for rejections or payouts.
