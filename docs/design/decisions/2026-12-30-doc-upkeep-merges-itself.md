# December 30, 2026: The doc jobs merge their own corrections

**Decision:** A PR from a scheduled doc job (`docs/upkeep-<date>`) merges without the owner's yes once Codex and the full tests pass. The steps are rule 10 in [Keeping the docs true](../../doc-upkeep.md).

**Context:** The daily and weekly doc jobs waited for the owner on every correction, so a fixed doc stayed wrong on `main` until he looked. He was told a wrong correction could go in unseen and can be undone, and answered "Yes to all".

**Reasoning:** The limits were already in code. `scripts/doc-audit.js check` runs in CI on these branches and fails when a file is not a doc or a passage that cites a ruling changed. Prices, code and rulings stay out of reach.

**Limits:** The check finds a changed ruling only where the passage cites one. It cannot tell whether a corrected fact is right; Codex and the proof in the PR do that. No other PR may use this rule.

**Revisit if:** a merged correction turns out wrong, or a ruling changes in one.
