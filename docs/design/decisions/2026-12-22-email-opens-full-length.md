# 2026-12-22 — Email: an opened email shows at full length

**Decision** The frame around an HTML email is as tall as the email and has no border, so the page is the only thing that scrolls. An email wider than the screen shrinks to fit, to half size at most. The signature preview works the same way.
**Why** The owner found opened emails hard to navigate: a second window scrolled inside the page (owner 2026-12-22).
**Retained** The email stays cut off from the portal. Its sandbox still gives it an origin of its own, never `allow-same-origin`. `allow-scripts` is there for one script of ours, which reports the height; the frame's policy runs only that script, by nonce, so nothing in the email runs.
