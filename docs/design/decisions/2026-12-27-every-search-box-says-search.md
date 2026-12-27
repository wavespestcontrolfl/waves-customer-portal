# 2026-12-27 — Every search box says "Search" before it is tapped

**Decision:** An empty search box on a staff screen shows the Waves face and a gray "Search" all the time, not only once tapped. The shared `SearchInput` and `InlineSearchInput` draw it, so screens add no words of their own. Bars with their own resting words keep them: the completion sheets' titles and "Search texts" in Messages.

**Context:** The owner sent the Inventory Order screen, where the product search was an empty box with only the face: "Add the missing search gray text in all the search bars that are missing it."

**Reasoning:** An empty box with only a face does not say what it is for. The word does, and it matches the Schedule search and the Waves AI bar, which already say theirs.

**Reverses:** the face-only resting look for search boxes in [Waves AI and search, one look](2026-12-22-waves-ai-and-search-one-look.md).

**Revisit if:** a search needs a more specific word than "Search".
