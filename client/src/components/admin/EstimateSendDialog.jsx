// admin-ui-standard: v1
import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ActionFeedback, Button, CloseButton, Checkbox, Field, Input, Radio, Select, UiSurface } from "../ui";
import useModalFocus from "../../hooks/useModalFocus";
import { etDatetimeLocalToISO } from "../../lib/timezone";
import { formatPhone } from "../../lib/formatPhone";
import { isCleanSend } from "../../lib/estimateSendOutcome";
import { adminLoginUrl } from "../../utils/admin-fetch";
import { isBrowserOffline, offlineBlockMessage } from "../../lib/adminOfflineCore";
import { GmailMark, PhoneMark } from "./brandMarks";
import ProductDocsPicker from "./ProductDocsPicker";
import FieldFindingSendSection, { closeDialogFallback, nextSyncedEdit, resolveExpectedEditVersion } from "./FieldFindingSendSection";

const API_BASE = import.meta.env.VITE_API_URL || "/api";
const SendContext = createContext(null);
const headers = () => ({ "Content-Type": "application/json", Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}` });
const CHANNEL_LABELS = { both: "Text message and email", sms: "Text message", email: "Email" };
const palmsLabel = (count) => `${count} palm${count === 1 ? "" : "s"}`;
const CC_MAX_COUNT = 5;
const CC_EMAIL_MAX_LENGTH = 200;
const CUSTOM_SMS_MAX_LENGTH = 480;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function estimateLinkNeedle(preview) {
  const raw = String(preview?.customerUrl || "").trim();
  if (raw) return raw.replace(/^https?:\/\//i, "");
  const match = String(preview?.messages?.sms || "").match(/(?:https?:\/\/)?portal\.wavespestcontrol\.com\/estimate\/[A-Za-z0-9-]+/i);
  return match ? match[0].replace(/^https?:\/\//i, "") : "";
}

function validateCustomSmsInput({ hasAttempt, method, smsDraft, smsEdited, preview }) {
  if (hasAttempt || method === "email" || !smsEdited) return { customSmsText: null };
  const trimmed = String(smsDraft || "").trim();
  if (!trimmed) return { error: "Text message cannot be empty." };
  if (trimmed.length > CUSTOM_SMS_MAX_LENGTH) {
    return { error: `Custom text message must be ${CUSTOM_SMS_MAX_LENGTH} characters or fewer.` };
  }
  const linkNeedle = estimateLinkNeedle(preview);
  if (linkNeedle && !trimmed.includes(linkNeedle)) {
    return { error: "Keep the estimate link in the text message so the customer can open it." };
  }
  if (!/\breply\s+stop\b/i.test(trimmed)) {
    return { error: 'Keep the "Reply STOP to opt out." disclosure in the text message.' };
  }
  return { customSmsText: trimmed !== String(preview.messages?.sms || "").trim() ? trimmed : null };
}

function EstimateSmsField({ defaultSms, value, edited, locked, onChange, onReset }) {
  return (
    <div>
      <div className="flex items-center justify-between gap-2 mb-1">
        <label htmlFor="estimate-send-sms-text" className="text-14 font-medium">Text message</label>
        {defaultSms && (
          <div className="flex items-center gap-3 text-12 text-ink-secondary">
            <span>{value.length}/{CUSTOM_SMS_MAX_LENGTH}</span>
            {edited && !locked && (
              <button type="button" className="min-h-11 underline text-ink-primary u-focus-ring" onClick={onReset}>
                Reset to default
              </button>
            )}
          </div>
        )}
      </div>
      {defaultSms ? (
        <textarea
          id="estimate-send-sms-text"
          aria-label="Text message"
          rows={4}
          maxLength={CUSTOM_SMS_MAX_LENGTH}
          disabled={locked}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="w-full whitespace-pre-wrap break-words rounded-sm border border-zinc-300 bg-white p-3 text-14 text-ink-primary disabled:bg-zinc-50"
        />
      ) : (
        <p className="whitespace-pre-wrap break-words rounded-sm bg-zinc-50 p-3 text-14">The text template is unavailable. Sending this channel will fail.</p>
      )}
    </div>
  );
}

function parseCcEmails(raw, primaryEmail) {
  if (!raw || !raw.trim()) return { list: [] };
  const seen = new Set();
  for (const part of raw.split(/[,;]/)) {
    const clean = part.trim().toLowerCase();
    if (!clean) continue;
    if (clean.length > CC_EMAIL_MAX_LENGTH) return { error: `Each CC email address must be ${CC_EMAIL_MAX_LENGTH} characters or fewer.` };
    if (!EMAIL_RE.test(clean)) return { error: `Enter valid CC email addresses (${part.trim()} is invalid).` };
    seen.add(clean);
  }
  const list = [...seen];
  if (list.length > CC_MAX_COUNT) return { error: `You can CC up to ${CC_MAX_COUNT} email addresses.` };
  const primary = String(primaryEmail || "").trim().toLowerCase();
  if (primary && list.includes(primary)) return { error: "Remove the customer's email from CC — they are already the main recipient." };
  return { list };
}

function channelOutcomeLine(channel, result, preview) {
  const baseRecipient = channel === "sms"
    ? formatPhone(preview.customerPhone)
    : `${preview.customerEmail}${result.cc?.length ? ` (CC: ${result.cc.join(", ")})` : ""}`;
  const docNames = Array.isArray(result.attachedProductDocs) && result.attachedProductDocs.length
    ? ` with ${result.attachedProductDocs.map((d) => `${d.name} ${String(d.docType || "").toUpperCase()}`).join(", ")}`
    : "";
  const statusText = result.uncertain
    ? "provider outcome uncertain; check delivery records before resending"
    : result.ok && result.real !== false
      ? `sent${docNames}`
      : result.error || "not sent";
  return `${CHANNEL_LABELS[channel]} to ${baseRecipient}: ${statusText}.`;
}

async function parseJsonReceipt(response) {
  try { return { ok: true, data: await response.json() }; } catch { return { ok: false, data: {} }; }
}

function isChannelDisabled(key, preview, allowedChannels) {
  const allowed = Array.isArray(allowedChannels) && allowedChannels.length ? allowedChannels : null;
  if (allowed) {
    if (key === "both" && (!allowed.includes("sms") || !allowed.includes("email"))) return true;
    if (key !== "both" && !allowed.includes(key)) return true;
  }
  return (key !== "email" && (!preview.customerPhone || !!preview.smsBlockReason))
    || (key !== "sms" && !preview.customerEmail);
}

// Text and email together, or the one the customer can receive.
function chosenChannel(picked, preview, allowedChannels) {
  if (picked || !preview) return picked;
  return Object.keys(CHANNEL_LABELS).find((key) => !isChannelDisabled(key, preview, allowedChannels)) || "";
}

function isPreDispatchRejection(status, data) {
  if (data?.channels) return false;
  if (status === 400 || status === 422) return true;
  if (status === 403 && (data?.code === "PRODUCT_DOCS_DISABLED" || data?.code === "SERVICE_GUIDE_DISABLED")) return true;
  return status === 409 && data?.code !== "SEND_OUTCOME_UNCERTAIN";
}

function classifySendResponse(response, parsed, isRetry) {
  const { data } = parsed;
  if (response.ok && !parsed.ok) {
    return { kind: "throw", error: "The server returned an unreadable send receipt." };
  }
  if (!response.ok && !isRetry && parsed.ok && isPreDispatchRejection(response.status, data)) {
    return {
      kind: "unlock",
      error: data.error || "Send could not be started. Review the details and try again.",
      clearProductDocs: response.status === 403 && data.code === "PRODUCT_DOCS_DISABLED",
      reloadPreview: data.code === "PHOTO_ASSESSMENT_NOT_READY",
      clearServiceGuide: response.status === 403 && data.code === "SERVICE_GUIDE_DISABLED",
    };
  }
  if (!response.ok && !data.channels) {
    return { kind: "throw", error: data.error || "Send failed. Your saved estimate is retained." };
  }
  return {
    kind: "outcome",
    outcome: { ...data, status: response.status },
    error: response.ok ? "" : (data.error || "No requested channel reached a provider."),
  };
}

function validateSendInputs({ scheduledAt, preview, palmCount, hasAttempt, method, ccInput, smsDraft, smsEdited }) {
  let scheduled = null;
  if (scheduledAt && !hasAttempt) {
    // The portal is Eastern-only. An offset supplied by the selected date's
    // ET calendar avoids interpreting a datetime-local value in another zone.
    const when = new Date(etDatetimeLocalToISO(scheduledAt));
    if (!Number.isFinite(when.getTime()) || when <= new Date()) {
      return { error: "Choose a future send time in Eastern time." };
    }
    scheduled = when.toISOString();
  }
  const palmsToCount = preview.satellitePalmCount;
  let confirmedPalmCount = null;
  if (palmsToCount != null && !hasAttempt) {
    if (!palmCount) {
      return { error: "Type the number of palms you counted on the aerial photo." };
    }
    confirmedPalmCount = Number(palmCount);
    if (confirmedPalmCount !== palmsToCount) {
      return {
        error: `You counted ${palmsLabel(confirmedPalmCount)}, but this quote priced ${palmsToCount}. Rebuild the quote with ${palmsLabel(confirmedPalmCount)} in the estimate builder, then send it.`,
      };
    }
  }
  let ccEmails = [];
  if (!hasAttempt && (method === "email" || method === "both")) {
    const ccParsed = parseCcEmails(ccInput, preview.customerEmail);
    if (ccParsed.error) return { error: ccParsed.error };
    ccEmails = ccParsed.list;
  }
  const smsChecked = validateCustomSmsInput({ hasAttempt, method, smsDraft, smsEdited, preview });
  if (smsChecked.error) return { error: smsChecked.error };
  return { scheduled, confirmedPalmCount, ccEmails, customSmsText: smsChecked.customSmsText };
}

export function useEstimateSend() {
  return useContext(SendContext);
}

// Every Pipeline entry point opens the same saved-offer confirmation. The
// promise settles when a clean send closes the dialog, or when the operator
// closes an outcome that needs reading, so callers refresh
// their own existing list/activity loaders without another global cache.
// `onSent` runs after a clean send, for a page that should then move on.
export function EstimateSendProvider({ children, onSent }) {
  const [request, setRequest] = useState(null);
  const requestRef = useRef(null);
  const open = useCallback((id, options = {}) => new Promise((resolve) => {
    if (requestRef.current) { resolve(null); return; }
    const next = { id, ...options, resolve };
    requestRef.current = next;
    setRequest(next);
  }), []);
  const close = useCallback((result) => {
    requestRef.current?.resolve(result || null);
    requestRef.current = null;
    setRequest(null);
    if (isCleanSend(result)) onSent?.();
  }, [onSent]);
  useEffect(() => () => requestRef.current?.resolve(null), []);
  return <SendContext.Provider value={open}>
    {children}
    {request && <EstimateSendDialog key={request.id} request={request} onClose={close} />}
  </SendContext.Provider>;
}

function EstimateSendOutcome({ outcome, preview }) {
  const scheduledCc = outcome.ccEmails?.length ? ` (CC: ${outcome.ccEmails.join(", ")})` : "";
  return (
    <div role="status" className="border-t border-zinc-200 pt-4 space-y-2">
      {outcome.scheduled && <p>Scheduled for {new Date(outcome.scheduledAt).toLocaleString("en-US", { timeZone: "America/New_York" })} Eastern{scheduledCc}. Not sent yet.</p>}
      {Object.entries(outcome.channels || {}).map(([channel, result]) => <p key={channel}>{channelOutcomeLine(channel, result, preview)}</p>)}
      {outcome.photoAssessment && outcome.photoAssessment !== "frozen" && <p className="text-alert-fg">The estimate went out without the photo assessment. Send the assessment report from Assessments.</p>}
      {outcome.groupPublicationFailures > 0 && <p className="text-alert-fg">{outcome.groupPublicationFailures} grouped properties were not published. Review the group before another send.</p>}
      {outcome.replayed && <p className="text-14">This is the recorded outcome of the earlier attempt. No new message was sent.</p>}
    </div>
  );
}

function optionalAttachmentFields({ canSendEmail, attachPdf, attachServiceGuideKey, productDocs, offerTreatToday, scheduledAt, preview }) {
  const out = {};
  if (attachPdf && canSendEmail && preview.canAttachPdf) out.attachPdf = true;
  if (attachServiceGuideKey && !attachPdf && canSendEmail) out.attachServiceGuideKey = attachServiceGuideKey;
  if (canSendEmail && productDocs?.length) out.productDocs = productDocs;
  if (offerTreatToday && !scheduledAt && preview?.onsiteAssessmentOffer?.eligible) out.offerTreatToday = true;
  return out;
}

function optionalSendFields(args) {
  const out = optionalAttachmentFields(args);
  if (args.confirmedPalmCount != null) out.confirmedPalmCount = args.confirmedPalmCount;
  if (args.ccEmails?.length) out.ccEmails = args.ccEmails;
  if (args.canSendSms && args.customSmsText) out.customSmsText = args.customSmsText;
  return out;
}

function OnsiteTreatTodayToggle({ preview, scheduledAt, locked, checked, onChange }) {
  if (!preview?.onsiteAssessmentOffer?.eligible || scheduledAt) return null;
  const offer = preview.onsiteAssessmentOffer;
  return (
    <label className="ui-choice-label flex items-start gap-3 text-14">
      <Checkbox className="mt-1 shrink-0" disabled={locked} checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>Offer to treat today as Visit 1 ({offer.serviceLabel} — live for {offer.ttlMinutes || 30} min while you are On Site; ends if you tap En Route to your next stop)</span>
    </label>
  );
}

// The customer's ready lawn or pest assessment at this home. Ticked until staff untick it (owner 2026-12-22).
function PhotoAssessmentToggle({ offer, locked, checked, onChange }) {
  if (!offer) return null;
  return (
    <div>
      <label className="ui-choice-label flex items-start gap-3 text-14">
        {/* A grey edge while ticked: the dark theme's ticked fill matches the dialog, and this box starts ticked. */}
        <Checkbox className="mt-1 shrink-0 checked:!border-zinc-500" disabled={locked} checked={checked} onChange={(e) => onChange(e.target.checked)} />
        <span className="min-w-0 break-words">Show the photo assessment on the estimate page<br /><span className="text-ink-secondary">{offer.label}. Added when you confirm the send, not when you copy the link.</span></span>
      </label>
      <a className="ml-[35px] inline-flex items-center min-h-11 text-14 text-ink-primary underline u-focus-ring" href={`/admin/lawn-assessments?open=${offer.type}:${offer.id}`} target="_blank" rel="noopener noreferrer">Review assessment</a>
    </div>
  );
}

// What the attempt carries: the assessment, false when staff unticked it, nothing when no box was shown.
function photoAssessmentField({ preview, showPhotoAssessment }) {
  const offer = preview.photoAssessmentOffer;
  return offer ? { photoAssessment: showPhotoAssessment && { type: offer.type, id: offer.id } } : {};
}

function ServiceGuideAttachmentSection({ ccOffered, preview, locked, attachServiceGuideKey, onToggle, onSelect }) {
  if (!ccOffered || preview.proposalMode || !Array.isArray(preview.availableServiceGuides) || preview.availableServiceGuides.length === 0) {
    return null;
  }
  const guides = preview.availableServiceGuides;
  return (
    <div className="space-y-2">
      <label className="ui-choice-label flex items-start gap-3 text-14">
        <Checkbox className="mt-1 shrink-0" disabled={locked} checked={!!attachServiceGuideKey} onChange={(e) => onToggle(e.target.checked, guides[0].key)} />
        <span>{guides.length === 1 ? `Attach ${guides[0].label} Guide PDF (no price)` : "Attach Service Guide PDF (no price)"}</span>
      </label>
      {attachServiceGuideKey && guides.length > 1 && (
        <Select aria-label="Select Service Guide PDF" disabled={locked} value={attachServiceGuideKey} onChange={(e) => onSelect(e.target.value)}>
          {guides.map((g) => <option key={g.key} value={g.key}>{g.label} Guide</option>)}
        </Select>
      )}
    </div>
  );
}

function buildAttemptPayload(args) {
  const { method, scheduledAt, preview, acknowledged } = args;
  const canSendEmail = method === "email" || method === "both";
  const canSendSms = method === "sms" || method === "both";
  return {
    sendMethod: method,
    scheduledAt,
    expectedEditVersion: preview.editVersion,
    messageVersion: preview.messageVersion,
    groupVersions: preview.groupVersions,
    idempotencyKey: crypto.randomUUID(),
    acknowledgeEngineReview: acknowledged,
    acknowledgeUncertainSend: acknowledged,
    ...optionalSendFields({ ...args, canSendEmail, canSendSms }),
    ...photoAssessmentField(args),
  };
}

export default function EstimateSendDialog({ request, onClose }) {
  const [preview, setPreview] = useState(null);
  const [previewLoading, setPreviewLoading] = useState(true);
  const [previewReady, setPreviewReady] = useState(false);
  const [previewRetryKey, setPreviewRetryKey] = useState(0); const [syncedEdit, setSyncedEdit] = useState(null);
  const [pickedMethod, setPickedMethod] = useState(""); const method = chosenChannel(pickedMethod, preview, request.allowedChannels);
  const [attachPdf, setAttachPdf] = useState(false);
  const [attachServiceGuideKey, setAttachServiceGuideKey] = useState("");
  const [selectedProductDocs, setSelectedProductDocs] = useState([]);
  const effectiveAttachPdf = attachPdf && method !== "sms";
  const [scheduledAt, setScheduledAt] = useState("");
  const [offerTreatToday, setOfferTreatToday] = useState(false); const [showPhotoAssessment, setShowPhotoAssessment] = useState(true);
  const [ccInput, setCcInput] = useState("");
  const [smsDraft, setSmsDraft] = useState("");
  const [smsEdited, setSmsEdited] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [palmCount, setPalmCount] = useState("");
  const [busy, setBusy] = useState(false); const [error, setError] = useState("");
  const [outcome, setOutcome] = useState(null);
  const [copied, setCopied] = useState(false);
  const inFlight = useRef(false);
  const attempt = useRef(null);
  const sendingLabel = useRef("");
  const closeResult = () => outcome || closeDialogFallback(attempt.current, syncedEdit, request.id);
  const dialogRef = useModalFocus(true, () => { if (!inFlight.current) onClose(closeResult()); });

  useEffect(() => {
    const controller = new AbortController();
    const opts = { headers: headers(), signal: controller.signal };
    setPreviewLoading(true);
    setPreviewReady(false);
    const req = effectiveAttachPdf
      ? fetch(`${API_BASE}/admin/estimates/${request.id}/send-preview?attachPdf=1`, opts)
      : fetch(`${API_BASE}/admin/estimates/${request.id}/send-preview`, opts);
    req
      .then(async (response) => {
        if (response.status === 401) {
          window.location.href = adminLoginUrl(window.location);
          throw new Error("Session expired");
        }
        const parsed = await parseJsonReceipt(response);
        if (!response.ok) throw new Error(parsed.data.error || "Could not load the saved estimate.");
        if (!parsed.ok) throw new Error("The server returned an unreadable estimate preview.");
        if (!controller.signal.aborted) {
          setPreview(parsed.data);
          setSmsDraft((prev) => (smsEdited ? prev : (parsed.data?.messages?.sms || "")));
          setPreviewReady(true);
          setPreviewLoading(false);
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setError(err.message);
          setPreviewReady(false);
          setPreviewLoading(false);
        }
      });
    return () => controller.abort();
  }, [request.id, effectiveAttachPdf, previewRetryKey]);

  async function send() {
    if (inFlight.current || previewLoading || !previewReady || !method || outcome) return;
    if (isBrowserOffline()) {
      setError(offlineBlockMessage("quote_send"));
      return;
    }
    const isRetry = Boolean(attempt.current);
    const validated = validateSendInputs({ scheduledAt, preview, palmCount, hasAttempt: isRetry, method, ccInput, smsDraft, smsEdited });
    if (validated.error) { setError(validated.error); return; }
    inFlight.current = true;
    sendingLabel.current = submitLabel;
    setBusy(true);
    setError("");
    // Keep the exact body/key after a transport failure. Only a new dialog is
    // a deliberate new attempt; the server returns completed attempt receipts.
    attempt.current ||= buildAttemptPayload({
      method,
      scheduledAt: validated.scheduled,
      preview,
      confirmedPalmCount: validated.confirmedPalmCount,
      ccEmails: validated.ccEmails,
      customSmsText: validated.customSmsText,
      acknowledged,
      attachPdf, attachServiceGuideKey,
      productDocs: selectedProductDocs,
      offerTreatToday, showPhotoAssessment,
    });
    try {
      const response = await fetch(`${API_BASE}/admin/estimates/${request.id}/send`, {
        method: "POST", headers: headers(), body: JSON.stringify(attempt.current),
      });
      if (response.status === 401) {
        if (!isRetry) attempt.current = null;
        window.location.href = adminLoginUrl(window.location);
        setError("Session expired. Sign in again to send.");
        return;
      }
      const verdict = classifySendResponse(response, await parseJsonReceipt(response), isRetry);
      if (verdict.kind === "throw") throw new Error(verdict.error);
      if (verdict.kind === "unlock") {
        // Server rejected the original request before any provider dispatch — release
        // the attempt lock so the operator can adjust inputs and retry cleanly.
        attempt.current = null;
        if (verdict.clearProductDocs) setSelectedProductDocs([]);
        if (verdict.clearServiceGuide) setAttachServiceGuideKey("");
        if (verdict.reloadPreview) setPreviewRetryKey((k) => k + 1);
        setError(verdict.error);
        return;
      }
      setOutcome(verdict.outcome); setError(verdict.error);
      if (isCleanSend(verdict.outcome)) onClose(verdict.outcome);
    } catch (err) {
      setError(`${err.message} The saved estimate is retained. Retrying checks the same attempt.`);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  const locked = busy || !!attempt.current;
  const blocked = preview?.blockReason && !preview.requiresEngineReview;
  // The saved phone is a US-shaped number that can never be texted: refuse here
  // (the server refuses too), and point the operator at the contact to fix.
  const smsBlocked = !!preview?.smsBlockReason && method !== "email";
  const ccOffered = ["email", "both"].includes(method);
  const stale = resolveExpectedEditVersion(syncedEdit, request) && preview?.editVersion && resolveExpectedEditVersion(syncedEdit, request) !== preview.editVersion;
  const notice = [request.warning, preview?.requiresEngineReview ? preview.blockReason : "", preview?.uncertainAttempt ? "An earlier send has an uncertain outcome. Check the conversation and email delivery records; another send could duplicate it." : ""].filter(Boolean).join(" ");
  const needsAcknowledgment = !!notice;
  const submitLabel = attempt.current ? "Retry" : scheduledAt ? "Schedule" : "Send";
  return createPortal(
    <UiSurface density="comfortable" onClick={(event) => event.stopPropagation()} className="ui-dialog fixed inset-0 z-[120] bg-black/40 flex items-center justify-center px-3 sm:px-6 pt-[calc(12px+env(safe-area-inset-top,0px))] pb-[calc(12px+env(safe-area-inset-bottom,0px))]">
      <section ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="estimate-send-title" className="w-full max-w-2xl max-h-full overflow-y-auto bg-white text-ink-primary rounded-sm shadow-xl p-5 sm:p-6 text-16">
        <div className="flex items-start justify-between gap-4">
          <h2 id="estimate-send-title" className="ui-dialog-title text-18 font-medium">Review and send</h2>
          <CloseButton disabled={busy} onClick={() => onClose(closeResult())} />
        </div>
        {!preview && !error && <ActionFeedback className="py-6">Loading saved recipient and message…</ActionFeedback>}
        {error && <ActionFeedback error className="my-4">
          {error}
          {preview && !previewReady && !previewLoading && !outcome && (
            <div className="mt-2"><Button className="w-full sm:w-auto" onClick={() => { setError(""); setPreviewRetryKey((k) => k + 1); }}>Retry</Button></div>
          )}
        </ActionFeedback>}
        {preview && <div className="space-y-5 mt-5">
          <div className="border-b border-zinc-200 pb-4 break-words">
            <p className="font-medium">{preview.customerName || "Unnamed recipient"}</p>
            <p className="text-14 text-ink-secondary">{preview.address || "No service address"}</p>
            <a className="inline-flex items-center min-h-11 text-ink-primary underline u-focus-ring" href={preview.previewPath} target="_blank" rel="noopener noreferrer">Preview</a>
          </div>
          {preview.needsPhotos && <ActionFeedback>No photos yet</ActionFeedback>}
          {preview.smsBlockReason && <ActionFeedback error>{preview.smsBlockReason}</ActionFeedback>}
          {(blocked || stale) && <ActionFeedback error>{stale ? "This offer changed since the editor loaded. Reopen it and review the current version." : preview.blockReason}</ActionFeedback>}
          <FieldFindingSendSection estimateId={request.id} preview={preview} expectedEditVersion={resolveExpectedEditVersion(syncedEdit, request, preview)} locked={locked} scheduledAt={scheduledAt} onInitSchedule={(val) => setScheduledAt((prev) => prev || val)} onSendNow={() => setScheduledAt("")} onResetSchedule={(val) => { setScheduledAt(val); setOfferTreatToday(false); }} onMutating={(m) => { inFlight.current = m; sendingLabel.current = "Saving…"; setBusy(m); setPreviewReady(!m); }} onUpdated={(res) => { inFlight.current = false; setBusy(false); setSmsEdited(false); setSyncedEdit((prev) => nextSyncedEdit(prev, request.id, res)); setPreviewRetryKey((k) => k + 1); }} />
          <fieldset disabled={locked} className="border-0 p-0 min-w-0">
            <legend className="font-medium mb-2">Send by</legend>
            {Object.entries(CHANNEL_LABELS).map(([key, label]) => <label key={key} className="ui-choice-label flex items-center gap-3">
              <Radio name="estimate-send-channel" value={key} checked={method === key} onChange={() => setPickedMethod(key)} disabled={isChannelDisabled(key, preview, request.allowedChannels)} />
              <span>{label}</span>
            </label>)}
            <div className="mt-2 space-y-2 text-14 text-ink-secondary">
              <p className="flex items-center gap-2"><PhoneMark size={20} />{formatPhone(preview.customerPhone) || "No phone saved"}</p>
              <p className="flex items-center gap-2 min-w-0"><GmailMark size={20} /><span className="min-w-0 [overflow-wrap:anywhere]">{preview.customerEmail || "No email saved"}</span></p>
            </div>
          </fieldset>
          {method && <div className="space-y-3">
            {method !== "email" && (
              <EstimateSmsField
                defaultSms={preview.messages?.sms}
                value={smsDraft}
                edited={smsEdited}
                locked={locked}
                onChange={(next) => { setSmsDraft(next); setSmsEdited(next !== preview.messages?.sms); setError(""); }}
                onReset={() => { setSmsDraft(preview.messages?.sms || ""); setSmsEdited(false); setError(""); }}
              />
            )}
            {method !== "sms" && <div><p className="text-14 font-medium mb-1">{preview.messages?.email?.subject || "Email template unavailable"}</p><p className="whitespace-pre-wrap break-words rounded-sm bg-zinc-50 p-3 text-14">{preview.messages?.email?.text || "Sending this channel will fail."}</p></div>}
          </div>}
          <Field label="Send later"><Input aria-label="Send later in Eastern time" type="datetime-local" disabled={locked} value={scheduledAt} onChange={(e) => { setScheduledAt(e.target.value); if (e.target.value) setOfferTreatToday(false); }} /></Field>
          <OnsiteTreatTodayToggle preview={preview} scheduledAt={scheduledAt} locked={locked} checked={offerTreatToday} onChange={(next) => { setOfferTreatToday(next); setError(""); }} />
          <PhotoAssessmentToggle offer={preview.photoAssessmentOffer} locked={locked} checked={showPhotoAssessment} onChange={(next) => { setShowPhotoAssessment(next); setError(""); }} />
          {ccOffered && preview.canAttachPdf && <label className="ui-choice-label flex items-start gap-3 text-14"><Checkbox className="mt-1 shrink-0" disabled={locked} checked={attachPdf} onChange={(e) => { setAttachPdf(e.target.checked); if (e.target.checked) setAttachServiceGuideKey(""); setError(""); }} /><span>Attach estimate PDF copy (shows price)</span></label>}
          <ServiceGuideAttachmentSection
            ccOffered={ccOffered}
            preview={preview}
            locked={locked}
            attachServiceGuideKey={attachServiceGuideKey}
            onToggle={(checked, firstKey) => { if (checked) { setAttachPdf(false); setAttachServiceGuideKey(firstKey); } else { setAttachServiceGuideKey(""); } setError(""); }}
            onSelect={(val) => { setAttachServiceGuideKey(val); setError(""); }}
          />
          {ccOffered && preview.proposalMode && <p className="text-14 text-ink-secondary">Proposal PDF attaches automatically.</p>}
          {ccOffered && <ProductDocsPicker estimateId={request.id} disabled={locked} selected={selectedProductDocs} onChange={(next) => { setSelectedProductDocs(next); setError(""); }} />}
          {ccOffered && <Field label="CC"><Input aria-label="CC" type="text" inputMode="email" autoComplete="off" disabled={locked} placeholder="name@example.com, second@example.com" value={ccInput} onChange={(e) => { setCcInput(e.target.value); setError(""); }} /></Field>}
          {preview.satellitePalmCount != null && <Field label="Palms you counted on the aerial photo" help="The satellite count can be too high. Count a clump or a multi-trunk palm as one palm." required><Input type="text" inputMode="numeric" autoComplete="off" disabled={locked} value={palmCount} onChange={(e) => { setPalmCount(e.target.value.replace(/\D/g, "").slice(0, 4)); setError(""); }} /></Field>}
          {needsAcknowledgment && <label className="ui-choice-label flex items-start gap-3 text-14"><Checkbox className="mt-1 shrink-0" disabled={locked} checked={acknowledged} onChange={(e) => setAcknowledged(e.target.checked)} /><span>{notice} I reviewed this warning and authorize this send.</span></label>}
          {outcome && <EstimateSendOutcome outcome={outcome} preview={preview} />}
          <div className="u-scroll-strip flex gap-2 border-t border-zinc-200 pt-4 [&>*]:shrink-0 max-md:portrait:pb-[140px] max-md:grid-flow-col max-md:auto-cols-fr max-md:[&:not(:has(>button:nth-child(3)))]:!grid max-md:[&>button]:!whitespace-normal">
            {!outcome && <Button loading={busy} disabled={!method || busy || previewLoading || !previewReady || blocked || stale || smsBlocked || (needsAcknowledgment && !acknowledged)} onClick={send}>{busy ? sendingLabel.current : submitLabel}</Button>}
            {preview.customerUrl && <Button onClick={async () => { try { await navigator.clipboard.writeText(preview.customerUrl); setCopied(true); } catch { setError("Copy failed. Open the saved preview to access the link."); } }}>{copied ? "Copied" : "Copy"}</Button>}
            <Button variant="ghost" disabled={busy} onClick={() => onClose(closeResult())}>{outcome ? "Done" : "Cancel"}</Button>
          </div>
        </div>}
      </section>
    </UiSurface>, document.body,
  );
}
