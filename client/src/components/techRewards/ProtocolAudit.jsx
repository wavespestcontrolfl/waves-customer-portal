// admin-ui-standard: v1
// Staff > Pay > Audit: how often each technician's lawn visits followed the protocol, and the visits that did not.
// The server works it out from what each visit recorded (services/lawn-protocol-check.js). There is nothing to mark.
import { useState } from "react";
import ChartsTab from "../dashboard/ChartsTab";
import { day } from "../dashboard/slide-parts";
import { OpenRow, RowCard } from "../protocols/SheetRows";
import { appointmentUrl } from "../schedule/visitActions";
import { Button } from "../ui";
import { problemWords, protocolSlides } from "./protocol-slides";

const PAGE = 20;

function Visits({ visits, many }) {
  const [shown, setShown] = useState(PAGE);
  if (!visits.length) return null;
  return (
    <div className="grid gap-3">
      <RowCard title="Did not follow">
        {visits.slice(0, shown).map((visit) => (
          <OpenRow key={visit.id} to={appointmentUrl(visit.id, visit.day)}
            name={[day(visit.day), visit.customer, many && visit.tech].filter(Boolean).join(", ")}
            note={visit.problems.map((problem, i) => <span key={i} className="block">{problemWords(problem)}</span>)} />
        ))}
      </RowCard>
      {visits.length > shown && <Button variant="ghost" onClick={() => setShown(shown + PAGE)}>Load more</Button>}
    </div>
  );
}

export default function ProtocolAudit() {
  return <ChartsTab path="/admin/tech-protocol-audits" usual="6m" slides={protocolSlides} after={({ visits, techs }) => <Visits visits={visits} many={techs.length > 1} />} />;
}
