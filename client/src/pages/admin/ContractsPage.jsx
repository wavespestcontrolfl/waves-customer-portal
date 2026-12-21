// admin-ui-standard: v1
/**
 * <ContractsPage> — top-level "Contracts" surface at /admin/contracts.
 *
 * Slim 2-tab switcher (Templates | Requests) with zero redundant mobile header
 * chrome (AdminLayoutV2's app bar already titles the screen "Contracts").
 * Legacy /admin/documents and /admin/document-requests routes redirect here.
 */
import React, { Suspense, useState } from "react";
import { lazyPanel } from "../../components/LazyPanel";
import { useSearchParams } from "react-router-dom";
import { FileClock, FileText } from "lucide-react";
import { UiSurface, cn } from "../../components/ui";
import { AdminMobileActionSlot } from "../../components/admin/AdminMobileActionSlot";
import useRenderedTabBeacon from "../../hooks/useRenderedTabBeacon";

const DocumentTemplatesPage = lazyPanel(() => import("./DocumentTemplatesPage"));
const DocumentRequestsPage = lazyPanel(() => import("./DocumentRequestsPage"));

const TABS = [
  { key: "templates", label: "Templates", Icon: FileText },
  { key: "requests", label: "Requests", Icon: FileClock },
];

export default function ContractsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const raw = searchParams.get("tab");
  const tab = TABS.some((t) => t.key === raw) ? raw : "templates";

  // Usage beacon for the tab that actually RENDERS — an invalid or missing
  // ?tab= resolves to Templates without rewriting the URL (Codex #2961 r17).
  useRenderedTabBeacon("/admin/contracts", tab, [searchParams]);

  const [mobileActionSlot, setMobileActionSlot] = useState(null);

  const setTab = (key) => {
    if (key === tab) return;
    const next = new URLSearchParams(searchParams);
    next.set("tab", key);
    setSearchParams(next, { replace: true });
  };

  return (
    <UiSurface density="comfortable" className="mx-auto min-w-0 max-w-[1500px] text-ui-body">
      <h1 className="sr-only">Contracts</h1>

      <AdminMobileActionSlot slotRef={setMobileActionSlot} />

      <nav
        aria-label="Contracts section"
        className="ui-workspace-nav mb-3 grid grid-cols-2 gap-1 border-hairline p-1"
      >
        {TABS.map(({ key, label, Icon }) => {
          const active = key === tab;
          return (
            <button
              key={key}
              type="button"
              onClick={() => setTab(key)}
              aria-current={active ? "page" : undefined}
              className={cn(
                "ui-workspace-nav-action inline-flex min-h-[44px] items-center justify-center gap-2 border-hairline border-transparent px-3 text-ui-body font-medium u-focus-ring",
                !active && "hover:bg-white/70 hover:text-zinc-900",
              )}
            >
              <Icon size={16} strokeWidth={1.8} aria-hidden />
              {label}
            </button>
          );
        })}
      </nav>

      <Suspense
        fallback={
          <div className="p-10 text-ui-body text-ink-secondary">Loading…</div>
        }
      >
        {tab === "requests" ? (
          <DocumentRequestsPage embedded />
        ) : (
          <DocumentTemplatesPage embedded mobileActionTarget={mobileActionSlot} />
        )}
      </Suspense>
    </UiSurface>
  );
}
