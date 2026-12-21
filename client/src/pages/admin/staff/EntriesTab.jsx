// admin-ui-standard: v1
import { withStaffConfirmation } from "./withStaffConfirmation";
import { useState, useEffect, useCallback, useRef } from "react";
import { AdminMobileAction } from "../../../components/admin/AdminMobileActionSlot";
import { formatETTime, formatETDate } from "../../../lib/timezone";
import { AddShiftDialog, EditEntryDialog } from "./EntryDialogs";
import {
  D, MONO, STATUS_COLORS, TYPE_COLORS, tint,
  adminFetch, sCard, sBtn, sBadge, sInput, fmtHrs, thStyle, tdStyle,
} from "./staffShared";

// =============================================================================
// ENTRIES TAB
// =============================================================================
const AUTO_CLOCK_IN_SOURCES = new Set(["truck_gps", "geofence_auto"]);

function EntriesAddAction({ mobileActionTarget, onAdd }) {
  return (
    <AdminMobileAction target={mobileActionTarget} onClick={onAdd} label="Add missed shift">
      <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 12 }}>
        <button onClick={onAdd} style={sBtn(D.teal, D.white)}>
          Add missed shift
        </button>
      </div>
    </AdminMobileAction>
  );
}

function EntriesTab({ confirm, showToast, onOpenApprovals, mobileActionTarget = null }) {
  const [entries, setEntries] = useState([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [filters, setFilters] = useState({
    technicianId: "",
    startDate: "",
    endDate: "",
    entryType: "",
    status: "",
  });
  const [loading, setLoading] = useState(true);
  const [editModal, setEditModal] = useState(null);
  const [addOpen, setAddOpen] = useState(false);
  const [techs, setTechs] = useState([]);
  const LIMIT = 30;
  // Only the newest request may write rows or clear "Loading...", so a slow
  // response for an earlier filter cannot replace the current results.
  const loadSequence = useRef(0);

  const load = useCallback(async () => {
    const sequence = ++loadSequence.current;
    setLoading(true);
    try {
      const params = new URLSearchParams();
      params.set("limit", LIMIT);
      params.set("offset", page * LIMIT);
      if (filters.technicianId)
        params.set("technicianId", filters.technicianId);
      if (filters.startDate) params.set("startDate", filters.startDate);
      if (filters.endDate) params.set("endDate", filters.endDate);
      if (filters.entryType) params.set("entryType", filters.entryType);
      if (filters.status) params.set("status", filters.status);
      const res = await adminFetch(
        `/admin/timetracking/entries?${params.toString()}`,
      );
      if (sequence !== loadSequence.current) return;
      setEntries(res.entries || []);
      setTotal(res.total || 0);
    } catch (e) {
      if (sequence !== loadSequence.current) return;
      showToast("Failed to load entries");
    }
    setLoading(false);
  }, [page, filters]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    adminFetch("/admin/timetracking")
      .then((r) => setTechs(r.allTechs || []))
      .catch(() => {});
  }, []);

  const handleVoid = useCallback(
    async (id) => {
      if (!(await confirm("Void this entry?", { confirmLabel: "Void entry" }))) return;
      try {
        await adminFetch(`/admin/timetracking/entries/${id}`, {
          method: "DELETE",
          body: { reason: "Admin voided from UI" },
        });
        showToast("Entry voided");
        load();
      } catch (e) {
        // The server's own refusal (an approved or paid week, ...) says what
        // to do next; a bare "failed" does not.
        showToast(`Void failed: ${e.data?.error || e.message}`);
      }
    },
    [confirm, load],
  );

  // Returns the server's refusal (an approved or paid week, an entry changed
  // meanwhile, ...) so the form shows it and keeps the draft open.
  const handleEdit = useCallback(
    async (formData) => {
      try {
        await adminFetch(`/admin/timetracking/entries/${formData.id}`, {
          method: "PUT",
          body: formData,
        });
        showToast("Entry updated");
        setEditModal(null);
        load();
        return null;
      } catch (e) {
        return e.data?.error || "Could not save the entry";
      }
    },
    [load],
  );

  // Add a shift the technician never clocked. Returns the server's reason when
  // it refuses (overlap, approved or paid week, ...) so the form can show it.
  const handleAdd = useCallback(
    async (payload) => {
      try {
        await adminFetch("/admin/timetracking/entries", {
          method: "POST",
          body: payload,
        });
        showToast("Shift added");
        setAddOpen(false);
        load();
        return null;
      } catch (e) {
        return e.data?.error || "Could not add the shift";
      }
    },
    [load],
  );

  const totalPages = Math.ceil(total / LIMIT);

  return (
    <div>
      <EntriesAddAction mobileActionTarget={mobileActionTarget} onAdd={() => setAddOpen(true)} />
      {/* Filters */}
      <div
        style={{
          ...sCard,
          display: "flex",
          gap: 8,
          flexWrap: "wrap",
          alignItems: "flex-end",
        }}
      >
        <div style={{ minWidth: 120 }}>
          <label
            style={{
              fontSize: 14,
              color: D.muted,
              display: "block",
              marginBottom: 2,
            }}
          >
            Tech
          </label>{" "}
          <select
            value={filters.technicianId}
            onChange={(e) => {
              setFilters((f) => ({ ...f, technicianId: e.target.value }));
              setPage(0);
            }}
            style={sInput}
          >
            {" "}
            <option value="">All</option>
            {techs.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>{" "}
        </div>{" "}
        <div style={{ minWidth: 120 }}>
          {" "}
          <label
            style={{
              fontSize: 14,
              color: D.muted,
              display: "block",
              marginBottom: 2,
            }}
          >
            Start Date
          </label>{" "}
          <input
            type="date"
            value={filters.startDate}
            onChange={(e) => {
              setFilters((f) => ({ ...f, startDate: e.target.value }));
              setPage(0);
            }}
            style={sInput}
          />{" "}
        </div>{" "}
        <div style={{ minWidth: 120 }}>
          {" "}
          <label
            style={{
              fontSize: 14,
              color: D.muted,
              display: "block",
              marginBottom: 2,
            }}
          >
            End Date
          </label>{" "}
          <input
            type="date"
            value={filters.endDate}
            onChange={(e) => {
              setFilters((f) => ({ ...f, endDate: e.target.value }));
              setPage(0);
            }}
            style={sInput}
          />{" "}
        </div>{" "}
        <div style={{ minWidth: 100 }}>
          {" "}
          <label
            style={{
              fontSize: 14,
              color: D.muted,
              display: "block",
              marginBottom: 2,
            }}
          >
            Type
          </label>{" "}
          <select
            value={filters.entryType}
            onChange={(e) => {
              setFilters((f) => ({ ...f, entryType: e.target.value }));
              setPage(0);
            }}
            style={sInput}
          >
            {" "}
            <option value="">All</option>
            {["shift", "job", "break", "drive", "admin_time"].map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>{" "}
        </div>{" "}
        <div style={{ minWidth: 100 }}>
          {" "}
          <label
            style={{
              fontSize: 14,
              color: D.muted,
              display: "block",
              marginBottom: 2,
            }}
          >
            Status
          </label>{" "}
          <select
            value={filters.status}
            onChange={(e) => {
              setFilters((f) => ({ ...f, status: e.target.value }));
              setPage(0);
            }}
            style={sInput}
          >
            {" "}
            <option value="">All</option>
            {["active", "completed", "edited", "voided"].map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>{" "}
        </div>{" "}
      </div>
      {/* Entries table */}
      <div className="ui-records-table staff-entries" style={{ overflowX: "auto" }}>
        <table
          style={{ width: "100%", borderCollapse: "collapse", fontSize: 14 }}
        >
          <thead>
            <tr style={{ background: D.card }}>
              {[
                "Date",
                "Tech",
                "Type",
                "Clock In",
                "Clock Out",
                "Duration",
                "Customer",
                "Service",
                "Notes",
                "Status",
                "Actions",
              ].map((h) => (
                <th key={h} style={thStyle}>
                  {h}
                </th>
              ))}
            </tr>{" "}
          </thead>{" "}
          <tbody>
            {loading ? (
              <tr className="ui-table-row">
                <td className="ui-table-cell"
                  colSpan={11}
                  style={{ ...tdStyle, textAlign: "center", color: D.muted }}
                >
                  Loading...
                </td>
              </tr>
            ) : entries.length === 0 ? (
              <tr className="ui-table-row">
                <td className="ui-table-cell"
                  colSpan={11}
                  style={{ ...tdStyle, textAlign: "center", color: D.muted }}
                >
                  No entries found
                </td>
              </tr>
            ) : (
              entries.map((e) => (
                <tr className="ui-table-row"
                  key={e.id}
                  style={{
                    borderBottom: `1px solid ${D.border}`,
                    opacity: e.status === "voided" ? 0.5 : 1,
                  }}
                >
                  <td className="ui-table-cell" data-label="Date" style={tdStyle}>
                    {e.clock_in ? formatETDate(e.clock_in) : "--"}
                  </td>{" "}
                  <td className="ui-table-cell" data-label="Tech" style={tdStyle}>{e.tech_name || "--"}</td>{" "}
                  <td className="ui-table-cell" data-label="Type" style={tdStyle}>
                    <span
                      style={sBadge(
                        tint(TYPE_COLORS[e.entry_type] || D.muted),
                        TYPE_COLORS[e.entry_type] || D.muted,
                      )}
                    >
                      {e.entry_type}
                    </span>
                    {AUTO_CLOCK_IN_SOURCES.has(e.source) && (
                      <span
                        title="Clocked in automatically from truck GPS arrival"
                        data-testid="auto-clock-in-badge"
                        style={{ ...sBadge(tint(D.muted), D.muted), marginLeft: 4 }}
                      >
                        GPS in
                      </span>
                    )}
                  </td>{" "}
                  <td className="ui-table-cell" data-label="Clock In" style={{ ...tdStyle, fontFamily: MONO, fontSize: 14 }}>
                    {e.clock_in ? formatETTime(e.clock_in) : "--"}
                  </td>{" "}
                  <td className="ui-table-cell" data-label="Clock Out" style={{ ...tdStyle, fontFamily: MONO, fontSize: 14 }}>
                    {e.clock_out ? formatETTime(e.clock_out) : "--"}
                  </td>{" "}
                  <td className="ui-table-cell" data-label="Duration" style={{ ...tdStyle, fontFamily: MONO }}>
                    {e.duration_minutes ? fmtHrs(e.duration_minutes) : "--"}
                  </td>{" "}
                  <td className="ui-table-cell" data-label="Customer" style={tdStyle}>
                    {e.customer_first_name
                      ? `${e.customer_first_name} ${e.customer_last_name || ""}`.trim()
                      : "--"}
                  </td>{" "}
                  <td className="ui-table-cell" data-label="Service" style={tdStyle}>
                    {e.service_type || e.job_service_type || "--"}
                  </td>{" "}
                  <td className="ui-table-cell" data-label="Notes"
                    style={{
                      ...tdStyle,
                      maxWidth: 120,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {e.notes || "--"}
                  </td>{" "}
                  <td className="ui-table-cell" data-label="Status" style={tdStyle}>
                    <span
                      style={sBadge(
                        tint(STATUS_COLORS[e.status] || D.muted),
                        STATUS_COLORS[e.status] || D.muted,
                      )}
                    >
                      {e.status}
                    </span>
                    {e.approval_status === "approved" && (
                      <span
                        title="This entry's week is approved. Unlock the week in Approvals before you edit or void it."
                        style={{ ...sBadge(tint(D.green), D.green), marginLeft: 4 }}
                      >
                        approved
                      </span>
                    )}
                  </td>{" "}
                  <td className="ui-table-cell" style={tdStyle}>
                    {e.status !== "voided" && (
                      <div className="staff-entry-actions" style={{ display: "flex", gap: 4 }}>
                        <button
                          onClick={() => setEditModal(e)}
                          style={sBtn(D.teal, D.white)}
                          title="Edit"
                        >
                          Edit
                        </button>{" "}
                        <button
                          onClick={() => handleVoid(e.id)}
                          style={sBtn("transparent", D.muted)}
                          title="Void"
                        >
                          Void
                        </button>{" "}
                      </div>
                    )}
                  </td>{" "}
                </tr>
              ))
            )}
          </tbody>{" "}
        </table>{" "}
      </div>
      {/* Pagination */}
      {totalPages > 1 && (
        <div
          style={{
            display: "flex",
            justifyContent: "center",
            gap: 8,
            marginTop: 12,
          }}
        >
          {" "}
          <button
            disabled={page === 0}
            onClick={() => setPage((p) => p - 1)}
            style={sBtn(D.card, D.text)}
          >
            Prev
          </button>{" "}
          <span style={{ color: D.muted, fontSize: 14, padding: "8px 0" }}>
            Page {page + 1} of {totalPages} ({total} entries)
          </span>{" "}
          <button
            disabled={page >= totalPages - 1}
            onClick={() => setPage((p) => p + 1)}
            style={sBtn(D.card, D.text)}
          >
            Next
          </button>{" "}
        </div>
      )}

      {editModal && (
        <EditEntryDialog
          entry={editModal}
          onClose={() => setEditModal(null)}
          onSave={handleEdit}
          onOpenApprovals={onOpenApprovals}
        />
      )}
      {addOpen && (
        <AddShiftDialog
          techs={techs}
          defaultTechId={filters.technicianId}
          onClose={() => setAddOpen(false)}
          onSave={handleAdd}
        />
      )}
    </div>
  );
}

const ConfirmedEntriesTab = withStaffConfirmation(EntriesTab);
export { ConfirmedEntriesTab as EntriesTab };
