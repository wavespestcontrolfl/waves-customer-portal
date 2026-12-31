# 2026-12-30: The finish text waits for the last job at the stop

**Decision:** When a customer has two or more services at one address on one day with one technician, the finished-visit text waits until the last one is done. Then one text goes out for all of them. The owner, about a home where the lawn text went out while pest was still open: "The text message went out. Should have held."

This replaces the part of [one text per stop](2026-12-26-one-text-per-stop.md) that sent the text on the first service.

**The text:** the words the linked jobs' text already uses ("your 2 Waves services today are done"). Its link opens the first report, which lists the others. When only one job turns out to be finished, that job's own text goes.

**Rules:**
- A skipped, cancelled, no-show or moved job does not keep the text waiting.
- A job left open: nothing goes out by the clock. The office is told at 7 AM and can press Send in the Same-day jobs box. When that job is finished, cancelled or moved on a later day, the text goes then.
- The lawn watering text still goes right after lawn. It is about pets and is needed then.
- A text that carries its own bill goes at once, as before: a pay link, a card receipt, or the linked jobs' one text. Jobs finished after it at the same stop send none, and a text already waiting is dropped, because that text's report lists them.
- A visit that was not performed still sends its own text.
- Bills, charges, invoices and report emails do not change. The one report email still goes at the last job or after 60 minutes, so it can arrive before the text.

**Look:** no new parts. Send is the button the Same-day jobs box already has.

**Undo:** `GATE_HOLD_STOP_TEXT` off. Texts already waiting still go out.
