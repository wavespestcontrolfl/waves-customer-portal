import { Suspense } from "react";
import { ChevronLeft } from "lucide-react";
import { lazyPanel } from "../LazyPanel";
import { Button } from "../ui";

const Customer360Profile = lazyPanel(() => import("./Customer360ProfileV2"));

// The directory stays mounted in the page so returning preserves its filters.
// The record uses the admin shell's full content width.
export default function Customer360Workspace({ selectedId, onSelect, ...record }) {
  // The record draws its own way back. This one is there while its code still loads.
  const loading = <div className="flex items-center gap-2 p-3 text-14 text-ink-secondary">
    <Button variant="ghost" className="ui-icon-action shrink-0" aria-label="All customers" onClick={record.onClose}><ChevronLeft size={20} /></Button>
    Loading customer…
  </div>;
  return <section className="c360-workspace" aria-label="Customer 360 workspace">
    <div className="c360-workspace-detail">
      <Suspense fallback={loading}>
        <Customer360Profile key={selectedId} customerId={selectedId} onSelectCustomer={onSelect} {...record} embedded />
      </Suspense>
    </div>
  </section>;
}
