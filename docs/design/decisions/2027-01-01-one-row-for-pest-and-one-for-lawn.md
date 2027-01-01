# 2027-01-01: Margins has one Pest row and one Lawn row

**Decided:** Pricing > Margins lists its services under Recurring and One-time. Pest and Lawn are one row each, and open to their plans (owner: "we should just have pest control and lawn"). "Bi-monthly" replaces "Every other month".

- Both figures of a combined row count each plan by the visits it really had in the time shown, so the plans inside always add up to it (`client/src/pages/admin/margin-groups.js`).
- With no visits the mix of plans is not known, so the row says "No goal". It also does when a plan with visits has no goal of its own, and then names that plan. A mix is never guessed.
- An opened service starts with what it loses against its goal, in dollars a visit, largest first. "Other costs" is all that is not labor, driving or products.
- One-time pest is a one-time job, so Pest shows the plans only.
- The screen opens on 3 months.

**Changes:** the list in [2026-12-30](2026-12-30-margins-should-beside-made.md). What Should and Made count stays as it was.
