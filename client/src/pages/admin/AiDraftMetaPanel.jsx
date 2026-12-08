import React, { useEffect, useRef } from "react";

const GSM7_BASIC = /^[@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&'()*+,\-./0-9:;<=>?¡A-ZÄÖÑÜ§¿a-zäöñüà^{}\\[~\]|€]*$/;
const GSM7_EXT = /[\^{}\\[~\]|€]/g;
const META_KEY_PREFIX = "waves_sms_ai_draft_meta_v1:";

export function estimateSmsSegments(text) {
  const s = String(text || "");
  if (!s.length) return 0;
  if (GSM7_BASIC.test(s)) {
    const units = s.length + (s.match(GSM7_EXT) || []).length;
    return units <= 160 ? 1 : Math.ceil(units / 153);
  }
  return s.length <= 70 ? 1 : Math.ceil(s.length / 67);
}

function metaStorageKey(ownerId, recipientKey) {
  if (ownerId == null || String(ownerId).trim() === "" || !recipientKey) return "";
  return `${META_KEY_PREFIX}${String(ownerId)}:${recipientKey}`;
}

export function persistAiDraftMeta(ownerId, recipientKey, value) {
  const key = metaStorageKey(ownerId, recipientKey);
  if (!key) return;
  try { if (value) sessionStorage.setItem(key, JSON.stringify(value)); else sessionStorage.removeItem(key); } catch { /* ignore */ }
}

function readAiDraftMeta(ownerId, recipientKey) {
  const key = metaStorageKey(ownerId, recipientKey);
  if (!key) return null;
  try { return JSON.parse(sessionStorage.getItem(key) || "null"); } catch { return null; }
}

export function buildAiDraftTargetKey({ toNumber, selectedCustomerId, fromNumber, replyContext, smsThreadKey, phoneKey }) {
  return `${selectedCustomerId || ""}|${smsThreadKey(toNumber)}|${phoneKey(fromNumber)}|${replyContext?.messageId || ""}`;
}

function isEligibleInboundMessage(m) {
  return m && m.direction === "inbound" && !String(m.messageType || m.message_type || "").toLowerCase().startsWith("job_");
}

function findTargetInboundForDraft({ customer, customerMessages, messages, toNumber, fromNumber, replyContext, phoneKey, smsThreadKey }) {
  const pool = customer ? customerMessages : messages;
  const replyId = String(replyContext?.messageType || "").toLowerCase().startsWith("job_") ? null : replyContext?.messageId;
  const selected = replyId ? pool.find((m) => m.id === replyId && isEligibleInboundMessage(m)) : null;
  if (selected) return selected;
  const targetKey = smsThreadKey(customer ? customer.phone : toNumber);
  const lineKey = fromNumber ? phoneKey(fromNumber) : "";
  return pool.find((m) => isEligibleInboundMessage(m) && (!customer || m.channel === "sms")
    && smsThreadKey(customer ? m.contactPhone : m.from) === targetKey
    && (!lineKey || phoneKey(m.ourEndpointId || m.to || m.businessNumber || "") === lineKey));
}

export function buildAiDraftPayload(opts) {
  const { customer, toNumber, fromNumber, selectedCustomerId, phoneKey, smsThreadKey = phoneKey } = opts;
  const trimmed = toNumber.trim();
  const lastMsg = findTargetInboundForDraft({ ...opts, toNumber: trimmed, smsThreadKey });
  const payload = { customerPhone: trimmed, lastMessage: lastMsg?.body || "" };
  const extras = { customerId: customer?.id || selectedCustomerId, messageId: lastMsg?.id, fromNumber };
  for (const [k, v] of Object.entries(extras)) { if (v) payload[k] = v; }
  return payload;
}

export function useResetAiDraftOnTargetChange({ ownerId, draftRecipientKey, targetKey, msgBody }, { setAiDraftMeta, setAiDrafting, aiDraftReqIdRef, lastAiDraftRef, setDraftForRecipient }) {
  const prevKeyRef = useRef("");
  const prevBodyRef = useRef(msgBody);
  useEffect(() => {
    const targetChanged = Boolean(prevKeyRef.current && prevKeyRef.current !== targetKey);
    if (targetChanged) {
      setAiDraftMeta(null); setAiDrafting(false); aiDraftReqIdRef.current += 1;
      const origin = lastAiDraftRef?.current;
      if (origin?.body) {
        lastAiDraftRef.current = null; persistAiDraftMeta(ownerId, origin.recipientKey, null);
        setDraftForRecipient(origin.recipientKey, (saved) => (saved.msgBody === origin.body ? { msgBody: "" } : {}));
      }
    } else if (prevBodyRef.current && !msgBody) {
      setAiDraftMeta(null); lastAiDraftRef.current = null; persistAiDraftMeta(ownerId, draftRecipientKey, null);
    }
    prevKeyRef.current = targetKey; prevBodyRef.current = msgBody;
    const saved = readAiDraftMeta(ownerId, draftRecipientKey);
    if (!saved?.body) return;
    if (saved.targetKey === targetKey && msgBody === saved.body) {
      lastAiDraftRef.current = { body: saved.body, recipientKey: draftRecipientKey };
      if (saved.meta) setAiDraftMeta(saved.meta);
    } else if (saved.targetKey !== targetKey) {
      persistAiDraftMeta(ownerId, draftRecipientKey, null);
      setDraftForRecipient(draftRecipientKey, (entry) => (entry.msgBody === saved.body ? { msgBody: "" } : {}));
    }
  }, [ownerId, targetKey, draftRecipientKey, msgBody, setAiDraftMeta, setAiDrafting, aiDraftReqIdRef, lastAiDraftRef, setDraftForRecipient]);
}

export function extractAiDraftMeta(d) {
  if (!d || (!d.ownerContext?.length && !d.sensitiveHold && !d.mismatchWarning && !d.segments)) return null;
  return { ownerContext: Array.isArray(d.ownerContext) ? d.ownerContext : [], sensitiveHold: Boolean(d.sensitiveHold), holdReason: d.holdReason || null, mismatchWarning: d.mismatchWarning || null, segments: Number(d.segments) || null };
}

export default function AiDraftMetaPanel({ meta, msgBody }) {
  if (!meta) return null;
  const body = String(msgBody || "");
  const liveSegments = body.length > 0 ? estimateSmsSegments(body) : 0;
  const segCount = liveSegments || Number(meta.segments) || 0;
  return (
    <div data-testid="ai-draft-meta" className="mb-3 rounded-sm border border-hairline border-zinc-200 bg-zinc-50 px-3 py-2 text-14 text-zinc-900 space-y-1">
      {meta.sensitiveHold && <div className="font-bold text-[#C8312F]">Held for personal reply: {meta.holdReason || "Sensitive topic detected."}</div>}
      {meta.mismatchWarning && <div className="font-bold text-[#C8312F]">{meta.mismatchWarning}</div>}
      {meta.ownerContext?.length > 0 && (
        <div className="text-zinc-700"><span className="font-bold text-zinc-900">Owner context (not sent): </span>{meta.ownerContext.join(" · ")}</div>
      )}
      {!meta.sensitiveHold && segCount > 0 && (
        <div className="text-14 text-zinc-600 u-nums">Draft length: {body.length} chars · {segCount} SMS {segCount === 1 ? "segment" : "segments"}</div>
      )}
    </div>
  );
}
