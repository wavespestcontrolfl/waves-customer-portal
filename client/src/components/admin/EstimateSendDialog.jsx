// admin-ui-standard: v1
import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { ActionFeedback, Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, SwitchRow, Field, Input, Select, UiSurface } from "../ui";
import { etDatetimeLocalToISO } from "../../lib/timezone";
import { formatPhone } from "../../lib/formatPhone";
import { isCleanSend } from "../../lib/estimateSendOutcome";
import { adminLoginUrl } from "../../utils/admin-fetch";
import { isBrowserOffline, offlineBlockMessage } from "../../lib/adminOfflineCore";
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
          rows={6}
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
  if (primary && list.includes(primary)) return { error: "Remove the customer's email from CC. They are already the main recipient." };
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

// A channel that is on can always be turned off, also after it became unavailable.
const cannotTurnOn = (on, key, preview, allowedChannels) => !on && isChannelDisabled(key, preview, allowedChannels);

// The two switches as one way of sending. "none" is a choice too: both turned off stays off.
const channelFor = (text, email) => (text ? (email ? "both" : "sms") : (email ? "email" : "none"));

// Text and email together, or the one the customer can receive.
function chosenChannel(picked, preview, allowedChannels) {
  if (picked === "none") return "";
  if (picked || !preview) return picked;
  return Object.keys(CHANNEL_LABELS).find((key) => !isChannelDisabled(key, preview, allowedChannels)) || "";
}

function isPreDispatchRejection(status, data, isRetry) {
  if (data?.channels) return false;
  // A retry stays locked: the first try may have gone out. The PDF failure is the exception, because the server
  // answers from the attempt's own record first and makes the PDF only when that attempt never started.
  if (isRetry) return data?.code === "ESTIMATE_PDF_FAILED";
  if (status === 400 || status === 422) return true;
  if (status === 403 && (data?.code === "PRODUCT_DOCS_DISABLED" || data?.code === "SERVICE_GUIDE_DISABLED")) return true;
  return status === 409 && data?.code !== "SEND_OUTCOME_UNCERTAIN";
}

// Once the PDF could not be made: the screen says so, and offers none, until the estimate is read whole again.
const WITHOUT_PDF = { canAttachPdf: false, pdfWarning: "The email now goes without the estimate PDF." };

// A reload for the PDF or the channel takes everything the server says now, new warnings included. It keeps the
// offered assessment, whose switch staff may have turned off, and what is known about the PDF.
const reloaded = ({ canAttachPdf, pdfWarning, photoAssessmentOffer }, next) => ({ ...next, canAttachPdf, pdfWarning, photoAssessmentOffer });

// No reload swaps in another property of the group: the server refuses the send when one changed since staff opened it.
// This estimate's own version moves with a yard photo edit made here; `stale` guards it.
const withReviewedGroup = (shown, next, id) => (shown?.groupVersions && next.groupVersions
  ? { ...next, groupVersions: { ...shown.groupVersions, [id]: next.groupVersions[id] } } : next);

