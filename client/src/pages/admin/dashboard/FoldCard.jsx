// admin-ui-standard: v1
import { ChevronDown } from "lucide-react";
import { Card, CardTitle, UiSurface } from "../../../components/ui";
import { ChartCard } from "../../../components/dashboard/chartPrimitives";
import useIsMobile from "../../../hooks/useIsMobile";

// A card the owner opens when needed: folded to its title on a phone, and on a computer too with `folded`.
export default function FoldCard({ title, sub, folded = false, children }) {
  const isMobile = useIsMobile();
  if (!isMobile && !folded) return <ChartCard title={title} sub={sub} className="mb-5">{children}</ChartCard>;
  return (
    <UiSurface as={Card} density="comfortable" className="mb-3 overflow-hidden">
      <details className="group">
        <summary className="flex min-h-11 cursor-pointer list-none select-none items-center justify-between gap-3 px-4 py-3 u-focus-ring">
          <div className="min-w-0">
            <CardTitle>{title}</CardTitle>
            {sub && <div className="mt-1 text-ui-caption text-ink-secondary">{sub}</div>}
          </div>
          <ChevronDown size={18} className="shrink-0 text-ink-secondary group-open:rotate-180" aria-hidden="true" />
        </summary>
        <div className="px-4 pb-4">{children}</div>
      </details>
    </UiSurface>
  );
}
