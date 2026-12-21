// Suppressed sends can return sent:true with a sentinel instead of a SID.
// Clear a composer only after the SMS/MMS provider has accepted the message.
// Message SID contract: https://www.twilio.com/docs/messaging/api/message-resource
export function isAcceptedSms(result) {
  return Boolean(result?.sent && /^(SM|MM)[0-9a-f]{32}$/i.test(result.providerMessageId || ""));
}

// A job applicant's text goes out on the recruiting rail, which answers with
// an outcome and no SID. An "uncertain" one may have left, so the composer
// must not keep it as if nothing had been sent.
const APPLICANT_RESULTS = {
  sent: () => ({ ok: true, text: "Applicant text sent." }),
  deferred: () => ({ ok: true, text: "Applicant text queued. It goes out at the next allowed time." }),
  uncertain: (body) => ({ ok: false, text: `The applicant may already have this text. Check the thread before you send it again: ${body}` }),
};

// What a finished send shows in the composer. Throws when nothing was handed
// over, which keeps the draft.
export function smsSendResult(result, body, note = "") {
  const applicant = result?.recruiting && APPLICANT_RESULTS[result.outcome];
  if (applicant) return applicant(body);
  if (!isAcceptedSms(result)) {
    throw new Error(result?.reason || result?.error || "Text was not handed to the provider. Your draft is retained.");
  }
  return { ok: true, text: `Provider accepted; delivery is not yet confirmed.${note}` };
}

const HUMAN_REPLY_TYPES = new Set([
  "manual",
  "ai_approved",
  "ai_revised",
  "ai_assistant",
  "ai_assistant_reply",
]);
const DRAFT_REPLY_TYPES = new Set(["ai_approved", "ai_revised"]);
const STAFF_ACTION_CONFIRMATION_SMS_TYPES = new Set([
  "appointment_rescheduled",
  "reschedule_series_confirmation",
  "appointment_recurring_placement_confirmed",
  "service_cancellation_confirmation",
  "service_cancellation_scoped_confirmation",
  "service_cancellation_end_of_term_confirmation",
  "estimate_sent",
  "estimate_updated",
  "estimate_sent_move",
  "estimate_sent_yard_finding",
  "estimate_sent_yard_finding_photo",
]);
const STAFF_ACTION_CONFIRMATION_WINDOW_MS = 72 * 60 * 60 * 1000;

// Keep this aligned with loadUnansweredThreads. `queued` means the provider
// accepted an immediate send; delayed inbox sends use the distinct `scheduled`
// status. A bare `accepted` is not enough delivery evidence in that watcher.
const ANSWERED_STATUSES = new Set(["queued", "sent", "delivered"]);

const NON_ACTIONABLE_INBOUND_TYPES = new Set([
  "opt_out",
  "opt_in",
  "sms_reaction",
  "help_request",
  "reschedule_reply",
  // Keep aligned with server/services/sms-response-policy.js: the portal answered a new-home postcard text itself.
  "mail_home_text_to_book",
]);

function phoneKey(phone) {
  const value = String(phone || "");
  const digits = value.replace(/\D/g, "");
  if (!digits) return "";
  if (/^1\d{10}$/.test(digits)) return digits.slice(-10);
  if (/^\d{10}$/.test(digits) && !value.trim().startsWith("+")) return digits;
  return `+${digits}`;
}

function businessLineKey(message) {
  return phoneKey(message?.direction === "inbound" ? message.to : message.from);
}

function messageTime(message) {
  return new Date(message?.createdAt).getTime();
}

function responseTime(message) {
  return new Date(message?.responseCreatedAt || message?.createdAt).getTime();
}

function isActionableInbound(message) {
  if (message?.direction !== "inbound") return false;
  const messageType = message.responseMessageType || message.messageType || "";
  return !NON_ACTIONABLE_INBOUND_TYPES.has(messageType) && !messageType.startsWith("job_");
}

