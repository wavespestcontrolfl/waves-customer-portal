import { useCallback, useRef } from 'react';
import { useConfirmDialog } from '../components/ui';

/**
 * Shared Waves confirm dialog with a synchronous ref lock so rapid double-taps
 * on field touchscreens cannot open duplicate dialogs or double-fire mutations
 * before React re-renders.
 */
export default function useLockedConfirm() {
  const [confirm, confirmDialog] = useConfirmDialog();
  const lockRef = useRef(false);

  const runLocked = useCallback(async (action) => {
    if (lockRef.current) return false;
    lockRef.current = true;
    try { return await action(); } finally { lockRef.current = false; }
  }, []);

  const confirmAndRun = useCallback((message, options, action) => runLocked(async () => {
    if (!(await confirm(message, options))) return false;
    if (action) await action();
    return true;
  }), [confirm, runLocked]);

  return [confirmAndRun, confirmDialog, confirm, runLocked];
}
