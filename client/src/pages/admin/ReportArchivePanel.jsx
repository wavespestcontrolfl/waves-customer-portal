// admin-ui-standard: v1
import React, { useEffect, useRef, useState } from "react";
import { Button, Card, SearchInput } from "../../components/ui";
import DictationButton from "../../components/tech/DictationButton";
import { adminFetch } from "../../lib/adminFetch";
import { formatETDateOnly } from "../../lib/timezone";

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

function ReportRow({ report }) {
  const date = formatETDateOnly(report.serviceDate, { month: "short", day: "numeric", year: "numeric" });
  return <li>
    <a href={report.reportUrl} target="_blank" rel="noopener noreferrer" className="block no-underline">
      <Card className="p-3">
        <div className="text-14 font-medium text-ink-primary break-words">{report.customerName}</div>
        <div className="text-14 text-ink-secondary break-words">{[report.serviceType, date].filter(Boolean).join(" · ")}</div>
        {report.address && <div className="text-14 text-ink-secondary break-words">{report.address}</div>}
      </Card>
    </a>
  </li>;
}

export default function ReportArchivePanel() {
  const [search, setSearch] = useState("");
  const { reports, hasMore, status, more, retry } = useReportArchive(search.trim());
  return <div className="space-y-3 font-sans text-14">
    <form role="search" aria-label="Past service reports" className="flex items-center gap-2" onSubmit={e => e.preventDefault()}>
      <SearchInput aria-label="Search reports" value={search} density="comfortable" className="flex-1 min-h-12"
        onChange={e => setSearch(e.target.value)} />
      <DictationButton presentation="admin" size={48} title="Dictate search" onAppend={said => setSearch(q => (q ? q + " " + said : said))} />
    </form>
    {status === "loading" && <p role="status" className="text-ink-secondary">Loading reports…</p>}
    {status === "error" && <div role="alert" className="space-y-2 text-ink-primary">
      <p>Could not load reports.</p>
      <Button variant="primary" density="comfortable" className="min-h-12 w-full" onClick={retry}>Retry</Button>
    </div>}
    {status === "ready" && !reports.length && <p className="text-ink-secondary">No reports found.</p>}
    {status !== "loading" && <ul className="m-0 grid list-none grid-cols-1 gap-2 p-0 lg:grid-cols-2">
      {reports.map(r => <ReportRow key={r.id} report={r} />)}
    </ul>}
    {status === "moreError" && <p role="alert" className="text-ink-primary">Could not load more reports.</p>}
    {hasMore && status !== "loading" && <Button variant="primary" density="comfortable" className="min-h-12 w-full"
      disabled={status === "more"} onClick={more}>{status === "more" ? "Loading…" : "Show more"}</Button>}
  </div>;
}
