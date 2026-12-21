// admin-ui-standard: v1
// Click-to-call button that routes through Waves' bridge: the server
// rings Adam's phone first, then connects to the customer once Adam
// presses 1. Use anywhere you'd otherwise render `<a href="tel:...">`.
// Renders as an inline <button>styled like a link by default so the
// caller can pass className / style to match the surrounding text.

import { useEffect, useMemo } from "react";
import { createRoot } from "react-dom/client";
import { useAdminDialogs } from "../../hooks/useAdminDialogs";
import { useCanAccessCalls } from "../../hooks/useStaffCallAccess";

const API_BASE = import.meta.env.VITE_API_URL || "/api";
const DEFAULT_FROM = "+19412975749";

// customerIdHint: the customer this number belongs to, when the caller knows
// it. The server links the call to them (and presents their home line under
// GATE_HOME_LINE) only if the dialed number is one of their known numbers;
// otherwise the call proceeds unlinked — a stale number is never refused.
function buildCallBridgePayload(phone, fromNumber, customerIdHint, onSiteVisitId) {
  return JSON.stringify({
    to: phone,
    fromNumber: fromNumber || DEFAULT_FROM,
    ...(customerIdHint ? { customerIdHint } : {}),
    ...(onSiteVisitId ? { onSiteVisitId } : {}),
  });
}

// Quick actions also start calls from menus that close before the question
// opens. Give those callers a short-lived host independent of the menu.
function CallQuestion({ message, options, resolve }) {
  const { ask, dialog } = useAdminDialogs();
  useEffect(() => { void ask(message, options).then(resolve); }, [ask, message, options, resolve]);
  return dialog;
}

async function showCallQuestion(message, options) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    return await new Promise((resolve) => {
      root.render(<CallQuestion message={message} options={options} resolve={resolve} />);
    });
  } finally {
    root.unmount();
    host.remove();
  }
}

let calling = false;
export function callViaBridge(phone, customerName = "", fromNumber = DEFAULT_FROM, customerIdHint = null, onSiteVisitId) {
  return requestCall({ phone, customerName, fromNumber, customerIdHint, onSiteVisitId }, showCallQuestion);
}

async function requestCall({ phone, customerName, fromNumber, customerIdHint, onSiteVisitId }, ask) {
  if (!phone || calling) return;
  const href = window.location.href;
  const token = localStorage.getItem("waves_admin_token");
  const who = (customerName || "").trim() || "this number";
  const confirmMsg = `Call ${who} at ${phone}?\n\nWaves will call your phone first — press 1 to connect.`;
  calling = true;
  try {
    if (!(await ask(confirmMsg, { confirmLabel: "Call" }))) return;
    if (href !== window.location.href || token !== localStorage.getItem("waves_admin_token")) return;
    const r = await fetch(`${API_BASE}/admin/communications/call`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: buildCallBridgePayload(phone, fromNumber, customerIdHint, onSiteVisitId),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data.success) {
      throw new Error(data?.error || `HTTP ${r.status}`);
    }
  } catch (err) {
    await showCallQuestion("Call failed: " + err.message, { confirmLabel: "OK", cancelLabel: null });
  } finally {
    calling = false;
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
        void requestCall(target, ask);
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
