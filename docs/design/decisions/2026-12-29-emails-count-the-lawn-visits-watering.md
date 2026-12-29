# 2026-12-29 — The emails carry and count the lawn visit's watering steps

**Decision:** The service report email shows the visit's watering steps in its own box, and the Monday watering email shows the steps still due and counts the treatment's water in its math (`GATE_LAWN_WATERING_IN_EMAILS`, off until the owner turns it on). The watering text does not change.

**Context:** The owner asked whether the emails tie in the watering text, approved the mockups of both emails, then asked whether a text saying "put down 0.25 inches" is counted in Monday's email. It was not. A visit in the last 3 days replaced the plan with "follow the watering note"; an older one got a full plan on top of the treatment's water. On counting it as if the customer did it: "Do whatever you recommend."

**Reasoning:** Every surface reads the steps frozen with the visit, so they cannot disagree. Steps due last week are assumed done, the same assumption the email already makes about last week's plan, and the email says "if you watered in". A step that rain and regular watering can satisfy is never added on top of them. A one-off run stands in for one of the plan's runs, as the lawn report already says. When the steps are not known, or two visits both have steps due, the email keeps the old note.

**Revisit if:** customers can tell us they watered, or a sprinkler controller reports it.
