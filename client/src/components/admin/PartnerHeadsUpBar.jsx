// admin-ui-standard: v1
import React, { useEffect, useRef, useState } from "react";
import { adminFetch } from "../../utils/admin-fetch";
import { staticLinkPresent } from "../../lib/composerLinks";
import { Button } from "../ui/Button";
import { Badge } from "../ui/Badge";

export function usePartnerReferralHeadsUp(customer, activeThread) {
  const [inserted, setInserted] = useState(null);
  const [pending, setPending] = useState(null);
  const scopeKey = customer?.id ? `c:${customer.id}` : String(activeThread?.contactPhone || "").replace(/\D/g, "").slice(-10);

  useEffect(() => { setInserted(null); setPending(null); }, [scopeKey]);

  const trackInsert = (link) => { if (link?.category === "partners") setInserted(link); };
  const recordAcceptedSend = (msgBody, sent) => {
    const matched = inserted && staticLinkPresent(msgBody, inserted) ? inserted : null;
    const nonce = String(sent?.providerMessageId || sent?.message?.id || `ref-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
    setPending(matched ? { ...matched, referralNonce: nonce } : null);
    setInserted(null);
  };
  const dismiss = () => setPending(null);
  return { pending, trackInsert, recordAcceptedSend, dismiss };
}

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

const allowHeadsUpSms = (canSendSms, isAdmin, gateLive) => Boolean(canSendSms && isAdmin && gateLive);
const statusToneClass = (ok) => (ok ? "text-ui-caption text-zinc-900" : "text-ui-caption text-alert-fg");
const copyButtonLabel = (copied) => (copied ? "Copied" : "Copy heads-up text");

function PartnerHeadsUpBarInner({ partner, canSendSms = false, isAdmin = true, gateLive = true, onDismiss }) {
  const [sending, setSending] = useState(false);
  const [copied, setCopied] = useState(false);
  const [status, setStatus] = useState(null);
  const [fallbackKey] = useState(() => `ref-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
  const mountedRef = useRef(true);
  const copyTimerRef = useRef(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimeout(copyTimerRef.current);
    };
  }, []);

  const setIfMounted = (fn) => { if (mountedRef.current) fn(); };
  const allowSms = allowHeadsUpSms(canSendSms, isAdmin, gateLive);
  const canSendNow = Boolean(allowSms && partner.notifySmsEnabled);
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
      setIfMounted(() => setStatus({ ok: true, text: `Heads-up text sent to ${partner.businessName}.` }));
    } catch (err) {
      setIfMounted(() => setStatus({ ok: false, text: err.message || "Could not send heads-up text." }));
    } finally {
      setIfMounted(() => setSending(false));
    }
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard?.writeText(preview);
      setIfMounted(() => {
        setCopied(true);
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => setIfMounted(() => setCopied(false)), 2000);
      });
    } catch {
      setIfMounted(() => setStatus({ ok: false, text: "Copy failed — select the text above." }));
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
            <Button variant="primary" onClick={handleCopy}>{copyButtonLabel(copied)}</Button>
            <span className="text-ui-caption text-ink-secondary">{fallbackHint(allowSms)}</span>
          </>
        )}
      </div>
      {status && <div className={statusToneClass(status.ok)}>{status.text}</div>}
    </div>
  );
}

/** Post-send bar for optional zero-PII partner heads-up SMS (Copy fallback when dark). */
export default function PartnerHeadsUpBar(props) {
  if (!props.partner) return null;
  const barKey = `${props.partner.partnerId}:${props.partner.referralNonce ?? "default"}`;
  return <PartnerHeadsUpBarInner key={barKey} {...props} />;
}
