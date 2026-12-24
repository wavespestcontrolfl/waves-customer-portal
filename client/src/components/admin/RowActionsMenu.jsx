// admin-ui-standard: v1
import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import { MoreHorizontal, X } from "lucide-react";
import { Button, Dialog, DialogBody, DialogHeader, DialogTitle, cn } from "../ui";

// Row overflow menu: holds a row's secondary actions so its action bar stays
// on the main ones. A small centered dialog at every width. `text` puts a word
// on the button instead of the three dots.
export default function RowActionsMenu({
  items,
  label = "More actions",
  title = "Actions",
  text,
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef(null);
  const visible = (items || []).filter(Boolean);
  if (visible.length === 0) return null;
  const choose = (event, item) => {
    event.stopPropagation();
    // Close first, so focus is back on the button before the action opens a
    // dialog. That dialog then returns focus here, not to a row that is gone.
    flushSync(() => setOpen(false));
    item.onClick?.();
  };
  return (
    <>
      <Button
        ref={triggerRef}
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          // Safari does not focus a button it is tapped on.
          triggerRef.current?.focus({ preventScroll: true });
          setOpen(true);
        }}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={text ? undefined : label}
        className={cn("shrink-0", !text && "h-11 w-11 px-0 sm:h-9 sm:w-9")}
      >
        {text || <MoreHorizontal size={16} strokeWidth={1.75} aria-hidden />}
      </Button>
      <Dialog open={open} onClose={() => setOpen(false)} size="sm">
        <DialogHeader className="flex items-center justify-between gap-3">
          <DialogTitle>{title}</DialogTitle>
          <Button
            type="button"
            variant="ghost"
            onClick={() => setOpen(false)}
            aria-label="Close actions menu"
            className={cn("px-0", text ? "w-11" : "h-9 w-9")}
          >
            <X size={16} strokeWidth={1.75} aria-hidden />
          </Button>
        </DialogHeader>
        <DialogBody className="p-2">
          <ul className="max-h-[70vh] overflow-y-auto">
            {visible.map((item) => (
              <li key={item.key}>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={(event) => choose(event, item)}
                  disabled={item.disabled}
                  title={item.title || undefined}
                  className="h-auto min-h-11 w-full justify-start gap-3 px-3 py-2 text-left"
                >
                  {!text && (
                    <span className="w-4 shrink-0 text-ink-tertiary">
                      {item.icon || null}
                    </span>
                  )}
                  <span className="flex-1">{item.label}</span>
                </Button>
              </li>
            ))}
          </ul>
        </DialogBody>
      </Dialog>
    </>
  );
}
