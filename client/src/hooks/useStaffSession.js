import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { applyFieldView } from "../lib/fieldViewRole";
import { useLocation, useNavigate } from "react-router-dom";
import {
  clearStaffDeviceData,
  getAdminAuthToken,
  handleExpiredStaffToken,
  isSameStaffSessionRenewal,
  isTokenExpiredJwt,
  loadStaffOfflinePass,
  notifyAdminTokenRefreshed,
  refreshAdminSession,
  rememberPendingSignOut,
  saveStaffOfflinePass,
  subscribeAdminTokenRefresh,
  tokenExpiresWithin,
} from "../lib/adminAuth";
import { isFieldPath, isOfflineCorePath } from "../lib/adminBookmarkMeta";
import { installStaffSessionGuard } from "../lib/staffSessionGuard";
import { adminFetch, adminLoginUrl } from "../utils/admin-fetch";
import { signInReturnLocation } from "../lib/fieldView";
import { refetchFlags } from "./useFeatureFlag";

// Bound on the staff check so a dead zone cannot hold the field workspace on
// "Verifying staff access" forever (field paths only; see the verify effect).
export const AUTH_CHECK_TIMEOUT_MS = 15000;

const SESSION_KEYS = ["waves_admin_token", "adminToken", "waves_admin_user"];

const sameOrNew = (known, next) => (JSON.stringify(known) === JSON.stringify(next) ? known : next);

