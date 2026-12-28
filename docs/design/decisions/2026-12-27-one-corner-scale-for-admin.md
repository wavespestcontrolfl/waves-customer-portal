# 2026-12-27: Admin corners come from one scale

**Decision:** Inside the staff admin, the shared corner classes (`rounded-xs`, `-sm`, `-md`, `-lg` and plain `rounded`) read two values from `admin-waves.css`: 10px for controls, `--corner-control`, and 14px for cards and panels, `--corner-panel`. Customer pages keep their own corners.

**Context:** Owner: "make sure the square UI has all been retired". The 14px card standard (2026-12-19) reached the shared `Card`, but hundreds of older boxes, fields and buttons still drew the 3px to 8px corners of the April look.

**Reasoning:** One value changes every screen together, with no per-screen overrides. Checkboxes, ticks and chart keys are too small for a 10px corner, so they set their own.

**Revisit if:** a small element turns into a circle; give that element its own corner.
