import { Suspense } from "react";
import { lazyPanel } from "../LazyPanel";

const Customer360Profile = lazyPanel(() => import("./Customer360ProfileV2"));

// The directory stays mounted in the page so returning preserves its filters.
// The record uses the admin shell's full content width.
export default function Customer360Workspace({ selectedId, onSelect, ...record }) {
  return <section className="c360-workspace" aria-label="Customer 360 workspace">
    <div className="c360-workspace-detail">
      <Suspense fallback={<div className="p-6 text-14 text-ink-secondary">Loading customer…</div>}>
        <Customer360Profile key={selectedId} customerId={selectedId} onSelectCustomer={onSelect} {...record} embedded />
      </Suspense>
    </div>
  </section>;
}
