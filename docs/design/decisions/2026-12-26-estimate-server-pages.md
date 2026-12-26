# 2026-12-26 — Expired and missing estimate links look like every other Waves link

**Decision:** The owner picked estimate layout A ("Same order, trimmed") from before and after pictures on 2026-12-26.

- The server pages for an expired or missing estimate use the short-link card (`server/utils/message-page.js`), the same one the short links and email links use.
- An expired link says so and offers Text us and Call us.

**Reasoning:** Three routes each carried their own copy of the same page.

**Revisit if:** an expired link needs to offer something other than a call or a text.
