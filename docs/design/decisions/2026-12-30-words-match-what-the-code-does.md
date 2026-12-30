# 2026-12-30 — Words on a screen are checked against the code

**Decision:** Agents load the `better-microcopy` skill when they write or change words on an admin, technician or customer screen. Waves rules win where the two disagree.

**Context:** Owner, 2026-12-30, on a post about the skill: "I think we need to implement this for the admin UI portal and other places." Our rules already keep words short. They did not make anyone check that a short question still names what the tap does. Deleting a photo from an estimate also takes it off the customer's estimate, and the question did not say so.

**Reasoning:** The skill is one page of instructions with no package and no running code. The copy in this repo starts with our own rules, so one-word buttons, no explanatory text and required legal and safety wording stay as they are. Consequences go in the confirm step. Wording a customer or job applicant reads still waits for the owner.

**Revisit if:** screens start gaining sentences again, or the skill repeats what the screen rules already say.
