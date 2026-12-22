// Web form vs website price tool, by person, for Leads -> Analytics
// (server/services/lead-quote-paths.js). Own fetch, so a failure here never
// breaks the rest of the tab, like ConsultationStatsPanel.
import React, { useCallback, useEffect, useState } from "react";
import { adminFetch as sharedAdminFetch } from "../../utils/admin-fetch";
import { ActionFeedback, Card, Table, THead, TBody, TR, TH, TD } from "../../components/ui";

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
    <Table className="lead-stack-table w-full md:min-w-[760px]">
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

export default function QuotePathPanel({ adminFetch = sharedAdminFetch }) {
  const [report, setReport] = useState(null);
  const [error, setError] = useState(null);
  const load = useCallback(() => {
    setError(null);
    adminFetch("/admin/leads/analytics/quote-paths").then((answer) => {
      if (!Array.isArray(answer?.rows)) throw new Error("no rows in the answer");
      setReport(answer);
    }).catch(setError);
  }, [adminFetch]);
  useEffect(() => { load(); }, [load]);

  return (
    <Card className="mb-[24px] overflow-auto p-[0px]">
      <div className="border-b border-solid border-zinc-200 px-5 py-4">
        <h2 className="m-0 text-ui-body font-medium text-zinc-900">Quote request vs quote wizard · last 90 days</h2>
        {report && (
          <div className="text-ui-body text-ink-secondary">
            New customers only, each person once.
            {report.existingCustomers > 0 && ` ${report.existingCustomers} existing left out.`}
            {" "}Saw a price: on the website, or in an estimate they opened later. Booked leaves out free assessments;
            one person can have both. People who asked in the last {report.bookedDays} days are not counted yet, and Paid
            counts only people who asked {report.paidDays} or more days ago.
          </div>
        )}
      </div>
      {error && (
        <div className="p-5">
          <ActionFeedback error onRetry={load}>Couldn&apos;t load quote paths</ActionFeedback>
        </div>
      )}
      {!error && !report && <div className="p-5 text-ui-body text-ink-secondary">Loading quote paths…</div>}
      {!error && report && <QuotePathTable report={report} />}
    </Card>
  );
}
