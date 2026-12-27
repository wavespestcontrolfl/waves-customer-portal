# 2026-12-27: A visit's Products screen shows the way in, and a cockroach visit's equipment

**Decision:** The Products screen of every visit opens with the on-site contact, the notes from calls and the gate codes, using the same blocks as Details. A cockroach visit also lists its equipment with pictures, and a closed "Only if needed" row shows its product's picture.

**Context:** The owner, 2026-12-27, on a cockroach visit: "we need to include like the B&G sprayer", with a picture, then glue boards and Tekko, and the tenant's name and gate codes "in here". On 2026-12-26 the customer and the home were kept on the Brief alone; this adds the way in back to Products.

**Reasoning:** The equipment is the list Truck already uses (`server/services/visit-gear.js`), so the two cannot disagree. A person named on a call still needs the office's tap before a technician sees them.

**Revisit if:** the Brief and Products become one screen; the way in then shows once.

The way in follows the same rules as the rest of the screen: Access is a section like Mix, the person's role is plain words, a phone number has the green phone, and SOP, Other products and Diagnose stay on one row.
