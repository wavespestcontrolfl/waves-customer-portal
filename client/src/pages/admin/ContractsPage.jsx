// admin-ui-standard: v1
/**
 * <ContractsPage> — the Contracts section of Documents, at /admin/contracts.
 *
 * Templates and Requests are its second row (?tab=). Legacy /admin/documents
 * and /admin/document-requests routes redirect here.
 */
import React, { Suspense, useState } from "react";
import { lazyPanel } from "../../components/LazyPanel";
import { useSearchParams } from "react-router-dom";
import { UiSurface } from "../../components/ui";
import DocumentsHeader from "../../components/admin/DocumentsHeader";
import { AdminMobileActionSlot } from "../../components/admin/AdminMobileActionSlot";
import useRenderedTabBeacon from "../../hooks/useRenderedTabBeacon";

const DocumentTemplatesPage = lazyPanel(() => import("./DocumentTemplatesPage"));
const DocumentRequestsPage = lazyPanel(() => import("./DocumentRequestsPage"));

const TABS = [
  { key: "templates", label: "Templates" },
  { key: "requests", label: "Requests" },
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
      <AdminMobileActionSlot slotRef={setMobileActionSlot} />

      <DocumentsHeader
        section="contracts"
        secondarySections={TABS}
        secondaryActiveKey={tab}
        onSecondaryChange={setTab}
        secondaryAriaLabel="Contracts section"
      />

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
