# Waves Newsletter Style Guide — the Beehiiv-Era Formula

> **Identity update (owner directive 2026-07-28):** the public-facing
> masthead is now **"Waves Newsletter"** — no "The", no subtitle,
> rendered small (20px). The
> "Fresh This Week / A local weekend guide from the Waves crew" identity
> (2026-07-17) is retired and must not resurrect. Internal keys
> (`local-weekly-fresh-events`, `fresh_this_week`, this filename) are
> stable and deliberately unchanged. Everything below about structure,
> voice, and imagery still applies.

Distilled from exhaustive teardowns of the shipped Beehiiv archive
(waves-pest-newsletter.beehiiv.com), 2026-06-11. The owner's direction:
**the most recent issues (May–Jul 2025) are the canonical template.**
The AI writer that encoded this formula was removed on 2026-12-31. This
doc is the source of truth for anyone writing an issue in Compose; where
it says what "the generator" or "the pipeline" did, read it as history.

## Evolution (why these rules and not others)

| Era | Images | Structure | Sell |
|---|---|---|---|
| Jan 2025 | designed promo PNGs | black H3s, cramped one-line facts, bare-domain links | heavy ("bug-busting inbox buddy") |
| Mar–Apr 2025 | AI scene photos → first reaction GIFs | brick-red H2s, TOC, mascot divider, clock-emoji device | one wink max |
| **May–Jul 2025 (canonical)** | **reaction GIFs + punchline captions, custom cartoon thumbnails** | scoop bullets, inline event-name links, kickers, two-branch P.S. | **~0/10 — brand is wallpaper** |

Everything kept through July is load-bearing. Everything dropped
(promo graphics, hard sell, descriptive captions) is a known dead end.

## Issue anatomy (canonical order)

