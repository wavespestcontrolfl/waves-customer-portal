# December 28, 2026 — Approvals shows only to the owner

**Decision:** The Approvals link shows only to the owner's login: in the desktop sidebar, the phone Menu and page search. Other admins and technicians do not see it. In the phone Menu, Agents and Settings then share one row.

**Context:** Only the owner's requests ever land on [Approvals](2026-12-28-approvals-is-its-own-section.md), so for anyone else the page was always empty. The owner was asked "show the Approvals link only to you?" and said yes the same day.

**Reasoning:** The server says which login is the owner's (`ibFullAccess`, sent as `ownerLogin` by `GET /admin/auth/me`), the same check that guards the owner-only actions. The link is hidden; the page itself was already limited to each login's own requests.

**Revisit if:** the office starts deciding requests too.
