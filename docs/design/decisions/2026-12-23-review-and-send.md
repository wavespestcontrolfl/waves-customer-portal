# 2026-12-23: Review and send picks the channel, closes itself and returns to Leads

**Decision:** The estimate's Review and send dialog opens with text and email chosen, or the one the customer can receive. It closes by itself after a clean send or schedule. Sending from the estimate editor then opens Leads. The dialog drops its instructions, saved time and counts, and Product labels starts closed.

**Context:** The owner sent an estimate from a phone and asked for less text, a chosen channel, no Done tap, and Leads afterward instead of the editor.

**Reasoning:** Nothing sends until staff tap Send. The dialog stays open with Done when there is something to read: a failed or uncertain channel, an unpublished grouped property, a missing photo assessment, or a repeated receipt.

**Revisit if:** staff send on a channel they did not mean to use.
