// admin-ui-standard: v1
import React, { useEffect, useRef, useState } from "react";
import { dayLabel } from "../../components/admin/customer360/activity";
import { OpenRow, RowCard } from "../../components/protocols/SheetRows";
import { ActionFeedback, Button, SearchInput } from "../../components/ui";
import { adminFetch } from "../../lib/adminFetch";

const EMPTY = { reports: [], hasMore: false };

async function fetchReports(search, offset, signal) {
  const res = await adminFetch("/admin/report-archive?" + new URLSearchParams({ search, offset }), { signal });
  if (!res.ok) throw new Error("report archive " + res.status);
  return res.json();
}

// Past service reports for every customer, newest first. Typing searches after a short pause.
function useReportArchive(search) {
  const [page, setPage] = useState(EMPTY);
  const [status, setStatus] = useState("loading");
  const [reload, setReload] = useState(0);
  const current = useRef(0);
  useEffect(() => {
    const run = ++current.current;
    const controller = new AbortController();
    setStatus("loading");
    const timer = setTimeout(() => fetchReports(search, 0, controller.signal)
      .then(data => { setPage(data); setStatus("ready"); })
      .catch(() => { if (current.current === run) { setPage(EMPTY); setStatus("error"); } }), 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [search, reload]);
  async function more() {
    const run = current.current;
    setStatus("more");
    try {
      const data = await fetchReports(search, page.reports.length);
      if (current.current !== run) return;
      const seen = new Set(page.reports.map(r => r.id));
      setPage({ reports: [...page.reports, ...data.reports.filter(r => !seen.has(r.id))], hasMore: data.hasMore });
      setStatus("ready");
    } catch {
      if (current.current === run) setStatus("moreError");
    }
  }
  return { ...page, status, more, retry: () => setReload(n => n + 1) };
}

// The reports come newest first, so each day is one run of them.
function byDay(reports) {
  const days = [];
  for (const report of reports) {
    if (days.at(-1)?.day !== report.serviceDate) days.push({ day: report.serviceDate, reports: [] });
    days.at(-1).reports.push(report);
  }
  return days;
}

function ReportRow({ report: { customerName, serviceType, address, reportUrl } }) {
  return <OpenRow name={customerName} href={reportUrl} note={<>
    {serviceType && <span className="block">{serviceType}</span>}
    {address && <span className="block">{address}</span>}
  </>} />;
}

export default function ReportArchivePanel() {
  const [search, setSearch] = useState("");
  const { reports, hasMore, status, more, retry } = useReportArchive(search.trim());
  return (
    <div className="space-y-5">
      <form role="search" aria-label="Past service reports" onSubmit={(event) => event.preventDefault()}>
        <SearchInput aria-label="Search reports" value={search} className="min-h-12" onChange={(event) => setSearch(event.target.value)} />
      </form>
      {status === "loading" && <ActionFeedback>Loading</ActionFeedback>}
      {status === "error" && <ActionFeedback error onRetry={retry}>Could not load the reports.</ActionFeedback>}
      {status === "ready" && !reports.length && <ActionFeedback>{search.trim() ? "No matches." : "No reports."}</ActionFeedback>}
      {status !== "loading" && reports.length > 0 && (
        <div className="lg:columns-2 lg:gap-6">
          {byDay(reports).map(({ day, reports: rows }) => (
            <RowCard key={day} title={dayLabel(day)} className="mb-5 break-inside-avoid">
              {rows.map((report) => <ReportRow key={report.id} report={report} />)}
            </RowCard>
          ))}
        </div>
      )}
      {status === "moreError" && <ActionFeedback error>Could not load more reports.</ActionFeedback>}
      {hasMore && status !== "loading" && <Button className="w-full" disabled={status === "more"} onClick={more}>Load</Button>}
    </div>
  );
}
