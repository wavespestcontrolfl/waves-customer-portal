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

// Transcription sentinels the recording processor writes when a voicemail
// recording contains no usable speech (see call-recording-processor.js:
// the [NO SPEECH]/[VOICEMAIL] transcriber outputs and the implausible-
// transcription rejection sentinel).
const DEAD_AIR_TRANSCRIPTS = new Set(["[NO SPEECH]", "[VOICEMAIL]"]);
const DEAD_AIR_REJECTED_PREFIX = "[Recording had no usable speech";
// A voicemail row with no recording AND no transcript is a hang-up at the
// greeting — but Twilio's recording callback can lag the call row, so a
// fresh call gets a grace window before it's treated as dead air.
const DEAD_AIR_GRACE_MS = 10 * 60 * 1000;

// Dead-air voicemail suppression: spoofed-number robocall waves leave
// dozens of unknown-caller voicemails a week with nothing to hear —
// either a hang-up at the greeting (no recording ever arrives) or a
// silent recording the transcriber affirmatively rejected. Hide them
// from the voicemail bucket; the Dead air button reveals them on demand. Known customers and outbound calls are
// never suppressed.
export const isDeadAirVm = (c) => {
  if (c.direction !== "inbound" || c.customer_id || !isVoicemailCall(c))
    return false;
  const t = (c.transcription || "").trim();
  if (DEAD_AIR_TRANSCRIPTS.has(t) || t.startsWith(DEAD_AIR_REJECTED_PREFIX))
    return true;
  // The authenticated feed passes through installStaffCallRecordingPrivacy,
  // which strips recording_url and exposes recording_available instead —
  // a row with a recording awaiting transcript is NOT dead air.
  return (
    !c.recording_available &&
    !c.recording_url &&
    !t &&
    Date.now() - new Date(c.created_at).getTime() > DEAD_AIR_GRACE_MS
  );
};
