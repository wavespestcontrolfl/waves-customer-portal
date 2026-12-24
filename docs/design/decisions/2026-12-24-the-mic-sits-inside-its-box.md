# 2026-12-24: The mic sits inside its box

**Decision.** Wherever a box takes talk-to-text, its mic is inside the box, at the right end. Never beside it, above it or in a row of its own. Use `AskBarTools` for a search or note bar and `BoxWithTools` for a larger text box.

**Context.** The new Create estimate screen drew the mic as a separate button beside the search box. The owner: "the text-to-talk icon needs to be in the search bar. This needs to be made a rule."

**Reasoning.** Waves AI, the Schedule search and "About this home" already do this. One place for the mic means nobody looks for it. A test (`dictation-own-mic-guard.test.js`) fails a new screen that puts it outside, because a written rule alone was missed.

**Not here yet.** Four older places still have it beside the box, and the test lists them: the Dashboard chart box, the visit note and own tip on some closeout sheets, the technician assistant's follow-up box, and the email editor. The list may only get shorter.

**Revisit if** a box is too narrow to hold a mic and typed words.
