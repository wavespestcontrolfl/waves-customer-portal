# 2026-12-29: Inventory products can be archived

**Decision:** An opened product has Archive beside Delete and Edit. An archived product leaves Inventory, its counts and every product picker, and lists under Archived, the last tab, where its one button is Restore.

**Context:** Two products the owner no longer wants could not be deleted, because deleting them would lose stock history or a yearly limit. Owner, 2026-12-29, on adding an Archive button: "Okay, go."

**Reasoning:** Same words, tab and confirmation as Credentials. Archiving turns off the `active` switch the pickers already read, and remembers what it was, so a product retired earlier stays retired when it is restored. Records, prices and yearly limits stay. A product with stock on hand, an open order, or a service or protocol that uses it is refused, with the reason, so a plan never loses a product unseen.

**Technicians:** archived products leave their list too. The button and the tab are the owner's, as Edit and Delete are.

**Revisit if:** technicians need to look up an archived product.
