import * as RouterDom from "react-router-dom";
import { getAdminUser } from "../lib/adminAuth";

// Server-verified staff role handed down by AdminLayoutV2 (`user.role`) or
// TechFieldShell (`techRole`) via Outlet context — never trusting a spoofed
// localStorage role when the shell has verified the session. Falls back to the
// cached user ONLY when rendered outside the shell (e.g. isolated unit tests).
function useStaffContext() {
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

export function useStaffRole() {
  const context = useStaffContext();
  const verified = context?.user?.role || context?.techRole || null;
  if (verified) return verified;
  return getAdminUser()?.role || null;
}

// An admin, or a technician whose "Can handle billing" switch is on (the server
// sends canManageBilling only then, and checks every billing request itself).
export function useCanHandleBilling() {
  const context = useStaffContext();
  // AdminLayoutV2 hands down `user`, TechFieldShell `staffProfile`; the saved copy counts only outside both shells.
  const verified = [context?.user, context?.staffProfile].find((profile) => profile?.role);
  const user = verified || (context?.techRole ? { role: context.techRole } : getAdminUser());
  return user?.role === "admin" || user?.canManageBilling === true;
}

export function useIsStaffAdmin() {
  return useStaffRole() === "admin";
}
