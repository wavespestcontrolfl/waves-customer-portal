// admin-ui-standard: v1
import { useLayoutEffect, useRef } from "react";
import { useConfirmDialog } from "../components/ui/ConfirmDialog";

// Polling replaces whole lists. Only changes to the action's own record
// invalidate a pending answer. Retained tabs hide their contents, but the
// dialog lives in a portal outside that hidden subtree.
export function useRowDialogs(rows, identity = (row) => row, isCurrent) {
  const [open, dialog] = useConfirmDialog();
  const owner = useRef(null);
  const pending = useRef(null);

  useLayoutEffect(() => {
    if (!dialog) return;
    const { key, action, row } = pending.current;
    const cancel = dialog.props.onClose;
    const parent = owner.current?.parentElement;
    const present = rows.some((item) => identity(item, action) === key);
    if (!parent || !present || (isCurrent && !isCurrent(row, action)) || parent.closest("[hidden]")) {
      cancel();
      return;
    }
    const observer = new MutationObserver(() => {
      if (parent.closest("[hidden]")) cancel();
    });
    for (let node = parent; node; node = node.parentElement) {
      observer.observe(node, { attributes: true, attributeFilter: ["hidden"] });
    }
    return () => observer.disconnect();
  }, [dialog, rows, identity, isCurrent]);

  const ask = (row, message, options, action) => {
    pending.current = { key: identity(row, action), action, row };
    return open(message, options);
  };
  return { ask, dialog: dialog && <><span hidden ref={owner} />{dialog}</> };
}
