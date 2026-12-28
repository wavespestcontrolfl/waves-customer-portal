# 2026-12-27 — Diagnose answers are written ahead and approved by the owner

**Decision:** What to do about a problem Diagnose names comes from a list of checked answers, one per Pest ID entry. The owner approves each line on SOPs, and until he does that problem reads Ask Adam.

**Context:** Diagnose matched products to a finding by its words and could show a wrong one. The owner asked for a tool that ends in something to do (Dec 27, "build it").

**Reasoning:** The amounts were checked against each product's label before import, and a script writes the file, so no amount is retyped. The list lives in the repo with its sources and label rates, and tests hold each amount inside its label. Approval is kept by a hash of the line, as on the Pest ID list, so a changed line waits for him again. Lines are shown to him as the technician will read them, with one Approve button each. A product that is off the list or hidden from technicians says so on his list.

**Left out:** second-choice products, and the rest of the Pest ID entries, which come in later batches.

**Revisit if:** the owner wants to edit a line on the screen instead of asking for it.
