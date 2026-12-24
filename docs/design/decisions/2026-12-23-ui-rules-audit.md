# 2026-12-23 — UI rules audited, with a short visual polish section

**Decision:** The admin UI contract gains nine [visual polish](../admin-ui-consistency-contract.md#visual-polish) rules. The customer design brief is rewritten to match the glass pages customers see. `docs/STYLE_GUIDE.md` and the Tech foundation scope are marked as out of date.

**Context:** The owner asked for the UI rules to be checked for consistency, fluff and wrong information, and for best practices for good-looking screens.

**Reasoning:** Most mistakes were older documents that later rulings had overtaken. The customer brief still asked for uppercase buttons, `#1B2C5B` navy and Anton headings, which the September 4 and 11 rulings had replaced. The rule against mixing content and visual changes in one PR also blocked rules 14 to 20, which remove words and facts, so a standard pass on one section now covers them. The polish rules cover only what the 21 phone-first rules did not: emphasis, spacing, alignment, contrast, loading, feedback, motion and wrapping. The existing rule numbers did not change, because code, tests and other documents cite them.

**Revisit if:** a polish rule keeps losing to a phone-first rule in review.
