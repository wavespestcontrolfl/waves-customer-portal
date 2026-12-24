import { staffProfileFrom, useStaffContext, usesOfficeMessages } from "./useStaffRole";

// Customer calls are for the office, and for a technician whose Can use office
// messages switch is on (owner 2026-12-22). Any other technician login gets no
// Calls tab, no call audio or transcript, and no "Open call" link. The server
// enforces it; this only keeps a technician from being shown controls that can
// only 403.
//
// The profile is the SERVER-returned one the shell hands down through its
// Outlet context: the admin shell as `user`, the Today workspace
// (TechFieldShell) as `staffProfile` with the role also in `techRole`. Outside
// the shell (a unit test) it is unknown and this returns true: callers that
// always render for a technician pass their own explicit flag instead.
export function useCanAccessCalls() {
  const profile = staffProfileFrom(useStaffContext());
  return !profile || usesOfficeMessages(profile);
}

// A technician login, whatever its switches say: lead and estimate records, the
// call review queue and call routing stay with an admin. Unknown reads as false.
export function useIsTechnicianLogin() {
  const profile = staffProfileFrom(useStaffContext());
  return Boolean(profile) && profile.role !== "admin";
}
