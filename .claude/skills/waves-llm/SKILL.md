---
name: waves-llm
description: Use when adding or modifying ANY LLM call site — model tiers, the DEEP helper, the ROUTES map, cross-provider fallbacks, or model env vars.
---

# Waves LLM call sites — tiers, routing, fallbacks

## 1. Never hardcode a model ID

Import a quality tier from `server/config/models.js`:

```js
const MODELS = require('../config/models'); // adjust path
// MODELS.DEEP / MODELS.FLAGSHIP / MODELS.WORKHORSE / MODELS.ROUTINE / MODELS.FAST / MODELS.VOICE / MODELS.VISION
```

Tiers are **workload tiers** (registry header, directive 2026-07-16 and the
2026-09-25 cost audit): the least-expensive model that is reliably strong for
the lane, Opus reserved for work a human or a customer reads, Fable explicit
only. The test for a lane: if nobody reads the output (a classifier, an
extractor, a verifier whose verdict is consumed by code), it belongs on
`fastStructured` / FAST / WORKHORSE, not `highStakes` / FLAGSHIP. Every tier
is env-overridable (`MODEL_FLAGSHIP`, etc.)
so a model swap is a Railway var flip, never a code hunt. A per-feature pin
that can't use a tier still lives in `models.js` under the `MODEL_<NAME>`
registry convention (see `LAWN_CHALLENGE`) — never in the service file.

Enforced mechanically: `npm run check:domain-rules` fails the build on a
`claude-*` literal outside `models.js` / `llm/deep.js`.

## 2. Picking a tier

Tiers are semantic; the model each tier CURRENTLY resolves to lives only in
`server/config/models.js` (fallback string + env override) — read it there,
never from docs, which go stale.

| Tier | Use for |
|---|---|
| `DEEP` | Deepest reasoning, latency-tolerant, low-volume: agronomic wiki/KB stack, SMS draft verifier, shadow judge, blog fact-check gate. Defaults to the same Opus model as FLAGSHIP, with an OpenAI backup on refusal or API failure (`llm/deep.js`) |
| `EXTREME` | Explicit, latency-tolerant Fable opt-in only — no automatic live workflow routes here; callers must deliberately select it |
| `FLAGSHIP` | Best general reasoning: Intelligence Bar, advisors, analysis, agents |
| `WORKHORSE` | Drafting + content generation |
| `ROUTINE` | Routine INTERNAL lanes moved off the flagship (owner 2026-10-04): staff wiki Q&A, vendor invoice PDFs, lead synopsis (expense categories stay on `highStakes`). Never customer-facing or published output (customer-facing wiki answers stay on `highStakes`, published hero alt text on `visionAnalysis`). Use the `routineAnswer` policy (same OpenAI backup as `highStakes`); a direct SDK site passes `anthropicEffortConfig(MODELS.ROUTINE, MODELS.ROUTINE_EFFORT)`, sizes with `anthropicMaxTokens`, reads with `anthropicText`, and treats `stop_reason: 'refusal'` as a failed read. `ROUTINE_EFFORT` is `low` only while the tier is an always-thinking model, so `MODEL_ROUTINE=claude-opus-4-8` rolls back model and effort together. Not for Fable / Mythos |
| `FAST` | High-volume classification, tagging, signals |
| `VOICE` | Customer-facing copy where warm/natural beats raw reasoning: SMS replies, service recaps, social posts. High-stakes messages (cancellations, complaints) escalate to FLAGSHIP at the call site |
| `VISION` | Image scoring, called with the SDK directly. No Anthropic call sends `temperature` (current models 400 on sampling controls); the Gemini scorer keeps its own |

## 2b. Reading a Message — never `content[0]`

Always-thinking models (Opus 5.5, Fable) put a `thinking` block ahead of the
text block. Read the answer with `anthropicText(response)` from
`services/llm/call.js` (first TEXT block) or `stripThinkingBlocks` from
`deep.js` — never `content[0].text`. Tool loops push `response.content` back
whole (thinking blocks included) so the next turn stays valid.

