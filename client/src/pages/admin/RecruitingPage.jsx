// admin-ui-standard: v1
/**
 * <RecruitingPage> — Staff > Recruiting (/admin/timetracking?tab=recruiting; the
 * old /admin/recruiting redirects here). ?stage= is the open stage. The applicant queue for the public
 * careers funnel (GATE_JOB_APPLICATIONS).
 *
 * Read → decide → contact, all owner-driven: the AI screen only ranks and
 * summarizes (best-first ordering, strengths/flags); every status change
 * is a click here. The move to Interview can text and email the applicant
 * its scheduling link (GATE_RECRUITING_COMMS), after a preview of both
 * messages; every other contact happens over tel:/sms:/mailto: links.
 *
 * Deep link: ?application=<id> opens that application's detail (the bell
 * notification links here).
 */
import React, { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Phone, MessageSquare, Mail } from "lucide-react";
import ActionSlider from "../../components/admin/ActionSlider";
import AdminSectionNav from "../../components/admin/AdminSectionNav";
import { HoldUntilFresh } from "../../hooks/usePhoneListReturn";
import { formatPhone } from "../../lib/formatPhone";
import OfferDialog from "../../components/admin/recruiting/OfferDialog";
import OfferSection from "../../components/admin/recruiting/OfferSection";
import PrehireVettingSection from "../../components/admin/recruiting/PrehireVettingSection";
import useOfferFlow from "../../components/admin/recruiting/useOfferFlow";
import { stageMoveOfferNote } from "../../components/admin/recruiting/offerLogic";
import {
  Button,
  Badge,
  Card,
  CardBody,
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogBody,
  DialogFooter,
  Textarea,
  Input, SearchInput,
  Field,
  Checkbox,
  UiSurface,
  ActionFeedback,
  buttonStyles,
  cn,
} from "../../components/ui";

const API_BASE = import.meta.env.VITE_API_URL || "/api";

async function adminFetch(path, options = {}) {
  const r = await fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
    ...options,
  });
  if (!r.ok) {
    let message = `HTTP ${r.status}`;
    let body = null;
    try {
      body = await r.clone().json();
      message = body.error || body.message || message;
    } catch {
      /* noop */
    }
    const err = new Error(message);
    err.status = r.status;
    err.body = body;
    throw err;
  }
  return r.json();
}

export const STATUS_TABS = [
  { key: "new", label: "New" },
  { key: "reviewed", label: "Reviewed" },
  { key: "interview", label: "Interview" },
  { key: "offer", label: "Offer" },
  { key: "hired", label: "Hired" },
  { key: "rejected", label: "Rejected" },
  { key: "withdrawn", label: "Withdrawn" },
];

const ROLE_LABELS = {
  technician: "Technician",
  sales: "Sales",
  other: "Other",
};

const roleLabel = (role) => ROLE_LABELS[role] || role;

// Contact actions in the detail dialog, in display order. Each renders only
// when its snapshot field is present; the label falls back to the value. They
// share one row that slides sideways when it would wrap (the owner's button rule).
// While the contact editor is open it holds every contact value, so it takes the
// row's place.
const CONTACT_LINKS = [
  { key: "phone", scheme: "tel", Icon: Phone, format: formatPhone },
  { key: "phone", scheme: "sms", Icon: MessageSquare, label: "Text" },
  { key: "email", scheme: "mailto", Icon: Mail },
];

const contactLinkClass = buttonStyles({ density: "comfortable", className: "shrink-0 no-underline" });

export const ANSWER_LABELS = {
  drivers_license: "FL driver's license / insurable record",
  experience: "Pest control / trade experience",
  outdoor_work: "Florida-summer outdoor work",
  judgment_gate_code: "Gate-code scenario (judgment)",
  phone_apps: "Daily phone-app comfort",
  availability: "Availability & earliest start",
  pay_expectation: "Pay expectation",
  why_waves: "Why Waves / why this trade",
  // The form asks "Can you perform these essential functions, with or
  // without reasonable accommodation?", so the answer is Yes when the
  // applicant CAN do the work. The label has to say that: under
  // "limitations" a Yes read as "has limitations".
  physical_limitations: "Can do the physical work (50 lb, ladders, attics, crawl spaces)",
  referral_source: "How they heard about us",
};

// Admin stays monochrome (the colored-score exception is Customers-only):
// weight and shade carry the ranking, not color.
export function scoreTone(score) {
  if (score == null) return "text-zinc-500";
  if (score >= 70) return "text-zinc-900";
  return "text-zinc-500";
}

