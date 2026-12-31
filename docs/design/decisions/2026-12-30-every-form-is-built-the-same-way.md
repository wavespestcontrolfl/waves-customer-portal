# 2026-12-30 — Every form is built the same way

**Decision:** Every staff form uses switches for on and off, for picking, and for confirming, with no checkboxes and no radio circles, short boxes two to a row, boxes that show only when they apply, and one closed Advanced block at the end for rarely used settings. It is rule 29 of the phone-first standard, and the parts are in `client/src/components/ui/FormParts.jsx`.

**Context:** The owner saw the new discount form and the picture of the service form: "That's much cleaner. I need to make this a rule in the admin UI rules and scope this across every lane, and I want to see pictures." Some forms had switches, some had checkboxes for the same kind of setting, and most stacked every box in one long column on a phone.

The first version kept checkboxes for picking several and for "I confirm". Later the same day the owner said: "there shouldn't be no circle or box checks. It should all be the slider, right?"

**Reasoning:** One control means nobody has to learn which kind of choice they are looking at. A switch that picks something to cancel or remove says so in its own words ("Cancel Pest Control"), because "on" alone reads as "keep". Rule 20 said never to use closed blocks. Advanced is the one exception, because a setting nobody changes for months should not sit between the ones people came for. It starts open when it holds a limit, so nothing that changes how a record works is out of sight. Services starts closed (the owner chose this), and opens by itself when the duration falls outside the limits kept there. A required box never goes there, because a refused save would point at something hidden.

**Done:** every staff screen, office and technician. `check:domain-rules` (`staff-choices-are-switches`) refuses a new checkbox or radio circle; customer pages are on its allowlist.

**Revisit if:** people keep opening Advanced for the same setting. Move that setting up.
