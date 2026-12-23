import { useState } from "react";
import useAdminNavigation from "../../hooks/useAdminNavigation";
import { reloadAdmin } from "../../lib/fieldViewRole";
import { clearLastAdminRoutes } from "../../lib/lastAdminRoute";
import { confirmLeaveIfGuarded } from "../../lib/navigation-guard";
import { Button } from "../ui";

export const FIELD_VIEW_STRIP_HEIGHT = 48;

// Stays under the top bar on every page while Field view is on, with the one tap back to the office.
export default function FieldViewStrip({ isMobile, hold }) {
  const navigation = useAdminNavigation();
  const [notSaved, setNotSaved] = useState(false);
  if (navigation?.fieldView !== true) return null;
  const leave = () => {
    if (!confirmLeaveIfGuarded()) return;
    if (!navigation.setFieldView(false)) { setNotSaved(true); return; }
    clearLastAdminRoutes();
    reloadAdmin();
  };
  return (
    <div
      role="region"
      aria-label="Field view"
      {...hold}
      className="waves-tint-warn flex items-center justify-between gap-2 border-b border-hairline px-3 text-14"
      style={{ position: "fixed", top: isMobile ? "calc(52px + env(safe-area-inset-top) + var(--vv-offset-top, 0px))" : 0, left: isMobile ? 0 : 240, right: 0, height: FIELD_VIEW_STRIP_HEIGHT, zIndex: 80 }}
    >
      <span role={notSaved ? "alert" : undefined} className="min-w-0 truncate">{notSaved ? "Not saved: storage is full" : "Field view: a technician's screens"}</span>
      <Button variant="ghost" density="touch" className="shrink-0 whitespace-nowrap" onClick={leave}>Back to admin</Button>
    </div>
  );
}
