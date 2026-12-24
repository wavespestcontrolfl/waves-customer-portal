# 2026-12-24 — No explanatory text on admin screens

**Decision:** Never put a sentence, subtitle, caption or list of examples under or beside a title, button, switch, row or option. If a label needs explaining, rename the label. The only sentences allowed are errors, warnings, safety information, money owed and confirmation steps. Before showing a screen, delete every other sentence. It stands first in the admin UI contract and in the `waves-design` skill. It covers new admin and technician screens, and an older screen when it is next changed.

**Context:** The rebuilt Alert settings page explained its own choices ("Ring: sound and banner. List: waits quietly in the bell."), listed examples under each group and had a Test button nobody needed. The owner had it all removed and asked what to tell Claude so it stops. The contract already said "Do not explain a control under it", as one sentence inside rule 22, and it was missed. Two other lines asked for the opposite: "helpful empty states" and an empty state "with a plain-language explanation".

**Reasoning:** A rule that stands alone at the top, with a short list of what is allowed and a last step before showing a screen, is harder to miss than a sentence inside another rule. The two opposite lines now agree with it. Text under a control costs a line on every row of a phone screen and is read once.

**Revisit if:** staff pick the wrong choice because a label alone does not say enough, and no better label exists.
