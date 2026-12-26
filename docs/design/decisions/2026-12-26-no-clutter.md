# 2026-12-26 — No clutter on admin screens

**Decision:** Show no row of zeros: leave counts out until there is something to count. Put no dot, tag or box around plain words; a problem is red words. Say a failure once, in one red line with Retry, never "Unavailable" under every number. Name a problem the way staff say it: "Lakewood Ranch is not signed in to Google", never "No GBP credentials for location: bradenton". Shorter words must still be true: check what the code does before you shorten a warning. Keep zeros that answer a question someone asked, such as $0.00 owed, and never show a failed or missing number as zero. It stands beside "No explanatory text" and "Fewer clicks" at the top of the admin UI contract and in the `waves-design` skill. It covers new admin and technician screens, and an older screen when it is next changed.

**Context:** The owner asked for the generic look to be cleaned off every admin screen, approved the changes from before-and-after pictures, and asked for the rules to be written where every agent building admin screens reads them. The changes shipped in #11270, #11275 and the pull request that adds this file.

**Reasoning:** The same few habits were on most screens: zeros before there was anything to count, a dot beside every word, "Unavailable" repeated under each dash, and error text copied from the code. Each hid the one thing that needed doing. One shortened warning also turned out to be untrue, because overnight dispatch can still move a booked visit, so the wording has to be checked against the code.

**Revisit if:** staff cannot tell an empty screen from one that did not load.
