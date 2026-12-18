import React, { useEffect, useState } from "react";
import { adminFetch } from "../../utils/admin-fetch";
import { Button } from "../ui/Button";
import { Badge } from "../ui/Badge";

const sendButtonLabel = (sentOk, sending) => (sentOk ? "Heads-up sent" : sending ? "Sending…" : "Send heads-up text");
const fallbackHint = (canSendSms) => (
  canSendSms
    ? "Partner heads-up texts are off in Settings ▸ Link Library."
    : "In-app partner texting is off — copy to text from your phone."
);

const previewText = (partner) => (
  partner.headsUpPreview
  || `Waves just shared your ${(partner.trade || "service").toLowerCase()} contact info with a homeowner who asked. They may reach out directly.`
);

/** Post-send bar for optional zero-PII partner heads-up SMS (Copy fallback when dark). */
export default function PartnerHeadsUpBar({ partner, canSendSms = false, onDismiss }) {
  const [sending, setSending] = useState(false);
  const [copied, setCopied] = useState(false);
  const [status, setStatus] = useState(null);
  const [fallbackKey] = useState(() => `ref-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);

  useEffect(() => { setStatus(null); setCopied(false); }, [partner?.partnerId, partner?.referralNonce]);
  if (!partner) return null;

  const canSendNow = Boolean(canSendSms && partner.notifySmsEnabled);
  const preview = previewText(partner);
  const idempotencyKey = String(partner.referralNonce || fallbackKey);

  const handleSend = async () => {
    if (sending || !canSendNow) return;
    setSending(true);
    setStatus(null);
    try {
      await adminFetch(`/admin/communications/referral-partners/${partner.partnerId}/notify`, {
        method: "POST",
        body: JSON.stringify({ idempotencyKey }),
      });
      setStatus({ ok: true, text: `Heads-up text sent to ${partner.businessName}.` });
    } catch (err) {
      setStatus({ ok: false, text: err.message || "Could not send heads-up text." });
    } finally {
      setSending(false);
    }
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard?.writeText(preview);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setStatus({ ok: false, text: "Copy failed — select the text above." });
    }
  };

  return (
    <div className="mt-3 rounded-sm border-hairline border-zinc-300 bg-zinc-50 p-3 space-y-2" role="region" aria-label={`Notify ${partner.businessName}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span className="text-ui-body font-medium text-zinc-900">Let {partner.businessName} know?</span>
          <Badge tone="neutral">{partner.phone}</Badge>
        </div>
        <Button variant="ghost" onClick={onDismiss} className="px-2">Dismiss</Button>
      </div>
      <p className="text-ui-caption text-ink-secondary leading-normal break-words">&ldquo;{preview}&rdquo;</p>
      <div className="flex flex-wrap items-center gap-2">
        {canSendNow ? (
          <Button variant="primary" loading={sending} disabled={sending || status?.ok === true} onClick={handleSend}>
            {sendButtonLabel(status?.ok === true, sending)}
          </Button>
        ) : (
          <>
            <Button variant="secondary" onClick={handleCopy}>{copied ? "Copied" : "Copy heads-up text"}</Button>
            <span className="text-ui-caption text-ink-secondary">{fallbackHint(canSendSms)}</span>
          </>
        )}
      </div>
      {status && <div className={status.ok ? "text-ui-caption text-zinc-900" : "text-ui-caption text-alert-fg"}>{status.text}</div>}
    </div>
  );
}
