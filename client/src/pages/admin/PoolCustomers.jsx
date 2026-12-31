// admin-ui-standard: v1
import { ActionFeedback, Badge, Card, CardBody, Table, THead, TBody, TR, TH, TD, UiSurface } from "../../components/ui";
import AdminLink from "../../components/admin/AdminLink";
import { MapsMark } from "../../components/admin/brandMarks";
import KeptRows from "../../components/admin/KeptRows";
import useKeptRead from "../../hooks/useKeptRead";
import { adminFetch } from "../../lib/adminFetch";
import { formatETDateOnly } from "../../lib/timezone";
import { requestReason } from "../../lib/requestReason";

// Current customers with a pool permit in the last 12 months (admin only, read only). Nothing here is sent to anyone.

async function readPoolCustomers() {
  const res = await adminFetch("/admin/prospects/pool-customers");
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw Object.assign(new Error(requestReason(body.error, res.status)), { status: res.status });
  }
  return res.json().catch(() => { throw new Error("The answer could not be read."); });
}

const dayText = (value) => formatETDateOnly(value, { month: "short", day: "numeric", year: "numeric" });

// Name, permit, what they are booked for, address (contract rule 14). A fact that is missing or normal is left out.
function CustomerRow({ row }) {
  const address = [row.address, row.city].filter(Boolean).join(", ");
  return (
    <TR>
      <TD className="align-middle">
        <span className="flex flex-wrap items-center gap-x-3">
          <AdminLink href={`/admin/customers?customerId=${encodeURIComponent(row.customerId)}`} className="u-focus-ring inline-flex min-h-11 items-center font-medium text-zinc-900">
            {row.name}
          </AdminLink>
          {!row.sure && <Badge tone="neutral" className="!px-0">Check address</Badge>}
        </span>
      </TD>
      <TD data-label="Permit" nums className="whitespace-nowrap align-middle">{dayText(row.issuedDate)}{row.status === "Closed" && ", closed"}</TD>
      <TD data-label="Booked" className={`align-middle ${row.booked.length ? "" : "max-[1100px]:!hidden"}`}>{row.booked.join(", ")}</TD>
      <TD data-label="Address" className="align-middle">
        <a href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${address}, FL`)}`} target="_blank" rel="noopener noreferrer" className="u-focus-ring inline-flex min-h-11 items-center gap-2 text-zinc-900">
          <MapsMark size={20} />{address}
        </a>
        {!row.sure && <div className="text-ink-secondary">County: {row.countyAddress}</div>}
      </TD>
    </TR>
  );
}

// The county file covers part of Manatee, so the one line over the list says which part.
function Customers({ rows }) {
  return (
    <>
      <div className="mb-3 text-ui-body text-ink-secondary">Unincorporated Manatee, last 12 months</div>
      {rows.length === 0 ? <div className="px-3 py-8 text-center text-ui-body text-ink-secondary">No customers with a pool permit</div> : (
        <Card>
          <CardBody className="p-0">
            <Table aria-label="Customers with a pool permit" layout="records" className="min-[1101px]:min-w-[640px]">
              <THead>
                <TR><TH>Customer</TH><TH>Permit</TH><TH>Booked</TH><TH>Address</TH></TR>
              </THead>
              <TBody>{rows.map((row) => <CustomerRow key={row.id} row={row} />)}</TBody>
            </Table>
          </CardBody>
        </Card>
      )}
    </>
  );
}

export default function PoolCustomers() {
  const read = useKeptRead("pool-customers", readPoolCustomers, { anyWidth: true });
  return (
    <UiSurface density="comfortable" className="mx-auto max-w-[1300px]">
      <KeptRows read={read} what="customers" failed={(why, retry) => <ActionFeedback error onRetry={retry} className="mb-3">{why}</ActionFeedback>}>
        {read.value && <Customers rows={read.value.customers} />}
      </KeptRows>
    </UiSurface>
  );
}
