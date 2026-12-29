# 2026-12-29: The Calls tab lists calls in the order they came

**Decision:** Messages › Calls is one list, newest call first, under Today, Yesterday and Earlier.

- A call to return stays at its own time with a pulsing Call back tag in the color of En route. A missed one also has a pulsing red Missed tag.
- Every call has Call and Text on its row. A call to return has Call, Done and Text under it, and Done now closes a promised callback too, with Undo.
- The Call back filter, with its count, shows only the calls to return. Those older than 7 days are at the end of it.
- A caller's calls of one day are one row, which opens to show each. A call to return is always its own row.
- Dead air and spam from people who are not customers fold into one line under each day. A spam voicemail no longer counts as a call to return.
- Every row says what happened, such as "Answered, 2 min".

**Context:** The owner had to scroll past every open callback to find a customer who had called six minutes earlier: "Shouldn't it just be by the time?" The owner approved a mockup on 2026-12-29 and asked for the pulsing tags ("like the en route", "the missed needs to be the red") and for Text beside Call.

**Reasoning:** Callbacks promised weeks ago never leave by themselves, and a promised one had no Done, so the section on top only grew. The filter and its count keep them in reach without putting them in front of new calls.

**Replaces:** the two sections in [The Calls tab puts calls to return first](2026-12-23-calls-call-back-first.md). What opens inside a call is unchanged.

**Revisit if:** callbacks are missed because nobody opens the filter.
