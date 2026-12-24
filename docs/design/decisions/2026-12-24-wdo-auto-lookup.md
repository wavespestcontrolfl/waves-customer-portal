# 2026-12-24 — The WDO form looks up the property by itself

**Decision:** When a WDO form opens from a visit, it looks up the construction and the past treatments on its own. The WDO Intelligence panel, with its Analyze, photo and history buttons, is not shown there. The Reports page keeps it.

**Context:** The owner wants the form filled in already, and previous treatment to default to No unless a photo or the lookup shows one.

**Reasoning:** A treatment on record turns previous treatment to Yes and writes what was found as "Per property records", because the licensee did not see it themselves. The line under the box asks them to check it. A low-confidence find is mentioned and not filled in. An answer the licensee already tapped is never changed, and a change clears a signature that was drawn before it. Permits, year built and notes to staff stay out of the state form. Each lookup runs once per form; a saved report keeps its answer.

**Switch:** `GATE_WDO_AUTO_LOOKUP`, off by default, because opening a form can start paid web searches. Off, the panel is there as before.

**Revisit if:** The records are often wrong, or the cost is noticeable.
