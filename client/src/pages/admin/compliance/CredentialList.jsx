// admin-ui-standard: v1
import { useState } from "react";
import { ChevronRight } from "lucide-react";
import ActionSlider from "../../../components/admin/ActionSlider";
import { SearchInput, Table, TBody, TD, TH, THead, TR, cn } from "../../../components/ui";
import { formatETDate, formatETDateOnly } from "../../../lib/timezone";
import { matchesEquipmentSearch } from "../EquipmentListFilters";
import { CountTab, DetailSection } from "../inventoryCompactHelpers";
import "../inventoryCompact.css";

// The Credentials list, laid out like the products in Inventory: one line per credential, and a tap opens
// the rest in place. CredentialsPage owns the data and every action; this file only shows them.

export const TYPE_LABELS = {
  license: "License",
  insurance: "Insurance",
  certification: "Certification",
  registration: "Registration",
};
const FULL_DATE = { month: "short", day: "numeric", year: "numeric" };
const fullDay = (ymd) => formatETDateOnly(ymd, FULL_DATE);
const typeOf = (row) => TYPE_LABELS[row.credentialType] || row.credentialType;
// The public feed sends active, public credentials only.
export const customersSeeIt = (row) => Boolean(row.isPublic) && row.status === "active" && !row.archivedAt;

const SAVED_STATUS = {
  expired: ["Expired", "alert"],
  pending_renewal: ["Pending renewal", "warn"],
  revoked: ["Revoked"],
};
// [words, tone] for the expiry. `daysUntilExpiration` is the server's count of Eastern calendar days to the
// expiry day; a credential is valid through that day (0).
function expiryWords({ daysUntilExpiration: days, status }) {
  if (SAVED_STATUS[status]) return SAVED_STATUS[status];
  if (days == null) return ["No expiry date"];
  if (days < 0) return SAVED_STATUS.expired;
  if (days === 0) return ["Expires today", "alert"];
  if (days <= 60) return [`Expires in ${days} ${days === 1 ? "day" : "days"}`, "warn"];
  return ["Expires"];
}

// The right side of a row: [words, date, tone].
function rowNote(row) {
  if (row.archivedAt) return ["Archived", formatETDate(row.archivedAt, FULL_DATE)];
  const [words, tone] = expiryWords(row);
  return [words, fullDay(row.expirationDate), tone];
}

const FILTERS = [
  ["all", "All", (row) => !row.archivedAt, "No credentials yet"],
  ["attention", "Attention", (row) => !row.archivedAt && Boolean(expiryWords(row)[1]), "Nothing needs attention"],
  ["archived", "Archived", (row) => Boolean(row.archivedAt), "Nothing archived"],
];
const searchRow = (row) => ({ text: [row.displayName, typeOf(row), row.credentialNumber, row.issuingAuthority, row.holderName].filter(Boolean).join(" ") });

const TONE = { warn: "text-warn-fg", alert: "text-alert-fg" };

// Label on the left and a short answer on the right; `long` puts the answer on its own line below.
function Line({ label, long, children }) {
  if (!children) return null;
  return (
    <div className="inv-line">
      <span className="text-ink-secondary">{label}</span>
      {long
        ? <span className="col-span-full text-ink-primary [overflow-wrap:anywhere]">{children}</span>
        : <span className="text-right font-medium [overflow-wrap:anywhere]">{children}</span>}
    </div>
  );
}

// What the row itself does not say. An empty section is left out.
function Details({ row }) {
  const shown = customersSeeIt(row);
  const about = row.issuedDate || row.jurisdictions?.length || row.holderName || row.issuingAuthority || (row.archivedAt && row.expirationDate);
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-x-8 xl:grid-cols-3">
      {about && <DetailSection title="Credential">
        <div>
          <Line label="Issued">{fullDay(row.issuedDate)}</Line>
          {/* An archived row's line shows its archive date, so the expiry is named here. */}
          <Line label="Expires">{row.archivedAt && fullDay(row.expirationDate)}</Line>
          <Line label="States">{(row.jurisdictions || []).join(", ")}</Line>
          <Line label="Held by" long>{row.holderName}</Line>
          <Line label="Issued by" long>{row.issuingAuthority}</Line>
        </div>
      </DetailSection>}
      <DetailSection title="Customers">
        <div>
          <Line label="Shown to customers">{shown ? "Yes" : "No"}</Line>
          <Line label="Short wording" long>{row.displayFormatShort}</Line>
          <Line label="Long wording" long>{row.displayFormatLong}</Line>
          <Line label="Legal wording" long>{row.displayFormatLegal}</Line>
        </div>
      </DetailSection>
      {row.notes && <DetailSection title="Notes"><p className="m-0 whitespace-pre-wrap text-ui-body [overflow-wrap:anywhere]">{row.notes}</p></DetailSection>}
    </div>
  );
}