Opus 5.5 / 5.6 readiness (2026-09-25; both 5.6 models since 2026-12-28 take the same requests and also answer `stop_reason: 'schema_enforcement_failed'`, which `llm/call.js` fails): request sizing lives in
`server/services/llm/anthropic-wire.js`. `anthropicMaxTokens(model, cap)` raises
a cap to a thinking floor on models that think by default (Opus 5+, Fable,
Mythos — thinking spends from `max_tokens` ahead of the text block) and leaves
it alone everywhere else; `anthropicEffortConfig(model)` spreads the
`MODEL_ANTHROPIC_EFFORT` pin (5.5 defaults to `medium`, 4.8 to `high`) onto
models that accept every effort level (Opus 4.7+, Sonnet 5+, Fable, Mythos).
The adapter and the DEEP helper apply both; **a new direct SDK call on an Opus
tier must too** (`max_tokens: anthropicMaxTokens(MODELS.X, n)` plus
`...anthropicEffortConfig(MODELS.X)`), and it runs inside the call ledger:
`await ledgerCall('anthropic', MODELS.X, () => client.messages.create({...}),
{ laneId: '<switchboard lane>' })` with the lane's policy at `ledger: 'call'`.
`tests/llm-call-ledger-coverage.test.js` fails on an unwrapped direct call
outside its short, counted list of known exceptions (streaming voice, and lanes
whose Gemini / OpenAI legs are still raw fetches). `thinking: { type: 'disabled' }` and
forced `tool_choice` any/tool are 400s on 5.5 — only the two VOICE lanes send
the former (VOICE is Sonnet) and nothing sends the latter. Flip order in the
registry header.

## 2c. Caching

The adapter and the DEEP helper both put an ephemeral breakpoint on the
system prompt, so repeat calls inside five minutes read it back at ~0.1x.
A `dispatch` payload may pass `cacheTtl: '1h'` (Anthropic legs only) to keep
the entry an hour: the write costs 2x instead of 1.25x, so use it only for a
fixed system prompt whose calls often come 5 to 60 minutes apart (the SMS
drafter, the SMS extractor, the commitment check). Only fixed text belongs in
`system`; a date, a gate flag or evidence goes in `text`, or every call
rewrites the cache.
Minimum cacheable prefix: 512 tokens on Opus 5 / 5.5 / Fable, 1024 on Opus 4.8
and Sonnet 5, 2048 on Opus 4.7, 4096 on Opus 4.5 / 4.6 and Haiku 4.5 — a
shorter prompt never caches, whatever the TTL (the previsit brief's ~450-token
prompt is below all of them). Check `cached_input_tokens` in `llm_dispatch_log`
before and after any caching change.

## 3. DEEP call sites — the helper is mandatory

Every DEEP call goes through `server/services/llm/deep.js`:

```js
const { createDeepMessage } = require('../llm/deep');
const response = await createDeepMessage(anthropicClient, { ...params });
```

Why (both have caused real parsing bugs):
- **Thinking blocks.** Always-thinking models (Fable, and Opus 5.5 once the
  tiers flip) put `thinking` blocks ahead of the `text` block, so
  `content[0].text` reads the wrong block. The helper strips them.
- **Refusals.** The model's safety classifiers can refuse benign
  pesticide/termiticide-adjacent content (HTTP 200, `stop_reason: 'refusal'`).
  The helper retries on OpenAI (`TEXT_POLICIES.deepAnalysis.fallback`), and
  API failures get the same backup. On the raw-message path the backup is
  skipped when less than `FALLBACK_MIN_MS` of the caller's time budget
  remains; structured calls (`options.jsonSchema`) go through
  `dispatchWithFallback`, where both legs share one deadline and the OpenAI
  leg runs whenever any budget is left.

Also required at DEEP sites:
- `max_tokens` **≥ 4096** — thinking spends from the same budget.
- Pass your own Anthropic client (per-site timeout/retry config and test
  mocks keep working).

Enforced mechanically: `check:domain-rules` fails on a file referencing
`MODELS.DEEP` without the helper.

## 4. Cross-provider routing (OpenAI / Gemini)

