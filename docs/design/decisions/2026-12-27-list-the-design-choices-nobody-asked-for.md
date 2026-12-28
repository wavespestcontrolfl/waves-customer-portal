# 2026-12-27 — List the design choices nobody asked for

**Decision:** Every screen change, on admin, technician and customer pages, ends with a numbered list of at most five design choices nobody asked for, each with the other options considered. On customer pages the session waits for Adam's answer before merging. Staff screens merge when clean.

**Context:** A request never covers every detail, so agents fill the gaps with their own taste, and Adam found those choices by spotting them on the finished screen. The mic beside the search box became a [rule](2026-12-24-the-mic-sits-inside-its-box.md) that way, and the trimmed estimate page was [put back](2026-12-26-estimate-old-look-back.md) the day it shipped.

**Reasoning:** Adam can answer a numbered list from his phone; a three-column table does not fit one. Sessions merge on their own, so without the wait he would see the list after customers saw the page. Staff screens are easy to fix afterward, so they do not wait. Asking about every choice before building would slow small jobs.

**Revisit if:** by January 10, 2027 no list has led Adam to change anything. Then drop the rule.
