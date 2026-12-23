# 2026-12-23 — Pick the SiteOne branch when ordering

**Decision:** With two or more SiteOne branches set up, Order in the office's cart and in a technician's cart has "Pick up at". The office starts on the usual branch. A technician starts on the branch their own supply store names. Each order then says its branch. With one branch, nothing shows.

**Context:** The owner: "We should be able to switch branches if the [tech] wants to pick up at a different branch." The branches are Lakewood Ranch and Sarasota.

**Reasoning:** SiteOne appears to keep one branch and one cart per web user, so each branch gets its own SiteOne user and its own Chrome on the Mac. Checkout already refuses when the page shows another store. The Mac takes one branch at a time, so a branch that is signed out never holds up the other, and an order is never moved to a branch nobody picked.

**Technician view:** the same choice, in the same place.

**Revisit if:** SiteOne lets one web user order for pickup at any branch.
