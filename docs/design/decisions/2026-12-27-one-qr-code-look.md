# 2026-12-27 — Every QR code has the same look

**Decision:** Every QR code in the portal is the shared `client/src/components/WavesQr.jsx`: navy on white, the Waves logo in the middle, a thin light border. This covers the Quote and Review codes, the link codes staff show, the card-on-file and prepay codes, two-step sign-in and the customer's business card.

**Context:** The owner compared the Quote code (plain) with the Review code (logo) and said "All the QR codes need to render the same with the waves icon."

**Reasoning:** One component, so a new code cannot look different. Error correction level H keeps the code readable with the logo over it. This replaces the gold border on the review code in staff link screens and the white-dots-on-glass code on the business card (2026-07-11).

**Revisit if:** a customer's phone has trouble reading a code at the size shown.
