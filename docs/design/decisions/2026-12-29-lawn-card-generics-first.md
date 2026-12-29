# 2026-12-29: The lawn card names the cheaper generic first

**Decision:** The lawn card shows the approved generic first and its brand as the backup, as in "Atticus Asenra SC (or Acelepryn)", the way the other staff screens already do.

**Context:** The owner, asked which name leads on the lawn card: "Generic should come first with a comparable in efficacy, active ingredients, and they're cheaper."

**Reasoning:**
- The names come from the list the other screens use (`client/src/lib/approved-product-generics.js`): same active ingredient, and only the ones that cost less than their brand. Nothing new was approved.
- Words only. Rates, the picture, the EPA number and what a visit logs stay the brand row's, so the picture is still the brand's jug.
- Headway stays alone, because its line prints Headway's rate and not Strobe Pro's (`shared/generic-first.cjs`).
- "Certainty measure" is not shown beside Sertay: a dry product's cup is marked for that product only. The grams are there.
- "No Artavia" and "Acelepryn did not hold" now say Azoxy and Asenra, to match the name on the row.

**Revisit if:** a generic costs more than its brand, or its label rate differs.
