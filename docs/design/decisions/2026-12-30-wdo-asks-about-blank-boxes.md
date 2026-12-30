# 2026-12-30: The WDO form asks once about two blank boxes

**Decision (owner 2026-12-30):** Shown the pictures, he said "Okay, looks good." When a technician taps "Sign and send report" with "Structures inspected" or "Could not inspect" blank, a question names the blank box. "Fill in" sends nothing and opens the first blank box. "Send anyway" goes on as before. It is a warning and never a stop.

- "None" alone in "Could not inspect" leaves that section of the state form (FDACS-13645) unmarked. Before, it checked "Other" and printed "None" beside it.
- It uses the form's own question pop-up (`useConfirmDialog`).
- The office's report editor on the Reports page does not ask.

**Reasoning:** the state form asks for the areas that could not be inspected and why. A blank box looks as if everything was checked.

**Revisit if:** technicians tap "Send anyway" out of habit.
