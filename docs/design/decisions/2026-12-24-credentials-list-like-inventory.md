# 2026-12-24 — Credentials are one line each, laid out like Inventory

**Decision:** Each credential is one line: name, type and number, and its expiry on the right. A tap opens the rest in place, Edit and Archive first. Tabs are All, Attention and Archived.

**Context:** The owner asked for the Credentials list to follow Inventory, Vendors and Staff.

**Reasoning:** The expiry date is the fact people come for, so it always shows; it turns amber within 60 days and red once it ends. Attention holds those plus "Pending renewal". The opened row also shows what customers see, which was only visible in the edit form. "Shown to customers" is Yes only for a public, active credential, the same rule as the public feed.

**Retained:** Every request, the add and edit form, the archive confirmation, and the office-only guard. A reload after a save keeps the search and the open row.

**Revisit if:** the Inventory list changes its shared layout.
