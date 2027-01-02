# 2027-01-02 — AI reads the customer's record before the 4:40 AM job changes an hour

**Decision:** The 4:40 AM day re-plan asks the same AI check as the 4:10 AM job before it gives a visit a new hour. A visit that is held, or that the AI is unsure about, keeps its hour and the rest of that day is planned around it.

**Context:** The 4:40 AM job read only the texts we send, so it could miss a time a customer asked for in a call or a text. The owner was offered the AI check (about 3 cents a visit, about $8 a month) or a free word search for clock times, and answered "Yes." to the AI check.

**Reasoning:** A day is one plan, so dropping one change could leave two visits on the same hour; the day is planned again instead. The check uses the switch the 4:10 AM job already has (`GATE_AUTO_DISPATCH_PROOFREADER`), so one switch stops both. A held or unsure answer is kept, so the same question is not paid for every night, and a night makes at most 30 reads. If the AI cannot answer, no hour changes.

**Revisit if:** the monthly cost is well over $8, or the nightly limit of 30 reads leaves many visits unasked.
