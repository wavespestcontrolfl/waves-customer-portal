# 2027-01-01: Margins holds a lawn to its own size, takes off payment fees, and a yard sign is no product

**Decided:** three of the five fixes the owner approved on Pricing > Margins.

- **Lawn goal:** once a lawn plan has visits, Should is those same lawns: the price, minutes and products of each at its own size and in its own month. A visit with no lawn size or plan on file is left out of Should and counted on the screen. With no visits, and in the months listed under the row, Should stays the sample home.
- **Payment fees:** what Stripe kept of a visit's payment, less the card surcharge the customer paid (`visit-fees.js`). A fee that cannot be told is counted as not known, never guessed. Should has no planned fee.
- **Yard signs:** a visit with only a sign, stake or sticker logged counts as without products.

**Changes:** "Nothing in Should comes from a visit" in [2026-12-30](2026-12-30-margins-should-beside-made.md) now holds for every row but the lawn plans. No customer price changes.
