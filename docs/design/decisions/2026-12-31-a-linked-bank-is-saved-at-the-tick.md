# 2026-12-31: a linked bank is saved as soon as the authorization is ticked

**Decision (owner 2026-12-31):** "we can save the bank as soon as it's linked and the box is ticked."

**Why:** a linked bank only filled Stripe's form until Confirm. Any reload lost it, and the customer had to log in to the bank again.

**How it works**

- Estimate page only. The box must be ticked and the bank form complete; a short wait lets the customer finish editing.
- It uses the save path a wallet card already had. The server finds the saved bank again after a reload.
- Nothing is booked, enrolled or charged until Confirm. A bank saved and never booked is enrolled nowhere (`handleSetupIntentSucceeded` in `server/routes/stripe-webhook.js`).
- One try. After a failure the customer changes the form or taps Confirm.
- A typed card is still saved at Confirm. The secure-appointment page is unchanged: there, a finished save also finishes the request.
