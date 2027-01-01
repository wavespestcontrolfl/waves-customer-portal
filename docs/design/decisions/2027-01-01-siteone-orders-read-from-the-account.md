# 2027-01-01: SiteOne orders are read from the account, not guessed from emails

**Decision:** The office Mac opens our orders on siteone.com, look only, and the portal saves what they say. Truck then shows the real
products and branch of every order, and one SiteOne canceled is gone from it.

- **When it looks:** when SiteOne emails about an order, when the portal places one, when a SiteOne card charge fits no order we know, and
  every four hours while an order is open. From 6 AM to 9 PM only. A look that fails is tried three more times, an hour apart.
- **On Truck:** an order that is ready shows what is in it, one placed on siteone.com too. One the store is still making keeps the card
  "Stop at SiteOne (Sarasota)", and a tap shows its number and products.
- **Canceled:** the order leaves Truck, and the stop added for it goes. Its products go back in the cart they came from, in the amounts that were
  ordered. The office gets one notice. Nothing is ordered again by itself.
- **Stock** still changes only from invoices.
- **Signed out:** the reader never fills in a sign-in page; it stops. Before each run the Mac's own start script, which is on the Mac and not in
  this repository, signs in once with the login saved there, as it does before an order, and one alert says when that did not work.
- **The emails stay** the fast signal. With the Mac off or signed out, everything works from them alone, as before.

**Context:** Owner: "Wouldn't it be much more accurate? ... what's a more accurate way than just reading emails? Can it check our expenses from
the smart card, and when site 1 order comes up, it pulls up the portal and looks at the exact order?" and "what happens to canceled orders or
orders that have delays in shipping", then "Yes" to building it.

**Reasoning:** SiteOne has no feed. In December one of 13 orders was canceled after SiteOne had emailed that it was ready, and the card charge
comes a day after the order is collected, with no order number. Only the account says what an order holds and whether it still stands. The
reader opens pages by address and reads their text: it has no step that clicks, types or reaches the cart or the checkout.

**Revisit if:** SiteOne offers an order feed or objects to the look, or a status we have not seen needs its own words.