function rowActions(row, busyId, { onEdit, onArchive, onRestore }) {
  const busy = busyId !== null;
  if (row.archivedAt) return [{ key: "restore", label: "Restore", loading: busyId === row.id, disabled: busy, onClick: () => onRestore(row) }];
  return [
    { key: "edit", label: "Edit", onClick: (event) => onEdit(event, row) },
    { key: "archive", label: "Archive", quiet: true, disabled: busy, onClick: () => onArchive(row) },
  ];
}

function CredentialRow({ row, open, onToggle, busyId, actions }) {
  const [words, date, tone] = rowNote(row);
  return (
    <>
      <TR data-expanded={open} onClick={onToggle} className="inv-product-row cursor-pointer">
        <TD className="inv-cell-name">
          <button type="button" aria-label={row.displayName} aria-expanded={open} className="inv-row-toggle u-focus-ring">
            <span className={cn("inv-row-name", row.archivedAt && "inv-row-inactive")}>{row.displayName}</span>
            <span className="inv-row-meta u-nums">{typeOf(row)} · {row.credentialNumber}</span>
          </button>
        </TD>
        <TD className="inv-cell-category">{typeOf(row)}</TD>
        <TD className="inv-cell-category u-nums">{row.credentialNumber}</TD>
        <TD className="inv-cell-category">{row.issuingAuthority}</TD>
        <TD className="inv-cell-stock">
          <span className="inv-stock-cell-inner">
            <span className="inv-stock-values u-nums">
              <span className={tone ? cn("inv-stock-low", TONE[tone]) : cn("text-14 text-ink-secondary", words === "Expires" && "xl:hidden")}>{words}</span>
              {date && <span className="text-14 text-ink-secondary">{date}</span>}
            </span>
            <ChevronRight size={16} aria-hidden="true" className="inv-row-chevron" />
          </span>
        </TD>
      </TR>
      {open && (
        <TR className="inv-expanded-row">
          <TD colSpan={5}>
            <div className="px-3 pb-3 xl:px-4">
              <ActionSlider className="py-3" label={`Actions for ${row.displayName}`} actions={rowActions(row, busyId, actions)} />
              <Details row={row} />
            </div>
          </TD>
        </TR>
      )}
    </>
  );
}

// actions: { onEdit(event, row), onArchive(row), onRestore(row) }. busyId: the row an archive or restore is running for.
export function CredentialList({ rows, busyId, actions }) {
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("all");
  const [opened, setOpened] = useState(null);
  const [, , inFilter, emptyWords] = FILTERS.find(([key]) => key === filter);
  const shown = rows.filter((row) => inFilter(row) && matchesEquipmentSearch(searchRow(row), search, ["text"]))
    .sort((a, b) => String(a.displayName || "").localeCompare(String(b.displayName || "")));
  return (
    <div className="inv-compact min-w-0">
      <div className="inv-search-sticky">
        <SearchInput aria-label="Search credentials" value={search} onChange={(event) => setSearch(event.target.value)} />
        <div className="inv-tabs-row u-scroll-strip" role="group" aria-label="Credentials view">
          {FILTERS.map(([key, label, match]) => {
            const count = rows.filter(match).length;
            return <CountTab key={key} label={label} value={count} showCount alert={key === "attention" && count > 0} active={filter === key} onClick={() => setFilter(key)} />;
          })}
        </div>
      </div>
      {shown.length === 0 && <p role="status" className="m-0 py-8 text-center text-ui-body text-ink-secondary">{search.trim() ? "Nothing found" : emptyWords}</p>}
      {shown.length > 0 && (
        <div className="inv-products-table-wrap">
          <Table aria-label="Credentials" overflow="visible" className="inv-products-table w-full">
            <THead><TR>{["Name", "Type", "Number", "Issued by", "Expires"].map((head) => <TH key={head}>{head}</TH>)}</TR></THead>
            <TBody>
              {shown.map((row) => (
                <CredentialRow key={row.id} row={row} open={opened === row.id} busyId={busyId} actions={actions} onToggle={() => setOpened(opened === row.id ? null : row.id)} />
              ))}
            </TBody>
          </Table>
        </div>
      )}
    </div>
  );
}
