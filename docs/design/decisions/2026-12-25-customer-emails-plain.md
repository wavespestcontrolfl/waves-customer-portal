# 2026-12-25 — Customer emails say each fact once

**Decision:** The owner approved the "Customer document review" pictures ("Looks good. Go ahead.").

- Greeting "Hi", the news and the numbers first, the button next, background after that, then "Thank you, The Waves Team". Prose is 16px, small print 14px.
- No "a real person answers" lines, no emoji, no capital-letter buttons.
- Emails built in code use `renderCodeEmail` (`email-template-library.js`), so they match the stored templates.

**Context:** This replaces the "— The Waves Team" sign-off (2026-07-21). Unchanged: gold bars for every email button (2026-07-06), the email footer (2026-07-06), "Locally owned. Not private equity.", and all legal and price wording.

**Reasoning:** The emails repeated the same date or amount up to three times.

**Revisit if:** customers miss something the emails used to repeat.
