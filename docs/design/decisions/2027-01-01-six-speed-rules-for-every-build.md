# January 1, 2027: Six speed rules for every portal build

**Decision:** Every portal build follows [six speed rules](../../speed-rules.md): the Dec 28 limits cover customer pages too; measure before and after with a realistic amount of data and put both numbers in the pull request; never ask for the same data twice or look things up one row at a time; send only what the screen shows; no single task holds up everyone else for more than 0.05 seconds; no screen waits more than 2.5 seconds on an outside service.

**Context:** The owner asked whether the speed rules would apply to new work the way the admin UI and anti-slop rules do: "The speed rules would be related to builds, right? Builds within the portals. So I think they need to be rules." After reading the six, he said: "Go ahead."

**Reasoning:** Rule 28 (Dec 28, 2026) set limits for staff screens only, and nothing counted the requests. Most of the time lost on Schedule and Quotes came from the same few causes: the same data read several times, one lookup for each row, and one long calculation that stopped the server for everyone. The request check starts from what each old screen sends today, so no release waits for old screens to be fixed.

**Revisit if:** a limit makes a screen show less than the person needs, or screens stay slow with the rules met.
