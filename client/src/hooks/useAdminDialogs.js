// admin-ui-standard: v1
import { useCallback, useLayoutEffect, useRef } from "react";
import { useConfirmDialog } from "../components/ui/ConfirmDialog";

// Keep the host in the tab or editor that owns the action. Leaving it
// dismisses the question without approving the action.
export function useAdminDialogs(subject) {
  const [open, dialog] = useConfirmDialog();
  // A background read can replace the record while the question is open.
  // Never apply the answer to a different version or to a closed editor.
  const current = useRef(subject);
  useLayoutEffect(() => {
    current.current = subject;
    return () => { current.current = null; };
  }, [subject]);
  const ask = useCallback(async (message, options) => {
    const answer = await open(message, options);
    return current.current === subject ? answer : null;
  }, [open, subject]);
  const inform = useCallback((message) =>
    open(message, { confirmLabel: "OK", cancelLabel: null }), [open]);
  return { ask, dialog, inform };
}
