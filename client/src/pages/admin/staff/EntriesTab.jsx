// admin-ui-standard: v1
import { withStaffConfirmation } from "./withStaffConfirmation";
import { useState, useEffect, useCallback, useRef } from "react";
import KeptRows from "../../../components/admin/KeptRows";
import ActionSlider from "../../../components/admin/ActionSlider";
import { AdminMobileAction } from "../../../components/admin/AdminMobileActionSlot";
import MobileListFilters from "../../../components/admin/MobileListFilters";
import {
  ActionFeedback, Badge, Button, Field, Input, Select, Table, TablePagination, TBody, TD, TH, THead, TR, UiSurface,
} from "../../../components/ui";
import useIsMobile from "../../../hooks/useIsMobile";
import useKeptRead from "../../../hooks/useKeptRead";
import { AddShiftDialog, EditEntryDialog, ENTRY_TYPES } from "./EntryDialogs";
import { ANY_WIDTH, PHONE_HIDDEN, STATUS_TONE, adminFetch, entryDay, fmtHrs, sentenceCase, timeRange } from "./staffShared";

const AUTO_CLOCK_IN_SOURCES = new Set(["truck_gps", "geofence_auto"]);
const ENTRY_STATUSES = ["active", "completed", "edited", "voided"];
const NO_FILTERS = { technicianId: "", startDate: "", endDate: "", entryType: "", status: "" };

const LIMIT = 30;
const NO_ENTRIES = [];
function entriesQuery(filters, page) {
  const params = new URLSearchParams({ limit: LIMIT, offset: page * LIMIT });
  ["technicianId", "startDate", "endDate", "entryType", "status"].forEach((key) => {
    if (filters[key]) params.set(key, filters[key]);
  });
  return params.toString();
}

function EntriesAddAction({ mobileActionTarget, onAdd }) {
  return (
    <AdminMobileAction target={mobileActionTarget} onClick={onAdd} label="Shift" aria-label="Add missed shift">
      <div className="flex justify-end">
        <Button aria-label="Add missed shift" onClick={onAdd}>+ Shift</Button>
      </div>
    </AdminMobileAction>
  );
}

// One entry: a card on a phone under its type and day, a table row on a desktop.
function EntryRow({ entry: e, onEdit, onVoid }) {
  const voided = e.status === "voided";
  const day = e.clock_in ? entryDay(e.clock_in) : "no date";
  const spoken = `${String(e.entry_type).replace(/_/g, " ")}, ${day}, ${e.tech_name || "no tech"}`;
  const customer = [e.customer_first_name, e.customer_last_name].filter(Boolean).join(" ");
  const job = [customer, e.service_type || e.job_service_type].filter(Boolean).join(", ");
  return (
    <TR className={voided ? "opacity-60" : undefined}>
      <TD className="font-medium min-[1101px]:whitespace-nowrap">{sentenceCase(e.entry_type)}, {day}</TD>
      <TD data-label="Tech">{e.tech_name || "--"}</TD>
      <TD data-label="Time" className="min-[1101px]:whitespace-nowrap">{e.clock_in ? timeRange(e) : "--"}</TD>
      <TD data-label="Hours" nums align="right">{e.duration_minutes ? fmtHrs(e.duration_minutes) : "--"}</TD>
      <TD data-label="Job">{job || "--"}</TD>
      <TD data-label="Notes" className={e.notes ? "" : PHONE_HIDDEN}>
        <span className="min-[1101px]:line-clamp-2 min-[1101px]:max-w-64">{e.notes || "--"}</span>
      </TD>
      <TD data-label="Status">
        <span className="inline-flex flex-wrap gap-x-3 gap-y-1">
          <Badge tone={STATUS_TONE[e.status]}>{sentenceCase(e.status)}</Badge>
          {e.approval_status === "approved" && (
            <Badge tone="strong" title="Unlock the week in Timesheets before you edit or void this entry.">Approved week</Badge>
          )}
          {AUTO_CLOCK_IN_SOURCES.has(e.source) && (
            <Badge title="Clocked in automatically from truck GPS arrival" data-testid="auto-clock-in-badge">GPS clock-in</Badge>
          )}
        </span>
      </TD>
      {/* A crowded desktop table would squeeze the pair to one letter a line: keep the labels whole there. */}
      <TD className="min-[1101px]:whitespace-nowrap">
        {!voided && (
          <ActionSlider
            label={`Actions for ${spoken}`}
            actions={[
              { key: "edit", label: "Edit", "aria-label": `Edit ${spoken}`, onClick: () => onEdit(e) },
              { key: "void", label: "Void", quiet: true, "aria-label": `Void ${spoken}`, onClick: () => onVoid(e.id) },
            ]}
          />
        )}
      </TD>
    </TR>
  );
}