function formatETDateTime(dateStr) {
  if (!dateStr) return "—";
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

const STATUS_LABEL = Object.fromEntries(STATUS_TABS.map(({ key, label }) => [key, label]));

const SMS_UNAVAILABLE_REASON = {
  no_phone: "no phone on file",
  suppressed: "suppressed",
};

const EMAIL_UNAVAILABLE_REASON = {
  no_email: "no email on file",
};

const STAGE_LABEL = {
  application_received: "Application received",
  interview_invite: "Interview invite",
  interview_confirmation: "Interview confirmation",
  offer_sent: "Job offer",
  offer_reminder: "Job offer reminder",
  applicant_reply: "Applicant text",
  owner_reply: "Office text",
  applicant_opt_out: "Applicant opted out of texts",
  applicant_opt_in: "Applicant opted back in to texts",
};

// "Link sent" means a delivery attempt that may have reached the applicant
// (sent / uncertain / an unreconciled handoff) — never just a minted token.
export function inviteDelivered(app) {
  const history = Array.isArray(app?.comms_history) ? app.comms_history : [];
  return history.some(
    (e) => e && e.stage === "interview_invite" && ["sent", "uncertain", "handoff"].includes(e.outcome),
  );
}

// A text held for the 8 AM–8 PM window is still on its way: it sends by itself, so nobody should send it again.
const inviteHeld = (app) =>
  (Array.isArray(app?.comms_history) ? app.comms_history : []).some((e) => e && e.stage === "interview_invite" && e.outcome === "deferred");

const OUTCOME_LABEL = {
  deferred: "held for the 8 AM–8 PM ET window, sends automatically",
  stale: "not sent, the stage changed before the send",
  sent: "sent",
  blocked: "blocked",
  failed: "failed",
  skipped: "skipped",
  disabled: "disabled",
  uncertain: "uncertain, may have been delivered",
};

// A message can go out on this channel: the stage has one, sending is on, and the applicant can be reached there.
const canSend = (preview, kind) => Boolean(preview.templated && preview.sending_enabled !== false && preview.channels?.[kind]?.available);

// The yellow button of the stage dialog names what it does, idle and busy.
const SEND_WORDS = ["Send", "Sending…"];
const MOVE_WORDS = ["Move", "Moving…"];
const SAVE_WORDS = ["Save", "Saving…"];

// A move that asked for no text and no email (PATCH reports 'not_requested') has nothing to report: its dialog closes.
const nothingRequested = (sent) => !sent || [sent.sms, sent.email].every((outcome) => !outcome || outcome === "not_requested");

// "Text sent · Email sent" / "Text blocked" — joins only the channels that were actually requested.
function summarizeSent(sent) {
  const parts = [];
  if (sent.sms && sent.sms !== "not_requested") {
    parts.push(`Text ${OUTCOME_LABEL[sent.sms] || sent.sms}`);
  }
  if (sent.email && sent.email !== "not_requested") {
    parts.push(`Email ${OUTCOME_LABEL[sent.email] || sent.email}`);
  }
  return parts.join(" · ");
}

function channelLabel(kind, channel) {
  const base = kind === "sms" ? "Text" : "Email";
  if (!channel) return base;
  if (channel.available) return `${base} ${channel.to || ""}`.trim();
  const reasonMap = kind === "sms" ? SMS_UNAVAILABLE_REASON : EMAIL_UNAVAILABLE_REASON;
  const reason = reasonMap[channel.reason] || "unavailable";
  return `${base}: ${reason}`;
}

function RecommendationBadge({ recommendation }) {
  if (!recommendation) return <Badge>Unscored</Badge>;
  const label =
    { strong: "Strong", possible: "Possible", weak: "Weak" }[recommendation] ||
    recommendation;
  return <Badge>{label}</Badge>;
}

function TriageFlags({ flags, className }) {
  if (!Array.isArray(flags) || flags.length === 0) return null;
  return (
    <div className={cn("flex flex-wrap gap-x-4 gap-y-1", className)}>
      {flags.map((flag) => (
        <Badge key={flag.code || flag.label} tone={flag.severity === "alert" ? "alert" : "neutral"}>
          {flag.label}
        </Badge>
      ))}
    </div>
  );
}

function UntouchedApplicationsBanner({ count, tab, hasSearch, onViewNew }) {
  if (!(count > 0)) return null;
  const canJump = tab !== "new" || hasSearch;
  return (
    <div
      className="mb-3 rounded-[14px] border border-solid border-[color:var(--waves-tint-alert-border)] bg-[color:var(--waves-tint-alert-bg)] px-3 py-2 flex items-center justify-between gap-2 flex-wrap"
      role="status"
    >
      <span className="text-14 font-medium text-alert-fg">
        {count} new {count === 1 ? "application" : "applications"} untouched over 3 days
      </span>
      {canJump && (
        <Button size="sm" onClick={onViewNew}>
          View New
        </Button>
      )}
    </div>
  );
}

function ScoreCapNote({ screen, score }) {
  if (!Number.isInteger(screen?.raw_score) || screen.raw_score <= score) return null;
  return <span className="text-14 text-zinc-500">Capped from {screen.raw_score}</span>;
}

// comms_history is append-only, newest last — reverse for display.
function MessagesList({ history, replyMedia }) {
  const [openKey, setOpenKey] = useState(null);
  if (!history?.length) return null;
  const items = [...history].reverse();
  return (
    <div className="mb-4">
      <div className="text-ui-caption font-medium text-ink-secondary mb-1.5">
        Messages
      </div>
      <div className="flex flex-col gap-1.5">
        {items.map((entry, i) => {
          const key = `${entry.at}-${entry.channel}-${i}`;
          const open = openKey === key;
          return (
            <div key={key} className="rounded-[14px] border border-solid border-zinc-200 p-2">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="text-14 text-zinc-600">
                  {formatETDateTime(entry.at)} · {entry.channel} ·{" "}
                  {STAGE_LABEL[entry.stage] || entry.stage} · {entry.outcome}
                </span>
                {entry.body && (
                  <button
                    type="button"
                    aria-expanded={open}
                    className="min-h-11 min-w-11 appearance-none border-0 bg-transparent text-14 text-[color:var(--waves-ocean)] underline u-focus-ring"
                    onClick={() => setOpenKey(open ? null : key)}
                  >
                    {open ? "Hide" : "Show"}
                  </button>
                )}
              </div>
              {Array.isArray(replyMedia?.[entry.id]) && replyMedia[entry.id].length > 0 && (
                <div className="mt-1 flex flex-wrap gap-2">
                  {replyMedia[entry.id].map((m, j) => (
                    m.url ? (
                      <a key={j} className="text-14 underline text-zinc-700" href={m.url} target="_blank" rel="noopener noreferrer">
                        Attachment {j + 1}
                      </a>
                    ) : (
                      <span key={j} className="text-14 text-zinc-500">Attachment {j + 1} (unavailable)</span>
                    )
                  ))}
                </div>
              )}
              {open && entry.body && (
                <div className="mt-1.5 text-14 text-zinc-800 whitespace-pre-wrap">
                  {entry.body}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function stageChangeLabel(entry) {
  const to = STATUS_LABEL[entry.to] || entry.to;
  if (!entry.from || entry.from === entry.to) return to;
  return `${STATUS_LABEL[entry.from] || entry.from} → ${to}`;
}

// A staff entry's `by` is a technicians.id (the status PATCH records it).
const STAFF_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Who made a history entry: the applicant, or the staff member the server
// named (by_name). A staff id with no name on file still says "Staff",
// never the raw id.
function historyActor(entry) {
  if (entry.by === "applicant") return "Applicant";
  if (entry.by_name) return entry.by_name;
  return STAFF_ID_RE.test(entry.by || "") ? "Staff" : "";
}

// status_history is append-only, newest last — reverse for display. It holds
// every stage change with the note typed into the stage dialog (recruiting
// audit R2), plus the applicant's own booking and withdrawal entries.
function StatusHistoryList({ history }) {
  if (!history?.length) return null;
  const items = [...history].reverse();
  return (
    <div className="mb-4">
      <div className="text-ui-caption font-medium text-ink-secondary mb-1.5">
        History
      </div>
      <div className="flex flex-col gap-1.5">
        {items.map((entry, i) => (
          <div key={`${entry.at}-${i}`} className="rounded-[14px] border border-solid border-zinc-200 p-2">
            <div className="text-14 text-zinc-600">
              {formatETDateTime(entry.at)} · {stageChangeLabel(entry)}
              {historyActor(entry) ? ` · ${historyActor(entry)}` : ""}
            </div>
            {entry.note && (
              <div className="mt-1 text-14 text-zinc-800 whitespace-pre-wrap">
                {entry.note}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

// The dialog's post-send state: a plain outcome summary, nothing editable.
// Split out from the channel-editing form so neither branch drags the
// other's decisions into StageChangeDialog's own complexity.
function StageChangeResult({ sendResult }) {
  return <ActionFeedback>{summarizeSent(sendResult)}</ActionFeedback>;
}

function StageSmsSection({ preview, sendingEnabled, smsChecked, onSmsCheckedChange, smsBody, onSmsBodyChange, moveWithoutNotifying }) {
  const smsAvailable = Boolean(preview?.channels?.sms?.available);
  return (
    <>
      <Checkbox
        id="stage-notify-sms"
        label={channelLabel("sms", preview.channels?.sms)}
        checked={smsChecked}
        disabled={!sendingEnabled || !smsAvailable || moveWithoutNotifying}
        onChange={(e) => onSmsCheckedChange(e.target.checked)}
      />
      {smsChecked && !moveWithoutNotifying && (
        <div>
          <Field label="Text message">
            <Textarea
              value={smsBody}
              disabled={!sendingEnabled}
              onChange={(e) => onSmsBodyChange(e.target.value.slice(0, 320))}
              rows={3}
              maxLength={320}
            />
          </Field>
          <div className="text-14 text-zinc-500 text-right mt-0.5">
            {smsBody.length}/320
          </div>
        </div>
      )}
    </>
  );
}

function StageEmailSection({ preview, sendingEnabled, emailChecked, onEmailCheckedChange, emailSubject, onEmailSubjectChange, emailBody, onEmailBodyChange, moveWithoutNotifying }) {
  const emailAvailable = Boolean(preview?.channels?.email?.available);
  return (
    <>
      <Checkbox
        id="stage-notify-email"
        label={channelLabel("email", preview.channels?.email)}
        checked={emailChecked}
        disabled={!sendingEnabled || !emailAvailable || moveWithoutNotifying}
        onChange={(e) => onEmailCheckedChange(e.target.checked)}
      />
      {emailChecked && !moveWithoutNotifying && (
        <div className="flex flex-col gap-2">
          <Field label="Subject">
            <Input
              value={emailSubject}
              disabled={!sendingEnabled}
              onChange={(e) => onEmailSubjectChange(e.target.value.slice(0, 150))}
              maxLength={150}
              placeholder="Subject"
            />
          </Field>
          <Field label="Email message">
            <Textarea
              value={emailBody}
              disabled={!sendingEnabled}
              onChange={(e) => onEmailBodyChange(e.target.value.slice(0, 4000))}
              rows={6}
              maxLength={4000}
            />
          </Field>
        </div>
      )}
    </>
  );
}

// The channel-editing form: note + (when the target stage is templated) the
// SMS/email checkboxes and their editable bodies, plus "move without
// notifying".
function StageChangeForm({
  preview,
  note,
  onNoteChange,
  smsChecked,
  onSmsCheckedChange,
  emailChecked,
  onEmailCheckedChange,
  smsBody,
  onSmsBodyChange,
  emailSubject,
  onEmailSubjectChange,
  emailBody,
  onEmailBodyChange,
  moveWithoutNotifying,
  onMoveWithoutNotifyingChange,
  error,
}) {
  const templated = Boolean(preview?.templated);
  const sendingEnabled = preview?.sending_enabled !== false;

  return (
    <>
      <Field label="Note" className="mb-4">
        <Textarea
          value={note}
          onChange={(e) => onNoteChange(e.target.value)}
          maxLength={1000}
          rows={2}
        />
      </Field>

      {templated && (
        <div className="flex flex-col gap-3 rounded-[14px] border border-solid border-zinc-200 p-3">
          {!sendingEnabled && (
            <div className="text-14 text-zinc-500">
              Automatic applicant messaging is currently turned off.
            </div>
          )}
          <StageSmsSection
            preview={preview}
            sendingEnabled={sendingEnabled}
            smsChecked={smsChecked}
            onSmsCheckedChange={onSmsCheckedChange}
            smsBody={smsBody}
            onSmsBodyChange={onSmsBodyChange}
            moveWithoutNotifying={moveWithoutNotifying}
          />
          <StageEmailSection
            preview={preview}
            sendingEnabled={sendingEnabled}
            emailChecked={emailChecked}
            onEmailCheckedChange={onEmailCheckedChange}
            emailSubject={emailSubject}
            onEmailSubjectChange={onEmailSubjectChange}
            emailBody={emailBody}
            onEmailBodyChange={onEmailBodyChange}
            moveWithoutNotifying={moveWithoutNotifying}
          />
          <Checkbox
            id="stage-move-without-notifying"
            label="Move without notifying"
            checked={moveWithoutNotifying}
            disabled={!sendingEnabled}
            onChange={(e) => onMoveWithoutNotifyingChange(e.target.checked)}
          />
        </div>
      )}

      {error && (
        <ActionFeedback error className="mt-3">
          {error}
        </ActionFeedback>
      )}
    </>
  );
}

// Preview-before-send: click a stage → GET stage-preview → this dialog.
// Stacks above the detail Dialog (layer 130 over the default 120 — the
// pattern in _DesignSystemExamples' NestedOverlaysExample). The yellow button
// names what it does (Send when a text or an email goes out; when none does,
// Move, or Save in a resend, which moves nobody) and sends the PATCH. A move
// that sent nothing closes the dialog; any other gives way to a plain line
// saying what was sent.
function StageChangeDialog({
  open,
  title,
  preview,
  previewLoading,
  previewError,
  onRetryPreview,
  note,
  onNoteChange,
  smsChecked,
  onSmsCheckedChange,
  emailChecked,
  onEmailCheckedChange,
  smsBody,
  onSmsBodyChange,
  emailSubject,
  onEmailSubjectChange,
  emailBody,
  onEmailBodyChange,
  moveWithoutNotifying,
  onMoveWithoutNotifyingChange,
  sendResult,
  busy,
  stale,
  sends,
  quietWords,
  refreshFailed,
  onRetryRefresh,
  offerNote,
  error,
  onConfirm,
  onClose,
}) {
  return (
    <Dialog open={open} onClose={busy ? undefined : onClose} layer={130} size="lg">
      <DialogHeader onClose={onClose} closeDisabled={busy}>
        <DialogTitle>{title}</DialogTitle>
      </DialogHeader>
      <DialogBody>
        {refreshFailed && !sendResult && (
          <ActionFeedback error className="mb-3" onRetry={onRetryRefresh}>
            This application could not be reloaded after the offer change, so its stage may be out of date. The move stays off until it loads.
          </ActionFeedback>
        )}
        {offerNote && !sendResult && <ActionFeedback className="mb-3">{offerNote}</ActionFeedback>}
        {previewLoading && <div className="text-14 text-zinc-500 py-4 text-center">Loading preview…</div>}
        {/* Try again reads the same move's preview again; the note, the channels and any edited message stay. */}
        {previewError && (
          <ActionFeedback error className="mb-3" onRetry={onRetryPreview}>
            {previewError}
          </ActionFeedback>
        )}

        {!previewLoading && !previewError && preview && (
          sendResult ? (
            <StageChangeResult sendResult={sendResult} />
          ) : (
            <StageChangeForm
              preview={preview}
              note={note}
              onNoteChange={onNoteChange}
              smsChecked={smsChecked}
              onSmsCheckedChange={onSmsCheckedChange}
              emailChecked={emailChecked}
              onEmailCheckedChange={onEmailCheckedChange}
              smsBody={smsBody}
              onSmsBodyChange={onSmsBodyChange}
              emailSubject={emailSubject}
              onEmailSubjectChange={onEmailSubjectChange}
              emailBody={emailBody}
              onEmailBodyChange={onEmailBodyChange}
              moveWithoutNotifying={moveWithoutNotifying}
              onMoveWithoutNotifyingChange={onMoveWithoutNotifyingChange}
              error={error}
            />
          )
        )}
      </DialogBody>
      {!sendResult && (
        <DialogFooter>
          <Button size="sm" variant="ghost" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button size="sm" onClick={onConfirm} disabled={busy || previewLoading || !preview || stale}>
            {(sends ? SEND_WORDS : quietWords)[Number(busy)]}
          </Button>
        </DialogFooter>
      )}
    </Dialog>
  );
}

// The whole preview/send workflow behind a stage-change: mint a preview,
// hold the editable note/channel state while it's open, and PATCH the
// status on Confirm. Isolating this in its own hook keeps every one of its
// decisions (which channels to include, whether a resend was requested, the
// preview-vs-stale-response guard) out of RecruitingPage's own complexity —
// the same way openDetail/load already stayed out as their own callbacks.
// refreshFailed: the page's in-place re-read of this application failed (after an
// offer action), so the stage on screen may be out of date. It holds Confirm, as it
// holds the stage buttons behind the dialog. onOffersChanged: re-read the offer card,
// after a move the server refused because the job offers changed since the preview.
function useStageChangeWorkflow(detail, tab, load, onApplicationUpdated, refreshFailed, onOffersChanged) {
  const [stageDialog, setStageDialog] = useState(null);
  const [preview, setPreview] = useState(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState(null);
  const [note, setNote] = useState("");
  const [smsChecked, setSmsChecked] = useState(false);
  const [emailChecked, setEmailChecked] = useState(false);
  const [smsBody, setSmsBody] = useState("");
  const [emailSubject, setEmailSubject] = useState("");
  const [emailBody, setEmailBody] = useState("");
  const [moveWithoutNotifying, setMoveWithoutNotifying] = useState(false);
  const [sendResult, setSendResult] = useState(null);
  const [stageError, setStageError] = useState(null);
  const [busy, setBusy] = useState(false);

  // After a 409 the detail shows the newer stage; this dialog was opened on
  // the old one, so Confirm could only be refused again. The owner closes
  // it and decides from the refreshed detail.
  const stale = Boolean(stageDialog && detail && stageDialog.fromStatus !== detail.status);
  // The preview says what the move does to the application's job offers (the
  // server's rule, with the offer gate on or off). Confirm writes only while the
  // stage on screen is the one the dialog opened on, the last re-read of the
  // application worked, and this account may make the move: one that withdraws an
  // offer the applicant holds is the owner account's alone.
  const offerNote = preview ? stageMoveOfferNote(preview.offers, detail?.contact_snapshot?.name) : null;
  const held = stale || Boolean(refreshFailed) || Boolean(preview?.offers?.owner_only);
  // The move sends a message. A channel is ticked only while the preview says one can go out on it (canSend).
  const sends = !moveWithoutNotifying && (smsChecked || emailChecked);

  // Invalidates an in-flight preview fetch the same way detailSeq guards
  // openDetail — closing the dialog (or reopening it for a different
  // stage) must not let a slow response land on the wrong stage.
  const previewSeq = useRef(0);
  const submitSeq = useRef(0);
  // The message copy comes from the first preview this dialog loads. A later read (Try again, or the re-read after a
  // move the server refused because the job offers changed) keeps what the owner typed and chose.
  const copyFilled = useRef(false);
  const fillCopy = useCallback((data) => {
    if (!data || copyFilled.current) return;
    copyFilled.current = true;
    setSmsChecked(canSend(data, "sms"));
    setEmailChecked(canSend(data, "email"));
    setSmsBody(data.sms_body || "");
    setEmailSubject(data.email_subject || "");
    setEmailBody(data.email_body || "");
  }, []);

  // Reads the move's preview into the dialog, superseding any read before it: when
  // the dialog opens, and again when a move was refused because the job offers changed
  // since (what the owner typed and chose stays). Returns the preview, or null when the
  // read failed or a newer one replaced it. A failed read clears the preview, so
  // Confirm never acts on one the server has refused.
  const readPreview = useCallback(
    async (status) => {
      const seq = ++previewSeq.current;
      setPreviewError(null);
      setPreviewLoading(true);
      try {
        const data = await adminFetch(
          `/admin/careers/${detail.id}/stage-preview?status=${encodeURIComponent(status)}`,
        );
        if (seq !== previewSeq.current) return null;
        // Confirm sends back the stamp of the job offers this preview showed, and the server checks a move against
        // them only when it has one. A preview without a valid stamp is refused like a failed read (Try again).
        if (!/^[0-9a-f]{32}$/.test(data?.offers?.stamp ?? "")) {
          throw new Error("The preview did not say what this move does to the job offers. Nothing was changed. Try again.");
        }
        setPreview(data);
        // A re-read turns off a channel that closed since and keeps the owner's other choices; the first read
        // ticks every channel it can reach (fillCopy).
        setSmsChecked((on) => on && canSend(data, "sms"));
        setEmailChecked((on) => on && canSend(data, "email"));
        return data;
      } catch (err) {
        if (seq !== previewSeq.current) return null;
        setPreview(null);
        setPreviewError(err.message);
        return null;
      } finally {
        if (seq === previewSeq.current) setPreviewLoading(false);
      }
    },
    [detail],
  );

  const openStageDialog = useCallback(
    async (status, { resend = false } = {}) => {
      if (!detail) return;
      // fromStatus = the stage the operator SAW on the detail, not whatever
      // the preview read later: Confirm is refused if it changed since
      // (recruiting audit R1).
      setStageDialog({ status, resend, fromStatus: detail.status });
      setPreview(null);
      setSendResult(null);
      setStageError(null);
      setNote("");
      setMoveWithoutNotifying(false);
      setSmsChecked(false);
      setEmailChecked(false);
      copyFilled.current = false;
      fillCopy(await readPreview(status));
    },
    [detail, readPreview, fillCopy],
  );

  // Try again after a failed preview read, for the same move. A read that a close or a newer read replaced answers
  // null and fills nothing.
  const retryPreview = async () => {
    if (stageDialog) fillCopy(await readPreview(stageDialog.status));
  };

  const closeStageDialog = useCallback(() => {
    previewSeq.current += 1; // invalidate any in-flight preview fetch
    setStageDialog(null);
  }, []);

  const confirmStage = async () => {
    if (!stageDialog || !detail || held) return;
    // The submission is bound to THIS applicant (Codex r19 P2 / r22 P2): if
    // the detail switches while the PATCH is in flight, neither its response
    // nor its failure may touch the new applicant's dialog or busy state.
    const submittedFor = detail.id;
    const seq = ++submitSeq.current;
    setBusy(true);
    setStageError(null);
    try {
      // The stage the owner saw and the job offers its preview showed: the server
      // refuses the move if either changed since. An empty note and resend: false
      // read on the server as none.
      const body = {
        status: stageDialog.status,
        expected_status: stageDialog.fromStatus,
        expected_offers: preview?.offers?.stamp,
        note: note.trim(),
        resend: stageDialog.resend,
      };
      if (sends) { // the button's own word: Move never carries a message to send
        body.notify = {
          sms: smsChecked,
          email: emailChecked,
          sms_body: smsBody,
          email_subject: emailSubject,
          email_body: emailBody,
        };
      }
      const data = await adminFetch(`/admin/careers/${submittedFor}/status`, {
        method: "PATCH",
        body: JSON.stringify(body),
      });
      if (seq !== submitSeq.current) return;
      onApplicationUpdated(data.application);
      if (nothingRequested(data.sent)) closeStageDialog(); // nothing was sent: no second screen to close
      else setSendResult(data.sent);
      await load(tab);
    } catch (err) {
      if (seq !== submitSeq.current) return;
      // 409 = the stage changed while this dialog was open; nothing was
      // written or sent. Show the newer state under the dialog so the owner
      // reviews it before deciding again (recruiting audit R1).
      if (err.status === 409 && err.body?.application) {
        onApplicationUpdated(err.body.application);
        load(tab); // not awaited: nothing is sending, so no "Sending…" while the list reloads
        // The job offers changed since the preview (another session sent, revised or
        // withdrew one): read the preview again, and the offer card. Confirm stays off
        // until the new preview is on screen.
        if (err.body.code === "OFFERS_CHANGED") {
          onOffersChanged();
          readPreview(stageDialog.status);
        }
      }
      setStageError(err.message);
    } finally {
      if (seq === submitSeq.current) setBusy(false);
    }
  };

  // Switching applicants (a notification deep-link while a dialog is open)
  // must close and fully invalidate the nested workflow — a preview, edited
  // bodies or a send result built for applicant A must never render over,
  // or be confirmed against, applicant B (Codex r15 P1).
  const resetForNewApplicant = useCallback(() => {
    previewSeq.current += 1;
    submitSeq.current += 1; // any in-flight stage PATCH now belongs to the previous applicant
    copyFilled.current = false;
    setBusy(false);
    setStageDialog(null);
    setPreview(null);
    setPreviewLoading(false);
    setPreviewError(null);
    setNote("");
    setSmsChecked(false);
    setEmailChecked(false);
    setSmsBody("");
    setEmailSubject("");
    setEmailBody("");
    setMoveWithoutNotifying(false);
    setSendResult(null);
    setStageError(null);
  }, []);

  // The title, and the yellow button's words when no message goes out: a resend moves nobody, it saves the note.
  const [title, quietWords] = !stageDialog
    ? ["", MOVE_WORDS]
    : stageDialog.resend
      ? ["Resend interview link", SAVE_WORDS]
      : [`Move to ${STATUS_LABEL[stageDialog.status] || stageDialog.status}`, MOVE_WORDS];

  return {
    stageDialog,
    title,
    stale: held,
    sends, quietWords,
    offerNote,
    preview,
    previewLoading,
    previewError,
    note,
    setNote,
    smsChecked,
    setSmsChecked,
    emailChecked,
    setEmailChecked,
    smsBody,
    setSmsBody,
    emailSubject,
    setEmailSubject,
    emailBody,
    setEmailBody,
    moveWithoutNotifying,
    setMoveWithoutNotifying,
    sendResult,
    busy,
    error: stageError,
    openStageDialog,
    closeStageDialog,
    retryPreview,
    confirmStage,
    resetForNewApplicant,
  };
}

// The interview-scheduling block inside the detail dialog: whether to show
// it at all (an active Interview-stage applicant, or an offer/hired one who
// already has a booking), and — once shown — whether there's a booked time
// with a resend option, or no link yet with a send/resend CTA. A distinct
// component because this sub-tree carries most of the dialog's own
// branching (the booked/unbooked split, the link-status copy).
// disabled: the application could not be re-read, so its stage may be out of date.
function inviteWords(detail, hasLink) {
  if (inviteDelivered(detail)) return "Link sent, waiting for the applicant to pick a time.";
  if (inviteHeld(detail)) return "Link held for the 8 AM–8 PM window. It sends by itself.";
  return hasLink ? "Link created but not delivered. Resend it." : "No scheduling link sent yet.";
}

function InterviewSchedulingBlock({ detail, onOpenStageDialog, disabled }) {
  const hasLink = Boolean(detail.has_interview_link || detail.interview_url);
  const relevant = ["offer", "hired"].includes(detail.status)
    ? Boolean(detail.interview_booked_at || hasLink)
    : detail.status === "interview";
  if (!relevant) return null;

  return (
    <div className="mb-4 rounded-[14px] border border-solid border-zinc-200 p-3">
      <div className="text-ui-caption font-medium text-ink-secondary mb-1">
        Interview
      </div>
      {detail.interview_booked_at ? (
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="text-14 text-zinc-800">
            {detail.interview_mode === "in_person" ? "In person" : "Phone call"} ·{" "}
            {formatETDateTime(detail.interview_at)}
          </div>
          {detail.status === "interview" && (
            <Button
              size="sm"
              onClick={() => onOpenStageDialog("interview", { resend: true })}
              disabled={disabled}
            >
              Resend link
            </Button>
          )}
        </div>
      ) : (
        // A candidate moved to Interview "without notifying" has no link
        // yet — offer to send one from here (the same resend path mints
        // the token) instead of forcing a stage round-trip (local audit
        // P1).
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <span className="text-14 text-zinc-600">
            {inviteWords(detail, hasLink)}
          </span>
          {detail.status === "interview" && (
            <Button
              size="sm"
              onClick={() => onOpenStageDialog("interview", { resend: true })}
              disabled={disabled}
            >
              {hasLink ? "Resend link" : "Send link"}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

const RECORD_ORIGIN_LABEL = {
  phone_call: "Phone call",
  web_form: "Online form",
};

// The person's other records (same phone number). Someone who called and
// later filled in the form has two: the texts are on one and the answers on
// the other, and each must name the other. Open loads that record here.
function SamePhoneBlock({ records, onOpenApplication }) {
  if (!records?.length) return null;
  return (
    <div className="mb-4 rounded-[14px] border border-solid border-zinc-200 p-3">
      <div className="text-ui-caption font-medium text-ink-secondary mb-1">
        Same phone number
      </div>
      <div className="flex flex-col gap-1.5">
        {records.map((other) => (
          <div key={other.id} className="flex items-center justify-between gap-3 flex-wrap">
            <span className="text-14 text-zinc-800">
              {[
                other.name || "Applicant",
                STATUS_LABEL[other.status] || other.status,
                RECORD_ORIGIN_LABEL[other.origin],
                formatETDateTime(other.created_at),
              ].filter(Boolean).join(" · ")}
            </span>
            <Button
              size="sm"
              aria-label={`Open the ${STATUS_LABEL[other.status] || other.status} record of ${other.name || "this applicant"}`}
              onClick={() => onOpenApplication(other.id)}
            >
              Open
            </Button>
          </div>
        ))}
      </div>
      <div className="text-14 text-zinc-600 mt-1.5">
        This person has more than one record. A new text goes to the record
        that holds the newest text.
      </div>
    </div>
  );
}

// The applicant detail dialog's content: contact links, the AI screen
// summary, submitted answers, the interview-scheduling block, the stage
// history with its notes, message history, and the per-stage action buttons. A substantive component in its
// own right (derives contact/screen from `detail`, owns the interview-block
// branching) rather than a one-use helper — moving it out is what actually
// removes those decisions from RecruitingPage.
const CLOSED_STATUSES = ["hired", "rejected", "withdrawn"];
// A hired, rejected or withdrawn application: the server refuses every offer write on it (APPLICATION_CLOSED).
const isClosed = (application) => CLOSED_STATUSES.includes(application?.status);

const NEXT_STAGE = { new: "reviewed", reviewed: "interview", interview: "offer", offer: "hired" };
const TERMINAL_STAGES = new Set(["rejected", "withdrawn"]);

function ContactEditor({ contact, onSave, onCancel }) {
  const [name, setName] = useState(contact?.name || "");
  const [phone, setPhone] = useState(contact?.phone || "");
  const [email, setEmail] = useState(contact?.email || "");
  const [city, setCity] = useState(contact?.city || "");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState(null);

  const submit = async (e) => {
    e.preventDefault();
    setSaving(true);
    setErr(null);
    try {
      await onSave({ name, phone, email, city });
      onCancel();
    } catch (error) {
      setErr(error.message || "Failed to save contact details");
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={submit} className="mb-4 rounded-[14px] border border-solid border-zinc-200 p-3 flex flex-col gap-2.5">
      <div className="text-ui-caption font-medium text-ink-secondary">Edit contact details</div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <Field label="Name">
          <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} disabled={saving} />
        </Field>
        <Field label="Phone">
          <Input value={phone} onChange={(e) => setPhone(e.target.value)} maxLength={40} disabled={saving} />
        </Field>
        <Field label="Email">
          <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} maxLength={200} disabled={saving} />
        </Field>
        <Field label="City">
          <Input value={city} onChange={(e) => setCity(e.target.value)} maxLength={100} disabled={saving} />
        </Field>
      </div>
      {err && <ActionFeedback error>{err}</ActionFeedback>}
      <div className="flex gap-2 justify-end">
        <Button type="button" size="sm" variant="ghost" onClick={onCancel} disabled={saving}>
          Cancel
        </Button>
        <Button type="submit" size="sm" disabled={saving}>
          {saving ? "Saving…" : "Save"}
        </Button>
      </div>
    </form>
  );
}

function AiScreenCard({ detail, rescreening, rescreenError, onRescreen }) {
  const screen = detail?.ai_screen || null;
  if (!screen) {
    return (
      <div className="mb-4 rounded-[14px] border border-solid border-zinc-200 p-3 flex flex-col gap-2">
        <TriageFlags flags={detail?.triage_flags} />
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div>
            <div className="text-14 text-zinc-600">Not screened yet</div>
            {rescreenError && <ActionFeedback error className="mt-1.5">{rescreenError}</ActionFeedback>}
          </div>
          <Button size="sm" onClick={onRescreen} disabled={rescreening}>
            {rescreening ? "Screening…" : "Run AI screen"}
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div className="mb-4 rounded-[14px] border border-solid border-zinc-200 p-3">
      <div className="flex items-center justify-between gap-3 flex-wrap mb-1.5">
        <div className="flex items-center gap-3 flex-wrap">
          <span className={cn("text-20 tabular-nums font-medium", scoreTone(detail.ai_score))}>
            {detail.ai_score}
          </span>
          <RecommendationBadge recommendation={detail.ai_recommendation} />
          <ScoreCapNote screen={screen} score={detail.ai_score} />
          <span className="text-14 text-zinc-500">AI screen, ranking assist only</span>
        </div>
        <Button size="sm" onClick={onRescreen} disabled={rescreening}>
          {rescreening ? "Screening…" : "Re-screen"}
        </Button>
      </div>
      <TriageFlags flags={detail.triage_flags} className="mb-1.5" />
      {screen.summary && <div className="text-14 text-zinc-700 mb-1.5">{screen.summary}</div>}
      {screen.strengths?.length > 0 && (
        <div className="text-14 text-zinc-600">Strengths: {screen.strengths.join(" · ")}</div>
      )}
      {screen.flags?.length > 0 && (
        <div className="text-ui-body text-ink-secondary mt-0.5">Probe: {screen.flags.join(" · ")}</div>
      )}
      {rescreenError && <ActionFeedback error className="mt-2">{rescreenError}</ActionFeedback>}
    </div>
  );
}

// Every other stage in one row that slides sideways when it would wrap (the owner's button rule), the usual next
// stage first. Rejected and Withdrawn are quiet; each stage opens its own confirm step.
function StageActionFooter({ status, refreshError, offerPending, onStageButton }) {
  const isNext = ({ key }) => Number(key === NEXT_STAGE[status]);
  const moves = STATUS_TABS.filter(({ key }) => key !== status).sort((a, b) => isNext(b) - isNext(a));
  return (
    <DialogFooter className="items-center">
      <ActionSlider
        label="Move to stage"
        className="flex-1 max-md:-ml-5 max-md:pl-5 max-md:scroll-px-5"
        actions={moves.map(({ key, label }) => ({
          key,
          label,
          quiet: TERMINAL_STAGES.has(key),
          onClick: () => onStageButton(key),
          disabled: Boolean(refreshError) || (key === "offer" && offerPending),
        }))}
      />
    </DialogFooter>
  );
}

// The Offer button opens the Offer form while the offer flow is on for a
// technician application, and is today's status-only move only when the
// server said the flow is off (or for a non-technician).
function ApplicationDetailContent({
  detail,
  replyMedia,
  samePhone,
  offerFlow,
  onOfferChanged,
  refreshError,
  onRetryRefresh,
  onOpenStageDialog,
  onOpenApplication,
  onSaveContact,
  onSavePrehireCheck,
  onRescreen,
  onClose,
}) {
  const [editingContact, setEditingContact] = useState(false);
  const [rescreening, setRescreening] = useState(false);
  const [rescreenError, setRescreenError] = useState(null);
  const contact = detail?.contact_snapshot || {};
  const technician = detail.role === "technician";
  const closed = isClosed(detail);
  const offerForm = offerFlow.enabled && technician && !closed;
  const offerPending = technician && !closed && (offerFlow.loading || Boolean(offerFlow.error) || Boolean(offerFlow.refreshError));
  const onStageButton = (key) => (key === "offer" && offerForm ? offerFlow.openForm() : onOpenStageDialog(key));
  const callSummary = detail.source?.call_summary;

  useEffect(() => {
    setEditingContact(false);
    setRescreenError(null);
  }, [detail?.id]);

  const handleRescreen = async () => {
    setRescreening(true);
    setRescreenError(null);
    try {
      await onRescreen(detail.id);
    } catch (err) {
      setRescreenError(err.message || "Failed to run AI screening");
    } finally {
      setRescreening(false);
    }
  };

  return (
    <>
      <DialogHeader onClose={onClose}>
        <DialogTitle>
          {contact.name || "Applicant"}, {roleLabel(detail.role)}
        </DialogTitle>
      </DialogHeader>
      <DialogBody>
        {refreshError && (
          <ActionFeedback error className="mb-4" onRetry={onRetryRefresh}>
            This application could not be reloaded after the offer change, so its stage may be out of date. Stage moves stay off until it loads.
          </ActionFeedback>
        )}
        <p className="mb-2 text-14 text-zinc-500">
          <Badge className="mr-2">{STATUS_LABEL[detail.status] || detail.status}</Badge>{contact.city}
        </p>
        {editingContact ? (
          <ContactEditor
            contact={contact}
            onSave={(fields) => onSaveContact(detail.id, fields)}
            onCancel={() => setEditingContact(false)}
          />
        ) : (
          <div role="group" aria-label="Contact" className="u-mobile-slider u-action-row flex items-center gap-2 mb-4 max-md:-mx-5 max-md:px-5 max-md:scroll-px-5 max-md:!max-w-none">
            {CONTACT_LINKS.filter(({ key }) => contact[key]).map(
              ({ key, scheme, Icon, label, format }) => (
                <a key={scheme} className={contactLinkClass} href={`${scheme}:${contact[key]}`}>
                  <Icon className="w-4 h-4" />
                  {label || (format ? format(contact[key]) : contact[key])}
                </a>
              ),
            )}
            <Button size="sm" className="shrink-0" onClick={() => setEditingContact(true)}>
              Edit
            </Button>
          </div>
        )}

        <SamePhoneBlock records={samePhone} onOpenApplication={onOpenApplication} />

        {callSummary && (
          <div className="mb-4 rounded-[14px] border border-solid border-zinc-200 p-3">
            <div className="text-ui-caption font-medium text-ink-secondary mb-1">
              Phone call summary
            </div>
            <div className="text-14 text-zinc-800 whitespace-pre-wrap">{callSummary}</div>
          </div>
        )}

        <AiScreenCard detail={detail} rescreening={rescreening} rescreenError={rescreenError} onRescreen={handleRescreen} />

        <div className="flex flex-col gap-2.5 mb-4">
          {Object.entries(ANSWER_LABELS)
            .filter(([key]) => detail.answers?.[key])
            .map(([key, label]) => (
              <div key={key}>
                <div className="text-ui-caption font-medium text-ink-secondary">{label}</div>
                <div className="text-14 text-zinc-800 whitespace-pre-wrap">{detail.answers[key]}</div>
              </div>
            ))}
        </div>

        <InterviewSchedulingBlock detail={detail} onOpenStageDialog={onOpenStageDialog} disabled={Boolean(refreshError)} />
        <PrehireVettingSection detail={detail} onUpdated={onSavePrehireCheck} disabled={Boolean(refreshError)} />
        <OfferSection detail={detail} offerFlow={offerFlow} onChanged={onOfferChanged} detailStale={Boolean(refreshError)} />
        <StatusHistoryList history={detail.status_history} />
        <MessagesList history={detail.comms_history} replyMedia={replyMedia} />
      </DialogBody>
      <StageActionFooter status={detail.status} refreshError={refreshError} offerPending={offerPending} onStageButton={onStageButton} />
    </>
  );
}

// One search box at every width. The list follows the typed words (name, phone, email, town, role, AI summary).
function RecruitingSearch({ value, onChange, onSubmit, detailLoading }) {
  return (
    <form className="mb-4 flex flex-wrap items-center gap-2" onSubmit={onSubmit}>
      <SearchInput
        aria-label="Search applicants"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="w-full sm:w-64"
      />
      {detailLoading && (
        <span className="text-14 text-zinc-500 ml-auto" role="status">
          Loading applicant…
        </span>
      )}
    </form>
  );
}

function ApplicantCard({ app, onOpen }) {
  const c = app.contact_snapshot || {};
  return (
    <Card>
      <CardBody>
        <button
          type="button"
          className="min-h-11 w-full text-left appearance-none border-0 bg-transparent p-0 cursor-pointer rounded-md u-focus-ring"
          onClick={(event) => {
            event.currentTarget.focus({ preventScroll: true });
            onOpen(app.id);
          }}
        >
          <div className="flex flex-col items-start justify-between gap-3 lg:flex-row lg:items-center">
            <div className="min-w-0 max-w-full">
              <div className="text-14 font-medium text-zinc-900 truncate">
                {c.name || "Unknown"}
                <span className="text-zinc-500 font-normal"> · {roleLabel(app.role)}</span>
                {app.language === "es" && <span className="text-zinc-500 font-normal"> · ES</span>}
                {RECORD_ORIGIN_LABEL[app.origin] && (
                  <span className="text-zinc-500 font-normal"> · {RECORD_ORIGIN_LABEL[app.origin]}</span>
                )}
              </div>
              {app.ai_summary && (
                <div className="text-14 text-zinc-500 mt-0.5 truncate">{app.ai_summary}</div>
              )}
              <TriageFlags flags={app.triage_flags} className="mt-1.5" />
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <RecommendationBadge recommendation={app.ai_recommendation} />
              <span className={cn("text-16 tabular-nums font-medium", scoreTone(app.ai_score))}>
                {app.ai_score != null ? app.ai_score : "—"}
              </span>
              {app.interview_at && (
                <span className="text-14 text-zinc-500">
                  {app.interview_mode === "in_person" ? "In person" : "Phone"} · {formatETDateTime(app.interview_at)}
                </span>
              )}
              <span className="text-14 text-zinc-500">{formatETDateTime(app.created_at)}</span>
            </div>
          </div>
        </button>
      </CardBody>
    </Card>
  );
}

// A stage's first read shows the loading line. A later read of the same stage (a search, the reload after a save)
// keeps the rows it had on screen, held, until the answer is in: the list does not jump at every typed word.
function ApplicationListSection({ loading, listed, sameStage, tab, searching, applications, counts, loadingMore, onOpen, onLoadMore }) {
  if (loading && !(sameStage && applications.length)) {
    return <div className="text-14 text-zinc-500 p-8 text-center">Loading applications…</div>;
  }
  if (!loading && !listed) return null;
  if (applications.length === 0) {
    return (
      <Card>
        <CardBody>
          <div className="text-14 text-zinc-500 text-center py-6">
            {searching ? "No matches" : `No ${STATUS_TABS.find((t) => t.key === tab)?.label.toLowerCase()} applications.`}
          </div>
        </CardBody>
      </Card>
    );
  }
  return (
    <HoldUntilFresh held={loading}>
      <div className="flex flex-col gap-2">
        {applications.map((app) => (
          <ApplicantCard key={app.id} app={app} onOpen={onOpen} />
        ))}
        {applications.length < (counts[tab] || 0) && (
          <div className="text-center mt-1">
            <Button size="sm" disabled={loadingMore} onClick={onLoadMore}>
              {loadingMore ? "Loading…" : `Load more (${applications.length} of ${counts[tab]})`}
            </Button>
          </div>
        )}
      </div>
    </HoldUntilFresh>
  );
}

const VALID_TAB_KEYS = new Set(STATUS_TABS.map((t) => t.key));

function buildCareersListParams(status, { offset = 0, q }) {
  const params = new URLSearchParams({ status, offset: String(offset) });
  const trimmed = String(q || "").trim();
  if (trimmed) params.set("q", trimmed);
  return params;
}

// The stages, as the second row of words under the Staff sections.
function StageNav({ counts, tab, onChange }) {
  return (
    <div className="ui-workspace-command mb-4">
      <AdminSectionNav workspace active={tab} items={STATUS_TABS} label="Application status" className="ui-workspace-nav ui-workspace-subnav">
        {STATUS_TABS.map(({ key, label }) => (
          <button
            key={key}
            type="button"
            className="ui-workspace-nav-action u-focus-ring"
            aria-current={tab === key ? "page" : undefined}
            onClick={() => onChange(key)}
          >
            {label}{counts[key] ? <> <span className="u-nums">{counts[key]}</span></> : null}
          </button>
        ))}
      </AdminSectionNav>
    </div>
  );
}

export default function RecruitingPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const initialTab = VALID_TAB_KEYS.has(searchParams.get("stage")) ? searchParams.get("stage") : "new";
  const [tab, setTab] = useState(initialTab);
  const tabRef = useRef(tab);
  tabRef.current = tab;
  // searchInput is what is typed; searchQuery is what the list was asked for, a pause after the last key or on Enter.
  const [searchInput, setSearchInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const queryRef = useRef("");
  queryRef.current = searchQuery;
  useEffect(() => {
    const timer = setTimeout(() => setSearchQuery(searchInput.trim()), 300);
    return () => clearTimeout(timer);
  }, [searchInput]);
  const [applications, setApplications] = useState([]);
  const listedRef = useRef(applications);
  listedRef.current = applications;
  // The stage and the search whose rows `applications` holds ("new lee"). A failed
  // read for another stage or other words must not show the rows before it under
  // the error, or an empty state that no read confirmed (recruiting audit R3).
  const [loadedKey, setLoadedKey] = useState("");
  const listed = loadedKey === `${tab} ${searchQuery}`;
  const [counts, setCounts] = useState({});
  const [untouchedOver3d, setUntouchedOver3d] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [error, setError] = useState(null);
  const [detail, setDetail] = useState(null);
  // Set when the in-place re-read of the open application after an offer change failed.
  const [detailRefreshError, setDetailRefreshError] = useState(null);
  const [replyMedia, setReplyMedia] = useState({});
  // The open applicant's other records (same phone number), from the detail read.
  const [samePhone, setSamePhone] = useState([]);

  // Monotonic request id: a slow response from a previously selected tab
  // must never overwrite the current tab's list (codex P2).
  const requestSeq = useRef(0);

  const load = useCallback(
    async (status, { offset = 0, append = false, q = queryRef.current } = {}) => {
      const seq = ++requestSeq.current;
      if (append) setLoadingMore(true);
      else setLoading(true);
      setError(null);
      try {
        const params = buildCareersListParams(status, { offset, q });
        const data = await adminFetch(`/admin/careers?${params.toString()}`);
        if (seq !== requestSeq.current) return; // superseded by a newer request
        const rows = data.applications || [];
        // A next page that hands back a listed row means the list moved since: read it again from the top.
        if (append && rows.some((row) => listedRef.current.some((had) => had.id === row.id))) {
          load(status, { q });
          return;
        }
        setApplications((prev) => (append ? [...prev, ...rows] : rows));
        if (!append) setLoadedKey(`${status} ${q}`);
        setCounts(data.counts || {});
        setUntouchedOver3d(data.untouched_over_3d);
      } catch (err) {
        if (seq === requestSeq.current) setError(err.message);
      } finally {
        if (seq === requestSeq.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [],
  );

  const handleTabChange = useCallback(
    (nextTab) => {
      setTab(nextTab);
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev);
        if (nextTab === "new") next.delete("stage");
        else next.set("stage", nextTab);
        return next;
      }, { replace: true });
    },
    [setSearchParams],
  );

  useEffect(() => {
    load(tab, { q: searchQuery });
  }, [tab, searchQuery, load]);

  // Same monotonic guard as the list: a slow response for applicant A must
  // not replace an already-opened applicant B (a status/note could land on
  // the wrong person), and closing the dialog invalidates pending opens.
  const detailSeq = useRef(0);
  // Bumped by each in-place re-read and by each stage move's answer: a re-read
  // applies only while nothing newer has reached the open application, so an
  // older read cannot put back a stage that a move already changed.
  const refreshSeq = useRef(0);
  const applyStageAnswer = useCallback((application) => {
    refreshSeq.current += 1;
    setDetail(application);
  }, []);

  const offerFlow = useOfferFlow(detail?.id, detail?.status);
  const reloadOfferFor = offerFlow.reloadFor;
  // The offer form open now, if any: the draft it opened on, the offers out the owner saw first, and its key.
  const { draft: formDraft, seenOut, key: formKey } = offerFlow.form || {};
  const stageWorkflow = useStageChangeWorkflow(detail, tab, load, applyStageAnswer, Boolean(detailRefreshError), offerFlow.reload);
  const { resetForNewApplicant, closeStageDialog } = stageWorkflow;
  const detailIdRef = useRef(null);
  detailIdRef.current = detail?.id ?? null;

  // refresh: re-read the open applicant in place. It never bumps detailSeq, so a
  // switch to another applicant that is still opening is not cancelled, and it
  // applies only while that applicant is still the one on screen and nothing
  // newer has reached it (a later re-read, or a stage move's answer: refreshSeq).
  // An explicit open (a list click, a bell link) of the applicant already on screen
  // also reads in place with ?peek=1 (cancelling any pending switch to another
  // applicant) so replies are never silently acknowledged behind a nested dialog.
  const applyLoadedDetail = useCallback((data, inPlace) => {
    setDetail(data.application);
    setReplyMedia(data.reply_media || {});
    setSamePhone(data.same_phone || []);
    setDetailRefreshError(null);
    if (!inPlace) resetForNewApplicant();
  }, [resetForNewApplicant]);

  const openDetail = useCallback(async (id, { refresh } = {}) => {
    if (refresh && detailIdRef.current !== id) return;
    const inPlace = refresh || detailIdRef.current === id;
    const seq = refresh ? detailSeq.current : ++detailSeq.current;
    const wanted = () => seq === detailSeq.current && (!inPlace || detailIdRef.current === id);
    let fresh = 0;
    const newest = () => wanted() && (!inPlace || fresh === refreshSeq.current);
    if (!inPlace) setDetailLoading(true);
    try {
      if (inPlace && !refresh) {
        await reloadOfferFor(id);
        if (!wanted()) return;
      }
      if (inPlace) fresh = ++refreshSeq.current;
      const data = await adminFetch(`/admin/careers/${id}${inPlace ? "?peek=1" : ""}`);
      if (newest()) applyLoadedDetail(data, inPlace);
    } catch (err) {
      if (!newest()) return;
      if (inPlace) setDetailRefreshError(err.message);
      else setError(err.message);
    } finally {
      if (!inPlace && seq === detailSeq.current) setDetailLoading(false);
    }
  }, [applyLoadedDetail, reloadOfferFor]);

  // The offer read returns the stage it read with the offers (applicationStatus). The application is read on its own,
  // and a first open reads it before the offer, so an answer between the two reads leaves the stage behind the offer
  // card: re-read the application in place, once for each offer read that disagrees with it. Until the two agree, a
  // new offer waits (OfferSection).
  const offerRead = offerFlow.data;
  const checkedOfferRead = useRef(null);
  useEffect(() => {
    if (!offerRead || checkedOfferRead.current === offerRead) return;
    checkedOfferRead.current = offerRead;
    if (detail && offerRead.applicationStatus && offerRead.applicationStatus !== detail.status) openDetail(detail.id, { refresh: true });
  }, [offerRead, detail, openDetail]);

  const closeDetail = useCallback(() => {
    detailSeq.current += 1; // invalidate any in-flight open
    setDetail(null);
    setDetailLoading(false);
    setDetailRefreshError(null);
    setSamePhone([]);
    // The stage dialog nests inside the detail dialog's lifetime — closing
    // the outer one must not leave the inner one open over a null detail.
    closeStageDialog();
  }, [closeStageDialog]);

  const saveContact = useCallback(async (id, fields) => {
    const seq = detailSeq.current;
    const data = await adminFetch(`/admin/careers/${id}/contact`, {
      method: "PATCH",
      body: JSON.stringify(fields),
    });
    if (seq === detailSeq.current && detailIdRef.current === id) {
      applyStageAnswer(data.application);
      // Read again in place, cancelling nothing in flight: the same-phone records and the offer card follow the change.
      reloadOfferFor(id);
      openDetail(id, { refresh: true });
    }
    load(tabRef.current);
  }, [applyStageAnswer, load, openDetail, reloadOfferFor]);

  const savePrehireCheck = useCallback((id, updatedApp) => { if (detailIdRef.current === id) applyStageAnswer(updatedApp); load(tabRef.current); }, [applyStageAnswer, load]);

  const rescreenApplication = useCallback(async (id) => {
    const seq = detailSeq.current;
    const data = await adminFetch(`/admin/careers/${id}/rescreen`, {
      method: "POST",
    });
    if (seq === detailSeq.current && detailIdRef.current === id) {
      applyStageAnswer(data.application);
    }
    load(tabRef.current);
  }, [applyStageAnswer, load]);

  // After any offer write, or one the server refused because something moved
  // on: re-read the offer, then the open application and the list in place. A
  // signature or a close moves the stage, so the detail must follow. A switch
  // to another applicant meanwhile stays untouched, and the list reloads the tab
  // on screen when the reads finish, not the one open when the action began.
  // Returns the offer read.
  const refreshAfterOffer = async () => {
    const forId = detail?.id;
    // retry: as reload, but a failed first offer read blanks to loading while it re-reads (OfferSection's Try again).
    const next = await offerFlow.retry();
    if (forId) {
      await openDetail(forId, { refresh: true });
      load(tabRef.current);
    }
    return next;
  };

  // Bell deep link: consume ?application=<id> and clear it. Reacts to the
  // param (not mount-only): clicking a second notification while already on
  // this page updates only the query string — the mounted route must still
  // reopen the dialog (codex round 4). Clearing the param makes the effect's
  // rerun a no-op.
  useEffect(() => {
    const id = searchParams.get("application");
    if (!id) return;
    openDetail(id);
    const next = new URLSearchParams(searchParams);
    next.delete("application");
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams, openDetail]);

  return (
    <UiSurface density="comfortable" className="mx-auto max-w-[1300px]">
      <StageNav counts={counts} tab={tab} onChange={handleTabChange} />

      <RecruitingSearch
        value={searchInput}
        onChange={setSearchInput}
        onSubmit={(e) => { e.preventDefault(); setSearchQuery(searchInput.trim()); }}
        detailLoading={detailLoading}
      />

      <UntouchedApplicationsBanner count={untouchedOver3d} tab={tab} hasSearch={Boolean(searchQuery)} onViewNew={() => { setSearchInput(""); setSearchQuery(""); handleTabChange("new"); }} />

      {error && (
        <ActionFeedback
          error
          className="mb-3"
          onRetry={!loading && !listed ? () => load(tab) : undefined}
        >
          {error}
        </ActionFeedback>
      )}
      <ApplicationListSection loading={loading} listed={listed} sameStage={loadedKey.startsWith(`${tab} `)} tab={tab} searching={Boolean(searchQuery)} applications={applications} counts={counts} loadingMore={loadingMore} onOpen={openDetail} onLoadMore={() => load(tab, { offset: applications.length, append: true })} />

      <Dialog open={Boolean(detail)} onClose={closeDetail}>
        {detail && (
          <ApplicationDetailContent
            key={detail.id}
            detail={detail}
            replyMedia={replyMedia}
            samePhone={samePhone}
            offerFlow={offerFlow}
            onOfferChanged={refreshAfterOffer}
            refreshError={detailRefreshError}
            onRetryRefresh={() => openDetail(detail.id, { refresh: true })}
            onOpenStageDialog={stageWorkflow.openStageDialog}
            onOpenApplication={openDetail}
            onSaveContact={saveContact}
            onSavePrehireCheck={savePrehireCheck}
            onRescreen={rescreenApplication}
            onClose={closeDetail}
          />
        )}
      </Dialog>

      <OfferDialog
        open={Boolean(offerFlow.form) && Boolean(detail)}
        applicationId={detail?.id}
        contact={detail?.contact_snapshot}
        data={offerFlow.data}
        draft={formDraft}
        seenOut={seenOut}
        stale={Boolean(offerFlow.refreshError || detailRefreshError)}
        // Another admin can close the application while the form is open; a re-read of it then locks the form.
        closed={isClosed(detail)}
        // Bound to the form open at this render: a close from an action that started in it (a Try again whose read
        // finds the draft gone) cannot close a form opened since.
        onClose={() => offerFlow.closeForm(formKey)}
        onChanged={refreshAfterOffer}
        onSent={refreshAfterOffer}
      />

      <StageChangeDialog
        open={Boolean(stageWorkflow.stageDialog)}
        title={stageWorkflow.title}
        preview={stageWorkflow.preview}
        previewLoading={stageWorkflow.previewLoading}
        previewError={stageWorkflow.previewError}
        onRetryPreview={stageWorkflow.retryPreview}
        note={stageWorkflow.note}
        onNoteChange={stageWorkflow.setNote}
        smsChecked={stageWorkflow.smsChecked}
        onSmsCheckedChange={stageWorkflow.setSmsChecked}
        emailChecked={stageWorkflow.emailChecked}
        onEmailCheckedChange={stageWorkflow.setEmailChecked}
        smsBody={stageWorkflow.smsBody}
        onSmsBodyChange={stageWorkflow.setSmsBody}
        emailSubject={stageWorkflow.emailSubject}
        onEmailSubjectChange={stageWorkflow.setEmailSubject}
        emailBody={stageWorkflow.emailBody}
        onEmailBodyChange={stageWorkflow.setEmailBody}
        moveWithoutNotifying={stageWorkflow.moveWithoutNotifying}
        onMoveWithoutNotifyingChange={stageWorkflow.setMoveWithoutNotifying}
        sendResult={stageWorkflow.sendResult}
        busy={stageWorkflow.busy}
        stale={stageWorkflow.stale}
        sends={stageWorkflow.sends}
        quietWords={stageWorkflow.quietWords}
        refreshFailed={Boolean(detailRefreshError)}
        onRetryRefresh={() => openDetail(detail.id, { refresh: true })}
        offerNote={stageWorkflow.offerNote}
        error={stageWorkflow.error}
        onConfirm={stageWorkflow.confirmStage}
        onClose={stageWorkflow.closeStageDialog}
      />
    </UiSurface>
  );
}
