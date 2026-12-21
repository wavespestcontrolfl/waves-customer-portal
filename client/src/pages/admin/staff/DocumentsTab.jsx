// admin-ui-standard: v1
import { withStaffConfirmation } from "./withStaffConfirmation";
import { useState, useEffect, useCallback, useRef } from "react";
import {
  File as FileIcon,
  FileSpreadsheet,
  FileText,
  Image as ImageIcon,
} from "lucide-react";
import useIsMobile from "../../../hooks/useIsMobile";
import { AdminMobileAction } from "../../../components/admin/AdminMobileActionSlot";
import { etDateString } from "../../../lib/timezone";
import {
  D, MONO, tint,
  adminFetch, sCard, sBtn, sBadge, errMessage, LoadFailedNotice,
} from "./staffShared";
import { DOC_CATEGORIES, EditDocumentDialog, UploadDocumentDialog, fmtSize } from "./DocumentForms";

// =============================================================================
// DOCUMENTS TAB — internal company documents (admin only)
// =============================================================================
const CATEGORY_FILTERS = [{ value: "all", label: "All documents" }, ...DOC_CATEGORIES];

const DOC_CAT_COLORS = {
  sop: "var(--staff-zinc-strong, #3F3F46)", // zinc-700
  onboarding: "var(--staff-green, #15803D)", // green
  offer_letter: "var(--staff-zinc-mid, #52525B)", // zinc-600 — distinct from sop
  policy: "var(--staff-amber, #A16207)", // amber
  training: "var(--staff-accent, #18181B)", // zinc-900 (was hardcoded sky-500)
  safety: "var(--staff-red, #991B1B)", // alert-fg red
  general: "var(--staff-muted, #71717A)", // zinc-500 muted
};

const FILE_ICON_COMPONENTS = {
  pdf: FileText,
  docx: FileText,
  doc: FileText,
  txt: FileText,
  xlsx: FileSpreadsheet,
  xls: FileSpreadsheet,
  csv: FileSpreadsheet,
  png: ImageIcon,
  jpg: ImageIcon,
  jpeg: ImageIcon,
};

function renderFileTypeIcon(fileType) {
  const IconComp = typeof fileType === "string" && Object.hasOwn(FILE_ICON_COMPONENTS, fileType)
    ? FILE_ICON_COMPONENTS[fileType]
    : FileIcon;
  return <IconComp size={22} strokeWidth={1.75} color={D.docIconFg} aria-hidden="true" />;
}

function DocumentsHeader({ docsArchived, showArchived, onToggleArchived, onUpload, mobileActionTarget }) {
  return (
    <div
      style={{
        display: "flex",
        justifyContent: "space-between",
        alignItems: "center",
        marginBottom: 16,
        flexWrap: "wrap",
        gap: 10,
      }}
    >
      {" "}
      <div style={{ fontSize: 16, fontWeight: 700, color: D.heading }}>
        {docsArchived ? "Archived documents" : "Documents"}
      </div>{" "}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button
          onClick={onToggleArchived}
          aria-pressed={showArchived}
          style={sBtn("transparent", D.muted)}
        >
          {showArchived ? "Show active" : "Show archived"}
        </button>
        {!showArchived && (
          <AdminMobileAction target={mobileActionTarget} label="Upload Document" onClick={onUpload}>
            <button onClick={onUpload} style={sBtn(D.teal, D.white)}>
              + Upload Document
            </button>
          </AdminMobileAction>
        )}
      </div>{" "}
    </div>
  );
}

function EmptyUploadAction({ mobileActionTarget, showArchived, onClick }) {
  const isPhone = useIsMobile();
  if (isPhone && mobileActionTarget && !showArchived) return null;
  return (
    <button onClick={onClick} style={sBtn(D.teal, D.white)}>
      + Upload First Document
    </button>
  );
}

