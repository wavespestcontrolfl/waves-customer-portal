// admin-ui-standard: v1
import React, { useEffect, useRef, useState } from "react";
import { ActionFeedback, buttonStyles } from "../../components/ui";

const GSM7_BASIC = /^[@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&'()*+,\-./0-9:;<=>?¡A-ZÄÖÑÜ§¿a-zäöñüà^{}\\[~\]|€]*$/;
const GSM7_EXT = /[\^{}\\[~\]|€]/g;
const META_KEY_PREFIX = "waves_sms_ai_draft_meta_v1:";
const SAFE_ADMIN_HREF_RE = /^\/admin\/[a-z0-9/?=&_%-]+$/i;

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
  const { customer, toNumber, fromNumber, selectedCustomerId, isTechnician = false, phoneKey, smsThreadKey = phoneKey } = opts;
  const trimmed = toNumber.trim();
  const lastMsg = findTargetInboundForDraft({ ...opts, toNumber: trimmed, smsThreadKey });
  const payload = { customerPhone: trimmed, lastMessage: lastMsg?.body || "" };
  if (!isTechnician) payload.rich = true;
  const extras = { customerId: customer?.id || selectedCustomerId, messageId: lastMsg?.id, fromNumber };
  for (const [k, v] of Object.entries(extras)) { if (v) payload[k] = v; }
  return payload;
}

export function buildCustomerLinkRequestBody({ phone, customerId, kind, channel, extra }) {
  const body = { phone, customerId: customerId || undefined, kind, channel: channel || undefined };
  if (extra?.estimateId) body.estimateId = extra.estimateId;
  if (extra?.leadId) body.leadId = extra.leadId;
  return body;
}

export function dispatchSuggestedAction(action, { insertCustomerLink, insertRescheduleLink, insertReserviceLink }) {
  if (!action || action.type !== "composer_link") return;
  if (action.linkKind === "reschedule") return insertRescheduleLink();
  if (action.linkKind === "reservice") return insertReserviceLink();
  return insertCustomerLink(action.linkKind, null, {
    estimateId: action.estimateId || null,
    leadId: action.leadId || null,
  });
}

function clearStoredOriginDraft(ownerId, origin, setDraftForRecipient) {
  if (!origin?.body) return;
  persistAiDraftMeta(ownerId, origin.recipientKey, null);
  setDraftForRecipient(origin.recipientKey, (saved) => (saved.msgBody === origin.body ? { msgBody: "" } : {}));
}

export function extractAiDraftMeta(d) {
  const actions = Array.isArray(d?.suggestedActions) ? d.suggestedActions : [];
  if (!d || (!d.ownerContext?.length && !d.sensitiveHold && !d.mismatchWarning && !d.segments && !actions.length)) return null;
  return {
    ownerContext: Array.isArray(d.ownerContext) ? d.ownerContext : [],
    sensitiveHold: Boolean(d.sensitiveHold),
    holdReason: d.holdReason || null,
    mismatchWarning: d.mismatchWarning || null,
    segments: Number(d.segments) || null,
    suggestedActions: actions,
  };
}

export function useRichAiDraft(opts) {
  const { ownerId, draftRecipientKey, toNumber, selectedCustomerId, fromNumber, replyContext, msgBody, setMsgBody, setDraftForRecipient, phoneKey, smsThreadKey } = opts;
  const [aiDrafting, setAiDrafting] = useState(false);
  const [aiDraftMeta, setAiDraftMeta] = useState(null);
  const [aiDraftError, setAiDraftError] = useState("");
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
    // An error is about the last try: it goes when the text changes or another chat opens.
    if (targetChanged || prevBodyRef.current !== msgBody) setAiDraftError("");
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
    if (!toNumber.trim()) { setAiDraftError("Enter a To number first."); return; }
    const requestBody = msgBody;
    const requestTargetKey = targetRef.current;
    const reqId = ++reqIdRef.current;
    setAiDrafting(true); setAiDraftMeta(null); setAiDraftError("");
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
    } catch (e) { if (reqId === reqIdRef.current) setAiDraftError(`AI draft failed: ${e.message}`); }
    finally { if (reqId === reqIdRef.current) setAiDrafting(false); }
  };
  return { aiDrafting, aiDraftMeta, aiDraftError, runAiDraft };
}

