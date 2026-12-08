import React, { useEffect, useRef, useState } from "react";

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
  const targetKey = smsThreadKey(customer ? customer.phone : toNumber);
  const lineKey = fromNumber ? phoneKey(fromNumber) : "";
  const matchesTarget = (m) => isEligibleInboundMessage(m) && (!customer || m.channel === "sms")
    && smsThreadKey(customer ? m.contactPhone : m.from) === targetKey
    && (!lineKey || phoneKey(m.ourEndpointId || m.to || m.businessNumber || "") === lineKey);
  const latest = pool.find(matchesTarget);
  const replyId = String(replyContext?.messageType || "").toLowerCase().startsWith("job_") ? null : replyContext?.messageId;
  const selected = replyId ? pool.find((m) => m.id === replyId && matchesTarget(m)) : null;
  if (selected && (!latest || new Date(selected.createdAt || 0).getTime() >= new Date(latest.createdAt || 0).getTime())) return selected;
  return latest;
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

function clearStoredOriginDraft(ownerId, origin, setDraftForRecipient) {
  if (!origin?.body) return;
  persistAiDraftMeta(ownerId, origin.recipientKey, null);
  setDraftForRecipient(origin.recipientKey, (saved) => (saved.msgBody === origin.body ? { msgBody: "" } : {}));
}

export function extractAiDraftMeta(d) {
  if (!d || (!d.ownerContext?.length && !d.sensitiveHold && !d.mismatchWarning && !d.segments)) return null;
  return { ownerContext: Array.isArray(d.ownerContext) ? d.ownerContext : [], sensitiveHold: Boolean(d.sensitiveHold), holdReason: d.holdReason || null, mismatchWarning: d.mismatchWarning || null, segments: Number(d.segments) || null };
}

export function useRichAiDraft(opts) {
  const { ownerId, draftRecipientKey, toNumber, selectedCustomerId, fromNumber, replyContext, msgBody, setMsgBody, setDraftForRecipient, phoneKey, smsThreadKey } = opts;
  const [aiDrafting, setAiDrafting] = useState(false);
  const [aiDraftMeta, setAiDraftMeta] = useState(null);
  const reqIdRef = useRef(0);
  const lastDraftRef = useRef(null);
  const prevKeyRef = useRef("");
  const prevBodyRef = useRef(msgBody);
  const skipNextEmptyClearRef = useRef(false);
  const targetKey = buildAiDraftTargetKey({ toNumber, selectedCustomerId, fromNumber, replyContext, smsThreadKey, phoneKey });
  const targetRef = useRef(targetKey);
  targetRef.current = targetKey;

  useEffect(() => {
    const targetChanged = Boolean(prevKeyRef.current && prevKeyRef.current !== targetKey);
    if (targetChanged) {
      setAiDraftMeta(null); setAiDrafting(false); reqIdRef.current += 1; skipNextEmptyClearRef.current = false;
      const origin = lastDraftRef.current; lastDraftRef.current = null;
      clearStoredOriginDraft(ownerId, origin, setDraftForRecipient);
    } else if (prevBodyRef.current && !msgBody) {
      if (skipNextEmptyClearRef.current) skipNextEmptyClearRef.current = false;
      else { setAiDraftMeta(null); lastDraftRef.current = null; persistAiDraftMeta(ownerId, draftRecipientKey, null); }
    }
    prevKeyRef.current = targetKey; prevBodyRef.current = msgBody;
    const saved = readAiDraftMeta(ownerId, draftRecipientKey);
    if (!saved?.body) return;
    if (saved.targetKey === targetKey && msgBody === saved.body) {
      lastDraftRef.current = { body: saved.body, recipientKey: draftRecipientKey };
      if (saved.meta) setAiDraftMeta(saved.meta);
    } else if (saved.targetKey !== targetKey) {
      clearStoredOriginDraft(ownerId, { body: saved.body, recipientKey: draftRecipientKey }, setDraftForRecipient);
    }
  }, [ownerId, targetKey, draftRecipientKey, msgBody, setDraftForRecipient]);

  const runAiDraft = async (fetchAiDraft) => {
    if (!toNumber.trim()) { alert("Enter a To number first"); return; }
    const requestBody = msgBody;
    const requestTargetKey = targetRef.current;
    const reqId = ++reqIdRef.current;
    setAiDrafting(true); setAiDraftMeta(null);
    try {
      const d = await fetchAiDraft(buildAiDraftPayload(opts));
      if (reqId !== reqIdRef.current || targetRef.current !== requestTargetKey) return;
      const meta = extractAiDraftMeta(d);
      if (meta) setAiDraftMeta(meta);
      if (d.sensitiveHold && lastDraftRef.current?.body) {
        const origin = lastDraftRef.current; lastDraftRef.current = null;
        if (msgBody === origin.body) skipNextEmptyClearRef.current = true;
        clearStoredOriginDraft(ownerId, origin, setDraftForRecipient);
      } else if (d.draft) {
        const nextDraft = d.rich ? d.draft : d.draft.slice(0, 160);
        setMsgBody((cur) => {
          if (cur !== requestBody) return cur;
          lastDraftRef.current = { body: nextDraft, recipientKey: draftRecipientKey };
          persistAiDraftMeta(ownerId, draftRecipientKey, { meta, body: nextDraft, targetKey: requestTargetKey });
          return nextDraft;
        });
      }
    } catch (e) { if (reqId === reqIdRef.current) alert("AI draft failed: " + e.message); }
    finally { if (reqId === reqIdRef.current) setAiDrafting(false); }
  };
  return { aiDrafting, aiDraftMeta, runAiDraft };
}

export default function AiDraftMetaPanel({ meta, msgBody }) {
  if (!meta) return null;
  const body = String(msgBody || "");
  const segCount = (body.length > 0 ? estimateSmsSegments(body) : 0) || Number(meta.segments) || 0;
  return (
    <div data-testid="ai-draft-meta" className="mb-3 rounded-sm border border-hairline border-zinc-200 bg-zinc-50 px-3 py-2 text-14 text-zinc-900 space-y-1">
      {meta.sensitiveHold && <div className="font-bold text-[#C8312F]">Held for personal reply: {meta.holdReason || "Sensitive topic detected."}</div>}
      {meta.mismatchWarning && <div className="font-bold text-[#C8312F]">{meta.mismatchWarning}</div>}
      {meta.ownerContext?.length > 0 && <div className="text-zinc-700"><span className="font-bold text-zinc-900">Owner context (not sent): </span>{meta.ownerContext.join(" · ")}</div>}
      {!meta.sensitiveHold && segCount > 0 && <div className="text-14 text-zinc-600 u-nums">Draft length: {body.length} chars · {segCount} SMS {segCount === 1 ? "segment" : "segments"}</div>}
    </div>
  );
}
