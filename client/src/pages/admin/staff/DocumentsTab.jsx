// admin-ui-standard: v1
import { withStaffConfirmation } from "./withStaffConfirmation";
import { useState, useEffect, useCallback, useRef } from "react";
import { Button, Field, Select, Table, TBody, TD, TH, THead, TR, UiSurface, cn } from "../../../components/ui";
import ActionSlider from "../../../components/admin/ActionSlider";
import { AdminMobileAction } from "../../../components/admin/AdminMobileActionSlot";
import MobileListFilters from "../../../components/admin/MobileListFilters";
import useIsMobile from "../../../hooks/useIsMobile";
import { etDateString, formatETDate, formatETDateOnly } from "../../../lib/timezone";
import { adminFetch, errMessage } from "./staffShared";
import { DOC_CATEGORIES, EditDocumentDialog, UploadDocumentDialog, fmtSize } from "./DocumentForms";

// =============================================================================
// DOCUMENTS TAB — internal company documents (admin only)
// =============================================================================
const CATEGORY_FILTERS = [{ value: "all", label: "All documents" }, ...DOC_CATEGORIES];
const categoryLabel = (value) => (DOC_CATEGORIES.find((c) => c.value === value) || {}).label || value;

const DATE_OPTS = { month: "short", day: "numeric", year: "numeric" };
const dayCount = (n) => (n === 1 ? "1 day" : `${n} days`);

// The expiry in plain words: red once it has passed, amber within 30 days. expiration_date is a SQL DATE, so
// today (ET) and the expiry compare as two noon-UTC anchors, which keeps the day count clean across DST.
function ExpiryCell({ value }) {
  if (!value) return <TD data-label="Expires" className="text-ink-secondary">—</TD>;
  const today = new Date(`${etDateString(new Date())}T12:00:00Z`);
  const days = Math.round((new Date(`${String(value).split("T")[0]}T12:00:00Z`).getTime() - today.getTime()) / 86400000);
  const expired = days < 0;
  const soon = !expired && days <= 30;
  let note = "";
  if (expired) note = ` (${dayCount(-days)} ago)`;
  else if (soon) note = days === 0 ? " (today)" : ` (in ${dayCount(days)})`;
  return (
    <TD data-label="Expires" className={cn(expired && "text-alert-fg", soon && "text-warn-fg")}>
      {expired ? "Expired " : ""}{formatETDateOnly(value, DATE_OPTS)}{note}
    </TD>
  );
}

// One document: a card on a phone under its title, a table row on a desktop. An archived row offers Restore.
function DocumentRow({ doc, archived, onDownload, onEdit, onArchive, onRestore }) {
  const fileFacts = [doc.file_type?.toUpperCase(), fmtSize(doc.file_size)].filter(Boolean).join(" · ");
  const download = { key: "download", label: "Download", "aria-label": `Download ${doc.title}`, onClick: () => onDownload(doc) };
  const actions = archived
    ? [download, { key: "restore", label: "Restore", "aria-label": `Restore ${doc.title}`, onClick: () => onRestore(doc) }]
    : [
        download,
        { key: "edit", label: "Edit", "aria-label": `Edit ${doc.title}`, onClick: () => onEdit(doc) },
        { key: "archive", label: "Archive", quiet: true, "aria-label": `Archive ${doc.title}`, onClick: () => onArchive(doc) },
      ];
  return (
    <TR>
      <TD>
        <span className="block font-medium">{doc.title}</span>
        {fileFacts && <span className="block text-ui-caption text-ink-secondary">{fileFacts}</span>}
        {doc.description && <span className="block text-ink-secondary min-[1101px]:line-clamp-2 min-[1101px]:max-w-80">{doc.description}</span>}
      </TD>
      <TD data-label="Category">{categoryLabel(doc.category)}</TD>
      <TD data-label="Assigned to">{doc.technician_name || "Company-wide"}</TD>
      <ExpiryCell value={doc.expiration_date} />
      <TD data-label="Uploaded">{doc.created_at && formatETDate(doc.created_at, DATE_OPTS)}</TD>
      {/* A crowded desktop table would squeeze the buttons to one letter a line: keep the labels whole there. */}
      <TD className="min-[1101px]:whitespace-nowrap">
        <ActionSlider label={`Actions for ${doc.title}`} actions={actions} />
      </TD>
    </TR>
  );
}

