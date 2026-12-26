# 2026-12-25 — Customer PDFs are white cards on pale blue

**Decision:** The owner approved the "Customer document review" pictures ("Looks good. Go ahead.").

- Every customer PDF uses one look: a pale blue page (`canvas`), white rounded cards, and a soft blue band behind section headings (`band`). No blue side bar, no small capitals above titles. Server PDFs take it from `server/services/pdf/field-pdf.js`; the estimate and service report take it from the print rules in `client/src/components/field-document.css`. Staff documents keep plain white paper.
- An empty section does not print. A link prints as words, not as its web address.

**Context:** This replaces the white-paper Field look from October 2026. Unchanged: the state WDO form, and all legal, price and chemical wording.

**Reasoning:** The old documents split short agreements over extra pages.

**Revisit if:** customers report trouble printing the pale blue page, or the lawyer asks for a different layout on the termite agreements.
