# 2026-12-26 — Staff skills are set by job

**Decision:** Staff > Skills has six tabs (Pest, Mosquito, Lawn, Rodent, Exclusion, Termite) with one line per job: the name left, a
Qualified / Needs review / Off menu right. A first line, "All pest jobs", sets the whole tab and reads "Mixed" when the jobs differ.
WDO inspection and Arborjet injection sit under Termite and Lawn, stay Cleared / Off, and the "All" line does not change them. One note a tab.

**Context:** Asked about merging skills into license groups, the owner said "I still think they should be separate. But maybe per job."

**Reasoning:** Off for one job keeps that work, and only that work, from the technician. A service that fits no job follows its whole tab: the
jobs' setting while they all agree, Needs review when they are mixed, Off only when every job is Off.

**Changed from the mockup:** "Aeration" and "Plugging" without dethatching and top dressing, which the owner stopped selling the same day.
Who verified a skill, and when, is still saved but no longer shown.

**Where:** `server/services/technician-skills.js` (jobs and the words that name them), `client/src/pages/admin/staff/TeamDialogs.jsx`.
