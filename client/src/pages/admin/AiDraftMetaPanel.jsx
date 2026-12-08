import React from "react";

// Compact read-only metadata bar shown above the SMS textarea after AI Draft
// runs. Displays sensitive holds, estimate service-mismatch warnings, staff-only
// owner context, and live SMS segment count recalculated as the operator edits.
const GSM7_BASIC = /^[@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&'()*+,\-./0-9:;<=>?¡A-ZÄÖÑÜ§¿a-zäöñüà^{}\\[~\]|€]*$/;
const GSM7_EXT = /[\^{}\\[~\]|€]/g;

export function estimateSmsSegments(text) {
  const s = String(text || "");
  if (!s.length) return 0;
  if (GSM7_BASIC.test(s)) {
    const ext = (s.match(GSM7_EXT) || []).length;
    const units = s.length + ext;
    return units <= 160 ? 1 : Math.ceil(units / 153);
  }
  return s.length <= 70 ? 1 : Math.ceil(s.length / 67);
}

export function buildAiDraftPayload({ customer, customerMessages, messages, toNumber, selectedCustomerId, phoneKey }) {
  const trimmed = toNumber.trim();
  const last10 = trimmed.replace(/\D/g, "").slice(-10);
  const lastMsg = customer
    ? customerMessages.find((m) => m.channel === "sms" && m.direction === "inbound" && phoneKey(m.contactPhone) === phoneKey(customer.phone))
    : messages.find((m) => m.direction === "inbound" && (m.from === trimmed || (last10 && m.from?.includes(last10))));
  const payload = { customerPhone: trimmed, lastMessage: lastMsg?.body || "" };
  if (!customer && selectedCustomerId) payload.customerId = selectedCustomerId;
  if (!customer && lastMsg?.id) payload.messageId = lastMsg.id;
  return payload;
}

export function isSameDraftTarget(latest, reqCtx, phoneKey) {
  return phoneKey(latest.toNumber) === phoneKey(reqCtx.toNumber)
    && latest.selectedCustomerId === reqCtx.selectedCustomerId
    && latest.fromNumber === reqCtx.fromNumber;
}

export function extractAiDraftMeta(d) {
  if (!d || (!d.ownerContext?.length && !d.sensitiveHold && !d.mismatchWarning && !d.segments)) return null;
  return {
    ownerContext: Array.isArray(d.ownerContext) ? d.ownerContext : [],
    sensitiveHold: Boolean(d.sensitiveHold),
    holdReason: d.holdReason || null,
    mismatchWarning: d.mismatchWarning || null,
    segments: Number(d.segments) || null,
  };
}

export default function AiDraftMetaPanel({ meta, msgBody }) {
  if (!meta) return null;
  const body = String(msgBody || "");
  const liveSegments = body.length > 0 ? estimateSmsSegments(body) : 0;
  const showSegments = !meta.sensitiveHold && (liveSegments > 0 || Number(meta.segments) > 0);
  const segCount = liveSegments || Number(meta.segments) || 0;
  return (
    <div
      data-testid="ai-draft-meta"
      className="mb-3 rounded-sm border border-hairline border-zinc-200 bg-zinc-50 px-3 py-2 text-14 text-zinc-900 space-y-1"
    >
      {meta.sensitiveHold && (
        <div className="font-bold text-[#C8312F]">
          Held for personal reply: {meta.holdReason || "Sensitive topic detected."}
        </div>
      )}
      {meta.mismatchWarning && (
        <div className="font-bold text-[#C8312F]">
          {meta.mismatchWarning}
        </div>
      )}
      {meta.ownerContext?.length > 0 && (
        <div className="text-zinc-700">
          <span className="font-bold text-zinc-900">Owner context (not sent): </span>
          {meta.ownerContext.join(" · ")}
        </div>
      )}
      {showSegments && (
        <div className="text-14 text-zinc-600 u-nums">
          Draft length: {body.length} chars · {segCount} SMS {segCount === 1 ? "segment" : "segments"}
        </div>
      )}
    </div>
  );
}
