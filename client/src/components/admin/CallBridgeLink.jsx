// admin-ui-standard: v1
// Click-to-call button that routes through Waves' bridge: the server
// rings Adam's phone first, then connects to the customer once Adam
// presses 1. Use anywhere you'd otherwise render `<a href="tel:...">`.
// Renders as an inline <button>styled like a link by default so the
// caller can pass className / style to match the surrounding text.

import { useLayoutEffect, useMemo } from "react";
import { bridgeCall, captureDialogSession, showAdminDialog } from "./showAdminDialog";
import { useAdminDialogs } from "../../hooks/useAdminDialogs";
import { useCanAccessCalls } from "../../hooks/useStaffCallAccess";
import { isBrowserOffline, offlineBlockMessage } from "../../lib/adminOfflineCore";
import { requestReason } from "../../lib/requestReason";

const API_BASE = import.meta.env.VITE_API_URL || "/api";
const DEFAULT_FROM = "+19412975749";

// customerIdHint: the customer this number belongs to, when the caller knows
// it. The server links the call to them (and presents their home line under
// GATE_HOME_LINE) only if the dialed number is one of their known numbers;
// otherwise the call proceeds unlinked — a stale number is never refused.
function buildCallBridgePayload(phone, fromNumber, customerIdHint, onSiteVisitId, relatedCallId, ownCell) {
  return JSON.stringify({
    to: phone,
    fromNumber: fromNumber || DEFAULT_FROM,
    ...(customerIdHint ? { customerIdHint } : {}),
    ...(onSiteVisitId ? { onSiteVisitId } : {}),
    ...(relatedCallId ? { source: "call-log-callback", relatedCallId } : {}), // the call this one returns
    ...(ownCell ? { ownCell: true } : {}), // never ring the office phone for a login with no cell
  });
}

// A timeout or a provider error can arrive after the phone starts ringing.
export function callFailureMessage({ status, message, rejected } = {}) {
  if (rejected || (status >= 400 && status < 500 && status !== 408 && status !== 429)) {
    return "Call failed: " + requestReason(message, status, "POST");
  }
  return "We could not confirm the call. Check your phone before trying again.";
}

const callKey = (phone, name, line, customerId) => JSON.stringify([phone, name, line, customerId]);

export function LogCallApproval({ phone, name, line, message, expanded, canCall }) {
  const key = expanded && canCall && callKey(phone, name, line, message.linkedCustomerId || message.customerId);
  useLayoutEffect(() => () => {
    if (bridgeCall.current?.key === key) bridgeCall.current.controller.abort();
  }, [key]);
  return null;
}

export async function callViaBridge(phone, customerName, fromNumber, customerIdHint, onSiteVisitId, ask = showAdminDialog, relatedCallId, ownCell) {
  if (!phone || bridgeCall.current) return;
  if (isBrowserOffline()) { await showAdminDialog(offlineBlockMessage("call"), { confirmLabel: "OK", cancelLabel: null }); return; }
  const href = window.location.href;
  const current = captureDialogSession();
  const who = (customerName || "").trim() || "this number";
  const confirmMsg = `Call ${who} at ${phone}?\n\nWaves will call your phone first — press 1 to connect.`;
  const controller = new AbortController();
  let timer;
  const key = ask === showAdminDialog ? callKey(phone, customerName, fromNumber, customerIdHint) : null;
  bridgeCall.current = { key, controller, phone, customerIdHint };
  try {
    if (!(await ask(confirmMsg, { confirmLabel: "Call" }, controller.signal))) return;
    bridgeCall.current.key = null; // Leaving the row cannot cancel an already approved request.
    if (controller.signal.aborted) return;
    if (href !== window.location.href || !current()) return;
    timer = setTimeout(() => controller.abort(), 30_000);
    const failure = await fetch(`${API_BASE}/admin/communications/call`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
        "Content-Type": "application/json",
      },
      body: buildCallBridgePayload(phone, fromNumber, customerIdHint, onSiteVisitId, relatedCallId, ownCell),
    }).then(async (response) => {
      const data = await response.json();
      if (response.ok && data?.success === true) return null;
      return callFailureMessage({
        status: response.status, message: data?.error, rejected: response.ok && data?.success === false,
      });
    }).catch(() => callFailureMessage());
    if (failure && current()) await showAdminDialog(failure, { confirmLabel: "OK", cancelLabel: null });
  } finally {
    clearTimeout(timer);
    bridgeCall.current = null;
  }
}

// Match the legacy tel: <a>visual defaults so drop-in replacements
// don't shift layout or color: transparent bg, no border/padding,
// inherit font + cursor pointer.
const BASE_STYLE = {
  background: "transparent",
  border: "none",
  padding: 0,
  margin: 0,
  font: "inherit",
  color: "inherit",
  textAlign: "inherit",
  cursor: "pointer",
};

export default function CallBridgeLink({
  phone,
  customerName = "",
  fromNumber = DEFAULT_FROM,
  customerIdHint = null,
  onSiteVisitId,
  ownCell,
  className,
  style,
  // Opt-in for callers that fully style the button via className (e.g. a
  // bordered pill). When false (default) BASE_STYLE strips native button
  // chrome so the button renders like the legacy inline tel: link.
  styledButton = false,
  children,
  title,
  stopPropagation = true,
  ...rest
}) {
  // The call bridge is an owner-only route (technician allow-list,
  // 2026-10-02): a technician gets the plain tel: link, as on the visit
  // card, not a control that can only 403.
  const canCall = useCanAccessCalls();
  const target = useMemo(
    () => ({ phone, customerName, fromNumber, customerIdHint, onSiteVisitId, canCall }),
    [phone, customerName, fromNumber, customerIdHint, onSiteVisitId, canCall],
  );
  const { ask, dialog } = useAdminDialogs(target);
  if (!phone) return dialog;
  // Plain, unstyled number: callers pass button classes and labels like
  // "Call", which would leave a dead control-looking pill (codex #5683 r1).
  // A caller's own formatted number is kept; any other label becomes the number.
  if (!canCall) {
    const label = typeof children === "string" && /\d{3}/.test(children) ? children : phone;
    return (
      <>
        {dialog}
        <a href={`tel:${phone}`} onClick={stopPropagation ? (e) => e.stopPropagation() : undefined}>{label}</a>
      </>
    );
  }
  return (
    <button
      type="button"
      onClick={(e) => {
        if (stopPropagation) e.stopPropagation();
        void callViaBridge(phone, customerName, fromNumber, customerIdHint, onSiteVisitId, ask, undefined, ownCell);
      }}
      className={className}
      // Default: apply BASE_STYLE so link-style callers keep the inline-tel:
      // look. styledButton callers control all visuals via className —
      // applying BASE_STYLE there would override the pill chrome (inline styles
      // beat utility classes) and flatten the button.
      style={styledButton ? style : { ...BASE_STYLE, ...(style || {}) }}
      title={
        title || `Call via Waves — rings your phone first, press 1 to connect`
      }
      aria-label={rest["aria-label"] || `Call ${customerName || phone}`}
    >
      {dialog}
      {children ?? phone}
    </button>
  );
}
