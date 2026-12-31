# 2026-12-29 — The schedule names the saved bank

**Decision:** A customer who pays from a bank account shows the bank's logo on the schedule when we have it (Bank of America, Chase, Wells Fargo, Capital One, Ally). Any other bank shows the bank outline with its name beside it, or "ACH" when no name is stored. The grids and the route list show only the logo or the outline. This changes the bank part of [the saved card's logo](2026-12-29-the-schedule-shows-the-saved-cards-logo.md).

**Context:** The owner asked: "does the bank logo mean ACH? Is there a better logo we can render for this? Can we actually render what bank they're using?"

**Reasoning:** The bare outline did not say what it meant. Stripe gives the bank's name when the account is saved, and the money screens already had these logos. The ACH network's own logo is not one people know, so the word is used. Bank names are matched only against banks, because a credit union can share a word with a vendor.

**Revisit if:** many customers use a bank we have no logo for; add its file and one line to `BANKS` in `client/src/lib/moneyBrands.js`.
