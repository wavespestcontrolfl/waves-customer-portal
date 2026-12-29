# Who pays is asked when booking

**Ruling (owner 2026-12-29):** when a tenant books and a property manager pays, the bill goes to the payer and the tenant gets only the confirmation. If the payer's details are missing, no card text goes out, the office is alerted, and the technician's brief says "Payer not confirmed".

- New Appointment asks "Who pays?" in one dropdown that starts on Customer and lists the payers and "New payer". A payer hides the card ask, and the booking waits until a payer is picked or added.
- A payer needs only a name to book. "Not confirmed" means it has no invoice email. Nothing else is stored.
- An account that already bills someone else starts on that payer; choosing Customer bills the customer for this booking only.
- Every visit of the booking carries the payer (`scheduled_services.payer_id`), at its own price: a tenant's membership never covers a visit someone else pays for. Prepay with a payer is refused.
- The bell `payer-unconfirmed:` stays until the email is added or no booked visit bills to that payer.
- Only the office can set who pays. A technician sees that the payer is not confirmed, never who it is.
- A payer named on a call: Book on a held call opens "Who pays?" on New payer with the name, email and phone the caller gave, and nothing is saved until "+ Payer". When the AI books, a payer with an email is linked as before; one with only a name and phone is linked too, and is "not confirmed". The caller, the customer or two different people are never picked; a name alone keeps the existing billing hold.
