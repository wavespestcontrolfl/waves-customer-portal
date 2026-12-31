# Communications Callback, Voicemail, and Storage Setup

## Callback button

The Calls tab uses the existing outbound bridge endpoint:

- `POST /api/admin/communications/call`
- The server calls the signed-in person's own cell first, or the admin phone when
  they have none saved. A technician, and a call placed for a promise, need a saved cell.
- That person presses `1`.
- Twilio bridges to the customer and records the call.

Rows launched from call history are tagged in `call_log.source` as
`admin-callback` and include `metadata.relatedCallId` when the callback came
from an existing call row.

## Voicemail

The failure mode is direct cell forwarding. If Adam or Virginia's carrier
voicemail answers a forwarded inbound call, Twilio treats the call as answered
and the caller reaches the personal cell voicemail instead of Waves voicemail.

The app-owned inbound fallback now screens forwarded staff legs:

1. Caller hears the Waves disclosure greeting.
2. Twilio simul-rings the configured staff numbers.
3. The staff leg hears `Waves call. Press 1 to connect.`
4. If nobody presses `1`, the call falls through to the Waves voicemail
   recorder, whose `<Record>` completion callback is
   `/api/webhooks/twilio/voicemail-complete`. The optional AI steps, when on, may
   answer before voicemail.

`/api/webhooks/twilio/call-complete` handles dial completion; it is not the
terminal `<Record>` callback.

Required env:

- `WAVES_FALLBACK_FORWARD_NUMBERS=+19415993489,+17206334021`
- `WAVES_GREETING_URL=<approved disclosure greeting MP3>`
- `WAVES_VOICEMAIL_GREETING=short|recorded` (default `short`: an ~8s spoken
  `<Say>` greeting; `recorded` plays `WAVES_VOICEMAIL_URL` instead)
- `WAVES_VOICEMAIL_URL=<Waves voicemail greeting MP3>` (used only when
  `WAVES_VOICEMAIL_GREETING=recorded`, and only on Waves lines: a spoke line always
  speaks its own name)
- `SERVER_DOMAIN=portal.wavespestcontrol.com`

If `WAVES_FALLBACK_FORWARD_NUMBERS` is not set, the app falls back to existing
staff phone env vars (`OWNER_PHONE`, `ADAM_PHONE`, `VIRGINIA_PHONE`,
`OFFICE_MANAGER_PHONE`, `WAVES_OFFICE_MANAGER_PHONE`) so deployed environments
do not silently stop ringing staff during rollout. Set
`WAVES_FALLBACK_FORWARD_NUMBERS` explicitly in production to control the exact
ring list. A number paused in the staff call ring setting
(`server/services/staff-call-ring.js`) does not ring; if every number is paused, all ring.

Inbound voice has gone straight to the app since 2026-05-25; the old Studio Flow is
rollback only (`docs/twilio-studio-flow-contract.md`). Twilio's own voicemail
transcription stopped 2026-11-24 (#8501): the recording processor writes the transcript.

## Storage Model

SMS is already stored in both:

- `sms_log` for legacy reporting and scheduled-message consumers
- `messages` for the unified AI-ready communications timeline

Voice calls and voicemail are stored in:

- `call_log` for call processing, extraction, disposition, and recordings
- `messages` for the unified AI-ready communications timeline

The database stores transcript text, Twilio SIDs, durations, statuses, and
recording metadata. Raw audio stays with Twilio; the portal serves playback
through the authenticated `/api/admin/call-recordings/audio/:id` proxy.

Future agent retrieval should prefer `messages` for chronology and join to
`call_log` only when it needs processing metadata such as `ai_extraction`,
`lead_synopsis`, or call disposition.