function DocumentsTab({
  confirm,
  showToast,
  mobileActionTarget,
  initialShowUpload,
  onRevealUpload,
}) {
  const isMobile = useIsMobile();
  const [docs, setDocs] = useState([]);
  const [techs, setTechs] = useState([]);
  const [loading, setLoading] = useState(true);
  // A failed list read is not an empty library: "No documents yet" shows only after a read that succeeded.
  const [loadFailed, setLoadFailed] = useState(false);
  const loadRequestRef = useRef(0);
  const [catFilter, setCatFilter] = useState("all");
  const [techFilter, setTechFilter] = useState("all"); // 'all' | 'company' | <techId>
  // Archived view: the documents an admin archived, each with Restore.
  // docsArchived is the view the rows on screen were read for, so a row never
  // shows the other view's action while the next read is on its way.
  const [showArchived, setShowArchived] = useState(false);
  const [docsArchived, setDocsArchived] = useState(false);
  const [showUpload, setShowUpload] = useState(Boolean(initialShowUpload));
  const [editingDoc, setEditingDoc] = useState(null);

  // Pull techs once for the filter and the upload/edit "Assigned to" lists. Reusing
  // /admin/timetracking/technicians keeps the shape identical to TeamTab without a new endpoint.
  useEffect(() => {
    adminFetch("/admin/timetracking/technicians")
      .then((r) => setTechs((r.technicians || []).filter((t) => t.active)))
      .catch(() => {
        /* the Assigned to filter just won't show */
      });
  }, []);

  const load = useCallback(async () => {
    // Only the latest read (filter change, view change, upload, edit,
    // archive, restore, Retry) may set the list or the failure notice.
    const request = ++loadRequestRef.current;
    try {
      const params = new URLSearchParams();
      params.set("category", catFilter);
      if (techFilter && techFilter !== "all")
        params.set("technicianId", techFilter);
      if (showArchived) params.set("archived", "only");
      const res = await adminFetch(
        `/admin/timetracking/documents?${params.toString()}`,
      );
      if (request !== loadRequestRef.current) return;
      setDocs(res.documents || []);
      setDocsArchived(showArchived);
      setLoadFailed(false);
    } catch {
      if (request !== loadRequestRef.current) return;
      // The list on screen may belong to another filter, so it is cleared;
      // the notice below says the read failed.
      setDocs([]);
      setDocsArchived(showArchived);
      setLoadFailed(true);
    }
    setLoading(false);
  }, [catFilter, techFilter, showArchived]);

  // An upload, edit, archive or restore bumps reloadKey when its write lands.
  // The effect then reads with the filters and view on screen at that moment,
  // not the ones captured at the click: the admin may switch views while the
  // write is in flight.
  const [reloadKey, setReloadKey] = useState(0);
  const reload = () => setReloadKey((key) => key + 1);

  useEffect(() => {
    load();
  }, [load, reloadKey]);

  const handleDownload = async (doc) => {
    try {
      const res = await adminFetch(
        `/admin/timetracking/documents/${doc.id}/download`,
      );
      window.open(res.url, "_blank");
    } catch (e) {
      showToast("Download failed: " + errMessage(e));
    }
  };

  const handleDelete = async (doc) => {
    const question = `Archive "${doc.title}"? To restore it later, set Status to Archived.`;
    if (!(await confirm(question, { confirmLabel: "Archive document" }))) return;
    try {
      await adminFetch(`/admin/timetracking/documents/${doc.id}`, {
        method: "DELETE",
      });
      showToast("Document archived");
      reload();
    } catch (e) {
      showToast("Failed: " + errMessage(e));
    }
  };

  // The stored file and metadata come back as they were; only the archive
  // flag is cleared.
  const handleRestore = async (doc) => {
    try {
      await adminFetch(`/admin/timetracking/documents/${doc.id}/restore`, {
        method: "POST",
      });
      showToast("Document restored");
      reload();
    } catch (e) {
      showToast("Restore failed: " + errMessage(e));
    }
  };

  const openUpload = () => {
    setShowUpload(true);
    onRevealUpload?.();
  };
  const filterFields = (
    <>
      {techs.length > 0 && (
        <Field label="Assigned to">
          <Select value={techFilter} onChange={(e) => setTechFilter(e.target.value)}>
            <option value="all">Anyone</option>
            <option value="company">Company-wide</option>
            {techs.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </Select>
        </Field>
      )}
      <Field label="Category">
        <Select value={catFilter} onChange={(e) => setCatFilter(e.target.value)}>
          {CATEGORY_FILTERS.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
        </Select>
      </Field>
      <Field label="Status">
        <Select value={showArchived ? "archived" : "active"} onChange={(e) => setShowArchived(e.target.value === "archived")}>
          <option value="active">Active</option>
          <option value="archived">Archived</option>
        </Select>
      </Field>
    </>
  );
  // On a phone the button moves to the header slot; elsewhere it stays in the toolbar.
  const uploadAction = !showArchived && (
    <AdminMobileAction target={mobileActionTarget} label="Upload document" onClick={openUpload}>
      <Button onClick={openUpload}>Upload document</Button>
    </AdminMobileAction>
  );

  return (
    <UiSurface density="comfortable" className="grid gap-4">
      <div className="flex items-end gap-3">
        {isMobile ? (
          <MobileListFilters
            className="flex-1"
            searchLabel="Documents"
            activeFilterCount={[catFilter !== "all", techFilter !== "all", showArchived].filter(Boolean).length}
            onClearFilters={() => {
              setCatFilter("all");
              setTechFilter("all");
              setShowArchived(false);
            }}
          >
            {filterFields}
          </MobileListFilters>
        ) : (
          <div className="grid min-w-0 flex-1 grid-cols-[repeat(auto-fit,minmax(160px,240px))] items-end gap-3">{filterFields}</div>
        )}
        {uploadAction}
      </div>
      {loading && <p role="status" className="m-0 text-ui-body text-ink-secondary">Loading documents…</p>}
      {loadFailed && (
        <p role="alert" className="m-0 flex flex-wrap items-center gap-3 text-alert-fg">
          Could not load documents.
          <Button variant="ghost" onClick={load}>Retry</Button>
        </p>
      )}
      {!loading && !loadFailed && docs.length === 0 && (
        <p className="m-0 text-ui-body text-ink-secondary">{docsArchived ? "No archived documents" : "No documents yet"}</p>
      )}
      {docs.length > 0 && (
        <Table aria-label={docsArchived ? "Archived documents" : "Documents"} layout="records" className="[&_td]:align-middle">
          <THead>
            <TR>
              <TH>Document</TH>
              <TH>Category</TH>
              <TH>Assigned to</TH>
              <TH>Expires</TH>
              <TH>Uploaded</TH>
              <TH><span className="sr-only">Actions</span></TH>
            </TR>
          </THead>
          <TBody>
            {docs.map((doc) => (
              <DocumentRow key={doc.id} doc={doc} archived={docsArchived} onDownload={handleDownload} onEdit={setEditingDoc} onArchive={handleDelete} onRestore={handleRestore} />
            ))}
          </TBody>
        </Table>
      )}
      {showUpload && (
        <UploadDocumentDialog techs={techs} onClose={() => setShowUpload(false)} onUploaded={reload} showToast={showToast} />
      )}
      {editingDoc && (
        <EditDocumentDialog doc={editingDoc} techs={techs} onClose={() => setEditingDoc(null)} onSaved={reload} showToast={showToast} />
      )}
    </UiSurface>
  );
}

const ConfirmedDocumentsTab = withStaffConfirmation(DocumentsTab);
export { ConfirmedDocumentsTab as DocumentsTab };
