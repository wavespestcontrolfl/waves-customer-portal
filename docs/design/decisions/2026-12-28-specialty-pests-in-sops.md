# 2026-12-28 — Specialty pests have protocols on the SOPs page

**Decision:** Pests we have no service for (powderpost beetles, bird mites, drain flies, scorpions and others) each have a protocol under a "Specialty pests" heading on the SOPs page. They are for looking up only: no service, price or booking option comes with them.

**Context:** The owner asked for a place in the admin portal "to have protocols for these that a tech can reference", for "powder post beetles or mites or things we don't have protocols for", and then to go wider than those: "don't limit it to these".

**Reasoning:**
- One more program in `protocols.json` gives them the page, PDF, search and "Our protocol" link that every other SOP has. A program with no listed service was hidden before, so `protocol-service-library.js` names this one as always listed.
- Every product and rate was checked on its label. Where a label does not name the pest, the protocol says so or uses no product. Most of these pests end when the source or the damp is gone, so that comes first.
- Wood-boring beetles are wood-destroying organisms in Florida (s. 482.021(30)). The job needs the termite license category and a signed contract before any work or payment (Rule 5E-14.105), so that protocol stops at the office.

**Revisit if:** we start selling one of these as a service, a label changes, or we stock a product whose label names bird mites.
