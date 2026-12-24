import * as RouterDom from "react-router-dom";
import { getAdminUser } from "../lib/adminAuth";

// Server-verified staff role handed down by AdminLayoutV2 (`user.role`) or
// TechFieldShell (`techRole`) via Outlet context — never trusting a spoofed
// localStorage role when the shell has verified the session. Falls back to the
// cached user ONLY when rendered outside the shell (e.g. isolated unit tests).
export function useStaffContext() {
  let context = null;
  try {
    if (typeof RouterDom.useOutletContext === "function") {
      context = RouterDom.useOutletContext();
    }
  } catch {
    context = null;
  }
  return context;
}

// The verified profile either shell hands down: AdminLayoutV2 as `user`, TechFieldShell as `staffProfile`. Null
// outside both shells, where the saved copy counts.
export function staffProfileFrom(context) {
  const verified = [context?.user, context?.staffProfile].find((profile) => profile?.role);
  return verified || (context?.techRole ? { role: context.techRole } : null);
}

// An admin, or a technician whose "Can use office messages" switch is on (owner 2026-12-22). The server sends
// canUseOfficeMessages only then, and checks every request itself (server/services/tech-messages.js).
export const usesOfficeMessages = (user) => user?.role === "admin" || user?.canUseOfficeMessages === true;

export function useStaffRole() {
  const context = useStaffContext();
  const verified = context?.user?.role || context?.techRole || null;
  if (verified) return verified;
  return getAdminUser()?.role || null;
}

// An admin, or a technician whose "Can handle billing" switch is on (the server
// sends canManageBilling only then, and checks every billing request itself).
export function useCanHandleBilling() {
  const user = staffProfileFrom(useStaffContext()) || getAdminUser();
  return user?.role === "admin" || user?.canManageBilling === true;
}

export function useIsStaffAdmin() {
  return useStaffRole() === "admin";
}
