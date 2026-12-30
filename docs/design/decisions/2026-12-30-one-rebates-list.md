# 2026-12-30: one Rebates list, in Inventory > Vendors

Adam: "I'm going to go ahead and build it, show me the UI for it. We need to source all rebates that are regular reoccurring."

- One list holds every rebate, points and early-order program: what to do now, what we are owed, what we joined, what is open and what comes back each year.
- The portal joins and claims nothing. Adam taps what he did.
- A date worked out from past years says "Usually" until the program's own page, SiteOne's list or an email gives the real one.
- A program whose minimum is far over what we buy sits near the bottom, under "Too big for us". Nothing is folded shut.
- Each row has the logo, the name, one date, what it gives, and pictures of our products it covers when there is something to do. The step to take is its first button and opens the program's own page. The list opens with its last copy.
- Money owed is not money we have. Only a payment he marked counts as paid.
- The dates come from free sources, with the Monday deals digest: program pages once a month, SiteOne's stored programs and the last week of mail from SiteOne, the makers and PCT.
- The rebate column on vendor prices stays empty. Price Match shows the price after a joined rebate beside the delivered price and never ranks by it.

Code: `server/services/price-scan/rebates.js`, `server/services/price-scan/rebate-sources.js`, `client/src/pages/admin/RebatesPage.jsx`.
