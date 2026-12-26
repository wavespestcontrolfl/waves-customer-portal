import { createContext, useContext } from 'react';

// Field dialogs portal onto <body>, outside .tech-field. The
// stop menu's tools (StopMenu) provide 'tech-field-portal' here, and
// each field portal root adds it, so the admin font override (index.css)
// skips exactly those roots — never an admin portal such as the
// notification panel, and never the same dialog opened from an admin page
// (Codex #5573 r12).
export const FieldPortalClassContext = createContext('');

export function useFieldPortalClass() {
  return useContext(FieldPortalClassContext);
}

// Positive opt-in for portaled Complete Service overlays opened inside Waves
// Admin V2 (`AdminLayoutV2` provides 'admin-shell-v2'). Standalone tests keep
// the '' default.
export const AdminPortalShellContext = createContext('');

export function useAdminPortalShellClass() {
  return useContext(AdminPortalShellContext);
}

// Shared across FastCompleteFrame, TechServicePhotosModal, and TechPhotoMarksModal:
// combines the portal shell classes and inspection-mode dark surface attributes.
export function useTechSurfacePortal(darkSurface = false) {
  const fieldClass = useContext(FieldPortalClassContext);
  const adminClass = useContext(AdminPortalShellContext);
  return {
    portalClasses: [darkSurface && 'tech-visit-surface--dark', adminClass, fieldClass],
    inspectionAttr: darkSurface ? 'true' : undefined,
  };
}
