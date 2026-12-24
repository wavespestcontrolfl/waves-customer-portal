// admin-ui-standard: v1
import { useEffect, useState } from 'react';
import { staffRoleFromToken } from '../lib/adminAlertRow';

// Alert settings open inside the staff bell, for both roles (owner 2026-12-24). The server scopes them to the login.
const hasAlertSettings = (type) => type === 'admin' && ['admin', 'technician'].includes(staffRoleFromToken());

/**
 * Whether the bell panel shows the alert settings or its list. Closing the panel goes back to the list. Back reads the
 * list and the count again (`reload`): an alert just turned off leaves both. No settings for this login: null.
 */
export default function useBellSettings({ type, open, reload }) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  useEffect(() => { if (!open) setSettingsOpen(false); }, [open]);
  const alertSettings = hasAlertSettings(type) ? {
    open: settingsOpen,
    show: () => setSettingsOpen(true),
    back: () => { setSettingsOpen(false); reload(); },
  } : null;
  return { alertSettings, setSettingsOpen };
}
