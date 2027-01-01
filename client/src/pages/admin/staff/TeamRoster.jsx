// admin-ui-standard: v1
import { useState } from "react";
import { ChevronRight } from "lucide-react";
import { SearchInput, Table, TBody, TD, TH, THead, TR, UiSurface, cn } from "../../../components/ui";
import { HoldUntilFresh, PhoneListLoading } from "../../../hooks/usePhoneListReturn";
import { formatPhone } from "../../../lib/formatPhone";
import { matchesEquipmentSearch } from "../EquipmentListFilters";
import { CountTab } from "../inventoryCompactHelpers";
import "../inventoryCompact.css";
import { RosterPerson, gmailHref, outside, personActions, personParts, phoneHref } from "./RosterPerson";
import { WorkIdDialog } from "./WorkIdDialog";
import { ROSTER_FILTERS, roleWords, rowNote, searchText, statusOf } from "./rosterWords";

// The Roster's list of staff, laid out like the products in Inventory: one line per person, and a tap
// opens the rest in place. TeamTab owns the data and every action; this file only shows them.

const TONE = { warn: "text-warn-fg", alert: "text-alert-fg" };
const CELL_LINK = "u-focus-ring inline-flex min-h-11 items-center text-ink-primary underline underline-offset-2";
const keepClosed = (event) => event.stopPropagation(); // a link in a row opens its app, not the row

function TechAvatar({ tech }) {
  // The name sits beside the picture, so the picture itself says nothing more.
  if (tech.avatar_url) return <img src={tech.avatar_url} alt="" className="size-10 shrink-0 rounded-full object-cover" />;
  const initials = (tech.name || "?").split(/\s+/).filter(Boolean).slice(0, 2).map((n) => n.charAt(0).toUpperCase()).join("");
  return (
    <span aria-hidden="true" className="grid size-10 shrink-0 place-items-center rounded-full bg-zinc-100 text-14 font-medium text-ink-secondary">
      {initials}
    </span>
  );
}

function RowNote({ note, opens }) {
  const [words, day, tone] = note || [];
  return (
    <span className="inv-stock-cell-inner">
      {words && (
        <span className="inv-stock-values">
          <span className={tone ? cn("inv-stock-low", TONE[tone]) : "text-14 text-ink-secondary"}>{words}</span>
          {day && <span className="text-14 text-ink-secondary">{day}</span>}
        </span>
      )}
      {opens && <ChevronRight size={16} aria-hidden="true" className="inv-row-chevron" />}
    </span>
  );
}

function PersonRow({ tech: t, view, actions, open, onToggle }) {
  const role = roleWords(t);
  const opens = personActions(t, view, actions).length > 0 || personParts(t, view).length > 0;
  const name = (
    <>
      <span className={cn("inv-row-name", statusOf(t) === "inactive" && "inv-row-inactive")}>{t.name}</span>
      <span className="inv-row-meta">{role}</span>
    </>
  );
  return (
    <>
      <TR data-expanded={open} onClick={opens ? onToggle : undefined} className={cn("inv-product-row", opens && "cursor-pointer")}>
        <TD className="inv-cell-name">
          <div className="flex items-center gap-[10px]">
            <TechAvatar tech={t} />
            {opens
              ? <button type="button" aria-label={t.name} aria-expanded={open} className="inv-row-toggle u-focus-ring">{name}</button>
              : <span className="inv-row-toggle cursor-default">{name}</span>}
          </div>
        </TD>
        <TD className="inv-cell-category">{role}</TD>
        {view.isAdmin && (
          <>
            <TD className="inv-cell-category u-nums">{t.phone && <a href={phoneHref(t.phone)} onClick={keepClosed} className={CELL_LINK}>{formatPhone(t.phone)}</a>}</TD>
            <TD className="inv-cell-category">{t.email && <a href={gmailHref(t.email)} {...outside} onClick={keepClosed} className={CELL_LINK}>{t.email}</a>}</TD>
          </>
        )}
        <TD className="inv-cell-stock"><RowNote note={rowNote(t, view.isAdmin)} opens={opens} /></TD>
      </TR>
      {open && opens && (
        <TR className="inv-expanded-row"><TD colSpan={view.isAdmin ? 5 : 3}><RosterPerson tech={t} view={view} actions={actions} /></TD></TR>
      )}
    </>
  );
}

function PeopleTable({ rows, view, actions, opened, setOpened }) {
  return (
    <div className="inv-products-table-wrap">
      <Table aria-label="Technicians" overflow="visible" className="inv-products-table w-full">
        <THead>
          <TR>
            {["Name", "Role", ...(view.isAdmin ? ["Phone", "Email"] : []), "Status"].map((head) => <TH key={head}>{head}</TH>)}
          </TR>
        </THead>
        <TBody>
          {rows.map((t) => (
            <PersonRow key={t.id} tech={t} view={view} actions={actions} open={opened === t.id} onToggle={() => setOpened(opened === t.id ? null : t.id)} />
          ))}
        </TBody>
      </Table>
    </div>
  );
}

// view: { isAdmin, ownStaffId, uploadingId, workDaysEnabled, shiftHoursEnabled, payrollAvailable, onOpenPayroll }
// actions: { onEdit, onEarnings, onCapabilities, onPhoto, onHire, onDeactivate, onActivate }
// held: the rows are the last copy, and the server has not answered yet.
export function TeamRoster({ techs, loading, held, loadFailed, view, actions }) {
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("all");
  const [opened, setOpened] = useState(null);
  const [workIdTech, setWorkIdTech] = useState(null);
  if (!loading && !techs.length) {
    // A failed first read has its own notice above; it is not an empty team.
    return loadFailed ? null : <UiSurface density="comfortable"><p className="m-0 text-ui-body text-ink-secondary">No technicians found</p></UiSurface>;
  }
  const inFilter = ROSTER_FILTERS.find(([key]) => key === filter)[2];
  const rows = techs.filter((t) => inFilter(t) && matchesEquipmentSearch(searchText(t), search, ["text"]));
  return (
    <UiSurface density="comfortable" className="inv-compact min-w-0">
      <div className="inv-search-sticky">
        <SearchInput aria-label="Search staff" value={search} onChange={(e) => setSearch(e.target.value)} />
        {/* The server sends a technician active coworkers only, so there is nothing to sort by. */}
        {view.isAdmin && (
          <div className="inv-tabs-row u-scroll-strip" role="group" aria-label="Staff view">
            {ROSTER_FILTERS.map(([key, label, match]) => {
              const count = techs.filter(match).length;
              return <CountTab key={key} label={label} value={count} showCount={!loading && count > 0} alert={key === "attention" && count > 0} active={filter === key} onClick={() => setFilter(key)} />;
            })}
          </div>
        )}
      </div>
      {loading ? <PhoneListLoading>Loading the team…</PhoneListLoading> : <HoldUntilFresh held={held}>
        {rows.length
          ? <PeopleTable rows={rows} view={view} actions={{ ...actions, onWorkId: setWorkIdTech }} opened={opened} setOpened={setOpened} />
          : <p role="status" className="m-0 py-8 text-center text-ui-body text-ink-secondary">No one found</p>}
      </HoldUntilFresh>}
      {workIdTech && <WorkIdDialog tech={workIdTech} onClose={() => setWorkIdTech(null)} />}
    </UiSurface>
  );
}
