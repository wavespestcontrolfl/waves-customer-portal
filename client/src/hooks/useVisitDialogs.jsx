// admin-ui-standard: v1
import { UiSurface } from "../components/ui/UiSurface";
import { useAdminDialogs } from "./useAdminDialogs";

// The Schedule page uses the legacy palette. Only its dialogs need touch controls.
export function useVisitDialogs(visitId) {
  const { ask, inform, dialog } = useAdminDialogs(visitId);
  return { ask, inform, dialog: dialog && <UiSurface density="touch">{dialog}</UiSurface> };
}
