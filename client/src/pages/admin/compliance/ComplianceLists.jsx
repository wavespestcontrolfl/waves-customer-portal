// admin-ui-standard: v1
// Lists the Compliance tabs show: the products behind the dashboard's warning number, the Applications
// filters, and one customer's limits.
import React, { useEffect, useState } from "react";
import { ChevronDown } from "lucide-react";
import MobileListFilters from "../../../components/admin/MobileListFilters";
import { renderWithDidYouMean } from "../../../components/admin/DidYouMean";
import MoreMatches from "../../../components/admin/MoreMatches";
import { Badge, Card, CardBody, CardHeader, CardTitle, Field, Input, SearchInput, Select, Table, TBody, TD, TH, THead, TR } from "../../../components/ui";
import useIsMobile from "../../../hooks/useIsMobile";
import { etDateString } from "../../../lib/timezone";
import { StatusBadge, plainWords } from "./complianceShared";

const capLabel = (row) => (row.applied > row.cap ? "Over the limit" : row.applied === row.cap ? "At the limit" : "One left");
const warnedCustomers = (row) => (!row.customerName ? "—" : row.customerCount > 1 ? `${row.customerName} and ${row.customerCount - 1} more` : row.customerName);

// The products behind the dashboard's warning number: each one's busiest lawn against its yearly limit.
export function WarningList({ warnings }) {
  if (!warnings?.length) return null;
  return <Card>
    <CardHeader><CardTitle>At or near a yearly limit</CardTitle></CardHeader>
    <CardBody className="p-0"><Table layout="records">
      <THead><TR><TH scope="col">Product</TH><TH scope="col">Busiest lawn</TH><TH scope="col">Customer</TH><TH scope="col">Status</TH></TR></THead>
      <TBody>{warnings.map((row, index) => <TR key={`${row.productId}-${index}`}>
        <TD className="font-medium text-zinc-900">{row.productName || "Unnamed product"}</TD>
        <TD data-label="Busiest lawn" nums>{row.applied} of {row.cap} {row.rollingYear ? "in 365 days" : "this year"}</TD>
        <TD data-label="Customer">{warnedCustomers(row)}</TD>
        <TD data-label="Status"><Badge tone={row.applied >= row.cap ? "alert" : "warn"}>{capLabel(row)}</Badge></TD>
      </TR>)}</TBody>
    </Table></CardBody>
  </Card>;
}

// The value once it has stopped changing for a moment: typing in a search box is one request, not one a letter.
export function useSettled(value, delay = 250) {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  return settled;
}

const APPLICATION_SEARCH = "Search applications by product";
const APPLICATION_RANGES = [["all", "All dates"], ["this_year", "This year"], ["last_year", "Last year"], ["custom", "Custom dates"]];

// The two dates a range choice stands for ("" is an open end). The list and the export both read them.
export function applicationDates({ range, startDate, endDate }, today = etDateString()) {
  const year = Number(today.slice(0, 4));
  if (range === "this_year") return { startDate: `${year}-01-01`, endDate: `${year}-12-31` };
  if (range === "last_year") return { startDate: `${year - 1}-01-01`, endDate: `${year - 1}-12-31` };
  return range === "custom" ? { startDate, endDate } : { startDate: "", endDate: "" };
}

// What the export is asked for, and the file's name. The export's own answer to a missing date is January 1
// of this year and today, which is not what an open-ended list shows: an open end goes out as a date no record reaches.
export function exportDates(dates) {
  const open = !dates.startDate && !dates.endDate;
  return {
    startDate: dates.startDate || "2000-01-01",
    endDate: dates.endDate || "2999-12-31",
    fileName: open ? "dacs-report-all-dates.csv" : `dacs-report-${dates.startDate || "start"}-to-${dates.endDate || "latest"}.csv`,
  };
}

