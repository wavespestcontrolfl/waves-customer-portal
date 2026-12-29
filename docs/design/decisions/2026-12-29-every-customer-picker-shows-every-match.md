# 2026-12-29: Every customer picker shows every match

**Decision:** Every box that finds a customer to pick shows all the matches, 100 at a time with "Showing 100 of 130" and Load, as [Quotes](2026-12-29-quotes-search-shows-every-match.md) does. That is New appointment, Link customer on a visit, texts, calls, email, automations, guides, contracts, referrals, reports, photo assessments, compliance, access codes, the call summary, converting a lead, Same family, a new invoice, and recording a check. The lead search on photo assessments and the neighborhood searches follow the same rule. A search that failed says so. The customer searches offer sound-alike names under "Did you mean", except the two for invoices and checks, which have their own list and do not yet. A list inside a form scrolls in its own box, so the button under it stays in reach.

**Context:** Owner, after the Quotes search: "Do we have to have a cap?" and "for all the search bars". These pickers stopped at 8 or 10 people and did not say there were more. Some did not offer sound-alike names.

**Reasoning:** Each picker had its own copy of the search. They now share `useCustomerSuggestions`, on `usePagedSearch`, which owns the paging, so the next picker cannot bring a limit back.

**Revisit if:** a picker needs a different order or fewer rows for a reason of its own.
