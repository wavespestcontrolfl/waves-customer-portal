# January 1, 2027 — Overdue oil changes and pump services ring every Monday until they are logged

**Decision:** An overdue oil change on any equipment, and any overdue service on a pump, rings the admin bell again every Monday until someone logs it. They share one row, so repeats do not pile up. Done quiets it until the next Monday. Every other service still rings once.

**Context:** The pump engine's first oil change was months overdue and no open alert said so: the service bell rings only for an alert that is new. The owner: "yes, build the repeating oil alert", then "any maintenance things with the" Udor pump.

**Reasoning:** Late oil ruins an engine, and a bell that rings once is easy to miss. One row on a fixed day is hard to miss and does not nag. The engine has no hour meter, so the dates on its schedule decide when a service is due. A check that fails on a Monday waits for the next one.

**Revisit if:** weekly is too often, or the truck's other services need the same treatment.
