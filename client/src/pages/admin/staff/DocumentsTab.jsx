// admin-ui-standard: v1
import { withStaffConfirmation } from "./withStaffConfirmation";
import { useState, useEffect } from "react";
import { Button, Field, Select, Table, TBody, TD, TH, THead, TR, UiSurface, cn } from "../../../components/ui";
import ActionSlider from "../../../components/admin/ActionSlider";
import { AdminMobileAction } from "../../../components/admin/AdminMobileActionSlot";
import MobileListFilters from "../../../components/admin/MobileListFilters";
import useIsMobile from "../../../hooks/useIsMobile";
import { etDateString, formatETDate, formatETDateOnly } from "../../../lib/timezone";
import useKeptRead from "../../../hooks/useKeptRead";
import KeptRows from "../../../components/admin/KeptRows";
import { ANY_WIDTH, LoadFailed, adminFetch, errMessage } from "./staffShared";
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
      <TD data-label="Assigned to">{[doc.technician_name, doc.vehicle_name].filter(Boolean).join(" · ") || "Company-wide"}</TD>
      <ExpiryCell value={doc.expiration_date} />
      <TD data-label="Uploaded">{doc.created_at && formatETDate(doc.created_at, DATE_OPTS)}</TD>
      {/* A crowded desktop table would squeeze the buttons to one letter a line: keep the labels whole there. */}
      <TD className="min-[1101px]:whitespace-nowrap">
        <ActionSlider label={`Actions for ${doc.title}`} actions={actions} />
      </TD>
    </TR>
  );
}

const NO_DOCUMENTS = [];
function documentsQuery(category, technicianId, archived) {
  const params = new URLSearchParams({ category });
  if (technicianId !== "all") params.set("technicianId", technicianId);
  if (archived) params.set("archived", "only");
  return params.toString();
}

function DocumentsTab({
  confirm,
  showToast,
  mobileActionTarget,
}) {
  const isMobile = useIsMobile();
  const [techs, setTechs] = useState([]);
  const [catFilter, setCatFilter] = useState("all");
  const [techFilter, setTechFilter] = useState("all"); // 'all' | 'company' | <techId>
  // Archived view: the documents an admin archived, each with Restore.
  const [showArchived, setShowArchived] = useState(false);
  const [showUpload, setShowUpload] = useState(false);
  const [editingDoc, setEditingDoc] = useState(null);

  // Pull techs once for the filter and the upload/edit "Assigned to" lists. Reusing
  // /admin/timetracking/technicians keeps the shape identical to TeamTab without a new endpoint.
  useEffect(() => {
    adminFetch("/admin/timetracking/technicians")
      .then((r) => setTechs((r.technicians || []).filter((t) => t.active)))
      .catch(() => {
        /* the lists offer everyone and company-wide only */
      });
  }, []);

  // An upload, edit, archive or restore bumps reloadKey when its write lands.
  // The read then follows the filters and view on screen at that moment,
  // not the ones captured at the click: the admin may switch views while the
  // write is in flight.
  const [reloadKey, setReloadKey] = useState(0);
  const reload = () => setReloadKey((key) => key + 1);
  // Each filter and view has its own rows, so a row never shows the other view's action.
  const query = documentsQuery(catFilter, techFilter, showArchived);
  const read = useKeptRead(`staff:documents:${query}`, () => adminFetch(`/admin/timetracking/documents?${query}`), { ...ANY_WIDTH, again: reloadKey });
  const docs = read.value?.documents || NO_DOCUMENTS;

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

  const openUpload = () => setShowUpload(true);
  const filterFields = (
    <>
      <Field label="Assigned to">
        <Select value={techFilter} onChange={(e) => setTechFilter(e.target.value)}>
          <option value="all">Anyone</option>
          <option value="company">Company-wide</option>
          {techs.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </Select>
      </Field>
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
    <AdminMobileAction target={mobileActionTarget} label="Upload" onClick={openUpload}>
      <Button onClick={openUpload}>Upload</Button>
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
      {/* A failed list read is not an empty library: "No documents yet" shows only after a read that succeeded. */}
      <KeptRows read={read} what="documents" failed={(_why, retry) => <LoadFailed onRetry={retry}>Could not load documents.</LoadFailed>}>
      {docs.length === 0 ? <p className="m-0 text-ui-body text-ink-secondary">{showArchived ? "No archived documents" : "No documents yet"}</p> : (
        <Table aria-label={showArchived ? "Archived documents" : "Documents"} layout="records" className="[&_td]:align-middle">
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
              <DocumentRow key={doc.id} doc={doc} archived={showArchived} onDownload={handleDownload} onEdit={setEditingDoc} onArchive={handleDelete} onRestore={handleRestore} />
            ))}
          </TBody>
        </Table>
      )}
      </KeptRows>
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
