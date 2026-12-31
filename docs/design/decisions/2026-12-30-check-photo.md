# December 30, 2026: A photo of the check records the payment

**Decision:** The Check payment screen has "Take photo of check". AI reads the check number and the amount. When both are clear and the amount is what is owed, the payment records itself and the screen shows Payment recorded, the check number, Done and Undo.

- **Undo** shows for one minute. The receipt waits that long. A technician can undo only a payment they just recorded; after that the office does it.
- **Another amount** records nothing: "The check says $59.00. The invoice is $95.00." The number is filled in, and Record payment records the whole invoice. A check that really is smaller goes to the office.
- **A payment that can't be undone** has no photo button: a yearly prepay, a payment plan, a held report, a paused customer, or a visit that is completed or would be closed by the payment. The number is typed, as before.
- **Not clear** records nothing. The person retakes the photo or types the number.
- **The photo is never kept.** Only the check number is saved, on the payment.
- **Limit:** $1 a month, separate from Video and Photos. When it is used up, the number is typed. Google reads the check, with OpenAI as the backup.

**Context:** Owner, 2026-12-30, shown the drawings and asked "Should I build all of this, including the check photo with the photo deleted after it's read and a $1 a month limit?": "This works."

**Reasoning:** The number has to agree with the machine print along the bottom when that can be read, and the amount in numbers with the amount in words. A guess would record money nobody took.

**Revisit if** clear checks often need the number typed.
