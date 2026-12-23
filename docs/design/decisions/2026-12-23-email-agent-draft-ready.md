# 2026-12-23 — Email: the agent's own drafts show in the portal

**Decision** An email the agent has already drafted a reply to says "Draft ready" in the inbox and above the reply. With the reply box empty, the AI draft button puts that draft in, with any edit made in Gmail; with words in the box it writes a new draft, as before. A file added to the draft in Gmail is not brought over: the reply names it. No new control.
**Decision** "Draft ready" goes away once we answer the sender (To, Cc or Bcc), a reply is scheduled, or the draft is 30 days old. A draft discarded in Gmail stops showing after the nightly run.
**Decision** With `GATE_EMAIL_DRAFT_CLEANUP` on, the nightly run deletes the agent's answered or 30-day-old drafts from Gmail, only when nobody edited them. Drafts staff wrote are never touched.
**Why** The owner approved this (2026-12-23). The agent's drafts showed only in Gmail, and piled up there after the email was answered.
