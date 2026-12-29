// admin-ui-standard: v1
import { Fragment, useEffect, useRef } from "react";
import KeptRows from "../../../components/admin/KeptRows";
import { ActionFeedback } from "../../../components/ui";
import useKeptRead from "../../../hooks/useKeptRead";

const ANY_WIDTH = { anyWidth: true };

// A settings form that opens at once on what it held last time. It is locked until the server answers, then starts over on
// that answer, so nothing old can be typed over or saved. With no answer there is no form: a save from it would write
// settings nobody read. `children(value, keep)`: keep(next) after a save, so the form opens on it next time.
export default function SettingsRead({ name, read, what, children }) {
  const kept = useKeptRead(`settings:${name}`, read, ANY_WIDTH);
  return (
    <KeptRows
      read={kept}
      what={what}
      held={!kept.known}
      failed={(message, retry) => <ActionFeedback error onRetry={retry} className="min-h-20">Could not load {what}. {message}</ActionFeedback>}
    >
      {kept.value !== undefined && <Fragment key={kept.known ? "now" : "last"}>{children(kept.value, (next) => kept.change(() => next))}</Fragment>}
    </KeptRows>
  );
}

// Rows the form changes as they are saved: the next open starts from them.
export function useKeepNow(value, keep) {
  const kept = useRef(value);
  const keepRef = useRef(keep);
  keepRef.current = keep;
  useEffect(() => {
    if (kept.current === value) return;
    kept.current = value;
    keepRef.current(value);
  }, [value]);
}