function draftReplyMatches(message, messageType, inbound) {
  if (!DRAFT_REPLY_TYPES.has(messageType)) return true;
  return Boolean(inbound.id && message.responseReplyToMessageId && String(message.responseReplyToMessageId) === String(inbound.id));
}

function isOutboundAnswer(message, line, inbound, latestInboundAt) {
  if (message?.direction !== "outbound" || businessLineKey(message) !== line) return false;
  if (message.responseIsAnswer === false) return false;
  const messageType = message.responseMessageType || message.messageType;
  const isStaffConfirmation = STAFF_ACTION_CONFIRMATION_SMS_TYPES.has(messageType) && message.responseIsAnswer === true;
  if (!HUMAN_REPLY_TYPES.has(messageType) && !isStaffConfirmation) return false;
  if (!draftReplyMatches(message, messageType, inbound)) return false;
  if (!ANSWERED_STATUSES.has(message.responseStatus || message.status)) return false;
  const createdAt = responseTime(message);
  if (Number.isNaN(createdAt) || !(createdAt > latestInboundAt)) return false;
  return !isStaffConfirmation || createdAt - latestInboundAt <= STAFF_ACTION_CONFIRMATION_WINDOW_MS;
}

export function unansweredSmsReply(messages) {
  if (!Array.isArray(messages)) return null;

  // The server-backed needs-response view marks every returned DTO with an
  // authoritative boolean. Its result can contain only part of a peer's
  // history, so do not reconstruct response state from the visible slice.
  // Ordinary inbox responses omit the field and continue through the local
  // fallback below.
  if (messages.some((message) => typeof message?.responseNeedsResponse === "boolean")) {
    const inbound = messages
      .filter((message) => message?.direction === "inbound" && message.responseNeedsResponse === true)
      .reduce((latest, message) => {
        const createdAt = messageTime(message);
        if (Number.isNaN(createdAt)) return latest;
        return !latest || createdAt > latest.createdAt ? { createdAt, message } : latest;
      }, null);
    if (!inbound?.message?.to) return null;
    return {
      businessLine: inbound.message.to,
      messageId: inbound.message.id,
      messageType: inbound.message.messageType,
    };
  }

  const latestInboundByLine = new Map();
  let latestOptOutAt = -Infinity;

  messages.forEach((message) => {
    const createdAt = messageTime(message);
    if (Number.isNaN(createdAt)) return;
    if (message?.direction === "inbound" && (message.responseMessageType || message.messageType) === "opt_out") {
      latestOptOutAt = Math.max(latestOptOutAt, createdAt);
    }
    if (!isActionableInbound(message)) return;
    const line = businessLineKey(message);
    if (createdAt > (latestInboundByLine.get(line)?.createdAt ?? -Infinity)) {
      latestInboundByLine.set(line, {
        createdAt,
        businessLine: message.to || null,
        message,
      });
    }
  });

  let latestUnanswered = null;
  latestInboundByLine.forEach(({ createdAt: latestInboundAt, businessLine, message: inbound }, line) => {
    // STOP applies to the contact, not one endpoint, and closes any older ask.
    if (latestOptOutAt > latestInboundAt) return;
    // The server classifies historical and new courtesy messages with the
    // same policy used by the badge. Apply AFTER latest-inbound selection:
    // a closer retires the older question instead of exposing it again.
    if (!inbound.media?.length && (inbound.courtesyOnly === true || inbound.spamEnforced === true)) return;
    const answered = messages.some((message) => isOutboundAnswer(message, line, inbound, latestInboundAt));
    if (!answered && latestInboundAt > (latestUnanswered?.createdAt ?? -Infinity)) {
      latestUnanswered = {
        createdAt: latestInboundAt,
        businessLine,
        messageId: inbound.id,
        messageType: inbound.messageType,
      };
    }
  });

  if (!latestUnanswered?.businessLine) return null;
  const { businessLine, messageId, messageType } = latestUnanswered;
  return { businessLine, messageId, messageType };
}
