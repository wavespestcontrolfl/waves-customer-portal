// admin-ui-standard: v1
// Health: what the last crawl of the website found, page by page.
import { useState } from "react";
import { ChevronDown } from "lucide-react";
import { ActionFeedback, Badge, Button, Card, CardTitle, cn } from "../../../components/ui";
import { formatETDate, formatETDateTime } from "../../../lib/timezone";
import { ms } from "../agents/Metric";
import { SeoSearchBox, useSeoSearch } from "./SeoLongList";
import { SeoPanel, SeoRows, SeoTiles, facts, some } from "./SeoParts";

const ALERT = "text-alert-fg";
const WARN = "text-warn-fg";
const GOOD = "text-green-700";
const SEVERITY = { critical: ["Critical", "alert"], warning: ["Warning", "warn"] };
const MAX_PAGES = 50;

const scoreTone = (score) => (score >= 80 ? GOOD : score >= 50 ? WARN : ALERT);
// "missing_h1" reads "Missing h1".
const issueWords = (type) => String(type || "Issue").replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

// A page's state is its worst issue.
const pageState = (p) => (p.issue_count_critical > 0 ? "critical" : p.issue_count_warning > 0 ? "warning" : "healthy");
// What the page search reads: the address and that state, so "critical" lists the pages with a critical issue.
const pageText = (p) => `${p.url} ${pageState(p)}`;

