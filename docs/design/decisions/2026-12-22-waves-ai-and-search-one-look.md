# 2026-12-22 — Waves AI and the Schedule search are the same box

**Decision:** At rest the Waves AI box and the Schedule search show only the Waves face. Tapping one brings up its gray words ("Waves AI" or "Search"), the plus and the mic, inside the box. Both share `.ask-bar` and `AskBarTools`. The plus opens the device's own picker, with no row of ours under it. A photo added in the Schedule search moves to Waves AI with the typed words, and nothing is sent until the person sends it. Every other shared search bar shows the same face at rest and "Search" once tapped, keeps its mic and has no plus.

**Context:** The owner saw two boxes on Schedule that looked different and could not tell which was which.

**Reasoning:** The Schedule search matches names, so it has no use for a photo; Waves AI already reads them. The phone's picker already offers Take Photo and Photo Library, so our own row asked twice. The moved words count as pasted, so every write they lead to shows a card.

**Reverses:** the resting "Ask Waves" words and the Take photo / Photo library row in [the Ask Waves box](2026-12-22-ask-waves-box.md), and the no-placeholder rule for a tapped search box.

**Revisit if:** a phone's picker does not offer the camera.
