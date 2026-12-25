// admin-ui-standard: v1
import { useState } from "react";
import { Link } from "react-router-dom";
import { ChevronRight } from "lucide-react";
import { Button, Card } from "../../components/ui";
import TechInstantAnswers from "../../components/tech/TechInstantAnswers";
import TechSnapId, { snapFetch } from "../../components/tech/TechSnapId";
import MixSheet from "../../components/protocols/MixSheet";
import "../../components/tech/tech-field.css";

const LINKS = [
  ["/admin/today/protocols", "ID guide and scripts"],
  ["/admin/today/lawn-diagnostic", "Lawn Diagnostic"],
];

// Schedule > Resources: what the field Tools and More pages held, in one tab (owner 2026-12-21).
// Emergency numbers are in Quick Links for the office and technicians alike (owner 2026-12-22).
export default function FieldResourcesPanel() {
  const [mixOpen, setMixOpen] = useState(false);
  return (
    <div className="space-y-4 text-14">
      <Button variant="primary" density="comfortable" className="min-h-12 w-full" onClick={() => setMixOpen(true)}>Mix</Button>
      <TechInstantAnswers techFetch={snapFetch} expanded shellCommands={false} />
      <Card className="overflow-hidden">
        {LINKS.map(([to, label]) => (
          <Link key={to} to={to} className="flex min-h-12 items-center justify-between gap-3 border-b border-hairline border-zinc-200 px-4 text-16 font-medium text-ink-primary no-underline last:border-b-0 u-focus-ring">
            {label}<ChevronRight size={18} aria-hidden />
          </Link>
        ))}
      </Card>
      <Card className="pt-3 empty:hidden"><TechSnapId /></Card>
      {mixOpen && <MixSheet onClose={() => setMixOpen(false)} />}
    </div>
  );
}