// A failed AI draft shows in the page, under the Send and AI Draft buttons.
// The AI Draft button is the retry, so this line has no button of its own.
export function AiDraftError({ error }) {
  if (!error) return null;
  return <ActionFeedback error className="mt-2">{error}</ActionFeedback>;
}

const CHIP_CLS = buttonStyles({ density: "comfortable", className: "no-underline" });

export function AiDraftActionChips({ actions, busy = false, onRunAction }) {
  const list = Array.isArray(actions) ? actions : [];
  if (!list.length) return null;
  return (
    <div data-testid="ai-draft-actions" className="u-scroll-strip -m-1 flex gap-2 p-1 [&>*]:shrink-0 [&>*]:whitespace-nowrap">
      {list.map((action, idx) => {
        const key = `${action.kind || "action"}-${action.estimateId || action.leadId || idx}`;
        if (action.type === "navigate") {
          if (!SAFE_ADMIN_HREF_RE.test(String(action.href || ""))) return null;
          return (
            <a key={key} href={action.href} target="_blank" rel="noopener noreferrer" className={CHIP_CLS}>
              {action.label}
            </a>
          );
        }
        if (action.type !== "composer_link") return null;
        return (
          <button key={key} type="button" disabled={busy} onClick={() => onRunAction?.(action)} className={CHIP_CLS}>
            {action.label}
          </button>
        );
      })}
    </div>
  );
}

export function AgentDraftRichExtras({ draft, busy = false, onRunAction }) {
  if (!draft) return null;
  const notes = Array.isArray(draft.ownerContext) ? draft.ownerContext : [];
  const actions = Array.isArray(draft.suggestedActions) ? draft.suggestedActions : [];
  const hasLintMismatch = Array.isArray(draft.lintFailures) && draft.lintFailures.some((f) => f?.rule === "service_mismatch");
  const showMismatch = Boolean(draft.mismatchWarning && !hasLintMismatch);
  if (!notes.length && !showMismatch && !actions.length) return null;
  return (
    <div data-testid="agent-draft-rich-extras" className="mt-2 pt-2 border-t border-zinc-200 min-w-0 max-w-full overflow-hidden text-14 space-y-1.5">
      {showMismatch && <div className="font-bold text-alert-fg [overflow-wrap:anywhere]">{draft.mismatchWarning}</div>}
      {notes.length > 0 && (
        <div className="text-zinc-700 [overflow-wrap:anywhere]">
          <span className="font-bold text-zinc-900">Owner context (not sent): </span>
          {notes.join(" · ")}
        </div>
      )}
      <AiDraftActionChips actions={actions} busy={busy} onRunAction={onRunAction} />
    </div>
  );
}

export default function AiDraftMetaPanel({ meta, msgBody, busy = false, onRunAction }) {
  if (!meta) return null;
  const body = String(msgBody || "");
  const segCount = (body.length > 0 ? estimateSmsSegments(body) : 0) || Number(meta.segments) || 0;
  return (
    <div data-testid="ai-draft-meta" className="mb-3 min-w-0 max-w-full overflow-hidden rounded-sm border border-hairline border-zinc-200 bg-zinc-50 px-3 py-2 text-14 text-zinc-900 space-y-1.5">
      {meta.sensitiveHold && <div className="font-bold text-alert-fg [overflow-wrap:anywhere]">Held for personal reply: {meta.holdReason || "Sensitive topic detected."}</div>}
      {meta.mismatchWarning && <div className="font-bold text-alert-fg [overflow-wrap:anywhere]">{meta.mismatchWarning}</div>}
      {meta.ownerContext?.length > 0 && (
        <div className="text-zinc-700 [overflow-wrap:anywhere]">
          <span className="font-bold text-zinc-900">Owner context (not sent): </span>
          {meta.ownerContext.join(" · ")}
        </div>
      )}
      {!meta.sensitiveHold && segCount > 0 && (
        <div className="text-14 text-zinc-600 u-nums">Draft length: {body.length} chars · {segCount} SMS {segCount === 1 ? "segment" : "segments"}</div>
      )}
      <AiDraftActionChips actions={meta.suggestedActions} busy={busy} onRunAction={onRunAction} />
    </div>
  );
}
