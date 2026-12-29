# ConversationRelay → Autonomous Booking — Integration Plan

> **Retired 2026-11-29.** This is the plan for the old Sandy. Production AI calls now go to GPT-Live, behind `GATE_VOICE_GPT_LIVE_PRODUCTION` (`docs/gates-and-env.md`). Kept because the shared code in `server/services/voice-agent/` is still used and its comments cite this page.

Status: **Phase 0 built (dark, gated off)** + **no-answer backstop wired into `/voice` (gated, fail-closed)** · Owner: Waves · Lane started 2026-06-27

For the short, current summary — capabilities, permissions, env/config
switches with defaults, proposed roadmap, owner-pending decisions, rollback —
see `docs/sandy-voice-agent.md`. This page stays the engineering detail
(architecture, latency-field semantics, the streaming chunking policy in
full).

## Why this lane exists (the data that justified it)

Pulled from `call_log` (prod, real window Apr–Jun 2026; pre-2026 rows are backfill noise):

- ~320 inbound calls/month and growing.
- **~160 calls/month during business hours reach no live human** (single-tech capacity gap — Adam is on a property and can't answer). This is the dominant miss.
- ~42 calls/month after-hours reach no human.
- So the missed-demand problem is **daytime overflow**, not after-hours. The right deployment is the **no-answer backstop** (`decideVoiceRoute`, `voice-route-decision.js:96`) — answer when a human can't, regardless of hour — which targets the ~160/mo bucket plus the ~42/mo after-hours one.

**Build-vs-buy line:** an always-on AI that answers overflow and captures a lead is a commodity (off-the-shelf AI receptionists do this). The custom delta is **on-the-spot booking that honors the Waves drive-time/zone/capacity engine** (`findAvailableSlots`) — only the custom build can call that engine; a generic calendar would double-book or misroute a single drive-time-bound tech. Phase 0 exists to test whether Claude-over-the-phone books cleanly and quickly enough that on-the-spot beats capture-and-callback.

## Architecture

Twilio ConversationRelay does STT **and** TTS on Twilio's side ($0.07/min, incl. STT+TTS; bring-your-own-LLM). Our server runs only a **WebSocket text loop** — no raw audio.

```
Inbound call (Phase 0: dead GA# +19412691697 sandbox)
  └─ Twilio TwiML Bin: <Connect><ConversationRelay url="wss://<host>/ws/voice-agent">
        │  Twilio: transcribes caller, speaks our text back
        ▼
   wss /ws/voice-agent   (relay-server.js — raw `ws`, path-scoped upgrade,
        │                 coexists with Socket.io dispatch)
        │  setup → prompt ⇄ text → (ws close)
        ▼
   RelayConversation (relay-conversation.js — Claude streaming tool-use loop,
        │             MODELS.VOICE tier, thinking disabled)
        ▼
   tools (relay-tools.js): Phase 0 = capture_lead → createLeadFromExtraction
        ▼
   Existing Leads pipeline (unchanged) — every call leaves a lead (the floor)
```

## What Phase 0 ships (this PR)

New, self-contained module `server/services/voice-agent/`:

- `relay-protocol.js` — single source of truth for the ConversationRelay wire format (inbound `prompt` parse, outbound `text`/`end` frames) + `buildRelayTwiML()`. **All wire-format risk is isolated here.**
- `relay-tools.js` — Phase 0 `capture_lead` tool → existing `createLeadFromExtraction`.
- `relay-conversation.js` — the Claude streaming tool-use loop; capture-floor on hangup.
- `relay-server.js` — `attachVoiceRelay(httpServer)`: gated raw-`ws` endpoint, path-scoped upgrade.

One hook in `server/index.js` (gated try/catch after `attachSockets`). The original Phase 0 PR made **no changes** to the live `/voice` webhook; the backstop graduation below adds a gated, fail-closed change to it.

### Locks (all fail-closed)

- `VOICE_RELAY_ENABLED` (default off) — independent of `GATE_VOICE_AI_AGENT` so Phase 0 doesn't disturb the ElevenLabs capture path. With it off, `index.js` attaches **nothing** (no ws server, no upgrade listener).
- `ANTHROPIC_API_KEY` required or it refuses to attach.
- Sandbox-only: owner wires the TwiML Bin to the **dead GA# number only**.

## Coexistence safety (the only live-path-sensitive bit)

Socket.io registers its own `upgrade` handler and only acts on `/socket.io/`. We add a second `upgrade` listener that handles **only** `/ws/voice-agent` and returns without touching the socket for every other path. Node fires all listeners; the two don't interfere.

**Phase 0 exit gate (verify before merge, not after):** with `VOICE_RELAY_ENABLED=true` on a test boot, confirm (a) a dispatch Socket.io client still connects and receives a `dispatch:admins` event, and (b) a `wss://…/ws/voice-agent` client completes the relay handshake. If (a) regresses, do not merge.

## Owner steps to test Phase 0 on the sandbox

1. Deploy this branch (or run locally) with `VOICE_RELAY_ENABLED=true`, `ANTHROPIC_API_KEY`, and **`VOICE_RELAY_WS_SECRET`** (a long random string) set. Without the secret the ws endpoint **refuses to attach** (fail-closed) — it is otherwise public and can spend tokens / write leads.
2. Set `VOICE_RELAY_SANDBOX_NUMBER` to an **inactive** Twilio number — one that `server/config/twilio-numbers.js` either does not register or lists under `unassigned`. **The route enforces this:** a registered live line configured here is refused (403 on every call, one error log) — `+19412691697` is still registered as the Google Ads — Pest tracking line and seeded as an active paid source, so to keep using it as the sandbox, move it to `unassigned` (and retire the paid-source seed) first; otherwise pick another number. Then point that number's **voice URL at `POST https://<host>/api/webhooks/twilio/relay-sandbox`** (the same Twilio-signature-validated mount as `/voice`). The route mints the per-call token server-side (`buildRelayTwiML`), so the WS secret lives only on the server; the Twilio Function that used to hold a copy of `VOICE_RELAY_WS_SECRET` is retired — delete it once the number is repointed. The route refuses any `To` other than the sandbox number (403) and hangs up with a spoken notice when the relay is not attached. The `/ws/voice-agent` upgrade is rejected (socket destroyed) unless the token verifies against that CallSid, is unexpired, and has not been used — so a captured URL is worth one replay attempt on a call that has already ended.

   Every sandbox call gets a `call_log` row with `source='voice_relay_sandbox'` (excluded from the calls tab, the unified inbox, and the audits), so the session's transcript, `transcription_metadata.latency` (per-turn latency summary) and `.versions` (model / prompt sha / profile / voice stamps) land exactly as they do for a production call. A sandbox relay failure hangs up (`/relay-complete?sandbox=1`) instead of recording voicemail.

   **Cell codes.** From answer until three seconds after the recording disclosure finishes, the route accepts a two-digit DTMF code that selects a relay profile for that call (the audio runner sends it with `sendDigits`; a human caller who waits gets the production profile — exactly what a customer hears):

   | Code | Profile |
   |---|---|
   | 01 | `nova_baseline_v1` |
   | 02 | `nova_hints_v1` |
   | 03 | `flux_balanced_v1` (eot 0.8) |
   | 04 | `flux_fast_v1` (eot 0.6) |
   | 05 | `flux_noise_resistant_v1` (ignoreBackchannel + interruptSensitivity medium) |
   | 06 | `flux_reporting_v1` (reportInputDuringAgentSpeech speech) |
   | 07 | `flux_smartformat_off_v1` |
   | 08 | `flux_tts_normalization_v1` |
   | 09 | `flux_partials_probe_v1` (sandbox-only; counts Flux partials, never acts on them) |
   | 10 | `flux_multilingual_es_v1` (sandbox-only; Deepgram Flux Multilingual — Sandy voice stack plan, Phase 0). Same `speechModel="flux"` every other Flux profile uses; renders `language="multi"` (Twilio's own STT/TTS auto-detect switch) **plus** the same `<Parameter lang=es>` marker the Spanish-menu vestibule carries, so the session is treated as Spanish end to end (prompt addendum, fallback copy, streaming hold) rather than only at the Twilio STT/TTS layer. See relay-profiles.js's own citations for the exact Twilio doc sections confirming `speechModel`/`language` values. **Not yet confirmed by a real call** — dial this cell on the sandbox number to verify transcription quality and mid-call language switching before trusting it for a real Spanish caller. |
   | 99 | raw `VOICE_RELAY_SANDBOX_ATTRS` JSON |

   Production picks a profile with `VOICE_RELAY_PROFILE=<id>` (unset = the untuned relay, byte-identical TwiML). `relay-profiles.js` is the only place the attributes are chosen; the allowlist and value validation follow Twilio's `<ConversationRelay>` noun docs.
3. Call the GA# and confirm: it answers, sounds natural, latency feels OK. **This call answers the build-vs-buy question.** No lead, ticket or booking is expected — a sandbox call is a dry run (its write tools are answered without running, so the conversation still sounds like production) — so verify the sourced `call_log` row (`source='voice_relay_sandbox'`) instead. Then read the row: `latency` should carry `prompt_to_first_send_*` on every turn and the `stop_to_first_audio_*` audio metrics only once Twilio's speaker events (`events="speaker-events tokens-played"`, on in every profile) are observed — the first call also pins the undocumented event payload shape (logged as `relay event shape seen …`, key names only). A deliberate barge-in should truncate the stored agent line to what was played, marked `[interrupted]`.

⚠️ On the first live call, verify the inbound `prompt` text field and outbound `text` frame against the deployed ConversationRelay version — `relay-protocol.parsePrompt()` already tolerates `voicePrompt`/`payload.text`; adjust there if needed.

## Graduating to the production no-answer backstop (`/voice`)

The TwiML-Bin sandbox proves the relay works on one number. To make the agent the
**real no-answer backstop** — answering daytime/after-hours overflow on *every*
Waves number — the relay is now wired into the existing routing seam instead of a
standalone bin. This is what lets a number serve double duty: e.g. the Google Ads
tracking number `+19412691697` can be a normal tracked line **and** have the agent
pick up when no human does (see the DNI lane — it resolves the number-ownership
conflict between the two lanes).

**How it's wired (already built on this branch):** the backstop machinery already
existed on main — `decideVoiceRoute('after_dial')` (`voice-route-decision.js`) is
called from `/call-complete` when a dial goes unanswered, and `/voice` shortens
the staff ring when a backstop is reachable. It was dormant only because
`call_routing.agentEndpoint` defaults to empty, and its handoff emitted `<Dial>`
(for a PSTN/SIP agent), not ConversationRelay. The change:

- `agentHandoffKind(config)` classifies the configured `agentEndpoint`:
  `relay` (a `wss://` URL **and** the relay ws server *actually attached* —
  `isRelayAttached()`, which reflects every prerequisite: enabled flag +
  `ANTHROPIC_API_KEY` + `VOICE_RELAY_WS_SECRET` + deps loaded), `relay_disabled`
  (a `wss://` URL but the server did not attach), `dial` (PSTN/SIP), or `none`.
  Basing this on the *attach state* rather than the raw env flag means a
  half-configured relay falls through to voicemail instead of a dead endpoint.
- When `relay`, `/voice` (answers-first) and `/call-complete` (backstop) return
  `buildRelayTwiML({ callSid })` (`<Connect><ConversationRelay
  url="wss://…/ws/voice-agent?callSid=…&t=…">`) — the same wire format the
  sandbox uses, now served from the app, carrying a token minted for THAT CallSid
  (never the secret) which authenticates the upgrade once and expires in minutes.
- `appendAgentHandoff()` refuses a `wss://` endpoint, so a misconfig can never
  `<Dial>` a WebSocket URL as a phone number. `relay_disabled`/`none` fall through
  to the existing human/voicemail flow **byte-for-byte**.
- On relay session close, `relay-conversation.end()` stamps
  `call_outcome='ai_handled'` / `answered_by='ai_agent'` (keyed by CallSid) and
  resyncs the message row, so backstop-answered calls don't linger as
  `no-answer`/null in reporting.

**Fail-closed posture (all must hold, or it's the exact voicemail flow as today):**
1. `isEnabled('voiceAiAgent')` — the feature gate; off (default) short-circuits
   before any config read, so the staff simul-ring + voicemail are unchanged.
2. `call_routing.agentEndpoint = wss://<host>/ws/voice-agent` — names the relay
   as the agent (set via the admin call-routing settings API).
3. `VOICE_RELAY_ENABLED=true` + `ANTHROPIC_API_KEY` + `VOICE_RELAY_WS_SECRET` —
   all required for the `/ws/voice-agent` server to actually attach; otherwise
   `agentHandoffKind` returns `relay_disabled` and the call stays on voicemail
   (never stranded). The secret also MINTS the per-call upgrade token — a
   connection without a valid, unused `callSid`+`t` pair for a live CallSid is
   rejected before handshake, and the secret itself is never accepted as a
   credential (see AGENTS.md, public-route inventory).

**Owner steps to activate the backstop (after Phase 0 sandbox passes):**
1. Re-point `+19412691697` (and any other number) **back to `/api/webhooks/twilio/voice`** — remove the standalone TwiML Bin.
2. Set `VOICE_RELAY_ENABLED=true` + `ANTHROPIC_API_KEY` + `VOICE_RELAY_WS_SECRET` (long random string) on the deploy.
3. Set `call_routing.agentEndpoint = wss://<deployed-host>/ws/voice-agent` (admin call-routing settings). Leave `noAnswerBackstopEnabled` at its default `true`.
4. Enable the `voiceAiAgent` feature gate.
5. Place a test call, let it ring out (don't answer) → the agent should pick up
   as the backstop and a lead should land. `call_outcome` flips off `voicemail`
   and `answered_by='ai_agent'` on backstop-answered calls.

To pause it instantly without a deploy: clear `agentEndpoint` (or turn off the
`voiceAiAgent` gate) → every call returns to the normal voicemail flow.

## Latency fields (`call_log.transcription_metadata.latency`)

Every relay call's close writes a per-call latency summary
(`relay-transcript.summarizeTurnStats`) into `transcription_metadata.latency`.
Two kinds of field live there:

- **Application clocks** — `prompt_to_first_send_*`, `first_token_p50`,
  `model_ms_total`, `tool_ms_*` — timestamped entirely on our own server
  clock (prompt frame received → first text frame sent / first model token).
  These are never null for lack of a Twilio subscription.
- **Provider-derived spans** — `endpoint_delay_*`, `stop_to_first_send_*`,
  `send_to_first_audio_*`, `stop_to_first_audio_*` — built from Twilio's
  `caller_speaking_end` / `agent_speaking_start` speaker events, which only
  arrive when the rendered `<ConversationRelay>` carries
  `events="speaker-events tokens-played"` (a relay profile —
  `relay-profiles.js`'s `EVENTS_ALL`). An **untuned** call (no
  `VOICE_RELAY_PROFILE`) renders no `events` attribute at all, so every one
  of these four fields is null on every untuned call — that is expected, not
  a bug, and `audio_metric_turns` will read `0`.

**Every null in the four provider-derived fields is now explainable.** The
summary carries either a single `audio_metrics_reason` (when all four share
one cause — the common case) or a per-field `missing: { field: reason }` map
(a partial outage, e.g. caller events arrived but agent ones never did).
Reasons:

| Reason | Meaning |
| --- | --- |
| `events_not_subscribed` | The session's relay profile never rendered the needed `events` attribute. |
| `no_events_received` | Subscribed (or unknown), but not one relevant event arrived this call. |
| `insufficient_turns` | EVERY boundary kind the span needs arrived this session, but no turn ever carried both stamps together. |
| `partial_events_received` | One boundary stream arrived and the other never did (e.g. `caller_speaking_end` events but no `agent_speaking_start`) — a partial provider-event outage, not a pairing problem. |
| `instrumentation_unknown` | At least one relay leg was persisted before this instrumentation existed (no `observability` block), so its silence cannot be read as zero events. `observability.instrumentation_unknown: true` marks the row. |

`latency.observability` carries the session-level evidence behind those
reasons, so a single stored row is enough to diagnose it without pulling
logs: `events_subscribed: { speaker, tokens_played }` (derived from the
active relay profile's `events` attribute, or `null` when the profile id
can't be resolved — e.g. a sandbox raw-attribute cell), `events_received`
(a count per Twilio event kind actually seen this call), and `event_shapes`
(the first redacted key-name shape seen per kind — names only, never
values, for spotting an undocumented ConversationRelay payload change).

`latency.boundaries_version` (currently `1`) pins the meaning of each span's
two clock ends — the actual boundary text lives in code
(`relay-transcript.LATENCY_BOUNDARIES`) rather than bloating every row, and
distinguishes an **application-observed** clock (our own timestamp) from a
**provider-reported** one (a Twilio event's arrival is a proxy for the real
instant, not an exact measurement — "first text sent" is not "first audio
heard").

Each turn stat also carries `turn` (index), `rounds` (model round count),
`renderer`, and `segmentGeneration` — the PER-SOCKET generation the turn ran
under, stamped by `relay-server.js` from the upgrade token's nonce on every
authenticated relay socket, including the first leg of a call that never
reconnects. It is **not** a reconnect-only or "resumed leg" marker: an
ordinary, never-reconnected call still carries a (single, non-null)
generation on every turn. What it correlates is a turn to the socket/leg it
ran on — a call with N legs (N-1 reconnects) shows N distinct values across
its turns, in mint order. `null` only when a caller passes turn stats that
never went through a socket at all (a bake-off/synthetic fixture). So a
single stored metric can always be traced back to its session + socket/leg +
turn.

## Streaming renderer (PR C)

`VOICE_RELAY_RENDERER=block|stream` selects how agent text reaches Twilio,
resolved once per session and pinned for its lifetime (same
resolve-once/allowlist/warn-once pattern as the `VOICE_RELAY_INBOUND_MODEL`
override). `VOICE_RELAY_SANDBOX_RENDERER` outranks it for sandbox sessions
only. An unrecognized value falls back to `block` with one logged warning —
never a silent substitution. Default (`block`, unset) is byte-identical to
this lane's original behavior: one whole utterance per Twilio text frame,
sent only after the model round's `finalMessage()` resolves — `renderer:
'block'` in every turn stat, `renderer_version: 'block-v1'` in the session
version stamp.

`stream` sends sentence-complete chunks as `stream.on('text', …)` deltas
arrive (`{type:'text', token, last:false}` frames, `last:true` on the
close), stamped `renderer: 'stream-v1'` / `renderer_version: 'stream-v1'`.
Chunking policy (`server/services/voice-agent/relay-stream-renderer.js`):

1. **Flush at a completed sentence boundary** — `.`/`!`/`?` (+ an optional
   closing quote/paren) followed by whitespace. An incomplete trailing
   fragment is held for the next delta. A `.` is NOT a boundary when the
   token right before it is a common abbreviation (Mr/Mrs/Ms/Dr/St/Ave/
   Blvd/Rd/Ln/Ct/Hwy/Jr/Sr/vs/etc/approx/No/Mt/Ft/Pt/Apt/Ste/e.g/i.e/a.m/
   p.m/U.S — `ABBREVIATIONS`) or a single-letter initial ("J. Smith") —
   "We service St. Petersburg." and "Please ask Dr. Smith." hold past the
   abbreviation's own period, not just to it.
2. **A sentence streams ONLY if it's ALLOWLISTED-safe — an ordinary
   statement holds by default.** The policy inverted from a commitment
   BLOCKLIST to a safe-shape ALLOWLIST because a blocklist never converges:
   Codex found "I'll book that" slipping the original hold-verb list; the
   very next audit pass found "I'll take care of that", "let me put that
   through", "I'll get that over to the team", "consider it handled" — an
   unbounded set of ways to phrase "this is done." `isStreamSafe` (see
   SAFE_FILLER_RE) allows exactly two shapes: (a) the whole trimmed
   sentence is zero-or-more acknowledgments (sure/okay/great/got it/
   thanks/…) optionally followed by ONE read-only clause — a modal (let me
   / I'll / I'm going to / I can / give me a moment to…) plus a read-only
   verb (check/look/look up/take a look/pull up/see/find/double-check —
   NEVER a write verb) and an optional object, or a bare "one moment" /
   "hang on" / "bear with me" — optional trailing "please"; or (b) the
   sentence is a ONE-CLAUSE question: an optional acknowledgment, then a
   question word or auxiliary (what/when/where/how/is/are/do/can/would/
   anything/…), and no clause joiner (, ; : dashes, and/so/but/because)
   before the final `?` (`QUESTION_RE`) — so "I've handled that, anything
   else?" holds. "Let me check on that and I'll
   take care of it." does NOT match (two clauses; the grammar allows
   exactly one). This costs nothing real: the actual latency win was always
   the LEADING acknowledgment/filler ahead of the model's real content, not
   "stream everything until proven risky" — and that's exactly what the
   allowlist covers.
3. **`needsHold` still VETOES**, independently of `isStreamSafe` — a
   sentence holds even if it would otherwise be allowlisted (e.g. "Is nine
   a.m. open?" is a question but holds on the date/time veto) — when it
   contains a dollar amount (reusing `eval/voice-relay-spoken-checks`'s
   `amountMentions`), ANY digit, a date/time expression (weekday/month
   names, relative days and parts of day, week/month, spoken clock times
   like "at nine" or "two o'clock", ordinals like "the fifteenth" —
   `DATE_TIME_RE`), a negation, a **commitment-or-success claim**: an
   explicit commitment verb (booked/scheduled/sent/charged/refunded/
   confirmed/reserved/created/completed/done/processed/…) OR a success
   phrase that asserts the same outcome without one — "you're all set",
   "taken care of", "got you booked", "on the calendar", "locked in",
   "I've sent that over", "someone will call you" (`COMMITMENT_OR_SUCCESS_RE`)
   — OR a **future/modal write commitment**: "I'll book that", "I'm going
   to reschedule that", "let me submit that", or a bare `-ing` form of a
   write verb ("Booking that now.") (`WRITE_COMMITMENT_RE`; read-only verbs
   — check, look, pull up, see, find — are never in that list, so "Let me
   check on that for you." still streams). These date/negation/commitment
   patterns are English-only, so a **Spanish session never flushes
   progressively** (its stream state starts holding — block timing,
   released at finalize under the write-tool check), and in any session a
   sentence with Spanish orthography or a common Spanish function/success
   word ("listo", "ya quedó", "agendada", "reservado", …;
   `NON_ENGLISH_HINT_RE`) is held too. Once one sentence in a round fails
   EITHER check (not allowlisted, or vetoed), every sentence after it in
   that same round holds too — never reordered, never partially released.
   Independently, the round loop also stops flushing the instant ANY
   `tool_use` content block starts streaming (belt-and-braces — text ahead
   of a tool call has usually already streamed by the time that event
   fires).
4. **Release the held tail only at `finalMessage()`**, under the exact same
   write-tool suppression check the block renderer already runs
   (`hasPendingWrite` / `WRITE_TOOLS` in `relay-conversation.js`): if the
   round ends in a write tool call, the held tail is dropped from both the
   air and the assistant history (never spoken, never stored) — anything
   already flushed before the hold point stays spoken and stays in history,
   so the transcript agrees with what the caller actually heard. If not, the
   held tail is sent as the closing chunk. If a barge-in lands WHILE that
   release's own late-supersession recheck (next bullet) is in flight, the
   tail is dropped exactly the same way, and the round's history is closed
   with ONLY the sent prefix — never the model's full generated text — with
   any `tool_use` block paired to a synthetic "not run" result so the next
   model call's history never carries an unpaired tool call (mirrors how
   the tool-result loop already ends a round the caller interrupted mid-way).
5. **EVERY progressive flush — not just the round's first — revalidates
   session ownership**, the SAME late-supersession recheck the block
   renderer runs immediately before `say()` (a reconnect can take the
   CallSid claim mid-round, and the old socket must not speak from cached
   account context). There is no synchronous cross-socket takeover signal
   to shortcut this with — relay-server.js keeps no in-process registry of
   a call's owning socket, only the `call_log` claim row
   `_sessionSuperseded()` reads — so each queued sentence's check-then-send
   step is serialized through a per-round promise chain (`_queueOrFlush` in
   `relay-conversation.js`): order is preserved, a stale/aborted/closed
   round no-ops, and the moment any check finds the session superseded, the
   REST of the round is withheld (not just that one sentence) and ends
   through the same superseded end-session path the block renderer's own
   recheck uses. `_finalizeStreamedRound` awaits the whole chain before
   reading what was actually sent. Every step in that chain is also
   caught-and-logged: a throw (most plausibly `_send` itself failing) never
   leaves the chain REJECTED — `.then(onFulfilled)` with no `onRejected` on
   a rejected promise just passes the rejection through, which would skip
   every later queued sentence outright, surface as an unhandled rejection
   (`_onStreamTextDelta` never awaits its own call into the chain), and
   abort `_finalizeStreamedRound`'s bare `await` instead of finalizing
   cleanly — so a step that throws logs it, marks the round `failed` (its
   own flag, NOT `withheld`: the call still belongs to this socket, so it
   must never end as `superseded`), and returns normally, keeping the chain
   itself fulfilled so every later step no-ops. Each chunk is sent BEFORE
   it is recorded, so a send that throws leaves no transcript or history
   claim for text that never reached Twilio.
6. **Finalize checks barge-in and failure FIRST.** Right after awaiting the
   flush chain — before the write-tool branch or the tail release touches
   the entry, the air, or history — an aborted signal (barge-in) or a
   `failed` round ends via `_closeStreamedRoundEarly`: history keeps only
   the sent prefix plus any `tool_use` paired with a "not run" result, no
   tool runs, and no further frame is sent — except that a `failed` round
   first makes a best-effort `last:true` close of the open token group and
   then gets the same recovery as a mid-stream model failure (handoff if
   the failure policy says so, else the failure copy), so the caller is
   never left in dead air. `_closeStreamEntry` is a no-op
   on an entry `interrupt()` already cut, so a late close can never send a
   stray `last:true` or overwrite the played-text record.

Interruption: a barge-in aborts the round's own `AbortController` (unchanged
mechanism); every send call in the streaming path checks that controller's
`signal.aborted` first, so a chunk queued before the abort but delivered
after it is dropped rather than resurfacing. A round's streaming state is
local to that round and is never read by a later round, a reconnect, or a
transfer. A mid-stream timeout/error closes the open utterance with an empty
`last:true` frame (no replay of anything already sent), pushes exactly the
sent prefix as its own assistant history message (so the model's next round
knows what it already told the caller — the block renderer's own failures
never have partial text to preserve, so this only applies to streaming),
before the existing failure copy speaks as its own, separate utterance. The
`played`/`tokens-played` mapping (`_appendPlayed`, `interrupt()`) is
unchanged in its matching logic, but a streaming entry that is still
OPEN (more chunks may still extend it) is never retired early just because
a played event happens to match its CURRENT planned text mid-stream —
retirement is deferred until the entry closes, so a barge-in later in the
same utterance can still find and correctly truncate it; the retirement
check reruns the instant the entry closes in case a played event caught up
while it was deferred.

## Roadmap (not in this PR)

- **Phase 1** — add read-only `get_availability` / `find_slots` tools → agent quotes real openings, still writes a lead. Zero mutation risk.
- **`createSelfBooking` refactor** — extract the body of `POST /api/booking/confirm` (`booking.js:684–1125`) into a reusable service. Load-bearing prerequisite for any booking tool. Slot it here, when the first mutating tool needs it.
- **Phase 2** — `confirm_booking` tool on the **no-answer backstop path** (daytime overflow). Guardrails already exist: `max_self_books_per_day`, advisory-lock race guard, double-submit idempotency; plus a read-back-and-verbal-confirm gate in the system prompt.
- **Phase 3** — `aiAnswersFirst` / scheduled answer-first via existing `call_routing` config.

## Cost
~$0.40–0.55 per ~5-min booking call: ConversationRelay $0.07/min + inbound voice (~$0.04) + a few cents of Claude tokens. Trivial vs one booked job.
