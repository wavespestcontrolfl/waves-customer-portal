// admin-ui-standard: v1
import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import { MoreHorizontal, X } from "lucide-react";
import { Button, Dialog, DialogBody, DialogHeader, DialogTitle, Switch, cn } from "../ui";

// A label, so a tap anywhere on the row turns it.
function SettingRow({ item, onTurn }) {
  return (
    <label title={item.title || undefined} className="flex min-h-11 cursor-pointer items-center justify-between gap-3 px-4 py-2 text-ui-body font-medium text-zinc-700">
      <span>{item.label}</span>
      <Switch aria-label={item.label} checked={item.on} disabled={item.disabled} onChange={() => onTurn(item)} />
    </label>
  );
}

// Row overflow menu: holds a row's secondary actions so its action bar stays
// on the main ones. A small centered dialog at every width. `text` puts a word
// on the button instead of the three dots, and `variant="row"` makes that button
// white where the row already has a yellow one. An item with `on` (true or false) is
// a setting: a slider that leaves the menu open.
export default function RowActionsMenu({
  items,
  label = "More actions",
  title = "Actions",
  text, variant,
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
  // A refused save says so on the page, so the menu gets out of its way.
  const turn = async (item) => {
    if ((await item.onClick?.()) === false) setOpen(false);
  };
  return (
    <>
      <Button
        ref={triggerRef}
        type="button" variant={variant}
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
                {typeof item.on === "boolean" ? (
                  <SettingRow item={item} onTurn={turn} />
                ) : (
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
                )}
              </li>
            ))}
          </ul>
        </DialogBody>
      </Dialog>
    </>
  );
}
