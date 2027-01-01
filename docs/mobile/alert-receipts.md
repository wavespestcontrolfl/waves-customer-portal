# Alert receipts and backup texts

Owner 2026-12-31: build backup texts, switched off. The app tells the server when an alert showed up. A visit alert
that no phone confirms in time is sent as a text. Gate: `GATE_APP_BACKUP_TEXTS` (dark by default).

This page is the contract between the apps and the server. Both sides must change together.

## The alert

With the gate on, every alert to an account holder's iPhone or Android phone carries one extra top-level field:

| Field | Meaning |
|---|---|
| `arrivalToken` | `<notification id>.<push_subscriptions id>.<signature>`. Signed for this alert and this phone. |

An iPhone alert also carries `aps.mutable-content: 1`, which makes iOS run the receipt extension. An app version
without the receipt code ignores both.

## The receipt: `POST /api/alert-arrivals`

Body `{ "token": "<arrivalToken>" }`, no session. Always an empty `204`. The apps make one try with a 4 second limit,
and never hold or change the alert because of it. The address is fixed in the apps:
`https://portal.wavespestcontrol.com/api/alert-arrivals`.

A phone answers only when the alert shows: iOS does not run the extension when alerts are off for Waves, and the
Android service checks that alerts and that kind of alert are on.

## What the server does

`server/services/messaging/app-backup-text.js`, table `app_alert_arrivals`.

1. A phone's first receipt stamps `push_subscriptions.alert_receipts_at`. No app version is checked: a phone that has
   answered can answer.
2. A stamped phone registered in the last 120 days is sent visit alerts without having opened the app in 72 hours. A
   phone that never answered keeps the 72 hour rule, and its alerts get no backup text.
3. When a stamped phone's alert is accepted, its text waits: 2 minutes for on the way and arrived, 5 minutes for
   appointment updates, reminders, finished-visit and watering notices. A receipt from any of the customer's phones
   ends the wait.
4. No receipt: the same words go as a text, once, by the normal send path (consent and opt-outs are read again). Not
   after 8 PM ET, not later than 30 minutes after the alert, not when any visit it names moved or went on to another step, not when the
   customer's number changed, and not past a watering deadline. All of it, and the receipt, is read again at the handoff
   to the phone company.
5. An alert so late in the day that its text could not follow by 8 PM keeps the 72 hour rule.

Notices that carry a bill, a payment or a request never wait here.

## The app side

| File | What it is |
|---|---|
| `client/resources/alert-receipt/` | The iPhone notification service extension `WavesAlertReceipt`, bundle id `com.wavespestcontrol.portal.AlertReceipt`. `bootstrap-ios.sh` adds it only with `WAVES_IOS_ALERT_RECEIPT=1` (`scripts/mobile/ios_alert_receipt.rb`): it needs its own App ID and signing. Every Xcode Cloud build sets it (`ci_post_clone.sh`). |
| `client/resources/android-alert-receipt/` | The Android messaging service. It extends the push plugin's and takes its place in the manifest. `bootstrap-android.sh` always adds it. |

GitHub builds both on every mobile change.

## Before it is switched on

1. An app version with the receipt code is out. A customer who has not updated keeps the 72 hour rule.
2. On a real iPhone and a real Android phone signed in to a test customer: the alert shows with the app closed and
   `alert_receipts_at` is set. With airplane mode on, the text arrives after the wait.
3. The owner says to switch it on.
