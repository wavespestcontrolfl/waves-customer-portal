# January 1, 2027 — Call cards that need the owner move to Waiting

**Decision:** Five kinds of call review card are decided in Agents, Waiting: a caller who chose annual prepay, a call that booked a visit on an open estimate, a cancellation, a complaint, and a caller who asked not to be contacted. Accept on the first two runs the card's own accept. The other three ask one question for each customer, however many calls said it, with Done and Not needed.

**Context:** Triage left the Messages tabs on December 1 and opens only from a link. In an audit on January 1, 165 cards were open on 104 calls and 82 had waited over a week. The owner asked whether Triage belongs in Agents, and said "Yes, go ahead with those three steps" to: move the decision cards to Waiting, move the rest to Promises and the call, and then remove the Triage screen.

**Reasoning:** Most open cards were already settled by a later visit or estimate, so moving all of them would bury the few that need him. This changes one line of [Approvals moves into Agents](2026-12-30-approvals-moves-into-agents.md), which said office work never lands in Waiting: these five do, because they are his decision. Anything Virginia handles stays out, because only the owner's login has Waiting. A cancellation with a staged visit change stays in Promises, which settles it. The cards are still `triage_items`, so there is no second record, and the nightly sweep still closes one that settles itself. They come with the read Waiting already makes, so the screen sends no extra request. The terms Accept covers are read when he opens that card, so a long list costs nothing more.

**Revisit if:** the office starts deciding these, or a kind is answered "Not needed" more often than "Done".