// The admin shell's staff-session state machine: verifies the stored token
// against /admin/auth/me, and decides which pages the verified (or offline)
// session may open. `status` is checking | ready | error; `offline` is true
// while the shell stands on the offline pass alone (no server answer), which
// is the field workspace's readiness only (Codex #5573 r8). Every transition
// is a patch on that one state, and every way a session ends (401, forced
// password reset, a staff API call answered 401) goes through endSession.
export default function useStaffSession() {
  const navigate = useNavigate();
  const location = useLocation();
  const [session, setSession] = useState({ user: null, status: "checking", offline: false });
  // Bumped to rerun the check: another tab signed in (the old login's answer
  // must not apply), or the token was renewed.
  const [verifyRun, setVerifyRun] = useState(0);
  const locationRef = useRef(location);
  locationRef.current = location;
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const verifiedTokenRef = useRef(null);
  const onField = isFieldPath(location.pathname);
  const onOfflineCore = isOfflineCorePath(location.pathname);

  const verifiedOpen = () => sessionRef.current.status === "ready" && !sessionRef.current.offline;
  const patch = (next) => setSession((current) => ({ ...current, ...next }));
  const restart = (next) => { patch(next); setVerifyRun((n) => n + 1); };
  // Token, stored profile, saved route and pass go; `to` is where the person
  // lands (sign-in, or the reset flow with its `state`). Release device data
  // (including iOS push unregistration) BEFORE deleting the token.
  const endSession = (to, state) => {
    verifiedTokenRef.current = null;
    rememberPendingSignOut(); clearStaffDeviceData();
    SESSION_KEYS.forEach((key) => localStorage.removeItem(key));
    patch({ user: null, status: "checking" });
    refetchFlags().catch(() => {});
    navigate(to, { replace: true, state });
  };

  // A page move keeps a verified session's page open while the check below runs
  // again behind it. Any other session waits for that check: one that failed,
  // or an offline pass, which opens Offline Core routes only (Codex #5573 r8).
  useEffect(() => {
    setSession((current) => {
      const open = current.status === "ready" && (onOfflineCore || !current.offline);
      return open || current.status === "checking" ? current : { user: null, status: "checking", offline: false };
    });
  }, [location.pathname]);

  // Runs at mount and on every page move, so a login switched off, or given
  // another role, is noticed at the next page.
  useEffect(() => {
    const token = getAdminAuthToken();
    if (!token) {
      navigate(adminLoginUrl(signInReturnLocation(location)), { replace: true });
      return undefined;
    }
    // Offline Core routes (Schedule, Quotes, Menu) must open
    // with no signal from the same-day 12h offline pass a verified check left
    // for THIS token. Every other admin page keeps the plain online-only check.
    const offlineAllowed = onOfflineCore;
    let cancelled = false;
    const abort = offlineAllowed && typeof AbortController === "function" ? new AbortController() : null;
    const timer = abort && setTimeout(() => abort.abort(), AUTH_CHECK_TIMEOUT_MS);
    // An answer for a token that is no longer the stored one (another tab
    // signed in) is dropped and the check reruns for the new login.
    const superseded = () => {
      if (cancelled) return true;
      if (getAdminAuthToken() === token) return false;
      setVerifyRun((n) => n + 1);
      return true;
    };
    // Only a failure to REACH the server (or to read a 2xx body) may open from
    // the offline pass: adminFetch throws those with no HTTP status. A server
    // answer of any kind carries a status (or is a profile we reject below).
    // Every path handles the 401 below, after the token check, so an old
    // login's late 401 never sends a newer login (another tab) to the sign-in
    // page (pre-push P1; Codex #5573 r14 for non-field pages).
    const onVerifyError = (err) => {
      if (superseded()) return;
      if (err?.status === 401) {
        endSession(adminLoginUrl(signInReturnLocation(location)));
        return;
      }
      // No verdict (no signal, a server restart) leaves a verified session open
      // on its page. The API still checks every request.
      if (verifiedOpen() && err?.status !== 403 && !isTokenExpiredJwt(token)) return;
      // Judged on the path NOW: navigating off Offline Core routes while the
      // check was pending must not open an online-only admin page from the pass.
      const stored = offlineAllowed && isOfflineCorePath(locationRef.current.pathname) && err?.status === undefined
        ? loadStaffOfflinePass(token)
        : null;
      patch(stored ? { user: applyFieldView(stored), offline: true, status: "ready" } : { status: "error" });
    };

    if (isTokenExpiredJwt(token)) {
      refreshAdminSession(token, { signal: abort?.signal })
        .then((refreshed) => {
          if (superseded()) return;
          if (refreshed?.token && refreshed.token !== token) {
            refetchFlags().catch(() => {});
            setVerifyRun((n) => n + 1);
            return;
          }
          endSession(adminLoginUrl(signInReturnLocation(location)));
        })
        .catch(onVerifyError)
        .finally(() => clearTimeout(timer));
    } else {
      adminFetch("/admin/auth/me", { redirectOn401: false, ...(abort ? { signal: abort.signal } : {}) })
        .then((profile) => {
          if (superseded()) return;
          if (!profile) {
            patch({ status: "error" });
            return;
          }
          if (profile.mustChangePassword) {
            // The field workspace keeps the retired /tech shell's flow: the
            // verified session goes to the signed-in change-password page, which
            // adminAuthenticate permits for a rotation (Codex #5573 r11).
            // The token stays for that flow, but the offline pass and route
            // snapshot go: a reopen with no signal before the rotation must not
            // unlock Today from a pass that predates it (Codex #5573 r22).
            // A two-step session (GATE_ADMIN_MFA; /me only answers an enrolled
            // account's session that passed the code) also keeps its token for
            // the signed-in change page: the email reset would revoke it and,
            // after the last recovery code, leave no way back in.
            if (isFieldPath(locationRef.current.pathname) || profile.twoStep?.enabled) {
              clearStaffDeviceData();
              navigate("/admin/change-password", { replace: true });
            } else endSession("/admin/forgot-password", { email: profile.email, resetRequired: true });
            return;
          }
          if (profile.twoStep?.enrollmentRequired) {
            // GATE_ADMIN_MFA_ENFORCE: the server answers only /me and the setup
            // routes until an authenticator is set up. The token stays for that
            // page; the offline pass goes so Today cannot open around it.
            clearStaffDeviceData();
            navigate("/admin/two-step", { replace: true });
            return;
          }
          verifiedTokenRef.current = token;
          // An unchanged profile keeps its object: the page on screen sees no new user.
          patch({ user: sameOrNew(sessionRef.current.user, applyFieldView(profile)), offline: false, status: "ready" });
          // A failed cache write must not leave a stale copy behind.
          try {
            localStorage.setItem("waves_admin_user", JSON.stringify(profile));
          } catch {
            try { localStorage.removeItem("waves_admin_user"); } catch { /* storage unavailable */ }
          }
          // Every verified check refreshes the pass, so a later offline reopen
          // of the field workspace has one.
          saveStaffOfflinePass(token, profile);
        })
        .catch(onVerifyError)
        .finally(() => clearTimeout(timer));
    }
    return () => {
      cancelled = true;
      clearTimeout(timer);
      // A superseded field check must not linger in a dead zone.
      abort?.abort();
    };
  }, [navigate, verifyRun, location.pathname]);

  // Keep verifiedTokenRef synced with same-tab silent refreshes so a later
  // cross-tab renewal still recognizes the exact same active session.
  useEffect(() => subscribeAdminTokenRefresh((nextToken) => {
    if (verifiedTokenRef.current && nextToken) verifiedTokenRef.current = nextToken;
  }), []);

  // The whole shell (it stays mounted across admin pages, so a switch made
  // while on another page must not reach Today later; pre-push P1): another
  // tab signing in or out changes the stored token under this shell. Drop the
  // identity verified for the old token at once (the outlet unmounts while
  // "checking") and verify the new one — EXCEPT when another tab silently
  // renewed the exact same verified session (same staff id, role, credential
  // version, and MFA level), in which case keep the mounted page intact and
  // reauthenticate this tab's sockets with the fresh token.
  useEffect(() => {
    const onStorage = (event) => {
      if (event.key !== null && event.key !== "waves_admin_token") return;
      const nextToken = getAdminAuthToken();
      const currentSession = sessionRef.current;
      if (
        event.key === "waves_admin_token"
        && currentSession.status === "ready"
        && !currentSession.offline
        && nextToken
        && isSameStaffSessionRenewal(verifiedTokenRef.current || event.oldValue, nextToken, currentSession.user)
      ) {
        verifiedTokenRef.current = nextToken;
        notifyAdminTokenRefreshed(nextToken);
        return;
      }
      verifiedTokenRef.current = null;
      restart({ user: null, status: nextToken ? "checking" : "error" });
      refetchFlags().catch(() => {});
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  // GATE_ADMIN_MFA_ENFORCE switched on under an open session answers staff
  // calls 403 MFA_ENROLLMENT_REQUIRED: the token stays for the setup page;
  // the offline pass and saved route go. Both guards below carry it, and only
  // one of them is installed at a time, so their fetch wrappers never stack.
  const toTwoStep = () => {
    clearStaffDeviceData();
    navigate("/admin/two-step", { replace: true });
  };

  // Keep an open session ahead of the 12h access-token window while active so
  // field and office tabs do not hit a surprise expiry after a long idle period.
  useEffect(() => {
    if (session.status !== "ready" || session.offline) return undefined;
    const maybeRefresh = () => {
      const current = getAdminAuthToken();
      if (!current || !tokenExpiresWithin(current, 2 * 60 * 60 * 1000)) return;
      refreshAdminSession(current).catch(() => {});
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") maybeRefresh();
    };
    const interval = setInterval(maybeRefresh, 30 * 60 * 1000);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [session.status, session.offline]);

  // Offline Core routes: a 401 from ANY staff API call for the current token
  // ends the session here and clears all device caches, so an offline reopen
  // cannot unlock from a session the server already refused (Codex #5573 r16).
  useLayoutEffect(() => {
    if (!onOfflineCore) return undefined;
    return installStaffSessionGuard({
      getToken: getAdminAuthToken,
      onRejected: () => endSession(adminLoginUrl(signInReturnLocation(locationRef.current))),
      onEnrollmentRequired: toTwoStep,
      onExpired: handleExpiredStaffToken,
    });
  }, [navigate, onOfflineCore]);

  // Every other admin page: only the enrollment hold.
  useLayoutEffect(() => {
    if (onOfflineCore) return undefined;
    return installStaffSessionGuard({
      getToken: getAdminAuthToken,
      onRejected: () => {},
      onEnrollmentRequired: toTwoStep,
    });
  }, [navigate, onOfflineCore]);

  // On Offline Core routes a ready session needs a verified identity, an id
  // and a role, however it got ready (Codex #5573 r18, r19).
  const fieldIdentityInvalid = onOfflineCore && session.status === "ready" && !(session.user?.id && session.user?.role);
  const authStatus = fieldIdentityInvalid ? "error" : session.status;
  return {
    user: session.user,
    // The verified account id flags are read for (null until verified).
    userId: session.user?.id ?? null,
    authStatus,
    // Whether the address is under the removed Today page, which sends it on to Schedule.
    onField,
    // Whether the page runs under the bounded offline pass.
    onOfflineCore,
    // Off Offline Core routes the offline pass is not ready in this very
    // render, before the re-verify effect runs (pre-push P1).
    sessionReady: authStatus === "ready" && (onOfflineCore || !session.offline),
  };
}
