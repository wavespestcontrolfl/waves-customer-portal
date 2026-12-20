import { createPortal } from "react-dom";
import { Plus } from "lucide-react";
import useIsMobile from "../../hooks/useIsMobile";
import { Button } from "../ui";

export function AdminMobileActionSlot({ slotRef }) {
  return <div ref={slotRef} className="md:hidden empty:hidden mb-2.5" />;
}

// Keep the action in the owning tab's React tree so its guards and dialog state
// follow tab switches, even when the button appears above the navigation.
export function AdminMobileAction({ target, label, icon: Icon = Plus, onClick, children = null }) {
  const mobile = useIsMobile();
  if (!mobile || !target) return children;
  return createPortal(
    <Button type="button" variant="primary" density="comfortable" className="w-full gap-2"
      onClick={onClick}>
      <Icon size={17} strokeWidth={2} aria-hidden />
      {label}
    </Button>,
    target,
  );
}

export function SectionCreateButton({ target, icon: Icon = Plus, onClick, children, ...props }) {
  return (
    <AdminMobileAction target={target} label={children} icon={Icon} onClick={onClick}>
      <Button variant="secondary" onClick={onClick} {...props}>
        <Icon size={14} strokeWidth={1.75} className="shrink-0" aria-hidden />
        {children}
      </Button>
    </AdminMobileAction>
  );
}
