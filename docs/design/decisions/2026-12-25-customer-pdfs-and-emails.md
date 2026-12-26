# 2026-12-25 — Customer PDFs are white cards on pale blue; emails say each fact once

**Decision:** The owner approved the "Customer document review" pictures ("Looks good. Go ahead.").

- Every customer PDF uses one look: a pale blue page (`canvas`), white rounded cards, and a soft blue band behind section headings (`band`). No blue side bar, no small capitals above titles. Server PDFs take it from `server/services/pdf/field-pdf.js`; the estimate and service report take it from the print rules in `client/src/components/field-document.css`. Staff documents keep plain white paper.
- An empty section does not print. A link prints as words, not as its web address.
- Emails: greeting "Hi", the news and the numbers first, the button next, background after that, then "Thank you, The Waves Team". Prose is 16px, small print 14px. No "a real person answers" lines, no emoji, no capital-letter buttons.
- Emails built in code use `renderCodeEmail`, so they match the stored templates.

**Context:** This replaces the white-paper Field look from October 2026 and the "— The Waves Team" sign-off (2026-07-21). Unchanged: gold bars for every email button (2026-07-06), the email footer (2026-07-06), "Locally owned. Not private equity.", the state WDO form, and all legal, price and chemical wording.

**Reasoning:** The old documents split short agreements over extra pages and the emails repeated the same date or amount up to three times.

**Revisit if:** customers report trouble printing the pale blue page, or the lawyer asks for a different layout on the termite agreements.
