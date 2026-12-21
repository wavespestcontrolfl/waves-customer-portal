// admin-ui-standard: v1
import { useEffect, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { UiSurface } from "../ui/UiSurface";
import { useAdminDialogs } from "../../hooks/useAdminDialogs";
import { getAdminAuthToken, getAdminUser, isSameStaffSessionRenewal, subscribeAdminTokenRefresh } from "../../lib/adminAuth";

// Only one bridge call can be pending. Its key is cleared on approval.
export const bridgeCall = { current: null };
export function useProfileCallApproval(data, customerId, isAdmin, loading) {
  const { id, phone, firstName, lastName } = data?.customer || {};
  useLayoutEffect(() => () => {
    const call = bridgeCall.current;
    if (call?.key && call.phone === phone && call.customerIdHint === id) call.controller.abort();
  }, [id, phone, firstName, lastName, customerId, isAdmin, loading]);
}

// A menu can disappear while its question is open. Its original staff shell
// and account must still own the question, even after a silent token refresh.
export function captureDialogSession() {
  const shell = document.querySelector(".admin-shell-v2");
  const token = getAdminAuthToken();
  const user = getAdminUser();
  return () => {
    if (shell && !shell.isConnected) return false;
    const live = getAdminAuthToken();
    return token === live || isSameStaffSessionRenewal(token, live, user);
  };
}

function watchSession(current, resolve, signal) {
  const dismiss = () => resolve(false);
  const href = window.location.href;
  const check = () => { if (!current() || window.location.href !== href) dismiss(); };
  signal?.addEventListener("abort", dismiss);
  const observer = new MutationObserver(check);
  observer.observe(document.body, { childList: true, subtree: true });
  const unsubscribe = subscribeAdminTokenRefresh(check);
  window.addEventListener("storage", check);
  window.addEventListener("pagehide", dismiss);
  window.addEventListener("popstate", check);
  window.addEventListener("hashchange", check);
  window.navigation?.addEventListener("currententrychange", check);
  return () => {
    signal?.removeEventListener("abort", dismiss);
    observer.disconnect();
    unsubscribe();
    window.removeEventListener("storage", check);
    window.removeEventListener("pagehide", dismiss);
    window.removeEventListener("popstate", check);
    window.removeEventListener("hashchange", check);
    window.navigation?.removeEventListener("currententrychange", check);
  };
}

// Quick actions can outlive their menu. Give those dialogs a temporary host
// and remove it as soon as the user answers or dismisses the question.
function AdminQuestion({ message, options, resolve }) {
  const { ask, dialog } = useAdminDialogs();
  useEffect(() => { void ask(message, options).then(resolve); }, [ask, message, options, resolve]);
  return <UiSurface density="touch">{dialog}</UiSurface>;
}

export async function showAdminDialog(message, options, signal) {
  const current = captureDialogSession();
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  let stop;
  try {
    return await new Promise((resolve) => {
      stop = watchSession(current, resolve, signal);
      root.render(<AdminQuestion message={message} options={options} resolve={resolve} />);
    });
  } finally {
    stop?.();
    root.unmount();
    host.remove();
  }
}