1. **Subject** — one leading thematic emoji + either a noun-triple with
   kicker ("🌪️ Twisters, Tail Wags & Pirates? Unleash The Weekend") or a
   full declarative sentence with a curiosity gap ("🥧 Someone's Going to
   Win $500 for Baking a Pie").
2. **Preview text** — the second punchline, never a summary. Roast or
   three-fragment cadence: "Could be you. Could be Grandma. Will be
   chaos." / "If you're bored this weekend, that's a *you* problem!"
3. **Hero/thumbnail** — custom flat retro-cartoon collage restating the
   subject (the ONLY designed visual; everything inside is meme-grade).
4. **TOC** ("In this email:") → **cold-open meme GIF + caption** before
   any words → **👋 greeting** with dense bold/italic interleave, a
   "Whether you're X, Y, or Z" triad, FOMO close + 👇.
5. **Events (7–10)**, each:
   - Curiosity-gap H2 (emoji + bold-italic) that never names the event:
     "🐶 PSA: You Might Meet Your New Best Friend This Weekend".
     Formulas: "…? Yes, Please" / "…? Say Less" / "…? Count Us In" /
     PSA framing / direct address / equation titles.
   - Reaction GIF (pop-culture meme, NOT an event photo) + caption.
   - Hype paragraph where **the event's official name is the inline
     ticket link**.
   - Emoji fact lines: 📅 bold day/date | clock emoji matching the
     actual start hour (🕢 = 7:30, 🕗 = 8:00) bold time, 📍 italic
     venue, 🎟️ **FREE** celebrated loudly (paid: link only — never
     invent prices).
   - Rotating lead-in ("Here's the scoop:" / "Here's the deal:" /
     "Why it's a vibe:" …) + 3–5 bullets. The Beehiiv archive opened
     each bullet with a thematic emoji; the generator does NOT — plain
     "•" bullets, no emoji (owner decision 2026-06-12), and the
     renderer strips any leading emoji the model emits anyway.
   - Optional 👉 pro-tip line(s).
   - **Bold one-line kicker**: "This is **Bradenton's Fourth of July
     mic drop.**"
6. **Outro** — "That's the scoop, crew" + callback triad referencing the
   actual lineup + ✔️ checklist (practical + absurd: "Hydrate like it's
   your job" / "Don't underestimate the power of a funnel cake").
7. **Sign-off** — the assembler renders a bold "**Catch you out there
   this week.**" line, then an unbolded "— The Waves Team 🌊" (the 🌊 is
   renderer-appended — don't type it in Compose). Owner decisions:
   Team form, not "Waves crew" (2026-06-11); shortened from "— The
   Waves Pest Control Team" (2026-07-17).
8. **P.S. two-branch forward joke** — "If you loved this, forward it to
   a friend who [hyper-specific persona]. If you didn't… [reverse-blame
   punchline] 🎪" — referencing this issue's events.

## Caption genre (GIF captions are their own comedic form)

3–8 words (12 max), **never descriptive**. Five proven shapes:

- **Equation**: "Planetarium + 'Laaaasers' + legendary tracks = yes"
- **Three-fragment cadence**: "Tiny anglers. Big catches. Major
  bragging rights." / "Same boom. Better backdrop."
- **GIF-source riff**: "Came for the rum. Stayed for the scandal."
- **Meme grammar**: "When the funnel cake slaps harder than the
  fireworks." / "How it feels to defend your playlist from one more
  Luke Bryan request."
- **"X, but make it Y" / "Mood:"**: "Photosynthesis but make it fun." /
  "Mood: Baroque and unhinged."

## Humor device kit

Parentheticals as a second comic voice ("no judgment", "yes, really",
"you *will*"); affectionate reader/dad/local roasts ("New Balance stock
on the rise"); hyper-specific personas; bathos ("$500 gift card and the
world's most charming weapon: a wooden spoon"); mock warnings ("Don't
say we didn't warn you"); internet idioms in moderation (rent-free,
full send, serotonin); incredulity tics ("…and 8th place?! 👀");
Florida in-jokes (foldable chair in the trunk, sunscreen,
afternoon-thunderstorm dodging).

## Brand rules

- **Pest sell ≈ 0.** The mascot GIF divider is the only ad. At most ONE
  sly bug wink per issue ("a garden so lush, even the bugs pay rent!").
- Homeowner Minute stays (portal addition, non-salesy, facts-bank
  sourced) — it must stand alone as a useful tip.
- No buttons, ever — inline text links only.
- The discontinued customer-appreciation segment ($100 winner / review
  card / Google-review CTA) must NOT come back.

## Themed lanes (documented for future newsletter types — NOT the weekly guide)

The Beehiiv archive has two non-event lanes, each its own content tag:

**🦟 Pest Insider** (BUILT — type `pest-insider-monthly`, auto-drafts the
first Tuesday of each month, 7am ET). Derived from the Feb 2025 mosquito
PSA — the most sales-forward issue that exists, still only ~3.5/10:
- The **humor sandwich**: irreverence lives in headers/captions/kickers;
  the pitch bullets themselves are sincere. No product name, no price,
  no discount, phone CTA only. Urgency is biological/seasonal ("By March
  they're out in full force"), never commercial.
- **Four jobs in priority order**: retention (every section quietly says
  "this is why your quarterly visit matters now") → tier upgrades (the
  ONE pitch matches the season: May–Jun mosquito, Feb–Apr termite, Aug
  chinch/lawn, Oct–Nov rodent) → referrals (one nudge line per issue) →
  eventual conversion of tip-subscribers.
- **Repeatable issue skeleton** (train the reader): "What's Crawling This
  Month" lead story → Pest of the Month ID card (where/threat/DIY/when
  to call) → The Lawn Corner (the most underused angle — we have a lawn
  division) → Myth-Buster (forwardable) → the ONE pitch → close with
  quarterly tie-in + call CTA + referral line.
- Signed by a real person ("— Adam, Waves Pest Control 🌊"), not "The
  Team" — reviews mention Adam by name constantly; that's an asset.
- Subjects: specific + local + honest alert framing beats clever
  ("🐜 Termites are swarming in Sarasota this week" >> "Your March Pest
  Insider").

**Pest Insider follow-up ideas** (need data plumbing or real submissions
— specced, not built):
- *SWFL Pest Pressure Index* — monthly low/med/high gauge per pest per
  city; the portal's Pest Pressure engine already computes this. The
  glanceable, screenshot-able open-the-email reason.
- *Neighborhood Watch* — anonymized tech ground-truth by area ("first
  termite swarmers spotted in Venice") from job/service data.
- *From the Field / Ask the Tech / Photo ID Corner / Win of the Month /
  Tech Spotlight* — need real anecdotes, questions, reader photos,
  review stories; never let the model invent these (hard rule in the
  prompt).
- *Alert sends* — off-cycle issues for genuinely urgent events (early
  swarms, hurricane prep); highest open rates of the year.
- *Segmentation* — customers vs prospects at minimum, then tier and
  service area ("Venice edition" subjects outperform).
- *Annual fridge PDF* — "The SWFL Homeowner's Pest Calendar" as the
  signup incentive, re-sent every January.
- *Metrics that prove it pays*: open trend, referral clicks, add-on
  quotes within 7 days of send, churn among subscribers vs non.

**🌞 Landscaping That Gets SWFL** (e.g. "9 SWFL Plants That Don't Need
You"): anthropomorphized-personality listicle, per item: emoji H2 with
a personality epithet ("Firebush: The 'Set It and Forget It' Superstar")
→ image + punchline caption → personality prose → labeled utility
blocks (`Why it's awesome:` 4 emoji bullets / `Where to plant it:` /
`Hot tip:`). Real horticulture embedded, never dumbed down: **bold =
facts**, *italic = jokes* — the info layer and voice layer stay visually
separable. Zero sell; sign-off links a city SEO page.

**Seasonal listicle specials** (holiday/NYE, Dec 2024): numbered H2s in
chronological order, `🗓 When / 📍 Where / 🎉 Why Go / 💡 Pro Tip` fact
blocks, per-entry vibe-framers ("For the fam:", "For the *fancy
folks*:"). Shipped in pre-formula voice — if revived, render in the
mature voice.

The weekly guide's **Homeowner Minute** is where this themed energy
lives today: same bold-facts/italic-jokes separation, biological
urgency, optional "Hot tip:" closer, zero pitch.

## The 2026-07-28 editorial overhaul (what changed around the formula)

One day in July 2026 the flagship briefly shipped a "compact" format
(official-name-first cards, no comedic devices, <900-word budget). The
owner reversed it the same evening after seeing the render — **the
compact format is retired; do not re-propose it** (see DECISIONS.md,
2026-07-28 entries; `assembleWavesNewsletter` remains in the codebase
unused). The Beehiiv formula in this guide is canonical again, with two
additions that survived from the overhaul:

- **Real event thumbnail per card, in ADDITION to the reaction GIF** —
  rendered after the hype paragraph **when the event has art**; an
  imageless event simply renders no thumbnail (never a placeholder).
  The GIF stays the joke; the thumbnail is the event's own art —
  feed-supplied, or filled by the daily og:image backfill of imageless
  events' pages (#3036). Still images only — GIF-shaped urls are
  rejected. Standards clients cap height at 220px and bound width to
  the card (`max-width:100%`), with no upscaling of small art;
  **desktop Outlook gets no thumbnail by design** (Word can't
  aspect-fit a bounded image box) and keeps the GIF + full card
  content.
- **Ticket links are click-tracked** — at draft time ticket links
  render as `{{evclick:<eventId>}}` tokens; the live sender substitutes
  a per-recipient tracking redirect, while proof/preview/archive
  resolve them back to the direct event url. The 🔗 fact-line link
  always carries the token; the inline event-name link is conditional —
  it only renders when the hype paragraph contains the official name
  verbatim (prompt-encouraged, not validator-enforced), so a paraphrase
  means the fact-line link is that card's only ticket link. Clicks are
  recorded for reporting only; they do not change an event's score.

Nothing picks a week's events on its own any more: the weekly autopilot,
with its event selection, re-rank and click learning, was removed on
2026-12-31 (its jobs were retired 2026-12-15). What stays upstream is the
100-pt curation score on each event, and the proof email's internal panel,
which compares a lineup with the audience and geography minimums. Neither
alters this guide's voice or anatomy.

## What the generator enforces that the human era couldn't

Wrong day-names shipped in 4 of 8 issues; one issue pasted a
Ticketmaster cart-session URL as a ticket link; another promised
"cannonballs" in the intro/og:image for an event that wasn't in the
lineup. The pipeline's factual lock (eventId anchoring, DB-locked
dates/venues/URLs, hallucinated-claim hard-block) makes that whole bug
class impossible — model prose can never override the database.