function EntryFilters({ filters, techs, setFilter }) {
  return (
    <>
      <Field label="Tech">
        <Select value={filters.technicianId} onChange={setFilter("technicianId")}>
          <option value="">All techs</option>
          {techs.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </Select>
      </Field>
      <Field label="From">
        <Input type="date" value={filters.startDate} onChange={setFilter("startDate")} />
      </Field>
      <Field label="To">
        <Input type="date" value={filters.endDate} onChange={setFilter("endDate")} />
      </Field>
      <Field label="Type">
        <Select value={filters.entryType} onChange={setFilter("entryType")}>
          <option value="">All types</option>
          {ENTRY_TYPES.map((t) => <option key={t} value={t}>{sentenceCase(t)}</option>)}
        </Select>
      </Field>
      <Field label="Status">
        <Select value={filters.status} onChange={setFilter("status")}>
          <option value="">All statuses</option>
          {ENTRY_STATUSES.map((t) => <option key={t} value={t}>{sentenceCase(t)}</option>)}
        </Select>
      </Field>
    </>
  );
}

function EntriesTab({ confirm, showToast, onOpenApprovals, mobileActionTarget = null }) {
  const [page, setPage] = useState(0);
  const [filters, setFilters] = useState(NO_FILTERS);
  const [editModal, setEditModal] = useState(null);
  const [addOpen, setAddOpen] = useState(false);
  const [techs, setTechs] = useState([]);
  const isMobile = useIsMobile();
  const query = entriesQuery(filters, page);
  const read = useKeptRead(`staff:entries:${query}`, () => adminFetch(`/admin/timetracking/entries?${query}`), ANY_WIDTH);
  const load = read.reread;
  const entries = read.value?.entries || NO_ENTRIES;
  // The paging row stays in place while another page is read.
  const totalRef = useRef(0);
  if (read.value) totalRef.current = read.value.total || 0;
  const total = read.error ? 0 : totalRef.current;

  useEffect(() => {
    adminFetch("/admin/timetracking")
      .then((r) => setTechs(r.allTechs || []))
      .catch(() => {});
  }, []);

  const handleVoid = useCallback(
    async (id) => {
      if (!(await confirm("The day and week totals are worked out again without it. If the technician signed off the week, they must sign again.", { title: "Void this entry?", confirmLabel: "Void entry" }))) return;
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
  const setFilter = (key) => (event) => {
    setFilters((f) => ({ ...f, [key]: event.target.value }));
    setPage(0);
  };
  const filterFields = <EntryFilters filters={filters} techs={techs} setFilter={setFilter} />;

  return (
    <UiSurface density="comfortable" className="grid gap-4">
      <EntriesAddAction mobileActionTarget={mobileActionTarget} onAdd={() => setAddOpen(true)} />
      {isMobile ? (
        <MobileListFilters
          searchLabel="Time entries"
          activeFilterCount={Object.values(filters).filter(Boolean).length}
          onClearFilters={() => {
            setFilters(NO_FILTERS);
            setPage(0);
          }}
        >
          {filterFields}
        </MobileListFilters>
      ) : (
        <div className="grid grid-cols-[repeat(auto-fit,minmax(160px,1fr))] items-end gap-3">{filterFields}</div>
      )}
      <KeptRows read={read} what="entries" failed={(_why, retry) => <ActionFeedback error onRetry={retry}>Could not load the entries.</ActionFeedback>}>
      {entries.length === 0 ? <p className="text-ui-body text-ink-secondary">No entries found</p> : (
        <Table aria-label="Time entries" layout="records" className="[&_td]:align-middle">
          <THead>
            <TR>
              <TH>Entry</TH>
              <TH>Tech</TH>
              <TH>Time</TH>
              <TH align="right">Hours</TH>
              <TH>Job</TH>
              <TH>Notes</TH>
              <TH>Status</TH>
              <TH><span className="sr-only">Actions</span></TH>
            </TR>
          </THead>
          <TBody>
            {entries.map((e) => <EntryRow key={e.id} entry={e} onEdit={setEditModal} onVoid={handleVoid} />)}
          </TBody>
        </Table>
      )}
      </KeptRows>
      {total > 0 && (
        <TablePagination
          label="Time entries"
          page={page + 1}
          totalPages={totalPages}
          total={total}
          pageSize={LIMIT}
          onPageChange={(next) => setPage(next - 1)}
          itemLabel="entries"
          disabled={!read.fresh}
        />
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
    </UiSurface>
  );
}

const ConfirmedEntriesTab = withStaffConfirmation(EntriesTab);
export { ConfirmedEntriesTab as EntriesTab };
