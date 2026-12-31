# December 30, 2026: No white box behind a product

**Decision:** A picture of a product or a machine takes the color of whatever it sits on, on every screen: staff and customer, light and dark. This is the rule for every new picture too.

**Context:** The owner saw a product on a white square on the customer's report and asked for the page's own background. After seeing it: "Yes, this looks good, and we need to make this a rule moving forward that the background needs to match for products. And we need to fix all the other ones that need to be fixed."

**How:**

- All staff pictures go through `ProductPhoto`. It has no background, and blends away any white left in a picture on a light screen. On a dark screen a thin light edge keeps a black tool visible.
- The stock pictures in `server/assets/product-thumbs` are cut out. A test fails when a new one still has its white background.
- Six pictures are a sheet of paper or a printed label, so their white is the thing itself and stays. A few others are photos with a scene behind them (a tool on grass, for example) and stay as they are until a better picture is found.
- Enlarging a product shows it on a white screen, because the large pictures are white all over. Real photos still open on black.
- The slides on the Truck tab and in SOPs, and the Equipment list, lose their white tile. A maker's logo keeps it.

**Replaces:** "on dark it stays white" for a picked row in [the lawn sheet's sections](2026-12-30-lawn-products-in-seven-sections.md) (it was a limit of the blending, not a ruling).
