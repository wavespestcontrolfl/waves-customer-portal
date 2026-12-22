# 2026-12-22 — The Waves face marks search, with a solid QR code and bell

**Decision:** In the admin portal the logo mascot's face, in one solid color, replaces the magnifying glass in search boxes and on search buttons. The QR code and bell in the top bar and sidebar are drawn solid to match. All three live in `client/src/components/WavesIcons.jsx`.

**Context:** The owner asked for the Waves logo, grayed out, in place of the magnifying glass, then for the bell and QR code to match it. They chose "solid, matches the face" from three mockups.

**Reasoning:** The full logo is unreadable at icon size, so only the face is used. It takes the text color around it: gray in a search box, navy or light in the bar, so it holds up in both themes. The icon is decoration only; every search keeps its accessible name. The magnifying glass stays where it means something other than search (Match on Reviews). The customer portal's bell and the page icons in the sidebar are unchanged.

**Revisit if:** new staff do not recognize the unlabeled face button in the phone top bar as search.
