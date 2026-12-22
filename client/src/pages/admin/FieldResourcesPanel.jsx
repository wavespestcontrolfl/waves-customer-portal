// admin-ui-standard: v1
import { useState } from "react";
import { Link, useOutletContext } from "react-router-dom";
import { ChevronRight } from "lucide-react";
import { Button, Card } from "../../components/ui";
import useStaffDocumentsAvailable from "../../hooks/useStaffDocumentsAvailable";
import StaffDocumentLibrary from "../../components/staffDocuments/Library";
import TechEmergencySosDrawer from "../../components/tech/TechEmergencySosDrawer";
import TechInstantAnswers from "../../components/tech/TechInstantAnswers";
import TechSnapId, { snapFetch } from "../../components/tech/TechSnapId";
import TechMixCalcDrawer from "../../components/tech/TechMixCalcDrawer";
import "../../components/tech/tech-field.css";

const LINKS = [
  ["/admin/today", "Time clock and truck check"],
  ["/admin/today/protocols", "ID guide and scripts"],
  ["/admin/today/lawn-diagnostic", "Lawn Diagnostic"],
  ["/admin/today/more#notifications", "Alert settings"],
];

// Schedule > Resources: what the field Tools and More pages held, in one tab (owner 2026-12-21).
export default function FieldResourcesPanel() {
  const { user } = useOutletContext() || {};
  const documentsAvailable = useStaffDocumentsAvailable(true);
  const [drawer, setDrawer] = useState("");
  const close = () => setDrawer("");
  return (
    <div className="space-y-4 text-14">
      <div className="grid grid-cols-2 gap-2">
        <Button variant="primary" density="comfortable" className="min-h-12" onClick={() => setDrawer("sos")}>SOS</Button>
        <Button variant="primary" density="comfortable" className="min-h-12" onClick={() => setDrawer("mix")}>Mix</Button>
      </div>
      <Card className="pt-3 empty:hidden"><TechInstantAnswers techFetch={snapFetch} expanded shellCommands={false} /></Card>
      <Card className="overflow-hidden">
        {LINKS.map(([to, label]) => (
          <Link key={to} to={to} className="flex min-h-12 items-center justify-between gap-3 border-b border-hairline border-zinc-200 px-4 text-16 font-medium text-ink-primary no-underline last:border-b-0 u-focus-ring">
            {label}<ChevronRight size={18} aria-hidden />
          </Link>
        ))}
      </Card>
      <Card className="pt-3 empty:hidden"><TechSnapId /></Card>
      {documentsAvailable && <div className="tech-field"><StaffDocumentLibrary /></div>}
      <div className="tech-field">
        <TechEmergencySosDrawer open={drawer === "sos"} onClose={close} reporterId={user?.id || null} />
        <TechMixCalcDrawer open={drawer === "mix"} onClose={close} reporterId={user?.id || null} />
      </div>
    </div>
  );
}