Owner directive 2026-06-17: the best model is the **LIVE** model — no
shadow/competing-model machinery. A lane that leaves the tiers is an entry in
`server/config/models.js`, dispatched through `server/services/llm/call.js`
(the one fail-closed place for OpenAI Responses / Gemini generateContent /
Anthropic SDK): `ROUTES` holds single legs, `TEXT_POLICIES` holds a primary
and a backup for `dispatchWithFallback`.

**The comment on each entry is the record** of its model, its backup and the
owner ruling with its date. Read that entry (and the live variable, which can
override it) before you name or change a lane's model. Never copy lane models
into this file: they change monthly and a copy goes wrong silently.

Rules the entries do not spell out:
- **A provider issue never causes a gap.** Give a new lane a backup on another
  provider, Claude unless an owner ruling says otherwise. Several photo lanes
  back up to OpenAI by ruling, and some lanes have no backup on purpose: do
  not "fix" either.
- **Photo scoring is one model at a time** (owner 2026-09-24): Gemini first,
  the backup only when Gemini returns nothing usable, no parallel fan-out and
  no averaging. A one-model read never surfaces as the two-model "agreed"
  case. That ruling does not cover `property_trio` and `turf_ocr`
  (intentional consensus fan-outs) or the `visionAnalysis` lanes
  (Anthropic-first): leave those without a new ruling.
- **The Fable tie-break shape** (`lawnAssessmentReferee`, owner 2026-09-29:
  one leg, only when two models disagree on a name) is a ruled exception. Do
  not copy it to another lane without an owner ruling.
- **Check a parsed response against its own contract before accepting it.** A
  valid but empty answer (`{}`, a field out of range) is truthy, so it would
  skip the backup and turn missing fields into false zero scores. Pattern:
  `isValidVisionScores` in `lawn-assessment.js`.
- **Gemini 3.x Flash is a thinking model:** join ALL text parts of the
  response, never read `parts[0]`, and budget output tokens for the thinking.
- `thinkingLevel` (LOW | MEDIUM | HIGH), image `label` parts and `audio`
  (Gemini leg only) are dispatcher payload fields any lane may use.

Adding a lane: add the env-overridable entry with its ruling in the comment,
dispatch through `llm/call.js`, and implement the backup. Never call the
OpenAI/Gemini SDK directly from a service (`check:domain-rules`
`no-unwrapped-paid-sdk`).

## 5. The exceptions

- **Call transcription + extraction** keep their own providers/models in
  `call-recording-processor.js` (transcription `OPENAI_TRANSCRIPTION_MODEL`,
  default in that file, with Gemini fallback; V2 extraction routes `CALL_EXTRACTION_PROVIDER` /
  `CALL_EXTRACTION_MODEL`, default `openai`/`gpt-5.6-sol` with a
  registry-pinned Claude Opus fallback — 25-call bake-off 2026-07-18; kill =
  `CALL_EXTRACTION_PROVIDER=gemini`). Pipeline-specific by design; it is
  intentionally NOT in `ROUTES`. Change the extraction route only with a
  fresh bake-off through the exact V2 contract.
- **Managed agents stay on Anthropic** — the Managed Agents API has no
  OpenAI equivalent.
- **Intelligence Bar** has its own model overrides:
  `INTELLIGENCE_BAR_MODEL` / `INTELLIGENCE_BAR_TECH_MODEL` (default
  FLAGSHIP).

## 5b. Gemini 4 & Strict Tool Schemas

When wiring or updating any Gemini 4 tool loop or custom agent:
- Put each tool usage rule **once** inside its JSON schema (`type`, `enum`, `required`, `additionalProperties: false`) instead of repeating tool rules in the system prompt or adding brittle few-shot call examples.
- Keep tool outputs bounded (write large raw logs or payloads to a file/summary rather than dumping huge blobs into conversation turns).

## 6. Checklist for a new LLM call site

1. Pick the tier by job (table above); import from `models.js`.
2. DEEP → `createDeepMessage`, `max_tokens` ≥ 4096.
3. VOICE for customer-facing copy; escalate high-stakes to FLAGSHIP.
4. Cross-provider → `ROUTES` / `TEXT_POLICIES` + `llm/call.js` + a backup (§4).
5. `npm run check:domain-rules` passes.
6. New env vars documented in `docs/gates-and-env.md` (not `CLAUDE.md`).
