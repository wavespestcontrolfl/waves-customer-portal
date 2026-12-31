# 2026-12-29: Email has one search and no filters

**Decision** The Email list has only the search box. Typing "unread", "starred", "archived" or "billing" narrows it, together with any other words ("unread invoices"). Spam Hold is a tab between Inbox and Blocked with the number waiting. The count shows only for a search ("6 found").
**Why** The owner asked whether the filters and the search are both needed, and what "6 matching messages" means, and approved these steps (owner 2026-12-29). `2026-12-24-search-replaces-filters.md` asks for the same.
**Superseded** The Filters button on the phone, the row of filter buttons on the computer, and "matching messages".
**Retained** Every record a filter found is found by its word (`admin-email-search-postgres.test.js`). Real mail can land in Spam Hold by mistake, so it stays in sight.
