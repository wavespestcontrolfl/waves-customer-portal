# 2026-12-29: The Email search reads all mail and understands who, what and when

**Decision** Typing in the Email search looks through the inbox, archived mail and sent mail, newest first. It reads names, addresses (CC and BCC too), subjects, text and attachment names. It understands "from richard", "to pat", "cc sam", "subject:renewal", "has attachment", "sent", and days: "today", "last week", "last month", "in december", "dec 19", "since 12/1", "12/1 to 12/5". They work together: "invoices from siteone last month". Mail we sent shows "To:" and who it went to.
**Why** The owner asked for a really good search that knows what it is searching for in each area (owner 2026-12-29).
**Superseded** The search that read only the inbox unless "archived" was typed.
**Retained** Spam, trash and held mail stay out; "archived" and Spam Hold still find them. "Unread" and "snoozed" stay in the inbox. Every word that replaced a filter still works (`2026-12-29-email-search-replaces-filters.md`). In mail with no plain text, words are found in the inbox and in our own mail, not in the archive. Attachment names are stored for mail that came in, not for mail we sent; "sent has attachment" still finds it.
**Shared** `shared/search-period.cjs` reads the days for any search. A name such as "May Smith" is not a date; "in may" is.
