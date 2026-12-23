# 2026-12-23 — Email: the spam agent stops losing real senders

**Decision** The spam agent blocks a sender on their second trashed spam email, not the first. A person marking an email as spam still blocks at once. An email that fails sender checks (a forged From) never leads to a block. Every address on a customer's file counts as known: main, second contacts and watering contacts.
**Decision** The morning email digest names the mail that went to Trash because its sender is blocked. The digest and the "known sender in Gmail's Spam folder" notice ring unless the owner turned them off in Settings.
**Decision** Taking off a block the agent made brings back the mail it trashed in the last 30 days, sorted like new mail. Mail over 14 days old is not sorted; it comes back with one alert asking a person to read it. A block a person set keeps its mail in Trash.
**Decision** An email the agent failed to sort is tried up to three times, ten minutes apart. After that the office gets one alert that day.
**Why** The owner asked for an audit of the spam agent and approved these fixes (2026-12-23). One wrong verdict used to block a person for good, and nothing reported their later mail.
