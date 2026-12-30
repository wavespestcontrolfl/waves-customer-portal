// admin-ui-standard: v1
import { ActionFeedback, Badge, Card, CardBody, Table, THead, TBody, TR, TH, TD, UiSurface } from "../../components/ui";
import AdminLink from "../../components/admin/AdminLink";
import KeptRows from "../../components/admin/KeptRows";
import useKeptRead from "../../hooks/useKeptRead";
import { adminFetch } from "../../lib/adminFetch";
import { formatETDateOnly } from "../../lib/timezone";

// Current customers with a pool permit in the last 12 months (admin only, read only). Nothing here is sent to anyone.

async function readPoolCustomers() {
  const res = await adminFetch("/admin/prospects/pool-customers");
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw Object.assign(new Error(body.error || `HTTP ${res.status}`), { status: res.status });
  }
  return res.json().catch(() => { throw new Error("The answer could not be read."); });
}

const dayText = (value) => formatETDateOnly(value, { month: "short", day: "numeric", year: "numeric" });

function CustomerRow({ row }) {
  return (
    <TR>
      <TD>
        <AdminLink href={`/admin/customers?customerId=${encodeURIComponent(row.customerId)}`} className="u-focus-ring inline-flex min-h-11 items-center font-medium text-zinc-900">
          {row.name}
        </AdminLink>
        {!row.sure && <span className="ml-2 inline-flex align-middle"><Badge tone="neutral">Check address</Badge></span>}
      </TD>
      <TD data-label="Address" className="align-middle">
        {[row.address, row.city].filter(Boolean).join(", ")}
        {!row.sure && <div className="text-ink-secondary">County: {row.countyAddress}</div>}
      </TD>
      <TD data-label="Permit" nums className="whitespace-nowrap align-middle">{dayText(row.issuedDate)}</TD>
      <TD data-label="Status" className="align-middle">{row.status || "Not listed"}</TD>
      <TD data-label="Pool builder" className="align-middle">{row.builder || "Not listed"}</TD>
      <TD data-label="Booked" className="align-middle">{row.booked.join(", ") || "Nothing booked"}</TD>
    </TR>
  );
}

function Customers({ data }) {
  if (!data.dataThrough) return <div className="px-3 py-8 text-center text-ui-body text-ink-secondary">No permits yet</div>;
  const count = data.customers.length;
  return (
    <>
      <div className="mb-3 flex flex-wrap gap-x-4 gap-y-1 text-ui-body text-ink-secondary">
        <span className="font-medium text-zinc-900">{`${count} ${count === 1 ? "home" : "homes"}`}</span>
        <span>Last 12 months</span>
        <span>Unincorporated Manatee</span>
        <span>{`Through ${dayText(data.dataThrough)}`}</span>
      </div>
      {count > 0 && (
        <Card>
          <CardBody className="p-0">
            <Table aria-label="Customers with a pool permit" layout="records" className="min-[1101px]:min-w-[640px]">
              <THead>
                <TR><TH>Customer</TH><TH>Address</TH><TH>Permit</TH><TH>Status</TH><TH>Pool builder</TH><TH>Booked</TH></TR>
              </THead>
              <TBody>{data.customers.map((row) => <CustomerRow key={row.id} row={row} />)}</TBody>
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
        {read.value && <Customers data={read.value} />}
      </KeptRows>
    </UiSurface>
  );
}
