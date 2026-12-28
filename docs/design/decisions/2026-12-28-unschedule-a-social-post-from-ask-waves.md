# 2026-12-28: a waiting social post can be stopped from Ask Waves

Owner, 2026-12-28: "Go ahead and stop it" about one scheduled post, then "Yes." to building this.

- `unschedule_social_post` is Unschedule on the Social page: the same function, over the page's own Next list.
- Owner login only, always a confirm card. A Claude session can ask for it with `suggest_change`; nothing changes until the owner taps.
- The card shows the post's first line, its name, its time and its sites. If the post fits more than one, it asks which.
- An unscheduled post leaves the Social page and nothing there puts it back, so the card says so.
- It cannot take down a post that is already up, and it does not pause posting.
