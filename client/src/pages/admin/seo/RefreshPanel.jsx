// admin-ui-standard: v1
// Refresh: the published pages that most need an update, and a button that queues one.
import { Button, Table, TBody, TD, TH, THead, TR, cn } from "../../../components/ui";
import { SeoLoad, SeoSearchBox, useSeoSearch } from "./SeoLongList";
import { CELL, SeoNothing, SeoPanel, SeoTiles, facts } from "./SeoParts";

const ALERT = "text-alert-fg";
const WARN = "text-warn-fg";
const GRADE_TONE = { A: "text-green-700", C: WARN, F: ALERT };
const QUEUE_LABEL = { queued: "Queued ✓", queuing: "Queuing…", no_gsc: "No Google data", blocked: "Can't queue", error: "Retry" };
// A page that was not queued says why under its button: a phone has no hover for a tooltip.
const QUEUE_REFUSED = ["no_gsc", "blocked", "error"];

const priorityTone = (p) => (p >= 60 ? ALERT : p >= 40 ? WARN : "");

// The audit's reasons (server/services/seo/refresh-audit.js, scorePriority) in staff words.
const plainReason = (reason) => String(reason)
  .replace(/^(\d+)d since update$/, "not updated in $1 days")
  .replace(/^QA (\w) /, "quality $1 ")
  .replace(/^not yet QA-scored$/, "not scored yet")
  .replace(/^(traffic|impressions) -(\d+)%$/, (_, what, n) => `${what === "traffic" ? "clicks" : "views"} down ${n}%`);
const why = (c) => facts(...(c.reasons || []).map(plainReason));

// What the search reads: the page's title and address, and why it is on the list.
const refreshText = (c) => `${c.title || ""} ${c.url || c.slug || ""} ${why(c)}`;

function drop(c) {
  if (c.decayPct == null) return null;
  return `${c.decayType === "impression_drop" ? "Views" : "Clicks"} ${c.decayPct < 0 ? "down " : ""}${Math.abs(c.decayPct)}%`;
}

function QueueCell({ page, mark = {}, onQueue }) {
  const { state, why: reason } = mark;
  return (
    <TD data-label="Action">
      <Button variant="row" onClick={() => onQueue(page)} disabled={Boolean(state) && state !== "error"} className="whitespace-nowrap">
        {state === "already" ? reason : QUEUE_LABEL[state] || "Queue"}
      </Button>
      {QUEUE_REFUSED.includes(state) && <div className="text-14 text-ink-secondary">{reason}</div>}
    </TD>
  );
}

function PageRow({ page: c, mark, onQueue }) {
  return (
    <TR>
      <TD className="font-medium [overflow-wrap:anywhere]" title={c.url || undefined}>{c.title || c.url || c.slug}</TD>
      <TD data-label="Priority" align="right" className={cn("u-nums font-medium", CELL, priorityTone(c.priority))}>{c.priority}</TD>
      <TD data-label="Age" align="right" className={cn("u-nums whitespace-nowrap", CELL)}>{c.ageDays != null ? `${c.ageDays} days` : null}</TD>
      <TD data-label="Quality" className={cn("whitespace-nowrap", CELL, GRADE_TONE[c.qaGrade])}>{c.qaGrade ? `${c.qaGrade} (${c.qaScore}/50)` : null}</TD>
      <TD data-label="Traffic" className={cn("whitespace-nowrap", CELL, ALERT)}>{drop(c)}</TD>
      <TD data-label="Why" className={cn("text-ink-secondary", CELL)}>{why(c) || null}</TD>
      {onQueue && <QueueCell page={c} mark={mark} onQueue={onQueue} />}
    </TR>
  );
}

// `onQueue` is missing for staff who may look but not queue.
export default function RefreshPanel({ data, marks, onQueue }) {
  const search = useSeoSearch(data.candidates, refreshText);
  const s = data.summary;
  if (!(s.totalPublished > 0)) return <SeoNothing>No published pages yet</SeoNothing>;
  return (
    <>
      <SeoTiles tiles={[
        { label: "Published", value: s.totalPublished },
        s.highPriority > 0 && { label: "High priority", value: s.highPriority, tone: ALERT },
        s.stale > 0 && { label: "180 days or older", value: s.stale, tone: WARN },
        s.withDecay > 0 && { label: "Falling traffic", value: s.withDecay, tone: ALERT },
        s.unscored > 0 && { label: "Not scored", value: s.unscored, tone: WARN },
      ]} />
      {search.total > 0 && (
        <SeoPanel title="Pages to refresh">
          <SeoSearchBox search={search} label="Search pages" none="No matching pages." className="mb-2" />
          {search.found.length > 0 && (
            <Table layout="records" aria-label="Pages to refresh">
              <THead>
                <TR>
                  <TH>Page</TH>
                  <TH align="right">Priority</TH>
                  <TH align="right">Age</TH>
                  <TH>Quality</TH>
                  <TH>Traffic</TH>
                  <TH>Why</TH>
                  {onQueue && <TH>Action</TH>}
                </TR>
              </THead>
              <TBody>
                {search.pages.shown.map((c) => <PageRow key={c.blogPostId} page={c} mark={marks[c.blogPostId]} onQueue={onQueue} />)}
              </TBody>
            </Table>
          )}
          <SeoLoad pages={search.pages} className="mt-3" />
        </SeoPanel>
      )}
    </>
  );
}
