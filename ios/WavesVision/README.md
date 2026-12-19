# Waves Vision (iOS Companion for Meta AI Glasses)

Isolated SwiftUI companion app bridging Meta AI Glasses (**Oakley Meta HSTN** and **Meta Ray-Ban Display** via Meta Wearables DAT SDK v1.2.0) to existing live Waves Admin Portal routes (`$0` new backend, `$0/mo` new AI spend).

Kept strictly separate from `ios/WavesPay` so live Stripe Terminal Tap to Pay is never modified.

## Setup
```bash
cd ios/WavesVision
chmod +x bootstrap.sh
./bootstrap.sh
open WavesVision.xcodeproj
```

For physical hardware outside Developer Mode, register Waves Pest Control, LLC at `https://wearables.developer.meta.com/` and set `WAVES_META_APP_ID` and `WAVES_META_CLIENT_TOKEN` in Xcode target build settings.

## Guardrails Enforced
- **Driving Lock (>5 mph):** HUD and capture buttons lock automatically above walking speed.
- **Silent Exterior Recap Clips:** `SilentVideoClipWriter` creates video-only MP4s (zero audio track, capped at 15s) directly feeding live `/api/tech/services/:id/recap-media`.
- **Solo Voice Closeout:** 45s hard auto-shutoff on push-to-talk dictation.
- **No Spoken Gate Codes:** `SafetyGuardrails.spokenBrief` redacts gate/garage/lockbox codes before TTS; codes render visually only.
- **2-Step Confirmed Texts:** `WavesAPI.sendConfirmedText` rejects unconfirmed sends.
- **Owner Intelligence Bar:** Requires `admin` role + Face ID verification within the last 15 minutes; otherwise stays scoped to `tech` context.
