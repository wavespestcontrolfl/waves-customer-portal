// The arrival alert comes while leaving still makes the 2-hour window (owner 2026-12-23): it says to leave until the window
// ends, and that it passed after. The push says the same (server/services/tech-visit-notifications.js trackingPushTitle).
export default function arrivalAlertTitle(payload, now = Date.now()) {
  return Number(payload?.stage) !== 2 && Date.parse(payload?.promised_window?.end_at) > now ? 'Leave now' : 'Arrival window passed';
}
