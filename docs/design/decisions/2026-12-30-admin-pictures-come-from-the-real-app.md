# 2026-12-30: Admin pictures come from the real app

**Decision:** Agents take pictures of admin screens only with `npm run qa:admin-shot`. It opens the screen inside the real admin app and gives an error, not a picture, when the current look is missing. "Anti-slop" is now the written name of the three rules at the top of the admin contract.

**Context:** The owner was sent a picture of a new Bids tab in a serif font with gray boxed tabs and asked why agents still use the old admin UI. The code used the current parts. The agent had rendered the screen on a test page of its own, without the admin frame, where the colors, font and tab style live. An agent told to follow the "anti-slop" rules searched for that word and did not find them.

**Reasoning:** The instructions already said to check for Roboto, and the picture was sent anyway, so the check moved into the tool. One tool also gives every agent the same sizes, themes and made-up login.

**Revisit if:** the admin frame, its class names or its stylesheet change (`adminLookProblems` in `scripts/qa/admin-shell.cjs`).
