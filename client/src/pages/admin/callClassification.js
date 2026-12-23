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

export const isVoicemailCall = (c) => c.answered_by === "voicemail" || c.call_outcome === "voicemail";

// The badge in the row's top right. An answered call is the normal case and has none; on the Voicemail tab (vm) the
// tab's name already says Voicemail.
export function callStatus(call, { deadAir, vm }) {
  if (deadAir) return { label: "Dead air" };
  if (call.direction === "outbound") return { label: isVoicemailCall(call) ? "Their voicemail" : "Outbound" };
  if (call.answered_by === "human") return null;
  if (call.answered_by === "ai_agent") return { label: "AI" };
  if (isVoicemailCall(call)) return vm ? null : { label: "Voicemail" };
  if (isScreenAbandoned(call)) return { label: "Screened out" };
  return isReallyMissed(call) ? { label: "Missed", tone: "alert" } : null;
}
