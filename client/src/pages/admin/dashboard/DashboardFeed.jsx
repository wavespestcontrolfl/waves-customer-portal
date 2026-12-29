// admin-ui-standard: v1
import KeptRoom from "../../../components/KeptRoom";
import { ActionFeedback } from "../../../components/ui/ActionFeedback";

// Never render a missing feed as a business zero. Loaded data stays visible
// during refresh; the page's stale-data notice covers failed refreshes.
export default function DashboardFeed({ value, pending, label, onRetry, children }) {
  const missing = value == null;
  return (
    <KeptRoom id={`dashboard|${label}`} waiting={missing}>
      {missing ? <ActionFeedback error={!pending} onRetry={pending ? undefined : onRetry} className="self-start">
        {pending ? `Loading ${label}…` : `Could not load ${label}.`}
      </ActionFeedback> : children}
    </KeptRoom>
  );
}