function classifySendResponse(response, parsed, isRetry) {
  const { data } = parsed;
  if (response.ok && !parsed.ok) {
    return { kind: "throw", error: "The server returned an unreadable send receipt." };
  }
  if (!response.ok && parsed.ok && isPreDispatchRejection(response.status, data, isRetry)) {
    return {
      kind: "unlock",
      error: data.error || "Send could not be started. Review the details and try again.",
      clearProductDocs: response.status === 403 && data.code === "PRODUCT_DOCS_DISABLED",
      reloadPreview: data.code === "PHOTO_ASSESSMENT_NOT_READY",
      pdfFailed: data.code === "ESTIMATE_PDF_FAILED",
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
    <div role="status" className="space-y-2">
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
    <SwitchRow label="Offer to treat today as Visit 1" detail={`${offer.serviceLabel}, live for ${offer.ttlMinutes || 30} min while you are On Site; ends if you tap En Route to your next stop`} disabled={locked} checked={checked} onChange={onChange} />
  );
}

// The customer's ready lawn or pest assessment at this home. Ticked until staff untick it (owner 2026-12-22).
function PhotoAssessmentToggle({ offer, locked, checked, onChange }) {
  if (!offer) return null;
  return (
    <SwitchRow label="Show the photo assessment on the estimate page" detail={offer.label} disabled={locked} checked={checked} onChange={onChange}>
      <a className="inline-flex items-center min-h-11 text-14 text-ink-primary underline u-focus-ring" href={`/admin/lawn-assessments?open=${offer.type}:${offer.id}`} target="_blank" rel="noopener noreferrer">Review assessment</a>
    </SwitchRow>
  );
}

// What the attempt carries: the assessment, false when staff unticked it, nothing when no box was shown.
function photoAssessmentField({ preview, showPhotoAssessment }) {
  const offer = preview.photoAssessmentOffer;
  return offer ? { photoAssessment: showPhotoAssessment && { type: offer.type, id: offer.id } } : {};
}

function ServiceGuideAttachmentSection({ emailing, preview, locked, attachServiceGuideKey, onToggle, onSelect }) {
  if (!emailing || preview.proposalMode || !Array.isArray(preview.availableServiceGuides) || preview.availableServiceGuides.length === 0) {
    return null;
  }
  const guides = preview.availableServiceGuides;
  const guideName = guides.length === 1 ? `the ${guides[0].label} Guide` : "a service guide";
  return (
    <div className="space-y-2">
      <SwitchRow label={preview.canAttachPdf ? `Replace the estimate PDF with ${guideName}` : `Attach ${guideName}`} disabled={locked} checked={!!attachServiceGuideKey} onChange={(on) => onToggle(on, guides[0].key)} />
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
  const [pdfFailed, setPdfFailed] = useState(false); const readWhole = useRef(true);
  // The version staff opened. A later reload that finds another one stops the send; their own edit here moves it.
  const [openedVersion, setOpenedVersion] = useState(""); const [previewError, setPreviewError] = useState("");
  const [attachServiceGuideKey, setAttachServiceGuideKey] = useState("");
  const [selectedProductDocs, setSelectedProductDocs] = useState([]);
  // The estimate PDF goes on every email (owner 2026-12-30), unless a service guide takes its place: one PDF per email.
  const attachPdf = !attachServiceGuideKey;
  // An estimate that cannot carry a PDF reads the same either way, so changing channel never reloads it.
  const previewWithPdf = !pdfFailed && (preview && !preview.canAttachPdf ? true : attachPdf && method !== "sms");
  const [scheduledAt, setScheduledAt] = useState("");
  const [offerTreatToday, setOfferTreatToday] = useState(false); const [showPhotoAssessment, setShowPhotoAssessment] = useState(true);
  const [ccInput, setCcInput] = useState("");
  const [smsDraft, setSmsDraft] = useState("");
  const [smsEdited, setSmsEdited] = useState(false); const smsEditedNow = useRef(false); smsEditedNow.current = smsEdited;
  const [acknowledged, setAcknowledged] = useState(""); // the warning staff signed off; a new one asks again
  const [palmCount, setPalmCount] = useState("");
  const [busy, setBusy] = useState(false); const [error, setError] = useState("");
  const [outcome, setOutcome] = useState(null);
  const [copied, setCopied] = useState(false);
  const inFlight = useRef(false);
  const attempt = useRef(null);
  const sendingLabel = useRef("");
  const closeResult = () => outcome || closeDialogFallback(attempt.current, syncedEdit, request.id);
  const requestClose = () => { if (!inFlight.current) onClose(closeResult()); };

  useEffect(() => {
    const controller = new AbortController();
    const opts = { headers: headers(), signal: controller.signal };
    setPreviewLoading(true); setPreviewError("");
    setPreviewReady(false);
    (previewWithPdf
      ? fetch(`${API_BASE}/admin/estimates/${request.id}/send-preview?attachPdf=1`, opts)
      : fetch(`${API_BASE}/admin/estimates/${request.id}/send-preview`, opts))
      .then(async (response) => {
        if (response.status === 401) {
          window.location.href = adminLoginUrl(window.location);
          throw new Error("Session expired");
        }
        const parsed = await parseJsonReceipt(response);
        if (!response.ok) throw new Error(parsed.data.error || "Could not load the saved estimate.");
        if (!parsed.ok) throw new Error("The server returned an unreadable estimate preview.");
        if (!controller.signal.aborted) {
          const whole = readWhole.current; readWhole.current = false;
          if (!whole) setPickedMethod((picked) => picked || method); // the channel on screen, never a new default
          setPreview((shown) => withReviewedGroup(shown, whole ? parsed.data : reloaded(shown, parsed.data), request.id)); setOpenedVersion((version) => version || parsed.data.editVersion);
          setSmsDraft((prev) => (smsEditedNow.current ? prev : (parsed.data?.messages?.sms || "")));
          setPreviewReady(true); setPreviewLoading(false);
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setPreviewError(err.message);
          setPreviewReady(false);
          setPreviewLoading(false);
        }
      });
    return () => controller.abort();
  }, [request.id, previewWithPdf, previewRetryKey]);

  const reloadWhole = () => { readWhole.current = true; setPdfFailed(false); setPreviewRetryKey((k) => k + 1); };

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
      acknowledged: !!acknowledged,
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
        setPdfFailed((failed) => failed || verdict.pdfFailed);
        setPreview((shown) => (verdict.pdfFailed ? { ...shown, ...WITHOUT_PDF } : shown));
        if (verdict.reloadPreview) reloadWhole();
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

  const texting = ["sms", "both"].includes(method), emailing = ["email", "both"].includes(method);
  const locked = busy || !!attempt.current;
  const blocked = preview?.blockReason && !preview.requiresEngineReview;
  // The saved phone can never be texted: refuse here (the server refuses too) and point at the contact to fix.
  const smsBlocked = !!preview?.smsBlockReason && method !== "email";
  const reviewedVersion = resolveExpectedEditVersion(syncedEdit, request, { editVersion: openedVersion });
  const stale = reviewedVersion && preview?.editVersion && reviewedVersion !== preview.editVersion;
  const notice = [request.warning, preview?.requiresEngineReview ? preview.blockReason : "", preview?.uncertainAttempt ? "An earlier send has an uncertain outcome. Check the conversation and email delivery records; another send could duplicate it." : ""].filter(Boolean).join(" ");
  const submitLabel = attempt.current ? "Retry" : scheduledAt ? "Schedule" : "Send";
  return (
    <UiSurface density="comfortable">
      <Dialog open onClose={requestClose} size="lg">
        <DialogHeader onClose={requestClose} closeDisabled={busy}><DialogTitle>Review and send</DialogTitle></DialogHeader>
        <DialogBody className="text-16 text-ink-primary">
        {!preview && !previewError && <ActionFeedback className="py-6">Loading saved recipient and message…</ActionFeedback>}
        {preview && <div className="space-y-4">
          <div className="border-b border-zinc-200 pb-2 break-words">
            <p className="font-medium">{preview.customerName || "Unnamed recipient"}</p>
            <p className="text-14 text-ink-secondary">{preview.address || "No service address"}</p>
            <a className="inline-flex items-center min-h-11 text-ink-primary underline u-focus-ring" href={preview.previewPath} target="_blank" rel="noopener noreferrer">Preview</a>
          </div>
          {preview.needsPhotos && <ActionFeedback>No photos yet</ActionFeedback>}
          <FieldFindingSendSection estimateId={request.id} preview={preview} expectedEditVersion={reviewedVersion} locked={locked || !!stale} scheduledAt={scheduledAt} onInitSchedule={(val) => setScheduledAt((prev) => prev || val)} onSendNow={() => setScheduledAt("")} onResetSchedule={(val) => { setScheduledAt(val); setOfferTreatToday(false); }} onMutating={(m) => { inFlight.current = m; sendingLabel.current = "Saving…"; setBusy(m); setPreviewReady(!m); }} onUpdated={(res) => { inFlight.current = false; setBusy(false); setSmsEdited(false); setOpenedVersion(""); setSyncedEdit((prev) => nextSyncedEdit(prev, request.id, res)); reloadWhole(); }} />
          <fieldset disabled={locked} className="border-0 p-0 min-w-0">
            <legend className="font-medium mb-2">Send by</legend>
            <SwitchRow label="Text" detail={formatPhone(preview.customerPhone) || "No phone saved"} checked={texting} disabled={cannotTurnOn(texting, "sms", preview, request.allowedChannels)} onChange={(on) => setPickedMethod(channelFor(on, emailing))} />
            <SwitchRow label="Email" detail={preview.customerEmail || "No email saved"} checked={emailing} disabled={cannotTurnOn(emailing, "email", preview, request.allowedChannels)} onChange={(on) => setPickedMethod(channelFor(texting, on))} />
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
          <ServiceGuideAttachmentSection
            emailing={emailing}
            preview={preview}
            locked={locked}
            attachServiceGuideKey={attachServiceGuideKey}
            onToggle={(checked, firstKey) => { setAttachServiceGuideKey(checked ? firstKey : ""); setError(""); }}
            onSelect={(val) => { setAttachServiceGuideKey(val); setError(""); }}
          />
          {emailing && <ProductDocsPicker estimateId={request.id} disabled={locked} selected={selectedProductDocs} onChange={(next) => { setSelectedProductDocs(next); setError(""); }} />}
          {emailing && <Field label="CC"><Input aria-label="CC" type="text" inputMode="email" autoComplete="off" disabled={locked} placeholder="name@example.com, second@example.com" value={ccInput} onChange={(e) => { setCcInput(e.target.value); setError(""); }} /></Field>}
          {preview.satellitePalmCount != null && <Field label="Palms you counted on the aerial photo" help="The satellite count can be too high. Count a clump or a multi-trunk palm as one palm." required><Input type="text" inputMode="numeric" autoComplete="off" disabled={locked} value={palmCount} onChange={(e) => { setPalmCount(e.target.value.replace(/\D/g, "").slice(0, 4)); setError(""); }} /></Field>}
          {notice && <SwitchRow label={`${notice} I reviewed this warning and authorize this send.`} disabled={locked} checked={acknowledged === notice} onChange={(on) => setAcknowledged(on ? notice : "")} />}
        </div>}
        </DialogBody>
        {/* Beside the buttons, so a failure or a result is never scrolled out of sight. */}
        <div className="max-h-[40%] shrink-0 space-y-2 overflow-y-auto border-t border-hairline border-zinc-200 px-5 py-3 empty:hidden">
          {error && <ActionFeedback error>{error}</ActionFeedback>}
          {[preview?.smsBlockReason, preview?.pdfWarning, stale ? "This offer changed since the editor loaded. Reopen it and review the current version." : blocked && preview.blockReason].filter(Boolean).map((text) => <ActionFeedback key={text} error>{text}</ActionFeedback>)}
          {previewError && <ActionFeedback error>{previewError}<div className="mt-2"><Button className="w-full sm:w-auto" onClick={() => setPreviewRetryKey((k) => k + 1)}>Retry</Button></div></ActionFeedback>}
          {outcome && <EstimateSendOutcome outcome={outcome} preview={preview} />}
        </div>
        {preview && <DialogFooter className="[&>button]:min-w-[88px] max-md:flex-nowrap max-md:overflow-x-auto max-md:[&>button]:!flex-1 max-md:[&>button]:!min-w-max">
            {!outcome && <Button loading={busy} disabled={!method || busy || previewLoading || !previewReady || blocked || stale || smsBlocked || (notice && acknowledged !== notice)} onClick={send}>{busy ? sendingLabel.current : submitLabel}</Button>}
            {preview.customerUrl && <Button onClick={async () => { try { await navigator.clipboard.writeText(preview.customerUrl); setCopied(true); } catch { setError("Copy failed. Open the saved preview to access the link."); } }}>{copied ? "Copied" : "Copy"}</Button>}
            <Button variant="ghost" disabled={busy} onClick={() => onClose(closeResult())}>{outcome ? "Done" : "Cancel"}</Button>
        </DialogFooter>}
      </Dialog>
    </UiSurface>
  );
}
