# A visit lists the gloves its products' labels name

**Decision:** A visit whose protocol names a product that needs more than the disposable gloves lists that glove with the equipment: "14 mil nitrile gloves" or "Barrier laminate gloves", with the product under it ("For Taurus SC"). It shows on the Truck screen under Bring and in the service's SOP. A product used only if the pest is found counts too, so the gloves are on the truck when it is.

**Context:** Owner, 2026-12-28: the Vulcan gloves are 4.5 mil and "if it requires 14-mil chemical-resistant nitrile gloves, these are too thin", then "Yes, add the 14 mil gloves line".

**Reasoning:** The rule belongs to the label, so it goes by EPA number (`server/config/label-gloves.js`), read from each EPA stamped label's rule for whoever mixes or sprays, not its farm re-entry rule. Distance, Defiance, Abamectin, Navigator SC, Myclobutanil, Dimension 2EW, Three-Way and TriTek do not list nitrile; barrier laminate is on all of their lists. Labels that ask for waterproof gloves with no thickness, and labels with no glove rule (Stonewall 4L, Gravex and Floramite SC at a home), add no line. Bora-Care is the one exception: its label asks for chemical-resistant gloves, nitrile among them, with no thickness, and the owner put it on the 14 mil line ("Add Bora-Care to the 14 mil line too", 2026-12-28).

**Seven products have no line:** Taurus SC, Termidor SC, Navigator SC, Certainty, Drive XLR8, Tetrino and Xonerate. The owner was told that these labels accept nitrile only at 14 mil or more (Navigator SC does not list it), with no time limit, and that the black ChemArmor CR22 pair on hand is sold as latex rubber thick enough for them. Asked whether to list the black pair, the owner said "No, I think the blues are fine" (2026-12-28). The app lists no special glove for the seven, and nowhere says the blue ones meet their labels.

**Revisit if:** a new product is stocked (read its label and add its number), a label changes, or a pair is added to Equipment (give the line its picture).
