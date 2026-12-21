// admin-ui-standard: v1
import { useEffect, useRef, useState } from "react";
import { ChevronLeft } from "lucide-react";
import { ActionFeedback, Button, Card } from "../../../components/ui";
import CatalogList from "./CatalogList";
import { fetchCatalog, request } from "./request";
import { assertWholeCents } from "./servicePrices";
import { NEW } from "./useOpenService";
import useRecords from "./useRecords";

export function OpenRecord({ onBack, children }) {
  const back = useRef(null);
  // The record takes the place of a long list, so it starts at its top.
  useEffect(() => {
    document.getElementById("admin-main")?.scrollTo?.({ top: 0, behavior: "instant" });
    back.current.focus({ preventScroll: true });
  }, []);
  return (
    <div className="grid gap-2">
      <Button ref={back} variant="ghost" className="justify-self-start" onClick={onBack}>
        <ChevronLeft size={20} strokeWidth={1.8} aria-hidden="true" />
        Back
      </Button>
      <Card className="overflow-hidden">{children}</Card>
    </div>
  );
}

// One list of services at every width. The open service takes the list's place.
// While a service saves, is made or is archived, nothing here can be tapped, so its answer always
// finds the same service and form. The page holds that lock: it covers the tabs and Add Service too.
export default function CatalogTab({ opened, saving, setSaving, onNotice, DetailPane }) {
  const { openId, open, replace, close } = opened;
  const { records: services, loading, error, reload, showSaved } = useRecords(fetchCatalog);
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("");
  const lastOpen = useRef(null);
  useEffect(() => {
    if (openId) lastOpen.current = openId;
  }, [openId]);
  const service = services.find((row) => row.id === openId);
  // A link to a service shows neither the list nor the record until the catalog is here.
  const awaited = Boolean(openId) && openId !== NEW && !service && loading;
  // A link to a service the catalog does not have opens the list.
  const unknown = Boolean(openId) && openId !== NEW && !service && !loading && !error;
  useEffect(() => {
    if (unknown) close();
  }, [unknown]);

  const changed = (message = "Saved") => {
    reload();
    onNotice(message);
  };
  const create = async (data) => {
    assertWholeCents(data);
    const created = await request("/admin/services", { method: "POST", body: JSON.stringify(data) });
    // The list holds the new service before its record opens.
    await reload();
    replace(created.id);
    onNotice("Service created");
  };
  // Only the open service is put back, and only when the answer has it: else its form keeps the draft.
  const loadLatest = async () => {
    const rows = await fetchCatalog();
    showSaved(rows.find((row) => row.id === openId));
    onNotice("Latest values loaded");
  };

  // On a phone the last row and the last button scroll clear of the lowest 140 px (tab bar, Safari).
  return (
    <fieldset disabled={saving} className="m-0 grid min-w-0 gap-4 border-0 p-0 pb-36 md:pb-0">
      {error && (
        <ActionFeedback error onRetry={reload}>
          Service catalog unavailable: {error}
        </ActionFeedback>
      )}
      {openId === NEW && (
        <OpenRecord key={NEW} onBack={close}>
          <DetailPane creating saving={saving} setSaving={setSaving} onSaveNew={create} onCancelNew={close} />
        </OpenRecord>
      )}
      {service && (
        <OpenRecord key={service.id} onBack={close}>
          <DetailPane
            svc={service}
            saving={saving}
            setSaving={setSaving}
            onWritten={showSaved}
            onUpdated={changed}
            onLoadLatest={loadLatest}
            onDeleted={() => {
              close();
              changed("Archived");
            }}
          />
        </OpenRecord>
      )}
      {awaited && <ActionFeedback>Loading…</ActionFeedback>}
      {openId !== NEW && !service && !awaited && (
        <CatalogList
          services={services}
          loading={loading}
          failed={Boolean(error)}
          search={search}
          onSearch={setSearch}
          category={category}
          onCategory={setCategory}
          onOpen={open}
          returnTo={lastOpen.current}
        />
      )}
    </fieldset>
  );
}
