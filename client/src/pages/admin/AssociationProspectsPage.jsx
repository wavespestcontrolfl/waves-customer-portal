// admin-ui-standard: v1
import { Fragment, useEffect, useState } from "react";
import {
  ActionFeedback, Card, CardBody, SearchInput, Table, TablePagination, THead, TBody, TR, TH, TD, UiSurface,
} from "../../components/ui";
import { adminFetch } from "../../lib/adminFetch";
import { formatETDate } from "../../lib/timezone";
import { requestReason } from "../../lib/requestReason";
import KeptRows from "../../components/admin/KeptRows";
import useKeptRead from "../../hooks/useKeptRead";

// Bids > HOAs (admin only, read only): every condo association, HOA and community district in our counties from public
// records, and the companies that manage them. Nothing here is sent to anyone and no AI is used.

const KINDS = { condo: "Condo", hoa: "HOA", district: "District" };
const SEARCH_WAIT_MS = 250;
// At 1100 px and under a row is a stacked record (the shared records layout): counts read left there.
const COUNT_CELL = "align-middle max-[1100px]:text-left";

async function api(path) {
  const res = await adminFetch(`/admin/prospects/associations${path}`);
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw Object.assign(new Error(requestReason(body.error, res.status)), { status: res.status });
  }
  return res.json().catch(() => { throw new Error("The answer could not be read."); });
}

const countText = (count) => Number(count || 0).toLocaleString("en-US");
const homesText = (homes) => (homes ? countText(homes) : "Unknown");

function CommunityTable({ rows, label, withManager }) {
  return (
    <Table aria-label={label} layout="records" className="min-[1101px]:min-w-[640px]">
      <THead>
        <TR>
          <TH>Community</TH>
          <TH>Type</TH>
          <TH>City</TH>
          <TH align="right" className="whitespace-nowrap">Est. homes</TH>
          {withManager && <TH>Mail goes to</TH>}
        </TR>
      </THead>
      <TBody>
        {rows.map((row) => (
          <TR key={row.id}>
            <TD className="font-medium text-zinc-900">{row.name}</TD>
            <TD data-label="Type">{KINDS[row.kind]}</TD>
            <TD data-label="City">{row.city || `${row.county} County`}</TD>
            <TD data-label="Est. homes" nums align="right" className={COUNT_CELL}>{homesText(row.homes)}</TD>
            {withManager && <TD data-label="Mail goes to">{[row.careOf, row.mailAddress].filter(Boolean).join(", ") || "Not listed"}</TD>}
          </TR>
        ))}
      </TBody>
    </Table>
  );
}

function Managed({ manager }) {
  const read = useKeptRead(`associations:managed:${manager.key}`, () => api(`/managed?manager=${encodeURIComponent(manager.key)}`), { anyWidth: true });
  return (
    <KeptRows read={read} what="communities" failed={(why, retry) => <ActionFeedback error onRetry={retry}>{why}</ActionFeedback>}>
      {read.value && <CommunityTable rows={read.value.rows} label={`Communities of ${manager.name}`} />}
    </KeptRows>
  );
}

function ManagerRow({ manager, isOpen, onToggle }) {
  const panelId = `manager-${manager.key.replace(/[^A-Z0-9]+/g, "-")}`;
  return (
    <Fragment>
      <TR className="cursor-pointer" onClick={onToggle}>
        <TD>
          <button
            type="button"
            className="u-focus-ring min-h-11 max-w-full border-0 bg-transparent p-0 text-left text-ui-body font-medium text-zinc-900"
            aria-expanded={isOpen}
            aria-controls={panelId}
            onClick={(event) => { event.stopPropagation(); onToggle(); }}
          >
            {manager.name}
          </button>
        </TD>
        <TD data-label="Communities" nums align="right" className={COUNT_CELL}>{countText(manager.associations)}</TD>
        <TD data-label="Est. homes" nums align="right" className={COUNT_CELL}>{homesText(manager.homes)}</TD>
        <TD data-label="Address" className="align-middle">{manager.address}</TD>
      </TR>
      {isOpen && <TR id={panelId} className="bg-zinc-50"><TD colSpan={4}><Managed manager={manager} /></TD></TR>}
    </Fragment>
  );
}

function ManagerTable({ rows }) {
  const [open, setOpen] = useState("");
  return (
    <Table aria-label="Managers" layout="records" className="min-[1101px]:min-w-[640px]">
      <THead>
        <TR>
          <TH>Manager</TH>
          <TH align="right">Communities</TH>
          <TH align="right" className="whitespace-nowrap">Est. homes</TH>
          <TH>Address</TH>
        </TR>
      </THead>
      <TBody>
        {rows.map((manager) => (
          <ManagerRow key={manager.key} manager={manager} isOpen={open === manager.key} onToggle={() => setOpen((now) => (now === manager.key ? "" : manager.key))} />
        ))}
      </TBody>
    </Table>
  );
}

function Found({ data, q, page, setPage }) {
  if (!data.readAt) return <div className="px-3 py-8 text-center text-ui-body text-ink-secondary">Public records not read yet</div>;
  if (!data.rows.length) return <div className="px-3 py-8 text-center text-ui-body text-ink-secondary">{q ? `Nothing matches “${q}”` : "No communities on file"}</div>;
  return (
    <>
      <Card>
        <CardBody className="p-0">
          {data.view === "managers" ? <ManagerTable rows={data.rows} /> : <CommunityTable rows={data.rows} label="Communities" withManager />}
        </CardBody>
      </Card>
      <TablePagination
        label={data.view === "managers" ? "Managers" : "Communities"}
        itemLabel={`${data.view}, read ${formatETDate(data.readAt, { month: "short", day: "numeric" })}`}
        page={page} totalPages={Math.ceil(data.total / data.pageSize)} total={data.total} pageSize={data.pageSize} onPageChange={setPage}
      />
    </>
  );
}

// The words typed, once the typing has paused, and the page of them. New words start on page 1.
function useSearch() {
  const [text, setText] = useState("");
  const [asked, setAsked] = useState({ q: "", page: 1 });
  useEffect(() => {
    const timer = setTimeout(() => setAsked((now) => (now.q === text.trim() ? now : { q: text.trim(), page: 1 })), SEARCH_WAIT_MS);
    return () => clearTimeout(timer);
  }, [text]);
  return { text, setText, ...asked, setPage: (page) => setAsked((now) => ({ ...now, page })) };
}

// Each view keeps its own search and page, so it is drawn fresh.
export default function AssociationProspectsPage({ view }) {
  return <AssociationList key={view} view={view} />;
}

function AssociationList({ view }) {
  const { text, setText, q, page, setPage } = useSearch();
  const read = useKeptRead(`associations:${view}:${page}:${q}`, () => api(`?view=${view}&q=${encodeURIComponent(q)}&page=${page}`), { anyWidth: true });
  // A weekly read can leave fewer pages than the one open: go back to the first.
  const pastTheEnd = page > 1 && read.value?.rows.length === 0;
  useEffect(() => { if (pastTheEnd) setPage(1); }, [pastTheEnd]);
  return (
    <UiSurface density="comfortable" className="mx-auto max-w-[1300px]">
      <SearchInput className="mb-3" value={text} onChange={(event) => setText(event.target.value)} aria-label="Search communities and managers" />
      <KeptRows read={read} what={view} failed={(why, retry) => <ActionFeedback error onRetry={retry} className="mb-3">{why}</ActionFeedback>}>
        {read.value && <Found data={read.value} q={q} page={page} setPage={setPage} />}
      </KeptRows>
    </UiSurface>
  );
}
