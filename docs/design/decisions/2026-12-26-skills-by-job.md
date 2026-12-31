# 2026-12-26 — Staff skills are set by job

**Decision:** Staff > Skills has six tabs (Pest, Mosquito, Lawn, Rodent, Exclusion, Termite) with one line per job: the name left, a
Qualified / Needs review / Off menu right. A first line, "All pest jobs", sets the whole tab and reads "Mixed" when the jobs differ.
WDO inspection and Arborjet injection sit under Termite and Lawn, stay Cleared / Off, and the "All" line does not change them. One note a tab.

**Context:** Asked about merging skills into license groups, the owner said "I still think they should be separate. But maybe per job."

**Reasoning:** Off for one job keeps that work, and only that work, from the technician. A service that fits no job follows its whole tab: the
jobs' setting while they all agree, Needs review when they are mixed, Off only when every job is Off.

**Changed from the mockup, 2026-12-28:** the owner wanted the services cut down first ("We first need to remove some services and delete them
from code"). The jobs now follow what is still sold.

| Mockup | Now |
| --- | --- |
| Initial cleanout, Fire ants, Aeration | Gone |
| German roach | Cockroach (any roach, vehicles included) |
| Fleas & ticks | Fleas |
| Event spray | One-time mosquito |
| Sealing; Wire mesh & roof covers | Sealing |
| Liquid & trenching | Foam & spot treatment |

A visit booked before for work that left the list follows the nearest job: a fire ant or cleanout visit is General pest, aeration is Lawn care,
mesh is Sealing, a liquid or trenching job is Foam & spot treatment. Trap checks stay a job, because extra checks are sold.
Who verified a skill, and when, is still saved but no longer shown.

**Where:** `server/services/technician-skills.js` (jobs and the words that name them), `client/src/pages/admin/staff/TeamDialogs.jsx`.