// A saved list arrives as JSON text or as a list.
function listOf(value) {
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function shortUrl(url) {
  try {
    return new URL(url).pathname || "/";
  } catch {
    return url;
  }
}

function Issue({ type, severity, recommendation, pages }) {
  const [word, tone] = SEVERITY[severity] || ["Note", "neutral"];
  return (
    <li className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 py-2">
      <div className="min-w-0 flex-1 basis-64">
        <div className="font-medium text-zinc-900">{issueWords(type)}</div>
        {recommendation && <div className="text-ink-secondary">{recommendation}</div>}
      </div>
      <Badge tone={tone}>{facts(word, some(pages, "page"))}</Badge>
    </li>
  );
}

// 200 is the answer a working page gives, so only another one is worth a word.
function answered(p) {
  if (p.status_code === 0) return "Not reached";
  return p.status_code && p.status_code !== 200 ? `HTTP ${p.status_code}` : "";
}

function pageFacts(p) {
  return facts(answered(p), p.response_time_ms > 0 && `Answered in ${ms(p.response_time_ms)}`, some(p.word_count, "word"));
}

const Detail = ({ label, children, tone = "text-zinc-900" }) => (
  <div className="min-w-0">
    <div className="text-ink-secondary">{label}</div>
    <div className={cn("[overflow-wrap:anywhere]", tone)}>{children}</div>
  </div>
);

function PageDetails({ p }) {
  const issues = listOf(p.issues);
  const structure = facts(
    some(p.h2_count, "subheading"), some(p.internal_links_count, "link to our pages", "links to our pages"), some(p.external_links_count, "link to other sites", "links to other sites"),
    some(p.total_images, "image"), some(p.images_missing_alt, "image without a description", "images without a description"),
  );
  return (
    <div className="space-y-3 px-2 pb-3 pt-1">
      <div className="grid gap-3 sm:grid-cols-2">
        {p.meta_title && <Detail label={`Title (${p.meta_title_length} characters)`}>{p.meta_title}</Detail>}
        {p.meta_description && <Detail label={`Description (${p.meta_description_length} characters)`}>{p.meta_description.substring(0, 160)}</Detail>}
        {p.h1_text && <Detail label={p.h1_count > 1 ? `Main heading (1 of ${p.h1_count})` : "Main heading"}>{p.h1_text}</Detail>}
        {structure && <Detail label="On the page">{structure}</Detail>}
        <Detail label="Schema">{listOf(p.schema_types_found).join(", ") || "None found"}</Detail>
        {p.canonical_url && (
          <Detail label="Preferred address" tone={p.canonical_mismatch ? ALERT : undefined}>{p.canonical_self_referencing ? "This page" : p.canonical_url}</Detail>
        )}
      </div>
      {issues.length > 0 && <SeoRows>{issues.map((issue, i) => <Issue key={i} {...issue} />)}</SeoRows>}
    </div>
  );
}

function PageRow({ p, open, onToggle }) {
  const score = Math.round(p.technical_health_score || 0);
  return (
    <li>
      <Button variant="ghost" aria-expanded={open} onClick={onToggle} className="h-auto min-h-14 w-full justify-start gap-3 rounded-sm px-2 py-2 text-left">
        <span className={cn("w-9 shrink-0 text-18 font-semibold u-nums", scoreTone(score))}>{score}</span>
        <span className="min-w-0 flex-1">
          <span className="block font-medium text-zinc-900 [overflow-wrap:anywhere]">{shortUrl(p.url)}</span>
          <span className="block font-normal text-ink-secondary empty:hidden">{pageFacts(p)}</span>
          <span className="flex flex-wrap gap-x-4">
            {p.issue_count_critical > 0 && <Badge tone="alert">{p.issue_count_critical} critical</Badge>}
            {p.issue_count_warning > 0 && <Badge tone="warn">{some(p.issue_count_warning, "warning")}</Badge>}
            {pageState(p) === "healthy" && <Badge tone="accent">Healthy</Badge>}
          </span>
        </span>
        <ChevronDown size={20} aria-hidden="true" className={cn("shrink-0", open && "rotate-180")} />
      </Button>
      {open && <PageDetails p={p} />}
    </li>
  );
}

function Pages({ pages }) {
  const search = useSeoSearch(pages, pageText);
  const [open, setOpen] = useState(null); // the open page's address
  if (search.total === 0) return null;
  const { found } = search;
  return (
    <SeoPanel title={found.length > 0 ? `Pages (${found.length})` : "Pages"}>
      <SeoSearchBox search={search} label="Search pages" none="No matching pages." className="mb-2" />
      <SeoRows>
        {found.slice(0, MAX_PAGES).map((p) => <PageRow key={p.url} p={p} open={open === p.url} onToggle={() => setOpen(open === p.url ? null : p.url)} />)}
      </SeoRows>
      {found.length > MAX_PAGES && <p className="m-0 mt-3 text-14 text-ink-secondary">The first {MAX_PAGES} of {found.length}. Search finds the rest.</p>}
    </SeoPanel>
  );
}

function History({ runs }) {
  if (runs.length < 2) return null;
  return (
    <SeoPanel title="Audit history">
      <div className="grid grid-cols-3 gap-4 sm:grid-cols-6">
        {runs.slice(0, 6).map((h, i) => (
          <div key={h.date || i} className="text-14 text-ink-secondary">
            <div>{formatETDate(h.date, { month: "short", day: "numeric" })}</div>
            {h.score != null && <div className={cn("text-22 font-semibold u-nums", scoreTone(h.score))}>{Math.round(h.score)}</div>}
            <div>{some(h.pages, "page")}</div>
            {h.critical > 0 && <div className={ALERT}>{some(h.critical, "critical issue")}</div>}
          </div>
        ))}
      </div>
    </SeoPanel>
  );
}

const RunButton = ({ audit }) => <Button onClick={audit.start} disabled={audit.busy}>{audit.busy ? "Auditing…" : "Audit"}</Button>;

// `audit.start` is missing for staff who may look but not run one. `stale` says a re-read failed.
export default function HealthPanel({ data, audit, stale }) {
  const said = <>{audit.error && <ActionFeedback error>{audit.error}</ActionFeedback>}{stale}</>;
  if (!data.hasData)
    return (
      <Card className="space-y-3 p-8 text-center">
        <CardTitle>Site audit</CardTitle>
        {audit.start && <RunButton audit={audit} />}
        {said}
      </Card>
    );
  const { latestRun: run, issues = [], history = [], pages } = data;
  const score = run.avg_health_score == null ? null : Math.round(run.avg_health_score);
  return (
    <div className="flex flex-col gap-4">
      <SeoTiles tiles={[
        { label: "Health score", value: score == null ? null : String(score), tone: scoreTone(score), sub: some(run.pages_crawled, "page") },
        { label: "Healthy", value: run.pages_healthy || 0, tone: GOOD },
        { label: "Warning", value: run.pages_warning || 0, tone: WARN },
        { label: "Critical", value: run.pages_critical || 0, tone: ALERT },
      ]} />
      <div className="flex items-center justify-between gap-3 text-14 text-ink-secondary empty:hidden">
        {run.run_date && <span>Last audit: {formatETDateTime(run.run_date, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</span>}
        {audit.start && <RunButton audit={audit} />}
      </div>
      {said}
      {issues.length > 0 && (
        <SeoPanel title="Top issues">
          <SeoRows>{issues.slice(0, 15).map((issue, i) => <Issue key={i} {...issue} type={issue.issue_type} pages={issue.affected_count} />)}</SeoRows>
        </SeoPanel>
      )}
      <Pages pages={pages} />
      <History runs={history} />
    </div>
  );
}
