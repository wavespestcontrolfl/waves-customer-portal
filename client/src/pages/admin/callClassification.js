// Shared call-outcome predicates for CallLogTabV2 and WorkQueue.
export function hadConversation(c) {
  return Number(c?.duration_seconds) > 5 || !!c?.recording_available || !!c?.transcription;
}

export function isScreenAbandoned(c) {
  if (c?.direction !== "inbound") return false;
  let meta = c.metadata;
  if (typeof meta === "string") {
    try { meta = JSON.parse(meta); } catch { meta = null; }
  }
  return meta?.preconnect_screen === "gated";
}

export function isReallyMissed(c) {
  return (!c?.answered_by || c.answered_by === "missed") && !hadConversation(c) && !isScreenAbandoned(c);
}