function DocumentsTab({
  confirm,
  showToast,
  mobileActionTarget,
  initialShowUpload = false,
  onRevealUpload,
}) {
  const isMobile = useIsMobile(640);
  const [docs, setDocs] = useState([]);
  const [techs, setTechs] = useState([]);
  const [loading, setLoading] = useState(true);
  // A failed list read is not an empty library: "No documents yet" and its
  // upload invitation show only after a read that succeeded.
  const [loadFailed, setLoadFailed] = useState(false);
  const loadRequestRef = useRef(0);
  const [catFilter, setCatFilter] = useState("all");
  const [techFilter, setTechFilter] = useState("all"); // 'all' | 'company' | <techId>
  // Archived view: the documents an admin archived, each with Restore.
  // docsArchived is the view the rows on screen were read for, so a row never
  // shows the other view's action while the next read is on its way.
  const [showArchived, setShowArchived] = useState(false);
  const [docsArchived, setDocsArchived] = useState(false);
  const [showUpload, setShowUpload] = useState(initialShowUpload);
  const [editingDoc, setEditingDoc] = useState(null);

  // Pull techs once for the filter chips and the upload/edit "assign
  // to" dropdowns. Reusing /admin/timetracking/technicians keeps the
  // shape identical to TeamTab without a new endpoint.
  useEffect(() => {
    adminFetch("/admin/timetracking/technicians")
      .then((r) => setTechs((r.technicians || []).filter((t) => t.active)))
      .catch(() => {
        /* filter chips just won't show */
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
    const question = `Archive "${doc.title}"? You can restore it from Show archived.`;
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

  const fmtDate = (d) =>
    d
      ? new Date(d).toLocaleDateString("en-US", {
          month: "short",
          day: "numeric",
          year: "numeric",
        })
      : "";
  // Render a SQL DATE column (YYYY-MM-DD) without the UTC-midnight day
  // shift that hits Date-only strings in negative-offset timezones.
  // Anchor at noon UTC and format in UTC so the calendar day stays
  // intact regardless of the runtime tz.
  const fmtYmdDate = (d) => {
    if (!d) return "";
    const ymd = String(d).split("T")[0];
    return new Date(`${ymd}T12:00:00Z`).toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      timeZone: "UTC",
    });
  };

  if (loading)
    return (
      <div style={{ color: D.muted, padding: 40, textAlign: "center" }}>
        Loading documents...
      </div>
    );

  return (
    <div>
      <DocumentsHeader
        docsArchived={docsArchived}
        showArchived={showArchived}
        onToggleArchived={() => setShowArchived((value) => !value)}
        onUpload={() => {
          setShowUpload(true);
          onRevealUpload?.();
        }}
        mobileActionTarget={mobileActionTarget}
      />
      {/* Tech filter pills — All / Company / one-per-tech. Hidden when
          there are no techs to assign to. */}
      {techs.length > 0 && (
        <div
          style={{
            display: "flex",
            gap: 6,
            marginBottom: 10,
            flexWrap: "wrap",
            alignItems: "center",
          }}
        >
          {" "}
          <span
            style={{
              fontSize: 14,
              color: D.muted,
              textTransform: "uppercase",
              letterSpacing: 0.5,
              marginRight: 4,
            }}
          >
            Assigned to
          </span>
          {[
            { value: "all", label: "All" },
            { value: "company", label: "Company-wide" },
            ...techs.map((t) => ({ value: t.id, label: t.name })),
          ].map((c) => (
            <button
              key={c.value}
              onClick={() => setTechFilter(c.value)}
              style={{
                padding: "6px 12px",
                borderRadius: 20,
                fontSize: 14,
                fontWeight: 500,
                cursor: "pointer",
                border: `1px solid ${techFilter === c.value ? D.teal : D.border}`,
                background: techFilter === c.value ? D.teal : "transparent",
                color: techFilter === c.value ? D.white : D.muted,
              }}
            >
              {c.label}
            </button>
          ))}
        </div>
      )}
      {/* Category filter pills */}
      <div
        style={{
          display: "flex",
          gap: 6,
          marginBottom: 16,
          flexWrap: "wrap",
          alignItems: "center",
        }}
      >
        {" "}
        <span
          style={{
            fontSize: 14,
            color: D.muted,
            textTransform: "uppercase",
            letterSpacing: 0.5,
            marginRight: 4,
          }}
        >
          Category
        </span>
        {CATEGORY_FILTERS.map((c) => (
          <button
            key={c.value}
            onClick={() => setCatFilter(c.value)}
            style={{
              padding: "6px 14px",
              borderRadius: 20,
              fontSize: 14,
              fontWeight: 500,
              cursor: "pointer",
              border: `1px solid ${catFilter === c.value ? D.teal : D.border}`,
              background: catFilter === c.value ? D.teal : "transparent",
              color: catFilter === c.value ? D.white : D.muted,
            }}
          >
            {c.label}
          </button>
        ))}
      </div>
      {showUpload && (
        <UploadDocumentDialog techs={techs} onClose={() => setShowUpload(false)} onUploaded={reload} showToast={showToast} />
      )}
      {editingDoc && (
        <EditDocumentDialog doc={editingDoc} techs={techs} onClose={() => setEditingDoc(null)} onSaved={reload} showToast={showToast} />
      )}
      {/* Documents grid */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: isMobile
            ? "1fr"
            : "repeat(auto-fill, minmax(320px, 1fr))",
          gap: 12,
        }}
      >
        {docs.map((doc) => {
          const catColor = DOC_CAT_COLORS[doc.category] || D.muted;

          return (
            <div key={doc.id} style={sCard}>
              {" "}
              <div
                style={{ display: "flex", gap: 12, alignItems: "flex-start" }}
              >
                {" "}
                <div
                  style={{
                    width: 38,
                    height: 38,
                    borderRadius: 8,
                    background: D.docIconBg,
                    border: `1px solid ${D.docIconBorder}`,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    flexShrink: 0,
                  }}
                >
                  {renderFileTypeIcon(doc.file_type)}
                </div>{" "}
                <div style={{ flex: 1, minWidth: 0 }}>
                  {" "}
                  <div
                    style={{
                      fontSize: 14,
                      fontWeight: 500,
                      color: D.heading,
                      marginBottom: 4,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {doc.title}
                  </div>{" "}
                  <div
                    style={{
                      display: "flex",
                      gap: 6,
                      alignItems: "center",
                      marginBottom: 6,
                      flexWrap: "wrap",
                    }}
                  >
                    {" "}
                    <span style={sBadge(tint(catColor), catColor)}>
                      {(
                        DOC_CATEGORIES.find((c) => c.value === doc.category) ||
                        {}
                      ).label || doc.category}
                    </span>{" "}
                    <span style={{ fontSize: 14, color: D.muted }}>
                      {doc.file_type?.toUpperCase()}
                    </span>{" "}
                    <span style={{ fontSize: 14, color: D.muted }}>
                      {fmtSize(doc.file_size)}
                    </span>{" "}
                  </div>
                  {doc.description && (
                    <div
                      style={{ fontSize: 14, color: D.muted, marginBottom: 6 }}
                    >
                      {doc.description}
                    </div>
                  )}
                  {(doc.technician_name || doc.expiration_date) && (
                    <div
                      style={{
                        display: "flex",
                        gap: 6,
                        alignItems: "center",
                        flexWrap: "wrap",
                        marginBottom: 6,
                      }}
                    >
                      {doc.technician_name && (
                        <span style={sBadge(tint(D.teal), D.teal)}>
                          {doc.technician_name}
                        </span>
                      )}
                      {doc.expiration_date &&
                        (() => {
                          // expiration_date is a SQL DATE (YYYY-MM-DD).
                          // new Date('2026-08-15') parses as UTC midnight,
                          // which is the prior evening in ET — off-by-one
                          // for the badge near midnight. Compare two
                          // YYYY-MM-DD anchors at noon UTC so calendar-day
                          // arithmetic stays clean across DST.
                          const expStr = String(doc.expiration_date).split(
                            "T",
                          )[0];
                          const todayStr = etDateString(new Date());
                          const exp = new Date(`${expStr}T12:00:00Z`);
                          const today = new Date(`${todayStr}T12:00:00Z`);
                          const days = Math.round(
                            (exp.getTime() - today.getTime()) / 86400000,
                          );
                          const expired = days < 0;
                          const soon = !expired && days <= 30;
                          const color = expired
                            ? D.red
                            : soon
                              ? D.amber
                              : D.muted;
                          return (
                            <span
                              style={{ fontSize: 14, color, fontFamily: MONO }}
                            >
                              {expired ? "Expired " : "Expires "}
                              {fmtYmdDate(doc.expiration_date)}
                              {expired
                                ? ` (${Math.abs(days)}d ago)`
                                : soon
                                  ? ` (${days}d)`
                                  : ""}
                            </span>
                          );
                        })()}
                    </div>
                  )}
                  <div style={{ fontSize: 14, color: D.muted }}>
                    Uploaded {fmtDate(doc.created_at)}
                  </div>{" "}
                </div>{" "}
              </div>{" "}
              <div className={docsArchived ? "staff-document-pair" : "u-mobile-slider"}
                style={{
                  display: "flex",
                  gap: 6,
                  marginTop: 10,
                  borderTop: `1px solid ${D.border}`,
                  paddingTop: 10,
                }}
              >
                {" "}
                <button
                  onClick={() => handleDownload(doc)}
                  style={sBtn(D.teal, D.white)}
                >
                  Download
                </button>{" "}
                {docsArchived ? (
                  <button
                    onClick={() => handleRestore(doc)}
                    style={sBtn(D.teal, D.white)}
                  >
                    Restore
                  </button>
                ) : (
                  <>
                    <button
                      onClick={() => setEditingDoc(doc)}
                      style={sBtn(D.teal, D.white)}
                    >
                      Edit
                    </button>{" "}
                    <button
                      onClick={() => handleDelete(doc)}
                      style={sBtn("transparent", D.muted)}
                    >
                      Archive
                    </button>
                  </>
                )}{" "}
              </div>{" "}
            </div>
          );
        })}
      </div>
      {loadFailed && (
        <LoadFailedNotice onRetry={load}>Could not load documents.</LoadFailedNotice>
      )}
      {docs.length === 0 && !loadFailed && (docsArchived ? (
        <div style={{ ...sCard, textAlign: "center", padding: 24, color: D.muted, fontSize: 14 }}>
          No archived documents.
        </div>
      ) : !showUpload && (
        <div style={{ ...sCard, textAlign: "center", padding: 40 }}>
          {" "}
          <div style={{ fontSize: 32, marginBottom: 12 }}>
            {"\uD83D\uDCC1"}
          </div>{" "}
          <div
            style={{
              fontSize: 15,
              fontWeight: 500,
              color: D.heading,
              marginBottom: 6,
            }}
          >
            No documents yet
          </div>{" "}
          <div style={{ fontSize: 14, color: D.muted, marginBottom: 16 }}>
            Upload SOPs, onboarding packets, offer letters, and other internal
            documents.
          </div>{" "}
          <EmptyUploadAction
            mobileActionTarget={mobileActionTarget}
            showArchived={showArchived}
            onClick={() => setShowUpload(true)}
          />{" "}
        </div>
      ))}
    </div>
  );
}

const ConfirmedDocumentsTab = withStaffConfirmation(DocumentsTab);
export { ConfirmedDocumentsTab as DocumentsTab };
