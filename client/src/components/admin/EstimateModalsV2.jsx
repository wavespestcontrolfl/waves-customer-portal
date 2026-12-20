// admin-ui-standard: v1
// client/src/components/admin/EstimateModalsV2.jsx
// Estimate actions retain the original contracts:
//   - FollowUp: POST /admin/estimates/:id/follow-up { message }
//   - Decline:  PATCH /admin/estimates/:id       { status, declineReason }
//   - Default SMS copy (first name + first address segment)
//   - DECLINE_REASONS list (imported from EstimatePage.jsx)
import React, { useEffect, useRef, useState } from "react";
import {
  ActionFeedback,
  Button,
  Checkbox,
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogBody,
  DialogFooter,
  Field,
  Input,
  Radio,
  Textarea,
  cn,
} from "../ui";
import {
  DECLINE_REASONS,
  declinePayload,
} from "../../pages/admin/EstimatePage";
// The canonical helper surfaces the server's `error` string (a 409 "held for
// a re-price" reason, "No phone on file", …) instead of "HTTP 409"; it also
// redirects on 401 and retries 429 once (UI audit F0076).
import { adminFetch } from "../../utils/admin-fetch";

function EstimateActionError({ message }) {
  if (!message) return null;
  return (
    <ActionFeedback error className="mx-5 mb-2 max-h-[25dvh] shrink-0 overflow-y-auto break-words">
      {message}
    </ActionFeedback>
  );
}

