# January 1, 2027: An Inventory row shows the brand under the name, and counts in plain words

**Decision:** An Inventory row shows a short name with its brand in gray under it. Something counted one by one says what it is: "2 tubes", "8 pairs". A dry product in bags of 20 lb or more shows its bags under its pounds. Office and technicians see the same row.

**Context:** The owner asked for names that are "a little bit easier to read within the inventory", without "Port Authority", and asked what a bare 2 or 3 counts. He approved the pictures on January 1, and asked whether the price check would still know what to match.

**Reasoning:** The short names live in `shared/inventory-row-names.json` and are never saved on a product. The price check searches stores by the full name, size and EPA number, and orders print the saved name, so neither changes. A product with no maker saved takes its brand from the company number on its EPA number. The Inventory search finds a product by its full name, short name or brand. The opened product shows the full name. This replaces "nothing sits under the name" from December 27; category and size stay in the opened product.

**Revisit if:** new supplies often need a short name. Until one is listed here or saved under Short name, a product shows its full name.
