# 2026-12-27 — List the design choices nobody asked for

**Decision:** Every screen change, on admin, technician and customer pages, ends with a short table of the design choices the request did not settle: the choice, the other options considered, and why.

**Context:** A request never covers every detail, so agents fill the gaps with their own taste. Adam saw those choices only by spotting them on the finished screen. He shared a prompt that asks for the list and said we might need to start doing this for our own screens.

**Reasoning:** A list at the end lets Adam change a choice in one reply without slowing the build with questions. Asking about every choice first was the other option, and it would interrupt small jobs. The list goes in the reply and the PR body; only answers that apply beyond one screen become a file here, so this folder does not fill with small choices. A new look or control still needs a yes before it is built.

**Revisit if:** the lists get long or go unread.
