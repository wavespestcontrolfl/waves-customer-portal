// Web form vs website price tool, by person, for Dashboard -> Growth
// (server/services/lead-quote-paths.js).
import React from "react";
import { Table, THead, TBody, TR, TH, TD } from "../../components/ui";

function share(count, of, small) {
  if (!of) return "--";
  return small ? `${count} of ${of}` : `${count} of ${of} (${Math.round((count / of) * 100)}%)`;
}

function QuotePathTable({ report }) {
  const paidLabel = `Paid in ${report.paidDays} days`;
  const columns = [
    ["priceSeen", "Saw a price"],
    ["linkSent", "Quote link sent"],
    ["booked", `Booked in ${report.bookedDays} days`],
    ["assessment", "Free assessment"],
  ];
  return (
    <Table className="quote-path-table w-full md:min-w-[760px]">
      <THead>
        <TR>
          <TH>Path</TH>
          <TH>People</TH>
          {columns.map(([key, label]) => <TH key={key}>{label}</TH>)}
          <TH>{paidLabel}</TH>
        </TR>
      </THead>
      <TBody>
        {report.rows.map((row) => (
          <TR key={row.path}>
            <TD className="font-medium text-zinc-900">{row.label}</TD>
            <TD data-label="People" className="text-zinc-900">
              {row.people}
              {row.small && <div className="text-ink-secondary">Fewer than {report.minGroup} people: too few to compare</div>}
              {row.stillOpen > 0 && <div className="text-ink-secondary">+{row.stillOpen} too new to count</div>}
            </TD>
            {columns.map(([key, label]) => (
              <TD key={key} data-label={label} className={key === "booked" ? "font-medium text-zinc-900" : "text-zinc-900"}>{share(row[key], row.people, row.small)}</TD>
            ))}
            <TD data-label={paidLabel} className="text-zinc-900">
              {share(row.paid, row.paidOf, row.paidOf < report.minGroup)}
            </TD>
          </TR>
        ))}
      </TBody>
    </Table>
  );
}

export default function QuotePathPanel({ report }) {
  return (
    <>
      <style>{`
      @media (max-width: 767px) {
        .quote-path-table > thead { display: none; }
        .quote-path-table, .quote-path-table > tbody, .quote-path-table > tbody > tr > td { display: block; }
        .quote-path-table > tbody > tr { display: grid; grid-template-columns: 1fr 1fr; gap: 8px 16px; padding: 12px 16px; border-bottom: 1px solid var(--border-default); }
        .quote-path-table > tbody > tr > td { padding: 0 !important; border: 0 !important; }
        .quote-path-table > tbody > tr > td:first-child { grid-column: 1 / -1; }
        .quote-path-table > tbody > tr > td[data-label]::before { content: attr(data-label); display: block; color: var(--text-secondary); }
      }
      `}</style>
      <p className="m-0 mb-3 text-ui-body text-ink-secondary">
        New customers only, each person once.
        {report.existingCustomers > 0 && ` ${report.existingCustomers} existing left out.`}
        {" "}Saw a price: on the website, or in an estimate they opened later. Booked leaves out free assessments;
        one person can have both. People who asked in the last {report.bookedDays} days are not counted yet, and Paid
        counts only people who asked {report.paidDays} or more days ago.
      </p>
      <QuotePathTable report={report} />
    </>
  );
}
