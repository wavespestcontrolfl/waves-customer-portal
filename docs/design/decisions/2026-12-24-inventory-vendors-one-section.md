# 2026-12-24 — Inventory's Prices, Approvals, Vendors and Matching are one Vendors section

**Decision:** Inventory has one Vendors section. Its second row is All vendors, Approvals, Needs mapping and Price match.

**Context:** Prices opened on the same vendor list as Vendors and listed no prices. Price changes waiting for a decision were in two places, and "Matching" (price-match emails to the SiteOne rep) read like "mapping". The owner asked for Vendors with the rest under it, and approved these four names, including the two-word ones.

**Reasoning:** One line per vendor says what is left to do; a tap opens the login, connections and price counts. The CSV files are buttons on Needs mapping, the only list they serve. The count of pending approvals shows on Vendors so it is seen from any section.

**Retained:** Every server route and role guard, and the paid Auto-map confirmation. `?tab=price-sync` opens Vendors; `?tab=approvals`, `?tab=price-match` and `/admin/price-match` still work. The two price-change lists (`price_approvals` and `price_approval_events`) stay separate on the server: Approvals shows both, the second view only as before, and the pending count covers the first.

**Revisit if:** the vendor price updates get Approve and Reject buttons, or the two lists are merged.
