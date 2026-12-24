// admin-ui-standard: v1
import { BarRow, EmptyState } from "../../../components/dashboard/chartPrimitives";
import { lostReasonLabel } from "../../../lib/leadLostReasons";

const TOP = 7;

export default function LostReasonsCard({ reasons }) {
  const total = reasons.reduce((sum, row) => sum + row.count, 0);
  if (total === 0) return <EmptyState>No lost leads yet</EmptyState>;
  return (
    <ul className="m-0 grid list-none gap-3 p-0">
      {reasons.slice(0, TOP).map(({ reason, count }) => (
        <BarRow as="li" key={reason} label={lostReasonLabel(reason)} value={count} share={(count / total) * 100} />
      ))}
    </ul>
  );
}