export function FollowUpModalV2({ estimate, onClose, onSent }) {
  const firstName = estimate.customerName?.split(" ")[0] || "there";
  const addrShort = estimate.address?.split(",")[0] || "your property";
  const [message, setMessage] = useState(
    `Hi ${firstName}, just checking in on the estimate I sent for ${addrShort}. Any questions?`,
  );
  const [sending, setSending] = useState(false);
  const [actionError, setActionError] = useState("");
  const inFlightRef = useRef(false);
  // The server's ready text (service name + estimate link) replaces the default words only while the person has
  // not typed. A failed or null draft changes nothing: the default words stay and no error shows.
  const typedRef = useRef(false);
  useEffect(() => {
    let live = true;
    adminFetch(`/admin/estimates/${estimate.id}/follow-up-draft`)
      .then((r) => {
        if (live && !typedRef.current && typeof r?.message === "string" && r.message) {
          setMessage(r.message);
        }
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [estimate.id]);

  const handleSend = async () => {
    if (inFlightRef.current || !message.trim()) return;
    inFlightRef.current = true;
    setActionError("");
    setSending(true);
    try {
      await adminFetch(`/admin/estimates/${estimate.id}/follow-up`, {
        method: "POST",
        body: JSON.stringify({ message }),
      });
      onSent(estimate.id);
    } catch (err) {
      setActionError("Follow-up failed: " + err.message);
    } finally {
      inFlightRef.current = false;
      setSending(false);
    }
  };

  const handleClose = () => {
    if (!inFlightRef.current) onClose();
  };

  return (
    <Dialog open onClose={handleClose} size="md">
      {" "}
      <DialogHeader className="[overflow-wrap:anywhere]">
        {" "}
        <DialogTitle>Follow Up — {estimate.customerName}</DialogTitle>{" "}
        <div className="text-ui-body text-ink-secondary mt-0.5">
          {estimate.address || "—"}
        </div>{" "}
      </DialogHeader>{" "}
      <DialogBody>
        {" "}
        <Field
          label="SMS Message"
        >
          <Textarea
            value={message}
            onChange={(ev) => {
              typedRef.current = true;
              setMessage(ev.target.value);
            }}
            rows={4}
            className="min-h-[96px]"
          />
        </Field>{" "}
      </DialogBody>{" "}
      <EstimateActionError message={actionError} />
      <DialogFooter className="max-md:portrait:pb-[140px] max-md:!grid max-md:grid-cols-2 max-md:[&>button]:px-2">
        {" "}
        <Button variant="ghost" onClick={onClose} disabled={sending}>
          Cancel
        </Button>{" "}
        <Button
          variant="primary"
          onClick={handleSend}
          disabled={sending || !message.trim()}
        >
          {sending ? "Sending…" : "Send Follow-Up SMS"}
        </Button>{" "}
      </DialogFooter>{" "}
    </Dialog>
  );
}

// `reasonOnly` (the call list's "Pick reason"): the same reasons and fields, but it PATCHes
// only { disposition, competitorName, competitorPrice, dispositionNote } with no status, so an
// expired offer keeps its status and gains the staff loss reason.
export function reasonOnlyPayload(fields) {
  // eslint-disable-next-line no-unused-vars -- status and the legacy label stay out of a reason pick
  const { status, declineReason, ...rest } = declinePayload(fields);
  return rest;
}

export function DeclineModalV2({ estimate, onClose, onSaved, reasonOnly = false }) {
  const [reason, setReason] = useState("");
  const [competitorName, setCompetitorName] = useState("");
  const [competitorPrice, setCompetitorPrice] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState("");
  const inFlightRef = useRef(false);
  // "Other" needs its note — the server 400s a blank one.
  const incomplete = !reason || (reason === "declined_other" && !note.trim());

  const handleSave = async () => {
    if (inFlightRef.current || incomplete) return;
    inFlightRef.current = true;
    setActionError("");
    setSaving(true);
    try {
      await adminFetch(`/admin/estimates/${estimate.id}`, {
        method: "PATCH",
        body: JSON.stringify(
          (reasonOnly ? reasonOnlyPayload : declinePayload)({ reason, competitorName, competitorPrice, note }),
        ),
      });
      onSaved();
    } catch (err) {
      setActionError("Could not save the reason: " + err.message);
    } finally {
      inFlightRef.current = false;
      setSaving(false);
    }
  };

  const handleClose = () => {
    if (!inFlightRef.current) onClose();
  };

  return (
    <Dialog open onClose={handleClose} size="sm">
      {" "}
      <DialogHeader className="[overflow-wrap:anywhere]">
        {" "}
        <DialogTitle>{reasonOnly ? "Pick reason" : "Mark as lost"}</DialogTitle>{" "}
        <div className="text-ui-body text-ink-secondary mt-0.5">
          {estimate.customerName}
          {estimate.address ? ` — ${estimate.address.split(",")[0]}` : ""}
        </div>{" "}
      </DialogHeader>{" "}
      <DialogBody>
        {" "}
        <div className="text-ui-body font-medium text-ink-secondary mb-2">
          Reason
        </div>{" "}
        <div className="flex flex-col gap-1.5">
          {DECLINE_REASONS.map((r) => {
            const selected = reason === r.code;
            return (
              <React.Fragment key={r.code}>
                <label
                  className={cn(
                    "flex min-h-11 items-center gap-2 px-3 py-2 rounded-sm cursor-pointer",
                    "text-ui-body border-hairline transition-colors",
                    selected
                      ? "bg-[var(--waves-ice)] border-[var(--waves-ocean)] text-[var(--waves-navy)]"
                      : "bg-white border-zinc-300 text-ink-secondary hover:bg-zinc-50",
                  )}
                >
                  {" "}
                  <Radio
                    type="radio"
                    name="declineReason"
                    checked={selected}
                    onChange={() => setReason(r.code)}
                  />{" "}
                  {r.label}
                </label>
                {selected && r.fields === "competitor" && (
                  <div className="grid grid-cols-2 gap-2 ml-6 mb-1">
                    <Input
                      value={competitorName}
                      onChange={(ev) => setCompetitorName(ev.target.value)}
                      placeholder="Competitor"
                      aria-label="Competitor"
                    />
                    <Input
                      value={competitorPrice}
                      onChange={(ev) => setCompetitorPrice(ev.target.value)}
                      placeholder="Their price ($)"
                      aria-label="Competitor price"
                      inputMode="decimal"
                    />
                  </div>
                )}
                {selected && r.fields === "note" && (
                  <Input
                    value={note}
                    onChange={(ev) => setNote(ev.target.value)}
                    placeholder="What happened?"
                    aria-label="Decline note"
                    className="ml-6 mb-1"
                  />
                )}
              </React.Fragment>
            );
          })}
        </div>{" "}
      </DialogBody>{" "}
      <EstimateActionError message={actionError} />
      <DialogFooter className="max-md:portrait:pb-[140px] max-md:!grid max-md:grid-cols-2 max-md:[&>button]:px-2">
        {" "}
        <Button variant="ghost" onClick={onClose} disabled={saving}>
          Cancel
        </Button>{" "}
        <Button
          variant="primary"
          onClick={handleSave}
          disabled={saving || incomplete}
        >
          {saving ? "Saving…" : reasonOnly ? "Save reason" : "Mark as Lost"}
        </Button>{" "}
      </DialogFooter>{" "}
    </Dialog>
  );
}

// Extend modal — pushes expires_at forward by a preset window and sends the
// customer a heads-up SMS in Waves voice. Default 7d; 14/30/90 are the other
// presets; custom value is a free-text input (1-180 days).
const EXTEND_PRESETS = [7, 14, 30, 90];

function previewExpiry(currentExpiresAt, days) {
  const now = new Date();
  const cur = currentExpiresAt ? new Date(currentExpiresAt) : now;
  const anchor = cur > now ? cur : now;
  const next = new Date(anchor.getTime() + days * 86400000);
  return next.toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "America/New_York",
  });
}

export function ExtendEstimateModalV2({ estimate, onClose, onExtended }) {
  const [days, setDays] = useState(7);
  const [customDays, setCustomDays] = useState("");
  const [silent, setSilent] = useState(false);
  const [sending, setSending] = useState(false);
  const [actionError, setActionError] = useState("");
  const inFlightRef = useRef(false);

  const effectiveDays =
    days === "custom" ? Number.parseInt(customDays, 10) || 0 : days;
  const valid = effectiveDays >= 1 && effectiveDays <= 180;
  const hasPhone = !!estimate.customerPhone;

  const handleExtend = async () => {
    if (inFlightRef.current || !valid) return;
    inFlightRef.current = true;
    setActionError("");
    setSending(true);
    try {
      const result = await adminFetch(
        `/admin/estimates/${estimate.id}/extend`,
        {
          method: "POST",
          body: JSON.stringify({ days: effectiveDays, silent }),
        },
      );
      onExtended?.(result);
    } catch (err) {
      setActionError("Could not extend the estimate: " + err.message);
    } finally {
      inFlightRef.current = false;
      setSending(false);
    }
  };

  const handleClose = () => {
    if (!inFlightRef.current) onClose();
  };

  return (
    <Dialog open onClose={handleClose} size="md">
      {" "}
      <DialogHeader className="[overflow-wrap:anywhere]">
        {" "}
        <DialogTitle>Extend estimate</DialogTitle>{" "}
        <div className="text-ui-body text-ink-secondary mt-0.5">
          {estimate.customerName}
          {estimate.address ? ` — ${estimate.address.split(",")[0]}` : ""}
        </div>{" "}
        {estimate.expiresAt && (
          <div className="text-ui-body text-ink-tertiary mt-0.5">
            Current expiry:{" "}
            {new Date(estimate.expiresAt).toLocaleDateString("en-US", {
              weekday: "short",
              month: "short",
              day: "numeric",
              year: "numeric",
              timeZone: "America/New_York",
            })}
          </div>
        )}{" "}
      </DialogHeader>{" "}
      <DialogBody>
        {" "}
        <div className="text-ui-body font-medium text-ink-secondary mb-2">
          Add time
        </div>{" "}
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 mb-3 [&>button]:px-2">
          {EXTEND_PRESETS.map((d) => {
            const selected = days === d;
            return (
              <Button
                key={d}
                className="aria-pressed:!bg-[var(--waves-ice)]"
                aria-pressed={selected}
                onClick={() => setDays(d)}
              >
                +{d} days
              </Button>
            );
          })}{" "}
          <Button
            className="aria-pressed:!bg-[var(--waves-ice)]"
            aria-pressed={days === "custom"}
            onClick={() => setDays("custom")}
          >
            Custom
          </Button>{" "}
        </div>
        {days === "custom" && (
          <div className="mb-3">
            <Input
              type="number"
              min={1}
              max={180}
              inputMode="numeric"
              value={customDays}
              onChange={(ev) => setCustomDays(ev.target.value)}
              placeholder="Days (1–180)"
              aria-label="Custom days to extend"
            />
          </div>
        )}
        {valid && (
          <div className="text-ui-body text-ink-secondary mb-3">
            New expiry:{" "}
            <span className="text-zinc-900 font-medium">
              {previewExpiry(estimate.expiresAt, effectiveDays)}
            </span>
          </div>
        )}{" "}
        <label className="flex items-start gap-2 text-ui-body text-ink-secondary cursor-pointer">
          {" "}
          <Checkbox
            checked={silent}
            onChange={(ev) => setSilent(ev.target.checked)}
            className="mt-1"
          />{" "}
          <span>
            Skip the customer SMS (just extend silently — Waves voice text is
            sent by default
            {hasPhone
              ? ""
              : "; no phone on file so this would be skipped anyway"}
            ).
          </span>{" "}
        </label>{" "}
      </DialogBody>{" "}
      <EstimateActionError message={actionError} />
      <DialogFooter className="max-md:portrait:pb-[140px] max-md:!grid max-md:grid-cols-2 max-md:[&>button]:px-2">
        {" "}
        <Button variant="ghost" onClick={onClose} disabled={sending}>
          Cancel
        </Button>{" "}
        <Button
          variant="primary"
          onClick={handleExtend}
          disabled={sending || !valid}
        >
          {sending
            ? "Extending…"
            : silent || !hasPhone
              ? `Extend +${effectiveDays}d`
              : `Extend +${effectiveDays}d & text`}
        </Button>{" "}
      </DialogFooter>{" "}
    </Dialog>
  );
}