// Search first. On a phone the dates sit behind one Filters button; on a wide screen beside the search box.
export function ApplicationFilters({ filters, onChange }) {
  const mobile = useIsMobile();
  const set = (field) => (event) => onChange({ [field]: event.target.value });
  const dates = <>
    <Field label="Dates"><Select value={filters.range} onChange={set("range")}>
      {APPLICATION_RANGES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
    </Select></Field>
    {filters.range === "custom" && <Field label="Start date"><Input type="date" value={filters.startDate} onChange={set("startDate")} /></Field>}
    {filters.range === "custom" && <Field label="End date"><Input type="date" value={filters.endDate} onChange={set("endDate")} /></Field>}
  </>;
  if (mobile) {
    return <MobileListFilters searchLabel={APPLICATION_SEARCH} search={filters.productName} onSearchChange={(productName) => onChange({ productName })}
      activeFilterCount={filters.range === "all" ? 0 : 1} onClearFilters={() => onChange({ range: "all" })}>{dates}</MobileListFilters>;
  }
  return <div className="flex flex-wrap items-end gap-3">
    <SearchInput aria-label={APPLICATION_SEARCH} value={filters.productName} onChange={set("productName")} className="min-w-[200px] flex-[1_1_240px]" />
    {dates}
  </div>;
}

const RULE_NAMES = {
  annual_max_apps: "Yearly applications", annual_max_rate: "Yearly amount", min_interval_days: "Days between applications",
  seasonal_blackout: "Seasonal blackout", moa_rotation_max: "Rotation", consecutive_use_max: "Uses in a row",
};
const NEEDS_A_LOOK = ["exceeded", "blackout_active", "warning"];
const plainNumber = (value) => (value == null || value === "" ? "—" : Number.isFinite(Number(value)) ? String(Number(value)) : String(value));
const limitSubject = (limit) => limit.productName
  || (limit.matchType === "nitrogen" ? "Nitrogen fertilizer" : limit.matchType === "moa_group" ? `MOA group ${limit.matchValue || ""}`.trim() : limit.matchValue || "All products");
// "0.6250" and "fl_oz/gal" read "0.625 fl oz/gal".
export const plainAmount = (value, unit) => `${plainNumber(value)} ${String(unit || "").replace(/_/g, " ")}`.trim();
const limitAmount = (limit) => (limit.limitValue == null ? "—" : plainAmount(limit.limitValue, limit.limitUnit));
function LimitTable({ limits }) {
  return <Table layout="records">
    <THead><TR>{["Product", "Rule", "Limit", "Used", "Status", "Severity", "Description"].map((heading) => <TH key={heading} scope="col">{heading}</TH>)}</TR></THead>
    <TBody>{limits.map((limit, index) => <TR key={limit.limitId || index}>
      <TD className="font-medium text-zinc-900">{limitSubject(limit)}</TD>
      <TD data-label="Rule">{RULE_NAMES[limit.limitType] || limit.limitType?.replace(/_/g, " ")}{limit.rollingYear ? " (365 days)" : ""}</TD>
      <TD data-label="Limit" nums>{limitAmount(limit)}</TD>
      <TD data-label="Used" nums>{plainNumber(limit.currentUsage)}</TD>
      <TD data-label="Status"><StatusBadge status={limit.status} /></TD>
      {/* Severity is the kind of rule, not where this lawn stands: plain words, so Status is the row's one coloured tag. */}
      <TD data-label="Severity">{plainWords(limit.severity) || "—"}</TD>
      <TD data-label="Description" className="text-ink-secondary">{limit.description}</TD>
    </TR>)}</TBody>
  </Table>;
}

// One customer's limits: the rules that need a look come first, the rest stay folded (a customer holds dozens).
export function LimitsResult({ result }) {
  const urgent = result.limits.filter((limit) => NEEDS_A_LOOK.includes(limit.status));
  const rest = result.limits.filter((limit) => !NEEDS_A_LOOK.includes(limit.status));
  return <Card>
    <CardHeader><CardTitle>{result.customerName}</CardTitle></CardHeader>
    <CardBody className="p-0">
      {urgent.length > 0 ? <LimitTable limits={urgent} /> : <p className="p-4 text-ui-body text-ink-secondary">Nothing at or near a limit</p>}
      {rest.length > 0 && <details className="group/rules border-t border-hairline border-zinc-200">
        <summary className="u-focus-ring flex min-h-11 cursor-pointer select-none items-center gap-1.5 px-4 text-ui-body font-medium text-[color:var(--waves-ocean)] [&::-webkit-details-marker]:hidden">
          Other rules ({rest.length})<ChevronDown aria-hidden="true" size={16} className="group-open/rules:rotate-180" />
        </summary>
        <LimitTable limits={rest} />
      </details>}
    </CardBody>
  </Card>;
}

const customerLabel = (customer) => [customer.firstName, customer.lastName].filter(Boolean).join(" ") || customer.companyName || "Customer";

// Customers the lawn list does not hold (it lists open lawn visits only): any of them can be checked too.
export function OtherCustomers({ customers, failed, paging, onPick }) {
  if (failed) return <p role="status" className="text-ui-body text-ink-secondary">Couldn't search customers. Try again.</p>;
  if (!customers.length && paging.shown >= paging.total) return null;
  return <Card>
    <CardHeader><CardTitle>Other customers</CardTitle></CardHeader>
    <CardBody className="divide-y divide-zinc-200 p-0">
      {renderWithDidYouMean(customers, (customer) => <button key={customer.id} type="button" onClick={() => onPick(customer.id, customerLabel(customer))}
        aria-label={`Check limits for ${customerLabel(customer)}`} className="u-focus-ring block min-h-11 w-full px-4 py-2.5 text-left text-ui-body">
        <span className="font-medium text-[color:var(--waves-ocean)] underline underline-offset-2">{customerLabel(customer)}</span>
        <span className="text-ink-secondary"> {[customer.address, customer.city].filter(Boolean).join(", ")}</span>
      </button>)}
      <MoreMatches {...paging} />
    </CardBody>
  </Card>;
}
