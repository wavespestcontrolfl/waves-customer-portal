import { createContext, useContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Plus } from "lucide-react";
import useIsMobile from "../../hooks/useIsMobile";
import { Button } from "../ui";

const MobileActionSlotContext = createContext(null);

export function AdminMobileActionSlot({ slotRef }) {
  return <div ref={slotRef} data-swipe-still className="mb-2.5 flex gap-2 empty:hidden md:hidden" />;
}

export function MobileActionScope({ children, className }) {
  const [slot, setSlot] = useState(null);
  return (
    <MobileActionSlotContext.Provider value={slot}>
      <AdminMobileActionSlot slotRef={setSlot} />
      {className ? <div className={className}>{children}</div> : children}
    </MobileActionSlotContext.Provider>
  );
}

// Keep the action in the owning tab's React tree so its guards and dialog state
// follow tab switches, even when the button appears above the navigation.
export function AdminMobileAction({ target, label, icon: Icon = Plus, onClick, disabled, children = null, "aria-label": ariaLabel }) {
  const mobile = useIsMobile();
  if (!mobile || !target) return children;
  return createPortal(
    <Button type="button" variant="primary" density="comfortable" className="w-full gap-2"
      onClick={onClick} disabled={disabled} aria-label={ariaLabel}>
      <Icon size={17} strokeWidth={2} aria-hidden />
      {label}
    </Button>,
    target,
  );
}

// Keep the original button text and styling inline outside a phone workspace.
export function MobileCreateAction({ children, hideOnMobile, ...props }) {
  const target = useContext(MobileActionSlotContext);
  const mobile = useIsMobile();
  if (mobile && target && hideOnMobile) return null;
  return (
    <AdminMobileAction target={target} label={children.replace(/^\+\s*/, "")}
      onClick={props.onClick} disabled={props.disabled} aria-label={props["aria-label"]}>
      <Button {...props}>{children}</Button>
    </AdminMobileAction>
  );
}

export function MobileInlineFormReveal({ children }) {
  const ref = useRef(null);
  const mobile = useIsMobile();
  useEffect(() => {
    if (mobile) {
      ref.current?.scrollIntoView?.({ block: "start" });
    }
  }, [mobile]);
  return <div ref={ref} className="scroll-mt-24">{children}</div>;
}

export function SectionCreateButton({ target, icon: Icon = Plus, onClick, children, ...props }) {
  return (
    <AdminMobileAction target={target} label={children} icon={Icon} onClick={onClick} aria-label={props["aria-label"]}>
      <Button onClick={onClick} {...props}>
        <Icon size={14} strokeWidth={1.75} className="shrink-0" aria-hidden />
        {children}
      </Button>
    </AdminMobileAction>
  );
}
